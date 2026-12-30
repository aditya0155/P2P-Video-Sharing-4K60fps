'use strict';

/*
 * codec_bridge.js — GPU companion-rendition bridge for Rydius Stream.
 *
 * Launched by MediaMTX as the `runOnAvailable` hook of path "live" (see
 * mediamtx.yml). It watches the source stream and publishes the complementary
 * codec rendition so every browser can play, while AV1-capable viewers get a
 * bandwidth-saving rendition:
 *
 *   source AV1       -> live-h264 (h264_nvenc, default 6000k) for legacy browsers
 *   source H265/VP9  -> live-av1  (av1_nvenc,  default 3000k) for AV1 browsers
 *   source H264+AAC  -> live-h264 (video copy + Opus audio rescue)
 *   source H264+Opus -> none: the native path already carries H264 + sound
 *
 * There is deliberately no 720p H.264 rescue for H264 sources. The studio's
 * viewers can decode the 1080p H264 they already receive, and the extra
 * NVDEC+NVENC 60 fps session competed with OBS/the studio relay on this host.
 * For OBS (H264 + AAC) the only missing piece is WebRTC-playable audio, so the
 * companion output copies the source video untouched and re-encodes audio;
 * it must not publish a second, re-encoded AV1 video path either.
 *
 * Audio rescue: MediaMTX cannot hand the AAC audio of an RTMP/SRT source to
 * WebRTC readers, so the native path plays video-only. Whenever the source
 * audio is not Opus, the same ffmpeg process emits a second output (H264
 * video copy / AV1 re-encode, both with Opus audio) so the player can route
 * every viewer — including legacy browsers — to a full-sound rendition.
 *
 * Verified against MediaMTX v1.21.1 + ffmpeg 8.0 on this machine:
 *   - RTMP cannot serve AV1 back out of MediaMTX, RTSP can -> read via RTSP.
 *   - Audio must end as Opus for WebRTC readers; AAC sources are re-encoded.
 *   - MediaMTX hard-kills hooks on Windows (no SIGINT reaches us), so ffmpeg
 *     is guarded by a PID file that `runOnUnavailable` cleans up (--cleanup),
 *     and ffmpeg itself exits when the RTSP input disappears.
 *
 * Receiver-lag notes (why every stage is tuned for latency):
 *   - The RTSP read rides TCP so loopback loss can never stall it.
 *   - Video decodes on NVDEC (h264_cuvid/av1_cuvid) when available, keeping
 *     the CPU free for OBS capture; a probe guards machines without it and
 *     two fast failures fall back to CPU decode automatically (remembered
 *     for 24h so later broadcasts start instantly on CPU).
 *   - NVENC runs tune=ull (ultra low latency: no lookahead) with a
 *     frame-rate-probed ~1s IDR GOP so joining viewers and PLI recovery
 *     lock on quickly, and -maxrate/-bufsize pin VBR to the target rate
 *     so keyframe bursts cannot overflow MediaMTX's reader queues.
 *
 * Usage:
 *   node codec_bridge.js            # normal mode (MediaMTX runOnAvailable)
 *   node codec_bridge.js --cleanup  # kill leftover ffmpeg (runOnUnavailable)
 *
 * Environment (defaults match mediamtx.yml):
 *   MTX_PATH, RTSP_PORT, BRIDGE_RTMP_PORT, BRIDGE_API_BASE,
 *   BRIDGE_H264_BITRATE, BRIDGE_AV1_BITRATE,
 *   BRIDGE_AUDIO_BITRATE, BRIDGE_FFMPEG,
 *   BRIDGE_GPU_DECODE (=0 disables NVDEC, defaults on when the decoder exists),
 *   BRIDGE_GOP (keyframes in FRAMES; skips the frame-rate probe),
 *   BRIDGE_FFPROBE (ffprobe binary for the frame-rate probe)
 */

