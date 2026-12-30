'use strict';

/* ==========================================================================
   studio_ingest_client.js — the browser half of the studio ingest path

   Why this exists
   ---------------
   The old studio handed a MediaStream to RTCPeerConnection and let the browser
   pick an encoder. On this laptop that path topped out near 16 fps on every
   codec, while the same hardware H.264 encoder reached 170+ fps through
   WebCodecs. The browser's own WebRTC encoder was the ceiling, not the screen.

   This client takes WebRTC out of the publish path:

     <video> (screen capture) -> OffscreenCanvas -> VideoEncoder (H.264 Annex B)
        -> framed batched POSTs -> studio_ingest.js -> ffmpeg libx264 CBR -> RTSP

   The browser encode is the capture encode. The relay re-encodes it to the
   operator's exact resolution, frame rate and bitrate, because this Chromium
   build ignores VideoEncoder's `bitrate` across codecs (measured: H.264 at
   500k/1M/4M/8M produced 6.9/7.0/7.0/8.7 Mbps; VP9 was worse). Audio is the
   studio's mixed graph reduced to s16le by the AudioWorklet tap and encoded
   once by ffmpeg.

   Background tabs
   ---------------
   Chrome freezes/throttles a hidden tab hard enough that a 60 Hz JS loop runs
   at single-digit rates, regardless of whether the encoder is fast. There is
   no page-level opt-out. A dedicated worker's timers are exempt, so a tiny
   heartbeat worker posts at half a frame interval; each message is a main
   thread task, which is what keeps _tick() running while the tab is hidden.
   The worker waits for an ack before posting again, so a slow main thread
   cannot build a backlog of stale ticks. No extra window is involved.

   Wire format (must match studio_ingest.js)
   -----------------------------------------
     [type: 1][length: uint32 BE][timestamp: uint64 BE µs][payload]
     type 1 = one Annex B access unit, type 2 = s16le stereo 48 kHz PCM

   One HTTP request carries many whole frames. The browser cannot stream a
   request body over HTTP/1.1, so batching is the transport, not an
   optimisation; a batch never splits a frame.
   ========================================================================== */

