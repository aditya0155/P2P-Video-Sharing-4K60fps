'use strict';

/* ==========================================================================
   studio_ingest.js — relay a browser WebCodecs broadcast into MediaMTX

   The browser cannot hand encoded frames to an RTCRtpSender (there is no
   injection API), which is why every previous browser path fell back to the
   browser's own WebRTC encoder. On this laptop that encoder picked VP8 and
   produced ~16 fps. This module takes WebRTC out of the publish path entirely:

     browser VideoEncoder (hardware H.264, Annex B)
        -> framed batched HTTP POSTs (video + PCM)
        -> Windows named pipes (timestamped H.264 and PCM)
        -> bundled ffmpeg (H.264 transcode at the selected rate, PCM -> Opus)
        -> RTSP publish to the same `live` path OBS uses

   The relay re-encodes video at the operator's selected bitrate. Chromium's
   WebCodecs H.264 encoder ignores its configured bitrate on current Windows
   builds (a 720p screen produced the same ~7 Mbps at 250 kbps and 8 Mbps
   targets, hardware and software alike), so a `-c:v copy` relay made the
   Bitrate control a UI-only setting. libx264 holds the requested CBR rate and
   still runs several times faster than real time here. The relay only falls
   back to copying if no usable encoder is available.

   Why many small POSTs instead of one long request: Chromium refuses a
   ReadableStream request body over HTTP/1.1 (it fails with
   net::ERR_ALPN_NEGOTIATION_FAILED and only permits streamed uploads over
   HTTP/2 or HTTP/3). This host is plain Node `http`, so the browser sends the
   same framed byte stream as a sequence of finite batches instead. Each POST
   carries whole frames; the pump waits for the response before sending the
   next, which is the backpressure. Frame layout is deliberately trivial:

     [type: 1][length: uint32 BE][timestamp: uint64 BE µs][payload]

   type 1 = one Annex B access unit (what VideoEncoder emits per chunk)
   type 2 = interleaved s16le stereo 48 kHz PCM

   A batch boundary never splits a frame, but the parser still accepts any
   split so a proxy or a future transport cannot corrupt the stream.
   ========================================================================== */

const net = require('net');
const os = require('node:os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const VIDEO = 1;
const AUDIO = 2;
// type + length + media timestamp (µs). See studio_ingest_client.js.
const HEADER_BYTES = 13;

// A single encoded access unit at 4K is well under 4 MB; this is a sanity
// bound on a hostile length prefix, not a codec limit.
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_AUDIO = 2 * 1024 * 1024;
// Frames held waiting for their media time. A backlog this deep means the pipe
// is stalled; keeping it would only add latency once it recovers.
const VIDEO_QUEUE_LIMIT = 4 * 1024 * 1024;
const MAX_VIDEO_BITRATE = 50000000;
// A frame this far past its due time is stale. With the adaptive playout clock
// below, a frame's due time is never EARLIER than its arrival, so exceeding
// this window means the pipe itself was wedged — not that the uplink is slow.
const VIDEO_LATE_DROP_US = 300000;
// A remote publisher's frames cross the tunnel in bursts, so their arrival is
// jittery by hundreds of milliseconds even when the average rate is healthy.
// Dropping at the localhost threshold turns that jitter into visible stutter.
// Remote sessions therefore accept a deeper queue and a higher playout delay.
const REMOTE_VIDEO_LATE_DROP_US = 1500000;
// The playout clock maps the browser's media timestamps onto this process's
// monotonic clock. A frame's release time is (pts + offset), where offset is
// the largest (arrival - pts) seen recently plus a small margin. That offset
// IS the jitter buffer depth the uplink actually needs: it absorbs the
// encoder-queue delay (measured at ~300ms with 11 frames in the WebCodecs
// queue) and any burst, without adding a fixed latency of its own.
//
// The old code anchored the clock once at the first arrival and then, whenever
// the queue head was old, "re-synchronised" by throwing away every queued
// frame except the newest. A batch covers ~300ms of media, so the head of a
// perfectly healthy queue was ~300ms old, its tail was 0ms old, and the resync
// discarded ~18 fresh frames every 300ms. It also broke the H.264 reference
// chain and asked for an IDR each time. Measured end to end: 60fps in, ~27fps
// decoded at the viewer, 22 resyncs and 407 dropped frames in 14 seconds.
const PLAYOUT_MARGIN_US = 20000;
// PCM must be available before video is due, including the input read
// and Opus packet boundaries. Otherwise the RTSP muxer repeatedly stalls
// on audio and releases several video frames together.
const LOCAL_AUDIO_LEAD_US = 80000;
// Jitter spikes raise the offset immediately; a quiet link lets it fall back
// slowly (5% of elapsed time) so a single hiccup does not add latency forever.
const PLAYOUT_DECAY_RATE = 0.05;
const MAX_JITTER_LOCAL_US = 1000000;
const MAX_JITTER_REMOTE_US = 2500000;
// Hard bound on how much MEDIA TIME the queue may hold. A genuinely wedged
// pipe must not turn into unbounded latency; shedding the oldest frames and
// requesting an IDR is the correct recovery, and it never happens on a
// healthy link because the jitter buffer keeps the queue at one or two frames.
const MAX_QUEUE_SPAN_LOCAL_US = 1500000;
const MAX_QUEUE_SPAN_REMOTE_US = 3000000;
// Yield while catching up so a large burst cannot monopolize the host.
const MAX_WRITES_PER_TURN = 3;
// A Windows timer can wake every 15.6 ms. Three frames per wake caps
// a 240 Hz stream at 192 fps. Allow one late wake plus a recovery frame,
// preserving the due-time check on every packet.
function writesPerTurn(fps) {
    return Math.max(MAX_WRITES_PER_TURN, Math.ceil(fps * 0.016) + 1);
}
// A remote batch arrives as one burst covering several hundred milliseconds
// of media. Without a playout buffer the relay writes the oldest frames in
// that burst immediately, the viewer's jitter buffer oscillates, and decoded
// fps collapses even though the relay received every frame. Holding the first
// frame lets the relay emit at the media rate; the buffer is shorter than one
// batch, so it costs latency once rather than growing.
const REMOTE_PLAYOUT_DELAY_US = 700000;
const VIDEO_MIN_WRITE_GAP_MS = 1;

// The first POST can spend a long time in a remote uplink before its body
// reaches this process. The idle timer covers "the page never sent anything";
// it must not reap a session whose first batch is still in flight.
const SESSION_IDLE_MS = 60000;
const INGEST_STALL_MS = 45000;
const FAILED_SESSION_TTL_MS = 30000;

const DEFAULT_RTSP_URL = 'rtsp://127.0.0.1:8554/live';

// Frame pacing must run on a MONOTONIC clock. Date.now() is the wall clock:
// an NTP correction or a laptop sleep/resume step makes the whole video queue
// look seconds late in a single tick, which fires videoNeedsResync() and drops
// every queued frame on a healthy stream. It is also quantised to whole
// milliseconds — ~6% of a 60 fps frame interval of injected jitter. Only
// differences between this clock and the client's PTS are used, so the zero
// point can be the process start.
const hrtimeOrigin = process.hrtime.bigint();
function stalledPipe(session, nowUs) {
    // A live HTTP request or a healthy companion track can mask a dead
    // publisher. Require progress into every configured FFmpeg input.
    const limit = INGEST_STALL_MS * 1000;
    if (nowUs - session.videoProgressUs > limit) return 'video';
    if (session.config.audio && nowUs - session.audioProgressUs > limit) return 'audio';
    return null;
}

function monotonicUs() {
    return Number((process.hrtime.bigint() - hrtimeOrigin) / 1000n);
}

function defaultFfmpegPath() {
    if (process.env.STUDIO_FFMPEG) return process.env.STUDIO_FFMPEG;
    const bundled = path.join(
        __dirname,
        'ffmpeg_win',
        'ffmpeg-n8.1-latest-win64-gpl-shared-8.1',
        'bin',
        'ffmpeg.exe'
    );
    return process.platform === 'win32' && fs.existsSync(bundled) ? bundled : 'ffmpeg';
}

// Chrome's WebCodecs H.264 encoder does not apply the configured bitrate on
// current Windows builds. Measured on Chrome 157: a 720p screen produced the
// same ~7.4 Mbps whether the studio asked for 250 kbps or 4 Mbps, in both the
// hardware and software paths. Passing the browser's access units through
// unchanged (the old "-c:v copy") therefore made the Bitrate control a UI-only
// setting. The relay already runs one ffmpeg per session, so it re-encodes the
// published frames at the selected rate before they reach MediaMTX.
//
// libx264 is deliberately first. The GPU encoders are faster, but on this
// driver NVENC's CBR also gave up on hard screen content: a 1 Mbps target
// produced 9.7 Mbps of noise. libx264 held 1.14 Mbps on the same frames while
// still running about 7x real time at 1080p60, so the CPU has the headroom and
// the bitrate control is honest. Hardware encoders remain as fallbacks for
// builds without libx264.
const VIDEO_ENCODERS = [
    {
        name: 'libx264',
        args: ['-preset', 'veryfast', '-tune', 'zerolatency']
    },
    {
        name: 'h264_nvenc',
        args: ['-preset', 'p4', '-tune', 'ull',
            '-spatial-aq', '1', '-bf', '0']
    },
    {
        name: 'h264_qsv',
        args: ['-preset', 'veryfast', '-bf', '0']
    },
    {
        name: 'h264_amf',
        args: ['-quality', 'speed', '-bf', '0']
    }
];

// The probe result is shared by every session in this process. A synchronous
// probe here used `spawnSync`, which blocks Node's single event loop: while it
// ran, every viewer's WHEP handshake, the 5s status poll, chat SSE and even
// the studio's own 201 were stalled. Under a busy host that was long enough to
// time out a session start. The probe is therefore asynchronous and cached, so
// the encoder is chosen exactly once without ever stopping the server.
let videoEncoderProbe = null;
// An asynchronous probe can be in flight when the host shuts down. Windows does
// not kill children with their parent, so an untracked ffmpeg would survive the
// server and hold a pipe open (which is also what makes a test harness's
// process teardown hang). closeAll() kills anything still running here.
const activeEncoderProbes = new Set();

function killActiveEncoderProbes() {
    for (const child of activeEncoderProbes) {
        try { child.kill(); } catch (_) { /* already gone */ }
    }
    activeEncoderProbes.clear();
}

function runFfmpegProbe(pathToFfmpeg, args, timeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        let child = null;
        let output = '';
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (child) activeEncoderProbes.delete(child);
            resolve(result);
        };
        const timer = setTimeout(() => {
            if (child) {
                try { child.kill(); } catch (_) { /* already gone */ }
            }
            finish(null);
        }, timeoutMs);
        if (timer.unref) timer.unref();
        try {
            child = spawn(pathToFfmpeg, args, {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe']
            });
            activeEncoderProbes.add(child);
        } catch (_) {
            finish(null);
            return;
        }
        const collect = (chunk) => {
            output = (output + chunk.toString('utf8')).slice(-65536);
        };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        child.on('error', () => finish(null));
        child.on('close', (code) => finish({ code, output }));
    });
}