const { spawn, spawnSync, execSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SOURCE_PATH = process.env.MTX_PATH || 'live';
const RTSP_PORT = process.env.RTSP_PORT || '8554';
const RTMP_PORT = process.env.BRIDGE_RTMP_PORT || '1935';
const API_BASE = process.env.BRIDGE_API_BASE || 'http://127.0.0.1:8888';
const H264_BITRATE = process.env.BRIDGE_H264_BITRATE || '6000k';
const AV1_BITRATE = process.env.BRIDGE_AV1_BITRATE || '3000k';
const AUDIO_BITRATE = process.env.BRIDGE_AUDIO_BITRATE || '160k';
const BUNDLED_FFMPEG = path.join(__dirname,
    'ffmpeg_win', 'ffmpeg-n8.1-latest-win64-gpl-shared-8.1', 'bin', 'ffmpeg.exe');

// The bundled ffmpeg 8.1 build is preferred over the system PATH: its AV1 RTP
// depacketizer fixes fragmented-keyframe reassembly (ffmpeg commit d12791ef,
// absent from 8.0), which is what lets OBS WHIP AV1 sources sync on the RTSP
// leg — ffmpeg 8.0 loops forever on "Unexpected fragment continuation". An
// explicit BRIDGE_FFMPEG override wins; the system PATH is the last fallback.
//
// WHY the source is returned alongside the binary.
//
// `ffmpeg_win/` is gitignored. That means it is present in the main checkout and
// ABSENT from every git worktree and every fresh clone — the two places code
// actually gets edited. The old resolver fell back to a bare `'ffmpeg'` with no
// diagnostic of any kind, so an operator starting the host from a worktree got a
// transcoder running on whatever ffmpeg happened to be first on PATH: a different
// build, without the AV1 depacketizer fix, silently. Nothing in the hook log
// distinguished that from a deliberate `BRIDGE_FFMPEG` override, and the only
// line that mentioned ffmpeg printed the bare word inside a long argument list.
//
// The failure it produces is the confusing kind rather than the loud kind. The
// host starts, the local page plays, and the symptom is that changes to the
// receiver or the bridge appear to do nothing, or that an AV1/WHIP source stalls
// on the RTSP leg — both consistent with "I fixed the wrong copy of the project"
// and neither pointing at the encoder. That is worth a startup line.
//
// `FFMPEG` stays a plain string because the ffprobe-sibling derivation below
// branches on it (`!== 'ffmpeg'`).
function resolveFfmpegBinary() {
    if (process.env.BRIDGE_FFMPEG) {
        return { binary: process.env.BRIDGE_FFMPEG, source: 'BRIDGE_FFMPEG override' };
    }
    try {
        if (fs.existsSync(BUNDLED_FFMPEG)) {
            return { binary: BUNDLED_FFMPEG, source: 'bundled build' };
        }
    } catch (err) {
        /* stat failure falls through to PATH */
    }
    return { binary: 'ffmpeg', source: 'PATH fallback (bundled build not found)' };
}
const FFMPEG_RESOLVED = resolveFfmpegBinary();
const FFMPEG = FFMPEG_RESOLVED.binary;

// Announced once per bridge start, and loudly when the fallback was taken. The
// bridge runs as a MediaMTX runOnAvailable hook, so this lands in the launcher
// window alongside the rest of the hook output.
function reportFfmpegResolution() {
    // Skip the report when an explicit override is in use: the operator picked
    // that binary on purpose, so there is nothing to warn about.
    if (process.env.BRIDGE_FFMPEG) return;
    const resolved = FFMPEG;
    // Skip when the bundled build resolved. `resolveFfmpegBinary()` leaves the
    // bare `'ffmpeg'` string ONLY when neither the override nor the bundled
    // build was found — i.e. exactly the PATH fallback this report exists to
    // surface — so a resolved path that is not the bare name means the bundled
    // build won and is silent-correct.
    if (resolved !== 'ffmpeg') return;
    logError(`ffmpeg: FALLING BACK TO PATH ("${resolved}") — the bundled build was not found.`);
    logError('        Bundled ffmpeg NOT found at:');
    logError(`        ${BUNDLED_FFMPEG}`);
    // Name the version we actually resolved, so the operator can see it is a
    // different build from the one this project depends on.
    let pathVersion = 'unavailable';
    try {
        const probe = spawnSync(resolved, ['-version'], { encoding: 'utf8', timeout: 5000 });
        pathVersion = ((probe && probe.stdout) || '').split('\n')[0].trim() || 'unavailable';
    } catch (err) {
        pathVersion = `unavailable (${String(err.message).split('\n')[0]})`;
    }
    logError(`        PATH ffmpeg reports: ${pathVersion}`);
    logError('        That directory is gitignored, so it exists in the main checkout but NOT in a');
    logError('        git worktree or a fresh clone. A different ffmpeg build changes encoder output,');
    logError('        and 8.0 lacks the AV1 RTP depacketizer fix this project depends on. Copy');
    logError('        ffmpeg_win/ across, or set BRIDGE_FFMPEG to an absolute path, if renditions');
    logError('        or an AV1/WHIP source misbehave.');
}

// Per-CHECKOUT identity for this machine's shared temp directory.
//
// Two clones or git worktrees of this project on ONE machine must not share
// the PID record or the GPU-decode memory, and the reason is not tidiness —
// it is destructive. This repo currently has ~40 worktrees, so this is the
// normal case here, not an edge case.
//
// The cleanup path decides whether to KILL a recorded PID by matching the
// target process's command line against the recorded rendition target
// (`$p.CommandLine -like '*live-av1*'`). That match key is the RTMP publish
// URL from mediamtx.yml — `rtmp://127.0.0.1:1935/live-av1` — and BOTH the port
// and the target name are FIXED CONSTANTS, byte-identical in every checkout.
// So with one shared PID file, a `--cleanup` (which MediaMTX fires
// automatically via runOnUnavailable whenever a path goes away, in ANY
// checkout) reads the other checkout's record, its guard MATCHES, and kills a
// live transcoder belonging to a different working tree. That publisher drop
// closes every WHEP reader session on the path — a room-wide reconnect caused
// by someone working in an unrelated directory.
//
// The GPU-decode memory has the same shape: a 24-hour "this NVDEC decoder is
// poisoned" block recorded while debugging in one checkout silently pushed
// every OTHER checkout onto software decode for a day.
//
// Hashing the resolved checkout root gives each working tree its own pair of
// files, so neither can read, poison, or act on the other's. Lower-cased so a
// Windows path differing only in case still resolves to one identity.
const CHECKOUT_ROOT = path.resolve(__dirname);
const CHECKOUT_KEY = crypto
    .createHash('sha256')
    .update(CHECKOUT_ROOT.toLowerCase())
    .digest('hex')
    .slice(0, 12);

// Overridable so a test can use an isolated record instead of this checkout's
// own, which would collide with a real broadcast from the same tree.
const PID_FILE = process.env.BRIDGE_PID_FILE
    ? path.resolve(process.env.BRIDGE_PID_FILE)
    : path.join(os.tmpdir(), `rydius_${CHECKOUT_KEY}_codec_bridge.pid`);
const VIDEO_CODECS = ['AV1', 'H264', 'H265', 'HEVC', 'VP8', 'VP9'];
const MAX_CONSECUTIVE_FFMPEG_FAILURES = 10;
// How long to wait before the give-up exit, so MediaMTX's runOnAvailableRestart
// cannot turn a 10-failure crash-loop into a hot loop that keeps kicking the
// publisher. See the exit site for the full reasoning.
const DEFAULT_GIVE_UP_BACKOFF_MS = 60000;
// Validated, because a typo silently DELETES the mitigation: an unvalidated
// Number('abc') is NaN, `await sleep(NaN)` fires on the next tick, and the only
// symptom is a log line reading "backing off NaNs".
const GIVE_UP_BACKOFF_MS = (() => {
    const raw = process.env.BRIDGE_GIVE_UP_BACKOFF_MS;
    if (raw === undefined || raw === '') return DEFAULT_GIVE_UP_BACKOFF_MS;
    const ms = Number(String(raw).trim());
    if (Number.isFinite(ms) && ms >= 0 && ms <= 3600000) return ms;
    logError(`BRIDGE_GIVE_UP_BACKOFF_MS='${raw}' is not 0-3600000ms; using ${DEFAULT_GIVE_UP_BACKOFF_MS}`);
    return DEFAULT_GIVE_UP_BACKOFF_MS;
})();
// Wall clock of the last run long enough (>=300s) to count as a real broadcast.
// A crash loop that never reaches that must eventually trip the breaker.
//
// It is seeded with the PROCESS START TIME, not 0. The give-up site treats a
// falsy value as "no healthy run yet" and substitutes Infinity:
//
//     const noHealthyRunFor = lastHealthyRunAt
//         ? Date.now() - lastHealthyRunAt
//         : Infinity;
//     if (failures >= MAX_CONSECUTIVE_FFMPEG_FAILURES
//         || noHealthyRunFor > 15 * 60 * 1000) { ...give up... }
//
// With a 0 seed, `Infinity > 900000` is true, so that second arm fired on the
// VERY FIRST ffmpeg exit and the bridge gave up after a single attempt. That
// made three things unreachable: the MAX_CONSECUTIVE_FFMPEG_FAILURES = 10 retry
// budget (it could never get past 1), the `gpuFastFailures >= 2` NVDEC -> CPU
// fallback (it needs two failures), and the 400ms/2s backoff ladder the exit
// site's own comment describes. Any single ffmpeg exit -- a stall-watchdog
// kill, an OBS reconnect, a transient RTSP error -- slept the full
// GIVE_UP_BACKOFF_MS and exited 1 with the renditions dead, instead of
// restarting. Seeding with the start time measures the 15 minutes from process
// start, which is what "no healthy run for 15 minutes" is supposed to mean.
//
// The blast radius was a room-wide outage, because this runs as MediaMTX's
// runOnAvailable hook under runOnAvailableRestart: one transient cold-start
// ffmpeg error (RTSP setup racing the new publisher, the first keyframe not
// reassembling inside the 20s startup watchdog, NVENC contention with OBS on
// the same GPU) dropped both RTMP publishers, and a publisher drop closes EVERY
// WHEP reader session on the path. The bridge then slept GIVE_UP_BACKOFF_MS and
// exited, so the rendition tier stayed down ~60s at a time instead of retrying
// in 400ms.
// How long a single ffmpeg run must last before it counts as proof that this
// pipeline configuration actually works. It is the yardstick the give-up
// window below is measured against, so the two must not drift apart: the limit
// has to be far larger than the threshold or a bridge that is merely between
// two long runs trips its own breaker on healthy operation.
const HEALTHY_RUN_SECONDS = 300;
const BRIDGE_STARTED_AT = Date.now();
let lastHealthyRunAt = BRIDGE_STARTED_AT;
// How long the bridge may go WITHOUT producing a run long enough to count as a
// real broadcast before the breaker trips on its own.
// Must exceed the 300s health threshold itself, or a bridge that is merely
// between two long runs could trip on its own healthy operation.
const NO_HEALTHY_RUN_LIMIT_MS = 15 * 60 * 1000;

/*
 * The circuit breaker, as ONE function so it can be executed by a test.
 *
 * Two independent reasons to stop: the consecutive-failure cap, or the bridge
 * crash-cycling without ever producing a genuinely long run (which the strike
 * counter cannot see, because a 35s crash cycle keeps clearing it).
 *
 * The `lastHealthyRunAt` argument is a WALL CLOCK, never a sentinel. It used to
 * be read as `lastHealthyRunAt ? now - lastHealthyRunAt : Infinity`, so seeding
 * it with 0 made the second arm true on the very first ffmpeg exit -- the
 * bridge gave up after ONE attempt and the MAX_CONSECUTIVE_FFMPEG_FAILURES = 10
 * budget, the `gpuFastFailures >= 2` NVDEC -> CPU fallback and the whole
 * 400ms/2s backoff ladder became unreachable. A falsy timestamp now simply
 * means "no run long enough has happened yet, so that arm is simply not
 * satisfied", and the elapsed window is measured from the bridge's own start.
 */
function shouldGiveUp(failures, lastHealthyRunAtStamp, now = Date.now()) {
    const sinceHealthyRun = lastHealthyRunAtStamp ? now - lastHealthyRunAtStamp : 0;
    return failures >= MAX_CONSECUTIVE_FFMPEG_FAILURES
        || sinceHealthyRun > NO_HEALTHY_RUN_LIMIT_MS;
}
// A transcoder that has produced no rendition video this long is hung — most
// commonly an OBS WHIP AV1 source whose fragmented keyframes never reassemble
// on the RTSP leg (verified live: the pre-keyframe drop loop never syncs).
// Kill and retry; after MAX failures the bridge gives up with a clear reason.
const RENDITION_START_TIMEOUT_MS = 20000;
// A transcoder that STOPPED producing output after video already flowed
// (hung NVENC session, dead RTSP leg that never errors) freezes every viewer
// of the rendition indefinitely — MediaMTX keeps the path online because the
// publisher connection is alive. The control API's per-path byte counters are
// the liveness signal; 15s without progress on any published target is a
// definitive stall, not a pause.
const RENDITION_STALL_TIMEOUT_MS = 15000;
const RENDITION_WATCHDOG_POLL_MS = 3000;
// How many consecutive unverifiable startup polls the watchdog tolerates before
// it gives up waiting for a verdict and assumes the transcoder is dead. See
// `startupUnknownTicks`: an unbounded "unknown is not a negative" rule turns the
// watchdog into a no-op precisely when the host is unhealthy.
const RENDITION_START_UNKNOWN_TOLERANCE = 15;
const TARGET_VIDEO_CODEC = { 'live-h264': 'H264', 'live-av1': 'AV1' };
// Stderr evidence that a fast ffmpeg exit belongs to the NVDEC decoder, not to
// the source, the RTSP leg or the muxer. Without this gate, any two fast exits
// (two OBS auto-reconnects, a publisher that has not produced a frame yet, an
// RTSP 404) were recorded as "NVDEC failed twice" and the next 24 hours of
// broadcasts silently decoded 1080p60 on the CPU alongside OBS.
// Decoder-specific evidence only. A broad `cuda|hwaccel|no capable devices`
// match also hit NVENC failures (10-bit input on h264_nvenc logs "No capable
// devices found"), so two OBS encoder errors could disable GPU DECODE for 24h.
const NVDEC_FAILURE_RE = /(cuvid|nvdec|nvcuda|libcuda|no device available for decoder|failed setup for format (?:cuda|nvdec)|cuda_error_|failed to (?:create|initialize|initialise) (?:a )?cuda (?:context|device))/i;

function isNvdecFailure(stderr) {
    return NVDEC_FAILURE_RE.test(String(stderr || ''));
}

function log(message) {
    console.log(`[codec_bridge] ${message}`);
}

function logError(message) {
    console.error(`[codec_bridge] ${message}`);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/*
 * decideBridge(tracks, env) -> rendition plan or null.
 *
 * `tracks` is the MediaMTX paths-API track list (["Opus","H264"] style).
 * Pure function — exercised directly by the test suite. The video arguments
 * are tuned for the receiver: tune=ull removes NVENC lookahead, B-frames stay
 * off (they break WebRTC decoders), and -forced-idr makes every 1s group
 * start on an IDR frame so new viewers and PLI recovery lock on fast.
 */
/*
 * resolveFfprobeBinary() / probeGopFrames() — real frame rate of the source.
 *
 * `-g` counts FRAMES, so a hard-coded 60 only spans one second at 60 fps:
 * a 30 fps broadcast would silently get 2-second keyframes (slower join and
 * PLI recovery for every viewer). The bridge probes the live RTSP source once
 * with ffprobe and derives the GOP from the measured rate; BRIDGE_GOP
 * overrides the probe, and every failure mode keeps the 60-frame default
 * (which is correct for the verified 60 fps host setup).
 */
function resolveFfprobeBinary() {
    if (process.env.BRIDGE_FFPROBE) return process.env.BRIDGE_FFPROBE;
    if (FFMPEG !== 'ffmpeg') {
        const sibling = FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
        // The regex is anchored at the end and only rewrites a name that ENDS in
        // ffmpeg/ffmpeg.exe. For any other filename (a perfectly ordinary
        // `ffmpeg8.exe` from a BtbN build, or a renamed wrapper) the replace is
        // a NO-OP, so `sibling` still points at ffmpeg itself - and existsSync
        // happily says yes, so this returned FFMPEG. probeGopFrames() then ran
        // ffmpeg with ffprobe demuxer flags (-select_streams, -show_entries),
        // which it rejects, so the GOP silently degraded to the 60fps
        // ASSUMPTION - the exact failure the probe exists to prevent - while
        // the log blamed "ffprobe". Refuse a sibling that did not actually
        // change, so the PATH fallback ('ffprobe') is used instead.
        if (sibling !== FFMPEG) {
            try {
                if (fs.existsSync(sibling)) return sibling;
            } catch (err) {
                /* fall through to PATH */
            }
        }
    }
    return 'ffprobe';
}

// Keyframe interval is the single biggest lever on how long a viewer stares at
// a frozen picture after a lost keyframe: that wait is bounded by the GOP
// (uniformly distributed, so the expected wait is half the interval). Measured
// with the bundled ffmpeg — h264_nvenc -preset p4 -tune ull -b:v 6000k
// -maxrate 6000k -bufsize 6000k, 1920x1080@60, 12s of mandelbrot (worst case
// for I-frame size):
//
//   GOP   IDRs  max IDR   100ms peak   total
//   0.5s    24   82.7 KB   11.50 Mbps   9139 KB
//   1.0s    12   69.4 KB   10.61 Mbps   9136 KB
//   2.0s     6   59.4 KB   10.07 Mbps   9150 KB
//
// TOTAL BANDWIDTH IS FLAT across that range (within 0.15%): the rate
// controller pays for the extra IDRs out of P-frame quality, not out of the
// bitrate budget. So halving the interval buys half the worst-case freeze for
// ~8% more instantaneous peak and +19% max IDR (69 KB -> 83 KB, i.e. 12 extra
// 1200-byte RTP packets) — cheap against MediaMTX's 2048-packet reader queue.
// The previous 1s default spent twice the freeze time for a peak saving the
// link never needed. A 2s GOP is strictly worse for a viewer: it doubles the
// freeze for no total-bandwidth gain.
//
// Override with BRIDGE_GOP (frames, existing) or BRIDGE_GOP_SECONDS.
const DEFAULT_GOP_SECONDS = 0.5;

function gopSeconds() {
    const raw = process.env.BRIDGE_GOP_SECONDS;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return DEFAULT_GOP_SECONDS;
    }
    const seconds = Number(String(raw).trim());
    if (Number.isFinite(seconds) && seconds > 0 && seconds <= 10) return seconds;
    logError(`BRIDGE_GOP_SECONDS='${raw}' is not a duration in 0-10s; using ${DEFAULT_GOP_SECONDS}`);
    return DEFAULT_GOP_SECONDS;
}

/*
 * The GOP to use when the source frame rate is unknown.
 *
 * `-g` counts FRAMES, so the designed keyframe interval (DEFAULT_GOP_SECONDS,
 * 0.5s) can only be honoured once the real rate is known. This is the same
 * arithmetic probeGopFrames() already uses for its own last-resort fallback,
 * pulled out so the two cannot drift apart.
 *
 * It replaces a hard-coded '60' in the encoder arg arrays. 60 frames is 1.0s
 * at 60fps, 2.5s at 24fps and 5s at 12fps — two to ten times the designed
 * interval — and it contradicted DEFAULT_GOP_SECONDS silently, in exactly the
 * case where the probe could not answer. A viewer waiting up to 2.5s for the
 * next keyframe after a loss reads that as a freeze.
 */
function assumedGopFrames() {
    return String(Math.min(300, Math.max(1, Math.round(60 * gopSeconds()))));
}

function probeGopFrames() {
    if (process.env.BRIDGE_GOP) {
        const forced = String(process.env.BRIDGE_GOP).trim();
        // BOUNDED. `'0'` is a non-empty string and used to pass the
        // /^\d+$/ test, and an unbounded number passed too. `-g 0` is accepted
        // by ffmpeg and means "every frame is an IDR": measured with the
        // bundled encoder at 1080p60, -g 0 produced 5145 KB where -g 60
        // produced 3073 KB over the same 4s — a 67% SUSTAINED bitrate overrun
        // for the entire broadcast, on a link this project's own comments
        // describe as a saturated hotspot. `-g 999999999` is the opposite
        // failure: one keyframe at the start, and after that no viewer who
        // joins or drops a packet ever gets another.
        const n = Number(forced);
        if (Number.isInteger(n) && n >= 1 && n <= 300) return String(n);
        logError(`BRIDGE_GOP='${process.env.BRIDGE_GOP}' is not a frame count in 1-300; probing instead`);
    }
    const seconds = gopSeconds();
    try {
        const probe = spawnSync(resolveFfprobeBinary(), [
            '-v', 'error', '-rtsp_transport', 'tcp', '-select_streams', 'v:0',
            // BOTH rates. MediaMTX's AV1 RTSP stream reports
            // avg_frame_rate=0/0 (the demuxer has no duration to average over)
            // while r_frame_rate=30/1 is perfectly usable. Asking only for the
            // average made the probe fall back to an assumed 60fps, producing a
            // 30-frame GOP — a 1.0s keyframe interval at 30fps, twice the
            // designed 0.5s and a doubled worst-case freeze after a lost
            // keyframe. Prefer the average when it is usable (it is the right
            // number for a genuinely variable-rate source), else the real base
            // rate.
            '-show_entries', 'stream=avg_frame_rate,r_frame_rate',
            '-of', 'default=noprint_wrappers=1',
            `rtsp://127.0.0.1:${RTSP_PORT}/${SOURCE_PATH}`,
        ], { encoding: 'utf8', timeout: 4000 });
        const fields = {};
        for (const line of String(probe.stdout || '').split(/\r?\n/)) {
            const match = line.trim().match(/^(avg_frame_rate|r_frame_rate)=(.+)$/);
            if (match) fields[match[1]] = match[2].trim();
        }
        const parseRate = (text) => {
            const match = String(text || '').trim().match(/^(\d+)\/(\d+)$/);
            if (match && Number(match[2]) > 0) return Number(match[1]) / Number(match[2]);
            const numeric = Number(text);
            return Number.isFinite(numeric) ? numeric : NaN;
        };
        let usedField = 'avg_frame_rate';
        let raw = fields.avg_frame_rate || '';
        let fps = parseRate(raw);
        if (!(Number.isFinite(fps) && fps >= 12 && fps <= 240)) {
            usedField = 'r_frame_rate';
            raw = fields.r_frame_rate || '';
            fps = parseRate(raw);
        }
        if (Number.isFinite(fps) && fps >= 12 && fps <= 240) {
            // Clamp the product too: 240fps x the 10s ceiling is a 10s GOP, i.e.
            // a ten-second freeze on every keyframe loss.
            const gop = String(Math.min(300, Math.max(1, Math.round(fps * seconds))));
            log(`source reports ${raw} fps (${usedField}) -> GOP ${gop} frames `
                + `(~${seconds}s keyframes)`);
            return gop;
        }
        // There is exactly ONE call site for this probe and the track-fetch
        // retry loop never re-enters it, so "will retry" was a lie an operator
        // would rely on. Fall back to the DESIGNED interval at this host's
        // verified 60fps instead of reverting to the hard-coded 60 frames the
        // rework exists to remove — 60 frames is 1.0s at 60fps, twice the
        // 0.5s intent.
        const fallback = String(Math.min(300, Math.max(1, Math.round(60 * seconds))));
        logError(`unexpected frame rates (avg='${fields.avg_frame_rate || ''}', `
            + `r='${fields.r_frame_rate || ''}') from ffprobe; using GOP ${fallback} frames `
            + `(~${seconds}s at the assumed 60fps). This is NOT retried — the next broadcast will probe again.`);
        return fallback;
    } catch (err) {
        const fallback = String(Math.min(300, Math.max(1, Math.round(60 * seconds))));
        logError(`frame-rate probe failed: ${err.message}; using GOP ${fallback} frames `
            + `(~${seconds}s at the assumed 60fps). This is NOT retried.`);
        return fallback;
    }
}

function sourceHasVideo(tracks) {
    return Array.isArray(tracks)
        && tracks.some((t) => typeof t === 'string' && VIDEO_CODECS.includes(t.toUpperCase()));
}

function decideBridge(tracks, env = {}) {
    if (!Array.isArray(tracks)) return null;
    const upper = tracks
        .filter((t) => typeof t === 'string')
        .map((t) => t.toUpperCase());

    const hasVideo = upper.some((t) => VIDEO_CODECS.includes(t));
    if (!hasVideo) return null;

    const hasOpusAudio = upper.includes('OPUS');
    // Every non-video track MediaMTX reports is audio ('Opus', 'MPEG-4 Audio',
    // ...). RTMP/SRT ingest arrives as AAC, which MediaMTX cannot hand to
    // WebRTC readers — the native path then plays VIDEO-ONLY.
    const hasAudio = upper.some((t) => !VIDEO_CODECS.includes(t));
    const audioArgs = hasOpusAudio
        ? ['-c:a', 'copy']
        // aresample=async=1 drops or duplicates samples to hold the output
        // timeline to the input's. Without it a source audio clock running even
        // slightly fast makes the Opus output timestamps walk progressively ahead
        // of the video, and the browser's A/V sync layer then nudges
        // playbackRate continuously to pull them together — a permanent
        // micro-correction that reads as "janky" rather than as desync. It is
        // free when there is no drift, which is the normal case.
        //
        // DO NOT add `first_pts=0` here. first_pts forces the resampler's
        // output to begin at PTS 0, which does not "clean up" a timeline — it
        // DRAGS THE AUDIO TRACK ONTO THE VIDEO TRACK'S HEAD and erases the
        // source's A/V relationship. Measured with the bundled ffmpeg on a
        // source whose audio starts 279ms after its video (an ordinary OBS
        // audio-device offset):
        //
        //     source            audio PTS  279ms   (skew +279ms)
        //     async=1:first_pts=0   ->        0ms   (skew   -7ms)  BROKEN
        //     async=1                ->      294ms   (skew +294ms)  preserved
        //
        // So it inverts the sign and injects a permanent lip-sync error of its
        // own on every rendition — which viewers report as the video being
        // "janky" when it is purely an audio offset.
        : ['-c:a', 'libopus', '-b:a', env.audioBitrate || AUDIO_BITRATE,
            // WebRTC's Opus clock is 48000Hz by definition (RFC 7587
            // "audio/opus" is always 48000/2), so anything else is resampled
            // inside the encoder. Pinning it explicitly keeps the sample rate
            // the browser's jitter buffer and AudioContext both assume, and
            // `-ac 2` matches the stereo layout WebRTC negotiates.
            '-ar', '48000', '-ac', '2',
            // `lowdelay` is the right application for a live stream: the
            // default `audio` permits the encoder lookahead that the VIDEO
            // path deliberately refuses, which is audio latency the project
            // has explicitly traded away everywhere else. A 20ms frame is the
            // WebRTC convention and bounds the jitter buffer's granularity.
            '-application', 'lowdelay', '-frame_duration', '20',
            '-af', 'aresample=async=1'];

    if (upper.includes('AV1')) {
        // Source is AV1: legacy browsers need an H264 fallback.
        const h264Rate = env.h264Bitrate || H264_BITRATE;
        // `-g` counts FRAMES, so the designed 0.5s keyframe interval can only
        // be expressed as a frame count once the source's real rate is known.
        // The production caller always passes env.gopFrames from
        // probeGopFrames(); this is the value to use when it does not.
        //
        // It used to be a hard-coded '60', which silently contradicts
        // DEFAULT_GOP_SECONDS: 60 frames is 1.0s at 60fps, 2.5s at 24fps, and
        // 5s at 12fps — two to ten times the designed interval, with nothing
        // logged, exactly in the case where the probe could not answer. The
        // probe has bounded, logged fallbacks of its own and is exported, so
        // asking it is both honest and non-blocking here.
        const gop = env.gopFrames || assumedGopFrames();
        return {
            sourceCodec: 'AV1',
            target: 'live-h264',
            videoArgs: [
                '-c:v', 'h264_nvenc',
                // Force 8-bit 4:2:0 output. A 10-bit AV1 source (p010/yuv420p10le)
                // makes h264_nvenc fail at init with "10 bit encode not supported"
                // / "No capable devices found"; verified with the bundled ffmpeg
                // 8.1 on an RTX 4070 (10-bit AV1 input fails without this, succeeds
                // with yuv420p). H.264 High 10 is not a WebRTC-safe target anyway.
                '-pix_fmt', 'yuv420p',
                '-preset', 'p4', '-tune', 'ull',
                // Adaptive quantization is OFF by default in ffmpeg's NVENC
                // wrapper (verified against the bundled n8.1:
                // `-spatial_aq <boolean> ... (default false)`), so bits were
                // being spread uniformly instead of by regional complexity. A/B
                // measured on the bundled encoder, 1920x1080@60 testsrc2 at
                // 6000k, 12s, -g 30 (worst case for I-frame size):
                //
                //   total  8804KB -> 8817KB  (+0.15%, flat)
                //   avg     6.01 -> 6.02 Mbps (the -b:v target still governs)
                //   100ms peak 8.96 -> 8.64 Mbps (LOWER)
                //   max IDR  36.8 -> 39.8 KB
                //
                // So it is bitrate-neutral, and the peak it slightly reduces is
                // the figure that matters: peaks overflow MediaMTX's per-reader
                // write queue on keyframes and freeze receivers. -aq-strength 8
                // is ffmpeg's own default for the scale (1 low - 15 aggressive).
                '-spatial-aq', '1', '-aq-strength', '8',
                '-b:v', h264Rate,
                // -maxrate/-bufsize pin a 1s VBV window to the target rate:
                // bare -b:v measured 2.4x-target 100ms bursts and +8% average
                // (bundled ffmpeg, testsrc2) — bursts overflow MediaMTX's
                // per-reader write queue on keyframes and freeze receivers.
                // VBR under the cap keeps its quality allocation; peaks are
                // hard-bounded (measured 1.4x, same as strict -rc cbr).
                '-maxrate', h264Rate,
                '-bufsize', h264Rate,
                // -g counts FRAMES, so the designed 0.5s interval is a frame
                // count that depends on the source rate. `gopFrames()` derives
                // it from a probe; this fallback previously hard-coded '60',
                // which is 1.0s at 60fps and 2.5s at 24fps — double to five
                // Probed frame count. The old `env.gopFrames || '60'` fallback
                // silently contradicted DEFAULT_GOP_SECONDS — 60 frames is
                // 1.0s at 60fps and 2.5s at 24fps — with nothing logged, in
                // exactly the case where the probe could not answer.
                '-bf', '0', '-g', gop, '-forced-idr', '1',
                // ffmpeg's default -fps_mode is 'auto', which per the ffmpeg
                // docs "chooses between cfr and vfr depending on muxer
                // capabilities" — so with a constant-rate-capable muxer it
                // silently resolves to cfr, whose documented behaviour is that
                // "frames will be duplicated and dropped to achieve exactly the
                // requested constant frame rate". Either branch rewrites the
                // frame timing, which manufactures exactly the frame-count
                // discontinuity this project exists to prevent: the browser's
                // jitter buffer sees a source that does not match its own
                // advertised frame rate. 'passthrough' passes each frame with
                // its demuxer timestamp to the muxer — no duplication, no
                // dropping, no timestamp rewriting — so a VFR source stays VFR
                // end to end.
                '-fps_mode', 'passthrough',
            ],
            audioArgs,
            // AV1 viewers playing the native path of an AAC source would get
            // no sound (MediaMTX serves the AAC track to nobody over WebRTC).
            // Publish an AV1 rendition with converted audio for them too.
            extraOutputs: hasAudio && !hasOpusAudio
                ? [{
                    target: 'live-av1',
                    // The rate is passed EXPLICITLY, exactly as it is on the
                    // H264-source primary below. buildAv1VideoArgs() defaults
                    // its second argument to the module constant, so calling it
                    // with one argument silently dropped `env.av1Bitrate` in
                    // this direction while honouring it in the other - an
                    // override that worked one way and not the other.
                    // (Verified before the fix: decideBridge(['MPEG-4 Audio',
                    // 'AV1'], {av1Bitrate:'9999k'}) produced -b:v 3000k while the
                    // H264 plan produced 9999k.)
                    videoArgs: buildAv1VideoArgs(env, env.av1Bitrate),
                    audioArgs,
                }]
                : undefined,
        };
    }

    // Source is H264/H265/VP9: AV1-capable browsers get the low-bitrate rendition.
    const sourceCodec = upper.includes('H264') ? 'H264'
        : (upper.includes('H265') || upper.includes('HEVC')) ? 'H265'
        : upper.includes('VP9') ? 'VP9'
        : 'VP8';
    const av1Rate = env.av1Bitrate || AV1_BITRATE;
    if (sourceCodec === 'H264') {
        if (hasAudio && !hasOpusAudio) {
            // OBS / RTMP / SRT: the source is H264 + AAC. MediaMTX cannot
            // hand AAC to WebRTC readers, so the native path is muted. Copy
            // the video untouched and re-encode only the audio to Opus. This
            // keeps full 1080p quality with zero video transcoding on the
            // machine that is already encoding the OBS feed.
            return {
                sourceCodec,
                target: 'live-h264',
                videoArgs: ['-c:v', 'copy'],
                audioArgs,
                // No decoded frames are needed: -c:v copy means ffmpeg never
                // opens the H264 decoder, so do not start an NVDEC session.
                decode: false,
            };
        }
        // H264 + Opus (the in-browser studio) or video-only H264: the native
        // path already carries everything a browser needs. Publishing a
        // companion rendition here is pure load: a 720p NVENC re-encode
        // competed with OBS/the studio relay and pinned viewers to a lower
        // resolution they never needed.
        return null;
    }
    return {
        sourceCodec,
        target: 'live-av1',
        videoArgs: buildAv1VideoArgs(env, av1Rate),
        audioArgs,
    };
}

// Shared AV1 encoder argument block (the live-av1 rendition in both the
// primary and the audio-rescue direction).
function buildAv1VideoArgs(env = {}, av1Rate = AV1_BITRATE) {
    return [
        '-c:v', 'av1_nvenc', '-preset', 'p4', '-tune', 'ull',
        // Same AQ block and the same measurement as the H264 branch above.
        '-spatial-aq', '1', '-aq-strength', '8',
        '-b:v', av1Rate,
        // Same burst cap as the H264 branch — see the comment there.
        '-maxrate', av1Rate,
        '-bufsize', av1Rate,
        // Probed frame count, not the old hard-coded 60-frame fallback — see
        // the H264 branch for why the fallback has to stay rate-aware.
        '-bf', '0', '-g', env.gopFrames || assumedGopFrames(), '-forced-idr', '1',
        // One output frame per input frame; see the H264 branch.
        '-fps_mode', 'passthrough',
    ];
}

// Every rendition path this plan publishes (primary + audio-rescue outputs).
function planTargets(plan) {
    return [plan.target, ...(plan.extraOutputs || []).map((out) => out.target)];
}

/*
 * Decide what the running plan becomes after a fresh source-track read.
 *
 * The target list is NOT enough to tell whether anything changed: the audio
 * arguments switch between `-c:a copy` and `-c:a libopus` without changing a
 * single target. H265/VP9/VP8 always publish only live-av1, so a source audio
 * change from Opus to AAC used to be invisible to the old outer gate and the
 * rendition kept copying AAC into WebRTC - silently muted. H264/AV1 could
 * lose their primary audio the same way after an AAC -> Opus -> AAC flap.
 *
 * A same-codec re-plan keeps any prior extra the fresh plan no longer
 * mentions. A transient track-list change otherwise permanently deletes the
 * audio-rescue rendition; a genuine codec change still adopts the fresh plan
 * wholesale, because the old extras were encoded for the previous codec.
 */
function mergeReplan(plan, freshPlan) {
    const codecChanged = freshPlan.sourceCodec !== plan.sourceCodec;
    let nextPlan = freshPlan;
    let keptExtras = [];
    if (!codecChanged) {
        const freshTargets = new Set(planTargets(freshPlan));
        keptExtras = (plan.extraOutputs || [])
            .filter((out) => out && !freshTargets.has(out.target));
        if (keptExtras.length) {
            nextPlan = {
                ...freshPlan,
                extraOutputs: [...(freshPlan.extraOutputs || []), ...keptExtras],
            };
        }
    }
    return {
        codecChanged,
        keptExtras,
        nextPlan,
        changed: codecChanged || JSON.stringify(nextPlan) !== JSON.stringify(plan),
    };
}

// NVDEC decoder per source codec. RTX 40-series covers all of these; the
// availability probe below decides whether they are actually usable.
const GPU_DECODERS = {
    AV1: 'av1_cuvid',
    H264: 'h264_cuvid',
    H265: 'hevc_cuvid',
    VP9: 'vp9_cuvid',
};

/*
 * pickDecoderArgs(sourceCodec, env) -> ffmpeg INPUT options for GPU decode.
 * Pure function — exercised directly by the test suite. `env.gpuDecoders` is
 * the probed list of decoder names this ffmpeg build ships; without it (and
 * without gpuDecode=0) the GPU decoder is assumed present, matching the
 * verified host machine.
 */
function pickDecoderArgs(sourceCodec, env = {}) {
    if (env.gpuDecode === '0') return [];
    const decoder = GPU_DECODERS[sourceCodec];
    if (!decoder) return [];
    if (Array.isArray(env.gpuDecoders) && !env.gpuDecoders.includes(decoder)) return [];
    return ['-c:v', decoder];
}

// Probes once per bridge process whether this ffmpeg build actually ships the
// NVDEC decoder the plan needs (a machine without NVIDIA GPUs must fall back
// to CPU decode instead of crash-looping ffmpeg).
let ffmpegDecoderList;
function probeGpuDecoder(sourceCodec) {
    const decoder = GPU_DECODERS[sourceCodec];
    if (!decoder) return null;
    if (ffmpegDecoderList === undefined) {
        try {
            const probe = spawnSync(FFMPEG, ['-hide_banner', '-decoders'], {
                encoding: 'utf8',
                timeout: 15000,
            });
            ffmpegDecoderList = probe.status === 0 ? String(probe.stdout || '') : '';
        } catch (err) {
            logError(`ffmpeg decoder probe failed: ${err.message}`);
            ffmpegDecoderList = '';
        }
    }
    return ffmpegDecoderList.includes(decoder) ? decoder : null;
}

/*
 * Scale filter for a rendition that must be smaller than the source.
 *
 * This is deliberately a CPU `scale`, not `scale_cuda`, even when NVDEC is
 * decoding. `-c:v h264_cuvid` / `av1_cuvid` (the form pickDecoderArgs emits)
 * downloads decoded frames to system-memory nv12; keeping them on the GPU
 * would require an explicit `-hwaccel_output_format cuda`, which this pipeline
 * does not use. A `scale_cuda` filter would therefore fail to negotiate a
 * format ("Impossible to convert ... nv12 -> cuda") — measured against the
 * bundled ffmpeg 8.1 with a real h264_cuvid input. `scale` accepts the frames
 * the pipeline actually has, and h264_nvenc uploads the result itself.
 *
 * `force_original_aspect_ratio=decrease` keeps portrait/square sources from
 * being stretched, and `force_divisible_by=2` keeps the result valid for
 * yuv420p. The bounds are `min()` expressions rather than fixed values so an
 * already-small source is never upscaled.
 */
function buildScaleFilter(scale) {
    if (!scale || !Number.isFinite(scale.maxWidth) || !Number.isFinite(scale.maxHeight)) {
        return null;
    }
    const sizing = `w='min(${scale.maxWidth},iw)':h='min(${scale.maxHeight},ih)'`
        + ':force_original_aspect_ratio=decrease:force_divisible_by=2';
    return `scale=${sizing},format=nv12`;
}

function buildFfmpegArgs(plan, ports = {}, decodeArgs = []) {
    const rtspPort = ports.rtspPort || RTSP_PORT;
    const rtmpPort = ports.rtmpPort || RTMP_PORT;
    const args = [
        '-hide_banner', '-loglevel', 'warning',
        // RTSP rides TCP: loopback transport can never reorder or drop packets
        // the way UDP bursts can, and TCP needs no client-side reordering
        // buffer. (-fflags nobuffer / -flags low_delay were tested live and
        // made the RTSP client fail to start or join with broken DTS more
        // often than they saved latency — the transcode adds at most one
        // frame, so the demux buffer is not where receiver lag comes from.)
        '-rtsp_transport', 'tcp',
        ...(decodeArgs.length ? decodeArgs : []),
        '-i', `rtsp://127.0.0.1:${rtspPort}/${SOURCE_PATH}`,
    ];
    // One ffmpeg invocation serves every rendition of the plan: the primary
    // transcode plus any rescue outputs. ffmpeg decodes the source once; each
    // output gets its own stream options, so the AAC audio rescue (`-c:v
    // copy`) costs no extra GPU, while the 720p H.264 rescue re-encodes only
    // its smaller output.
    const outputs = [
        {
            videoArgs: plan.videoArgs,
            audioArgs: plan.audioArgs,
            target: plan.target,
            // A primary rendition can be the scaled rescue itself (the studio
            // H264+Opus plan publishes live-h264 as its only output).
            scale: plan.scale,
        },
        ...(plan.extraOutputs || []),
    ];
    for (const out of outputs) {
        args.push('-map', '0:v:0', '-map', '0:a:0?');
        // Per-output filter: only the 720p rescue declares one. It must sit
        // after the output's maps and before its encoder options, or ffmpeg
        // attaches it to the wrong output.
        const scaleFilter = out.scale
            ? buildScaleFilter(out.scale)
            : null;
        if (scaleFilter) args.push('-vf', scaleFilter);
        args.push(
            ...out.videoArgs,
            ...out.audioArgs,
            // Bound the output muxer's interleave buffering. `0` does NOT mean
            // "interleaving off": the ffmpeg formats documentation defines it
            // as buffering until a packet for every stream exists regardless
            // of timestamp difference, i.e. the muxer can wait indefinitely
            // for a missing video keyframe or audio packet. That is the exact
            // startup hang this option was meant to prevent. 200ms keeps
            // audio/video interleaved without letting either stream hold the
            // publish past MediaMTX's 10s publisher timeout.
            '-max_interleave_delta', '200000',
        );
        // Older FLV muxers reject Opus entirely. For the H.264 audio
        // rescue use the same TCP transport as Studio, preserving the
        // source's 90 kHz timeline through the video-copy path.
        if (plan.decode === false && out.target === 'live-h264') {
            args.push('-f', 'rtsp', '-rtsp_transport', 'tcp', '-pkt_size', '1400',
                `rtsp://127.0.0.1:${rtspPort}/${out.target}`);
        } else {
            args.push('-f', 'flv', `rtmp://127.0.0.1:${rtmpPort}/${out.target}`);
        }
    }
    return args;
}

// GPU-decode failure memory: a codec whose NVDEC decoder crash-looped is
// recorded here for 24h so later broadcasts skip straight to CPU decode
// instead of repeating two crash cycles at every cold start. A successful
// long GPU run clears the entry, so a fixed ffmpeg/driver re-enables the GPU
// path automatically.
// Per-checkout, for the same reason as PID_FILE above: the 24-hour NVDEC block
// recorded here is a verdict about THIS machine's decoder reached from THIS
// tree's source, and sharing it lets one checkout disable hardware decode in
// another. `BRIDGE_GPU_STATE_FILE` overrides it for tests.
const GPU_DECODE_STATE_FILE = process.env.BRIDGE_GPU_STATE_FILE
    ? path.resolve(process.env.BRIDGE_GPU_STATE_FILE)
    : path.join(os.tmpdir(), `rydius_${CHECKOUT_KEY}_bridge_gpu_decode_state.json`);
const GPU_DECODE_BLOCK_MS = 24 * 60 * 60 * 1000;

function readGpuDecodeState() {
    try {
        const parsed = JSON.parse(fs.readFileSync(GPU_DECODE_STATE_FILE, 'utf8'));
        // JSON.parse SUCCEEDS for `null`, `"x"`, `42` and `[1]` — only a
        // syntactically invalid file lands in the catch. Returning such a value
        // was a live crash: the callers assign a property on the result
        // (`state[decoder] = ...`), which under this file's 'use strict' throws
        // `TypeError: Cannot set properties of null` on null and on a primitive
        // string/number. rememberGpuDecodeFailure is called from inside the
        // retry loop with no try around it, so that rejected the whole main()
        // and landed in the top-level `fatal:` handler — and because the bad
        // file is never repaired, every later bridge start repeated it. A
        // persistent wedge, not a one-off. Anything that is not a plain object
        // is treated as "no usable state".
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            logError('GPU decode state file is not a JSON object; ignoring it.');
            return {};
        }
        return parsed;
    } catch (err) {
        return {};
    }
}

