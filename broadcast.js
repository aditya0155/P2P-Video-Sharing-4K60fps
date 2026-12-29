'use strict';

/* ==========================================================================
   Rydius Studio — browser screen-share broadcaster

   Publishes a screen / window / camera to the SAME MediaMTX path ("live") the
   existing OBS workflow uses, over WHIP, so viewers and codec_bridge.js cannot
   tell the two apart. OBS support is untouched: this is a second way in, not a
   replacement.

   --------------------------------------------------------------------------
   Engines: NATIVE is the only one that can publish
   --------------------------------------------------------------------------
   NATIVE  getDisplayMedia -> addTrack -> WHIP. The browser's own encoder does
          the work. Works on every browser that can do WHIP at all, and the
          browser handles the packetizer, congestion control, RTX and keyframe
          requests. Bitrate/framerate/resolution are set through
          RTCRtpSender.setParameters(). Limitation: the codec must be one the
          browser offers, and there is no control over the keyframe interval.

   WEBCODECS  getDisplayMedia -> canvas -> VideoEncoder -> RTCRtpScriptTransform
          -> WHIP was intended to add exact codec/bitrate/keyframe control.
          It cannot work in any shipping browser: RTCRtpScriptTransform exposes
          only the sender's own encoded output, and no API accepts WebCodecs
          chunks as sender input (verified in Chrome 155; raw chunk writes throw
          "Invalid frame"). The code is kept behind
          WEBCODECS_SENDER_INJECTION_SUPPORTED = false so it can be re-enabled
          if such an API ships, but resolveEngine() always returns NATIVE today
          and reports that reason instead of silently downgrading.

   "auto" and an explicit "WebCodecs" selection both resolve to NATIVE. The
   resolved engine is always displayed, and the reason is logged, so a fallback
   is never silent.

   --------------------------------------------------------------------------
   Composition
   --------------------------------------------------------------------------
   Everything is composited onto a canvas first, in both engines. That is what
   makes the OBS-style scenes (screen, screen + camera PiP, camera only) work
   identically no matter which encoder is downstream, and it means the encoder
   always receives a track of exactly the requested resolution.

   The canvas is drawn on a self-correcting timer rather than rAF alone: a
   backgrounded tab throttles rAF to ~1 Hz, which would silently turn a live
   broadcast into a slideshow while the UI still claimed to be live. A watchdog
   notices a starved tick and says so in the log.

   --------------------------------------------------------------------------
   Teardown
   --------------------------------------------------------------------------
   Every exit path (Stop button, browser "Stop sharing" bar, track ended,
   pagehide, ICE failure) runs through stopBroadcast(), which DELETEs the WHIP
   resource so MediaMTX frees the publisher immediately instead of waiting out
   readTimeout.
   ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {

    const WHIP_PATH = '/stream-api/live/whip';
    const SETTINGS_KEY = 'rydius.studio.settings.v1';
    const MAX_LOG_LINES = 60;
    // WHIP is non-trickle, so every candidate must be in the offer. Bound the
    // wait the same way the player does: exit on a ROUTABLE candidate, or when
    // gathering completes, or at this cap. See awaitRoutableCandidate().
    const ICE_GATHER_CAP_MS = 6000;
    const ICE_SETTLE_MS = 400;
    // The WHIP POST budget, and it is deliberately far larger than the player's
    // WHEP figure.
    //
    // MediaMTX does not write the 201 until ICE AND DTLS have completed, so a
    // legitimate publish can take ~12s on this host: webrtcSTUNGatherTimeout
    // (2s) is nested inside webrtcHandshakeTimeout (10s), and a first publish
    // also pays DTLS setup. The viewer's 10s abort is right for WHEP — it is
    // attaching to an already-live source — but reusing it here aborted
    // handshakes that were about to succeed, so "could not start publishing"
    // appeared on exactly the slow uplink the feature exists to serve. 25s
    // leaves headroom over the ~12s real case while still bounding a stuck one.
    const WHIP_POST_TIMEOUT_MS = 25000;
    // How long a transient ICE 'disconnected' is tolerated before the publish
    // is abandoned. Comfortably longer than the path blips this host actually
    // sees (a phone hotspot reassociating) and shorter than the time a viewer
    // would sit wondering whether the stream is coming back.
    const DISCONNECT_GRACE_MS = 8000;
    // The outer backstop for the whole publish handshake: ICE config fetch +
    // gather (capped at ICE_GATHER_CAP_MS) + the WHIP POST + applying the
    // answer. It must comfortably exceed the POST budget or it aborts a
    // handshake it is supposed to be watching — which is exactly what a 30s
    // watchdog did against a 25s POST. 75s bounds a genuinely stuck start
    // without ever racing the steps it is watching.
    const PUBLISH_WATCHDOG_MS = 75000;

    const el = {};
    const IDS = [
        'studio-canvas', 'studio-preview-placeholder', 'studio-preview-badge',
        'studio-scene-group', 'studio-screen-name', 'studio-screen-meta',
        'studio-camera-meta', 'studio-mic-meta', 'btn-pick-screen',
        'btn-toggle-camera', 'btn-toggle-mic', 'mix-system', 'mix-system-value',
        'mix-mic', 'mix-mic-value', 'studio-master-fill', 'set-engine',
        'engine-hint', 'set-codec', 'set-resolution', 'set-framerate',
        'set-bitrate', 'bitrate-readout', 'bitrate-presets', 'set-gop',
        'set-audio-bitrate', 'set-mouse-cursor', 'btn-go-live',
        'btn-go-live-label', 'btn-stop', 'tele-bitrate', 'tele-fps',
        'tele-resolution', 'tele-rtt', 'tele-dropped', 'tele-queue', 'tele-note',
        'tele-audio-dropped',
        'studio-log', 'studio-status-badge', 'studio-status-text',
    ];
    IDS.forEach((id) => { el[id] = document.getElementById(id); });

    const ctx = el['studio-canvas'].getContext('2d', { alpha: false });

    /* ======================================================================
       Pure helpers — no DOM, no WebRTC. These are the functions js_checks.js
       extracts and unit-tests, so the arithmetic that decides codec strings,
       bitrate budgets and SDP is verified without a browser.
       ====================================================================== */
    // H.264 level selection, from the resolution/frame rate actually requested.
    //
    // The level is a DECLARATION in the SDP, not a limit the browser enforces,
    // so a wrong value is a real interoperability bug: a receiver that trusts
    // profile-level-id will refuse to decode a stream that exceeds it, and the
    // symptom is a viewer that connects and then shows nothing.
    //
    // Thresholds are MaxFS (total macroblocks per frame) and MaxMBPS
    // (macroblocks/second). Macroblocks are 16x16, so a 1920x1080 frame is
    // 120*68 = 8160 MB.
    const H264_LEVEL_TABLE = [
        { idc: 0x1e, fs: 1620, mbps: 40500 },    // 3.0
        { idc: 0x1f, fs: 3600, mbps: 108000 },   // 3.1
        { idc: 0x20, fs: 3960, mbps: 216000 },   // 3.2
        { idc: 0x28, fs: 8192, mbps: 245760 },   // 4.0
        { idc: 0x29, fs: 8192, mbps: 245760 },   // 4.1
        { idc: 0x2a, fs: 8704, mbps: 522240 },   // 4.2
        { idc: 0x32, fs: 22080, mbps: 589824 },  // 5.0
        { idc: 0x33, fs: 36864, mbps: 983040 },  // 5.1
        { idc: 0x34, fs: 36864, mbps: 2073600 }, // 5.2
    ];

    function macroblocksFor(width, height) {
        return Math.ceil(width / 16) * Math.ceil(height / 16);
    }

    function h264LevelIdcFor(width, height, framerate) {
        const mb = macroblocksFor(width, height);
        const mbps = mb * Math.max(1, framerate);
        for (const level of H264_LEVEL_TABLE) {
            if (mb <= level.fs && mbps <= level.mbps) return level.idc;
        }
        return H264_LEVEL_TABLE[H264_LEVEL_TABLE.length - 1].idc;
    }

    // Constrained baseline (profile_idc 0x42) with constraint_set1..3 is 0xE0
    // in the constraint byte -> "42e0". Baseline is the profile MediaMTX's own
    // docs recommend for browser publishing, and the one that cannot produce
    // B-frames, which is the hard WebRTC incompatibility every browser shares.
    function h264CodecString(width, height, framerate) {
        const level = h264LevelIdcFor(width, height, framerate);
        return 'avc1.42e0' + level.toString(16).padStart(2, '0');
    }

    // avc1.42e02a -> 42e02a. Lowercase hex, no 0x, exactly 6 digits (RFC 6184).
    function profileLevelIdFromCodec(codec) {
        const parts = String(codec).split('.');
        return (parts[1] || '').toLowerCase();
    }

    // AV1 levels are indexed by `seq_level_idx` (the third field of
    // av01.P.LLT.DD), NOT by the level number written on the spec table. The
    // old ladder used level digits as indices — 5.0 -> 16, 5.1 -> 17,
    // 6.0 -> 20 — which are actually level 6.0, 6.1 and an undefined 6.4. A
    // 1080p60 stream declared 6.1 and a 4K60 stream declared 6.4, so a decoder
    // that trusts the codec string rejected or mis-sized the stream.
    //
    // This table is AOMedia AV1 Annex A (seq_level_idx and both limits that
    // apply to a non-constant-frame-rate stream): MaxPicSize in luma samples
    // and MaxDisplayRate in luma samples/second. Both are checked, because a
    // level can cover the sample rate while its picture-size cap is too small
    // (8K30 is within 5.2's sample rate but far beyond its 8.9 MP cap). The
    // 5.3 and 6.3 rows are omitted deliberately: they change tier bitrate
    // limits, not either limit used here. Main tier and 8-bit are still the
    // right declaration for the studio's <=20 Mbps output.
    function av1CodecString(width, height, framerate) {
        const w = Math.max(1, Number(width) || 0);
        const h = Math.max(1, Number(height) || 0);
        const fps = Math.max(1, Number(framerate) || 0);
        const picSize = w * h;
        const displayRate = picSize * fps;
        const levels = [
            [0, 147456, 4423680],       // 2.0
            [1, 278784, 8363520],       // 2.1
            [4, 665856, 19975680],      // 3.0
            [5, 1065024, 31950720],     // 3.1
            [8, 2359296, 70778880],     // 4.0
            [9, 2359296, 141557760],    // 4.1
            [12, 8912896, 267386880],   // 5.0
            [13, 8912896, 534773760],   // 5.1
            [14, 8912896, 1069547520],  // 5.2
            [16, 35651584, 1069547520], // 6.0
            [17, 35651584, 2139095040], // 6.1
            [18, 35651584, 4278190080], // 6.2
        ];
        let level = 19; // Highest defined level; never under-declare beyond 6.3.
        for (const [idx, maxPicSize, maxDisplayRate] of levels) {
            if (picSize <= maxPicSize && displayRate <= maxDisplayRate) {
                level = idx;
                break;
            }
        }
        return 'av01.0.' + String(level).padStart(2, '0') + 'M.08';
    }

    // VP9 profile 0; levels are 2.0..5.1 encoded as 10..51 in the codec string.
    function vp9CodecString(width, height, framerate) {
        const mbps = macroblocksFor(width, height) * Math.max(1, framerate);
        let level;
        if (mbps > 2073600 * 4) level = 51;
        else if (mbps > 2073600) level = 50;
        else if (mbps > 983040) level = 41;
        else if (mbps > 522240) level = 40;
        else if (mbps > 245760) level = 31;
        else level = 30;
        return 'vp09.00.' + level + '.08';
    }

    // One place that decides which codec string a family means, so the SDP
    // munger and the WebCodecs encoder can never disagree about the profile.
    function codecStringFor(family, width, height, framerate) {
        switch (family) {
            case 'av1': return av1CodecString(width, height, framerate);
            case 'vp9': return vp9CodecString(width, height, framerate);
            case 'vp8': return 'vp8';
            case 'h264':
            default: return h264CodecString(width, height, framerate);
        }
    }

    // Even and macroblock-aligned. Chrome's software H.264 encoder rejects odd
    // dimensions outright, and an odd height also breaks the RTP packetizer's
    // assumption of 16-pixel macroblocks.
    function evenDimensionsFor(width, height) {
        const even = (n) => Math.max(16, Math.floor(n / 2) * 2);
        return { width: even(width), height: even(height) };
    }

    // Bits per pixel per frame, scaled by resolution and frame rate. Text and
    // UI need far less than motion; the slider is a suggestion the user can
    // override directly. Clamped to 250 kbps .. 20 Mbps, which is the band this
    // uplink can actually carry.
    function suggestedBitrateBps(width, height, framerate, family) {
        const density = { h264: 0.11, av1: 0.065, vp9: 0.09, vp8: 0.115 }[family] || 0.11;
        const raw = width * height * Math.max(1, framerate) * density;
        return Math.round(Math.min(20000000, Math.max(250000, raw)) / 1000) * 1000;
    }
    /* ---- SDP preparation for a PUBLISHING offer -------------------------
       The player's optimizeSdp() cannot be reused as-is: it injects b=AS into
       the video section, which on a recvonly offer declares how much the browser
       is willing to RECEIVE. On a sendonly publishing offer that same line is a
       promise about what we are about to send, so the publishing munger is its
       own function.

       It does the two things that actually matter for a WHIP publisher:

         1. Rewrites profile-level-id on every H.264 payload type to the profile
            the WebCodecs encoder is really producing. Chrome builds the SDP from
            the transceiver's codec list, which knows nothing about a WebCodecs
            encoder, so without this the offer can advertise a profile the
            bitstream does not contain.
         2. Guarantees packetization-mode=1, which is what matches the
            AVCC/length-prefixed output WebCodecs produces with
            avc: {format: 'avc'}. Announcing mode 0 while sending length-prefixed
            NAL units is a silent corruption that decodes as noise.

       Both are done in ONE pass over a copy of the section, and the rewritten
       fmtp lines are emitted directly after their rtpmap. The old implementation
       ran a second regex over the whole document to strip the original fmtp,
       which could match a line belonging to a different payload type. Emitting
       in one pass makes that impossible by construction: a payload type's fmtp
       is only ever produced beside its own rtpmap.
    */
    function optimizePublishSdp(sdp, options) {
        const opts = options || {};
        const wantH264 = typeof opts.h264ProfileLevelId === 'string'
            && /^[0-9a-f]{6}$/i.test(opts.h264ProfileLevelId);
        // The SDP name of the single codec family we are willing to negotiate,
        // or null to leave the offer's codec list alone (the native engine,
        // where the browser picks).
        const only = typeof opts.onlyCodecName === 'string' && opts.onlyCodecName
            ? opts.onlyCodecName.toUpperCase()
            : null;

        const source = String(sdp).split('\r\n');

        // Pass 1: which video payload types survive.
        //
        // PRUNING IS WHAT MAKES THE CODEC SELECTOR REAL. Merely re-ordering the
        // offer is not enough: MediaMTX's answerer (Pion) picks the first codec
        // in the offer that it supports, and Chrome's offer lists H264, VP8,
        // VP9 and AV1 together. Selecting "AV1" in the UI while an H.264 fmtp
        // is still present means the negotiated codec is whatever the answerer
        // happens to prefer, not what the host chose — the picture looks live
        // and is quietly the wrong codec, and the bridge then builds renditions
        // for the wrong source.
        //
        // Repair payloads survive too: rtx is referenced by `apt=<pt>`, so it is
        // kept exactly when the media payload it repairs is kept, and dropped
        // with it. Losing rtx while keeping the media codec is legal but throws
        // away the cheapest loss recovery there is.
        const keptVideoPts = new Set();
        if (only) {
            const nameByPt = new Map();
            const aptByPt = new Map();
            for (const line of source) {
                // Two INDEPENDENT scans. They were originally nested — the apt
                // match sat inside the rtpmap branch behind a `continue` — but
                // `apt=` lives on the a=fmtp: line, which never matches the
                // rtpmap pattern. So every rtx was recorded as having no apt
                // and silently pruned, and the offer that went out had no
                // retransmission stream at all.
                const rtp = line.match(/^a=rtpmap:(\d+)\s+([^\s/]+)\//i);
                if (rtp) nameByPt.set(rtp[1], rtp[2].toUpperCase());
                const apt = line.match(/^a=fmtp:(\d+)\s+.*\bapt=(\d+)/i);
                if (apt) aptByPt.set(apt[1], apt[2]);
            }
            for (const [pt, name] of nameByPt) {
                if (name === only) keptVideoPts.add(pt);
            }
            for (const [pt, apt] of aptByPt) {
                if (keptVideoPts.has(apt) && nameByPt.get(pt) === 'RTX') {
                    keptVideoPts.add(pt);
                }
            }
        }

        const out = [];
        let inVideo = false;
        // Payload types in the video section whose fmtp we have already emitted
        // ourselves, so the browser's own fmtp for them is skipped, not doubled.
        const rewritten = new Set();

        for (const line of source) {
            if (/^m=/.test(line)) {
                inVideo = /^m=video/.test(line);
                if (inVideo && only) {
                    // Rebuild the payload list to match what survives. A
                    // dropped pt left in the m= line is a malformed offer that
                    // some answerers reject outright.
                    const listed = line.match(/^m=video\s+\S+\s+\S+\s+([0-9 ]+)$/);
                    if (listed) {
                        const kept = listed[1].trim().split(/\s+/)
                            .filter((pt) => keptVideoPts.has(pt));
                        out.push('m=video 9 UDP/TLS/RTP/SAVPF ' + (kept.length ? kept.join(' ') : '0'));
                        continue;
                    }
                }
                out.push(line);
                continue;
            }
            if (!inVideo) {
                out.push(line);
                continue;
            }
            if (only) {
                // Drop every attribute that names a payload type we removed.
                //
                // `a=ssrc:` and `a=ssrc-group:` are DELIBERATELY absent from this
                // pattern. Their leading number is an SSRC (or an SSRC pair), not
                // a payload type — an SSRC is a random 32-bit value that will
                // essentially never appear in keptVideoPts, so including them
                // deleted every `a=ssrc:` line from the video section on every
                // WebCodecs publish. MediaMTX's answerer (Pion) binds an incoming
                // RTP stream to a receiver via those declarations; without them
                // the SSRC arrives "undeclared" and falls into Pion's simulcast
                // probing heuristic (mid/rid header extensions this publisher
                // never sends), where the failure mode is exactly the logged
                // "Incoming unhandled RTP ssrc(...), OnTrack will not be fired" —
                // a connected session that publishes no video. The `ssrc-group`
                // FID line also references the media SSRC, so dropping the ssrc
                // lines while keeping the group would be a dangling reference.
                const scoped = line.match(/^a=(rtpmap|fmtp|rtcp-fb):(\d+)\b/i);
                if (scoped && !keptVideoPts.has(scoped[2])) {
                    continue;
                }
            }

            const h264 = line.match(/^a=rtpmap:(\d+)\s+H264\/90000\s*$/i);
            if (h264) {
                const pt = h264[1];
                out.push(line);
                if (wantH264) {
                    out.push('a=fmtp:' + pt
                        + ' level-asymmetry-allowed=1'
                        + ';packetization-mode=1'
                        + ';profile-level-id=' + opts.h264ProfileLevelId);
                    rewritten.add(pt);
                }
                continue;
            }

            // Drop the browser's own fmtp for any H.264 payload type we rewrote.
            const fmtp = line.match(/^a=fmtp:(\d+)\s/i);
            if (wantH264 && fmtp && rewritten.has(fmtp[1])) {
                continue;
            }
            out.push(line);
        }

        return out.join('\r\n');
    }

    // The SDP codec name (the token in `a=rtpmap:<pt> <name>/90000`) for each
    // selectable codec id. This is the token `optimizePublishSdp` matches on
    // when pruning the offer, so it must be the SDP spelling and NOT the
    // WebCodecs spelling: Chrome writes "VP8"/"VP9" where WebCodecs says
    // "vp8"/"vp09.00.10.08", and pruning on the wrong token would silently keep
    // every payload type and the codec selector would do nothing.
    function sdpCodecNameFor(codecId) {
        switch (codecId) {
            case 'h264': return 'H264';
            case 'av1': return 'AV1';
            case 'vp9': return 'VP9';
            case 'vp8': return 'VP8';
            default: return null;
        }
    }

    // Which codec family the answer actually negotiated, read back out of the
    // SDP answer's video section. Used to tell the host the truth when the
    // answerer picked something other than what was asked for, instead of
    // showing a confident "live" for a stream that is not what they selected.
    function negotiatedVideoCodec(answerSdp) {
        const lines = String(answerSdp || '').split('\r\n');
        let inVideo = false;
        for (const line of lines) {
            if (/^m=/.test(line)) {
                if (inVideo) break;
                inVideo = /^m=video/.test(line);
                continue;
            }
            if (!inVideo) continue;
            const rtp = line.match(/^a=rtpmap:\d+\s+([^\s/]+)\//i);
            if (!rtp) continue;
            const name = rtp[1].toUpperCase();
            // Skip repair payloads; they are never the negotiated media codec.
            if (name === 'RTX' || name === 'RED' || name === 'ULPFEC' || name === 'FLEXFEC-03') {
                continue;
            }
            return name;
        }
        return null;
    }

    // Does the local description carry a candidate a remote peer can actually
    // dial? Chrome mDNS-obfuscates host candidates as <uuid>.local whenever the
    // page holds no camera/mic permission. MediaMTX is Pion and resolves no
    // mDNS, so an offer carrying only those has nothing to connect to and the
    // session would connect and then never carry media. The studio calls
    // getUserMedia for the mic, which normally suppresses obfuscation, but the
    // screen-only path (mic off) can still be obfuscated, so the check is
    // enforced rather than assumed.
    function hasRoutableCandidate(sdp) {
        if (!sdp) return false;
        return String(sdp).split('\r\n').some((line) =>
            line.startsWith('a=candidate:')
            && !/ [0-9a-f]{8}-[0-9a-f-]+\.local \d+ /i.test(line));
    }
    /* ======================================================================
       Capability detection and settings
       ====================================================================== */

    // The APIs the old WebCodecs engine used are present in current Chrome, but
    // none of them can publish WebCodecs output. RTCRtpScriptTransform's
    // readable side is the sender's OWN encoded output; its writable accepts
    // only frames owned by that same encoder; the constructor transfer list is
    // delivered to `transformer.options`, not to the writable. Raw
    // EncodedVideoChunk/Uint8Array writes were verified in Chrome 155 to throw
    // "TypeError: Invalid frame". Keep this flag false until a sender
    // encoded-source API exists. See resolveEngine() and README.
    const WEBCODECS_SENDER_INJECTION_SUPPORTED = false;
    const supports = {
        videoEncoder: typeof window.VideoEncoder === 'function',
        audioEncoder: typeof window.AudioEncoder === 'function',
        scriptTransform: typeof window.RTCRtpScriptTransform === 'function',
        audioWorklet: !!(window.AudioContext && 'audioWorklet' in window.AudioContext.prototype),
        displayMedia: !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function'),
    };
    // All-or-nothing: the WebCodecs engine feeds both tracks through the same
    // (nonexistent) injection path, so a video-only variant would not rescue it.
    supports.fullWebCodecs = supports.videoEncoder
        && supports.audioEncoder
        && supports.scriptTransform
        && WEBCODECS_SENDER_INJECTION_SUPPORTED;

    const settings = {
        engine: 'auto',
        codec: 'h264',
        width: 1920,
        height: 1080,
        framerate: 30,
        bitrateKbps: 4500,
        gopSeconds: 1,
        audioBitrate: 128000,
        showCursor: true,
        scene: 'screen',
    };

    function loadSettings() {
        try {
            const raw = localStorage.getItem(SETTINGS_KEY);
            if (!raw) return;
            const saved = JSON.parse(raw);
            Object.keys(settings).forEach((key) => {
                if (saved[key] !== undefined && typeof saved[key] === typeof settings[key]) {
                    settings[key] = saved[key];
                }
            });
        } catch (err) {
            // Private-mode / disabled storage: defaults are already correct.
        }
    }

    function saveSettings(value = settings) {
        try {
            localStorage.setItem(SETTINGS_KEY, JSON.stringify(value));
        } catch (err) {
            /* non-fatal */
        }
    }

    function resolutionFromValue(value) {
        const parts = String(value).split('x').map((n) => parseInt(n, 10));
        if (parts.length !== 2 || !parts[0] || !parts[1]) return { width: 1920, height: 1080 };
        return evenDimensionsFor(parts[0], parts[1]);
    }

    // Which engine will actually run. Reported in the UI so a downgrade is
    // never silent — the single most confusing failure otherwise is choosing
    // "WebCodecs" and quietly getting something else.
    function resolveEngine() {
        const wanted = el['set-engine'].value || settings.engine;
        if (wanted === 'native') return { engine: 'native', reason: 'Selected manually.' };
        const unavailable = 'WebCodecs publishing is unavailable: no shipping browser can inject '
            + 'encoded chunks into an RTCRtpSender (RTCRtpScriptTransform only exposes the '
            + 'sender\'s own encoder output). Using the native encoder; resolution, frame rate '
            + 'and bitrate still apply.';
        if (wanted === 'webcodecs') {
            if (!supports.fullWebCodecs) {
                return { engine: 'native', reason: unavailable };
            }
            return { engine: 'webcodecs', reason: 'WebCodecs engine (exact bitrate, keyframe and codec control).' };
        }
        if (!supports.fullWebCodecs) {
            return { engine: 'native', reason: unavailable };
        }
        return { engine: 'webcodecs', reason: 'WebCodecs engine available.' };
    }

    // The native engine cannot choose a codec string; it can only ask the
    // browser to prefer one. This is the ranking, and it deliberately matches
    // the player's (app.js configureCodecPreferences) so the codec the studio
    // prefers is the codec the player prefers to decode.
    function nativeCodecScore(mimeType) {
        const mime = String(mimeType).toLowerCase();
        if (/(rtx|red|ulpfec|flexfec)/.test(mime)) return 100;
        if (mime.includes('h264')) return 100;
        // Chrome's capabilities/SDP name AV1 "video/AV1" or "AV1"; WebCodecs
        // codec strings use "av01". Matching only av01 missed the native
        // spelling entirely and left the browser's own codec order in charge.
        if (mime.includes('av1') || mime.includes('av01')) return 80;
        if (mime.includes('vp9')) return 70;
        if (mime.includes('vp8')) return 60;
        return 50;
    }

    function prioritiseNativeCodec(transceiver, family) {
        if (!transceiver || typeof transceiver.setCodecPreferences !== 'function') return false;
        if (typeof RTCRtpSender === 'undefined' || typeof RTCRtpSender.getCapabilities !== 'function') {
            return false;
        }
        try {
            const capabilities = RTCRtpSender.getCapabilities('video');
            if (!capabilities || !capabilities.codecs) return false;
            const weight = (mime) => {
                const m = String(mime).toLowerCase();
                if (/(rtx|red|ulpfec|flexfec)/.test(m)) return 1000;
                // The requested family must outrank everything else that is not
                // a repair payload, or the browser will quietly pick its own.
                if (family === 'h264' && m.includes('h264')) return 900;
                // Native capabilities/SDP spell AV1 two ways; see
                // nativeCodecScore. Matching only av01 made a selected AV1
                // stream fall back to whatever the browser ranked first.
                if (family === 'av1' && (m.includes('av1') || m.includes('av01'))) return 900;
                if (family === 'vp9' && m.includes('vp9')) return 900;
                if (family === 'vp8' && m.includes('vp8')) return 900;
                return 10;
            };
            const ordered = capabilities.codecs.slice().sort((a, b) => weight(b.mimeType) - weight(a.mimeType));
            transceiver.setCodecPreferences(ordered);
            return true;
        } catch (err) {
            return false;
        }
    }
    /* ======================================================================
       State
       ====================================================================== */

    const state = {
        scene: 'screen',
        screenStream: null,
        cameraStream: null,
        micStream: null,
        screenVideo: null,
        cameraVideo: null,
        canvasStream: null,
        audioContext: null,
        audioDest: null,
        audioNodes: [],
        // Per-source gain nodes, keyed by source name. Storing them by NAME is
        // load-bearing: the previous fixed-index lookup assumed both the
        // system and mic tracks existed, so a mic-only broadcast (the common
        // screen-share-without-audio case) pushed [micSource, micGain] into
        // audioNodes and then looked for audioNodes[3] on every fader move —
        // undefined. The mic slider did nothing with no error anywhere.
        audioGains: { system: null, mic: null },
        // Capture requests are async, so a double-click used to start TWO
        // getUserMedia calls before either resolved. The last one won the
        // state variable and the first stream was left live but unreferenced,
        // i.e. a microphone/camera that stayed on after "Disable".
        screenPending: false,
        cameraPending: false,
        micPending: false,
        // Live publish session
        state: 'idle',          // idle | preparing | live | error
        engine: 'native',
        peerConnection: null,
        whipSessionUrl: null,
        whipAbortController: null,
        publishWatchdog: null,
        videoSender: null,
        audioSender: null,
        statsTimer: null,
        // WebCodecs
        videoEncoder: null,
        audioEncoder: null,
        transformWorker: null,
        videoWriter: null,
        audioWriter: null,
        audioWorkletNode: null,
        // Counters
        framesEncoded: 0,
        // Frames the packetizer refused because it was still busy with the
        // previous one. Tracked separately for video and audio: a video drop is
        // a visible glitch, an audio drop is a click, and the studio reports
        // them with different thresholds.
        framesDropped: 0,
        audioFramesDropped: 0,
        statsTickInFlight: null,
        lastStats: null,
        sessionToken: 0,
        // The AudioContext clock value used for the most recent video frame.
        // Held so two frames captured inside the same 128-sample render quantum
        // cannot share or reverse a timestamp. See mediaTimestampUs().
        lastMediaClockSeconds: 0,
    };

    function log(message, kind) {
        const line = document.createElement('div');
        line.className = 'studio-log-line' + (kind ? ' studio-log-' + kind : '');
        const time = new Date();
        const stamp = String(time.getHours()).padStart(2, '0')
            + ':' + String(time.getMinutes()).padStart(2, '0')
            + ':' + String(time.getSeconds()).padStart(2, '0');
        line.textContent = stamp + '  ' + message;
        el['studio-log'].appendChild(line);
        while (el['studio-log'].childElementCount > MAX_LOG_LINES) {
            el['studio-log'].removeChild(el['studio-log'].firstElementChild);
        }
        el['studio-log'].scrollTop = el['studio-log'].scrollHeight;
    }

    function setUiState(next, detail) {
        state.state = next;
        const badge = el['studio-status-badge'];
        badge.classList.remove('offline', 'live', 'connecting', 'error');
        const labels = {
            idle: 'IDLE', preparing: 'CONNECTING', live: 'LIVE', error: 'ERROR',
        };
        badge.classList.add(next === 'idle' ? 'offline' : next);
        el['studio-status-text'].textContent = labels[next] || String(next).toUpperCase();
        el['btn-stop'].disabled = next !== 'live' && next !== 'preparing';
        el['btn-go-live'].disabled = next === 'live' || next === 'preparing';
        if (next === 'idle') {
            el['btn-go-live-label'].textContent = 'Go live';
        } else if (next === 'preparing') {
            el['btn-go-live-label'].textContent = 'Starting...';
        }
        if (detail) el['tele-note'].textContent = detail;
    }
    /* ======================================================================
       Capture: screen, camera, microphone
       ====================================================================== */

    function stopStream(stream) {
        if (!stream) return;
        stream.getTracks().forEach((track) => {
            try { track.stop(); } catch (err) { /* already stopped */ }
        });
    }

    function releaseVideoElement(video) {
        if (!video) return;
        try {
            video.pause();
            video.srcObject = null;
        } catch (err) { /* teardown race */ }
    }

    // displaySurface cannot be REQUESTED, only hinted at via the top-level
    // video.displaySurface constraint; the browser always shows its own picker
    // and may ignore the hint entirely. The whole UI therefore stays useful on
    // Safari, which honours none of these hints: the user picks a tab, window
    // or screen in the browser's own dialog, exactly as they would in OBS's
    // "Display Capture" source.
    async function pickScreenSource() {
        if (state.screenPending) return null;
        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
            log('This browser cannot capture the screen. Use Chrome or Edge.', 'error');
            return null;
        }
        state.screenPending = true;
        try {
            let stream;
            try {
                stream = await navigator.mediaDevices.getDisplayMedia({
                    video: {
                        frameRate: { ideal: 60 },
                        // The cursor is a capture-time setting: when off, Chrome
                        // omits the pointer from the captured frames entirely, which
                        // is both cheaper to encode and less distracting for slides.
                        cursor: settings.showCursor ? 'always' : 'never',
                    },
                    audio: {
                        echoCancellation: false,
                        noiseSuppression: false,
                        autoGainControl: false,
                    },
                    systemAudio: 'include',
                    selfBrowserSurface: 'exclude',
                    surfaceSwitching: 'include',
                    monitorTypeSurfaces: 'include',
                    preferCurrentTab: false,
                });
            } catch (err) {
                // AbortError is the user closing the picker; that is not an error.
                if (err && err.name === 'AbortError') {
                    log('Screen picker dismissed.');
                } else {
                    log('Could not start screen capture: ' + (err && err.message ? err.message : err), 'error');
                }
                return null;
            }

            if (!stream.getVideoTracks().length) {
                stopStream(stream);
                log('The shared source has no video track.', 'error');
                return null;
            }
            stopStream(state.screenStream);
            releaseVideoElement(state.screenVideo);
            state.screenStream = stream;

            const videoTrack = stream.getVideoTracks()[0];
            if (videoTrack) {
                const info = videoTrack.getSettings ? videoTrack.getSettings() : {};
                el['studio-screen-name'].textContent = describeSurface(info.displaySurface || 'unknown');
                el['studio-screen-meta'].textContent =
                    (info.width || '?') + 'x' + (info.height || '?')
                    + ' source, captured at ' + (info.frameRate || '?') + ' fps';

                // The browser's own "Stop sharing" bar ends the track without any
                // JS call. Without this listener the studio would keep publishing a
                // frozen last frame while claiming to be LIVE.
                //
                // The stale check matters when a source is REPLACED: an ended
                // event queued by the old track must not stop the new source's
                // broadcast.
                videoTrack.addEventListener('ended', () => {
                    if (state.screenStream !== stream) return;
                    log('Screen sharing was stopped by the browser.', 'warn');
                    stopStream(stream);
                    releaseVideoElement(state.screenVideo);
                    state.screenStream = null;
                    state.screenVideo = null;
                    el['studio-screen-name'].textContent = 'Screen / window / tab';
                    el['studio-screen-meta'].textContent = 'Not selected';
                    el['mix-system'].disabled = true;
                    el['mix-system-value'].textContent = 'none';
                    stopBroadcast('Screen sharing ended.');
                    startCompositor();
                });
            }

            const audioTrack = stream.getAudioTracks()[0];
            if (audioTrack) {
                el['mix-system'].disabled = false;
                el['mix-system-value'].textContent = 'on';
                log('System audio is available for this source.');
            } else {
                el['mix-system'].disabled = true;
                el['mix-system-value'].textContent = 'none';
                log('No system audio on this source (tick "Share audio" in the picker for sound).');
            }

            state.screenVideo = attachVideoElement(videoTrack);
            startCompositor();

            // The system-audio track belongs to the captured stream, so
            // replacing the source must rebuild the per-source mix nodes. This
            // used to happen only inside startBroadcast(), which meant picking
            // a different screen while live kept the OLD (now stopped) audio
            // track wired up and never heard the new one.
            reconnectLiveAudio(Boolean(audioTrack));
            return stream;
        } finally {
            state.screenPending = false;
        }
    }

    function describeSurface(surface) {
        if (surface === 'window') return 'Application window';
        if (surface === 'browser') return 'Browser tab';
        if (surface === 'monitor') return 'Entire screen';
        return 'Screen source';
    }

    function attachVideoElement(track) {
        if (!track) return null;
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.autoplay = true;
        video.srcObject = new MediaStream([track]);
        const started = video.play();
        if (started && typeof started.catch === 'function') {
            started.catch(() => { /* autoplay of a muted element is allowed */ });
        }
        return video;
    }
    async function toggleCamera() {
        if (state.cameraPending) return;
        if (state.cameraStream) {
            const wasCameraScene = state.scene === 'camera';
            stopStream(state.cameraStream);
            releaseVideoElement(state.cameraVideo);
            state.cameraStream = null;
            state.cameraVideo = null;
            el['studio-camera-meta'].textContent = 'Off';
            el['btn-toggle-camera'].textContent = 'Enable';
            log('Camera disabled.');
            // Camera-only with the camera just removed would publish black.
            // Move to the screen if there is one; otherwise say so instead of
            // leaving a silently black frame behind.
            if (wasCameraScene) {
                if (state.screenStream) {
                    setScene('screen');
                    log('Switched to the Screen scene because camera-only has no source now.', 'warn');
                } else {
                    log('Camera-only has no camera now. Pick a screen or re-enable the camera.', 'warn');
                }
            }
            if (!state.screenStream && (state.state === 'live' || state.state === 'preparing')) {
                stopBroadcast('Camera disconnected. No video source remains.');
            }
            startCompositor();
            return;
        }
        state.cameraPending = true;
        const button = el['btn-toggle-camera'];
        button.disabled = true;
        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
                audio: false,
            });
            state.cameraStream = stream;
            const track = stream.getVideoTracks()[0];
            state.cameraVideo = attachVideoElement(track);
            track.addEventListener('ended', () => {
                if (state.cameraStream === stream) toggleCamera();
            });
            startCompositor();
            el['studio-camera-meta'].textContent = 'On (PiP)';
            el['btn-toggle-camera'].textContent = 'Disable';
            log('Camera enabled.');
        } catch (err) {
            log('Could not open the camera: ' + (err && err.message ? err.message : err), 'error');
        } finally {
            state.cameraPending = false;
            button.disabled = false;
        }
    }

    async function toggleMic() {
        if (state.micPending) return;
        if (state.micStream) {
            stopStream(state.micStream);
            state.micStream = null;
            el['studio-mic-meta'].textContent = 'Off';
            el['btn-toggle-mic'].textContent = 'Enable';
            el['mix-mic'].disabled = true;
            el['mix-mic-value'].textContent = '--';
            log('Microphone disabled.');
            // Remove the now-dead source from the mix. Without this the old
            // source node stayed connected for the rest of the session, and
            // re-enabling the mic created a track nothing was listening to.
            reconnectLiveAudio(false);
            return;
        }
        state.micPending = true;
        const button = el['btn-toggle-mic'];
        button.disabled = true;
        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                video: false,
                audio: {
                    // Echo cancellation is ON deliberately: mixing a mic with
                    // system audio means the mic sits in the same room as the
                    // speakers, and without AEC the mic hears the mix and
                    // produces a feedback loop in every viewer.
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                    channelCount: 2,
                },
            });
            state.micStream = stream;
            stream.getAudioTracks()[0].addEventListener('ended', () => {
                if (state.micStream === stream) toggleMic();
            });
            el['studio-mic-meta'].textContent = 'On';
            el['btn-toggle-mic'].textContent = 'Disable';
            el['mix-mic'].disabled = false;
            el['mix-mic-value'].textContent = el['mix-mic'].value + '%';
            log('Microphone enabled.');
            // If the session already carries an audio track, this makes the
            // mic audible immediately. If it started video-only there is no
            // audio sender to feed, and the helper says so instead of leaving
            // the UI claiming the mic is on when viewers hear nothing.
            reconnectLiveAudio(true);
        } catch (err) {
            log('Could not open the microphone: ' + (err && err.message ? err.message : err), 'error');
        } finally {
            state.micPending = false;
            button.disabled = false;
        }
    }

    function setScene(scene) {
        state.scene = scene;
        settings.scene = scene;
        const next = { ...settings };
        readSettingsFromUi(next);
        saveSettings(next);
        const buttons = el['studio-scene-group'].querySelectorAll('.studio-seg');
        buttons.forEach((button) => {
            button.classList.toggle('active', button.dataset.scene === scene);
        });
        if (scene === 'camera' && !state.cameraStream) {
            log('Camera-only needs a camera source; enable the camera first.', 'warn');
        }
        startCompositor();
    }
    /* ======================================================================
       Compositor
       ---------------------------------------------------------------------
       Both engines publish a canvas capture, so the scene logic is shared and
       the encoder always sees exactly the requested output resolution.
    */
    let compositorTimer = null;
    let lastDrawAt = 0;
    let lastFrameWarnedAt = 0;

    function applyOutputResolution() {
        const size = evenDimensionsFor(settings.width, settings.height);
        if (el['studio-canvas'].width !== size.width || el['studio-canvas'].height !== size.height) {
            el['studio-canvas'].width = size.width;
            el['studio-canvas'].height = size.height;
        }
        el['studio-preview-badge'].textContent =
            size.width + 'x' + size.height + ' \u00b7 ' + settings.framerate + ' fps';
        return size;
    }

    // "contain" letterboxes the source instead of cropping it. Cropping a
    // window share silently cuts off the part of the window the presenter is
    // pointing at, which is the single most common way a screen share becomes
    // useless, so the default preserves the whole frame.
    function drawContained(ctx2d, source, boxWidth, boxHeight) {
        const sw = source.videoWidth || source.width;
        const sh = source.videoHeight || source.height;
        if (!sw || !sh) return false;
        const scale = Math.min(boxWidth / sw, boxHeight / sh);
        const dw = Math.round(sw * scale);
        const dh = Math.round(sh * scale);
        const dx = Math.round((boxWidth - dw) / 2);
        const dy = Math.round((boxHeight - dh) / 2);
        ctx2d.fillStyle = '#000000';
        ctx2d.fillRect(0, 0, boxWidth, boxHeight);
        ctx2d.drawImage(source, dx, dy, dw, dh);
        return true;
    }

    function drawFrame() {
        const canvas = el['studio-canvas'];
        const width = canvas.width;
        const height = canvas.height;
        const now = performance.now();
        const gap = now - lastDrawAt;
        lastDrawAt = now;

        // A hidden tab throttles timers to ~1 Hz. The UI would still read LIVE
        // while the picture effectively froze, so the starvation is surfaced
        // instead of hidden. Throttled to one warning a minute.
        if (compositorTimer && gap > Math.max(1000, 1000 / settings.framerate) * 3
            && now - lastFrameWarnedAt > 60000) {
            lastFrameWarnedAt = now;
            log('Compositor is being throttled (tab in the background?). '
                + 'Playback to viewers will stutter until this tab is visible.', 'warn');
        }

        const screen = state.screenVideo;
        const camera = state.cameraVideo;
        const hasScreen = screen && screen.readyState >= 2 && (screen.videoWidth || 0) > 0;
        const hasCamera = camera && camera.readyState >= 2 && (camera.videoWidth || 0) > 0;

        if (state.scene === 'camera' && hasCamera) {
            drawContained(ctx, camera, width, height);
            return;
        }
        if (!hasScreen) {
            if (hasCamera) drawContained(ctx, camera, width, height);
            else ctx.clearRect(0, 0, width, height);
            return;
        }

        if (state.scene === 'pip' && hasCamera) {
            // Screen fills the frame; the camera is inset bottom-right at 22%
            // of the shorter edge, with a margin, so it never covers the
            // presenter's own pointer area.
            drawContained(ctx, screen, width, height);
            const pipSize = Math.round(Math.min(width, height) * 0.22);
            const margin = Math.round(pipSize * 0.12);
            const pipX = width - pipSize - margin;
            const pipY = height - pipSize - margin;
            ctx.save();
            ctx.beginPath();
            // Rounded window, mirroring the preview badge style.
            const radius = Math.round(pipSize * 0.08);
            ctx.moveTo(pipX + radius, pipY);
            ctx.arcTo(pipX + pipSize, pipY, pipX + pipSize, pipY + pipSize, radius);
            ctx.arcTo(pipX + pipSize, pipY + pipSize, pipX, pipY + pipSize, radius);
            ctx.arcTo(pipX, pipY + pipSize, pipX, pipY, radius);
            ctx.arcTo(pipX, pipY, pipX + pipSize, pipY, radius);
            ctx.closePath();
            ctx.clip();
            // The clip is in canvas coordinates but drawContained starts
            // at (0, 0). Translate into the inset before drawing the camera.
            ctx.translate(pipX, pipY);
            drawContained(ctx, camera, pipSize, pipSize);
            ctx.restore();
            ctx.strokeStyle = 'rgba(255,255,255,0.85)';
            ctx.lineWidth = Math.max(2, Math.round(pipSize * 0.012));
            ctx.stroke();
            return;
        }

        drawContained(ctx, screen, width, height);
    }

    // Use absolute deadlines. A rounded half-period interval that misses
    // its draw threshold by a fraction waits another half frame every time.
    // Skip missed slots after a stall instead of bursting through old frames.
    function startCompositor() {
        clearTimeout(compositorTimer);
        compositorTimer = null;
        applyOutputResolution();
        const hasSource = Boolean(state.screenStream || state.cameraStream);
        el['studio-preview-placeholder'].style.display = hasSource ? 'none' : '';
        lastDrawAt = performance.now();
        drawFrame();
        if (!hasSource) return;
        const period = 1000 / settings.framerate;
        let next = lastDrawAt + period;
        function tick() {
            const now = performance.now();
            if (now >= next - 0.5) {
                drawFrame();
                next += period;
                if (next <= now) next = now + period;
            }
            compositorTimer = setTimeout(tick, Math.max(1, Math.round(next - performance.now())));
        }
        compositorTimer = setTimeout(tick, Math.round(period));
    }
    /* ======================================================================
       Audio mixer
       ---------------------------------------------------------------------
       System audio and the mic are summed in WebAudio so both faders act on
       the mix. The sum is then either captured natively (MediaStreamAudio
       DestinationNode, for the native engine) or tapped sample-accurately by
       the AudioWorklet (for the WebCodecs engine).
    */
    const OPUS_FRAME_SAMPLES = 480;   // 10 ms at 48 kHz
    const OPUS_SAMPLE_RATE = 48000;

    async function buildAudioGraph() {
        // A closed context cannot create nodes or a destination. The page never
        // closes it, but the browser can, and keeping a dead context made every
        // later connectAudioSources() throw.
        if (state.audioContext && state.audioContext.state === 'closed') {
            state.audioContext = null;
            state.audioDest = null;
        }
        // An ended destination track means the mix output is dead. This should
        // be unreachable — nothing stops that track any more — but the failure
        // it causes is silent and permanent (a broadcast with the UI showing
        // the mic as On and no sound reaching viewers), so it is detected
        // rather than trusted. Rebuilding costs one MediaStreamDestination.
        if (state.audioDest) {
            const live = state.audioDest.stream.getAudioTracks()
                .some((t) => t && t.readyState === 'live');
            if (state.audioDest.stream.getAudioTracks().length && !live) {
                log('The audio mix output had ended; rebuilding it.', 'warn');
                state.audioDest = null;
            }
        }
        if (state.audioContext) {
            // The destination is what native publishing captures. Clearing it
            // above without creating a replacement left it null and made the
            // next gain.connect(null) throw after the UI had already entered
            // "Starting...", so the session hung until the 75 s watchdog.
            if (!state.audioDest) {
                state.audioDest = state.audioContext.createMediaStreamDestination();
            }
            return state.audioContext;
        }
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtor) {
            log('WebAudio is unavailable; this browser cannot mix audio.', 'error');
            return null;
        }
        // 48 kHz is required: Opus in WebRTC is defined at 48 kHz, and a
        // context running at 44100 would have to be resampled by the encoder.
        const context = new AudioCtor({ sampleRate: OPUS_SAMPLE_RATE });
        state.audioDest = context.createMediaStreamDestination();
        state.audioContext = context;
        return context;
    }

    // (Re)connect the live sources into the destination. Called on every start
    // and whenever a source is added or removed, so faders apply to whatever is
    // currently connected without rebuilding the graph.
    async function connectAudioSources() {
        const context = state.audioContext;
        if (!context) return;

        // Tear down previous per-source nodes so repeated starts do not stack
        // gain nodes (which would multiply the volume on every Go live).
        if (state.audioNodes) {
            state.audioNodes.forEach((node) => {
                try { node.disconnect(); } catch (err) { /* already gone */ }
            });
        }
        state.audioNodes = [];
        state.audioGains = { system: null, mic: null };

        const systemTrack = state.screenStream ? state.screenStream.getAudioTracks()[0] : null;
        const micTrack = state.micStream ? state.micStream.getAudioTracks()[0] : null;

        const add = (kind, track, faderEl) => {
            if (!track) return;
            const source = context.createMediaStreamSource(new MediaStream([track]));
            const gain = context.createGain();
            // Faders run 0..150%, so 100 maps to unity gain.
            gain.gain.value = (parseInt(faderEl.value, 10) || 0) / 100;
            // Register before connecting: if a connect throws half-way, the
            // teardown path still sees and releases both nodes.
            state.audioNodes.push(source, gain);
            state.audioGains[kind] = gain;
            source.connect(gain);
            gain.connect(state.audioDest);
        };
        add('system', systemTrack, el['mix-system']);
        add('mic', micTrack, el['mix-mic']);
    }

    // A source was toggled or replaced while a session may be running. If the
    // session already sends an audio track, rebuild the per-source graph so the
    // change is heard immediately. If it started video-only there is no sender
    // to feed, and pretending otherwise is how the mute-mic-reporting-On bug
    // happens; say so instead.
    function reconnectLiveAudio(wantAudio) {
        if (state.state !== 'live' && state.state !== 'preparing') return;
        if (state.state === 'live' && !state.audioSender) {
            if (wantAudio) {
                log('This broadcast is publishing video only. Stop and press Go live '
                    + 'again to include audio.', 'warn');
            }
            return;
        }
        try {
            const pending = connectAudioSources();
            if (pending && typeof pending.catch === 'function') {
                pending.catch((err) => {
                    log('Could not rebuild the audio mix: '
                        + (err && err.message ? err.message : err), 'error');
                });
            }
        } catch (err) {
            log('Could not rebuild the audio mix: '
                + (err && err.message ? err.message : err), 'error');
        }
    }

    function audioSourceCount() {
        const system = state.screenStream && state.screenStream.getAudioTracks().length ? 1 : 0;
        const mic = state.micStream && state.micStream.getAudioTracks().length ? 1 : 0;
        return system + mic;
    }

    // Sample-accurate tap for the WebCodecs engine. Returns a node whose
    // port emits {timestamp, channels:[Float32Array]} every 10 ms.
    async function attachPcmTap(token) {
        const context = state.audioContext;
        if (!context || !supports.audioWorklet) return null;
        if (state.audioWorkletNode) return state.audioWorkletNode;

        try {
            await context.audioWorklet.addModule('/streaming/broadcast_audio_worklet.js');
        } catch (err) {
            log('Could not load the audio tap: ' + (err && err.message ? err.message : err), 'error');
            return null;
        }
        // stopBroadcast() may have run while the module was loading. Creating
        // the node now would connect it to the persistent mix destination and
        // leave it processing every 10 ms for a session that no longer exists.
        if (token !== undefined && token !== state.sessionToken) return null;

        const node = new AudioWorkletNode(context, 'studio-pcm-tap', {
            numberOfInputs: 1,
            // The tap READS the mix; it produces no audio of its own. It
            // delivers samples to the encoder through its MessagePort, not
            // through the audio graph, so it has no output.
            numberOfOutputs: 0,
            processorOptions: {
                frameSize: OPUS_FRAME_SAMPLES,
                channels: 2,
            },
        });
        // The direction matters and was previously reversed: the tap has NO
        // outputs, so `node.connect(state.audioDest)` connects nothing (and
        // with zero outputs it cannot at all). Nothing was ever connected TO
        // the node, so `inputs[0]` in the worklet was permanently empty, the
        // processor took its silence branch on every render quantum, and the
        // WebCodecs engine published a stream that was LIVE BUT MUTED — with
        // the UI showing audio levels moving from the very same mix, because
        // the meters read the pre-tap graph.
        //
        // The mix destination feeds the tap; the tap sends encoded audio to the
        // sender. The same destination still drives the MediaStream the native
        // engine captures, so this is additive, not a rewire.
        state.audioDest.connect(node);
        node.port.onmessage = (event) => onPcmFrames(event.data);
        state.audioWorkletNode = node;
        return node;
    }
    /* ======================================================================
       WebCodecs engine
       ====================================================================== */

    function videoEncoderConfig() {
        const size = evenDimensionsFor(settings.width, settings.height);
        const codec = codecStringFor(settings.codec, size.width, size.height, settings.framerate);
        const config = {
            codec,
            width: size.width,
            height: size.height,
            bitrate: settings.bitrateKbps * 1000,
            framerate: settings.framerate,
            // 'realtime' disables lookahead and frame reordering, which is what
            // a live stream needs. The default 'quality' mode buffers frames to
            // improve compression, which adds hundreds of milliseconds of
            // latency and can hold B-frames — the one thing WebRTC cannot carry.
            latencyMode: 'realtime',
        };
        if (settings.codec === 'h264') {
            // 'avc' is AVCC/length-prefixed NAL units, which is exactly what
            // packetization-mode=1 expects. 'annexb' would need mode 0 and is
            // not what Chrome's RTP packetizer consumes.
            config.avc = { format: 'avc' };
        }
        return config;
    }

    async function createVideoEncoder(token) {
        const config = videoEncoderConfig();
        // isConfigSupported is the authority on what this machine can encode.
        // Probing first means an unsupported combination (a 4K AV1 level the
        // hardware cannot reach, a profile the software encoder refuses) fails
        // with a clear message instead of a black stream.
        let support = { supported: false };
        try {
            support = await VideoEncoder.isConfigSupported(config);
        } catch (err) {
            log('Encoder probe failed: ' + (err && err.message ? err.message : err), 'error');
            return null;
        }
        // A stop during the probe bumps the token and has already walked the
        // state a teardown can see. Constructing the encoder now would assign
        // it to a dead session, where nothing would ever close it or its
        // hardware session.
        if (token !== undefined && token !== state.sessionToken) return null;
        if (!support || !support.supported) {
            log('This browser cannot encode ' + config.codec + ' at '
                + config.width + 'x' + config.height + '.', 'error');
            return null;
        }
        if (support.config && support.config.codec) {
            // Chrome may return a normalised config; use what it will really do.
            config.codec = support.config.codec;
        }

        const encoder = new VideoEncoder({
            output: (chunk) => onEncodedVideo(chunk),
            error: (err) => log('Video encoder error: ' + (err && err.message ? err.message : err), 'error'),
        });
        encoder.configure(config);
        state.videoEncoder = encoder;
        log('WebCodecs video encoder ready: ' + config.codec
            + ' ' + config.width + 'x' + config.height + '@' + config.framerate
            + ' ' + Math.round(config.bitrate / 1000) + ' kbps');
        return encoder;
    }

    // Feed the encoder on a fixed schedule. The canvas is captured as a
    // VideoFrame, which must be closed after every encode or the GPU stalls
    // within seconds — an unclosed frame holds a buffer that is never released.
    let encodeTimer = null;
    let lastKeyframeAt = 0;
    let nextEncodeAt = 0;
    // VideoFrame construction failures, and when the last one was logged. A
    // failure here stalls the picture entirely, so it is counted and surfaced
    // rather than swallowed. See encodeOnce.
    let videoFrameFailures = 0;
    let lastFrameFailureLoggedAt = 0;
    let disconnectGraceTimer = null;

    // ONE CLOCK FOR BOTH TRACKS.
    //
    // The previous revision stamped video frames with performance.now() and
    // audio frames with the AudioContext's currentTime. Those are different
    // clocks with different origins AND different crystals, so the offset
    // between the two tracks is arbitrary and drifts slowly over a long
    // broadcast — the classic "the presenter's voice arrives a second after
    // their mouth moves" report, which gets blamed on the network.
    //
    // The AudioContext clock is the right master here: the worklet already
    // derives audio timestamps from it, and it is a real-time sample clock
    // rather than a monotonic counter. Using it for video too puts both tracks
    // on one timeline with zero relative drift by construction.
    //
    // performance.now() is the fallback for a video-only broadcast, where there
    // is no audio timeline to agree with.
    function mediaTimestampUs() {
        const context = state.audioContext;
        if (context && context.state === 'running') {
            const t = context.currentTime;
            if (typeof t === 'number' && isFinite(t) && t > 0) {
                // The held value is validated rather than trusted. A NaN or
                // undefined here propagates straight into
                // `new VideoFrame(canvas, { timestamp })`, which throws, and
                // because the throw is caught per-frame the symptom is not an
                // error at all — it is a broadcast that silently stops
                // producing frames while still reporting "live".
                const held = state.lastMediaClockSeconds;
                const base = (typeof held === 'number' && isFinite(held) && held > 0) ? held : 0;
                if (t > base) {
                    state.lastMediaClockSeconds = t;
                    return Math.round(t * 1000000);
                }
                return Math.round(base * 1000000);
            }
        }
        return Math.round(performance.now() * 1000);
    }

    function encodeOnce(gopMs, forceKeyRef) {
        const encoder = state.videoEncoder;
        if (!encoder || encoder.state !== 'configured') return;
        // A bounded queue is correct for live video: if encoding cannot keep
        // up, dropping the newest frame keeps latency flat and the next
        // keyframe repairs the picture. Letting the queue grow instead turns
        // a slow encoder into unbounded delay.
        if (encoder.encodeQueueSize > 3) {
            state.framesDropped += 1;
            return;
        }
        const now = performance.now();
        let forceKey = forceKeyRef.value;
        if (now - lastKeyframeAt >= gopMs) {
            forceKey = true;
        }
        const canvas = el['studio-canvas'];
        let frame;
        try {
            frame = new VideoFrame(canvas, { timestamp: mediaTimestampUs() });
        } catch (err) {
            // A swallowed VideoFrame failure is NOT a no-op: no frame is
            // encoded, so the broadcast freezes while the UI still reads LIVE.
            // It is counted and surfaced instead, rate-limited to one log line
            // a minute so a persistent failure does not flood the log.
            videoFrameFailures += 1;
            const nowMs = performance.now();
            if (nowMs - lastFrameFailureLoggedAt > 60000) {
                lastFrameFailureLoggedAt = nowMs;
                log('Could not build a video frame from the canvas: '
                    + (err && err.message ? err.message : err)
                    + ' (' + videoFrameFailures + ' total) — playback to viewers is '
                    + 'stalled until this clears.', 'error');
            }
            return;
        }
        try {
            encoder.encode(frame, { keyFrame: forceKey });
            if (forceKey) {
                forceKeyRef.value = false;
                lastKeyframeAt = now;
            }
        } catch (err) {
            /* encoder closed mid-tick */
        } finally {
            frame.close();
        }
    }

    function startVideoEncodeLoop() {
        stopVideoEncodeLoop();
        const periodMs = 1000 / Math.max(1, settings.framerate);
        const gopMs = Math.max(1, settings.gopSeconds) * 1000;
        lastKeyframeAt = 0;
        // The first frame MUST be a keyframe: a viewer joining before the first
        // IDR sees nothing until the next one, which at a 4 s GOP is a 4 s
        // black screen. codec_bridge.js and every viewer hit this.
        const forceKeyRef = { value: true };

        // A self-correcting setTimeout chain, NOT setInterval.
        //
        // The previous version used setInterval(periodMs / 2) and relied on the
        // interval period alone to set the frame rate, which did not work: the
        // callback encoded on EVERY tick, so a 30 fps setting produced ~59
        // frames per second. That silently doubled the bitrate actually needed
        // (so the bitrate slider lied), doubled the encoder's GPU load, and
        // pushed the bridge's renditions over their targets. `framerate` in the
        // VideoEncoder config is a rate-control hint, not a gate — it does not
        // stop the caller submitting frames faster than requested.
        //
        // The next deadline is advanced from the PREVIOUS deadline rather than
        // from "now", so a late tick does not permanently shift the cadence and
        // quietly lower the real frame rate.
        const tick = () => {
            const now = performance.now();
            encodeOnce(gopMs, forceKeyRef);

            nextEncodeAt += periodMs;
            // If we fell more than a whole period behind (a long GC pause, a
            // backgrounded tab), re-anchor instead of firing a burst of
            // catch-up frames that would all land at once.
            if (nextEncodeAt < now - periodMs) {
                nextEncodeAt = now;
            }
            const delay = Math.max(0, Math.min(periodMs, nextEncodeAt - performance.now()));
            encodeTimer = setTimeout(tick, delay);
        };

        nextEncodeAt = performance.now();
        encodeTimer = setTimeout(tick, 0);
    }

    function stopVideoEncodeLoop() {
        if (encodeTimer) {
            clearTimeout(encodeTimer);
            encodeTimer = null;
        }
    }

    function onEncodedVideo(chunk) {
        state.framesEncoded += 1;
        if (!submitChunk(state.videoWriter, chunk)) {
            state.framesDropped += 1;
        }
    }
    // ---- WebCodecs audio --------------------------------------------------
    function audioEncoderConfig() {
        return {
            codec: 'opus',
            sampleRate: OPUS_SAMPLE_RATE,
            numberOfChannels: 2,
            bitrate: settings.audioBitrate,
        };
    }

    async function createAudioEncoder(token) {
        let support = { supported: false };
        try {
            support = await AudioEncoder.isConfigSupported(audioEncoderConfig());
        } catch (err) {
            return null;
        }
        // Same race as the video encoder: the probe is the only await, so a
        // token change here means the session was torn down while it ran.
        if (token !== undefined && token !== state.sessionToken) return null;
        if (!support || !support.supported) return null;

        const encoder = new AudioEncoder({
            output: (chunk) => onEncodedAudio(chunk),
            error: (err) => log('Audio encoder error: ' + (err && err.message ? err.message : err), 'error'),
        });
        encoder.configure(audioEncoderConfig());
        state.audioEncoder = encoder;
        return encoder;
    }

    // Convert the worklet's per-channel float frames into an AudioData and
    // encode. Packed interleaved 'f32' is used rather than 'f32-planar': Opus in
    // WebRTC is stereo, and the interleave loop below runs on 480 samples every
    // 10 ms, which is far cheaper than the resampling or a second copy the
    // planar path would need.
    function onPcmFrames(payload) {
        const encoder = state.audioEncoder;
        if (!payload || !encoder || encoder.state !== 'configured') return;
        // Bounded encoder queue, exactly as the video path has. A stalled main
        // thread (a long GC pause, a backgrounded tab) would otherwise let this
        // queue — and the worklet's port queue feeding it — grow without limit:
        // unbounded memory plus unbounded A/V lag, which is precisely the
        // failure mode the video-side check exists to prevent. The audio
        // threshold is looser because 10 ms frames accumulate faster than video.
        if (typeof encoder.encodeQueueSize === 'number' && encoder.encodeQueueSize > 8) {
            state.audioFramesDropped += 1;
            return;
        }
        // Backpressure from the packetizer is handled in onEncodedAudio, where
        // the chunk actually exists. Gating here as well would latch the flag
        // before any chunk had been produced and silently drop every frame.
        const channels = payload.channels;
        if (!channels || channels.length === 0) return;
        const numberOfFrames = channels[0].length;
        const numberOfChannels = channels.length;
        const interleaved = new Float32Array(numberOfFrames * numberOfChannels);
        for (let c = 0; c < numberOfChannels; c += 1) {
            interleaved.set(channels[c], c * numberOfFrames);
        }
        let audioData;
        try {
            audioData = new AudioData({
                format: 'f32',
                sampleRate: OPUS_SAMPLE_RATE,
                numberOfFrames,
                numberOfChannels,
                timestamp: payload.timestamp,
                data: interleaved,
            });
        } catch (err) {
            return;
        }
        try {
            encoder.encode(audioData);
        } catch (err) {
            /* encoder closed mid-frame */
        } finally {
            audioData.close();
        }
    }

    function onEncodedAudio(chunk) {
        // A dropped 10 ms audio frame is a tiny click; a QUEUED one lets audio
        // drift permanently out of sync with video, which is far worse. So the
        // same drop-don't-queue rule as video applies here.
        if (!submitChunk(state.audioWriter, chunk)) {
            state.audioFramesDropped += 1;
        }
    }

    // ---- Transform worker -------------------------------------------------
    function ensureTransformWorker() {
        if (state.transformWorker) return state.transformWorker;
        // Classic worker: the encoded transform runs in it and no DOM is
        // needed. The acks the old MessagePort design relied on are gone — the
        // TransformStream's own backpressure replaces them.
        const worker = new Worker('/streaming/broadcast_worker.js');
        state.transformWorker = worker;
        return worker;
    }

    // A sender needs a real MediaStreamTrack to exist. This blank canvas track
    // exists only to create the sender on the DISABLED WebCodecs path; it is
    // not a source, and the browser's encoder output for it is not replaced by
    // anything (no shipping API can inject WebCodecs chunks into a sender).
    //
    // The capture rate is 0, not 1. A previous revision used 1 fps, which
    // reliably produced one real frame per second from this track — feeding
    // the `rtctransform` event, and turning the worker's (since-removed)
    // stream-drain into a crash on a locked ReadableStream within a second of
    // going live. At 0 fps this track contributes no frames at all, which is
    // the entire point of it: it is a placeholder, not a source.
    function createBlankVideoTrack(width, height) {
        const scratch = document.createElement('canvas');
        scratch.width = width;
        scratch.height = height;
        const scratchCtx = scratch.getContext('2d');
        scratchCtx.fillStyle = '#000000';
        scratchCtx.fillRect(0, 0, width, height);
        const stream = scratch.captureStream(0);
        const track = stream.getVideoTracks()[0];
        // Keep the canvas alive for as long as the track is: a canvas whose
        // backing store has been garbage collected is a classic source of
        // "the video sender silently produces nothing".
        track.blankCanvas = scratch;
        return track;
    }

    // A silent placeholder audio track, for the same reason. The oscillator is
    // stopped and the nodes released in releaseBlankTracks(); leaving them
    // running leaked an oscillator, a gain node and a MediaStreamDestination
    // per publish attempt, which adds up fast on a machine that is also
    // running OBS, the codec bridge and MediaMTX.
    function createBlankAudioTrack() {
        const context = state.audioContext || new (window.AudioContext || window.webkitAudioContext)();
        const oscillator = context.createOscillator();
        const destination = context.createMediaStreamDestination();
        oscillator.connect(destination);
        oscillator.start();
        const track = destination.stream.getAudioTracks()[0];
        if (track) {
            track.blankNodes = { oscillator, destination, context };
        }
        return track;
    }

    // Stop and release every PLACEHOLDER track created above. Called from the
    // teardown path; safe to call repeatedly.
    //
    // The isBlank guard is load-bearing, not defensive tidiness. This runs over
    // BOTH engines, and in the NATIVE engine `state.audioSender.track` is the
    // REAL mix output — `state.audioDest.stream`'s only audio track, which is
    // shared and deliberately kept alive across sessions. Calling stop() on it
    // sets readyState='ended' while leaving it in the stream, and since
    // buildAudioGraph() early-returns for the life of the page and
    // state.audioDest is never rebuilt, the SECOND Go live would addTransceiver
    // an ended track: a permanently silent broadcast, with the UI still showing
    // the mic as On and a moving fader, and nothing logged. So only tracks this
    // module created as placeholders are stopped here.
    function releaseBlankTracks() {
        [state.videoSender, state.audioSender].forEach((sender) => {
            const track = sender && sender.track;
            if (!track) return;
            const isBlank = !!(track.blankNodes || track.blankCanvas);
            if (track.blankNodes) {
                try { track.blankNodes.oscillator.stop(); } catch (err) { /* already stopped */ }
                try { track.blankNodes.destination.disconnect(); } catch (err) { /* gone */ }
                track.blankNodes = null;
            }
            if (track.blankCanvas) {
                track.blankCanvas = null;
            }
            if (isBlank) {
                try { track.stop(); } catch (err) { /* already stopped */ }
            }
        });
    }

    // DISABLED. This function is unreachable while
    // WEBCODECS_SENDER_INJECTION_SUPPORTED is false. It is kept so the intended
    // architecture is visible if a sender-encoded-source API ever ships, but
    // do not mistake the transfer list for injection:
    //
    //   - EncodedVideoChunk is not structured-cloneable, so it cannot travel
    //     over this writer/port either;
    //   - the constructor's transfer list is delivered to
    //     `transformer.options`, while `transformer.readable` remains the
    //     browser's OWN encoder output;
    //   - `transformer.writable` accepts only frames owned by that encoder.
    //     Writing a raw EncodedVideoChunk/Uint8Array was verified in Chrome 155
    //     to throw "TypeError: Invalid frame".
    //
    // The main-thread writer below therefore has no consumer for its data.
    function attachTransform(sender, name) {
        const worker = ensureTransformWorker();
        const transport = new TransformStream();
        sender.transform = new RTCRtpScriptTransform(worker, { name }, [transport.readable]);
        const writer = transport.writable.getWriter();
        if (name === 'video') state.videoWriter = writer;
        else state.audioWriter = writer;
    }

    // Push one encoded chunk toward the packetizer, applying live-stream
    // backpressure.
    //
    // `desiredSize <= 0` means the previous chunk has not been consumed yet.
    // The correct response is to DROP this frame, not to queue it: a live
    // screen share that queues turns a momentary uplink shortfall into
    // unbounded latency, and by the time the backlog drains the picture is
    // seconds behind. Dropping keeps latency flat and the next keyframe
    // repairs the gap.
    function submitChunk(writer, chunk) {
        if (!writer) return false;
        if (typeof writer.desiredSize === 'number' && writer.desiredSize <= 0) {
            return false;
        }
        try {
            // Deliberately not awaited: the returned promise settles when the
            // stream has room again, which is what desiredSize above already
            // reports. Attaching a catch keeps a mid-teardown stream error from
            // becoming an unhandled rejection.
            const pending = writer.write(chunk);
            if (pending && typeof pending.catch === 'function') {
                pending.catch(() => {});
            }
            return true;
        } catch (err) {
            return false;
        }
    }
    /* ======================================================================
       WHIP publishing
       ====================================================================== */

    async function fetchIceServers() {
        // Same endpoint the player uses, so a broadcaster on the host machine
        // gets the same Cloudflare STUN plus any configured TURN relay. The
        // answer is never cached here: publishing happens once per session and
        // a stale relay credential would silently fail the handshake.
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 6000);
            let data;
            try {
                const response = await fetch('/stream-api/turn', {
                    cache: 'no-store', signal: controller.signal
                });
                if (!response.ok) return [];
                data = await response.json();
            } finally {
                clearTimeout(timer);
            }
            const servers = Array.isArray(data.iceServers) ? data.iceServers : [];
            // The server always injects the STUN entry; keep only what it
            // returned so the browser never invents its own STUN.
            return servers.filter((entry) => entry && entry.urls);
        } catch (err) {
            return [];
        }
    }

    // Wait until the local description carries a candidate a remote peer can
    // dial, or gathering finishes, or the cap expires. WHIP is non-trickle, so
    // whatever candidates exist at POST time are the only ones the server gets.
    function awaitRoutableCandidate(pc, token) {
        return new Promise((resolve) => {
            let settled = false;
            let pollTimer = null;
            let settleTimer = null;
            let capTimer = null;

            const finish = (why) => {
                if (settled) return;
                settled = true;
                if (pollTimer) clearTimeout(pollTimer);
                if (settleTimer) clearTimeout(settleTimer);
                if (capTimer) clearTimeout(capTimer);
                pc.removeEventListener('icegatheringstatechange', onState);
                if (why !== 'routable candidate') {
                    log('ICE gathering ended (' + why + ').');
                }
                resolve();
            };
            const onState = () => {
                if (token !== state.sessionToken) { finish('superseded'); return; }
                if (pc.iceGatheringState === 'complete') finish('gathering complete');
            };
            const poll = () => {
                if (settled) return;
                if (token !== state.sessionToken) { finish('superseded'); return; }
                const sdp = pc.localDescription && (pc.localDescription.value || pc.localDescription.sdp);
                if (hasRoutableCandidate(sdp)) {
                    // Settle briefly so a srflx/relay candidate that lands
                    // right after the host candidate still rides in the offer.
                    settleTimer = setTimeout(() => finish('routable candidate'), ICE_SETTLE_MS);
                    return;
                }
                pollTimer = setTimeout(poll, 100);
            };

            pc.addEventListener('icegatheringstatechange', onState);
            // The cap must be armed before the first poll: poll() would
            // otherwise reschedule against a cap that does not exist yet.
            capTimer = setTimeout(() => finish('gather cap reached'), ICE_GATHER_CAP_MS);
            onState();
            if (!settled) poll();
        });
    }

    // Apply bitrate / frame rate / resolution to a native-engine sender.
    // setParameters is the only runtime control the browser exposes, and it is
    // the difference between the native engine being "works at all" and
    // matching the WebCodecs engine for the settings a user can actually pick.
    async function applyNativeSenderParams(sender, width, height) {
        if (!sender || typeof sender.getParameters !== 'function') return;
        try {
            const params = sender.getParameters();
            if (!params.encodings || params.encodings.length === 0) {
                params.encodings = [{}];
            }
            params.encodings[0].maxBitrate = settings.bitrateKbps * 1000;
            params.encodings[0].maxFramerate = settings.framerate;
            // The canvas already produces the requested size, so the downscale
            // factor is 1 and only matters if the browser upscaled the track.
            const sourceHeight = sender.track && sender.track.getSettings
                ? (sender.track.getSettings().height || height)
                : height;
            const scale = sourceHeight / height;
            params.encodings[0].scaleResolutionDownBy = scale > 1 ? scale : 1;
            await sender.setParameters(params);
            log('Native encoder: ' + Math.round(settings.bitrateKbps) + ' kbps, '
                + settings.framerate + ' fps, downscale x'
                + params.encodings[0].scaleResolutionDownBy.toFixed(2) + '.');
        } catch (err) {
            // Safari rejects several of these. The stream still publishes, just
            // without the requested shaping, so this is a warning, not a failure.
            log('Could not apply encoder settings: ' + (err && err.message ? err.message : err), 'warn');
        }
    }

    async function startBroadcast() {
        if (state.state === 'live' || state.state === 'preparing') return;

        if (!state.screenStream && !state.cameraStream) {
            log('Choose a screen, window or tab first (or enable the camera).', 'error');
            return;
        }
        // Camera-only with no camera would publish a black canvas that looks
        // live; refuse rather than broadcast nothing.
        if (state.scene === 'camera' && !state.cameraStream) {
            log('Camera-only scene needs a camera source. Enable the camera or pick the Screen scene.', 'error');
            return;
        }

        const resolved = resolveEngine();
        state.engine = resolved.engine;
        el['engine-hint'].textContent = resolved.reason;
        log('Engine: ' + resolved.engine + '. ' + resolved.reason);

        state.sessionToken += 1;
        const token = state.sessionToken;
        setUiState('preparing', 'Starting...');

        // The publish watchdog. Every await below (audio graph, ICE config
        // fetch, candidate gathering, the WHIP POST, setRemoteDescription) can
        // in principle never settle — a fetch that never resolves, a
        // setRemoteDescription that hangs on a malformed answer. Without a
        // backstop the studio sits on "Starting..." forever with a PeerConnection
        // open, a WHIP POST outstanding and no way back except a page reload,
        // and the host's conclusion is that the feature is broken.
        //
        // Cleared the moment the connection reports 'connected'; also cleared
        // by the sessionToken bump in stopBroadcast, so a stale timer can never
        // tear down a LATER session.
        const watchdog = setTimeout(() => {
            if (token !== state.sessionToken) return;
            log('Publishing did not come up within '
                + Math.round(PUBLISH_WATCHDOG_MS / 1000) + 's.', 'error');
            stopBroadcast('Publishing timed out during setup.');
        }, PUBLISH_WATCHDOG_MS);
        state.publishWatchdog = watchdog;

        state.framesEncoded = 0;
        state.framesDropped = 0;
        state.audioFramesDropped = 0;
        // A fresh media timeline per session. Carrying the previous session's
        // clock forward would make the first video frame of the new broadcast
        // look like a huge forward jump to the RTP timestamp mapper.
        state.lastMediaClockSeconds = 0;
        startCompositor();

        // The TURN/STUN answer is independent of the local media setup, and a
        // cold relay mint costs a round trip. Start it now so that latency
        // overlaps the audio graph and canvas work instead of extending the
        // "Starting..." window.
        const iceServersPromise = fetchIceServers();

        // The audio graph is built for both engines: native captures its
        // MediaStreamDestination track, WebCodecs taps it through the worklet.
        // Failures here used to propagate out of a click handler that ignored
        // the promise, leaving the page on "Starting..." with a live watchdog
        // and no obvious recovery; stop cleanly instead.
        try {
            await buildAudioGraph();
            if (token !== state.sessionToken) return;
            if (state.audioContext && state.audioContext.state === 'suspended') {
                try { await state.audioContext.resume(); } catch (err) { /* resumed by gesture */ }
            }
            // A stop during the resume cannot be seen by stopBroadcast() yet: it
            // cleans state.canvasStream, and there is no stream to clean. Bail
            // before creating one that the teardown will never see.
            if (token !== state.sessionToken) return;
            await connectAudioSources();
        } catch (error) {
            if (token !== state.sessionToken) return;
            log('Could not start the audio mixer: '
                + (error && error.message ? error.message : error), 'error');
            stopBroadcast('Start failed.');
            return;
        }

        const size = evenDimensionsFor(settings.width, settings.height);
        const canvas = el['studio-canvas'];

        const iceServers = await iceServersPromise;
        if (token !== state.sessionToken) return;
        // Capture only once this attempt is known to be current. stopBroadcast()
        // during any await above has already run, so a stream captured earlier
        // would stay live and unreferenced for the rest of the page's life.
        let pc;
        try {
            state.canvasStream = canvas.captureStream(settings.framerate);
            pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
        } catch (error) {
            log('Cannot initialize browser capture: ' + error.message, 'error');
            stopBroadcast('Capture unavailable. Check browser support and permissions.');
            return;
        }
        state.peerConnection = pc;

        pc.onconnectionstatechange = () => {
            if (token !== state.sessionToken) return;
            if (pc.connectionState === 'connected') {
                clearTimeout(disconnectGraceTimer);
                disconnectGraceTimer = null;
                if (state.publishWatchdog) {
                    clearTimeout(state.publishWatchdog);
                    state.publishWatchdog = null;
                }
                setUiState('live', 'Publishing to the live path.');
                log('Live on WHIP. Viewers are being served now.');
                return;
            }
            if (pc.connectionState === 'disconnected') {
                // 'disconnected' is explicitly allowed to be TRANSIENT. A phone
                // hotspot changing bars, a Wi-Fi roam or a 200 ms path blip all
                // produce it, and ICE recovers on its own within a second or
                // two. The previous revision called stopBroadcast() here
                // immediately, so any momentary blip ended a live broadcast and
                // made the host click Go live again — strictly worse than OBS,
                // which rides out the same blip and keeps publishing.
                //
                // So: warn, and only give up if the link has not recovered
                // within the grace window. 'failed' is terminal by definition
                // and still stops at once.
                if (disconnectGraceTimer !== null) return;
                setUiState('preparing', 'Connection interrupted — reconnecting...');
                log('Publishing connection dropped. Waiting up to '
                    + Math.round(DISCONNECT_GRACE_MS / 1000)
                    + 's for it to recover before giving up.', 'warn');
                disconnectGraceTimer = setTimeout(() => {
                    disconnectGraceTimer = null;
                    if (token !== state.sessionToken) return;
                    if (pc.connectionState === 'connected') return;
                    stopBroadcast('The publishing connection did not recover.');
                }, DISCONNECT_GRACE_MS);
                return;
            }
            if (pc.connectionState === 'failed') {
                log('Publishing connection failed.', 'error');
                stopBroadcast('The publishing connection failed.');
            }
        };

        try {
            if (state.engine === 'webcodecs') {
                await setupWebCodecsTracks(pc, size, token);
            } else {
                setupNativeTracks(pc, size);
            }
            if (token !== state.sessionToken) return;
            await completeWhipHandshake(pc, token, size);
        } catch (error) {
            if (token !== state.sessionToken) return;
            log('Could not start publishing: ' + (error && error.message ? error.message : error), 'error');
            stopBroadcast('Start failed.');
        }
    }
    /* ---- Track setup: native engine -------------------------------------
       The canvas capture is published directly and the browser encodes it.
       The composite audio destination is added alongside so system audio and
       the mic reach viewers mixed, as one Opus track.
    */
    function setupNativeTracks(pc, size) {
        const videoTrack = state.canvasStream.getVideoTracks()[0];
        const videoTransceiver = pc.addTransceiver(videoTrack, {
            direction: 'sendonly',
            sendEncodings: [{ maxBitrate: settings.bitrateKbps * 1000, maxFramerate: settings.framerate }],
        });
        state.videoSender = videoTransceiver.sender;
        if (!prioritiseNativeCodec(videoTransceiver, settings.codec)) {
            log('This browser cannot rank codecs; it will choose one itself.', 'warn');
        }
        applyNativeSenderParams(videoTransceiver.sender, size.width, size.height);

        const audioTracks = state.audioDest ? state.audioDest.stream.getAudioTracks() : [];
        if (audioTracks.length && audioSourceCount() > 0) {
            const audioTransceiver = pc.addTransceiver(audioTracks[0], {
                direction: 'sendonly',
                sendEncodings: [{ maxBitrate: settings.audioBitrate }],
            });
            state.audioSender = audioTransceiver.sender;
        } else {
            log('No audio sources selected; publishing video only.', 'warn');
        }
    }

    /* ---- Track setup: WebCodecs engine (DISABLED) -----------------------
       resolveEngine() never selects this path today. It created blank tracks
       to make the senders, then expected the transform worker to replace the
       sender's encoded output with WebCodecs chunks — which no shipping API
       allows. Kept behind WEBCODECS_SENDER_INJECTION_SUPPORTED so a future
       browser can re-enable it; see attachTransform() for the API evidence.
    */
    async function setupWebCodecsTracks(pc, size, token) {
        const encoder = await createVideoEncoder(token);
        // A stop during the probe is a teardown, not an encoder failure: return
        // without throwing so the normal stop path does not also log one.
        if (token !== state.sessionToken) return;
        if (!encoder) {
            throw new Error('This browser cannot encode the selected codec at this resolution.');
        }

        const blankVideo = createBlankVideoTrack(size.width, size.height);
        const videoTransceiver = pc.addTransceiver(blankVideo, { direction: 'sendonly' });
        prioritiseNativeCodec(videoTransceiver, settings.codec);
        state.videoSender = videoTransceiver.sender;
        attachTransform(videoTransceiver.sender, 'video');

        if (audioSourceCount() > 0) {
            const tap = await attachPcmTap(token);
            if (token !== state.sessionToken) return;
            const audioEncoder = tap ? await createAudioEncoder(token) : null;
            if (token !== state.sessionToken) return;
            if (!tap || !audioEncoder) {
                // Video-only is still a working broadcast; silence is not a
                // failure of the video path, so degrade instead of aborting.
                log('Audio encoding unavailable here; publishing video only.', 'warn');
            } else {
                const blankAudio = createBlankAudioTrack();
                const audioTransceiver = pc.addTransceiver(blankAudio, { direction: 'sendonly' });
                state.audioSender = audioTransceiver.sender;
                attachTransform(audioTransceiver.sender, 'audio');
            }
        } else {
            log('No audio sources selected; publishing video only.', 'warn');
        }

        if (token !== state.sessionToken) return;
        startVideoEncodeLoop();
    }
    /* ---- WHIP handshake --------------------------------------------------
       RFC 9725: POST the offer as application/sdp, take the answer from a 201,
       keep the Location header for the DELETE that ends the session. WHIP has
       no trickle ICE here, so gathering must have finished first.
    */
    async function completeWhipHandshake(pc, token, size) {
        const offer = await pc.createOffer();
        if (token !== state.sessionToken) return;
        await pc.setLocalDescription(offer);
        if (token !== state.sessionToken) return;

        await awaitRoutableCandidate(pc, token);
        if (token !== state.sessionToken) return;

        const raw = pc.localDescription.value || pc.localDescription.sdp;
        // Only claim an H.264 profile in the WebCodecs engine, where we know
        // exactly what the encoder emits. In the native engine the browser
        // picks the codec, so restating a profile would be a lie — and
        // pruning is skipped there too, because pruning the offer to one
        // family while the sender is free to pick any of them is how you get
        // a negotiation failure rather than a graceful fallback.
        const webCodecs = state.engine === 'webcodecs';
        const munged = optimizePublishSdp(raw, {
            onlyCodecName: webCodecs ? sdpCodecNameFor(settings.codec) : null,
            h264ProfileLevelId: (webCodecs && settings.codec === 'h264')
                ? profileLevelIdFromCodec(codecStringFor('h264', size.width, size.height, settings.framerate))
                : null,
        });

        const controller = new AbortController();
        state.whipAbortController = controller;
        const postTimeout = setTimeout(() => controller.abort(), WHIP_POST_TIMEOUT_MS);

        let answerSdp;
        try {
            const response = await fetch(WHIP_PATH, {
                method: 'POST',
                headers: { 'Content-Type': 'application/sdp' },
                body: munged,
                signal: controller.signal,
            });
            // A stop can race a successful POST before its headers are processed.
            // Release only the resource returned by this attempt.
            const location = response.ok && response.headers.get('Location');
            let resource;
            if (location) {
                try { resource = new URL(location, window.location.origin + WHIP_PATH); }
                catch (_) { /* invalid teardown URL, still accept a valid SDP answer */ }
            }
            const sessionUrl = resource && resource.origin === window.location.origin
                && resource.pathname.startsWith(WHIP_PATH + '/') ? resource.href : null;
            if (token !== state.sessionToken) {
                if (sessionUrl && state.whipSessionUrl !== sessionUrl) {
                    fetch(sessionUrl, { method: 'DELETE', keepalive: true }).catch(() => {});
                }
                return;
            }

            if (!response.ok) {
                let detail = 'HTTP ' + response.status;
                try {
                    const body = await response.json();
                    if (body && body.error) detail = body.error;
                } catch (err) { /* non-JSON error body */ }
                throw new Error('MediaMTX rejected the WHIP offer (' + detail + ').');
            }

            // The Location header is the session resource; the DELETE at teardown
            // frees the publisher immediately instead of waiting for readTimeout.
            if (sessionUrl) {
                state.whipSessionUrl = sessionUrl;
            } else {
                log('No valid local WHIP session URL. Early release is unavailable.', 'warn');
            }

            // Headers can arrive before a stalled SDP body. Keep the same
            // deadline through both reads, with teardown owned by this attempt.
            answerSdp = await response.text();
        } finally {
            clearTimeout(postTimeout);
            if (state.whipAbortController === controller) state.whipAbortController = null;
        }
        // stopBroadcast owns the registered URL once headers have arrived.
        if (token !== state.sessionToken) return;
        await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
        if (token !== state.sessionToken) return;

        // Tell the host the truth if the answerer negotiated something other
        // than what was asked for. In the WebCodecs engine the offer is pruned
        // to a single family, so a mismatch here means MediaMTX refused it and
        // substituted a different codec — the picture would still be live, but
        // the bridge would build renditions for the wrong source and the
        // bitrate budget would belong to another codec. Silently accepting that
        // is how a "I picked AV1" broadcast ends up as H.264 with no indication
        // anything went wrong.
        const asked = sdpCodecNameFor(settings.codec);
        const got = negotiatedVideoCodec(answerSdp);
        if (webCodecs && asked && got && got !== asked) {
            log('Requested ' + asked + ' but the server negotiated ' + got
                + '. The stream is live, but it is not the codec you selected.', 'warn');
        }

        startStatsLoop(token);
    }
    /* ======================================================================
       Telemetry
       ====================================================================== */

    function startStatsLoop(token) {
        stopStatsLoop();
        state.lastStats = null;
        state.statsTimer = setInterval(() => collectStats(token), 1000);
    }

    function stopStatsLoop() {
        state.statsTickInFlight = null;
        if (state.statsTimer) {
            clearInterval(state.statsTimer);
            state.statsTimer = null;
        }
    }

    async function collectStats(token) {
        const pc = state.peerConnection;
        // Overlap guard: getStats on a slow uplink can take longer than the 1 s
        // tick, and two overlapping reads would each compute a bitrate against
        // the same previous baseline, reporting double the real rate.
        if (!pc || token !== state.sessionToken || state.statsTickInFlight) return;
        state.statsTickInFlight = token;
        let report;
        try {
            report = await pc.getStats();
        } catch (err) {
            return;
        } finally {
            if (state.statsTickInFlight === token) state.statsTickInFlight = null;
        }
        if (token !== state.sessionToken) return;

        let bytesSent = 0;
        let framesSent = 0;
        let framesEncodedStat = 0;
        let rttMs = null;
        let resolution = '';

        report.forEach((entry) => {
            if (entry.type === 'outbound-rtp' && entry.kind === 'video') {
                bytesSent += entry.bytesSent || 0;
                framesSent += entry.framesSent || 0;
                framesEncodedStat += entry.framesEncoded || 0;
                if (entry.frameWidth && entry.frameHeight) {
                    resolution = entry.frameWidth + 'x' + entry.frameHeight;
                }
            }
            if (entry.type === 'candidate-pair' && entry.state === 'succeeded'
                && typeof entry.currentRoundTripTime === 'number') {
                rttMs = entry.currentRoundTripTime * 1000;
            }
        });

        const previous = state.lastStats;
        const now = Date.now();
        if (previous && now > previous.at && bytesSent >= previous.bytesSent
            && framesSent >= previous.framesSent) {
            const seconds = (now - previous.at) / 1000;
            const kbps = ((bytesSent - previous.bytesSent) * 8) / seconds / 1000;
            el['tele-bitrate'].textContent = kbps.toFixed(0) + ' kbps';
            const delta = framesSent - previous.framesSent;
            el['tele-fps'].textContent = (delta / seconds).toFixed(1) + ' fps';
        }
        el['tele-resolution'].textContent = resolution || sizeLabel();
        el['tele-rtt'].textContent = rttMs === null ? '--' : rttMs.toFixed(0) + ' ms';
        el['tele-dropped'].textContent = String(state.framesDropped);
        el['tele-audio-dropped'].textContent = String(state.audioFramesDropped);
        el['tele-queue'].textContent = state.videoEncoder
            ? String(state.videoEncoder.encodeQueueSize)
            : 'n/a';

        state.lastStats = { at: now, bytesSent, framesSent, framesEncodedStat };
    }

    function sizeLabel() {
        const size = evenDimensionsFor(settings.width, settings.height);
        return size.width + 'x' + size.height;
    }
    /* ======================================================================
       Teardown
       ---------------------------------------------------------------------
       One idempotent path for every exit. Order matters: bump the token FIRST so
       any in-flight await from a superseded start aborts itself, then release
       the server-side WHIP resource, then the local media.
    */
    function stopBroadcast(reason) {
        const wasLive = state.state === 'live' || state.state === 'preparing';
        // Invalidate every pending continuation immediately.
        state.sessionToken += 1;

        stopStatsLoop();
        stopVideoEncodeLoop();

        if (state.publishWatchdog) {
            clearTimeout(state.publishWatchdog);
            state.publishWatchdog = null;
        }
        if (disconnectGraceTimer) {
            clearTimeout(disconnectGraceTimer);
            disconnectGraceTimer = null;
        }
        if (state.whipAbortController) {
            state.whipAbortController.abort();
            state.whipAbortController = null;
        }

        // Release the publisher session on the server. keepalive lets this
        // survive the pagehide that triggered it.
        if (state.whipSessionUrl) {
            try {
                fetch(state.whipSessionUrl, { method: 'DELETE', keepalive: true }).catch(() => {});
            } catch (err) { /* best effort */ }
            state.whipSessionUrl = null;
        }

        if (state.peerConnection) {
            try {
                state.peerConnection.onconnectionstatechange = null;
                state.peerConnection.close();
            } catch (err) { /* already closed */ }
            state.peerConnection = null;
        }
        releaseBlankTracks();
        state.videoSender = null;
        state.audioSender = null;

        if (state.videoEncoder) {
            try { state.videoEncoder.close(); } catch (err) { /* already closed */ }
            state.videoEncoder = null;
        }
        if (state.audioEncoder) {
            try { state.audioEncoder.close(); } catch (err) { /* already closed */ }
            state.audioEncoder = null;
        }
        if (state.audioWorkletNode) {
            // The tap is wired as audioDest -> node, and the node has no
            // outputs, so `node.disconnect()` cannot sever it: it disconnects
            // OUTPUTS, of which there are none. The source side must be
            // disconnected explicitly, and each call is guarded on its own
            // because a zero-output disconnect may throw.
            try {
                state.audioDest.disconnect(state.audioWorkletNode);
            } catch (err) { /* already gone */ }
            try {
                state.audioWorkletNode.port.onmessage = null;
            } catch (err) { /* already gone */ }
            try {
                state.audioWorkletNode.disconnect();
            } catch (err) { /* already gone */ }
            state.audioWorkletNode = null;
        }
        if (state.transformWorker) {
            try { state.transformWorker.terminate(); } catch (err) { /* already gone */ }
            state.transformWorker = null;
        }
        // Release the TransformStream writers. Aborting rather than just
        // dropping the reference closes the stream, which ends the worker's
        // pipeTo cleanly instead of leaving it parked on a read that will
        // never complete.
        [state.videoWriter, state.audioWriter].forEach((writer) => {
            if (!writer) return;
            try {
                writer.abort().catch(() => {});
            } catch (err) { /* already closed */ }
        });
        state.videoWriter = null;
        state.audioWriter = null;

        stopStream(state.canvasStream);
        state.canvasStream = null;

        if (state.audioContext) {
            // The context and destination are kept alive across sessions so a
            // second Go live does not need a fresh user gesture to resume.
            // The per-source nodes are dropped so gains do not stack.
            if (state.audioNodes) {
                state.audioNodes.forEach((node) => {
                    try { node.disconnect(); } catch (err) { /* already gone */ }
                });
                state.audioNodes = [];
            }
            state.audioGains = { system: null, mic: null };
        }

        if (wasLive) {
            readSettingsFromUi(settings);
            startCompositor();
            log('Broadcast stopped. ' + (reason || ''), 'warn');
        }
        setUiState('idle', reason || 'Idle.');
        el['tele-bitrate'].textContent = '--';
        el['tele-fps'].textContent = '--';
        el['tele-rtt'].textContent = '--';
        el['tele-resolution'].textContent = '--';
        el['tele-queue'].textContent = '--';
        el['tele-dropped'].textContent = '0';
        el['tele-audio-dropped'].textContent = '0';
    }

    // pagehide fires on tab close AND on bfcache navigation; beforeunload is
    // the belt-and-braces. Without these, a closed studio tab leaves MediaMTX
    // publishing a dead publisher until readTimeout, and because the path has
    // overridePublisher the next real broadcaster (OBS included) is fought for
    // that window.
    function handlePageExit() {
        stopBroadcast('Tab closed.');
    }
    window.addEventListener('pagehide', handlePageExit);
    window.addEventListener('beforeunload', handlePageExit);
    /* ======================================================================
       UI wiring
       ====================================================================== */

    function readSettingsFromUi(settings) {
        settings.engine = el['set-engine'].value;
        settings.codec = el['set-codec'].value;
        const size = resolutionFromValue(el['set-resolution'].value);
        settings.width = size.width;
        settings.height = size.height;
        settings.framerate = parseInt(el['set-framerate'].value, 10) || 30;
        settings.bitrateKbps = parseInt(el['set-bitrate'].value, 10) || 4500;
        settings.gopSeconds = parseInt(el['set-gop'].value, 10) || 1;
        settings.audioBitrate = parseInt(el['set-audio-bitrate'].value, 10) || 128000;
        settings.showCursor = el['set-mouse-cursor'].checked;
        el['bitrate-readout'].textContent = Math.round(settings.bitrateKbps) + ' kbps';
    }

    function applySettingsToUi() {
        el['set-engine'].value = settings.engine;
        el['set-codec'].value = settings.codec;
        el['set-resolution'].value = settings.width + 'x' + settings.height;
        el['set-framerate'].value = String(settings.framerate);
        el['set-bitrate'].value = String(settings.bitrateKbps);
        el['set-gop'].value = String(settings.gopSeconds);
        el['set-audio-bitrate'].value = String(settings.audioBitrate);
        el['set-mouse-cursor'].checked = settings.showCursor;
        el['bitrate-readout'].textContent = Math.round(settings.bitrateKbps) + ' kbps';
    }

    // A resolution or codec change while live would need a renegotiation, which
    // this page deliberately does not do mid-broadcast: a re-created track makes
    // codec_bridge.js restart its ffmpeg, which drops the RTMP/RTSP publisher leg
    // and closes every viewer's WHEP session. So the change is applied on the
    // next Go live and clearly said so, rather than silently doing nothing.
    function onSettingChanged(liveToo) {
        const next = liveToo ? { ...settings } : settings;
        readSettingsFromUi(next);
        saveSettings(next);
        if (liveToo) {
            log('Encoder settings apply on the next Go live (changing them mid-broadcast '
                + 'would restart the codec bridge and drop every viewer).', 'warn');
            return;
        }
        startCompositor();
        el['engine-hint'].textContent = resolveEngine().reason;
    }

    function suggestBitrate() {
        readSettingsFromUi(settings);
        const suggestion = suggestedBitrateBps(settings.width, settings.height, settings.framerate, settings.codec);
        settings.bitrateKbps = Math.round(suggestion / 1000);
        el['set-bitrate'].value = String(settings.bitrateKbps);
        el['bitrate-readout'].textContent = settings.bitrateKbps + ' kbps (suggested)';
        saveSettings();
    }

    function initStudio() {
        loadSettings();
        applySettingsToUi();
        readSettingsFromUi(settings);
        setScene(['screen', 'pip', 'camera'].includes(settings.scene) ? settings.scene : 'screen');

        const live = () => state.state === 'live' || state.state === 'preparing';

        el['btn-pick-screen'].addEventListener('click', () => { pickScreenSource(); });
        el['btn-toggle-camera'].addEventListener('click', () => { toggleCamera(); });
        el['btn-toggle-mic'].addEventListener('click', () => { toggleMic(); });

        el['studio-scene-group'].addEventListener('click', (event) => {
            const button = event.target.closest('.studio-seg');
            if (button && button.dataset.scene) setScene(button.dataset.scene);
        });

        el['btn-go-live'].addEventListener('click', () => { startBroadcast(); });
        el['btn-stop'].addEventListener('click', () => stopBroadcast('Stopped by you.'));

        el['mix-system'].addEventListener('input', (event) => {
            const value = event.target.value;
            el['mix-system-value'].textContent = value + '%';
            applyFader('system', value);
        });
        el['mix-mic'].addEventListener('input', (event) => {
            const value = event.target.value;
            el['mix-mic-value'].textContent = value + '%';
            applyFader('mic', value);
        });

        ['set-engine', 'set-codec', 'set-resolution', 'set-framerate',
            'set-gop', 'set-audio-bitrate', 'set-mouse-cursor'].forEach((key) => {
            el[key].addEventListener('change', () => onSettingChanged(live()));
        });
        el['set-bitrate'].addEventListener('input', () => onSettingChanged(live()));
        el['bitrate-presets'].addEventListener('click', (event) => {
            const chip = event.target.closest('.studio-chip');
            if (!chip) return;
            el['set-bitrate'].value = String(parseInt(chip.dataset.mbps, 10) * 1000);
            onSettingChanged(live());
        });

        // Report the resolved engine immediately, so the page explains itself
        // before anything is captured.
        el['engine-hint'].textContent = resolveEngine().reason;
        setUiState('idle', 'Pick a source, then press Go live.');
        if (!supports.displayMedia) {
            log('This browser cannot capture the screen (getDisplayMedia is missing). '
                + 'Chrome, Edge or a Chromium-based browser is required.', 'error');
        }
        log('Studio ready. Publishing to the same "live" path as OBS.');
    }

    // Fader changes must take effect live, so they bypass the next-Go-live rule
    // that governs encoder settings.
    function applyFader(which, value) {
        if (!state.audioContext || !state.audioGains) return;
        // Look the gain up by SOURCE NAME. The old indexing assumed the system
        // and mic tracks were both present, so in a mic-only mix the mic gain
        // sat at index 1 and this read index 3 — undefined — and the slider
        // silently did nothing.
        const gain = state.audioGains[which];
        if (gain && gain.gain) {
            gain.gain.value = (parseInt(value, 10) || 0) / 100;
        }
    }

    initStudio();
});