// Verify an encoder with a real one-shot encode. Listing it in -encoders is
// not enough: a build may list a GPU encoder that cannot open a session (no
// driver, no free NVENC slot), and then every broadcast would fail at start.
async function selectVideoEncoder(pathToFfmpeg) {
    const listing = await runFfmpegProbe(
        pathToFfmpeg,
        ['-hide_banner', '-loglevel', 'error', '-encoders'],
        8000);
    const listed = listing ? listing.output : '';
    for (const candidate of VIDEO_ENCODERS) {
        if (!new RegExp(`\\b${candidate.name}\\b`).test(listed)) continue;
        const probe = await runFfmpegProbe(pathToFfmpeg, [
            '-hide_banner', '-loglevel', 'error',
            '-f', 'lavfi', '-i', 'color=c=black:s=256x144:r=30',
            '-frames:v', '3',
            '-c:v', candidate.name, ...candidate.args,
            '-f', 'null', '-'
        ], 8000);
        if (probe && probe.code === 0) return candidate;
    }
    return null;
}

function getVideoEncoder(pathToFfmpeg) {
    if (!videoEncoderProbe) {
        videoEncoderProbe = selectVideoEncoder(pathToFfmpeg).catch(() => null);
    }
    return videoEncoderProbe;
}

// No client-supplied strings enter the filter graph. The only negotiated
// conversion is 16:9 to 2160p, with the GPU tested at that actual size.
function canScaleAtRelay(config, input) {
    const w = input?.inputWidth, h = input?.inputHeight;
    return config.width === 3840 && config.height === 2160 &&
        Number.isInteger(w) && Number.isInteger(h) && w >= 640 && w < 3840 &&
        w * 9 === h * 16 && w % 2 === 0 && h % 2 === 0;
}

const UHD_FILTER = 'scale_cuda=3840:2160:format=nv12';
const UHD_ENCODER = {name:'h264_nvenc', args:[
    '-preset', 'p1', '-tune', 'ull', '-rc-lookahead', '0', '-bf', '0', '-zerolatency', '1'
]};

function preferGpuRelay(config) {
    return config.width * config.height * config.fps >= 1920 * 1080 * 60;
}

async function probeGpuEncoder(ffmpegPath, config, scaling) {
    const size = scaling ? '2560x1440' : `${config.width}x${config.height}`;
    const result = await runFfmpegProbe(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-filter_threads', '1',
        '-f', 'lavfi', '-i', `color=c=black:s=${size}:r=${config.fps}`,
        '-vf', 'format=nv12,hwupload_cuda' + (scaling ? ',' + UHD_FILTER : ''), '-frames:v', '3',
        '-c:v', UHD_ENCODER.name, ...UHD_ENCODER.args, ...relayRateControl(UHD_ENCODER.name, config),
        '-pix_fmt', 'cuda', '-f', 'null', '-'
    ], 5000);
    return result?.code === 0;
}

function clampInt(value, min, max, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
}

function even(value, min, max, fallback) {
    const rounded = clampInt(value, min, max, fallback);
    return rounded % 2 === 0 ? rounded : rounded - 1;
}

function normaliseConfig(input) {
    const source = input && typeof input === 'object' ? input : {};
    return {
        width: even(source.width, 160, 3840, 1920),
        height: even(source.height, 90, 2160, 1080),
        fps: clampInt(source.fps, 1, 240, 60),
        bitrate: clampInt(source.bitrate, 100000, MAX_VIDEO_BITRATE, 6000000),
        cbr: source.cbr !== false,
        audio: Boolean(source.audio),
        audioBitrate: clampInt(source.audioBitrate, 32000, 320000, 128000),
        // A remote publisher's frames cross a tunnel, so their arrival is
        // bursty. The relay gives them a deeper late-drop window than a
        // localhost publisher, whose frames arrive on time.
        remote: Boolean(source.remote)
    };
}

function pipeName(id, suffix) {
    return `\\\\.\\pipe\\rydius_studio_${id}_${suffix}`;
}

// FFmpeg auto-detection can size multiple pools from the host CPU count
// despite a smaller container quota. Frame-threaded H.264 decode adds one
// frame of latency per extra thread. Keep presets and rate control intact.
function relayThreadBudget(encoder, concurrency) {
    // On many-core hosts FFmpeg otherwise starts a full machine's worth
    // of frame decoders and filter workers alongside x264, Chrome and the
    // viewer. Keep decoder lookahead short and leave scheduling headroom.
    if (encoder === 'libx264' && concurrency > 8) {
        return {
            input: ['-threads:v', '3', '-filter_threads', '2'],
            output: ['-threads:v', '8']
        };
    }
    if (encoder !== 'libx264' || !(concurrency > 0 && concurrency <= 2)) {
        return {input: [], output: []};
    }
    return {
        input: ['-threads:v', '1', '-filter_threads', '1'],
        output: ['-threads:v', String(concurrency)]
    };
}

function relayVideoArgs(encoder, config) {
    // At 1080p60 the browser, relay and viewer may be sharing a single
    // machine. Missing a reference frame while x264 is blocked costs its
    // dependent frames too. Prefer throughput at high pixel rates, while
    // retaining the requested VBV and CBR controls.
    if (encoder.name === 'libx264' && config.width * config.height * config.fps >= 1920 * 1080 * 50) {
        // Frame workers avoid waiting for every slice thread on the slowest
        // core before starting the next picture. No reorder or lookahead.
        return ['-preset', 'ultrafast', '-tune', 'zerolatency',
            '-thread_type:v', 'frame', '-bf', '0', '-rc-lookahead', '0'];
    }
    return encoder.args;
}

function relayRateControl(encoder, config) {
    const target = String(config.bitrate);
    const peak = Math.round(config.bitrate * (config.cbr ? 1 : 1.5));
    const args = ['-b:v', target, '-maxrate', String(peak),
        '-bufsize', String(config.bitrate * 2)];
    if (config.cbr) args.push('-minrate', target);
    if (encoder === 'h264_nvenc') args.push('-rc', config.cbr ? 'cbr' : 'vbr');
    if (encoder === 'h264_amf') args.push('-rc', config.cbr ? 'cbr' : 'vbr_peak');
    if (encoder === 'libx264' && config.cbr) args.push('-x264-params', 'nal-hrd=cbr');
    return args;
}

const TS_PACKET_BYTES = 188;
const TS_CLOCK_WRAP = 2 ** 33;
const TS_VIDEO_PID = 0x100;
const TS_PMT_PID = 0x1000;

function makeProgramTable(pid, sectionBytes) {
    const packet = Buffer.alloc(TS_PACKET_BYTES, 0xff);
    packet.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x10, 0], 0);
    packet.set(sectionBytes, 5);
    // PSI sections use the MPEG-2 CRC, which is written after the section.
    let crc = 0xffffffff;
    for (const byte of sectionBytes) {
        crc ^= byte << 24;
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc << 1) ^ ((crc & 0x80000000) ? 0x04c11db7 : 0);
        }
    }
    packet.writeUInt32BE(crc >>> 0, 5 + sectionBytes.length);
    return packet;
}