function gpuDecodeBlocked(decoder) {
    const state = readGpuDecodeState();
    const entry = state && state[decoder];
    return Boolean(entry && Number.isFinite(entry.failedAt)
        && Date.now() - entry.failedAt < GPU_DECODE_BLOCK_MS);
}

function rememberGpuDecodeFailure(decoder) {
    if (!decoder) return;
    const state = readGpuDecodeState();
    state[decoder] = { failedAt: Date.now() };
    try {
        fs.writeFileSync(GPU_DECODE_STATE_FILE, JSON.stringify(state), 'utf8');
    } catch (err) {
        logError(`could not write GPU decode state: ${err.message}`);
    }
}

function clearGpuDecodeFailure(decoder) {
    if (!decoder) return;
    const state = readGpuDecodeState();
    if (!state[decoder]) return;
    delete state[decoder];
    try {
        fs.writeFileSync(GPU_DECODE_STATE_FILE, JSON.stringify(state), 'utf8');
    } catch (err) {
        /* state stays blocked; not worth failing the bridge over */
    }
}

// The codec names a path descriptor is carrying, in ONE place.
//
// MediaMTX reports tracks in two shapes: `tracks` (a plain array of codec
// strings) and `tracks2` (an array of objects with a `codec` field). This
// project already depends on both - fetchSourceTracks() below reads `tracks2`
// precisely because the `tracks` array is not guaranteed to be populated - so
// every other reader of a path descriptor has to understand the same pair.
// renditionHasVideo() did not: it read only `tracks`, so a MediaMTX reporting
// just `tracks2` made an empty array answer "no video", the startup watchdog
// killed a perfectly healthy transcoder at the 20s mark, respawned it, and
// failed the same check 20s later - forever. One helper, both shapes.
function codecNames(pathDesc) {
    if (!pathDesc) return [];
    if (Array.isArray(pathDesc.tracks) && pathDesc.tracks.length) {
        return pathDesc.tracks.filter((t) => typeof t === 'string');
    }
    if (Array.isArray(pathDesc.tracks2)) {
        return pathDesc.tracks2
            .filter((t) => t && typeof t.codec === 'string')
            .map((t) => t.codec);
    }
    return [];
}