(function (global) {
    'use strict';

    const VIDEO = 1;
    const AUDIO = 2;
    // type + length + media timestamp (microseconds). The timestamp is what
    // lets the relay write frames onto the pipe on their real timeline instead
    // of stamping a whole batch with one wall-clock instant.
    const HEADER_BYTES = 13;

    const AUDIO_RATE = 48000;
    const AUDIO_CHANNELS = 2;
    const AUDIO_FRAME_SAMPLES = 480;       // 10 ms, the Opus frame size
    const AUDIO_FRAME_BYTES = AUDIO_FRAME_SAMPLES * AUDIO_CHANNELS * 2;
    // The uplink carries stereo PCM plus framing. Opus compression happens
    // on the host and cannot pay for these bytes on a remote connection.
    const PCM_BYTES_PER_SEC = (AUDIO_FRAME_BYTES + HEADER_BYTES) * AUDIO_RATE / AUDIO_FRAME_SAMPLES;

    const KEYFRAME_INTERVAL_MS = 1000;
    // One queued chunk is already ~100 ms of latency at a keyframe. Dropping
    // video at 2 MB keeps the stream live rather than sliding further behind;
    // the encoder is asked for a new IDR so the decoder can recover.
    const VIDEO_QUEUE_LIMIT = 2 * 1024 * 1024;
    // Audio is ~192 KB/s. A backlog this large means the relay is not reading
    // at all, and continuing would only grow the delay.
    const QUEUE_HARD_LIMIT = 12 * 1024 * 1024;
    // Frames allowed to sit inside VideoEncoder before this tick is skipped.
    // A hardware encoder's queue normally sits at a few frames and spikes when
    // it emits the one-second IDR; the benchmarked RTX path touched 7 on every
    // keyframe while still averaging 59 fps. Ten leaves room for that spike
    // without letting the encoder backlog outgrow the relay's 300 ms late-drop
    // window. A deeper queue (14 or 20) was measured to add latency and more
    // skips, not throughput, because it only delays the overflow.
    const ENCODER_QUEUE_LIMIT = 10;
    const RATE_DRAIN_MS = 50;
    // Bound retained capture surfaces independently of encoder submission.
    // At UHD this permits three frames, even if the driver is still busy.
    const RATE_FRAME_PIXELS = 3 * 3840 * 2160;
    // encodeQueueSize omits pictures already consumed by the codec. Some
    // implementations keep 16 of those even in realtime mode. This limit is
    // for learning that depth, not the normal input queue.
    const PIPELINE_PROBE_LIMIT = 32;
    // One frame time of coalescing: a batch normally carries 1-2 video frames
    // and 1-2 audio frames, keeping the request rate near 30/s instead of 60/s
    // without adding a perceptible delay.
    const BATCH_DELAY_MS = 16;
    // A batch is a finite request body, so its size is also its head-of-line
    // latency. It also has to be large enough to amortise the tunnel's round
    // trip: 32 KB batches on a 1-second RTT measure as a 256 kbps link even
    // when the link can carry several megabits. Keep at least 128 KB.
    const BATCH_MAX_BYTES = 256 * 1024;
    const BATCH_MIN_BYTES = 128 * 1024;
    const BATCH_TARGET_MS = 1500;
    // A localhost batch takes milliseconds. A remote batch on a slow uplink can
    // legitimately take several seconds, and aborting it turns congestion into
    // a failed broadcast. The status poll still catches a truly dead relay.
    const BATCH_TIMEOUT_MS = 30000;
    // Leave room for PCM and network variation when reducing the video
    // rate. The floor keeps the picture moving on a bad link.
    const MIN_ENCODER_BITRATE = 500000;
    const UPLOAD_RATE_ALPHA = 0.5;
    // Startup can shorten the time window, but never the byte minimum.
    const ADAPT_MIN_BYTES = 256 * 1024;
    const ADAPT_MIN_WINDOW_MS = 2000;
    const ADAPT_MIN_INTERVAL_MS = 1500;
    const ADAPT_RAISE_INTERVAL_MS = 5000;
    // Video queued behind a stalled POST is already stale. Three seconds of
    // measured throughput is enough slack for one slow response.
    const VIDEO_QUEUE_FLOOR = 256 * 1024;
    const VIDEO_QUEUE_SECONDS = 3;
    // Session creation spawns ffmpeg and binds two named pipes. It is local and
    // normally answers in well under a second; this bound exists so a wedged
    // host cannot leave the studio stuck on its busy overlay.
    const SESSION_TIMEOUT_MS = 15000;
    // VideoEncoder.isConfigSupported is a promise the browser controls, and it
    // runs BEFORE the session POST. A wedged GPU or codec process leaves it
    // pending forever, which looks exactly like a dead page: the busy overlay
    // never moves and the server never receives a session request.
    const CONFIG_PROBE_TIMEOUT_MS = 3000;
    // Teardown must always finish. If the DELETE stalls, the upload socket is
    // already closed and the relay frees the session on its own.
    const STOP_TIMEOUT_MS = 5000;
    // addModule is a network fetch. If it never settles, audio is unavailable,
    // not the entire broadcast: the caller falls back to video-only.
    const WORKLET_LOAD_TIMEOUT_MS = 5000;

    const WORKLET_URL = '/streaming/broadcast_audio_worklet.js';

    /* ----------------------------------------------------------------------
       Pure helpers (also exercised by js_checks.js)
       ---------------------------------------------------------------------- */

    function evenInt(value, fallback) {
        const number = Number(value);
        if (!Number.isFinite(number) || number <= 0) return fallback;
        const rounded = Math.round(number);
        return rounded % 2 === 0 ? rounded : rounded - 1;
    }

    // "Match source" means the capture's own size, capped at 4K and made even
    // (H.264 4:2:0 cannot encode an odd width or height).
    function matchSourceDimensions(sourceWidth, sourceHeight, maxWidth, maxHeight) {
        const capW = maxWidth || 3840;
        const capH = maxHeight || 2160;
        let width = evenInt(sourceWidth, 1920);
        let height = evenInt(sourceHeight, 1080);
        const scale = Math.min(1, capW / width, capH / height);
        width = evenInt(width * scale, 1920);
        height = evenInt(height * scale, 1080);
        return { width, height };
    }

    // Fixed 16:9 presets, matching the resolution select on the page. 480p is
    // 854 wide because that is the conventional 16:9 value and stays even.
    function presetDimensions(presetHeight) {
        const height = evenInt(presetHeight, 0);
        if (!height) return null;
        const widths = { 2160: 3840, 1440: 2560, 1080: 1920, 720: 1280, 480: 854 };
        const width = widths[height] || evenInt(height * 16 / 9, 1920);
        return { width, height };
    }

    // H.264 level from Table A-1: MaxFS (macroblocks per frame) and MaxMBPS
    // (macroblocks per second). 1080p60 needs 4.2, 1440p60 needs 5.1, and
    // 2160p60 needs 5.2 — asking for a lower level makes isConfigSupported()
    // fail on hardware encoders even though the resolution itself is fine.
    function h264LevelIdc(width, height, fps) {
        const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16);
        const perSecond = macroblocks * fps;
        const levels = [
            [30, 1620, 40500],
            [31, 3600, 108000],
            [32, 5120, 216000],
            [40, 8192, 245760],
            [41, 8192, 245760],
            [42, 8704, 522240],
            [50, 22080, 589824],
            [51, 36864, 983040],
            [52, 36864, 2073600],
            [60, 139264, 4177920],
            [61, 139264, 8355840],
            [62, 139264, 16711680]
        ];
        for (const [idc, maxFrame, maxSecond] of levels) {
            if (macroblocks <= maxFrame && perSecond <= maxSecond) return idc;
        }
        return 62;
    }

    function h264CodecCandidates(width, height, fps) {
        const level = h264LevelIdc(width, height, fps).toString(16).toUpperCase().padStart(2, '0');
        // Constrained Baseline is what Chrome's hardware encoder actually
        // emitted in testing; Main/High are kept as fallbacks for GPUs that
        // refuse baseline at high levels.
        return Array.from(new Set([
            `avc1.42E0${level}`,
            `avc1.4D40${level}`,
            `avc1.6400${level}`,
            'avc1.42E02A',
            'avc1.42001E'
        ]));
    }

    function uploadDimensions(width, height, video, relayScaling) {
        // Upscaling a laptop display in a 4K canvas makes a large RGB copy
        // every tick and spends encoder cycles on pixels we didn't capture.
        // Never downscale a native 4K source, or stretch a different aspect.
        const settings = !video?.videoWidth ? video?.srcObject?.getVideoTracks?.()[0]?.getSettings?.() : null;
        const w = settings?.width || video?.videoWidth, h = settings?.height || video?.videoHeight;
        if (relayScaling && width === 3840 && height === 2160 && w >= 640 && w < width
                && w * height === h * width && !(w % 2 || h % 2)) {
            return {width:w, height:h};
        }
        return {width, height};
    }

    function frameHeader(type, length, timestampUs) {
        const header = new Uint8Array(HEADER_BYTES);
        header[0] = type;
        header[1] = (length >>> 24) & 0xff;
        header[2] = (length >>> 16) & 0xff;
        header[3] = (length >>> 8) & 0xff;
        header[4] = length & 0xff;
        // Split rather than BigInt: media timestamps stay well below 2^53 µs,
        // and this runs on every frame.
        const stamp = Math.max(0, Math.floor(Number(timestampUs) || 0));
        const high = Math.floor(stamp / 0x100000000);
        const low = stamp >>> 0;
        header[5] = (high >>> 24) & 0xff;
        header[6] = (high >>> 16) & 0xff;
        header[7] = (high >>> 8) & 0xff;
        header[8] = high & 0xff;
        header[9] = (low >>> 24) & 0xff;
        header[10] = (low >>> 16) & 0xff;
        header[11] = (low >>> 8) & 0xff;
        header[12] = low & 0xff;
        return header;
    }

    function frameMessage(type, payload, timestampUs) {
        const length = payload.byteLength;
        const message = new Uint8Array(HEADER_BYTES + length);
        message.set(frameHeader(type, length, timestampUs), 0);
        message.set(payload, HEADER_BYTES);
        return message;
    }

    // Copies one EncodedVideoChunk into the wire format. Deliberately does not
    // close the chunk: EncodedVideoChunk has no close() method (only VideoFrame
    // does), so calling one threw on every frame and the broadcast produced
    // nothing. The encoder owns the chunk and releases it after this callback.
    function videoFrameMessage(chunk) {
        const length = chunk.byteLength;
        const framed = new Uint8Array(HEADER_BYTES + length);
        framed.set(frameHeader(VIDEO, length, chunk.timestamp), 0);
        chunk.copyTo(framed.subarray(HEADER_BYTES));
        return { framed, isKey: chunk.type === 'key' };
    }

    // Decides whether an incoming chunk fits. Video is sacrificial: a dropped
    // delta frame only costs one frame's motion as long as a keyframe follows.
    // `videoLimit` lets a slow uplink keep a smaller queue than localhost: a
    // multi-megabyte backlog on a 1 Mbps link is tens of seconds of stale video.
    function backpressureDecision(kind, queuedBytes, videoLimit) {
        if (queuedBytes > QUEUE_HARD_LIMIT) return 'abort';
        const limit = Number.isFinite(videoLimit) && videoLimit > 0
            ? Math.min(VIDEO_QUEUE_LIMIT, videoLimit)
            : VIDEO_QUEUE_LIMIT;
        if (kind === 'video' && queuedBytes > limit) return 'drop';
        return 'accept';
    }

    // One batch should be about a second of media, not a fixed 128 KB. On a
    // 1 Mbps link 128 KB is already a second; on a 300 kbps link it is four.
    function adaptiveBatchBytes(uploadBytesPerSec) {
        if (!Number.isFinite(uploadBytesPerSec) || uploadBytesPerSec <= 0) {
            return BATCH_MAX_BYTES;
        }
        const bytes = uploadBytesPerSec * (BATCH_TARGET_MS / 1000);
        return Math.min(BATCH_MAX_BYTES, Math.max(BATCH_MIN_BYTES, Math.round(bytes)));
    }

    // The encoder target is the lower of what the operator asked for and what
    // the uplink can carry with 25% headroom. A floor keeps a very bad link
    // producing frames instead of collapsing to zero bitrate.
    function sustainableBitrate(uploadBytesPerSec) {
        if (!Number.isFinite(uploadBytesPerSec) || uploadBytesPerSec <= 0) return 0;
        return uploadBytesPerSec * 8 * 0.75;
    }

    function adaptiveEncoderBitrate(requestedBitrate, currentBitrate, uploadBytesPerSec, audio = false) {
        const total = sustainableBitrate(uploadBytesPerSec);
        if (total <= 0) return currentBitrate;
        const cap = total - (audio ? PCM_BYTES_PER_SEC * 8 : 0);
        if (cap < currentBitrate) {
            // Never let a "lowering" RAISE the bitrate. The shared
            // MIN_ENCODER_BITRATE floor (500 kbps) is above a legitimately
            // selected 100/250 kbps profile, so Math.max(floor, cap) alone
            // walked those profiles UP on a congested uplink. Clamp the result
            // to the current target as well as to the floor.
            return Math.min(currentBitrate,
                Math.max(MIN_ENCODER_BITRATE, Math.floor(cap / 50000) * 50000));
        }
        if (cap > currentBitrate * 1.5) {
            return Math.min(requestedBitrate,
                Math.floor((currentBitrate * 1.25) / 50000) * 50000);
        }
        return currentBitrate;
    }

    // The session's error carries raw ffmpeg stderr. "Broken pipe" on the
    // RTSP muxer is what MediaMTX produces when another publisher overrides
    // the path: the relay was kicked, not the network. Say that instead of
    // making the operator decode ffmpeg's exit code.
    function describeRelayFailure(message) {
        const text = String(message == null ? '' : message).trim();
        if (!text) return 'The host relay reported a failure.';
        if (/Broken pipe|Error muxing a packet|error code: -32\b/i.test(text)) {
            return 'Another publisher took over the stream path. '
                + 'Stop OBS (or whatever is publishing), then start again.';
        }
        return text;
    }

    // Error bodies are JSON on the wire but plain text from older routes.
    function detailText(detail) {
        const raw = (detail || '').trim();
        if (!raw) return '';
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
                return parsed.error.trim();
            }
        } catch (err) { /* not JSON */ }
        return raw;
    }

    function describeStartFailure(status, detail) {
        const body = detailText(detail);
        switch (status) {
            case 403:
                return body || 'Browser broadcasting only works on the host machine.';
            case 404:
                return 'The host does not expose the studio ingest routes. Restart start_host.bat.';
            case 409:
                return body || 'Another studio broadcast is already using the relay.';
            case 413:
                return 'The session request was too large. Reload the page and try again.';
            case 500:
                return body
                    ? describeRelayFailure(body)
                    : 'The relay could not start ffmpeg on the host.';
            default:
                return body
                    ? `The relay refused the broadcast (${status}): ${body}`
                    : `The relay refused the broadcast (${status}).`;
        }
    }

    // Bounded probe: the browser owns this promise, and one that never settles
    // must degrade to a conservative config instead of stopping the broadcast
    // before it reaches the server.
    function probeEncoderConfig(config) {
        let timer = null;
        return Promise.race([
            global.VideoEncoder.isConfigSupported(config),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(null), CONFIG_PROBE_TIMEOUT_MS);
            })
        ]).finally(() => {
            if (timer) clearTimeout(timer);
        });
    }

    async function chooseEncoderConfig(options) {
        if (typeof global.VideoEncoder !== 'function') return null;
        const candidates = h264CodecCandidates(options.width, options.height, options.fps);
        const modes = options.cbr ? ['constant', 'variable'] : ['variable', 'constant'];
        const accelerations = ['prefer-hardware', 'no-preference'];

        for (const codec of candidates) {
            for (const bitrateMode of modes) {
                for (const hardwareAcceleration of accelerations) {
                    const config = {
                        codec,
                        width: options.width,
                        height: options.height,
                        bitrate: options.bitrate,
                        framerate: options.fps,
                        bitrateMode,
                        latencyMode: 'realtime',
                        hardwareAcceleration,
                        contentHint: options.contentHint || 'detail',
                        avc: { format: 'annexb' }
                    };
                    try {
                        const support = await probeEncoderConfig(config);
                        if (support && support.supported) {
                            return support.config || config;
                        }
                        if (support === null) {
                            // The probe itself stopped answering. More probes
                            // would only add another timeout each, so hand back
                            // a conservative configuration; configure() below
                            // validates it synchronously and the encoder's own
                            // error callback reports a real failure.
                            return {
                                codec: candidates[0],
                                width: options.width,
                                height: options.height,
                                bitrate: options.bitrate,
                                framerate: options.fps,
                                latencyMode: 'realtime',
                                contentHint: options.contentHint || 'detail',
                                avc: { format: 'annexb' }
                            };
                        }
                    } catch (err) {
                        // An unsupported codec string throws on some builds;
                        // trying the next candidate is the correct response.
                    }
                }
            }
        }
        return null;
    }

    const RATE_LADDER = [240, 200, 180, 165, 144, 120, 90, 60, 30];

    // isConfigSupported can report 1440p240 support in Gecko, then fail
    // asynchronously on the very first encode. Prove output before opening
    // the relay. A separate encoder keeps probe data off the network.
    async function trialKeyframe(config, frame) {
        let encoder, timer;
        try {
            return await new Promise(resolve => {
                timer = setTimeout(() => resolve(false), 1100);
                encoder = new global.VideoEncoder({
                    output: chunk => resolve(chunk.type === 'key' && chunk.byteLength > 0),
                    error: () => resolve(false)
                });
                encoder.configure(config);
                encoder.encode(frame, {keyFrame:true});
                encoder.flush().then(() => resolve(false), () => resolve(false));
            });
        } catch (_) {
            return false;
        } finally {
            clearTimeout(timer);
            try { encoder?.close(); } catch (_) { /* already closed */ }
        }
    }

    async function negotiateVideoRate(options, stopped) {
        const rates = [options.fps, ...RATE_LADDER.filter(rate => rate < options.fps)];
        let sample;
        try {
            for (const fps of rates) {
                if (stopped()) return null;
                const config = await chooseEncoderConfig({...options, fps});
                if (stopped()) return null;
                if (!config) continue;
                if (options.fps <= 60) return {config, fps};
                if (!sample) {
                    const canvas = new global.OffscreenCanvas(options.width, options.height);
                    canvas.getContext('2d', {alpha:false}).fillRect(0, 0, options.width, options.height);
                    sample = new global.VideoFrame(canvas, {timestamp:1});
                }
                if (await trialKeyframe(config, sample)) return {config, fps};
            }
            return null;
        } finally {
            sample?.close();
        }
    }

    /* ----------------------------------------------------------------------
       Upload queue

       A byte-accounted FIFO. The pump takes one item (waiting if necessary),
       gives the encoder a frame time to add a second, then drains whatever
       else is already queued up to a byte cap. Waiting for the POST response
       before taking the next batch is what gives real backpressure.
       ---------------------------------------------------------------------- */

    function createChunkQueue() {
        const items = [];
        const waiters = [];
        let bytes = 0;
        let closed = false;

        function wake() {
            const waiter = waiters.shift();
            if (waiter) waiter();
        }

        function takeNow() {
            if (!items.length) return null;
            const item = items.shift();
            bytes -= item.data.byteLength;
            return item;
        }

        return {
            push(item) {
                if (closed) return;
                items.push(item);
                bytes += item.data.byteLength;
                wake();
            },
            close() {
                closed = true;
                wake();
            },
            get bytes() {
                return bytes;
            },
            get length() {
                return items.length;
            },
            async shift() {
                while (!items.length) {
                    if (closed) return null;
                    await new Promise((resolve) => waiters.push(resolve));
                }
                return takeNow();
            },
            async takeBatch(maxBytes, delayMs, wait) {
                const first = await this.shift();
                if (!first) return null;
                // Coalesce only an empty pipeline. Another frame already
                // waiting means the last POST supplied the batching delay.
                if (delayMs > 0 && !items.length && first.data.byteLength < maxBytes && !closed) {
                    if (typeof wait === 'function') {
                        await wait(delayMs);
                    } else {
                        await new Promise((resolve) => setTimeout(resolve, delayMs));
                    }
                }
                const batch = [first];
                let size = first.data.byteLength;
                while (size < maxBytes) {
                    const item = takeNow();
                    if (!item) break;
                    batch.push(item);
                    size += item.data.byteLength;
                }
                return batch;
            },
            // Anything still queued after a stop is not worth uploading.
            clear() {
                items.length = 0;
                bytes = 0;
                wake();
            }
        };
    }

    /* ----------------------------------------------------------------------
       Publisher
       ---------------------------------------------------------------------- */

    class StudioPublisher {
        constructor(options) {
            const opts = options || {};
            this.video = opts.video;                 // playing <video> element
            this.outputWidth = evenInt(opts.width, 1920);
            this.outputHeight = evenInt(opts.height, 1080);
            const upload = uploadDimensions(this.outputWidth, this.outputHeight,
                this.video, opts.relayScaling === true);
            this.width = upload.width;
            this.height = upload.height;
            this.fps = Math.min(240, Math.max(1, Math.round(opts.fps || 60)));
            this.requestedFps = this.fps;
            this.bitrate = Math.min(50000000, Math.max(100000, Math.round(opts.bitrate || 6000000)));
            this.audioBitrate = Math.min(320000, Math.max(32000, Math.round(opts.audioBitrate || 128000)));
            // Remote pages upload through a tunnel; the relay tolerates more
            // arrival jitter for them without treating every burst as stale.
            this.remote = opts.remote === true;
            this.cbr = opts.cbr !== false;
            this.contentHint = opts.contentHint === 'motion' ? 'motion' : 'detail';
            this.audioContext = opts.audioContext || null;
            this.audioInput = opts.audioInput || null;
            this.audioEnabled = Boolean(opts.audioContext && opts.audioInput);
            this.backupAudio = false;
            this.canvasOnly = false;
            this.cpuSurface = false;
            this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};

            this.session = null;
            this.encoder = null;
            this.canvas = null;
            this.context2d = null;
            this.nativeRetryAt = 0;
            this.captureReader = null;
            this.latestCapture = null;
            this.captureFrames = 0;
            this.unchangedSlots = 0;
            this.lastHighRateFrame = null;
            this.lastHighRateAt = -Infinity;
            this.captureAt = 0;
            this.captureMissingSince = null;
            this.captureSkipped = 0;
            this.timer = null;
            this.statusTimer = null;
            this.heartbeat = null;
            this.heartbeatUrl = null;
            this.batchWaiters = [];
            this.lastStatusAt = 0;
            this.audioNode = null;
            this.audioSink = null;

            this.queue = createChunkQueue();
            this.pumpAbort = null;
            this.pump = null;

            this.running = false;
            this.stopping = false;
            this.startedAt = 0;
            // The heartbeat, capture and output callbacks share one slot clock.
            // Only the current slot may wait for a picture or encoder capacity.
            this.lastVideoSlot = -1;
            this.deferredSlot = null;
            this.lastKeyAt = 0;
            this.forceKeyframe = false;
            this.lastForcedKeyAt = -Infinity;
            this.frameIndex = 0;
            this.keyframes = 0;
            this.videoChunks = 0;
            this.audioChunks = 0;
            this.videoBytes = 0;
            this.audioBytes = 0;
            this.droppedVideo = 0;
            this.droppedAudio = 0;
            // Frames the tick loop skipped because the encoder's own queue was
            // still full. They never reach _enqueue(), so droppedVideo cannot
            // see them, yet they are just as visible to a viewer.
            this.encoderSkipped = 0;
            this.uploadSkipped = 0;
            this.scheduleSkipped = 0;
            this.rateSample = null;
            this.slowWindows = 0;
            this.bottleneck = '';
            this.lastSlowRecovery = -Infinity;
            // True once the first encoded chunk has come back. The first
            // keyframe takes far longer than a frame interval, and letting the
            // tick free-run during that encode fills the queue with frames
            // that are then skipped before the stream has even started.
            this.encoderWarm = false;
            this.awaitingKey = false;
            this.encodeDelayMs = 0;
            this.overloaded = false;
            this.directFrames = 0;
            this.pendingTimestamps = [];
            this.rateFrames = [];
            this.ratePixels = 0;
            this.codecDepth = 0;
            this.expectBufferedCodec = /Firefox\//i.test(global.navigator?.userAgent || '');
            this.lastOutputAt = 0;
            this.waitingSince = null;
            this.encoderRestarts = 0;
            this.recoveryStep = 0;
            this.drainPending = false;
            this.drainAttemptAt = -Infinity;
            this.recoveryHealthySince = null;
            this.recoveryFrames = 0;
            this.serverDropped = 0;
            this.audioOpen = false;
            this.audioOriginUs = null;
            this.lastPcmAt = null;
            this.audioProcessorFailed = false;
            this.audioPreroll = [];
            this.lastStatus = null;
            this.statusFailures = 0;
            this.statusPolling = false;
            this.statsAt = 0;
            this.statsCaptured = 0;
            this.statsSubmitted = 0;
            this.bitrateChanges = 0;
            this.lastBitrateChangeMs = null;
            this.statsFrames = 0;
            this.statsBytes = 0;
            this.encoderConfig = null;

            // Slow-uplink adaptation. The requested bitrate is what the page
            // asked for; `bitrate` is what the encoder is currently told to
            // produce after measuring the actual POST throughput.
            this.requestedBitrate = this.bitrate;
            this.uploadRate = 0;
            this.batchBytes = BATCH_MAX_BYTES;
            this.uploadWindowBytes = 0;
            this.uploadWindowMs = 0;
            this.uploadSamples = 0;
            this.uploadGrowing = false;
            this.uploadWindowBacklog = false;
            this.uploadWindowPeakMs = 0;
            this.uploadWindowMinMs = Infinity;
            this.recoveryPostMs = 0;
            this.recoveryHint = null;
            this.previousPost = null;
            this.uploadRetries = 0;
            this.recoveredAcks = 0;
            this.idleRetries = 0;
            this.pendingAck = null;
            this.pendingRate = null;
            this.lastAdaptAt = 0;
            this.lastRaiseAt = 0;
            this.relayLive = false;
        }

        emit(type, detail) {
            try {
                this.onEvent(type, detail || {});
            } catch (err) {
                console.error('[StudioIngest] Event handler failed:', err);
            }
        }

        _videoQueueLimit() {
            if (!this.uploadRate) return VIDEO_QUEUE_LIMIT;
            return Math.min(VIDEO_QUEUE_LIMIT,
                Math.max(VIDEO_QUEUE_FLOOR, Math.round(this.uploadRate * VIDEO_QUEUE_SECONDS)));
        }

        _enqueue(data, kind) {
            const decision = backpressureDecision(kind, this.queue.bytes, this._videoQueueLimit());
            if (decision === 'abort') {
                this._fail('The upload is not keeping up with the encoder. Lower the bitrate or resolution and start again.');
                return false;
            }
            if (decision === 'drop') {
                if (kind === 'video') {
                    this.droppedVideo += 1;
                    // The chunk that was dropped is a reference frame for
                    // everything after it, so the next one must be an IDR. Do
                    // not re-request one for every dropped frame: an encoder
                    // forced to emit an IDR per tick cannot catch up.
                    if (!this.forceKeyframe
                        && performance.now() - this.lastKeyAt > KEYFRAME_INTERVAL_MS / 2) {
                        this.forceKeyframe = true;
                    }
                } else {
                    this.droppedAudio += 1;
                }
                return false;
            }
            this.queue.push({ data, kind });
            return true;
        }

        _onChunk(chunk) {
            if (!this.running) return;
            this.lastOutputAt = performance.now();
            while (this.pendingTimestamps.length && this.pendingTimestamps[0] <= chunk.timestamp) {
                this.pendingTimestamps.shift();
            }
            if (!this.drainPending && (!this.encoderWarm || this.expectBufferedCodec)) {
                const depth = this.pendingTimestamps.length - (this.encoder?.encodeQueueSize || 0);
                if (depth >= 6) this.codecDepth = Math.max(this.codecDepth,
                    Math.min(PIPELINE_PROBE_LIMIT - 5, depth));
            }
            this.waitingSince = this.pendingTimestamps.length ? this.lastOutputAt : null;
            const isKey = chunk.type === 'key';
            const age = Math.max(0, performance.now() - this.startedAt - chunk.timestamp / 1000);
            // A keyframe spike can fill a healthy GPU queue briefly. Only
            // shrink the queue when output actually trails the media clock.
            this.encodeDelayMs += (age - this.encodeDelayMs) * 0.2;
            const excessMs = this.encodeDelayMs - this.codecDepth * 1000 / this.fps;
            if (excessMs > 180) this.overloaded = true;
            if (excessMs < 70) this.overloaded = false;
            if (this.recoveryStep) {
                // Re-arm after a sustained minute of successful output, not
                // just a single callback between consecutive device hangs.
                if (this.recoveryHealthySince === null || this.lastOutputAt - this.recoveryLastAt > 1500) {
                    this.recoveryHealthySince = this.lastOutputAt;
                    this.recoveryFrames = 0;
                }
                this.recoveryLastAt = this.lastOutputAt;
                if (++this.recoveryFrames >= 60 && this.lastOutputAt - this.recoveryHealthySince >= 60000) {
                    this.recoveryStep = 0;
                }
            }
            this.encoderWarm = true;
            this.videoChunks += 1;
            this.videoBytes += chunk.byteLength;
            if (isKey) this.keyframes += 1;
            if (this.awaitingKey && !isKey) {
                this.droppedVideo += 1;
                return;
            }
            if (!this._enqueue(videoFrameMessage(chunk).framed, 'video')) {
                this.awaitingKey = true;
                return;
            }
            this.awaitingKey = false;

            // FFmpeg zeroes both inputs independently. Start PCM at video
            // CAPTURE, not at encoder output, which may be hundreds of ms
            // later on a cold GPU. Keep video first on the wire.
            if (!this.audioOpen) {
                this.audioOpen = true;
                for (const message of this.audioPreroll) this._sendPcm(message);
                this.audioPreroll.length = 0;
                this.emit('first-frame', {});
            }
            // Output can free capacity before this high-rate slot expires.
            // Reuse the latest track picture, never queue another surface.
            if (this.deferredSlot === 'encoder' && !this.stopping && !this.drainPending) {
                this._tick(true);
            }
        }

        _onEncoderError(err) {
            if (this.stopping) return;
            this._recoverEncoder((err && err.message) || String(err));
        }

        // A matching native surface needs no staging buffer. Allocate the
        // 4K RGBA canvas only when scaling, letterboxing or falling back.
        _ensureCanvas() {
            if (this.context2d) return;
            this.canvas = new global.OffscreenCanvas(this.width, this.height);
            this.context2d = this.canvas.getContext('2d', {
                alpha: false, desynchronized: true, willReadFrequently: Boolean(this.cpuSurface)
            });
            if (!this.context2d) {
                throw new Error('Could not create the video canvas.');
            }
            this.context2d.imageSmoothingEnabled = true;
            this.context2d.imageSmoothingQuality = 'medium';
            this.context2d.fillStyle = '#000';
            this.context2d.fillRect(0, 0, this.width, this.height);
        }

        // Pull native frames straight from the display track. Keep only the
        // newest surface, independent of preview rendering and tab visibility.
        // The preview remains the fallback on browsers without a track reader.
        async _readCapture() {
            const track = this.video?.srcObject?.getVideoTracks?.()[0];
            if (!track || typeof global.MediaStreamTrackProcessor !== 'function') return;
            let reader;
            try {
                const processor = new global.MediaStreamTrackProcessor({track, maxBufferSize: 1});
                reader = processor.readable.getReader();
                this.captureReader = reader;
                while (this.running && this.captureReader === reader) {
                    const {value, done} = await reader.read();
                    if (done) break;
                    if (!this.running || this.captureReader !== reader) {
                        value.close();
                        break;
                    }
                    this.latestCapture?.close();
                    this.latestCapture = value;
                    this.captureAt = performance.now();
                    this.captureFrames++;
                    // At high rates the track is a better clock than a timer
                    // clamped to 4 ms. _tick still enforces one frame per slot.
                    if (this.fps > 60) this._tick();
                }
            } catch (err) {
                if (this.running) console.warn('[StudioIngest] Using preview capture:', err);
            } finally {
                if (reader && this.captureReader === reader) this._releaseCapture();
                reader?.releaseLock();
            }
        }

        _discardRateFrames() {
            this.encoderSkipped += this.rateFrames.length;
            this.uploadSkipped += this.rateFrames.length;
            for (const item of this.rateFrames) item.frame.close();
            this.rateFrames.length = 0;
            this.ratePixels = 0;
        }

        _releaseCapture() {
            this._discardRateFrames();
            const reader = this.captureReader;
            this.captureReader = null;
            this.latestCapture?.close();
            this.latestCapture = null;
            if (reader) reader.cancel().catch(() => {});
        }

        _frameForEncode(timestamp, duration) {
            const current = this.latestCapture;
            if (current && !this.canvasOnly && current.displayWidth === this.width
                    && current.displayHeight === this.height && !current.rotation
                    && performance.now() - this.captureAt < 250) {
                try {
                    const frame = new global.VideoFrame(current, {timestamp, duration});
                    this.directFrames++;
                    return frame;
                } catch (_) {
                    this._releaseCapture();
                }
            }
            const video = this.video;
            const sourceWidth = video ? video.videoWidth : 0;
            const sourceHeight = video ? video.videoHeight : 0;
            if (!sourceWidth || !sourceHeight || video.readyState < 2) return null;

            // The encoder can scale a same-aspect native surface. Reserve
            // the RGB canvas for letterboxing or a failed native surface.
            const sameAspect = sourceWidth * this.height === sourceHeight * this.width;
            if (sameAspect && !this.canvasOnly
                    && timestamp >= this.nativeRetryAt) {
                try {
                    const native = new global.VideoFrame(video, { timestamp, duration });
                    if (native.timestamp === timestamp && native.displayWidth === sourceWidth
                            && native.displayHeight === sourceHeight && !native.rotation) {
                        this.directFrames++;
                        return native;
                    }
                    native.close();
                    this.canvasOnly = true;
                } catch (error) {
                    // A transient unreadable frame during a monitor switch
                    // must not permanently force a full-frame RGB conversion.
                    if (error?.name === 'InvalidStateError') this.nativeRetryAt = timestamp + 250000;
                    else this.canvasOnly = true;
                }
            }

            // Letterbox into the fixed output canvas. Sharing a window with a
            // different aspect ratio must not stretch it, and the black bars
            // are cheaper to encode than a resampled background.
            const scale = Math.min(this.width / sourceWidth, this.height / sourceHeight);
            const drawWidth = Math.max(2, Math.round(sourceWidth * scale));
            const drawHeight = Math.max(2, Math.round(sourceHeight * scale));
            const x = Math.floor((this.width - drawWidth) / 2);
            const y = Math.floor((this.height - drawHeight) / 2);

            this._ensureCanvas();
            const ctx = this.context2d;
            if (x !== 0 || y !== 0) {
                ctx.fillStyle = '#000';
                ctx.fillRect(0, 0, this.width, this.height);
            }
            try {
                ctx.drawImage(video, x, y, drawWidth, drawHeight);
            } catch (err) {
                // A frame can be unreadable for one tick while the capture
                // reconfigures (resolution change, monitor switch). The canvas
                // still holds the previous frame, which is the correct thing
                // to send until the source comes back.
                return null;
            }
            return new global.VideoFrame(this.canvas, { timestamp, duration });
        }

        _openEncoder(config) {
            const encoder = new global.VideoEncoder({
                output: chunk => {
                    if (encoder === this.encoder) this._onChunk(chunk);
                },
                error: err => {
                    if (encoder === this.encoder) this._onEncoderError(err);
                }
            });
            this.encoder = encoder;
            encoder.configure(config);
        }

        // A codec can buffer a short tail internally even when encodeQueueSize
        // is zero. Ask it to release that tail once before replacing it. Never
        // await a hardware operation in the heartbeat or reset the stall clock.
        _drainEncoder(encoder, now) {
            if (this.drainPending || typeof encoder.flush !== 'function' ||
                    now - this.drainAttemptAt < 1500) return;
            this.drainAttemptAt = now;
            this.drainPending = true;
            const lastSubmitted = this.pendingTimestamps.at(-1);
            const done = drained => {
                if (encoder !== this.encoder || this.stopping) return;
                this.drainPending = false;
                // A completed flush can include discarded input. Free those
                // slots for the next keyframe, but only output resets the
                // watchdog. Never retire frames submitted after this flush.
                if (drained && lastSubmitted !== undefined) {
                    while (this.pendingTimestamps.length && this.pendingTimestamps[0] <= lastSubmitted) {
                        this.pendingTimestamps.shift();
                    }
                }
                this.forceKeyframe = true;
            };
            try {
                encoder.flush().then(() => done(true), () => done(false));
            } catch (_) {
                done(false);
            }
        }

        // Preserve the relay session, media clock and already-live audio.
        // Avoid retrying the same codec/device and input surface on a hang.
        _recoverEncoder(reason = 'no encoded frames returned', slowOutput = false) {
            if (this.stopping) return;
            if (this.recoveryStep >= 2 || !this.encoderConfig) {
                this._fail(`H.264 could not resume at ${this.width}×${this.height} ${this.fps} fps (${reason}). Try 720p at 30 fps or close other apps encoding video.`);
                return;
            }
            this._discardRateFrames();
            this.encoderRestarts++;
            this.recoveryStep++;
            this.recoveryHealthySince = null;
            this.pendingRate = null;
            const old = this.encoder;
            this.encoder = null;
            try { old?.close(); } catch (_) { /* already closed */ }
            this.drainPending = false;
            this.drainAttemptAt = -Infinity;
            this.pendingTimestamps.length = 0;
            this.waitingSince = null;
            this.encoderWarm = false;
            this.codecDepth = 0;
            this.overloaded = false;
            this.encodeDelayMs = 0;
            this.forceKeyframe = true;
            this.awaitingKey = true;
            if (!this.audioOpen) {
                // The abandoned first picture will never be sent. Align the
                // start of PCM to the first capture on the new encoder.
                this.audioPreroll.length = 0;
                this.audioOriginUs = null;
                this.lastPcmAt = null;
            }
            const software = this.encoderConfig.hardwareAcceleration !== 'prefer-software';
            const hardwareAcceleration = software ? 'prefer-software' : 'no-preference';
            this.encoderConfig = {
                ...this.encoderConfig, hardwareAcceleration,
                codec: h264CodecCandidates(this.width, this.height, this.fps)[0],
                bitrate: this.bitrate, latencyMode: 'realtime', avc: {format: 'annexb'}
            };
            // Rebuild from a fresh canvas rather than passing the old native
            // GPU surface back into a potentially wedged graphics pipeline.
            // A codec that is merely slow can still use the native input.
            // Reserve the CPU copy for actual stalls or failed surfaces.
            this.canvasOnly = !slowOutput;
            this.cpuSurface = software && !slowOutput;
            if (this.canvasOnly) this._releaseCapture();
            this.canvas = this.context2d = null;
            console.warn('[StudioIngest] Recovering H.264:', reason, hardwareAcceleration);
            this.emit('encoder-recovery', {hardwareAcceleration, reason, slowOutput});
            if (this.stopping) return;
            try {
                this._openEncoder(this.encoderConfig);
            } catch (err) {
                this._onEncoderError(err);
            }
        }

        // A codec returning 8 fps on a 60 fps stream never hits a no-output
        // timeout. Measure what actually held back submissions. Keep the UI's
        // stats polling independent so opening the meters can't change policy.
        _checkOutputRate(now) {
            const prior = this.rateSample;
            if (prior && now - prior.at < 1000) return false;
            const next = this.rateSample = {
                at: now, frames: this.videoChunks, bytes: this.videoBytes,
                upload: this.uploadSkipped + this.droppedVideo,
                schedule: this.scheduleSkipped, capture: this.captureSkipped + this.unchangedSlots,
                codec: this.encoderSkipped - this.uploadSkipped - this.scheduleSkipped,
                relay: this.serverDropped, encoder: this.encoder
            };
            if (!prior || prior.encoder !== next.encoder || now - prior.at > 2500
                    || !this.encoderWarm || now - this.startedAt < 2000) {
                this.slowWindows = 0;
                this.bottleneck = '';
                return false;
            }
            const seconds = (now - prior.at) / 1000;
            const expected = seconds * this.fps;
            const produced = next.frames - prior.frames;
            const skippedUpload = next.upload - prior.upload;
            const skippedCodec = next.codec - prior.codec;
            let cause = '';
            if (skippedUpload > expected * 0.1) cause = 'upload';
            else if (skippedCodec > expected * 0.15) cause = 'encoder';
            else if (next.capture - prior.capture > expected * 0.1) cause = 'capture';
            else if (next.schedule - prior.schedule > expected * 0.15) cause = 'scheduling';
            else if (next.relay - prior.relay > expected * 0.1) cause = 'relay';
            this.slowWindows = cause && produced < expected * 0.7
                ? (this.bottleneck === cause ? this.slowWindows + 1 : 1) : 0;
            this.bottleneck = cause;
            if (this.slowWindows < 3 || !this.encoderConfig || this.recoveryStep
                    || now - this.lastSlowRecovery < 60000) return false;
            // A hardware encoder can ignore a lower bitrate. Check the size
            // per picture, since starvation itself reduces bytes per second.
            if (cause === 'upload') {
                if (!this.uploadRate || produced < 2) return false;
                const target = adaptiveEncoderBitrate(this.bitrate, this.bitrate,
                    this.uploadRate, this.audioEnabled);
                const projected = (next.bytes - prior.bytes) * 8 * this.fps / produced;
                if (projected < target * 1.4) return false;
                if (target !== this.bitrate) this._recordBitrateChange(now);
                this.bitrate = target;
                this.lastAdaptAt = this.lastRaiseAt = now;
            } else if (cause !== 'encoder') return false;
            this.lastSlowRecovery = now;
            this.slowWindows = 0;
            this._recoverEncoder(cause === 'upload'
                ? 'encoded frames exceed the upload budget' : 'sustained low encoder throughput', true);
            return true;
        }

        _tick(fromOutput = false) {
            if (!this.running) return;
            const now = performance.now();
            const latestSlot = Math.floor(Math.max(0, now - this.startedAt) * this.fps / 1000);
            let elapsedSlots = latestSlot - this.lastVideoSlot;
            if (this.deferredSlot && elapsedSlots > 0) {
                if (this.deferredSlot === 'encoder') this.encoderSkipped++;
                else this.unchangedSlots++;
                this.deferredSlot = null;
            }
            // Output may retry a deferred slot but must never drive a new one.
            if (fromOutput && this.deferredSlot !== 'encoder') return;
            if (this.deferredSlot) {
                if (this.deferredSlot === 'encoder' && !fromOutput) return;
                if (this.deferredSlot === 'capture' && this.captureFrames === this.lastHighRateFrame) return;
                this.deferredSlot = null;
                elapsedSlots = 1;
            }
            if (elapsedSlots < 1) return;

            // The relay cannot produce the configured A/V stream without
            // PCM. Do not leave the host reporting Live on video traffic alone.
            if (this.audioEnabled && (this.audioProcessorFailed ||
                    (this.lastPcmAt !== null && now - this.lastPcmAt > 5000))) {
                if (!this._startBackupAudio()) {
                    this._fail('Audio capture stopped. Restart the broadcast or select video only.');
                    return;
                }
            }
            // A flush must never postpone replacement of an unresponsive codec.
            const stallMs = this.encoderWarm
                ? Math.min(3000, Math.max(1500, 6 * this.encodeDelayMs)) : 3000;
            if (this.waitingSince !== null && now - this.waitingSince >= stallMs) {
                this._recoverEncoder();
                return;
            }
            if (this._checkOutputRate(now)) return;
            const encoder = this.encoder;
            if (!encoder || encoder.state !== 'configured') return;
            const waiting = this.waitingSince === null ? 0 : now - this.waitingSince;
            // A drained submission queue with no output can be lookahead.
            // Feed at the actual capture rate until we see the first output.
            // Flushing early would measure the flush rather than the pipeline.
            // Gecko can briefly queue >1 request while priming at UHD. A
            // premature flush there emits a short batch and makes the depth
            // appear to be zero. Keep the codec fed even after such a flush.
            const probing = this.expectBufferedCodec || (!this.encoderWarm &&
                encoder.encodeQueueSize <= 1 && waiting >= 150 && this.pendingTimestamps.length >= 3);
            const filling = probing && this.pendingTimestamps.length < PIPELINE_PROBE_LIMIT
                && encoder.encodeQueueSize < ENCODER_QUEUE_LIMIT;
            if (!filling && waiting >= 600) {
                this._drainEncoder(encoder, now);
                if (this.drainPending) return;
            }
            this.lastVideoSlot = latestSlot;
            const highRateCapture = this.fps > 60 && this.captureReader && this.latestCapture
                && !this.canvasOnly && now - this.captureAt < 250;
            if (this.rateFrames.length && (!highRateCapture || this.overloaded
                    || now - this.rateFrames[0].at > RATE_DRAIN_MS)) this._discardRateFrames();
            let holding = false;
            if (this.pendingRate) {
                const {target, until} = this.pendingRate;
                // Submission queue depth excludes work inside hardware.
                // Bound drains for congestion and confirmed recovery. Never
                // hold capture indefinitely waiting for a lost callback.
                if (now > until) {
                    this.pendingRate = null;
                } else if (this.pendingTimestamps.length || encoder.encodeQueueSize) {
                    if (this.pendingRate.probe && highRateCapture && !this.overloaded) {
                        holding = true;
                    } else if (target < this.bitrate || this.pendingRate.probe) {
                        // Buffered codecs cannot empty their lookahead just
                        // by withholding input. Release outstanding output
                        // once, then retarget on the next empty tick.
                        if (this.codecDepth && !encoder.encodeQueueSize && !this.drainPending) {
                            this._drainEncoder(encoder, now);
                        }
                        this.encoderSkipped += elapsedSlots;
                        this.uploadSkipped += elapsedSlots;
                        return;
                    }
                } else {
                    this.pendingRate = null;
                    this._commitRate(target, now);
                }
            }
            // encodeQueueSize counts requests awaiting submission, excluding
            // the codec's internal pipeline. Bound the latter by output PTS.
            // Some encoders need several inputs before returning the first
            // picture. Keep the fast single-frame start, then feed a bounded
            // pipeline as the driver consumes requests. Never erase outstanding
            // timestamps just because a callback is slow.
            const priming = Math.min(8, 1 + Math.floor(waiting / 50));
            const pendingLimit = probing ? PIPELINE_PROBE_LIMIT : !this.encoderWarm ? priming
                : Math.max(this.codecDepth + (this.overloaded ? 2 : 5),
                    this.overloaded ? Math.max(2, priming) : ENCODER_QUEUE_LIMIT + 2);
            const buffering = holding || this.rateFrames.length > 0;
            if (!buffering && this.pendingTimestamps.length >= pendingLimit) {
                if (this.encoderWarm && !this.overloaded && highRateCapture) {
                    this.encoderSkipped += elapsedSlots - 1;
                    this.deferredSlot = 'encoder';
                } else if (this.encoderWarm) {
                    this.encoderSkipped += elapsedSlots;
                }
                return;
            }

            // Shed work BEFORE encoding. Skipping an input preserves the
            // reference chain, dropping an encoded delta does not.
            if (this.queue.bytes > this._videoQueueLimit()) {
                this._discardRateFrames();
                this.encoderSkipped += elapsedSlots;
                this.uploadSkipped += elapsedSlots;
                return;
            }
            if (this.awaitingKey && now - this.lastKeyAt >= 200) this._requestKeyframe();
            // Only the display track reader counts captured frames. Gecko's
            // playback counters can freeze at zero on a covered preview even
            // while VideoFrame(video) continues returning fresh pixels.
            if (highRateCapture) {
                if (this.captureFrames === this.lastHighRateFrame
                        && (!this.forceKeyframe || this.rateFrames.length)
                        && now - this.lastHighRateAt < 15) {
                    this.unchangedSlots += elapsedSlots - 1;
                    this.deferredSlot = 'capture';
                    return;
                }
                this.lastHighRateFrame = this.captureFrames;
                this.lastHighRateAt = now;
            }
            const dueFrames = this.frameIndex === 0 || this.overloaded || (this.fps > 60 && this.captureReader)
                ? 1 : Math.min(2, elapsedSlots);
            if (this.encoderWarm) {
                this.encoderSkipped += elapsedSlots - dueFrames;
                this.scheduleSkipped += elapsedSlots - dueFrames;
            }
            const frameUs = 1000000 / this.fps;
            // Late ticks can catch up one frame. Older missed slots remain
            // gaps in the media timeline instead of shifting every later frame.
            for (let slot = latestSlot - dueFrames + 1; slot <= latestSlot; slot++) {
                if (!this.running) return;
                if (!buffering && (this.pendingTimestamps.length >= pendingLimit
                        || encoder.encodeQueueSize >= (this.overloaded ? 2 : ENCODER_QUEUE_LIMIT))) {
                    this.encoderSkipped += latestSlot - slot + 1;
                    break;
                }
                const slotUs = Math.round(slot * frameUs);
                const timestamp = slotUs + 1;
                const duration = Math.round((slot + 1) * frameUs) - slotUs;
                let frame;
                try {
                    frame = this._frameForEncode(timestamp, duration);
                } catch (error) {
                    this._fail(`Could not prepare a video frame: ${error.message || error}`);
                    return;
                }
                if (!frame) {
                    this.captureSkipped++;
                    if (this.captureMissingSince === null) this.captureMissingSince = now;
                    if (now - this.captureMissingSince >= 5000) {
                        this._fail('Screen capture stopped delivering readable video frames.');
                        return;
                    }
                    continue;
                }
                this.captureMissingSince = null;
                if (buffering) {
                    // Submit older captures first. The current picture only
                    // counts against the retention budget if it must wait.
                    const pixels = (frame.codedWidth || this.width) * (frame.codedHeight || this.height);
                    this.rateFrames.push({frame, timestamp, pixels, at:now});
                    this.ratePixels += pixels;
                    if (!holding) this._resumeRateFrames(encoder, pendingLimit, now);
                    if (this.rateFrames.length > ENCODER_QUEUE_LIMIT || this.ratePixels > RATE_FRAME_PIXELS) {
                        const dropped = this.rateFrames.pop();
                        this.ratePixels -= dropped.pixels;
                        dropped.frame.close();
                        this.encoderSkipped++;
                        this.uploadSkipped++;
                    }
                    return;
                }
                if (!this._submitVideo(encoder, frame, timestamp, now)) return;
            }
        }

        _resumeRateFrames(encoder, pendingLimit, now) {
            // Catch up one extra picture per tick, leaving headroom for
            // the next capture and respecting both encoder queue limits.
            for (let n = 0; n < 2 && this.rateFrames.length; n++) {
                const limit = n === 0 ? pendingLimit : pendingLimit - 2;
                if (!this.running || encoder !== this.encoder || encoder.encodeQueueSize >= ENCODER_QUEUE_LIMIT
                        || this.pendingTimestamps.length >= limit) return;
                const item = this.rateFrames.shift();
                this.ratePixels -= item.pixels;
                if (!this._submitVideo(encoder, item.frame, item.timestamp, now)) return;
            }
        }

        _submitVideo(encoder, frame, timestamp, now) {
            const keyFrame = this.forceKeyframe
                || this.frameIndex === 0
                || (now - this.lastKeyAt) >= KEYFRAME_INTERVAL_MS;
            if (keyFrame) {
                this.forceKeyframe = false;
                this.lastKeyAt = now;
            }
            try {
                if (!this.pendingTimestamps.length) this.lastOutputAt = now;
                if (this.audioEnabled && this.audioOriginUs === null) {
                    this.lastPcmAt = now;
                    this.audioOriginUs = Math.round(this.audioContext.currentTime * 1e6);
                }
                if (this.waitingSince === null) this.waitingSince = now;
                this.pendingTimestamps.push(timestamp);
                encoder.encode(frame, { keyFrame });
            } catch (err) {
                this._onEncoderError(err);
                return false;
            } finally {
                frame.close();
            }
            this.frameIndex += 1;
            return true;
        }

        _markRelayLive() {
            if (this.relayLive) return;
            this.relayLive = true;
            this.emit('relay-live', {});
        }

        // Ask for one IDR, not one per batch. Both the status poll and the
        // batch response can report the same outstanding request before the
        // forced keyframe has travelled back to the relay; re-arming on each
        // one produced a run of IDRs (a bitrate spike and a visible stutter).
        _requestKeyframe() {
            const now = performance.now();
            if (this.forceKeyframe) return;
            if (now - this.lastForcedKeyAt < 200) return;
            this.lastForcedKeyAt = now;
            this.forceKeyframe = true;
        }

        // A worker's timers keep running when its tab is hidden; the page's
        // own timers do not. The worker posts one heartbeat at a time and waits
        // for the ack below, so a busy main thread misses beats instead of
        // accumulating a queue of stale ticks. The heartbeat also drives batch
        // coalescing and the status poll, both of which would otherwise stall
        // on a throttled main-thread timer.
        _startHeartbeat() {
            this._stopHeartbeat();
            if (typeof global.Worker !== 'function'
                    || typeof global.Blob !== 'function'
                    || !global.URL
                    || typeof global.URL.createObjectURL !== 'function') {
                return false;
            }
            const source = `
                let timer = null;
                let pending = false;
                onmessage = (event) => {
                    const data = event.data || {};
                    if (data.type === 'start') {
                        clearInterval(timer);
                        pending = false;
                        timer = setInterval(() => {
                            if (pending) return;
                            pending = true;
                            postMessage(0);
                        }, data.interval);
                    } else if (data.type === 'ack') {
                        pending = false;
                    } else if (data.type === 'stop') {
                        clearInterval(timer);
                        timer = null;
                        close();
                    }
                };
            `;
            try {
                const blob = new global.Blob([source], { type: 'text/javascript' });
                const url = global.URL.createObjectURL(blob);
                const worker = new global.Worker(url);
                worker.onmessage = () => this._heartbeatTick();
                worker.onerror = (event) => {
                    if (event && typeof event.preventDefault === 'function') event.preventDefault();
                    console.warn('[StudioIngest] Heartbeat worker failed; falling back to a page timer.');
                    this._stopHeartbeat();
                    if (this.running && !this.timer) {
                        const interval = 1000 / this.fps;
                        this.timer = setInterval(() => this._tick(), Math.max(1, interval / 2));
                    }
                };
                this.heartbeat = worker;
                this.heartbeatUrl = url;
                worker.postMessage({
                    type: 'start',
                    interval: this.fps > 60 ? Math.max(4, Math.floor(1000 / this.fps))
                        : Math.max(1, Math.round(1000 / this.fps / 2))
                });
                return true;
            } catch (err) {
                console.warn('[StudioIngest] Could not start the heartbeat worker:', err);
                return false;
            }
        }

        _stopHeartbeat() {
            const worker = this.heartbeat;
            this.heartbeat = null;
            if (worker) {
                try { worker.postMessage({ type: 'stop' }); } catch (err) { /* gone */ }
                try { worker.terminate(); } catch (err) { /* gone */ }
            }
            if (this.heartbeatUrl) {
                try { global.URL.revokeObjectURL(this.heartbeatUrl); } catch (err) { /* gone */ }
                this.heartbeatUrl = null;
            }
            this._releaseBatchWaiters(true);
        }

        _ackHeartbeat() {
            if (!this.heartbeat) return;
            try { this.heartbeat.postMessage({ type: 'ack' }); } catch (err) { /* gone */ }
        }

        _heartbeatTick() {
            if (!this.running) return;
            try {
                this._tick();
                this._releaseBatchWaiters();
                this._maybePollStatus();
            } finally {
                this._ackHeartbeat();
            }
        }

        _maybePollStatus() {
            if (!this.session || this.statusPolling) return;
            if (performance.now() - this.lastStatusAt < 900) return;
            this._pollStatus();
        }

        // The pump wants to give the encoder one more frame time before it
        // composes a batch. A page timer can be a second late in a hidden tab,
        // which would add a second of latency to every batch; wait for the
        // heartbeat instead, with a page timer only as a last resort.
        _waitForBatchDelay(ms) {
            if (!this.heartbeat) {
                return new Promise((resolve) => setTimeout(resolve, ms));
            }
            return new Promise((resolve) => {
                let finished = false;
                const finish = () => {
                    if (finished) return;
                    finished = true;
                    clearTimeout(timer);
                    resolve();
                };
                const timer = setTimeout(finish, ms + 1000);
                this.batchWaiters.push({ at: performance.now() + ms, resolve: finish });
            });
        }

        _releaseBatchWaiters(force) {
            if (!this.batchWaiters.length) return;
            const now = performance.now();
            const ready = [];
            this.batchWaiters = this.batchWaiters.filter((waiter) => {
                if (!force && waiter.at > now) return true;
                ready.push(waiter);
                return false;
            });
            for (const waiter of ready) waiter.resolve();
        }

        // Measures the rate the uplink actually carries, using only the time
        // spent inside a POST. Dividing by wall-clock time since the previous
        // sample would instead measure the encoder's own output rate: the pump
        // idles while the encoder produces the next frames, so a healthy
        // 4 Mbps stream always looks like a 4 Mbps link and the adaptation
        // walks the bitrate down until the picture collapses.
        _noteUpload(bytes, elapsedMs, queuedAtSend = 0) {
            if (!(bytes > 0) || !(elapsedMs > 0)) return;
            const now = performance.now();
            this.uploadWindowBytes += bytes;
            this.uploadWindowMs += elapsedMs;
            this.uploadWindowPeakMs = Math.max(this.uploadWindowPeakMs, elapsedMs);
            this.uploadWindowMinMs = Math.min(this.uploadWindowMinMs, elapsedMs);
            this.uploadSamples += 1;
            // A recovery can straddle two windows while the queue drains.
            // Compare consecutive large POSTs. Discount smaller payloads
            // proportionally and require a gain over the smoothed rate too.
            if (this.remote && this.bitrate < this.requestedBitrate && this.fps > 60) {
                const prior = this.previousPost;
                if (prior && bytes >= BATCH_MIN_BYTES && this.uploadRate
                        && bytes * 1000 / elapsedMs > this.uploadRate * 1.25) {
                    const expectedMs = prior.elapsedMs * Math.min(1, bytes / prior.bytes);
                    if (elapsedMs <= expectedMs * 0.6) this.recoveryHint = {at:now, expectedMs};
                }
                this.previousPost = bytes >= BATCH_MIN_BYTES ? {bytes, elapsedMs} : null;
            }
            // On a remote page one round trip can produce over 150 ms of
            // media. If every POST empties the queue, its measured rate is
            // often just the media rate. Still react to a batch nearing its
            // limit or a queue approaching the video shedding threshold.
            if (this.remote && (queuedAtSend > 0 || this.queue.bytes >= Math.min(
                    this.batchBytes, this._videoQueueLimit() / 2))) {
                this.uploadWindowBacklog = true;
            }
            // Don't react to one slow ACK. During startup require two
            // transfers in a row with substantial net queue growth and
            // a large sample with a full next batch already waiting.
            const growing = this.queue.bytes - queuedAtSend > bytes * 1.25;
            const saturated = this.remote && !this.uploadRate && this.uploadSamples >= 3
                && this.uploadWindowMs >= ADAPT_MIN_WINDOW_MS / 2
                && bytes >= this.batchBytes * 0.75 && this.queue.bytes >= this.batchBytes
                && this.uploadGrowing && growing;
            this.uploadGrowing = growing;
            if ((!saturated && this.uploadWindowMs < ADAPT_MIN_WINDOW_MS)
                    || this.uploadWindowBytes < ADAPT_MIN_BYTES) {
                return;
            }
            // A large transfer is more representative than the first tiny
            // startup POSTs, whose elapsed time is almost entirely RTT.
            const sample = Math.min(100 * 1024 * 1024,
                saturated ? bytes * 1000 / elapsedMs : this.uploadWindowBytes * 1000 / this.uploadWindowMs);
            this.uploadRate = this.uploadRate
                ? (this.uploadRate * (1 - UPLOAD_RATE_ALPHA)) + (sample * UPLOAD_RATE_ALPHA)
                : sample;
            const backlog = this.uploadWindowBacklog;
            const peakMs = this.uploadWindowPeakMs;
            // A low RTT alone isn't evidence of new capacity. Remember a
            // whole window of slow, queue-clearing POSTs at reduced quality.
            if (this.remote && !backlog && this.bitrate < this.requestedBitrate) {
                this.recoveryPostMs = Math.max(this.recoveryPostMs, this.uploadWindowMinMs);
            }
            // One fast ACK cannot trigger an increase. Require a subsequent
            // full window of fast, queue-clearing transfers.
            const hint = this.recoveryHint;
            if (hint && hint.waitingForWindow) {
                // Only add a recovery opportunity if the capture FIFO can
                // cover the rate drain without exceeding its pixel budget.
                const capture = this.latestCapture;
                const pixels = (capture?.codedWidth || this.width) * (capture?.codedHeight || this.height);
                const frames = Math.min(ENCODER_QUEUE_LIMIT, Math.ceil(this.fps * RATE_DRAIN_MS / 1000));
                if (!backlog && now - hint.at <= 3 * ADAPT_MIN_WINDOW_MS
                        && peakMs <= Math.min(200, hint.expectedMs * 0.6)
                        && this.captureReader && capture && !this.canvasOnly && now - this.captureAt < 250
                        && pixels * frames <= RATE_FRAME_PIXELS) {
                    this.recoveryPostMs = Math.max(this.recoveryPostMs, hint.expectedMs);
                }
                this.recoveryHint = null;
            } else if (hint) {
                hint.waitingForWindow = true;
            }
            this.uploadWindowMinMs = Infinity;
            this.uploadWindowPeakMs = 0;
            this.uploadWindowBacklog = false;
            this.uploadWindowBytes = 0;
            this.uploadWindowMs = 0;
            // Preserve the original batch ceiling while draining a backlog.
            // Smaller POSTs would spend more time waiting for ACKs.
            const limit = this._batchLimit();
            if (!this.remote || this.queue.bytes <= limit || limit > this.batchBytes) this.batchBytes = limit;

            // A small, uncongested POST measures round-trip overhead, not
            // available bandwidth. Require actual backlog before downshifting.
            if (!saturated && now - this.lastAdaptAt < ADAPT_MIN_INTERVAL_MS) return;
            let next = adaptiveEncoderBitrate(
                this.requestedBitrate, this.bitrate, this.uploadRate, this.audioEnabled);
            // When every POST clears the queue, measured throughput follows
            // production even after capacity returns. Try one gradual step
            // only after even the slowest POST takes at least 40% less
            // time than the fastest in the earlier window.
            const probe = this.remote && !backlog && peakMs <= Math.min(200, this.recoveryPostMs * 0.6)
                && this.bitrate < this.requestedBitrate && !this.overloaded && this.encodeDelayMs < 40
                && !this.codecDepth && !this.expectBufferedCodec
                && now - this.lastRaiseAt >= ADAPT_RAISE_INTERVAL_MS;
            if (probe) next = Math.min(this.requestedBitrate, Math.round(this.bitrate * 1.25));
            this.pendingRate = null;
            if (next === this.bitrate) return;
            const lowering = next < this.bitrate;
            const draining = queuedAtSend === 0 && this.queue.bytes < bytes
                && this.queue.bytes < this._videoQueueLimit() / 2;
            if (lowering && this.remote && (!backlog || draining)) return;
            if (lowering && this.queue.bytes < Math.min(this._videoQueueLimit() / 2,
                    (this.bitrate / 8 + (this.audioEnabled ? PCM_BYTES_PER_SEC : 0)) * 0.15)) return;
            // Lower quickly, raise slowly: a brief tunnel burst must not push
            // the encoder back over the link and start the queue growing again.
            if (!lowering && now - this.lastRaiseAt < ADAPT_RAISE_INTERVAL_MS) return;
            if (this.pendingTimestamps.length || this.encoder?.encodeQueueSize) {
                const drainMs = this.codecDepth ? Math.min(400, 100 + 1000 * this.codecDepth / this.fps) : 100;
                // A timed-out probe also consumes the cooldown. Repeated
                // drains must not stall a sender with delayed callbacks.
                if (probe) this.lastRaiseAt = now;
                const waitMs = probe ? RATE_DRAIN_MS : lowering ? drainMs : 500;
                this.pendingRate = {target: next, probe, until: now + waitMs};
                return;
            }
            this._commitRate(next, now);
        }

        _commitRate(next, now) {
            const lowering = next < this.bitrate;
            if (!this._setEncoderBitrate(next)) return;
            if (lowering) this.recoveryPostMs = 0;
            this.recoveryHint = null;
            this.previousPost = null;
            this.lastAdaptAt = now;
            // A raise is paced from the last change, so a brief high sample
            // cannot walk the encoder back up in a single second.
            this.lastRaiseAt = now;
        }

        _recordBitrateChange(now) {
            this.bitrateChanges++;
            this.lastBitrateChangeMs = Math.round(now - this.startedAt);
        }

        _setEncoderBitrate(bitrate) {
            const encoder = this.encoder;
            if (!encoder || encoder.state !== 'configured' || !this.encoderConfig) return false;
            // Reconfiguring an already-configured VideoEncoder RESETS the codec
            // and cancels every encode job still in its queue. The adaptation
            // runs on the upload pump, not on the encode tick, so a normal
            // hardware encoder has frames in flight on every sample: each
            // retarget threw away a burst of frames the viewer never received,
            // up to once every ADAPT_MIN_INTERVAL_MS, on exactly the congested
            // link the adaptation was meant to help. Wait for an idle encoder;
            // _noteUpload leaves lastAdaptAt alone when this returns false, so
            // the very next sample retries instead of latching a stale target.
            if (this.pendingTimestamps.length || encoder.encodeQueueSize > 0) return false;
            try {
                encoder.configure(Object.assign({}, this.encoderConfig, { bitrate }));
            } catch (err) {
                console.warn('[StudioIngest] Could not retarget the encoder bitrate:', err);
                return false;
            }
            this.encoderConfig = Object.assign({}, this.encoderConfig, { bitrate });
            if (bitrate !== this.bitrate) this._recordBitrateChange(performance.now());
            this.bitrate = bitrate;
            // A reconfigure can leave the reference chain ambiguous; the next
            // frame is a cheap place to re-anchor it.
            this.forceKeyframe = true;
            this.emit('bitrate', { bitrate });
            return true;
        }

        _batchLimit() {
            const base = adaptiveBatchBytes(this.uploadRate);
            if (!this.remote) return base;
            // With one acknowledged upload at a time a 256 KiB ceiling caps
            // throughput below 21 Mbps at 100 ms RTT even on a fast link.
            // Allow queued 4K media to amortize a long RTT. Never wait for
            // this many bytes before sending the available frames.
            const bytesPerSec = this.bitrate / 8 + (this.audioEnabled ? PCM_BYTES_PER_SEC : 0);
            return Math.max(base, Math.min(2 * 1024 * 1024, Math.ceil(bytesPerSec * 0.4)));
        }

        // Sends batches until stopped. Each batch is a finite Blob: Chromium
        // cannot stream a request body over HTTP/1.1, and this host is plain
        // HTTP. Awaiting the response before composing the next batch is the
        // backpressure loop.
        async _pump() {
            const sequenced = this.session.sequenced === true;
            let batchId = 0;
            while (this.running && this.session) {
                const batch = await this.queue.takeBatch(
                    this.batchBytes, BATCH_DELAY_MS, () => this._waitForBatchDelay(BATCH_DELAY_MS));
                if (!batch || !this.running || !this.session) return;

                const queuedAtSend = this.queue.bytes;
                const blob = new global.Blob(batch.map((item) => item.data));
                const abort = new AbortController();
                this.pumpAbort = abort;
                let timedOut = false;
                const startedAt = performance.now();
                const timeout = setTimeout(() => {
                    timedOut = true;
                    try { abort.abort(); } catch (err) { /* already aborted */ }
                }, BATCH_TIMEOUT_MS);

                let response;
                let text;
                let accepted;
                const pending = sequenced ? {batch:batchId, frames:batch.length, startedAt, abort} : null;
                // Keep the original 30 s cancellation deadline across every
                // attempt. Only the initial request may be cut short by an
                // independent report that the server is waiting for it.
                if (pending && typeof AbortSignal.any === 'function') {
                    const transferMs = this.uploadRate ? 1000 * blob.size / this.uploadRate : 0;
                    pending.checkAfter = startedAt + Math.max(this.remote ? 4000 : 200, 4 * transferMs);
                    pending.firstAttempt = new AbortController();
                }
                this.pendingAck = pending;
                const suffix = sequenced ? `&batch=${batchId}` : '';
                try {
                    // Legacy hosts cannot deduplicate a lost acknowledgement.
                    // Retry only after explicit negotiation, within the same
                    // deadline, and never advance the queue without an ACK.
                    for (let attempt = 0; ; attempt++) {
                        if (!this.running) return;
                        if (pending?.confirmed) break;
                        if (abort.signal.aborted) throw new Error('Upload aborted');
                        try {
                            response = await fetch(this.session.ingestUrl + suffix, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/octet-stream' },
                                body: blob,
                                cache: 'no-store',
                                signal: attempt === 0 && pending?.firstAttempt
                                    ? AbortSignal.any([abort.signal, pending.firstAttempt.signal])
                                    : abort.signal
                            });
                            text = await response.text();
                            if (!this.running || this.stopping) return;
                            if ([408, 425, 502, 503, 504].includes(response.status)
                                    && sequenced && attempt < 3) {
                                throw new Error(`Temporary relay response ${response.status}`);
                            }
                            if (response.ok && sequenced) {
                                accepted = JSON.parse(text);
                                if (accepted.batch !== batchId || accepted.frames !== batch.length) {
                                    throw new Error('Invalid upload acknowledgement.');
                                }
                            }
                            break;
                        } catch (err) {
                            if (pending?.confirmed) break;
                            if (!sequenced || attempt >= 3 || abort.signal.aborted) throw err;
                            if (!this.running || this.stopping) return;
                            pending.firstAttempt = null;
                            this.uploadRetries++;
                            await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
                            if (timedOut) throw err;
                        }
                    }
                } catch (err) {
                    if (!this.running || this.stopping) return;
                    this._fail(timedOut
                        ? 'The host stopped answering the upload for 30 seconds. '
                            + 'The uplink is too slow or the host is not running.'
                        : this._describeFetchFailure(err));
                    return;
                } finally {
                    clearTimeout(timeout);
                    if (this.pumpAbort === abort) this.pumpAbort = null;
                    if (this.pendingAck === pending) this.pendingAck = null;
                }

                if (pending?.confirmed) {
                    // The server committed the exact batch, but the response
                    // was stranded. Don't count the wait as link throughput.
                    this.recoveredAcks++;
                    batchId++;
                    this._markRelayLive();
                    continue;
                }
                if (!response.ok) {
                    let detail = text;
                    try { detail = JSON.parse(text).error || text; } catch (err) { /* plain text */ }
                    if (!this.running || this.stopping) return;
                    this._fail(describeRelayFailure(describeStartFailure(response.status, detail)));
                    return;
                }

                if (!pending?.stalled) this._noteUpload(blob.size, performance.now() - startedAt, queuedAtSend);
                if (sequenced) batchId++;
                else {
                    try { accepted = JSON.parse(text); } catch (err) { /* older relay */ }
                }
                if (accepted && Number(accepted.frames) > 0) this._markRelayLive();
                // The relay reports a broken reference chain on the batch
                // response itself. Waiting for the 900ms status poll used to
                // leave the viewer decoding corrupt deltas for up to a second.
                if (accepted && accepted.needKeyframe) this._requestKeyframe();
            }
        }

        _describeFetchFailure(err) {
            if (err && err.name === 'AbortError') return 'The broadcast was cancelled.';
            if (err && err.name === 'TimeoutError') {
                return 'The host did not answer in time. Is start_host.bat still running?';
            }
            const message = (err && err.message) || String(err);
            if (/Failed to fetch|NetworkError|Load failed/i.test(message)) {
                return 'Could not reach the host server. Is start_host.bat still running?';
            }
            return `Could not upload the broadcast: ${message}`;
        }

        // Some browser/network combinations never finish loading the worklet
        // module. Reuse the already-authorized mix and the same 10 ms PCM wire
        // format. Only use a main-thread processor when the worklet fails.
        _startBackupAudio() {
            const context = this.audioContext;
            if (this.stopping || this.backupAudio || !this.audioInput ||
                    typeof context?.createScriptProcessor !== 'function') return false;
            let node, sink;
            try {
                node = context.createScriptProcessor(1024, AUDIO_CHANNELS, AUDIO_CHANNELS);
                sink = context.createGain();
                sink.gain.value = 0;
                let pcm = new Int16Array(AUDIO_FRAME_SAMPLES * AUDIO_CHANNELS);
                let offset = 0;
                node.onaudioprocess = event => {
                    if (this.audioNode !== node || !this.running) return;
                    const input = event.inputBuffer;
                    const left = input.getChannelData(0);
                    const right = input.numberOfChannels > 1 ? input.getChannelData(1) : left;
                    const start = context.currentTime - input.length / AUDIO_RATE;
                    for (let i = 0; i < input.length; ++i) {
                        pcm[offset++] = Math.round(Math.max(-1, Math.min(1, left[i])) * 32767);
                        pcm[offset++] = Math.round(Math.max(-1, Math.min(1, right[i])) * 32767);
                        if (offset !== pcm.length) continue;
                        const timestamp = Math.round((start + (i + 1 - AUDIO_FRAME_SAMPLES) / AUDIO_RATE) * 1e6);
                        this._onPcm({timestamp, format:'s16le', buffer:pcm.buffer});
                        pcm = new Int16Array(AUDIO_FRAME_SAMPLES * AUDIO_CHANNELS);
                        offset = 0;
                    }
                };
                this.audioInput.connect(node);
                node.connect(sink);
                sink.connect(context.destination);
            } catch (err) {
                this._disconnectAudio(node, sink);
                console.warn('[StudioIngest] Backup audio unavailable:', err);
                return false;
            }
            this._disconnectAudio(this.audioNode, this.audioSink);
            this.audioNode = node;
            this.audioSink = sink;
            this.audioProcessorFailed = false;
            this.lastPcmAt = this.audioOriginUs === null ? null : performance.now();
            this.backupAudio = true;
            return true;
        }

        _disconnectAudio(node, sink) {
            if (node) {
                if (node.port) node.port.onmessage = null;
                if ('onaudioprocess' in node) node.onaudioprocess = null;
                node.onprocessorerror = null;
                try { this.audioInput.disconnect(node); } catch (_) { /* already gone */ }
                try { node.disconnect(); } catch (_) { /* already gone */ }
            }
            try { sink?.disconnect(); } catch (_) { /* already gone */ }
        }

        async _setupAudio() {
            if (!this.audioEnabled) return;
            const context = this.audioContext;
            if (!context.audioWorklet) throw new Error('This browser has no AudioWorklet support.');

            let workletTimer = null;
            try {
                await Promise.race([
                    context.audioWorklet.addModule(`${WORKLET_URL}?v=3`),
                    new Promise((resolve, reject) => {
                        workletTimer = setTimeout(
                            () => reject(new Error('The audio worklet did not load in time.')),
                            WORKLET_LOAD_TIMEOUT_MS
                        );
                    })
                ]);
            } finally {
                if (workletTimer) clearTimeout(workletTimer);
            }
            let node = null;
            let sink = null;
            try {
                node = new global.AudioWorkletNode(context, 'studio-pcm-tap', {
                    numberOfInputs: 1,
                    numberOfOutputs: 1,
                    outputChannelCount: [AUDIO_CHANNELS],
                    processorOptions: {
                        frameSize: AUDIO_FRAME_SAMPLES,
                        channels: AUDIO_CHANNELS,
                        format: 's16le'
                    }
                });

                this.audioInput.connect(node);
                // The tap has to be part of a graph that reaches the
                // destination, or the audio thread never pulls it. A zero-gain
                // sink keeps it processing without sending the broadcast mix
                // to the speakers, which would feed the microphone back on
                // itself.
                sink = context.createGain();
                sink.gain.value = 0;
                node.connect(sink);
                sink.connect(context.destination);
            } catch (err) {
                // Nothing is retained on a partial setup, so a retry (or a
                // video-only broadcast) does not leave a live tap behind.
                this._disconnectAudio(node, sink);
                throw err;
            }

            this.audioNode = node;
            this.audioSink = sink;

            node.onprocessorerror = () => {
                if (this.audioNode === node) this.audioProcessorFailed = true;
            };
            node.port.onmessage = event => this._onPcm(event.data);
        }

        _onPcm(message) {
            if (!this.running || this.audioOriginUs === null || !message
                    || message.format !== 's16le' || !message.buffer
                    || message.buffer.byteLength !== AUDIO_FRAME_BYTES
                    || message.timestamp < this.audioOriginUs) return;
            this.lastPcmAt = performance.now();
            if (this.audioOpen) {
                this._sendPcm(message);
                return;
            }
            // Bounded at two seconds even if the GPU never calls back.
            if (this.audioPreroll.length >= 2 * AUDIO_RATE / AUDIO_FRAME_SAMPLES) {
                this.audioPreroll.shift();
                this.droppedAudio++;
            }
            this.audioPreroll.push(message);
        }

        _sendPcm(message) {
            const payload = new Uint8Array(message.buffer);
            this.audioChunks++;
            this.audioBytes += payload.byteLength;
            this._enqueue(frameMessage(AUDIO, payload, message.timestamp), 'audio');
        }

        _confirmUpload(status, pollStartedAt) {
            const pending = this.pendingAck;
            if (!pending || !status.id || status.id !== this.session?.id
                    || pending.abort.signal.aborted) return;
            if (pending.firstAttempt && !pending.stalled) {
                // Date the observation by request start. A delayed status
                // body predating the POST must never cancel a healthy upload.
                if (status.idleBatch !== pending.batch ||
                        (status.state !== 'live' && status.state !== 'starting')) {
                    pending.firstIdleAt = null;
                } else if (pollStartedAt >= pending.checkAfter) {
                    if (pending.firstIdleAt == null) pending.firstIdleAt = pollStartedAt;
                    else if (pollStartedAt - pending.firstIdleAt >= (this.remote ? 400 : 200)) {
                        pending.stalled = true;
                        this.idleRetries++;
                        pending.firstAttempt.abort();
                    }
                }
            }
            const ack = status.uploadAck;
            // Normal responses win. An independent status poll may release
            // the pump only for this session's exact completed sequence.
            if (!ack || status.state !== 'live'
                    || ack.batch !== pending.batch || ack.frames !== pending.frames
                    || performance.now() - pending.startedAt < 400) return;
            pending.confirmed = true;
            pending.abort.abort();
        }

        async _pollStatus() {
            if (!this.running || !this.session || this.statusPolling) return;
            const now = performance.now();
            const probing = !this.remote && this.pendingAck && now - this.pendingAck.startedAt >= 200;
            if (now - this.lastStatusAt < (probing ? 200 : 500)) return;
            this.lastStatusAt = now;
            this.statusPolling = true;
            const session = this.session;
            try {
                const response = await fetch(session.statusUrl, {
                    cache: 'no-store', signal: AbortSignal.timeout(5000)
                });
                if (!response.ok) throw new Error(String(response.status));
                const status = await response.json();
                if (!this.running || session !== this.session) return;
                this.statusFailures = 0;
                this.lastStatus = status;
                this._confirmUpload(status, now);
                if (status.needKeyframe) this._requestKeyframe();
                this.serverDropped = status.droppedVideo || 0;
                if (Number(status.videoFrames) > 0 || Number(status.audioFrames) > 0) {
                    this._markRelayLive();
                }
                this.emit('status', status);
                if (status.state === 'failed') {
                    this._fail(describeRelayFailure(status.error));
                } else if (status.state === 'ended' || status.state === 'stopping') {
                    this._fail('The host relay closed the broadcast.');
                }
            } catch (err) {
                if (!this.running || session !== this.session) return;
                this.statusFailures += 1;
                if (this.statusFailures >= 3) {
                    this._fail('Lost contact with the host relay. Is start_host.bat still running?');
                }
            } finally {
                this.statusPolling = false;
            }
        }

        _fail(message) {
            if (this.stopping) return;
            this.stopping = true;
            this.running = false;
            this._discardRateFrames();
            clearInterval(this.timer);
            this.timer = null;
            clearInterval(this.statusTimer);
            this.statusTimer = null;
            this._stopHeartbeat();
            const session = this.session;
            this.emit('error', { message, session });
            // Free the server session promptly; the upload abort alone would
            // also do it, but only once the socket notices.
            if (session) {
                fetch(`${session.stopUrl}?token=${encodeURIComponent(session.token)}`, {
                    method: 'DELETE',
                    keepalive: true,
                    signal: AbortSignal.timeout(STOP_TIMEOUT_MS)
                }).catch(() => {});
            }
            // closeLocal is deferred: _fail can be reached from inside the
            // encoder's own output callback, and closing an encoder from that
            // callback is not something the API promises to tolerate.
            setTimeout(() => this._closeLocal(), 0);
        }

        _closeLocal() {
            this._stopHeartbeat();
            this._releaseCapture();
            if (this.encoder && this.encoder.state !== 'closed') {
                try { this.encoder.close(); } catch (err) { /* already closed */ }
            }
            this.encoder = null;
            this.canvas = null;
            this.context2d = null;
            this._disconnectAudio(this.audioNode, this.audioSink);
            this.audioNode = null;
            this.audioSink = null;
            if (this.pumpAbort) {
                try { this.pumpAbort.abort(); } catch (err) { /* aborted */ }
                this.pumpAbort = null;
            }
            this.audioPreroll.length = 0;
            this.queue.clear();
            this.queue.close();
        }

        async start() {
            if (this.running || this.stopping) return;
            if (this.startPromise) return this.startPromise;
            this.startPromise = this._start();
            try {
                return await this.startPromise;
            } finally {
                this.startPromise = null;
            }
        }

        async _start() {
            if (!global.VideoEncoder || !global.VideoFrame || !global.OffscreenCanvas) {
                throw new Error('This browser cannot encode video with WebCodecs.');
            }

            const selected = await negotiateVideoRate({
                width: this.width,
                height: this.height,
                fps: this.fps,
                bitrate: this.bitrate,
                cbr: this.cbr,
                contentHint: this.contentHint
            }, () => this.stopping);
            if (this.stopping) return;
            if (!selected) {
                throw new Error(`This machine cannot encode H.264 at ${this.width}×${this.height} and ${this.fps} fps. Try a lower resolution or frame rate.`);
            }
            const {config, fps} = selected;
            this.fps = fps;
            this.encoderConfig = config;

            try {
                this._openEncoder(config);
            } catch (err) {
                this._closeLocal();
                throw new Error(`Could not start the H.264 encoder: ${(err && err.message) || err}`);
            }

            // The audio tap is built BEFORE the relay session exists. The
            // session tells ffmpeg whether to open a PCM input, and an ffmpeg
            // waiting on a pipe that never receives a byte produces no output
            // at all. Deciding the flag first means a failed tap simply becomes
            // a video-only session instead of a dead broadcast.
            try {
                await this._setupAudio();
            } catch (err) {
                if (!this.stopping) {
                    this.audioEnabled = this._startBackupAudio();
                    console.warn('[StudioIngest] Audio worklet unavailable:', err);
                    if (!this.audioEnabled) this.emit('audio-unavailable', {message: err?.message || String(err)});
                }
            }

            if (this.stopping) {
                this._closeLocal();
                return;
            }
            let response;
            try {
                response = await fetch('/stream-api/studio/session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    cache: 'no-store',
                    signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
                    body: JSON.stringify({
                        width: this.outputWidth,
                        height: this.outputHeight,
                        inputWidth: this.width,
                        inputHeight: this.height,
                        fps: this.fps,
                        bitrate: this.bitrate,
                        cbr: this.cbr,
                        audio: this.audioEnabled,
                        audioBitrate: this.audioBitrate,
                        sequenced: true,
                        remote: this.remote
                    })
                });
            } catch (err) {
                this._closeLocal();
                throw new Error(this._describeFetchFailure(err));
            }
            if (!response.ok) {
                let detail = '';
                try { detail = await response.text(); } catch (err) { /* no body */ }
                this._closeLocal();
                throw new Error(describeStartFailure(response.status, detail));
            }
            try {
                this.session = await response.json();
            } catch (err) {
                this._closeLocal();
                throw new Error(this._describeFetchFailure(err));
            }
            // Capture can end while the server probes FFmpeg. The earlier
            // stop had no token to DELETE. Retire this late session exactly
            // once and never restart the encoder or its heartbeat.
            if (this.stopping) {
                this._closeLocal();
                await this._stopSession();
                return;
            }

            if (this.width !== this.outputWidth && !this.session.relayScaling) {
                await this._stopSession();
                this._closeLocal();
                throw new Error('The host changed during startup. Reload Studio to refresh its 4K settings.');
            }
            this.running = true;
            this.stopping = false;
            this.startedAt = performance.now();
            this._readCapture();
            this.statsAt = this.startedAt;
            this.uploadRate = 0;
            this.batchBytes = this._batchLimit();
            this.uploadWindowBytes = 0;
            this.uploadWindowMs = 0;
            this.uploadSamples = 0;
            this.uploadGrowing = false;
            this.uploadWindowBacklog = false;
            this.uploadWindowPeakMs = 0;
            this.uploadWindowMinMs = Infinity;
            this.recoveryPostMs = 0;
            this.recoveryHint = null;
            this.previousPost = null;
            this.pendingRate = null;
            this.lastAdaptAt = 0;
            this.lastRaiseAt = 0;
            this.relayLive = false;
            this.encoderWarm = false;
            const interval = 1000 / this.fps;
            this.lastVideoSlot = -1;
            this.deferredSlot = null;
            this.lastKeyAt = 0;
            this.frameIndex = 0;

            // Start the pump before the first frame so its queue has a
            // consumer already waiting when the encoder emits.
            this.pump = this._pump().catch((err) => {
                if (!this.stopping) this._fail(err.message || String(err));
            });
            if (!this._startHeartbeat()) {
                // No Worker (or it was blocked): the visible tab still runs a
                // page timer normally. This is the old behaviour, not a
                // silent stall.
                this.timer = setInterval(() => this._tick(), Math.max(1, interval / 2));
            }
            this._tick();
            this.statusTimer = setInterval(() => this._pollStatus(), 1000);
            this.emit('started', {
                width: this.outputWidth,
                height: this.outputHeight,
                fps: this.fps,
                bitrate: this.bitrate,
                audio: this.audioEnabled,
                config
            });
            // Resolves when the broadcast is RUNNING, not when it ends. The
            // pump promise lives on `this.pump`; returning it here made
            // `await publisher.start()` hang for the whole broadcast.
            return this;
        }

        async _stopSession() {
            const session = this.session;
            this.session = null;
            if (!session) return;
            if (this.pumpAbort) {
                try { this.pumpAbort.abort(); } catch (err) { /* aborted */ }
                this.pumpAbort = null;
            }
            this.queue.close();
            try {
                await fetch(`${session.stopUrl}?token=${encodeURIComponent(session.token)}`, {
                    method: 'DELETE',
                    keepalive: true,
                    signal: AbortSignal.timeout(STOP_TIMEOUT_MS)
                });
            } catch (err) {
                // The session frees when the upload socket closes anyway.
            }
        }

        async stop(options) {
            const keepalive = Boolean(options && options.keepalive);
            if (this.stopping && !this.running) return;
            this.stopping = true;
            this.running = false;
            this._discardRateFrames();
            clearInterval(this.timer);
            clearInterval(this.statusTimer);
            this.timer = null;
            this.statusTimer = null;
            this._stopHeartbeat();

            // Stop the pump and release any batch in flight. The DELETE below
            // is what tells the relay to close both pipe sockets, which is what
            // gives ffmpeg EOF and tears down the RTSP session.
            if (this.pumpAbort) {
                try { this.pumpAbort.abort(); } catch (err) { /* already aborted */ }
            }
            this.queue.close();

            const session = this.session;
            this.session = null;
            if (session) {
                const url = `${session.stopUrl}?token=${encodeURIComponent(session.token)}`;
                try {
                    // keepalive lets this survive the pagehide path, where the
                    // document is about to go away. The timeout keeps a stalled
                    // host from holding teardown open forever.
                    await fetch(url, {
                        method: 'DELETE',
                        keepalive,
                        signal: AbortSignal.timeout(STOP_TIMEOUT_MS)
                    });
                } catch (err) {
                    // The socket closing frees the session regardless.
                }
            }
            this._closeLocal();
            this.emit('stopped', {});
        }

        getStats() {
            const now = performance.now();
            const seconds = Math.max(0.001, (now - this.statsAt) / 1000);
            const frames = this.videoChunks - this.statsFrames;
            const bytes = this.videoBytes + this.audioBytes;
            const bytesDelta = bytes - this.statsBytes;
            // Use the same sample window for all three stages. The preview
            // fallback has no track reader, so source cadence is unknown.
            const captured = this.captureFrames - this.statsCaptured;
            const submitted = this.frameIndex - this.statsSubmitted;
            this.statsCaptured = this.captureFrames;
            this.statsSubmitted = this.frameIndex;
            this.statsAt = now;
            this.statsFrames = this.videoChunks;
            this.statsBytes = bytes;

            return {
                captureFps: this.captureReader ? captured / seconds : null,
                submittedFps: submitted / seconds,
                fps: frames / seconds,
                requestedBitrate: this.requestedBitrate,
                bitrateChanges: this.bitrateChanges,
                lastBitrateChangeMs: this.lastBitrateChangeMs,
                heldFrames: this.rateFrames.length,
                pendingAckMs: this.pendingAck ? Math.round(now - this.pendingAck.startedAt) : null,
                bitrate: (bytesDelta * 8) / seconds,
                targetBitrate: this.bitrate,
                uploadRate: this.uploadRate * 8,
                uploadRetries: this.uploadRetries,
                recoveredAcks: this.recoveredAcks,
                idleRetries: this.idleRetries,
                batchBytes: this.batchBytes,
                relayLive: this.relayLive,
                width: this.outputWidth,
                height: this.outputHeight,
                inputWidth: this.width,
                inputHeight: this.height,
                targetFps: this.fps,
                requestedFps: this.requestedFps,
                videoChunks: this.videoChunks,
                audioChunks: this.audioChunks,
                keyframes: this.keyframes,
                droppedVideo: this.droppedVideo,
                droppedAudio: this.droppedAudio,
                encoderSkipped: this.encoderSkipped,
                uploadSkipped: this.uploadSkipped,
                scheduleSkipped: this.scheduleSkipped,
                bottleneck: this.bottleneck,
                captureFrames: this.captureFrames,
                unchangedSlots: this.unchangedSlots,
                encoderRestarts: this.encoderRestarts,
                directFrames: this.directFrames,
                captureSkipped: this.captureSkipped,
                stagingCanvas: Boolean(this.canvas),
                inFlight: this.pendingTimestamps.length,
                codecDepth: this.codecDepth,
                encodeDelayMs: Math.round(this.encodeDelayMs),
                overloaded: this.overloaded,
                serverDropped: this.serverDropped,
                queuedBytes: this.queue.bytes,
                queuedChunks: this.queue.length,
                encoderQueue: this.encoder ? this.encoder.encodeQueueSize : 0,
                config: this.encoderConfig,
                uptimeMs: this.startedAt ? now - this.startedAt : 0
            };
        }
    }

    function createPublisher(options) {
        return new StudioPublisher(options);
    }

    global.StudioIngest = {
        createPublisher,
        // Test seams for the pure protocol helpers.
        _pure: {
            evenInt,
            matchSourceDimensions,
            presetDimensions,
            h264LevelIdc,
            h264CodecCandidates,
            uploadDimensions,
            chooseEncoderConfig,
            negotiateVideoRate,
            frameHeader,
            frameMessage,
            videoFrameMessage,
            backpressureDecision,
            adaptiveBatchBytes,
            sustainableBitrate,
            adaptiveEncoderBitrate,
            createChunkQueue,
            describeStartFailure,
            describeRelayFailure,
            detailText
        }
    };
})(window);