// Program 1 carries H.264 on PID 0x100. Audio uses its own PCM pipe.
const TS_PAT = makeProgramTable(0, [
    0x00, 0xb0, 0x0d, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0
]);
const TS_PMT = makeProgramTable(TS_PMT_PID, [
    0x02, 0xb0, 0x12, 0, 1, 0xc1, 0, 0,
    0xe1, 0, 0xf0, 0, 0x1b, 0xe1, 0, 0xf0, 0
]);

function createVideoTransportStream() {
    let firstPtsUs = null;
    let lastPts90k = 0;
    let continuity = 0;
    return (payload, ptsUs) => {
        const first = firstPtsUs === null;
        if (first) firstPtsUs = ptsUs;
        // Leave 100 ms between PCR and PTS. Keep the 33-bit clock unwrapped
        // internally so long sessions wrap only in the transport headers.
        const pts90k = Math.max(lastPts90k + 1, 9000 + Math.round((ptsUs - firstPtsUs) * 0.09));
        lastPts90k = pts90k;
        const pts = pts90k % TS_CLOCK_WRAP;
        const pcr = (pts90k - 9000) % TS_CLOCK_WRAP;
        const pes = Buffer.alloc(14);
        pes.set([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5]);
        // A zero PES length is valid for a large video access unit.
        if (payload.length + 8 <= 0xffff) pes.writeUInt16BE(payload.length + 8, 4);
        pes[9] = 0x21 | ((Math.floor(pts / 2 ** 30) & 7) << 1);
        pes[10] = pts >>> 22;
        pes[11] = 1 | ((pts >>> 14) & 0xfe);
        pes[12] = pts >>> 7;
        pes[13] = 1 | ((pts << 1) & 0xfe);

        const firstCapacity = 176 - pes.length; // TS header, adaptation length and PCR
        const packetCount = 1 + Math.ceil(Math.max(0, payload.length - firstCapacity) / 184);
        const tableBytes = first ? 2 * TS_PACKET_BYTES : 0;
        const output = Buffer.allocUnsafe(tableBytes + packetCount * TS_PACKET_BYTES);
        if (first) {
            TS_PAT.copy(output);
            TS_PMT.copy(output, TS_PACKET_BYTES);
        }
        let written = 0;
        for (let i = 0; i < packetCount; i++) {
            const start = tableBytes + i * TS_PACKET_BYTES;
            const count = Math.min(payload.length - written, i === 0 ? firstCapacity : 184);
            const dataBytes = count + (i === 0 ? pes.length : 0);
            const adaptationBytes = 184 - dataBytes;
            output[start] = 0x47;
            output[start + 1] = (TS_VIDEO_PID >> 8) | (i === 0 ? 0x40 : 0);
            output[start + 2] = TS_VIDEO_PID & 0xff;
            output[start + 3] = (adaptationBytes ? 0x30 : 0x10) | continuity;
            continuity = (continuity + 1) & 15;
            let data = start + 4;
            if (adaptationBytes) {
                output[data++] = adaptationBytes - 1;
                if (adaptationBytes > 1) {
                    output[data++] = i === 0 ? 0x10 : 0;
                    if (i === 0) {
                        output.writeUInt32BE(Math.floor(pcr / 2), data);
                        output[data + 4] = 0x7e | ((pcr & 1) << 7);
                        output[data + 5] = 0;
                        data += 6;
                    }
                    output.fill(0xff, data, start + 4 + adaptationBytes);
                }
                data = start + 4 + adaptationBytes;
            }
            if (i === 0) {
                pes.copy(output, data);
                data += pes.length;
            }
            payload.copy(output, data, written, written + count);
            written += count;
        }
        return output;
    };
}

// True when an Annex B access unit contains an IDR slice. The relay uses this
// to resume decoding only at a valid reference after a queue discontinuity.
function containsIdr(payload) {
    for (let i = 0; i + 3 < payload.length; i += 1) {
        if (payload[i] !== 0 || payload[i + 1] !== 0) continue;
        let header = -1;
        if (payload[i + 2] === 1) {
            header = i + 3;
        } else if (payload[i + 2] === 0 && payload[i + 3] === 1) {
            header = i + 4;
        }
        if (header < 0 || header >= payload.length) continue;
        if ((payload[header] & 0x1f) === 5) return true;
    }
    return false;
}