async function fetchSourceTracks() {
    const response = await fetch(`${API_BASE}/v3/paths/list`, {
        signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`control API answered ${response.status}`);
    const data = await response.json();
    const items = Array.isArray(data && data.items) ? data.items : [];
    const source = items.find((item) => item && item.name === SOURCE_PATH);
    if (!source) return null;
    const ready = source.ready === true || source.online === true;
    if (!ready) return null;
    const names = codecNames(source);
    return names.length ? names : null;
}

function writePidFile(pid, targets) {
    try {
        // createdAt is stamped just after spawn(), so the real ffmpeg process is
        // always OLDER than this value. cleanup() relies on that ordering to tell
        // our ffmpeg from an unrelated process that later inherited a recycled PID.
        // ownerPid records WHICH bridge wrote the record: every bridge instance
        // shares one path, so without it instance A's exit handler can unlink
        // the record instance B just wrote, and B's ffmpeg then survives cleanup
        // with an NVDEC session, an NVENC session, an RTSP reader and an RTMP
        // publisher still held (measured at 303 MB working set) — it only dies
        // when the NEXT broadcast's ffmpeg kicks it via overridePublisher.
        fs.writeFileSync(PID_FILE, JSON.stringify({
            pid, targets, createdAt: Date.now(), exe: path.basename(FFMPEG),
            ownerPid: process.pid,
            // Which checkout wrote this. The filename is already per-checkout,
            // but BRIDGE_PID_FILE can still point two trees at one file, and
            // cleanup() is the one place that KILLS a process. Recording the
            // root lets it refuse a record it did not write instead of relying
            // on the command-line match, which cannot distinguish checkouts
            // (see CHECKOUT_KEY).
            root: CHECKOUT_ROOT,
        }), 'utf8');
    } catch (err) {
        logError(`could not write PID file: ${err.message}`);
    }
}

// Only unlink a record this process actually wrote, or one whose owner is dead.
//
// A record naming a DIFFERENT live ownerPid belongs to another bridge: every
// bridge instance shares one path, so unlinking it from here would strand that
// instance ffmpeg (see the ownerPid note in writePidFile). A record with no
// ownerPid at all predates that field; it carries no claim of ownership, so there
// is nothing to protect and it is treated as unowned - which is also what makes
// a hard-killed bridge record cleanable, since MediaMTX does not deliver a
// signal to the hook on Windows.
function clearPidFile(force = false) {
    try {
        const raw = fs.readFileSync(PID_FILE, 'utf8');
        let record = null;
        try { record = JSON.parse(raw); } catch (err) { record = null; }
        if (!force && record && record.ownerPid && record.ownerPid !== process.pid) {
            if (ownerIsAlive(record.ownerPid)) return;   // another live bridge owns it
        }
        fs.unlinkSync(PID_FILE);
    } catch (err) {
        /* already gone */
    }
}

// Is a bridge with this pid still running? Signal 0 performs the permission and
// existence checks without delivering anything. Windows treats it as a liveness
// probe too, and any error (ESRCH: gone; EPERM: alive but not ours) is resolved
// conservatively - only a definitive "no such process" counts as dead.
function ownerIsAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err && err.code === 'EPERM';
    }
}