function tokenMatches(expected, actual) {
    if (typeof expected !== 'string' || typeof actual !== 'string') return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(actual);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

// Pure release decision for one queued access unit. Kept separate from
// pumpVideo() so the three outcomes are testable without a pipe, a timer or a
// real ffmpeg: a frame whose media time is more than `lateDropUs` behind the
// wall clock is stale, a frame whose time has not arrived yet waits, and the
// rest are written immediately.
function pacingDecision(nowUs, dueUs, lateDropUs) {
    if (nowUs - dueUs > lateDropUs) return 'drop';
    if (dueUs > nowUs) return 'wait';
    return 'write';
}

// Pure: advance the adaptive playout clock with one newly arrived frame.
// `arrivalUs - ptsUs` mixes two clocks with different zero points, but only
// DIFFERENCES are used, so the constant origin offset cancels out. The first
// frame establishes that origin (`baseOffsetUs`); everything after that is
// jitter relative to it. A burst arrives all at once with increasing PTS, so
// its largest (arrival - pts) belongs to its OLDEST frame and the resulting
// offset releases the whole burst evenly at the media rate.
function advancePlayoutClock(clock, arrivalUs, ptsUs, maxJitterUs, decayRate) {
    if (!clock || clock.baseOffsetUs === null || clock.baseOffsetUs === undefined) {
        return { baseOffsetUs: arrivalUs - ptsUs, jitterUs: 0, lastArrivalUs: arrivalUs };
    }
    const observed = arrivalUs - ptsUs;
    const jitterUs = Math.max(0, observed - clock.baseOffsetUs);
    const elapsedUs = Math.max(0, arrivalUs - clock.lastArrivalUs);
    let nextJitter;
    if (jitterUs > clock.jitterUs) {
        nextJitter = Math.min(maxJitterUs, jitterUs);           // fast attack
    } else {
        const decayed = Math.max(0, clock.jitterUs - elapsedUs * decayRate);
        nextJitter = Math.max(jitterUs, decayed);              // slow release
    }
    return {
        baseOffsetUs: clock.baseOffsetUs,
        jitterUs: nextJitter,
        lastArrivalUs: arrivalUs
    };
}

// Pure: the wall-clock instant at which one frame must reach the pipe.
function playoutDueUs(ptsUs, clock, marginUs) {
    // Reserve the timer margin even on a late arrival. The remaining
    // prebuffer is already paid for: jitter covered by it must not delay
    // the first frame of a burst a second time.
    return ptsUs + clock.baseOffsetUs
        + Math.max(marginUs, clock.jitterUs + PLAYOUT_MARGIN_US);
}

// Pure emergency predicate: is the WHOLE queue stale, including its newest
// frame? A queue whose HEAD is old is normal — a batch covers hundreds of
// milliseconds of media, so its head is old by construction while its tail is
// perfectly fresh. The old resync tested the head and therefore fired on every
// healthy batch, discarding the fresh tail. Callers pass the newest frame's
// due time as `newestDueUs`; the older positional arguments are kept so the
// six-argument form (head-only) still behaves as before.
function videoNeedsResync(nowUs, mediaStartUs, firstPtsUs, headPtsUs, queuedFrames, lateUs, newestPtsUs) {
    if (mediaStartUs === null || queuedFrames < 2) return false;
    const newest = Number.isFinite(newestPtsUs) ? newestPtsUs : headPtsUs;
    const dueUs = mediaStartUs + (newest - firstPtsUs);
    return nowUs - dueUs > lateUs;
}

// A POST is an ordered sequence of complete frames. Keep only one partial
// frame, copying each fragment once even when a large IDR spans many reads.
function createFrameReader(onFrame) {
    const header = Buffer.allocUnsafe(HEADER_BYTES);
    let used = 0;
    let payload = null;
    let filled = 0;
    return {
        get partial() { return used !== 0; },
        push(chunk) {
            let offset = 0;
            while (offset < chunk.length) {
                if (used < HEADER_BYTES) {
                    const count = Math.min(HEADER_BYTES - used, chunk.length - offset);
                    chunk.copy(header, used, offset, offset + count);
                    used += count;
                    offset += count;
                    if (used < HEADER_BYTES) return;
                }
                const length = header.readUInt32BE(1);
                if (length > MAX_FRAME_BYTES) throw new RangeError(
                    `Protocol error: frame length ${length} exceeds the limit.`);
                const count = Math.min(length - filled, chunk.length - offset);
                if (!payload && count === length) {
                    payload = chunk.subarray(offset, offset + count);
                } else {
                    if (!payload) payload = Buffer.allocUnsafe(length);
                    chunk.copy(payload, filled, offset, offset + count);
                }
                offset += count;
                filled += count;
                if (filled < length) return;
                const timestamp = Number(header.readBigUInt64BE(5));
                if (!Number.isSafeInteger(timestamp)) throw new RangeError(
                    "Protocol error: frame timestamp exceeds the safe integer range.");
                const keepReading = onFrame(header[0], payload, timestamp);
                used = filled = 0;
                payload = null;
                if (keepReading === false) return;
            }
        }
    };
}

// Preserve media spacing while letting an elevated offset actually decay.
// A full-frame minimum gap would permanently latch the largest jitter spike.
function releaseTime(dueUs, previousUs, stepUs) {
    return Math.max(dueUs, previousUs + stepUs * (1 - PLAYOUT_DECAY_RATE));
}

// Normalize a publisher clock once at ingress. Preserve real gaps and
// rounded frame grids, but do not allow a reset or a bogus far-future PTS
// to park the write timer for hours. Missing timestamps advance one slot.
function videoTimestamp(clock, rawUs, arrivalUs, stepUs, maxLeadUs) {
    const valid = Number.isSafeInteger(rawUs) && rawUs > 0;
    if (clock.originUs === undefined) {
        clock.originUs = arrivalUs;
        clock.lastUs = 0;
        clock.offsetUs = valid ? rawUs : null;
        clock.repairs = 0;
        return 0;
    }
    const fallback = clock.lastUs + stepUs;
    if (valid && clock.offsetUs === null) clock.offsetUs = rawUs - fallback;
    let next = valid ? rawUs - clock.offsetUs : fallback;
    if (next <= clock.lastUs || next > arrivalUs - clock.originUs + maxLeadUs) {
        next = fallback;
        clock.offsetUs = valid ? rawUs - next : null;
        clock.repairs++;
    }
    clock.lastUs = next;
    return next;
}

// WebCodecs can feed the relay 44 Mbps on a 6 Mbps profile. The target
// applies after re-encoding. A remote buffer must fit the incoming rate
// during its 720 ms playout window plus a batch and a keyframe. This is
// a ceiling, not a preallocation. The time and frame limits still apply.
function queueByteBudget(config, marginUs) {
    const inputBitrate = config.remote ? MAX_VIDEO_BITRATE : config.bitrate;
    return Math.max(VIDEO_QUEUE_LIMIT,
        Math.ceil(inputBitrate / 8 * (marginUs / 1e6 + 0.5)));
}

// Called only after removing a reference. A queued IDR is already a repair,
// so the publisher should not produce another expensive keyframe in that case.
function repairVideoQueue(session) {
    session.needKeyframe = true;
    while (session.videoQueue.length) {
        const item = session.videoQueue[0];
        if (containsIdr(item.payload)) {
            session.needKeyframe = false;
            return;
        }
        session.videoQueue.shift();
        session.videoQueueBytes -= item.payload.length;
        session.droppedVideo++;
    }
}

function createStudioIngest(options = {}) {
    const sessions = new Map();
    let activeId = null;
    const ffmpegPath = options.ffmpegPath || defaultFfmpegPath();
    const rtspUrl = options.rtspUrl || process.env.STUDIO_RTSP_URL || DEFAULT_RTSP_URL;
    const log = options.log || ((line) => console.log(line));

    function statusJson(session) {
        const ffmpeg = session.ffmpeg;
        return {
            id: session.id,
            state: session.state,
            error: session.error || null,
            // Expose only fully committed batches. A partial POST can
            // advance the parser without committing its sequence.
            // No request owns the parser. An idle cursor lets a sequenced
            // sender distinguish a lost POST from a slow in-progress one.
            idleBatch: session.batchCursor && !session.uploading
                ? session.batchCursor.next : undefined,
            uploadAck: session.batchCursor && session.batchCursor.next > 0
                ? {batch: session.batchCursor.next - 1, frames: session.batchCursor.previous}
                : undefined,
            remote: session.config.remote,
            lateDropUs: session.lateDropUs,
            playoutDelayUs: session.playoutDelayUs,
            jitterUs: Math.round((session.playoutClock
                && session.playoutClock.jitterUs) || 0),
            audio: session.config.audio,
            audioBitrate: session.config.audioBitrate,
            videoEncoder: session.videoEncoder || 'copy',
            relayScaling: Boolean(session.relayScaling),
            video: {
                width: session.config.width,
                height: session.config.height,
                fps: session.config.fps,
                bitrate: session.config.bitrate
            },
            cbr: session.config.cbr,
            startedAt: session.startedAt,
            uptimeMs: session.startedAt ? Date.now() - session.startedAt : 0,
            videoBytes: session.videoBytes,
            audioBytes: session.audioBytes,
            videoFrames: session.videoFrames,
            receivedVideo: session.receivedVideo,
            queuedVideo: session.videoQueue.length,
            queuedVideoBytes: session.videoQueueBytes,
            queuedAudioBytes: session.pendingAudioBytes,
            timestampRepairs: session.videoClock.repairs || 0,
            pipeBackpressure: session.pipeBackpressure,
            audioFrames: session.audioFrames,
            droppedVideo: session.droppedVideo,
            droppedAudio: session.droppedAudio,
            resyncs: session.resyncs,
            needKeyframe: session.needKeyframe,
            connected: {
                video: Boolean(session.videoSocket && !session.videoSocket.destroyed),
                audio: !session.config.audio
                    || Boolean(session.audioSocket && !session.audioSocket.destroyed)
            },
            ffmpeg: {
                pid: ffmpeg && ffmpeg.pid ? ffmpeg.pid : null,
                running: Boolean(ffmpeg && ffmpeg.exitCode === null && !ffmpeg.killed),
                code: ffmpeg ? ffmpeg.exitCode : null,
                stderr: session.stderrTail
            }
        };
    }

    function writeJson(res, status, body, headOnly) {
        if (!res || res.writableEnded || res.destroyed) return;
        const payload = JSON.stringify(body);
        res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
            'Content-Length': Buffer.byteLength(payload)
        });
        res.end(headOnly ? undefined : payload);
    }

    function noteStderr(session, chunk) {
        const text = chunk.toString('utf8');
        session.stderrTail = (session.stderrTail + text).slice(-4096);
        if (options.echoStderr) process.stderr.write(text);
        // FFmpeg 7 can terminate its muxer yet keep the overall process
        // blocked on the next input read. A takeover may be the last input
        // we ever get. Match the fatal output diagnostic across pipe chunks,
        // never a generic warning, an input error or an intentional stop.
        if (session.stopping || session.finalized) return;
        const fatal = session.stderrTail.match(
            /(?:Error submitting a packet to the muxer|av_interleaved_write_frame\(\)|Error writing trailer)[^\r\n]*(?:Broken pipe|Connection reset by peer|Connection refused)/i);
        if (fatal) failSession(session, `FFmpeg output failed: ${fatal[0]}`);
    }

    function clearTimers(session) {
        if (session.idleTimer) clearTimeout(session.idleTimer);
        if (session.stallTimer) clearInterval(session.stallTimer);
        if (session.killTimer) clearTimeout(session.killTimer);
        if (session.finalizeTimer) clearTimeout(session.finalizeTimer);
        if (session.reapTimer) clearTimeout(session.reapTimer);
        if (session.videoTimer) clearTimeout(session.videoTimer);
        session.idleTimer = null;
        session.stallTimer = null;
        session.killTimer = null;
        session.finalizeTimer = null;
        session.reapTimer = null;
        session.videoTimer = null;
    }

    function closePipeServer(server) {
        if (!server) return;
        try { server.close(); } catch (_) { /* already closed */ }
        for (const socket of server.__sockets || []) {
            try { socket.destroy(); } catch (_) { /* already gone */ }
        }
    }

    function reap(session) {
        clearTimers(session);
        closePipeServer(session.videoServer);
        closePipeServer(session.audioServer);
        session.videoSocket = null;
        session.audioSocket = null;
        if (sessions.get(session.id) === session) sessions.delete(session.id);
        if (activeId === session.id) activeId = null;
    }

    // FFmpeg can exit without a preceding stop. Neither path should retain
    // the parser or queued media while a failed session awaits a status poll.
    function releaseIngest(session) {
        if (session.cancelUpload) session.cancelUpload();
        session.videoQueue.length = 0;
        session.videoQueueBytes = 0;
        session.pendingAudio.length = 0;
        session.pendingAudioBytes = 0;
    }

    // The single teardown path, reachable from the ffmpeg 'exit' event, from
    // the post-stop kill timer, and (critically) from sessions that never got
    // an ffmpeg at all — a pipe-name collision or a missing binary fails before
    // there is any 'exit' event to listen for. Without this the failed entry
    // and its pipe servers would live until process exit.
    function finalizeSession(session) {
        if (session.finalized) return;
        session.finalized = true;
        session.stopping = true;
        releaseIngest(session);
        clearTimers(session);
        closePipeServer(session.videoServer);
        closePipeServer(session.audioServer);
        session.videoSocket = null;
        session.audioSocket = null;
        if (session.state === 'failed') {
            // Keep the error readable for the client's next status poll; delete
            // it a bit later so a dead entry cannot accumulate.
            session.reapTimer = setTimeout(() => reap(session), FAILED_SESSION_TTL_MS);
            if (session.reapTimer.unref) session.reapTimer.unref();
        } else {
            reap(session);
        }
    }

    function killFfmpeg(session, signal) {
        const ffmpeg = session.ffmpeg;
        if (!ffmpeg || ffmpeg.exitCode !== null || ffmpeg.killed) return;
        try {
            // On Windows child.kill() is TerminateProcess; ffmpeg's own RTSP
            // teardown never gets a chance to run. That is still better than a
            // leaked publisher, and MediaMTX frees the path on disconnect.
            ffmpeg.kill(signal || 'SIGKILL');
        } catch (_) { /* already exited */ }
    }

    function finishSession(session, reason) {
        if (session.stopping) return;
        session.stopping = true;
        session.stopReason = reason;
        releaseIngest(session);
        if (session.state !== 'failed') session.state = 'stopping';
        clearTimers(session);

        // Give ffmpeg EOF so its RTSP muxer can close the session politely.
        // Then kill it if it is still alive, because a stuck RTSP write would
        // otherwise hold this process's pipe servers forever.
        try { if (session.videoSocket) session.videoSocket.end(); } catch (_) { /* closed */ }
        try { if (session.audioSocket) session.audioSocket.end(); } catch (_) { /* closed */ }

        session.killTimer = setTimeout(() => {
            killFfmpeg(session, 'SIGKILL');
        }, 1500);
        if (session.killTimer.unref) session.killTimer.unref();

        // If ffmpeg exits, its 'exit' handler finalises first. If it never
        // spawned (or is wedged somewhere that even SIGKILL cannot reach), this
        // is the backstop that actually releases the pipe servers.
        session.finalizeTimer = setTimeout(() => finalizeSession(session), 3000);
        if (session.finalizeTimer.unref) session.finalizeTimer.unref();
    }

    function failSession(session, message) {
        if (session.state === 'failed') return;
        session.state = 'failed';
        session.error = message;
        log(`[StudioIngest] ${session.id} failed: ${message}`);
        finishSession(session, 'failed');
    }

    function flushAudioQueue(session) {
        const socket = session.audioSocket;
        if (!socket || socket.destroyed || session.stopping || session.audioBlocked) return;
        while (session.pendingAudio.length) {
            const payload = session.pendingAudio.shift();
            session.pendingAudioBytes = Math.max(0, session.pendingAudioBytes - payload.length);
            session.audioProgressUs = monotonicUs();
            if (!socket.write(payload)) {
                session.audioBlocked = true;
                socket.once('drain', () => {
                    if (session.audioSocket !== socket) return;
                    session.audioBlocked = false;
                    flushAudioQueue(session);
                });
                return;
            }
        }
    }

    function writeAudio(session, payload) {
        if (!session.config.audio) return;
        session.audioBytes += payload.length;
        session.audioFrames += 1;
        session.lastAudioAt = Date.now();
        // Keep a single FIFO across startup and drain events. A fresh sample
        // must never jump ahead of PCM left over from a blocked write.
        session.pendingAudio.push(payload);
        session.pendingAudioBytes += payload.length;
        flushAudioQueue(session);
        while (session.pendingAudioBytes > MAX_PENDING_AUDIO && session.pendingAudio.length) {
            const dropped = session.pendingAudio.shift();
            session.pendingAudioBytes -= dropped.length;
            session.droppedAudio++;
        }
        // The parser can return a view into a whole mixed audio/video POST.
        // Only detach PCM that survived both immediate writes and eviction.
        // A dedicated allocation keeps retained bytes within the queue budget.
        const tail = session.pendingAudio.length - 1;
        if (tail >= 0 && session.pendingAudio[tail] === payload
                && payload.buffer.byteLength > payload.length) {
            const pcm = Buffer.allocUnsafeSlow(payload.length);
            payload.copy(pcm);
            session.pendingAudio[tail] = pcm;
        }
    }

    function scheduleVideoPump(session, delayMs) {
        session.videoTimer = setTimeout(() => {
            session.videoTimer = null;
            pumpVideo(session);
        }, Math.max(1, delayMs));
        if (session.videoTimer.unref) session.videoTimer.unref();
    }

    // The due time paces delivery. The transport stream carries the original
    // presentation timestamp even when a late timer releases several frames.
    function pumpVideo(session) {
        if (session.videoTimer || session.videoBlocked || session.stopping) return;
        const socket = session.videoSocket;
        if (!socket || socket.destroyed) return;

        // Emergency only: EVERY queued frame is stale, including the newest.
        // A normal batch has an old head and a fresh tail, so this stays false
        // on a healthy link. Testing the head instead was the bug that dropped
        // ~18 fresh frames every 300ms.
        const resyncNowUs = monotonicUs();
        if (session.videoQueue.length >= 2) {
            const head = session.videoQueue[0];
            const tail = session.videoQueue[session.videoQueue.length - 1];
            if (videoNeedsResync(resyncNowUs, 0, 0, head.dueUs,
                    session.videoQueue.length, session.lateDropUs, tail.dueUs)) {
                const staleCount = session.videoQueue.length - 1;
                while (session.videoQueue.length > 1) {
                    const stale = session.videoQueue.shift();
                    session.videoQueueBytes -= stale.payload.length;
                }
                session.droppedVideo += staleCount;
                repairVideoQueue(session);
                session.resyncs += 1;
                log(`[StudioIngest] The video pipe was wedged for `
                    + `${Math.round((resyncNowUs - tail.dueUs) / 1000)}ms; `
                    + `dropped ${staleCount} stale frames and requested an IDR.`);
            }
        }

        let writes = 0;
        while (session.videoQueue.length) {
            const item = session.videoQueue[0];
            const nowUs = monotonicUs();
            const decision = pacingDecision(nowUs, item.dueUs, session.lateDropUs);
            if (decision === 'drop') {
                // The pipe stalled long enough that this frame has missed
                // its live playout window. Request a fresh reference frame.
                session.videoQueue.shift();
                session.videoQueueBytes -= item.payload.length;
                session.droppedVideo += 1;
                repairVideoQueue(session);
                continue;
            }
            if (decision === 'wait') {
                scheduleVideoPump(session, Math.ceil((item.dueUs - nowUs) / 1000));
                return;
            }
            if (writes >= session.writesPerTurn) {
                // Yield between batches of due frames so other requests can run.
                scheduleVideoPump(session, VIDEO_MIN_WRITE_GAP_MS);
                return;
            }

            session.videoQueue.shift();
            session.videoQueueBytes -= item.payload.length;
            // Clearing on an IDR is what stops the client being asked for a
            // keyframe on every status poll after a single drop.
            if (session.needKeyframe && containsIdr(item.payload)) session.needKeyframe = false;
            // A false write has already accepted THIS packet. Wait for
            // drain before removing another one from the timed queue. That
            // keeps late-drop and IDR repair in control of the backlog.
            session.videoProgressUs = nowUs;
            if (!socket.write(session.muxVideo(item.payload, item.ptsUs))) {
                session.pipeBackpressure++;
                session.videoBlocked = true;
                socket.once('drain', () => {
                    if (session.videoSocket !== socket) return;
                    session.videoBlocked = false;
                    pumpVideo(session);
                });
                return;
            }
            writes += 1;

            // Keep writing while the next frame is already due. A coarse
            // Windows timer fires in 15.6ms steps, so one frame per turn
            // under-runs 60fps by construction. A frame still in the future
            // gets a timer; several frames due at once are written now, which
            // is what keeps the relay's queue from growing without bound.
            if (session.videoQueue.length) {
                const next = session.videoQueue[0];
                const afterUs = monotonicUs();
                if (next.dueUs > afterUs) {
                    scheduleVideoPump(
                        session,
                        Math.max(VIDEO_MIN_WRITE_GAP_MS, Math.ceil((next.dueUs - afterUs) / 1000))
                    );
                    return;
                }
                continue;
            }
            return;
        }
    }

    function writeVideo(session, payload, ptsUs) {
        // Native Studio already encodes once at the selected rate. Limit the
        // bytes we will forward irrespective of the client's timestamps.
        if (session.copyBudget) {
            const budget = session.copyBudget;
            const now = monotonicUs();
            budget.bytes = Math.min(budget.capacity,
                budget.bytes + (now - budget.at) * budget.bytesPerUs) - payload.length;
            budget.at = now;
            if (budget.bytes < 0) {
                failSession(session, 'Native video exceeded the negotiated upload bitrate.');
                return;
            }
        }
        session.videoBytes += payload.length;
        session.videoFrames += 1;
        session.receivedVideo += 1;
        session.lastVideoAt = Date.now();

        const step = 1000000 / session.config.fps;
        const arrivalUs = monotonicUs();
        const pts = videoTimestamp(session.videoClock, ptsUs, arrivalUs, step, session.maxQueueSpanUs);

        // The client answered the keyframe request. Clear it on RECEIPT, not
        // only when the IDR is eventually written: otherwise every batch
        // response in between re-arms forceKeyframe and the encoder emits a
        // run of IDRs (a bitrate spike and a visible stutter).
        if (session.needKeyframe) {
            if (!containsIdr(payload)) {
                session.droppedVideo++;
                return;
            }
            session.needKeyframe = false;
        }

        // Fix this frame's release time NOW. It must not be recomputed later:
        // a rising jitter estimate would otherwise retroactively postpone
        // frames already queued, and a falling one would release them in a
        // burst on the same clock tick.
        session.playoutClock = advancePlayoutClock(
            session.playoutClock, arrivalUs, pts,
            session.maxJitterUs, PLAYOUT_DECAY_RATE);
        // Only tunnel buffering is available to absorb network jitter.
        // Local PCM lead is an interleaving requirement on every frame.
        const dueUs = session.config.remote
            ? playoutDueUs(pts, session.playoutClock, session.playoutMarginUs)
            : playoutDueUs(pts, session.playoutClock, PLAYOUT_MARGIN_US) + session.playoutDelayUs;

        // Keep delivery ordered when the jitter offset changes or an older
        // publisher sends irregular media timestamps.
        const releaseUs = Math.min(arrivalUs + session.maxQueueSpanUs,
            releaseTime(dueUs, session.lastReleaseUs, step));
        session.lastReleaseUs = releaseUs;

        session.videoQueue.push({ payload, ptsUs: pts, dueUs: releaseUs });
        session.videoQueueBytes += payload.length;

        // Bound the queue by MEDIA TIME as well as bytes. The byte cap alone
        // allows 4MB (~8s at 4Mbps) of stale video to accumulate behind a
        // wedged pipe; shedding the oldest half and asking for an IDR is the
        // only way back to the live edge. Hysteresis avoids dropping one frame
        // per arrival once the cap is reached.
        const headPtsUs = session.videoQueue[0].ptsUs;
        if (pts - headPtsUs > session.maxQueueSpanUs) {
            const keepFrom = pts - Math.floor(session.maxQueueSpanUs / 2);
            while (session.videoQueue.length > 1
                    && session.videoQueue[0].ptsUs < keepFrom) {
                const dropped = session.videoQueue.shift();
                session.videoQueueBytes -= dropped.payload.length;
                session.droppedVideo += 1;
            }
            session.needKeyframe = true;
        }
        while ((session.videoQueueBytes > session.queueByteLimit
                || session.videoQueue.length > session.queueFrameLimit) && session.videoQueue.length > 1) {
            const dropped = session.videoQueue.shift();
            session.videoQueueBytes -= dropped.payload.length;
            session.droppedVideo += 1;
            session.needKeyframe = true;
        }
        if (session.needKeyframe) repairVideoQueue(session);
        pumpVideo(session);
    }

    function dispatchFrame(session, type, payload, ptsUs) {
        session.lastActivityUs = monotonicUs();
        if (type === VIDEO) {
            // A session is live only when a valid frame actually reached the
            // relay. The request headers alone are not evidence: on a remote
            // uplink the body can still be in flight for seconds, and claiming
            // Live then shows the operator a broadcast no viewer can join.
            if (session.state === 'starting') markLive(session);
            writeVideo(session, payload, ptsUs);
            return;
        }
        if (type === AUDIO) {
            if (session.state === 'starting') markLive(session);
            writeAudio(session, payload);
        }
        // Unknown types are ignored on purpose: the client and this relay do
        // not have to be upgraded together.
    }

    // A session goes live when its first batch arrives. The stall timer starts
    // here rather than at session creation so a slow first encoded frame is not
    // mistaken for a dead stream.
    function markLive(session) {
        if (session.state !== 'starting') return;
        if (session.idleTimer) clearTimeout(session.idleTimer);
        session.idleTimer = null;
        session.state = 'live';
        session.startedAt = Date.now();          // wall clock, for display only
        // The stall timer must run on the MONOTONIC clock for the same reason
        // frame pacing does: an NTP correction or a laptop sleep/resume steps
        // Date.now() by tens of seconds in one tick, which used to fail a
        // perfectly healthy session and kill its publisher (black screen for
        // every viewer) with no restart until the operator noticed.
        session.lastActivityUs = monotonicUs();
        session.videoProgressUs = session.audioProgressUs = session.lastActivityUs;
        session.stallTimer = setInterval(() => {
            if (monotonicUs() - session.lastActivityUs > INGEST_STALL_MS * 1000) {
                failSession(session, 'The browser stopped sending data.');
                return;
            }
            const stalled = stalledPipe(session, monotonicUs());
            if (stalled) {
                failSession(session, `The ${stalled} input to FFmpeg stopped progressing.`);
            }
        }, 5000);
        if (session.stallTimer.unref) session.stallTimer.unref();
    }

    function ignoreUploadError() {}

    // One finite POST containing whole framed messages. Chromium refuses a
    // ReadableStream request body over HTTP/1.1, so the browser sends a batch
    // and waits for this response before composing the next one. That wait is
    // the transport's backpressure signal.
    function handleBatch(req, res, session, token, sequence) {
        if (!tokenMatches(session.token, token)) {
            writeJson(res, 403, { error: 'Invalid or missing session token.' });
            return;
        }
        if (session.state !== 'starting' && session.state !== 'live') {
            writeJson(res, 409, {
                error: session.error || `Session is ${session.state}.`,
                state: session.state
            });
            return;
        }
        session.lastActivityUs = monotonicUs();

        const cursor = session.batchCursor;
        const batchId = cursor && sequence !== null && /^(0|[1-9][0-9]*)$/.test(sequence)
            ? Number(sequence) : null;
        if (cursor && (!Number.isSafeInteger(batchId) || batchId > cursor.next || batchId < cursor.next - 1)) {
            writeJson(res, 409, {error: 'Unexpected upload sequence.'});
            req.resume();
            return;
        }
        if (session.uploading) {
            writeJson(res, cursor ? 425 : 409, { error: 'Another batch is still uploading.' });
            req.resume();
            return;
        }
        // A retry always contains the SAME immutable Blob. Remember only
        // the number of complete frames dispatched before a broken upload.
        // Never repeat PCM or send a duplicate H.264 reference to FFmpeg.
        const duplicate = cursor && batchId === cursor.next - 1;
        const skip = cursor ? (duplicate ? cursor.previous : cursor.committed) : 0;
        session.uploading = req;
        session.cancelUpload = () => reject(409, session.error || 'Studio session stopped.');
        function release() {
            req.removeListener('data', onData);
            req.removeListener('end', onEnd);
            req.removeListener('aborted', release);
            req.removeListener('error', release);
            if (session.uploading === req) {
                session.uploading = null;
                session.cancelUpload = null;
            }
        }
        // IncomingMessage can emit error after aborted, even after release.
        req.once('error', ignoreUploadError);
        req.once('aborted', release);
        req.once('error', release);
        let responded = false;
        let frames = 0;

        function reject(status, message) {
            if (responded) return;
            responded = true;
            release();
            writeJson(res, status, { error: message || session.error || 'The relay rejected this batch.' });
            // Keep draining. The client is waiting for this response, and
            // cutting the socket mid-upload only produces a vaguer error.
            req.resume();
        }

        const reader = createFrameReader((type, payload, ptsUs) => {
            // Validate known media before advancing the retry cursor. A bad
            // suffix must not acknowledge dropped samples or replay the prefix.
            if (type === VIDEO && payload.length === 0) {
                reject(400, 'Protocol error: empty video frame.');
                return false;
            }
            if (type === AUDIO && (!payload.length || payload.length % 4 !== 0)) {
                reject(400, 'Protocol error: expected whole stereo s16le PCM samples.');
                return false;
            }
            frames += 1;
            if (frames <= skip) return true;
            if (duplicate) {
                reject(409, 'Batch replay changed length.');
                return false;
            }
            dispatchFrame(session, type, payload, ptsUs);
            if (cursor) cursor.committed = frames;
            if (session.state !== 'live') {
                reject(409, session.error || `Session is ${session.state}.`);
                return false;
            }
            return true;
        });
        function onData(chunk) {
            if (responded) return;
            if (session.stopping) {
                reject(409, session.error || 'Session stopped.');
                return;
            }
            session.lastActivityUs = monotonicUs();
            try {
                reader.push(chunk);
            } catch (err) {
                reject(400, err.message);
                failSession(session, err.message);
            }
        }

        function onEnd() {
            release();
            if (responded) return;
            if (session.stopping) {
                reject(409, session.error || 'Session stopped.');
                return;
            }
            if (cursor && (!frames || frames < skip)) {
                reject(409, 'Batch replay is incomplete.');
                return;
            }
            if (reader.partial) {
                reject(400, 'Protocol error: a batch ended in the middle of a frame.');
                return;
            }
            if (session.state !== 'live') {
                reject(409, session.error || `Session is ${session.state}.`);
                return;
            }
            if (cursor && !duplicate) {
                cursor.previous = frames;
                cursor.committed = 0;
                cursor.next++;
            }
            responded = true;
            // The batch response is the fastest possible keyframe request: the
            // client sees it on the very next POST (~16ms) instead of waiting
            // for the 900ms status poll, so a dropped delta frame repairs the
            // H.264 reference chain before the viewer notices a freeze.
            writeJson(res, 200, {
                ok: true,
                batch: cursor ? batchId : undefined,
                frames,
                droppedVideo: session.copyBudget ? session.droppedVideo : undefined,
                needKeyframe: Boolean(session.needKeyframe)
            });
        }

        req.once('end', onEnd);
        req.on('data', onData);
    }

    async function createSession(input) {
        const config = normaliseConfig(input);
        if (activeId) {
            const previous = sessions.get(activeId);
            if (previous && !previous.stopping) {
                finishSession(previous, 'replaced');
                // The old ffmpeg must be gone before the new one connects to
                // MediaMTX, or the two publishers race for the `live` path and
                // the loser can re-take it after the winner is live.
                killFfmpeg(previous, 'SIGKILL');
            }
        }

        const id = crypto.randomBytes(8).toString('hex');
        const token = crypto.randomBytes(24).toString('hex');
        const playoutDelayUs = config.remote ? REMOTE_PLAYOUT_DELAY_US
            : (config.audio ? LOCAL_AUDIO_LEAD_US : 0);
        const session = {
            id,
            token,
            config,
            lateDropUs: config.remote ? REMOTE_VIDEO_LATE_DROP_US : VIDEO_LATE_DROP_US,
            playoutDelayUs,
            playoutMarginUs: PLAYOUT_MARGIN_US + playoutDelayUs,
            maxJitterUs: config.remote ? MAX_JITTER_REMOTE_US : MAX_JITTER_LOCAL_US,
            maxQueueSpanUs: config.remote
                ? MAX_QUEUE_SPAN_REMOTE_US : MAX_QUEUE_SPAN_LOCAL_US,
            playoutClock: null,
            lastReleaseUs: 0,
            state: 'starting',
            error: null,
            createdAt: Date.now(),
            startedAt: null,
            lastActivityUs: monotonicUs(),
            lastVideoAt: 0,
            lastAudioAt: 0,
            videoBytes: 0,
            audioBytes: 0,
            videoFrames: 0,
            receivedVideo: 0,
            audioFrames: 0,
            droppedVideo: 0,
            droppedAudio: 0,
            resyncs: 0,
            needKeyframe: false,
            videoQueue: [],
            writesPerTurn: writesPerTurn(config.fps),
            muxVideo: createVideoTransportStream(),
            videoQueueBytes: 0,
            videoTimer: null,
            batchCursor: input && input.sequenced === true ? {next:0, committed:0, previous:0} : null,
            videoClock: {},
            pipeBackpressure: 0,
            videoBlocked: false,
            pendingAudio: [],
            pendingAudioBytes: 0,
            stderrTail: '',
            videoEncoder: 'copy',
            ffmpeg: null,
            videoServer: null,
            audioServer: null,
            videoSocket: null,
            audioSocket: null,
            stopping: false,
            finalized: false,
            stopReason: null
        };
        sessions.set(id, session);
        activeId = id;

        const inherited = process.platform !== 'win32';
        session.queueByteLimit = queueByteBudget(config, session.playoutMarginUs);
        session.queueFrameLimit = Math.ceil(config.fps * session.maxQueueSpanUs / 1e6) + 1;
        const videoPath = inherited ? 'pipe:3' : pipeName(id, 'v');
        const audioPath = inherited ? 'pipe:4' : pipeName(id, 'a');

        function attachPipeServer(sessionKey, onSocket) {
            const server = net.createServer((socket) => {
                if (session[`${sessionKey}Socket`]) {
                    // ffmpeg opens each input exactly once. A second client is
                    // either a stale reconnect or something that is not ffmpeg.
                    socket.destroy();
                    return;
                }
                session[`${sessionKey}Socket`] = socket;
                if (!server.__sockets) server.__sockets = new Set();
                server.__sockets.add(socket);
                socket.on('close', () => {
                    server.__sockets.delete(socket);
                    if (session[`${sessionKey}Socket`] === socket) {
                        session[`${sessionKey}Socket`] = null;
                    }
                });
                socket.on('error', () => { /* close follows */ });
                onSocket(socket);
            });
            server.on('error', (err) => {
                failSession(session, `Named pipe ${sessionKey} failed: ${err.message}`);
            });
            server.listen(sessionKey === 'video' ? videoPath : audioPath);
            return server;
        }

        if (!inherited) session.videoServer = attachPipeServer('video', () => {
            session.videoBlocked = false;
            // ffmpeg can take a moment to open its inputs. Frames queued while
            // it was starting must not be judged stale by the late-drop path:
            // shift the whole queue's release times forward by the startup
            // delay, preserving their spacing (and therefore the frame rate).
            if (session.videoQueue.length) {
                const nowUs = monotonicUs();
                const shiftUs = nowUs - session.videoQueue[0].dueUs;
                if (shiftUs > 0) {
                    for (const frame of session.videoQueue) frame.dueUs += shiftUs;
                    session.lastReleaseUs += shiftUs;
                }
            }
            pumpVideo(session);
        });
        if (!inherited && config.audio) {
            session.audioServer = attachPipeServer('audio', () => {
                session.audioBlocked = false;
                flushAudioQueue(session);
            });
        }

        const args = [
            '-hide_banner', '-loglevel', 'warning', '-nostdin',
            // PAT/PMT and SPS/PPS arrive at startup. Bound probing so
            // ffmpeg opens the audio input before seconds of PCM pile up.
            '-analyzeduration', '250000', '-probesize', '1048576',
            // Let the demuxer keep reading through short encoder stalls. A
            // blocked pipe can otherwise lose a reference frame and its GOP.
            '-thread_queue_size', String(Math.ceil(config.fps / 4)),
            '-f', 'mpegts', '-i', videoPath
        ];
        if (config.audio) {
            // Deliberately NOT wallclock-stamped: PCM timestamps come from the
            // sample count. Adding wallclock here produced non-monotonic DTS
            // and "Queue input is backward in time" from the RTSP muxer.
            args.push('-thread_queue_size', '16', '-analyzeduration', '100000',
                '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', audioPath);
        }
        args.push('-map', '0:v:0');
        if (config.audio) {
            args.push(
                '-map', '1:a:0',
                '-c:a', 'libopus',
                '-b:a', String(config.audioBitrate),
                // libopus defaults to VBR, which undershoots on quiet audio
                // and made the Audio bitrate control look inert. Force CBR so
                // the selected rate is what the viewer actually receives.
                '-vbr', 'off',
                '-ar', '48000', '-ac', '2',
                '-application', 'lowdelay'
            );
        }
        if (!fs.existsSync(ffmpegPath) && ffmpegPath !== 'ffmpeg') {
            failSession(session, `ffmpeg was not found at ${ffmpegPath}.`);
            return Promise.resolve(session);
        }

        // Host-only choice. Re-encoding enforces the configured rate on
        // browsers that ignore bitrate. A known-good encoder can instead
        // retain its bitstream and avoid the second decode/encode entirely.
        // A second 4K60 encode costs a full decode and 498 million pixels/s.
        // Keep rate enforcement on browser sessions. Desktop NVENC supplies
        // low-delay, no-B-frame Annex B with an explicit VBV and GOP.
        const nativeCopy = !process.env.STUDIO_VIDEO_MODE && input?.videoSource === 'desktop-nvenc'
            && input.sequenced === true && config.fps >= 30;
        if (nativeCopy) {
            const capacity = Math.max(1024 * 1024, config.bitrate * 3 / 8);
            session.copyBudget = {capacity, bytes: capacity, at: monotonicUs(),
                bytesPerUs: config.bitrate * 1.12 / 8000000};
        }
        const copy = process.env.STUDIO_VIDEO_MODE === 'copy' || nativeCopy;
        session.relayScaling = !copy && canScaleAtRelay(config, input);
        // High-rate video can saturate the host even without scaling. Keep
        // decode and re-encode on the GPU whenever this exact profile works.
        const gpu = !copy && (session.relayScaling || preferGpuRelay(config))
            && await probeGpuEncoder(ffmpegPath, config, session.relayScaling);
        const videoEncoder = copy ? null : gpu ? UHD_ENCODER : await getVideoEncoder(ffmpegPath);
        // The probe is asynchronous, so a second broadcast can start while it
        // runs. createSession() deliberately finishes the old session before
        // building the new one; without this check the superseded attempt
        // would still spawn its own ffmpeg and fight the winner for `live`.
        if (session.stopping || session.finalized || activeId !== id) {
            throw new Error('A newer broadcast replaced this one before it started.');
        }
        if (session.relayScaling && !videoEncoder) {
            failSession(session, 'No host encoder is available for 4K scaling. Choose Match source.');
            return session;
        }
        session.videoEncoder = videoEncoder ? videoEncoder.name : 'copy';
        if (videoEncoder) {
            const threads = relayThreadBudget(videoEncoder.name, os.availableParallelism?.());
            args.unshift(...threads.input);
            if (gpu) {
                args.unshift('-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda',
                    '-threads:v', '1', '-extra_hw_frames', '8');
                if (session.relayScaling) args.push('-vf', UHD_FILTER);
            } else if (session.relayScaling) {
                args.push('-vf', 'scale=3840:2160:flags=fast_bilinear');
            }
            // One-second GOPs match the browser's cadence, so a viewer who
            // joins mid-stream waits no longer than before. CBR plus a small
            // buffer is what makes the selected bitrate the rate that actually
            // leaves the host, not just the number on the slider.
            args.push(
                '-c:v', videoEncoder.name,
                ...threads.output,
                ...relayVideoArgs(videoEncoder, config),
                ...relayRateControl(videoEncoder.name, config),
                '-sc_threshold', '0',
                '-pix_fmt', gpu ? 'cuda' : 'yuv420p',
                '-g', String(Math.max(1, Math.round(config.fps))),
                // GOP length alone is a frame count. At 8 actual fps a
                // nominal 60-frame GOP makes a new viewer wait 7.5 seconds.
                '-force_key_frames', 'expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+1))',
                '-enc_time_base', '1:90000',
                '-fps_mode', 'passthrough'
            );
        } else {
            args.push('-c:v', 'copy');
        }
        args.push(
            '-f', 'rtsp',
            '-rtsp_transport', 'tcp',
            '-pkt_size', '1400', // avoid MediaMTX re-packetizing oversized RTP
            rtspUrl
        );

        let ffmpeg;
        try {
            const stdio = ['ignore', 'ignore', 'pipe'];
            if (inherited) stdio.push('pipe', config.audio ? 'pipe' : 'ignore');
            ffmpeg = spawn(ffmpegPath, args, { stdio, windowsHide: true });
            // POSIX descriptors avoid public listeners and filesystem socket cleanup.
            if (inherited) {
                session.videoSocket = ffmpeg.stdio[3];
                if (config.audio) session.audioSocket = ffmpeg.stdio[4];
                for (const pipe of ffmpeg.stdio.slice(3)) {
                    if (pipe) pipe.on('error', err => {
                        if (!session.stopping && !session.finalized) failSession(session, err.message);
                    });
                }
            }
        } catch (err) {
            failSession(session, `Could not start ffmpeg: ${err.message}`);
            return Promise.resolve(session);
        }
        session.ffmpeg = ffmpeg;
        ffmpeg.stderr.on('data', (chunk) => noteStderr(session, chunk));
        ffmpeg.on('error', (err) => {
            failSession(session, `ffmpeg could not run: ${err.message}`);
        });
        ffmpeg.on('exit', (code, signal) => {
            session.ffmpeg = ffmpeg;
            const tail = session.stderrTail.trim().split(/\r?\n/).slice(-3).join(' | ');
            if (session.state === 'failed') {
                // already reported; just tear down
            } else if (session.stopping) {
                session.state = 'ended';
            } else if (code === 0) {
                session.state = 'ended';
            } else {
                session.state = 'failed';
                session.error = `ffmpeg exited (${code === null ? signal : code})${tail ? `: ${tail}` : ''}.`;
            }
            const finalError = session.error;
            finalizeSession(session);
            // A nonzero exit during a deliberate stop still deserves its stderr:
            // it is the difference between "the user stopped" and "the encoder
            // or muxer rejected the stream".
            const detail = finalError || (code !== 0 && tail ? `stderr: ${tail}` : '');
            log(`[StudioIngest] ${session.id} ffmpeg exited (${code === null ? signal : code})${detail ? ': ' + detail : ''}`);
        });

        session.idleTimer = setTimeout(() => {
            // markLive clears this timer when the first frame arrives, so
            // reaching it means the browser never sent a usable frame.
            if (session.state === 'starting') finishSession(session, 'no-ingest');
        }, SESSION_IDLE_MS);
        if (session.idleTimer.unref) session.idleTimer.unref();

        // Give an immediately-bad spawn (missing DLL, bad argument) a moment
        // to fail so the HTTP response can say why instead of reporting 201
        // for an ffmpeg that is already gone.
        return new Promise((resolve) => {
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                resolve(session);
            };
            if (ffmpeg.exitCode !== null) {
                setTimeout(done, 50);
                return;
            }
            const timer = setTimeout(done, 350);
            if (timer.unref) timer.unref();
            ffmpeg.once('spawn', () => {
                // Spawn success is not enough: ffmpeg validates the output URL
                // and codec options right after. The short wait below catches
                // the common immediate failures without delaying the UI.
                setTimeout(done, 250);
            });
        });
    }

    function sessionFromUrl(requestUrl) {
        const match = /^\/stream-api\/studio\/(session|ingest)\/([a-f0-9]+)\/?$/.exec(requestUrl.pathname);
        if (!match) return null;
        return { kind: match[1], id: match[2] };
    }

    function handle(req, res, requestUrl) {
        if (requestUrl.pathname === '/stream-api/studio/session') {
            if (req.method !== 'POST') {
                res.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('405 Method Not Allowed');
                return true;
            }
            const chunks = [];
            let size = 0;
            let tooLarge = false;
            req.on('data', (chunk) => {
                if (tooLarge) return;
                size += chunk.length;
                if (size > 8192) {
                    tooLarge = true;
                    writeJson(res, 413, { error: 'Session request is too large.' });
                    req.resume();
                    return;
                }
                chunks.push(chunk);
            });
            req.on('end', () => {
                if (tooLarge) return;
                // Decode only after every chunk has arrived. Decoding each
                // chunk on its own turns a multi-byte UTF-8 sequence split
                // across TCP segments into U+FFFD, so JSON.parse sees a
                // corrupted key or value.
                const body = Buffer.concat(chunks).toString('utf8');
                let parsed = {};
                if (body.trim()) {
                    try {
                        parsed = JSON.parse(body);
                    } catch (_) {
                        writeJson(res, 400, { error: 'Invalid JSON.' });
                        return;
                    }
                }
                createSession(parsed).then((session) => {
                    if (session.state === 'failed') {
                        writeJson(res, 500, {
                            error: session.error || 'The relay could not start.',
                            id: session.id
                        });
                        return;
                    }
                    writeJson(res, 201, {
                        id: session.id,
                        token: session.token,
                        sequenced: Boolean(session.batchCursor),
                        ingestUrl: `/stream-api/studio/ingest/${session.id}?token=${session.token}`,
                        statusUrl: `/stream-api/studio/session/${session.id}`,
                        stopUrl: `/stream-api/studio/session/${session.id}`,
                        audio: session.config.audio,
                        audioBitrate: session.config.audioBitrate,
                        cbr: session.config.cbr,
                        videoEncoder: session.videoEncoder || 'copy',
                        relayScaling: Boolean(session.relayScaling),
                        video: {
                            width: session.config.width,
                            height: session.config.height,
                            fps: session.config.fps,
                            bitrate: session.config.bitrate
                        }
                    });
                }).catch((err) => {
                    writeJson(res, 500, { error: err && err.message ? err.message : String(err) });
                });
            });
            req.on('error', () => { /* client vanished */ });
            return true;
        }

        const parsed = sessionFromUrl(requestUrl);
        if (!parsed) return false;
        const session = sessions.get(parsed.id);
        if (!session) {
            writeJson(res, 404, { error: 'No such studio ingest session.' });
            return true;
        }

        if (parsed.kind === 'ingest') {
            if (req.method !== 'POST') {
                writeJson(res, 405, { error: 'Use POST for the ingest stream.' });
                return true;
            }
            const token = requestUrl.searchParams.get('token') || '';
            handleBatch(req, res, session, token, requestUrl.searchParams.get('batch'));
            return true;
        }

        // status / stop
        if (req.method === 'GET' || req.method === 'HEAD') {
            writeJson(res, 200, statusJson(session));
            return true;
        }
        if (req.method === 'DELETE') {
            const token = requestUrl.searchParams.get('token') || '';
            if (!tokenMatches(session.token, token)) {
                writeJson(res, 403, { error: 'Invalid or missing session token.' });
                return true;
            }
            const summary = statusJson(session);
            finishSession(session, 'client-stop');
            writeJson(res, 200, { ok: true, id: session.id, summary });
            return true;
        }
        writeJson(res, 405, { error: 'Use GET, HEAD or DELETE.' });
        return true;
    }

    function closeAll() {
        // A probe that is still running when the host exits is not a session
        // ffmpeg, so the loop below cannot see it. Kill it explicitly.
        killActiveEncoderProbes();
        for (const session of sessions.values()) {
            finishSession(session, 'server-shutdown');
            // A parent process exiting does not kill its children on Windows,
            // and finishSession's kill is on a 1.5s timer. Shutdown wants it
            // now: an orphaned ffmpeg would keep publishing to MediaMTX.
            killFfmpeg(session, 'SIGKILL');
        }
    }

    // True while this relay still owns a session that is starting, live or
    // winding down. A failed/ended session does not count: its publisher is
    // gone, so a new start must not be mistaken for a takeover of our own.
    function hasActiveSession() {
        const session = sessions.get(activeId);
        return Boolean(session
            && session.state !== 'failed'
            && session.state !== 'ended');
    }

    return {
        handle,
        closeAll,
        hasActiveSession,
        getSession(id) {
            return sessions.get(id) || null;
        },
        stopSession(id, reason) {
            const session = sessions.get(id);
            if (!session) return false;
            finishSession(session, reason || 'stop');
            return true;
        },
        // Test seam: the manager's internals are not part of the HTTP API.
        _sessions: sessions,
        _config: { ffmpegPath, rtspUrl }
    };
}

module.exports = {
    canScaleAtRelay,
    preferGpuRelay,
    writesPerTurn,
    relayVideoArgs,
    defaultFfmpegPath,
    stalledPipe,
    createStudioIngest,
    createFrameReader,
    repairVideoQueue,
    videoTimestamp,
    queueByteBudget,
    releaseTime,
    normaliseConfig,
    createVideoTransportStream,
    relayRateControl,
    relayThreadBudget,
    containsIdr,
    pacingDecision,
    videoNeedsResync,
    advancePlayoutClock,
    playoutDueUs,
    PLAYOUT_MARGIN_US,
    PLAYOUT_DECAY_RATE,
    pipeName,
    VIDEO,
    AUDIO,
    HEADER_BYTES,
    MAX_FRAME_BYTES
};