// True when the target path is ready AND carries its video codec — proof that
// real video (not just audio) is flowing through the transcoder.
// True when the target path is ready AND carries its video codec - proof that
// real video (not just audio) is flowing through the transcoder.
//
// THREE states, not two, and the distinction is load-bearing. `true`/`false`
// is a real answer; `null` means "the control API could not tell us" (HTTP
// error, timeout, unparseable body, or the path not being listed at all).
// Collapsing an unknown into `false` - as this did - made a single control-API
// hiccup indistinguishable from "this transcoder is hung": at the 20s startup
// mark the watchdog read the hiccup as a dead ffmpeg and killed a HEALTHY
// transcoder, which drops the RTMP publish and therefore tears down every WHEP
// session on the path - a room-wide hard stop caused by a 500 that lasted one
// tick. The stall half of the same watchdog already refuses to score an unknown
// reading as a stall for exactly this reason; both halves now agree.
async function renditionHasVideo(target) {
    let response;
    try {
        response = await fetch(`${API_BASE}/v3/paths/list`, {
            signal: AbortSignal.timeout(3000),
        });
    } catch (err) {
        return null;   // API unreachable / timed out: unknown, not "no video"
    }
    if (!response.ok) return null;
    let data;
    try {
        data = await response.json();
    } catch (err) {
        return null;
    }
    const items = Array.isArray(data && data.items) ? data.items : [];
    const targetPath = items.find((item) => item && item.name === target);
    if (!targetPath) return null;   // not listed: unknown, not "no video"
    if (!(targetPath.ready === true || targetPath.online === true)) return false;
    const tracks = codecNames(targetPath);
    const wanted = TARGET_VIDEO_CODEC[target];
    return !wanted || tracks.some((t) => t.toUpperCase() === wanted);
}

// Total bytes a path has INGESTED since it was created. This is the
// mid-broadcast stall watchdog's liveness signal, and it is the right one: a
// non-advancing value means no bytes are reaching the rendition AT ALL —
// precisely the condition that freezes every viewer of it. A live process
// proves nothing here: a hung NVENC session or a dead RTSP leg that never
// errors leaves ffmpeg running with its RTMP socket open, so the path stays
// `ready` while the picture stops.
//
// It MUST be bytesReceived, not bytesSent. In MediaMTX v1.21.1 `bytesSent` is
// EGRESS — bytes delivered to READERS — so with no viewer attached it sits at
// exactly 0 forever. Using it inverted the watchdog: on a healthy source with
// zero viewers it fired every 38.2s and rebuilt the transcoder, taking both
// rendition paths not-joinable for 4.24s per cycle (11.1% of wall-clock time,
// forever), and with a single viewer attached it never fired at all. Measured
// on a scratch MediaMTX: with 0 readers bytesReceived climbed 3.5MB -> 9.0MB
// over 8s while bytesSent stayed 0; attaching one reader made bytesSent
// advance at the full source rate.
async function renditionBytesIngested(target) {
    const response = await fetch(`${API_BASE}/v3/paths/list`, {
        signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    const items = Array.isArray(data && data.items) ? data.items : [];
    const targetPath = items.find((item) => item && item.name === target);
    if (!targetPath) return null;
    const bytes = Number(targetPath.bytesReceived);
    return Number.isFinite(bytes) ? bytes : null;
}

/*
 * --cleanup mode: kill a leftover ffmpeg recorded in the PID file.
 *
 * The record carries every rendition target plus the moment the child was
 * spawned. Three conditions must hold before anything is killed, because the
 * command-line target match on its own is only a loose hint: the process must
 * carry a recorded target, (when the record has one) be the recorded
 * executable, and be OLDER than createdAt — which only our ffmpeg is, since a
 * PID that got recycled onto another process is always newer. There is
 * deliberately no age gate on the record itself: it is stamped once and never
 * refreshed, so a cut-off would disable this cleanup for every broadcast longer
 * than the cut-off while the record is unlinked either way.
 */
function cleanup() {
    let record = null;
    try {
        record = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    } catch (err) {
        return; /* no record: nothing to clean */
    }
    // Two independent reasons a record must not be acted on, and BOTH are
    // decided before the file is unlinked. Unlinking first would leave the
    // operator following an instruction to "delete the PID file by hand" for a
    // file that no longer exists, with no record left for a later
    // runOnUnavailable to retry against - the stale ffmpeg would then survive
    // holding its NVDEC/NVENC sessions, RTSP reader and RTMP publisher until the
    // next broadcast's ffmpeg kicked it via overridePublisher.
    if (!record || !Number.isInteger(record.pid)) {
        clearPidFile(true);
        return;
    }
    // A record naming a DIFFERENT checkout is not ours to act on - and not ours
    // to delete either. The command-line guard below cannot make this decision:
    // its match key is the RTMP publish URL, whose port and target are fixed
    // constants identical in every checkout, so with a shared PID file one
    // tree's `--cleanup` would kill another tree's live transcoder - a publisher
    // drop that closes every WHEP session on the path. With ~40 worktrees on
    // this machine that was not hypothetical.
    //
    // A record with NO root predates this field and is still reclaimed: leaving
    // it would strand the ffmpeg it describes. It can only be an orphan by the
    // time its bridge is gone, because a live bridge now writes its own
    // per-checkout file.
    if (record.root && path.resolve(record.root).toLowerCase() !== CHECKOUT_ROOT.toLowerCase()) {
        log(`cleanup: ignoring a PID record written by another checkout (${record.root}); `
            + 'not killing its ffmpeg');
        return;
    }
    // No usable `createdAt` cannot be acted on safely (the age guard below), so
    // refuse rather than risk killing a recycled PID.
    if (!Number.isFinite(record.createdAt)) {
        logError(`cleanup: record for pid ${record.pid} has no createdAt - refusing to kill on a `
            + 'recycled-PID risk. The record is left in place so a later run can retry once it is repaired.');
        return;
    }
    clearPidFile(true);
    // No age gate here. The record is stamped once, when ffmpeg starts, and never
    // refreshed, so a "stale record" cut-off silently disabled this cleanup for
    // every broadcast longer than the cut-off — and clearPidFile() above has
    // already unlinked the record either way, so nothing is left to retry with.
    // PID reuse cannot make this act on a stranger's process: the CommandLine
    // match below only proceeds when the PID is still this bridge's ffmpeg for one
    // of the recorded rendition targets, which is what actually guards against it.
    // Backwards compatibility with pid files written before multi-output plans.
    const targets = Array.isArray(record.targets) && record.targets.length
        ? record.targets
        : (record.target ? [record.target] : []);
    for (const target of targets) {
        try {
            // PID reuse is the only way this can hit a stranger's process, and it
            // is decided by process AGE, not by how old the record is: a record
            // written 30 minutes ago may name a PID that has since belonged to
            // something else entirely, while our own ffmpeg — spawned moments
            // after createdAt was stamped — is always older than it. A recycled
            // PID is therefore always NEWER than the record, so requiring
            // CreationDate <= createdAt rejects every reused PID and keeps every
            // real one. The 2s slack absorbs clock/formatting granularity between
            // spawn() and the stamp. The CommandLine target match and the
            // executable name are kept as corroboration: the target substring is
            // deliberately loose (it also matches an ffplay or a debug command
            // that merely mentions the path), so it must never stand alone.
            const createdIso = Number.isFinite(record.createdAt)
                ? new Date(record.createdAt).toISOString()
                : null;
            // `createdAt` is validated once, up front, before the record is
            // unlinked - see the fail-closed check at the top of cleanup(). A
            // missing timestamp would otherwise degrade this clause to an empty
            // string and make BOTH guards vanish at once, leaving nothing but
            // the deliberately loose `-like '*live-av1*'` CommandLine substring,
            // so a recycled PID running any unrelated program that merely
            // mentions the path was force-stopped. A missing guard must disable
            // the kill, not silently widen it.
            const notReused = `-and $p.CreationDate -and $p.CreationDate.ToUniversalTime() -le ([DateTime]::Parse('${createdIso}').ToUniversalTime().AddSeconds(2))`;
            // Normalise BOTH sides to the extension-less stem and compare with
            // -eq. Win32_Process.Name is always the full image name ('ffmpeg.exe'),
            // while the record stores path.basename(FFMPEG) - which is the bare
            // string 'ffmpeg' whenever resolveFfmpegBinary() takes its PATH
            // fallback (no BRIDGE_FFMPEG and no bundled build). PowerShell `-like`
            // needs a wildcard to match 'ffmpeg.exe' against 'ffmpeg' and there
            // is none, so the guard was False on every PATH-fallback record:
            // cleanup() logged success and killed nothing, leaving a 300 MB ffmpeg
            // holding an NVDEC session, an NVENC session, an RTSP reader and an
            // RTMP publisher.
            //
            // Note there is deliberately NO `$p.BaseName` here: Win32_Process
            // does not expose that property (verified against a live process -
            // it reads empty), so the guard would have been silently always
            // false, i.e. the same defect wearing a different hat. Stripping the
            // extension off Name is the comparison that actually holds.
            const exeStem = record.exe
                ? path.basename(String(record.exe)).replace(/\.exe$/i, '')
                : '';
            const rightExe = exeStem ? ` -and (($p.Name -replace '\\.exe$','') -eq '${exeStem}')` : '';
            const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${record.pid}'; `
                + `if ($p -and $p.CommandLine -like '*${target}*'${rightExe}${notReused}) `
                + `{ Stop-Process -Id ${record.pid} -Force }`;
            execSync(`powershell -NoProfile -Command "${script}"`, { stdio: 'ignore', timeout: 15000 });
            log(`cleanup: ensured ffmpeg for ${target} (pid ${record.pid}) is stopped`);
        } catch (err) {
            logError(`cleanup failed for pid ${record.pid}: ${err.message}`);
        }
    }
}

function startFfmpeg(plan, decodeArgs = []) {
    const args = buildFfmpegArgs(plan, {}, decodeArgs);
    log(`starting: ${FFMPEG} ${args.join(' ')}`);
    const child = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    // stderr is only for warnings/errors now. ffmpeg emits its "frame=" stats
    // line at AV_LOG_INFO, and the bridge deliberately runs at
    // -loglevel warning, so those lines NEVER appear — an earlier version of
    // this code treated their absence as "cannot judge liveness" and the
    // entire mid-broadcast stall watchdog was dead code (verified: -loglevel
    // warning produces 0 lines matching /frame=/, info produces them). Liveness
    // is judged from the control API's per-path byte counters instead, which is
    // stronger evidence anyway: it proves bytes are actually reaching the
    // published path, not merely that a process is alive.
    child._lastProgressAt = Date.now();
    // Bounded stderr ring. The retry loop below must distinguish "NVDEC failed
    // to open the stream" from "the source/muxer failed after a fast exit"
    // before it records a 24h GPU-decode block; logging alone threw that
    // evidence away. 40 lines is far more than any NVENC/NVDEC init error needs
    // and still bounded for a run that logs for hours.
    child._stderrTail = [];
    child.stderr.on('data', (chunk) => {
        for (const rawLine of String(chunk).split(/[\r\n]+/)) {
            const line = rawLine.trim();
            if (!line) continue;
            log(`ffmpeg: ${line}`);
            child._stderrTail.push(line);
            if (child._stderrTail.length > 40) child._stderrTail.shift();
        }
    });
    writePidFile(child.pid, planTargets(plan));
    return child;
}

/*
 * Derive the NVDEC decode configuration for a plan: usable when this ffmpeg
 * build ships the decoder and it has not been recorded as crashing recently
 * (a machine without NVIDIA GPUs must fall back to CPU decode instead of
 * crash-looping ffmpeg). Re-run whenever the plan changes so a mid-broadcast
 * codec switch gets the right decoder, not the previous one's.
 */
function resolveDecodeArgs(plan) {
    // A video-copy plan never decodes the source. Starting NVDEC would still
    // cost a CUDA context and a decoder session on a machine that is already
    // encoding OBS/the studio, with no frames to show for it.
    if (plan.decode === false) {
        log('video is copied; not starting a decoder');
        return [];
    }
    const gpuDecoder = probeGpuDecoder(plan.sourceCodec);
    const gpuUsable = Boolean(gpuDecoder) && !gpuDecodeBlocked(gpuDecoder);
    const decodeArgs = pickDecoderArgs(plan.sourceCodec, {
        gpuDecode: process.env.BRIDGE_GPU_DECODE,
        gpuDecoders: gpuUsable ? [gpuDecoder] : [],
    });
    if (!decodeArgs.length) {
        log('decoding on CPU'
            + (gpuDecoder ? ` (${gpuDecoder} blocked by a recent failure)` : ' (NVDEC unavailable)'));
    } else {
        log(`decoding on NVDEC (${decodeArgs[1]})`);
    }
    return decodeArgs;
}

async function main() {
    if (process.argv.includes('--cleanup')) {
        cleanup();
        return;
    }

    // Before anything else: say which encoder this process will actually use.
    // The PATH fallback is silent by nature — the binary is simply the first
    // `ffmpeg` on PATH — so without this line a worktree operator gets a
    // different transcoder than the main checkout and has no way to tell.
    reportFfmpegResolution();

    let child = null;
    const stop = () => {
        log('stopping');
        if (child) {
            try { child.kill(); } catch (err) { /* already dead */ }
        }
        clearPidFile();
        process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);

    /* Wait for the source to report its tracks (the hook fires the moment the
       path is available, so this normally succeeds on the first try). */
    let plan = null;
    let gopFrames = null;
    let sawSource = false;
    let missingPolls = 0;
    let idleLogged = false;
    // This loop is also the bridge's idle state. An H264+Opus or video-only
    // H264 source needs no companion rendition, so the correct behavior is to
    // leave no transcoder running — not to invent a 720p copy. Stay alive and
    // poll cheaply so a mid-broadcast codec change (OBS H264 -> AV1) is still
    // picked up without relying on MediaMTX re-running the hook.
    while (!plan) {
        let tracks = null;
        try {
            tracks = await fetchSourceTracks();
        } catch (err) {
            tracks = null;
        }
        if (tracks) {
            sawSource = true;
            missingPolls = 0;
            if (sourceHasVideo(tracks) && !decideBridge(tracks)) {
                if (!idleLogged) {
                    log(`source '${SOURCE_PATH}' is H264 with Opus or no audio — `
                        + 'the native path is complete; no companion rendition needed');
                    idleLogged = true;
                }
                await sleep(2000);
                continue;
            }
            // Probe the real frame rate once the source needs an encoder: -g
            // counts frames, so only the measured fps makes the GOP the
            // designed interval. A video-copy plan has no GOP to tune.
            if (!gopFrames) gopFrames = probeGopFrames();
            plan = decideBridge(tracks, { gopFrames });
            if (!plan) log('waiting for a ready source with video');
        } else {
            if (sawSource) missingPolls += 1;
            if (missingPolls >= 5) {
                log('source is no longer ready; exiting');
                clearPidFile();
                process.exit(0);
            }
            log('waiting for a ready source with video');
        }
        if (!plan) await sleep(1000);
    }

    log(`source '${SOURCE_PATH}' -> ${planTargets(plan).join(' + ')}` +
        (plan.extraOutputs && plan.extraOutputs.length
            ? ` (extra outputs: ${plan.extraOutputs.map((o) => o.target).join(', ')} — audio rescue / second codec)`
            : ''));

    // GPU (NVDEC) decode when this ffmpeg build ships the decoder and it has
    // not been recorded as crashing recently; the CPU stays free for OBS
    // capture. Two very short runs with GPU decode enabled mean the decoder
    // itself is failing (unsupported bit depth/profile/crash) — remember that
    // for later broadcasts and drop to CPU decode for the rest of this one.
    let decodeArgs = resolveDecodeArgs(plan);

    let failures = 0;
    let gpuFastFailures = 0;
    let running = true;
    while (running) {
        const startedAt = Date.now();
        const planTargetList = planTargets(plan);
        child = startFfmpeg(plan, decodeArgs);

        // Rendition watchdog, two phases:
        //   1) STARTUP — until EVERY published target proves it carries
        //      video, poll the control API; a transcoder running without
        //      video for the full start timeout is hung (the RTSP leg never
        //      delivered a decodable keyframe) and is killed so the retry
        //      loop can try again.
        //   2) MID-BROADCAST STALL — once video has flowed, the published
        //      byte counters are the liveness signal: a hung NVENC session or
        //      a dead RTSP leg that never errors keeps the path `ready` while
        //      no further bytes land, freezing every rendition viewer. Several
        //      consecutive stalled samples are required (five, see below), so
        //      one slow control-API read can never disconnect a healthy
        //      broadcast.
        //
        // The signal deliberately is NOT ffmpeg's stderr. ffmpeg emits its
        // "frame=" stats line at AV_LOG_INFO and the bridge runs at
        // -loglevel warning (verified: 0 such lines at warning, present at
        // info), so a stderr-based watchdog here could never fire at all.
        let renditionEverReady = false;
        let watchdogKilled = false;
        let lastBytesSeen = null;
        let stalledSamples = 0;
        // Consecutive startup polls the control API could not answer at all.
        // Bounded so "unknown" is not a permanent exemption: past this many the
        // watchdog stops waiting for a verdict it is never going to get and
        // assumes the transcoder is dead. At the 3s poll cadence this is ~45s of
        // total unavailability, comfortably longer than a restart or a config
        // reload, and far shorter than the indefinite freeze it prevents.
        let startupUnknownTicks = 0;
        let watchdogTickInFlight = false;
        const watchdog = setInterval(async () => {
            // setInterval does NOT wait for an async callback. One tick performs
            // several control-API reads with 3s timeouts (6-9s worst case), so
            // the next 3s tick used to overlap it. Both ticks then read the same
            // `lastBytesSeen`, both wrote it, both incremented `stalledSamples`,
            // and five "consecutive" stalled samples could be reached in two
            // wall-clock polls — killing a perfectly healthy ffmpeg, dropping
            // its RTMP publisher and disconnecting EVERY WHEP viewer. Serialize
            // ticks; the typeof guards keep the extracted-function test sandbox
            // (which does not define this binding) working.
            if (typeof watchdogTickInFlight !== 'undefined' && watchdogTickInFlight) return;
            if (typeof watchdogTickInFlight !== 'undefined') watchdogTickInFlight = true;
            try {
            // Pin the child this tick is judging. `child` is a main()-scope binding
            // that the retry loop reassigns, and the startup check below awaits the
            // control API (up to 3s): without this capture, a tick already inside
            // that await resumes after clearInterval() and kills the NEXT
            // iteration's freshly spawned ffmpeg, which the loop then counts as a
            // fast failure (bogus 24h NVDEC block) and, ten times over, exits for
            // good.
            const judged = child;
            if (!judged || watchdogKilled) return;
            if (!renditionEverReady) {
                if (Date.now() - startedAt < RENDITION_START_TIMEOUT_MS) return;
                try {
                    const checks = await Promise.all(planTargetList.map((t) => renditionHasVideo(t)));
                    // An UNKNOWN reading is not a negative one. renditionHasVideo
                    // answers null when the control API could not tell us (HTTP
                    // error, timeout, unparseable body, path not listed), and
                    // that is not evidence the transcoder produced nothing.
                    // Scoring it as false made a single 500 inside the startup
                    // window kill a HEALTHY ffmpeg - which drops the RTMP publish,
                    // closing EVERY WHEP session on the path - and then respawn
                    // into the same answer 20s later, forever.
                    //
                    // ...but not FOREVER. Skipping without a bound turns the
                    // watchdog into a no-op exactly when the host is unhealthy:
                    // a control API that 500s for the whole broadcast, or a
                    // rendition path MediaMTX never lists, would return on every
                    // tick from the 20s mark on and a genuinely dead transcoder
                    // would never be restarted. Tolerance is counted, and past
                    // the bound the watchdog acts on the accumulated ignorance -
                    // the safe direction to be wrong in, since a needless restart
                    // costs a reconnect while a missed one freezes every
                    // rendition viewer indefinitely.
                    if (checks.some((c) => c === null)) {
                        startupUnknownTicks += 1;
                        if (startupUnknownTicks <= RENDITION_START_UNKNOWN_TOLERANCE) return;
                        logError(`rendition '${planTargetList.join('+')}' unverifiable for `
                            + `${startupUnknownTicks} consecutive polls (control API unreachable, or the path is not listed) `
                            + '- assuming the transcoder is dead');
                    } else {
                        startupUnknownTicks = 0;
                    }
                    renditionEverReady = checks.every((c) => c === true);
                    if (renditionEverReady) {
                        // Start the stall baseline from real counters, so the
                        // first mid-broadcast comparison is not against null.
                        try {
                            const counts = await Promise.all(planTargetList.map((t) => renditionBytesIngested(t)));
                            lastBytesSeen = counts.map((n) => (Number.isFinite(n) ? n : 0));
                        } catch (err) { /* re-baseline on the next tick */ }
                        return;
                    }
                } catch (err) {
                    return; /* API hiccup: re-check on the next tick */
                }
                watchdogKilled = true;
                logError(`rendition '${planTargetList.join('+')}' produced no video within `
                    + `${Math.round(RENDITION_START_TIMEOUT_MS / 1000)}s — restarting the transcoder`);
                try { judged.kill(); } catch (err) { /* already dead */ }
                return;
            }
            let counts;
            try {
                counts = await Promise.all(planTargetList.map((t) => renditionBytesIngested(t)));
            } catch (err) {
                return; /* API hiccup: re-check on the next tick */
            }
            if (lastBytesSeen === null) {
                lastBytesSeen = counts.map((n) => (Number.isFinite(n) ? n : 0));
                return;
            }
            // UNKNOWN is not STALLED. A path that has disappeared from the
            // control API (MediaMTX restart, a re-created path) or a counter
            // that came back non-numeric returns null, and `Number.isFinite(null)`
            // is false — so an unknown reading contributed nothing to `advanced`
            // and was scored exactly like a frozen counter. This watchdog runs on
            // a box that also runs OBS, NVENC, MediaMTX, Node and a tunnel, and
            // each API read has a 3s timeout: five consecutive timeouts during
            // a GC pause or a config reload would kill a PERFECTLY HEALTHY
            // transcoder, which drops its RTMP publish and therefore tears down
            // every WHEP session on the path — a room-wide hard stop for a
            // broadcast that never stalled. Reset and wait instead.
            if (counts.some((n) => !Number.isFinite(n))) {
                stalledSamples = 0;
                return;
            }
            // A DECREASE is activity, not a stall: MediaMTX resets a path's
            // counter when a new publisher connects to it, and the bridge's own
            // restart does exactly that. Only an UNCHANGED value is evidence of
            // a stall, so compare for inequality rather than for growth.
            //
            // EVERY target must advance, not just one. This is a single ffmpeg
            // process with one output per rendition; if one output has stopped
            // receiving bytes while another still advances, the viewers of the
            // dead rendition are already hard-stopped. `some` treated that as a
            // healthy publisher forever, so the watchdog could never restart
            // the process that would repair them.
            const advanced = counts.every((n, i) => n !== lastBytesSeen[i]);
            lastBytesSeen = counts.map((n) => (Number.isFinite(n) ? n : 0));
            if (advanced) {
                stalledSamples = 0;
                return;
            }
            stalledSamples += 1;
            // FIVE consecutive stalled samples are required: 15000 / 3000 = 5.
            // The comment beside this used to say "two", which is 2.5x faster
            // than the arithmetic allows. Worst-case detection latency is
            // therefore 15-18s (five polls plus up to one 3s API read).
            const stallSamplesNeeded = Math.ceil(RENDITION_STALL_TIMEOUT_MS / RENDITION_WATCHDOG_POLL_MS);
            if (stalledSamples < stallSamplesNeeded) return;
            watchdogKilled = true;
            logError(`rendition '${planTargetList.join('+')}' stopped publishing bytes for `
                + `${Math.round(RENDITION_STALL_TIMEOUT_MS / 1000)}s — restarting the transcoder`);
            try { judged.kill(); } catch (err) { /* already dead */ }
            } finally {
                if (typeof watchdogTickInFlight !== 'undefined') watchdogTickInFlight = false;
            }
        }, RENDITION_WATCHDOG_POLL_MS);

        const exit = await new Promise((resolve) => {
            // `close`, not `exit`: it fires only after the stdio streams have
            // drained, so the NVDEC decision below sees the decoder's final
            // stderr lines. `exit` can fire while the pipe still holds the very
            // error that explains why the process died.
            child.once('close', (code, signal) => resolve({ code, signal }));
            child.once('error', (err) => resolve({ error: err }));
        });
        clearInterval(watchdog);
        clearPidFile();
        const stderrTail = Array.isArray(child._stderrTail)
            ? child._stderrTail.join('\n')
            : '';
        child = null;
        if (exit.error) {
            logError(`ffmpeg failed to start: ${exit.error.message}`);
            // Back off BEFORE exiting. This hook runs under
            // runOnAvailableRestart, so an immediate exit(1) is re-run by
            // MediaMTX essentially at once, and each cycle re-runs the whole
            // 10-attempt source-track fetch first. A misconfigured
            // BRIDGE_FFMPEG (a typo, a deleted bundled build with no PATH ffmpeg)
            // therefore became a tight restart loop hammering a MediaMTX that is
            // simultaneously serving the live source. Reusing the give-up backoff
            // bounds the retry rate and gives a fixed configuration time to be
            // corrected.
            logError(`backing off ${Math.round(GIVE_UP_BACKOFF_MS / 1000)}s before exiting`);
            await sleep(GIVE_UP_BACKOFF_MS);
            process.exit(1);
        }
        failures += 1;
        const runSeconds = (Date.now() - startedAt) / 1000;
        const attemptNo = failures;
        log(`ffmpeg exited (code=${exit.code} signal=${exit.signal}) after ${runSeconds.toFixed(1)}s, attempt ${attemptNo}`);

        // MAX_CONSECUTIVE_FFMPEG_FAILURES means CONSECUTIVE. Without this reset
        // the counter was cumulative for the whole broadcast, so ten unrelated
        // ffmpeg exits spread over hours — one per OBS auto-reconnect, one per
        // host stall — eventually tripped the cap and the process exit(1)s.
        // The rendition is then dead for the rest of the broadcast, and every
        // viewer of it sees a hard stop. A run that lasted long enough to have
        // produced a real broadcast proves the configuration works, so it must
        // clear the strike count.
        if (runSeconds >= 30) {
            failures = 0;
        }

        // Forgiveness and health are different things. The reset above only
        // means "this run lasted long enough to prove the config works", so it
        // clears the STRIKE count. It must NOT be the same test that decides
        // whether the bridge has been making progress, because a crash cycle
        // that lands in the 30-45s band (run 35s, exit, 2s sleep, respawn)
        // resets the counter every single iteration and the give-up cap below
        // can then never fire — an unbounded loop in which every cycle drops the
        // RTMP publisher, which closes EVERY WHEP session on the path, so the
        // whole room hard-stops and rejoins roughly every 37 seconds for the
        // entire broadcast. A real, long, uninterrupted run is the only proof
        // that deserves forgiveness at the circuit-breaker level.
        if (runSeconds >= HEALTHY_RUN_SECONDS) {
            lastHealthyRunAt = Date.now();
        }

        // A crash within the first 10s CAN point at the decoder configuration,
        // but only the decoder's own stderr proves it. Every fast exit used
        // to count: two OBS auto-reconnects, a publisher with no frames yet, an
        // RTSP 404 or a muxer error were all recorded as "NVDEC failed twice"
        // and blocked GPU decode for the next 24 hours. The next broadcast then
        // decoded 1080p60 on the CPU while OBS captured on the same cores,
        // delaying every packet to every viewer.
        //
        // The counter must also be cleared by a non-fast run. It previously
        // only cleared after 30s, so one 5s exit, two good hours, then an
        // unrelated 5s exit (neither with NVDEC evidence) still tripped the
        // threshold. A run that survived the 10s fast-failure window proves the
        // decoder opened; that is the bar for clearing the strike count. The
        // persistent 24h block still needs a 30s run to clear.
        if (decodeArgs.length && runSeconds < 10) {
            if (isNvdecFailure(stderrTail)) {
                gpuFastFailures += 1;
                const evidence = stderrTail.split('\n')
                    .filter((line) => isNvdecFailure(line))
                    .slice(-2)
                    .join(' | ');
                logError(`NVDEC evidence in a ${runSeconds.toFixed(1)}s run `
                    + `(${gpuFastFailures}/2): ${evidence}`);
                if (gpuFastFailures >= 2) {
                    logError('NVDEC decode failed twice in a row — falling back to CPU decode');
                    rememberGpuDecodeFailure(decodeArgs[1]);
                    decodeArgs = [];
                }
            } else {
                gpuFastFailures = 0;
                log(`ffmpeg exited in ${runSeconds.toFixed(1)}s without NVDEC evidence; `
                    + 'not counting it toward the GPU-decode fallback');
            }
        } else if (decodeArgs.length) {
            gpuFastFailures = 0;
            if (runSeconds >= 30) clearGpuDecodeFailure(decodeArgs[1]);
        }
        if (runSeconds < 10) {
            await sleep(400);
        } else {
            await sleep(2000);
        }

        /* If the source is gone MediaMTX is about to stop this hook — exit
           instead of restarting into a dead stream. While the source is
           here, re-read its tracks: an OBS auto-reconnect replaces the
           publisher WITHOUT taking the path offline, so the hook is not
           re-run; if the streamer switched the encoder (H.264 <-> AV1) the
           old plan would decode the new feed with the wrong codec and
           crash-loop forever. Re-decide the plan instead. */
        let fetchedTracks = null;
        try {
            fetchedTracks = await fetchSourceTracks();
        } catch (err) {
            fetchedTracks = null;
        }
        if (!fetchedTracks) {
            log('source is no longer ready; exiting');
            break;
        }
        const freshPlan = decideBridge(fetchedTracks, { gopFrames });
        if (!freshPlan && sourceHasVideo(fetchedTracks)) {
            // The source switched to H264+Opus/video-only mid-broadcast. The
            // rendition this process was publishing is now pure load, so stop
            // it. runOnAvailableRestart re-runs the hook, which lands in the
            // idle poll above instead of starting another transcode.
            log('source no longer needs a companion rendition; exiting');
            clearPidFile();
            process.exit(0);
        }
        if (freshPlan) {
            const { codecChanged, keptExtras, nextPlan, changed } = mergeReplan(plan, freshPlan);
            // A plan change is NOT proof the configuration works, so it must not
            // clear the consecutive-failure budget. Resetting `failures` here
            // meant a source whose track list oscillated could restart the
            // transcoder forever without ever reaching the cap that would stop
            // it — and every restart drops the RTMP publisher, which closes
            // EVERY WHEP session on that path, so all viewers hard-stop, rejoin
            // and wait for a fresh IDR.
            //
            // A genuine codec change does deserve a clean slate, because the old
            // budget was spent on a different codec. Only the source VIDEO codec
            // is treated as authoritative for that.
            //
            // After the first merge of a transiently-missing extra, `nextPlan`
            // can be byte-for-byte the plan already running. mergeReplan reports
            // `changed=false` then, so the bridge does not re-log or re-probe
            // every poll for a source whose track list is simply still
            // different from the merged set; only a real change is work.
            if (changed) {
                const beforeTargets = planTargets(plan).join(' + ');
                const afterTargets = planTargets(nextPlan).join(' + ');
                if (keptExtras.length) {
                    log(`track list transiently dropped ${keptExtras.map((o) => o.target).join(', ')}; `
                        + 'keeping the rendition(s) published until the source really changes codec');
                }
                if (codecChanged || beforeTargets !== afterTargets) {
                    log(`source plan changed (${plan.sourceCodec}: ${beforeTargets} -> `
                        + `${nextPlan.sourceCodec}: ${afterTargets}); re-planning renditions`);
                } else {
                    log('source plan arguments changed; refreshing rendition encoder/audio arguments');
                }
                if (codecChanged) {
                    failures = 0;
                    gpuFastFailures = 0;
                }
                plan = nextPlan;
                decodeArgs = resolveDecodeArgs(plan);
            }
        }
        // Two independent reasons to stop. Either the consecutive-failure cap
        // tripped, or the bridge has been crash-cycling without ever producing
        // a genuinely long run — which the strike counter cannot see, because a
        // 35s crash cycle keeps clearing it.
        if (shouldGiveUp(failures, lastHealthyRunAt, Date.now())) {
            const noHealthyRunFor = Date.now() - (lastHealthyRunAt || BRIDGE_STARTED_AT);
            logError(`giving up after ${failures} failed attempts`
                + ` (no healthy run for ${Math.round(noHealthyRunFor / 1000)}s)`);
            if (plan.sourceCodec === 'AV1') {
                logError(`known limitation: an OBS WHIP AV1 source whose keyframes never reassemble on `
                    + `the RTSP leg cannot be bridged — AV1-capable viewers still play the native `
                    + `'${SOURCE_PATH}' path; broadcast H.264 via WHIP to give every browser a rendition`);
            }
            // Back OFF before exiting. This hook runs under
            // runOnAvailableRestart, so an immediate exit(1) is re-run by
            // MediaMTX essentially at once: the 10-failure crash-loop takes
            // only 4-10s (400ms sleeps), and the replacement bridge then
            // publishes to live-av1, which — because overridePublisher is on —
            // KICKS whatever was publishing there. If an earlier instance had
            // just recovered, that healthy publisher is destroyed by its own
            // retry. A long pause turns a hot crash-loop into a slow, bounded
            // one that gives a real recovery a chance to hold.
            logError(`backing off ${Math.round(GIVE_UP_BACKOFF_MS / 1000)}s before exiting`);
            await sleep(GIVE_UP_BACKOFF_MS);
            process.exit(1);
        }
    }

    clearPidFile();
    process.exit(0);
}

module.exports = { decideBridge, buildFfmpegArgs, buildScaleFilter, pickDecoderArgs, probeGopFrames, planTargets, mergeReplan, isNvdecFailure, shouldGiveUp, MAX_CONSECUTIVE_FFMPEG_FAILURES, NO_HEALTHY_RUN_LIMIT_MS, VIDEO_CODECS };

if (require.main === module) {
    main().catch((err) => {
        logError(`fatal: ${err && err.stack ? err.stack : err}`);
        clearPidFile();
        process.exit(1);
    });
}
