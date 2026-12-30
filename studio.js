/* ==========================================================================
   Rydius Studio — in-browser broadcaster (WebCodecs -> local relay -> RTSP)
   ==========================================================================
   This is the "no OBS install" path. It captures a screen, window or tab with
   getDisplayMedia, mixes a microphone with the captured system/tab audio, and
   publishes the SAME `live` path OBS uses.

   Why this no longer uses WebRTC
   ------------------------------
   The previous version handed the capture track to RTCPeerConnection and let
   the browser's own encoder produce the RTP. On this laptop that path topped
   out near 16 fps on every codec, while the same GPU's H.264 encoder reached
   170+ fps through WebCodecs. The ceiling was the WebRTC encoder, not the
   screen. The page now encodes H.264 itself and posts the encoded access units
   to studio_ingest.js, whose ffmpeg re-encodes them to the selected CBR
   profile and publishes into MediaMTX over RTSP. OBS keeps publishing over
   WHIP exactly as before.

   The pieces:
     studio_ingest_client.js  capture -> OffscreenCanvas -> VideoEncoder
                              -> framed batched POSTs -> status polling
     studio_ingest.js         named pipes -> ffmpeg libx264 CBR + PCM -> Opus
                              -> rtsp://127.0.0.1:8554/live

   Background tabs
   ---------------
   Chrome throttles a hidden tab hard enough that a 60 Hz page timer runs at
   single-digit rates. The ingest client starts a tiny worker heartbeat, whose
   timers are exempt, and that heartbeat drives the encoder tick. Encoding
   therefore continues at full rate when the studio tab is hidden, with no
   extra window, checkbox, or user action.

   Broadcasting is open to remote browsers. The relay still spawns ffmpeg and
   binds named pipes on the machine serving the page, so the server accepts
   studio requests only from a same-origin page, rate-limits session creation,
   and protects the ingest stream with a per-session token.
   /stream-api/studio/capabilities is what tells the page whether broadcasting
   is allowed.
   ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
    'use strict';

    // --- Configuration ----------------------------------------------------

    const STREAM_PATH = 'live';
    const MEDIAMTX_API_PATH = '/stream-api/v3/paths/list';
    const STUDIO_CAPABILITIES_PATH = '/stream-api/studio/capabilities';

    const ACCESS_CHECK_TIMEOUT_MS = 4000;
    const PATH_PROBE_TIMEOUT_MS = 5000;
    const PUBLISHER_PROBE_INTERVAL_MS = 4000;
    const STATS_INTERVAL_MS = 1000;
    // A browser permission prompt is not a progress bar. Chrome asks for the
    // microphone on the first Start when the box is left checked (the
    // default), and a prompt that is dismissed, hidden behind a fullscreen
    // share, or simply ignored leaves getUserMedia pending forever. The busy
    // overlay then says "Starting the encoder" with no request ever reaching
    // the server: exactly the state this bound prevents.
    const MIC_PERMISSION_TIMEOUT_MS = 10000;
    // A resumed AudioContext is normally instant. If the browser leaves the
    // resume pending, audio must be dropped rather than holding the whole
    // broadcast before the session request.
    const AUDIO_RESUME_TIMEOUT_MS = 2000;

    // Requested as `ideal`, never `exact`: a display track cannot be forced to
    // an exact size, and `min`/`exact` throw a TypeError inside
    // getDisplayMedia even though they are legal in applyConstraints.
    const RESOLUTION_MAP = {
        2160: { width: 3840, height: 2160 },
        1440: { width: 2560, height: 1440 },
        1080: { width: 1920, height: 1080 },
        720: { width: 1280, height: 720 },
        480: { width: 854, height: 480 }
    };

    const DEFAULT_NOTICE = {
        title: 'Broadcast in H.264',
        body: 'Select your resolution, frame rate and bitrate before sharing. For a window, tab '
            + 'or microphone, choose browser capture. Both modes publish to the same '
            + '<code>live</code> path OBS uses. Check the FPS meter for the actual sending rate.',
        foot: 'Encoding keeps running when you switch away from this tab. '
            + 'On the Windows host, choose “Broadcast screen + PC sound” to use NVIDIA encoding directly.',
        icon: 'fa-bolt',
        kind: 'info'
    };

    const UNAVAILABLE_NOTICE = {
        title: 'Broadcasting is unavailable',
        body: 'The server did not grant broadcast access. Reload the page, or check that the host '
            + 'is running a version of Rydius that allows the studio.',
        foot: 'Remote viewers can still use the watch page.',
        icon: 'fa-lock',
        kind: 'error'
    };

    // --- DOM elements -----------------------------------------------------

    const shell = document.getElementById('studio-shell');
    const preview = document.getElementById('studio-preview');
    const previewEmpty = document.getElementById('preview-empty');
    const statusBadge = document.getElementById('studio-status');
    const statusText = document.getElementById('studio-status-text');

    const startBtn = document.getElementById('btn-start');
    const stopBtn = document.getElementById('btn-stop');
    const transportNote = document.getElementById('transport-note');
    const pickSourceBtn = document.getElementById('btn-pick-source');

    const modeButtons = Array.from(document.querySelectorAll('.studio-seg'));
    const sourceInfo = document.getElementById('source-info');
    const sourceInfoIcon = document.getElementById('source-info-icon');
    const sourceInfoText = document.getElementById('source-info-text');

    const micCheckbox = document.getElementById('chk-mic');
    const micGain = document.getElementById('mic-gain');
    const micGainValue = document.getElementById('mic-gain-value');
    const micGainRow = document.getElementById('mic-gain-row');
    const systemAudioCheckbox = document.getElementById('chk-system-audio');
    const systemAudioLabel = document.getElementById('system-audio-label');
    const audioRecoveryBtn = document.getElementById('btn-audio-recovery');
    const audioPreflight = document.getElementById('audio-preflight');
    const audioPreflightText = document.getElementById('audio-preflight-text');
    const shareSoundBtn = document.getElementById('btn-share-sound');
    const desktopBtn = document.getElementById('btn-desktop');
    const desktopSoundBtn = document.getElementById('btn-desktop-audio');
    const windowsPC = /Win/i.test(navigator.platform || '');
    let desktopJob = null;
    const pressureNote = document.getElementById('studio-pressure');
    const previewToggle = document.getElementById('btn-preview');
    const previewPaused = document.getElementById('preview-paused');
    const systemGain = document.getElementById('system-gain');
    const systemGainValue = document.getElementById('system-gain-value');
    const systemGainRow = document.getElementById('system-gain-row');
    const outgoingLevel = document.getElementById('outgoing-level');
    const audioHint = document.getElementById('audio-hint');

    const resolutionSelect = document.getElementById('sel-resolution');
    const framerateSelect = document.getElementById('sel-framerate');
    const bitrateSlider = document.getElementById('rng-bitrate');
    const bitrateValue = document.getElementById('bitrate-value');
    const audioBitrateSelect = document.getElementById('sel-audio-bitrate');
    const cbrCheckbox = document.getElementById('chk-cbr');
    const contentHintSelect = document.getElementById('sel-content-hint');
    const encoderHint = document.getElementById('encoder-hint');

    const noticeEl = document.getElementById('studio-notice');
    const noticeTitle = document.getElementById('studio-notice-title');
    const noticeBody = document.getElementById('studio-notice-body');
    const noticeFoot = document.getElementById('studio-notice-foot');
    const noticeIcon = document.getElementById('studio-notice-icon');

    const meters = document.getElementById('studio-meters');
    const meterBitrate = document.getElementById('meter-bitrate');
    const meterFps = document.getElementById('meter-fps');
    const meterResolution = document.getElementById('meter-resolution');
    const meterCodec = document.getElementById('meter-codec');
    const meterDropped = document.getElementById('meter-dropped');
    const diagnostics = document.getElementById('sender-diagnostics');
    const snapshot = document.getElementById('sender-snapshot');
    const copyDiagnostics = document.getElementById('copy-diagnostics');
    const copyResult = document.getElementById('copy-result');
    const manualCopy = document.getElementById('copy-manually');
    const samples = [];
    const meterKeyframes = document.getElementById('meter-keyframes');

    const toast = document.getElementById('studio-toast');
    const toastText = document.getElementById('studio-toast-text');
    const toastIcon = document.getElementById('toast-icon');
    const toastClose = document.getElementById('toast-close');
    const busy = document.getElementById('studio-busy');
    const busyText = document.getElementById('studio-busy-text');

    // --- Mutable state ----------------------------------------------------

    let displayStream = null;
    let soundTrack = null;
    const firefoxPicker = /Firefox\//i.test(navigator.userAgent || '');
    let soundPickFailed = false;
    let pickingSound = false;
    let pickingSource = false;
    let previewChoice = null;
    let micStream = null;
    let cancelMicWait = null;

    // Tracks a deliberate operator choice, not the automatic mute that happens
    // when a pick returns no display audio. Without this, re-picking a source
    // that does have audio would leave the system-audio switch off and the
    // broadcast silent even though the capture is carrying sound.
    let systemAudioUserMuted = false;

    let audioContext = null;
    let micSourceNode = null;
    let displayAudioSourceNode = null;
    let micGainNode = null;
    let displayGainNode = null;
    let masterGainNode = null;
    let meterSink = null;
    let outgoingAnalyser = null;
    let levelTimer = null;
    let levelData = null;

    let publisher = null;
    let cancelRelayWait = null;
    let statsTimer = null;

    let selectedMode = 'monitor';
    let toastTimer = null;

    let isPublishing = false;
    // Covers the window before the publisher exists: the mic prompt and the
    // session POST are both async, and a second click during either would
    // start a second encoder.
    let isStarting = false;
    let isTearingDown = false;
    // Set when this browser cannot capture or encode at all. It is separate
    // from canBroadcast because an unsupported browser should see its own
    // notice, not the server's access verdict.
    let unsupported = false;

    // null = still checking, true = broadcasting allowed, false = unavailable
    // or unknown. Start stays disabled until this is true.
    let canBroadcast = null;
    // True when this page is open on the machine running the relay. Remote
    // pages get a smaller default because their upload crosses the tunnel.
    let hostPage = null;
    let relayScaling = false;
    let legacyRelay = false;
    // True when MediaMTX reports a publisher already on `live` that is not one
    // of our own sessions. Starting then is a takeover fight with OBS, so the
    // page blocks it and explains how to proceed instead of letting ffmpeg die.
    let otherPublisherLive = false;

    let audioIsSilent = false;
    let audioTapFailed = false;

    // ==========================================================================
    // Small UI helpers
    // ==========================================================================

    function setStatus(state, label) {
        if (statusBadge) statusBadge.setAttribute('data-state', state);
        if (statusText) statusText.textContent = label;
    }

    function showToast(message, kind) {
        if (!toast) return;
        if (toastText) toastText.textContent = message;
        toast.hidden = false;
        toast.classList.toggle('is-error', kind === 'error');
        toast.classList.toggle('is-warning', kind === 'warning');
        if (toastIcon) {
            const icon = kind === 'error'
                ? 'fa-circle-exclamation'
                : (kind === 'warning' ? 'fa-triangle-exclamation' : 'fa-circle-info');
            toastIcon.className = `fa-solid ${icon}`;
        }
        // Warnings persist until dismissed. A "another publisher is live"
        // warning must not vanish while the user is still deciding.
        if (toastTimer) clearTimeout(toastTimer);
        if (kind !== 'warning') {
            toastTimer = setTimeout(() => {
                if (toast) toast.hidden = true;
            }, 6000);
        }
    }

    function setBusy(isBusy, message) {
        if (!busy) return;
        busy.hidden = !isBusy;
        busy.setAttribute('aria-hidden', String(!isBusy));
        if (message && busyText) busyText.textContent = message;
    }

    function setNotice(notice) {
        if (!noticeEl) return;
        noticeEl.classList.toggle('is-info', notice.kind === 'info');
        noticeEl.classList.toggle('is-error', notice.kind === 'error');
        if (noticeTitle) noticeTitle.textContent = notice.title;
        if (noticeBody) noticeBody.innerHTML = notice.body;
        if (noticeFoot) noticeFoot.innerHTML = notice.foot;
        if (noticeIcon) noticeIcon.className = `fa-solid ${notice.icon}`;
    }

    // Paints the filled portion of a range input. WebKit has no
    // ::-moz-range-track equivalent, so the fill has to be a CSS custom
    // property on the element.
    function paintSlider(slider) {
        if (!slider) return;
        const min = Number(slider.min || 0);
        const max = Number(slider.max || 100);
        const value = Number(slider.value);
        const pct = max === min ? 0 : ((value - min) / (max - min)) * 100;
        slider.style.setProperty('--studio-fill', `${pct}%`);
    }

    function formatBitrate(bitsPerSecond) {
        if (!Number.isFinite(bitsPerSecond) || bitsPerSecond <= 0) return '0 kbps';
        const kbps = bitsPerSecond / 1000;
        if (kbps >= 1000) return `${(kbps / 1000).toFixed(2)} Mbps`;
        return `${Math.round(kbps)} kbps`;
    }

    function formatDuration(ms) {
        const total = Math.max(0, Math.floor(ms / 1000));
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const seconds = total % 60;
        if (hours) {
            return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
        }
        return `${minutes}:${String(seconds).padStart(2, '0')}`;
    }

    function hasSource() {
        // Liveness, not mere presence. A MediaStream whose tracks have been
        // stopped still reports them, and track.stop() never fires 'ended' --
        // so a presence check would re-enable Start on a dead capture.
        if (!displayStream) return false;
        return displayStream.getVideoTracks().some((track) => track.readyState === 'live');
    }

    function canStartNow() {
        return !unsupported && canBroadcast === true && !otherPublisherLive && !pickingSound
            && hasSource() && !isPublishing && !isStarting;
    }

    function transportNoteText() {
        if (unsupported && !desktopJob) return windowsPC
            ? 'Browser capture unavailable. Use “Broadcast screen + PC sound” on a Windows host with NVIDIA graphics.'
            : 'Browser broadcasting is not supported in this browser.';
        if (canBroadcast === null) return 'Checking broadcast access…';
        if (canBroadcast === false) return 'Broadcasting is unavailable on this server.';
        if (isPublishing) return 'Live. Encoder settings are fixed until you stop.';
        if (isStarting) return 'Starting the encoder…';
        if (otherPublisherLive) return 'Another publisher is live. Stop OBS (or whatever is publishing) to broadcast from here.';
        if (!hasSource()) return 'Choose a source to unlock broadcasting.';
        return 'Ready. Press start when you are.';
    }

    function stoppedNote() {
        return hasSource()
            ? 'Stopped. Press start to broadcast again.'
            : 'Stopped. Choose a source to broadcast again.';
    }

    // Single place that derives every transport control from state. Callers
    // may override the note for a one-off message (stopped, error, takeover).
    function refreshTransport(note) {
        updateAudioPreflight();
        if (startBtn) startBtn.disabled = !canStartNow();
        if (stopBtn) stopBtn.hidden = !isPublishing && !desktopJob;
        const desktopBlocked = canBroadcast !== true || otherPublisherLive || isPublishing || isStarting || pickingSound;
        desktopBtn.disabled = desktopSoundBtn.disabled = desktopBlocked;
        if (pickSourceBtn) {
            pickSourceBtn.disabled = unsupported || canBroadcast === false || isPublishing || isStarting;
        }
        if (transportNote) transportNote.textContent = note || transportNoteText();
    }

    function resetMeters() {
        if (diagnostics) {
            samples.length = 0;
            copyResult.textContent = '';
            manualCopy.hidden = true;
            manualCopy.value = '';
            diagnostics.hidden = true;
            diagnostics.open = false;
            snapshot.textContent = '';
        }
        if (meterBitrate) meterBitrate.textContent = '0 kbps';
        if (meterFps) {
            meterFps.textContent = '0';
            meterFps.title = '';
        }
        if (meterResolution) meterResolution.textContent = '—';
        if (meterCodec) {
            meterCodec.textContent = '—';
            meterCodec.title = '';
        }
        if (meterDropped) {
            meterDropped.textContent = '0';
            meterDropped.title = '';
        }
        if (meterKeyframes) meterKeyframes.textContent = '0';
    }

    // Resolution, frame rate, bitrate, CBR and content type are all baked into
    // the encoder configuration. WebCodecs has no supported "reconfigure the
    // running encoder" path that would not also force a keyframe and a visible
    // hiccup, so the honest UI is to lock them until the next broadcast.
    function setEncoderControlsLocked(locked) {
        const controls = [
            resolutionSelect,
            framerateSelect,
            bitrateSlider,
            audioBitrateSelect,
            cbrCheckbox,
            contentHintSelect
        ];
        controls.forEach((control) => {
            if (!control) return;
            control.disabled = locked;
            if (locked) {
                control.title = 'Stop the broadcast to change this.';
            } else {
                control.removeAttribute('title');
            }
        });
        if (encoderHint) {
            updateEncoderHint(locked);
        }
    }

    // A remote page no longer gets a silent 720p / 1.5 Mbps ceiling. It gets
    // the profile it selected, and the publisher's uplink sampler is allowed
    // to lower only the encoder bitrate if the tunnel cannot carry it. Say
    // that in the UI so the automatic adaptation is not mistaken for the old
    // setting-ignoring bug.
    function updateEncoderHint(locked) {
        if (!encoderHint) return;
        if (desktopJob) {
            encoderHint.textContent = 'Windows uses the selected resolution, frame rate limit, video bitrate, audio bitrate and CBR setting. Content type applies only to browser capture.';
            return;
        }
        if (locked && publisher?.requestedFps && publisher.fps !== publisher.requestedFps) {
            encoderHint.textContent = `The browser could not encode ${publisher.requestedFps} fps. This broadcast targets ${publisher.fps} fps. Stop to change settings.`;
            return;
        }
        if (legacyRelay && resolutionSelect?.value === '2160') {
            encoderHint.textContent = 'The host is still running the older 4K encoder. Restart start_host.bat and reload Studio to enable relay scaling.';
            return;
        }
        const base = locked
            ? 'Settings are fixed for this broadcast. Stop to change resolution, frame rate, bitrate or CBR.'
            : 'Settings are locked in when you go live. Leave ~25% of your upload free.';
        encoderHint.textContent = hostPage === false
            ? base + ' Remote page: the selected resolution and bitrate start the encoder; '
                + 'if the uplink cannot carry that bitrate, it adapts down automatically.'
            : base;
    }

    // ==========================================================================
    // Broadcast access
    // ==========================================================================

    // The server decides who may broadcast. This probe is deliberately a
    // capability question, not a host question: a remote page that can load
    // the studio is allowed to broadcast, while /stream-api/host-info stays
    // host-only because it reports the checkout path and process id.
    async function checkBroadcastAccess() {
        try {
            const response = await fetch(STUDIO_CAPABILITIES_PATH, {
                cache: 'no-store',
                signal: AbortSignal.timeout(ACCESS_CHECK_TIMEOUT_MS)
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            canBroadcast = Boolean(data && data.broadcast === true);
            hostPage = Boolean(data && data.host === true);
            relayScaling = data?.relayScaling === true;
            legacyRelay = typeof data?.relayScaling !== 'boolean';
        } catch (err) {
            console.warn('[Studio] Could not verify broadcast access:', err);
            canBroadcast = false;
        }

        if (canBroadcast) {
            setNotice(DEFAULT_NOTICE);
            setStatus('idle', 'Ready');
        } else {
            setNotice(UNAVAILABLE_NOTICE);
            setStatus('error', 'Unavailable');
        }
        updateEncoderHint(false);
        refreshTransport();

        if (!canBroadcast) return;

        // The relay lets the newest publisher win. Starting against a live
        // OBS session is therefore a fight: the studio kicks OBS, OBS
        // reconnects and kicks the studio, and the relay's ffmpeg dies with an
        // RTSP broken pipe. Find it BEFORE Start is enabled, not after the
        // broadcast has already collapsed.
        const already = await isAlreadyPublishing();
        if (already && !isPublishing) {
            showToast('Another publisher is live. Stop OBS (or whatever is publishing) to broadcast from here.', 'warning');
        }
        refreshTransport();
        startPublisherWatch();
    }

    // The path can become free (or busy) while the page sits idle. Without
    // this, a blocked Start would stay disabled until the operator reloaded
    // the page even after OBS was stopped.
    let publisherWatchTimer = null;

    function startPublisherWatch() {
        if (publisherWatchTimer) return;
        publisherWatchTimer = setInterval(() => {
            if (canBroadcast !== true || isPublishing || isStarting) return;
            const wasLive = otherPublisherLive;
            isAlreadyPublishing().then(() => {
                if (otherPublisherLive !== wasLive) refreshTransport();
            });
        }, PUBLISHER_PROBE_INTERVAL_MS);
    }

    async function isAlreadyPublishing() {
        try {
            const response = await fetch(MEDIAMTX_API_PATH, {
                cache: 'no-store',
                signal: AbortSignal.timeout(PATH_PROBE_TIMEOUT_MS)
            });
            if (!response.ok) {
                otherPublisherLive = false;
                return false;
            }
            const data = await response.json();
            const items = Array.isArray(data.items) ? data.items : [];
            const path = items.find((entry) => entry && entry.name === STREAM_PATH);
            if (!path) {
                otherPublisherLive = false;
                return false;
            }
            const live = Boolean(path.ready || path.online);
            // While this page is broadcasting the path is ready because of
            // us, so only a publisher we did not start is a reason to block.
            otherPublisherLive = live && !isPublishing;
            return live;
        } catch (err) {
            // The probe is advisory. A failure must not block the broadcast:
            // the server repeats the check and also fails open when its own
            // control-API call fails.
            otherPublisherLive = false;
            console.warn('[Studio] Could not check for an existing publisher:', err);
            return false;
        }
    }

    // ==========================================================================
    // Audio graph
    // ==========================================================================
    // The microphone and the captured system/tab audio are summed into one
    // master GainNode. That node is handed to the ingest client, whose
    // AudioWorklet tap reduces it to interleaved s16le for ffmpeg. Gain stays
    // live for the whole broadcast; the set of sources is fixed at start.

    function buildAudioGraph() {
        teardownAudioGraph();

        const sources = [];
        if (micStream) sources.push({ kind: 'mic', stream: micStream });
        const displayAudio = sharedAudioTrack();
        if (displayAudio) {
            // A re-picked stream can contain an ended audio track. Pass only
            // the chosen live track to Web Audio so it cannot select that one.
            sources.push({ kind: 'display', stream: new MediaStream([displayAudio]) });
        }
        if (!sources.length) return null;

        try {
            // The worklet emits 480-sample frames and ffmpeg reads them as
            // 48 kHz. Letting the context choose 44.1 kHz would make every
            // "10 ms" frame 10.88 ms of real time and drift the audio against
            // the video for the whole broadcast.
            audioContext = new (window.AudioContext || window.webkitAudioContext)({
                sampleRate: 48000,
                // This graph feeds a muted sink, not a local monitor. A
                // 50 ms render buffer tolerates video encode/GC preemption
                // without starving the PCM clock. Worklet packets stay 10 ms.
                latencyHint: 0.05
            });
        } catch (err) {
            try {
                audioContext = new (window.AudioContext || window.webkitAudioContext)();
            } catch (fallbackErr) {
                console.error('[Studio] Could not create AudioContext:', fallbackErr);
                audioContext = null;
                return null;
            }
        }

        if (Math.round(audioContext.sampleRate) !== 48000) {
            console.error(`[Studio] AudioContext runs at ${audioContext.sampleRate} Hz; the PCM tap requires 48000 Hz.`);
            try { audioContext.close(); } catch (err) { /* already closing */ }
            audioContext = null;
            return null;
        }

        masterGainNode = audioContext.createGain();
        masterGainNode.gain.value = 1;

        let connected = 0;
        for (const source of sources) {
            try {
                const node = audioContext.createMediaStreamSource(source.stream);
                const gain = audioContext.createGain();
                node.connect(gain);
                gain.connect(masterGainNode);

                if (source.kind === 'mic') {
                    micSourceNode = node;
                    micGainNode = gain;
                } else {
                    displayAudioSourceNode = node;
                    displayGainNode = gain;
                }
                connected += 1;
            } catch (err) {
                // One bad source must not cost the other.
                console.error(`[Studio] Could not route ${source.kind} audio:`, err);
            }
        }

        if (!connected) {
            teardownAudioGraph();
            return null;
        }

        outgoingAnalyser = audioContext.createAnalyser();
        outgoingAnalyser.fftSize = 1024;
        // Short window: the meter is a live readout, not a spectrum display.
        outgoingAnalyser.smoothingTimeConstant = 0.6;
        levelData = new Uint8Array(outgoingAnalyser.fftSize);
        masterGainNode.connect(outgoingAnalyser);

        // An AnalyserNode with no path to the destination is not guaranteed to
        // be pulled. A zero-gain sink keeps the meter alive without sending the
        // broadcast mix to the speakers (which would feed the mic back).
        meterSink = audioContext.createGain();
        meterSink.gain.value = 0;
        outgoingAnalyser.connect(meterSink);
        meterSink.connect(audioContext.destination);

        applyGainValues(true);
        return masterGainNode;
    }

    function applyGainValues(initial = false) {
        // Start at the exact chosen level. Ramp live changes over a few
        // milliseconds so a mute or slider movement cannot click mid-sample.
        function setLevel(node, checkbox, slider) {
            if (!node) return;
            const level = checkbox && checkbox.checked ? Number(slider.value) / 100 : 0;
            if (initial) node.gain.value = level;
            else node.gain.setTargetAtTime(level, audioContext.currentTime, 0.004);
        }
        setLevel(micGainNode, micCheckbox, micGain);
        setLevel(displayGainNode, systemAudioCheckbox, systemGain);
    }

    function teardownAudioGraph() {
        stopLevelMeter();
        const disconnect = (node) => {
            if (!node) return;
            try { node.disconnect(); } catch (err) { /* already disconnected */ }
        };
        disconnect(micSourceNode);
        disconnect(displayAudioSourceNode);
        disconnect(micGainNode);
        disconnect(displayGainNode);
        disconnect(outgoingAnalyser);
        disconnect(meterSink);
        disconnect(masterGainNode);
        micSourceNode = null;
        displayAudioSourceNode = null;
        micGainNode = null;
        displayGainNode = null;
        outgoingAnalyser = null;
        meterSink = null;
        masterGainNode = null;
        levelData = null;
        if (audioContext) {
            const context = audioContext;
            audioContext = null;
            context.close().catch(() => {});
        }
    }

    // Drives the outgoing level bar from the mixed graph.
    function startLevelMeter() {
        stopLevelMeter();
        let lastPercent = -1;
        const tick = () => {
            if (!outgoingAnalyser || !levelData) return;
            outgoingAnalyser.getByteTimeDomainData(levelData);
            let peak = 0;
            for (let i = 0; i < levelData.length; i += 1) {
                const amplitude = Math.abs(levelData[i] - 128) / 128;
                if (amplitude > peak) peak = amplitude;
            }
            const percent = Math.round(peak * 100);
            if (outgoingLevel && percent !== lastPercent) {
                outgoingLevel.style.width = `${percent}%`;
                lastPercent = percent;
            }
        };
        levelTimer = setInterval(tick, 80);
    }

    function stopLevelMeter() {
        if (levelTimer !== null) {
            clearInterval(levelTimer);
            levelTimer = null;
        }
        if (outgoingLevel) outgoingLevel.style.width = '0%';
    }

    // ==========================================================================
    // Source capture
    // ==========================================================================

    // Builds the full capture constraint set. Every applyConstraints() call
    // must carry all of it: Chrome replaces the whole set, so sending only
    // frameRate makes it forget the width/height cap and fall back to the
    // monitor's native size (a 4K desktop then costs 4x the per-frame
    // downscale and halves the encoder rate).
    function captureConstraints(fps) {
        const size = RESOLUTION_MAP[resolutionSelect ? resolutionSelect.value : '1080'];
        const constraints = {
            frameRate: { ideal: fps, max: fps }
        };
        if (size) {
            constraints.width = { ideal: size.width, max: size.width };
            constraints.height = { ideal: size.height, max: size.height };
        }
        return constraints;
    }

    async function pickSource() {
        if (unsupported) return;
        if (canBroadcast === false) {
            showToast('Broadcasting is unavailable on this server.', 'warning');
            return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
            showToast('This browser cannot capture a screen.', 'error');
            return;
        }

        // Keep the original source if the user cancels an audio re-pick.
        if (pickingSource || pickingSound || isStarting || isPublishing) return;
        pickingSource = true;

        // `ideal` alone is only a REQUEST: a browser is free to ignore it.
        // `max` is the constraint that actually caps, and unlike min/exact it
        // is legal on a display track. Both keys are set so the control is
        // real rather than advisory.
        const requestedFps = Number(framerateSelect ? framerateSelect.value : 60) || 60;
        const videoConstraints = captureConstraints(requestedFps);

        // Chrome reads these audio and surface preferences from the TOP level
        // of DisplayMediaStreamOptions, not from the audio/video constraint
        // dictionaries. Unknown dictionary members are silently ignored. The
        // audio dictionary is what puts the audio controls in the picker:
        //   * Screen pane: "Share system audio" (systemAudio)
        //   * Window pane: "Share system audio" (windowAudio: 'system')
        //   * Tab pane: "Share tab audio" on the tab itself (audio)
        // `audioSelection: 'preferred'` tells Chrome the audio is part of the
        // broadcast, not an afterthought the picker can quietly drop. On
        // Chrome 157, omitting it produced a stream with no audio track even
        // when the picker's audio switch was on, so it stays.
        //
        // The three processing flags are explicit, not cosmetic: with the
        // default `audio: true`, Windows loopback arrives with echo
        // cancellation, noise suppression and automatic gain all enabled.
        // That is speech tuning and it pumps, gates and hollows out music and
        // game audio. Asking for all three off makes Chrome deliver the
        // loopback signal clean (and, usefully, stereo).
        const constraints = {
            video: Object.assign({}, videoConstraints, {
                displaySurface: selectedMode
            }),
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false
            },
            systemAudio: 'include',
            windowAudio: 'system',
            monitorTypeSurfaces: 'include',
            audioSelection: 'preferred',
            surfaceSwitching: 'include',
            selfBrowserSurface: 'exclude'
        };

        let stream;
        try {
            stream = await navigator.mediaDevices.getDisplayMedia(constraints);
        } catch (err) {
            reportCaptureError(err);
            return;
        } finally {
            pickingSource = false;
        }
        if (isStarting || isPublishing || isTearingDown) {
            stream.getTracks().forEach(track => track.stop());
            return;
        }

        const videoTracks = stream.getVideoTracks();
        if (!videoTracks.length) {
            stream.getTracks().forEach((track) => track.stop());
            showToast('No video track was returned by the picker.', 'error');
            return;
        }

        if (displayStream) {
            teardownAudioGraph();
            teardownCapture();
        }
        displayStream = stream;
        soundPickFailed = false;
        previewChoice = null;
        setPreviewCovered(false);
        const videoTrack = videoTracks[0];
        if ('contentHint' in videoTrack) videoTrack.contentHint = currentContentHint();

        // `music` is the browser's promise not to treat this as a voice call.
        // The constraints above already turn the DSP off at the source; the
        // hint keeps any later processing on the same page from switching it
        // back on.
        stream.getAudioTracks().forEach(track => monitorSharedAudio(stream, track));

        // The user can end the share from the browser's own bar without ever
        // touching this page. `ended` is the only signal for that: calling
        // stop() ourselves does not fire it.
        videoTrack.onended = () => {
            if (isTearingDown) return;
            handleCaptureEnded();
        };

        describeSource(videoTrack);
        reportAchievedFrameRate(videoTrack);

        if (preview) {
            preview.srcObject = stream;
            preview.play().catch((err) => {
                console.warn('[Studio] Preview autoplay was blocked:', err);
            });
        }
        if (shell) shell.classList.add('has-source');
        setPreviewCovered((videoTrack.getSettings?.().displaySurface || selectedMode) === 'monitor');

        syncAudioAvailability();
        setStatus('capturing', 'Ready to go live');
        refreshTransport('Ready. Press start when you are.');

        if (await isAlreadyPublishing()) {
            showToast('Another publisher is live. Stop OBS (or whatever is publishing) to broadcast from here.', 'warning');
        }
        refreshTransport();
    }

    // Turns a getDisplayMedia rejection into something actionable. Each name
    // below is a distinct real cause with a distinct user action.
    function reportCaptureError(err) {
        const name = (err && err.name) || '';
        switch (name) {
            case 'NotAllowedError':
                showToast('Screen sharing was cancelled or blocked. Allow it in the site settings, then try again.', 'warning');
                break;
            case 'NotFoundError':
                showToast('No capture source is available on this device.', 'error');
                break;
            case 'NotReadableError':
                showToast('The screen could not be read — it may be locked, or another app is using it exclusively.', 'error');
                break;
            case 'AbortError':
                showToast('The capture was interrupted before it started.', 'warning');
                break;
            case 'InvalidStateError':
                showToast('The page is not allowed to capture. Reload the page and press start again.', 'error');
                break;
            case 'TypeError':
                showToast('The browser rejected the capture constraints (min/exact are not allowed here).', 'error');
                break;
            default:
                console.warn('[Studio] Unexpected capture error:', err);
                showToast(`Could not start the capture: ${(err && err.message) || 'unknown error'}.`, 'error');
        }
    }

    function describeSource(videoTrack) {
        if (!videoTrack) return;
        const settings = typeof videoTrack.getSettings === 'function' ? videoTrack.getSettings() : {};
        const surface = settings.displaySurface;

        const label = surface === 'monitor' ? 'Entire screen'
            : surface === 'window' ? 'Application window'
            : surface === 'browser' ? 'Browser tab'
            : 'Screen source';

        if (sourceInfo) sourceInfo.hidden = false;
        if (sourceInfoText) {
            const dims = settings.width && settings.height ? ` — ${settings.width}×${settings.height}` : '';
            sourceInfoText.textContent = label + dims;
        }
        if (sourceInfoIcon) sourceInfoIcon.className = 'fa-solid fa-circle-check';
        if (sourceInfo) sourceInfo.classList.remove('is-warning');
    }

    function currentContentHint() {
        return contentHintSelect && contentHintSelect.value === 'motion' ? 'motion' : 'detail';
    }

    // The capture track's real settings, read back after a delay: immediately
    // after the picker resolves, getSettings() tends to echo the constraints
    // rather than a settled rate.
    function reportAchievedFrameRate(videoTrack, delayMs = 1200) {
        if (!videoTrack || typeof videoTrack.getSettings !== 'function') return;
        setTimeout(() => {
            if (!displayStream || !displayStream.getVideoTracks().includes(videoTrack)) return;
            const settings = videoTrack.getSettings();
            const achieved = Number(settings.frameRate);
            if (!Number.isFinite(achieved) || achieved <= 0) return;

            const requested = Number(framerateSelect ? framerateSelect.value : 0);
            if (Number.isFinite(requested) && requested > 0 && achieved < requested * 0.9) {
                console.log(`[Studio] Capture is running at ${achieved}fps, below the requested ${requested}fps.`);
                showToast(`This source is only capturing at ${Math.round(achieved)} fps, not the ${requested} fps you asked for. `
                    + 'A busy machine or a mostly-static source is the usual cause — try a lower resolution or frame rate.',
                'warning');
            }
            if (sourceInfoText) {
                const label = sourceInfoText.textContent.split(' — ')[0];
                const dims = settings.width && settings.height ? ` — ${settings.width}×${settings.height}` : '';
                sourceInfoText.textContent = `${label}${dims} @ ${Math.round(achieved)} fps`;
            }
        }, delayMs);
    }

    function updateAudioLabels() {
        if (systemAudioLabel) {
            systemAudioLabel.textContent = soundTrack ? 'Shared sound'
                : selectedMode === 'browser' ? 'Tab audio' : 'System audio';
        }
    }

    function sharedAudioTrack() {
        if (soundTrack?.readyState === 'live') return soundTrack;
        return displayStream?.getAudioTracks().find(track => track.readyState === 'live');
    }

    function monitorSharedAudio(stream, track) {
        if ('contentHint' in track) track.contentHint = 'music';
        track.addEventListener('ended', () => {
            if (displayStream !== stream) return;
            if (track === soundTrack) soundTrack = null;
            syncAudioAvailability();
        }, {once: true});
    }

    // A window may have no audio option. Let the operator grant a separate
    // system/tab sound share without changing the picture sent to viewers.
    async function addSharedSound() {
        if (pickingSound || pickingSource || isStarting || !hasSource()) return;
        const original = displayStream;
        const active = publisher;
        if (isPublishing && !active?.audioEnabled) return;
        pickingSound = true;
        shareSoundBtn.disabled = true;
        refreshTransport();
        let extra;
        try {
            extra = await navigator.mediaDevices.getDisplayMedia({
                video: {displaySurface: 'monitor', frameRate: {max: 1}},
                audio: {echoCancellation: false, noiseSuppression: false, autoGainControl: false},
                systemAudio: 'include', windowAudio: 'system', audioSelection: 'preferred',
                monitorTypeSurfaces: 'include', selfBrowserSurface: 'exclude'
            });
            if (original !== displayStream || !hasSource() || isTearingDown || active !== publisher) return;
            const track = extra.getAudioTracks().find(item => item.readyState === 'live');
            if (!track) {
                soundPickFailed = true;
                return;
            }
            // A live session with microphone audio already has a mixer and
            // relay audio input. Attach the new source without restarting it.
            if (isPublishing) {
                const source = audioContext.createMediaStreamSource(new MediaStream([track]));
                const gain = audioContext.createGain();
                gain.gain.value = 0;
                source.connect(gain);
                gain.connect(masterGainNode);
                displayAudioSourceNode?.disconnect();
                displayGainNode?.disconnect();
                displayAudioSourceNode = source;
                displayGainNode = gain;
            }
            soundTrack?.stop();
            soundTrack = track;
            monitorSharedAudio(original, track);
            systemAudioUserMuted = false;
            syncAudioAvailability();
            applyGainValues();
            showToast('Shared sound connected. Your original picture is unchanged.', 'info');
        } catch (err) {
            if (original === displayStream) reportCaptureError(err);
        } finally {
            // Only the explicitly selected audio track may outlive this picker.
            extra?.getTracks().forEach(track => { if (track !== soundTrack) track.stop(); });
            pickingSound = false;
            shareSoundBtn.disabled = false;
            refreshTransport();
        }
    }

    function syncAudioAvailability() {
        const hasDisplayAudio = Boolean(sharedAudioTrack());
        updateAudioLabels();
        if (systemAudioCheckbox) {
            systemAudioCheckbox.disabled = !hasDisplayAudio;
            if (hasDisplayAudio) {
                // Re-check only when the operator did not mute it deliberately.
                // The automatic mute below must not survive the next pick.
                if (!systemAudioUserMuted) systemAudioCheckbox.checked = true;
            } else {
                systemAudioCheckbox.checked = false;
            }
        }
        if (systemGain) systemGain.disabled = !hasDisplayAudio;
        if (systemGainRow) systemGainRow.style.opacity = hasDisplayAudio ? '1' : '0.45';
        if (audioRecoveryBtn) audioRecoveryBtn.hidden = hasDisplayAudio || !displayStream || firefoxPicker;
        updateAudioPreflight();
        refreshAudioHint();
    }

    function updateAudioPreflight() {
        if (!audioPreflight) return;
        const shared = sharedAudioTrack();
        const tapUnavailable = isPublishing && publisher && !publisher.audioEnabled;
        const missing = !shared;
        audioPreflight.hidden = Boolean(desktopJob) || !hasSource() || (!missing && !tapUnavailable);
        if (audioPreflight.hidden) return;
        shareSoundBtn.hidden = Boolean(tapUnavailable || isStarting || !missing || firefoxPicker);
        desktopSoundBtn.hidden = !missing || !windowsPC || isPublishing || isStarting;
        if (audioRecoveryBtn) audioRecoveryBtn.hidden = !missing || firefoxPicker || isPublishing || isStarting;
        let message;
        if (!missing) message = 'Audio could not start. Stop and restart from this tab to reconnect audio.';
        else if (firefoxPicker) {
            message = 'The browser shared video only.' + (windowsPC
                ? (isPublishing ? ' Stop first, then choose “Broadcast screen + PC sound”.'
                    : ' For PC sound, confirm a whole display in Windows. This replaces the browser selection.')
                : ' You can add a microphone.');
        } else if (tapUnavailable) message = 'Video only. Stop the broadcast to add a sound source.';
        else if (soundPickFailed) message = 'The picker returned video only. Choose Entire Screen and enable Share system audio if available.';
        else message = 'No PC sound selected. You can add audio without changing the picture.';
        if (audioPreflightText.textContent !== message) audioPreflightText.textContent = message;
    }

    function setPreviewCovered(covered) {
        if (!previewToggle || !preview || !previewPaused) return;
        previewToggle.hidden = !hasSource();
        preview.classList.toggle('preview-covered', covered);
        previewPaused.hidden = !covered;
        previewToggle.textContent = covered ? 'Show preview' : 'Hide preview';
    }

    function refreshAudioHint() {
        if (!audioHint) return;
        const hasDisplayAudio = Boolean(sharedAudioTrack());
        // A display track with no audio track means the picker offered the
        // audio control and it was left unticked (or the platform does not
        // support audio for that surface). Say which control to look for
        // instead of making the user guess.
        audioHint.textContent = getPlatformAudioNote(hasDisplayAudio);
    }

    function getPlatformAudioNote(hasDisplayAudio) {
        const mac = /Mac/i.test(navigator.platform || '');
        if (isPublishing && !publisher?.audioEnabled) return 'Video only. No audio is being sent.';
        const mic = Boolean(micCheckbox?.checked && (!isPublishing || micGainNode));
        if (hasDisplayAudio) {
            const source = soundTrack ? 'Shared sound' : selectedMode === 'browser' ? 'Tab audio' : 'System audio';
            if (systemAudioCheckbox && !systemAudioCheckbox.checked) return `${source} is muted.`;
            return mic
                ? `${source} is being captured and mixed with the microphone.`
                : `${source} is being captured. The microphone is off.`;
        }
        if (firefoxPicker || soundPickFailed || isPublishing) {
            return mic ? 'Only microphone audio is selected.' : 'No audio source selected.';
        }
        if (selectedMode === 'browser') {
            return 'This tab was shared without audio. Press "Pick again with audio" below, then '
                + 'leave "Share tab audio" on in the picker.';
        }
        if (selectedMode === 'window') {
            return mac
                ? 'This window was shared without audio. Chrome on macOS may not offer window audio; '
                    + 'share a tab that is playing sound instead, or use a microphone.'
                : 'This window was shared without audio. Press "Pick again with audio" below, then '
                    + 'leave "Share system audio" on in the picker.';
        }
        return mac
            ? 'This screen was shared without audio. Chrome on macOS may not offer whole-system audio; '
                + 'share a tab that is playing sound instead, or use a microphone.'
            : 'This screen was shared without system audio. Press "Pick again with audio" below, then '
                + 'leave "Share system audio" on in the picker.';
    }

    async function handleCaptureEnded() {
        if (isTearingDown || desktopJob) return;
        await stopBroadcast();
        setStatus('idle', 'Stopped');
        refreshTransport('Sharing stopped. Choose a source to broadcast again.');
        showToast('Sharing stopped from the browser.', 'warning');
    }

    // ==========================================================================
    // Encoder dimensions
    // ==========================================================================

    function resolveDimensions() {
        const preset = RESOLUTION_MAP[resolutionSelect ? resolutionSelect.value : '1080'];
        if (preset) return preset;

        // "Match source": the capture's own size, capped at 4K and made even.
        // getSettings() is authoritative once the picker has resolved; the
        // preview's videoWidth is the fallback before metadata settles.
        const track = displayStream && displayStream.getVideoTracks()[0];
        const settings = track && typeof track.getSettings === 'function' ? track.getSettings() : {};
        let width = Number(settings.width) || (preview && preview.videoWidth) || 1920;
        let height = Number(settings.height) || (preview && preview.videoHeight) || 1080;

        const pure = window.StudioIngest && window.StudioIngest._pure;
        if (pure && typeof pure.matchSourceDimensions === 'function') {
            return pure.matchSourceDimensions(width, height, 3840, 2160);
        }

        width = Math.max(2, Math.round(width / 2) * 2);
        height = Math.max(2, Math.round(height / 2) * 2);
        const scale = Math.min(1, 3840 / width, 2160 / height);
        return {
            width: Math.max(2, Math.round((width * scale) / 2) * 2),
            height: Math.max(2, Math.round((height * scale) / 2) * 2)
        };
    }

    // ==========================================================================
    // Broadcast start / stop
    // ==========================================================================

    async function startPublishing() {
        if (canBroadcast === false) {
            throw new Error('Broadcasting is unavailable on this server.');
        }
        if (!hasSource()) {
            throw new Error('Choose a screen, window or tab first.');
        }
        if (!window.StudioIngest || typeof window.StudioIngest.createPublisher !== 'function') {
            throw new Error('The ingest client did not load. Reload the page.');
        }
        // Re-probe at the last moment: the page may have been open for a
        // while, and a publisher can appear between load and click. The
        // server repeats this check; failing here avoids starting an encoder
        // that would only die with an RTSP broken pipe.
        if (await isAlreadyPublishing()) {
            throw new Error('Another publisher is live. Stop OBS (or whatever is publishing) to broadcast from here.');
        }

        if (!hasSource()) return;
        let dims = resolveDimensions();
        const fps = Number(framerateSelect ? framerateSelect.value : 60) || 60;
        const bitrateKbps = Number(bitrateSlider ? bitrateSlider.value : 4000) || 4000;
        // The selected profile is the contract, on the host and on a remote
        // page alike. An old remote-only 720p / 1-1.5 Mbps cap silently
        // overrode the controls, so the operator changed a setting and the
        // stream did not move. Throughput is handled where it can be measured:
        // the publisher lowers only the encoder BITRATE when its POST samples
        // say the uplink cannot carry the selected value. Resolution stays as
        // chosen, and the UI says so for remote pages.
        const audioBitrate = Number(audioBitrateSelect ? audioBitrateSelect.value : 128000) || 128000;
        const cbr = !cbrCheckbox || cbrCheckbox.checked;
        const contentHint = currentContentHint();

        let master = null;
        try {
            master = buildAudioGraph();
        } catch (err) {
            console.warn('[Studio] Audio graph could not be built, continuing video-only:', err);
            master = null;
        }

        let audioInput = null;
        audioIsSilent = true;
        if (master && audioContext) {
            if (audioContext.state === 'suspended') {
                try {
                    await Promise.race([
                        audioContext.resume(),
                        new Promise((resolve) => setTimeout(resolve, AUDIO_RESUME_TIMEOUT_MS))
                    ]);
                } catch (err) { /* checked below */ }
            }
            if (!hasSource()) return;
            if (audioContext.state === 'running') {
                audioInput = master;
                audioIsSilent = false;
            }
        }
        const hadAudioSources = Boolean(master);
        // If the graph exists but the browser will not run it, do NOT hand
        // ffmpeg an audio input: it would wait forever for PCM that never
        // arrives and the whole broadcast would produce no output.
        const tapContext = audioInput ? audioContext : null;

        audioTapFailed = false;

        // "Live" means the relay parsed a frame, not merely that the page
        // created a session. On a remote uplink the first POST can take
        // seconds, and claiming Live before it lands sends the operator to a
        // viewer that still says "Waiting for the stream".
        let relayLiveResolve = () => {};
        const relayLive = new Promise((resolve) => { relayLiveResolve = resolve; });

        let localPublisher = null;
        try {
            localPublisher = window.StudioIngest.createPublisher({
                video: preview,
                relayScaling,
                width: dims.width,
                height: dims.height,
                fps,
                bitrate: bitrateKbps * 1000,
                audioBitrate,
                remote: hostPage === false,
                cbr,
                contentHint,
                audioContext: tapContext,
                audioInput,
                onEvent: (type, detail) => {
                    if (!localPublisher || publisher !== localPublisher) return;
                    if (type === 'error') {
                        handlePublisherError(detail.message || 'The broadcast failed.');
                    } else if (type === 'audio-unavailable') {
                        audioTapFailed = true;
                    } else if (type === 'encoder-recovery') {
                        showToast(detail.slowOutput ? 'Frame rate is low. Switching encoders…' :
                            detail.hardwareAcceleration === 'prefer-software'
                            ? 'Video encoder stopped responding. Trying software encoding…'
                            : 'Trying a different H.264 encoder…', 'info');
                    } else if (type === 'relay-live') {
                        relayLiveResolve(true);
                    }
                }
            });
        } catch (err) {
            teardownAudioGraph();
            throw err;
        }

        publisher = localPublisher;
        try {
            await localPublisher.start();
        } catch (err) {
            if (publisher === localPublisher) publisher = null;
            try { await localPublisher.stop(); } catch (stopErr) { /* already gone */ }
            teardownAudioGraph();
            throw err;
        }

        // An error callback can fire while start() is still resolving. In that
        // case handlePublisherError already tore everything down; claiming Live
        // here would leave the UI describing a broadcast that does not exist.
        if (publisher !== localPublisher || !localPublisher.running) return;

        // The user can end the share from the browser bar during startup. The
        // encoder is already configured, but with no live track it would sit
        // there producing nothing.
        if (!hasSource()) {
            publisher = null;
            try { await localPublisher.stop(); } catch (stopErr) { /* already gone */ }
            teardownAudioGraph();
            throw new Error('The screen capture ended before the broadcast started.');
        }

        isPublishing = true;
        if (localPublisher.fps && localPublisher.fps !== fps) {
            framerateSelect.value = String(localPublisher.fps);
            showToast(`The browser could not encode ${fps} fps. Using ${localPublisher.fps} fps.`, 'warning');
        }
        refreshAudioHint();
        // A monitor that includes Studio can feed the preview back into itself.
        const surface = displayStream.getVideoTracks()[0]?.getSettings?.()?.displaySurface;
        setPreviewCovered(previewChoice ?? ((surface || selectedMode) === 'monitor'));
        otherPublisherLive = false;
        setBusy(false);
        setStatus('connecting', 'Connecting');
        setEncoderControlsLocked(true);
        refreshTransport('Waiting for the relay to receive frames…');
        if (meters) meters.hidden = false;
        startLevelMeter();
        startStatsLoop();

        // Wait for the first accepted frame, but do not fail the broadcast if
        // it takes longer than this window: the pump is still running and the
        // later resolution below turns the badge Live when it arrives.
        // Stop and upload failure must unblock Start immediately, even when
        // the old relay will never acknowledge a frame.
        let timer;
        const cancelled = new Promise(resolve => {
            cancelRelayWait = () => resolve(false);
            timer = setTimeout(cancelRelayWait, 12000);
        });
        const confirmed = await Promise.race([relayLive, cancelled]);
        clearTimeout(timer);
        cancelRelayWait = null;
        if (publisher !== localPublisher || !localPublisher.running) return;
        relayLive.then(() => {
            if (publisher === localPublisher && localPublisher.running) {
                setStatus('live', 'Live');
                refreshTransport();
            }
        });

        let audioNote;
        let kind = 'info';
        if (localPublisher.audioEnabled) {
            audioNote = `, ${Math.round(audioBitrate / 1000)} kbps audio`;
        } else {
            kind = 'warning';
            if (audioTapFailed) {
                audioNote = ' — NO AUDIO (the audio tap could not start)';
            } else if (!hadAudioSources) {
                audioNote = ' — NO AUDIO (no microphone or system audio was captured)';
            } else if (audioIsSilent) {
                audioNote = ' — NO AUDIO (the browser blocked audio; click the page and start again)';
            } else {
                audioNote = ' — NO AUDIO';
            }
        }

        if (confirmed) {
            setStatus('live', 'Live');
            refreshTransport();
            if (localPublisher.audioEnabled || !audioPreflight || audioPreflight.hidden) {
                showToast(`H.264 target ${dims.width}×${dims.height}, ${localPublisher.fps || fps} fps, `
                    + `${bitrateKbps} kbps video${audioNote}.`, kind);
            }
        } else {
            setStatus('connecting', 'Waiting for relay');
            refreshTransport('The relay has not received frames yet. '
                + 'The badge turns Live when the upload catches up.');
            showToast('The relay has not received frames yet. The uplink is slow; '
                + 'the broadcast will go live when the upload catches up.', 'warning');
        }
    }

    async function handlePublisherError(message) {
        if (isTearingDown) return;
        await stopBroadcast({ keepSource: true });
        setStatus('error', 'Failed');
        refreshTransport('Broadcast stopped after an error. Press start to try again.');
        showToast(message, 'error');
    }

    // Reached from Stop, the browser's own "Stop sharing" bar, a publisher
    // error, and pagehide. Idempotent: the first caller wins and later ones
    // return immediately.
    async function stopBroadcast(options) {
        const keepSource = Boolean(options && options.keepSource);
        if (isTearingDown) return;
        isTearingDown = true;
        if (cancelRelayWait) cancelRelayWait();

        try {
            stopStatsLoop();
            stopLevelMeter();

            const active = publisher;
            publisher = null;
            if (active) {
                try {
                    await active.stop({ keepalive: Boolean(options && options.keepalive) });
                } catch (err) {
                    console.warn('[Studio] Publisher stop failed:', err);
                }
            }

            isPublishing = false;
            teardownAudioGraph();
            if (keepSource) {
                stopMicrophone();
            } else {
                teardownCapture();
                updateSourceUi();
            }

            if (meters) meters.hidden = true;
            if (pressureNote) pressureNote.hidden = true;
            setPreviewCovered(false);
            updateAudioPreflight();
            resetMeters();
            setEncoderControlsLocked(false);
            setBusy(false);
        } finally {
            isTearingDown = false;
        }
    }

    // Stops the capture tracks and forgets the streams. The microphone is
    // stopped here too: leaving it live would show a recording indicator after
    // the broadcast ended.
    function teardownCapture() {
        if (cancelMicWait) cancelMicWait();
        soundTrack?.stop();
        soundTrack = null;
        if (displayStream) {
            displayStream.getTracks().forEach((track) => {
                track.onended = null;
                try { track.stop(); } catch (err) { /* already stopped */ }
            });
            displayStream = null;
        }
        stopMicrophone();
    }

    // Release the device independently of the preview and keep the operator's
    // checkbox preference for a retry.
    function stopMicrophone() {
        if (micStream) {
            micStream.getTracks().forEach((track) => {
                try { track.stop(); } catch (err) { /* already stopped */ }
            });
            micStream = null;
        }
    }

    function updateSourceUi() {
        const present = hasSource();
        if (!present) setPreviewCovered(false);
        updateAudioPreflight();
        if (shell) shell.classList.toggle('has-source', present);
        if (!present) {
            if (preview) preview.srcObject = null;
            if (sourceInfo) sourceInfo.hidden = true;
            if (previewEmpty) previewEmpty.hidden = false;
            if (audioRecoveryBtn) audioRecoveryBtn.hidden = true;
        } else if (previewEmpty) {
            previewEmpty.hidden = true;
        }
    }

    // ==========================================================================
    // Statistics
    // ==========================================================================

    function startStatsLoop() {
        stopStatsLoop();
        statsTimer = setInterval(updateStats, STATS_INTERVAL_MS);
        updateStats();
    }

    function stopStatsLoop() {
        if (statsTimer) {
            clearInterval(statsTimer);
            statsTimer = null;
        }
    }

    // Store only numeric values from this fixed list. Never retain publisher
    // objects or configuration. Timestamps are relative to broadcast start.
    function recordSample(s, codecSkipped) {
        appendSample({
            uptimeMs: s.uptimeMs, targetFps: s.targetFps, sourceFps: s.captureFps,
            submittedFps: s.submittedFps, encodedFps: s.fps,
            smoothedOutputAgeMs: s.videoChunks ? s.encodeDelayMs : null,
            inFlight: s.inFlight, encoderQueue: s.encoderQueue, heldFrames: s.heldFrames,
            queuedBytes: s.queuedBytes, pendingAckMs: s.pendingAckMs, uploadBps: s.uploadRate,
            requestedBps: s.requestedBitrate, targetBps: s.targetBitrate,
            bitrateChangesTotal: s.bitrateChanges, lastBitrateChangeMs: s.lastBitrateChangeMs,
            captureSkippedTotal: s.captureSkipped, deadlineSkippedTotal: s.scheduleSkipped,
            encoderSkippedTotal: codecSkipped, uploadSkippedTotal: s.uploadSkipped,
            browserDroppedTotal: s.droppedVideo, relayDroppedTotal: s.serverDropped,
            unchangedTotal: s.unchangedSlots, restartsTotal: s.encoderRestarts, retriesTotal: s.uploadRetries
        });
    }

    function appendSample(counters) {
        const row = Object.values(counters).map(n => Number.isFinite(n) ? Number(n.toFixed(1)) : '').join(',');
        samples.push({at: performance.now(), header: Object.keys(counters).join(','), row});
        trimSamples();
    }

    function desktopDiagnostics(event, settings) {
        // Older helpers used zero even when the relay omitted the counter.
        const drops = 'relayDroppedTotal' in event ? event.relayDroppedTotal
            : event.dropped > 0 ? event.dropped : null;
        const show = (value, unit = '') => Number.isFinite(value) ? value + unit : 'unavailable';
        meterDropped.textContent = Number.isFinite(drops) ? String(drops) : '—';
        if (!diagnostics) return;
        appendSample({
            uptimeMs: event.uptimeMs, intervalMs: event.intervalMs, targetFps: settings.fps,
            sourceFps: null, submittedFps: null, parsedFps: event.parsedFps,
            acknowledgedFps: event.fps, acknowledgedFrames: event.acknowledgedFrames,
            pendingFrames: event.pendingFrames, pendingAckMs: event.pendingAckMs,
            lastAckAgeMs: event.lastAckAgeMs, maxPtsGapMs: event.maxPtsGapMs,
            queuedFrames: event.queued, maxQueueWaitMs: event.maxQueueWaitMs,
            maxAckMs: event.maxAckMs, acknowledgedBps: event.bitrate,
            requestedBps: settings.kbps * 1000, retriesTotal: event.retriesTotal,
            relayDroppedTotal: drops
        });
        const pending = event.pendingAckMs === null ? 'none'
            : show(event.pendingAckMs, ' ms');
        const age = event.lastAckAgeMs === null ? 'none yet' : show(event.lastAckAgeMs, ' ms ago');
        const completed = event.maxAckMs === null ? 'none completed' : show(event.maxAckMs, ' ms');
        diagnostics.hidden = false;
        snapshot.textContent = [
            `Windows FPS · target ${settings.fps} · H.264 read from FFmpeg ${show(event.parsedFps)} · acknowledged ${show(event.fps)}`,
            `Waiting to upload ${show(event.queued)} frames · retries ${show(event.retriesTotal)} · relay drops ${show(drops)}`,
            `Pending upload age ${pending} · video frames in batch ${show(event.pendingFrames)} · last acknowledgement ${age}`,
            `Peaks over last sample (${show(event.intervalMs, ' ms')}) · video timestamp gap ${show(event.maxPtsGapMs, ' ms')} · wait before upload ${show(event.maxQueueWaitMs, ' ms')} · upload through acknowledgement ${completed}`,
            'Capture FPS, encoder submission, encode delay and local drops are unavailable.'
        ].join('\n');
    }

    function trimSamples() {
        const cutoff = performance.now() - 15000;
        while (samples.length > 15 || samples[0]?.at < cutoff) samples.shift();
    }

    copyDiagnostics?.addEventListener('click', async () => {
        trimSamples();
        manualCopy.hidden = true;
        manualCopy.value = '';
        if (!samples.length) {
            copyResult.textContent = 'Waiting for a fresh sample. Try again in a second.';
            return;
        }
        const active = desktopJob || publisher;
        const count = samples.length;
        const report = [samples[0].header, ...samples.map(sample => sample.row)].join('\n');
        try {
            await navigator.clipboard.writeText(report);
            if ((desktopJob || publisher) === active) {
                copyResult.textContent = count === 1 ? 'Copied 1 sample.' : `Copied ${count} samples.`;
            }
        } catch {
            if ((desktopJob || publisher) !== active) return;
            copyResult.textContent = 'Clipboard unavailable. Copy the selected text manually.';
            manualCopy.value = report;
            manualCopy.hidden = false;
            manualCopy.focus();
            manualCopy.select();
        }
    });

    function updateStats() {
        if (!publisher) return;
        let stats;
        try {
            stats = publisher.getStats();
        } catch (err) {
            return;
        }

        if (meterBitrate) meterBitrate.textContent = formatBitrate(stats.bitrate);
        if (meterFps) meterFps.textContent = String(Math.round(stats.fps));
        if (meterResolution) {
            meterResolution.textContent = `${stats.width}×${stats.height}`;
            const scaled = stats.inputWidth && stats.inputWidth !== stats.width;
            meterResolution.title = scaled
                ? `Captured and uploaded at ${stats.inputWidth}×${stats.inputHeight}. The relay scales to ${stats.width}×${stats.height}.`
                : 'Browser encoding resolution';
            if (scaled) meterResolution.textContent += ' (upscaled)';
        }
        if (meterCodec) {
            meterCodec.textContent = stats.config?.hardwareAcceleration === 'prefer-software'
                ? 'H.264 (SW)' : 'H.264';
            meterCodec.title = stats.encoderRestarts
                ? `Encoder recovery attempts: ${stats.encoderRestarts}` : '';
        }

        const dropped = (stats.droppedVideo || 0) + (stats.serverDropped || 0)
            + (stats.encoderSkipped || 0) + (stats.captureSkipped || 0);
        const upload = stats.uploadSkipped || 0;
        const scheduling = stats.scheduleSkipped || 0;
        if (pressureNote) {
            const cause = {
                encoder: 'Video encoding is falling behind.',
                scheduling: 'The browser is missing frame deadlines. Hide the local preview or close busy tabs.',
                upload: 'The upload is backing up. Studio is adapting the bitrate.',
                capture: stats.targetFps > 60 ? 'The screen supplied fewer new frames than requested.'
                    : 'The shared screen is not delivering readable frames.',
                relay: 'The host is dropping late frames.'
            }[stats.bottleneck];
            pressureNote.hidden = !cause;
            if (cause) pressureNote.textContent = `${Math.round(stats.fps)} of ${stats.targetFps} fps. ${cause}`;
        }
        const codecSkipped = (stats.encoderSkipped || 0) - upload - scheduling;
        if (diagnostics && Number.isFinite(stats.submittedFps)) {
            recordSample(stats, codecSkipped);
            diagnostics.hidden = false;
            const source = stats.captureFps == null ? 'unavailable' : stats.captureFps.toFixed(1);
            const ack = stats.pendingAckMs == null ? '—' : `${stats.pendingAckMs} ms`;
            snapshot.textContent = [
                `FPS · source ${source} · submitted ${stats.submittedFps.toFixed(1)} · encoded ${stats.fps.toFixed(1)} · target ${stats.targetFps}`,
                `Smoothed output age ${stats.videoChunks ? stats.encodeDelayMs + ' ms' : '—'} · in flight ${stats.inFlight} · encoder queue ${stats.encoderQueue} · held for rate change ${stats.heldFrames}`,
                `Video target ${formatBitrate(stats.targetBitrate)} of ${formatBitrate(stats.requestedBitrate)} · changes ${stats.bitrateChanges}`,
                `Waiting to upload ${stats.queuedBytes} bytes · pending batch age ${ack} · retries ${stats.uploadRetries}`,
                `Skipped since start · capture ${stats.captureSkipped} · deadlines ${scheduling} · encoder ${codecSkipped} · upload ${upload}`,
                `Dropped since start · browser video ${stats.droppedVideo} · relay video ${stats.serverDropped} · browser audio ${stats.droppedAudio}`,
                `Intervals without a new picture ${stats.unchangedSlots} · encoder restarts ${stats.encoderRestarts}`
            ].join('\n');
        }
        if (meterDropped) {
            meterDropped.textContent = String(dropped);
            meterDropped.title = `${stats.droppedVideo || 0} dropped by the browser, `
                + `${codecSkipped} skipped by the encoder, `
                + `${upload} waiting for upload, ${scheduling} missed deadlines, `
                + `${stats.captureSkipped || 0} missing capture frames, `
                + `${stats.unchangedSlots || 0} intervals without a new picture, `
                + `${stats.serverDropped || 0} dropped by the relay, `
                + `${stats.droppedAudio || 0} audio frames dropped.`;
        }
        if (meterKeyframes) meterKeyframes.textContent = String(stats.keyframes || 0);
    }

    // ==========================================================================
    // Microphone
    // ==========================================================================
    // Requested lazily, on the first broadcast attempt. Processing constraints
    // are OFF: echo cancellation and noise suppression are tuned for a voice
    // call, and on a broadcast mic next to the speakers they pump and gate.

    function releaseMicrophone(message) {
        if (micCheckbox) micCheckbox.checked = false;
        if (micGainRow) micGainRow.style.opacity = '0.45';
        micStream = null;
        refreshAudioHint();
        if (message) showToast(message, 'warning');
    }

    async function requestMicrophone() {
        if (!micCheckbox || !micCheckbox.checked) {
            if (micStream) {
                micStream.getTracks().forEach((track) => track.stop());
                micStream = null;
            }
            return null;
        }
        if (micStream) return micStream;
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return null;

        // The overlay is already up (the Start handler sets it before calling
        // here), so say what the prompt is for. Without this the operator sees
        // the page dim, a spinner, and nothing that says the browser is
        // waiting on THEM.
        if (busy && !busy.hidden) {
            setBusy(true, 'Starting the encoder… Allow microphone access if prompted.');
        }

        const source = displayStream;
        const pending = navigator.mediaDevices.getUserMedia({
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                channelCount: 2,
                sampleRate: 48000
            },
            video: false
        });

        let timer = null;
        let stream = null;
        try {
            stream = await Promise.race([
                pending,
                new Promise((resolve) => {
                    cancelMicWait = () => resolve(null);
                    timer = setTimeout(cancelMicWait, MIC_PERMISSION_TIMEOUT_MS);
                })
            ]);
        } catch (err) {
            if (displayStream !== source || !hasSource()) return null;
            const name = (err && err.name) || '';
            if (name === 'NotAllowedError' || name === 'SecurityError') {
                releaseMicrophone('Microphone permission was denied. The stream will publish without a mic.');
            } else if (name === 'NotFoundError') {
                releaseMicrophone('No microphone was found. Shared PC or tab sound can still be used.');
            } else {
                releaseMicrophone(`The microphone could not be opened: ${(err && err.message) || 'unknown error'}.`);
            }
            return null;
        } finally {
            if (timer) clearTimeout(timer);
            cancelMicWait = null;
            if (busy && !busy.hidden) setBusy(true, 'Starting the encoder…');
        }

        if (!stream) {
            // A prompt that never got an answer must not hold the broadcast
            // hostage: go video-only. If the operator answers late, stop the
            // stream that arrives so a page which already decided to start
            // without a mic does not keep the device open behind their back.
            pending.then((late) => {
                late.getTracks().forEach((track) => track.stop());
            }).catch(() => { /* denied late; nothing to stop */ });
            if (displayStream !== source || !hasSource()) return null;
            releaseMicrophone('Microphone permission was not answered in time. Starting without a microphone; tick Microphone and start again to include audio.');
            return null;
        }

        if (displayStream !== source || !hasSource()) {
            stream.getTracks().forEach(track => track.stop());
            return null;
        }
        micStream = stream;
        return micStream;
    }

    // ==========================================================================
    // UI wiring
    // ==========================================================================

    function initModeSelector() {
        const syncRovingTabindex = () => {
            modeButtons.forEach((button) => {
                button.tabIndex = button.classList.contains('active') ? 0 : -1;
            });
        };

        const selectMode = (button) => {
            if (isPublishing || isStarting) {
                showToast('Stop the broadcast before changing what is shared.', 'info');
                return false;
            }
            selectedMode = button.dataset.mode || 'monitor';
            modeButtons.forEach((other) => {
                const isActive = other === button;
                other.classList.toggle('active', isActive);
                other.setAttribute('aria-checked', String(isActive));
            });
            updateAudioLabels();
            syncRovingTabindex();
            // Re-picking is the only way to change the surface: getDisplayMedia
            // has no way to retarget an existing track.
            if (hasSource()) pickSource();
            return true;
        };

        modeButtons.forEach((button, index) => {
            button.addEventListener('click', () => selectMode(button));

            button.addEventListener('keydown', (event) => {
                if (event.altKey || event.ctrlKey || event.metaKey) return;
                let next = null;
                if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                    next = modeButtons[(index + 1) % modeButtons.length];
                } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                    next = modeButtons[(index - 1 + modeButtons.length) % modeButtons.length];
                } else if (event.key === 'Home') {
                    next = modeButtons[0];
                } else if (event.key === 'End') {
                    next = modeButtons[modeButtons.length - 1];
                }
                if (!next) return;
                event.preventDefault();
                if (selectMode(next)) next.focus();
            });
        });

        syncRovingTabindex();
    }

    function initEncoderControls() {
        if (bitrateSlider) {
            paintSlider(bitrateSlider);
            bitrateSlider.addEventListener('input', () => {
                if (bitrateValue) bitrateValue.textContent = `${bitrateSlider.value} kbps`;
                paintSlider(bitrateSlider);
            });
        }

        if (framerateSelect) {
            framerateSelect.addEventListener('change', () => {
                if (isPublishing) return;
                if (hasSource()) {
                    const track = displayStream.getVideoTracks()[0];
                    const fps = Number(framerateSelect.value) || 60;
                    track.applyConstraints(captureConstraints(fps))
                        .then(() => reportAchievedFrameRate(track))
                        .catch((err) => console.warn('[Studio] Frame rate constraint rejected:', err));
                }
            });
        }

        if (resolutionSelect) {
            resolutionSelect.addEventListener('change', () => {
                updateEncoderHint(isPublishing);
                if (!isPublishing) applyResolution();
            });
        }

        if (contentHintSelect) {
            contentHintSelect.addEventListener('change', () => {
                if (isPublishing) return;
                if (hasSource()) {
                    const track = displayStream.getVideoTracks()[0];
                    if (track && 'contentHint' in track) track.contentHint = currentContentHint();
                }
            });
        }
    }

    // Resolution is a capture constraint, not an encoder parameter. `max` is
    // what makes the control real; an ideal-only constraint is advisory.
    async function applyResolution() {
        if (!displayStream) return;
        const track = displayStream.getVideoTracks()[0];
        if (!track) return;
        const entry = RESOLUTION_MAP[resolutionSelect ? resolutionSelect.value : '1080'];
        try {
            const fps = Number(framerateSelect ? framerateSelect.value : 60) || 60;
            // Match source has no size constraints. Reapply the set to clear
            // any cap left by the previous preset while keeping the FPS cap.
            await track.applyConstraints(captureConstraints(fps));
        } catch (err) {
            console.warn('[Studio] Could not apply the resolution constraint:', err);
            const size = entry ? `${entry.width}×${entry.height}` : 'its native size';
            showToast(`The browser could not change this source to ${size}.`, 'warning');
        }
    }

    function initAudioControls() {
        const bindGain = (slider, valueNode) => {
            if (!slider) return;
            paintSlider(slider);
            slider.addEventListener('input', () => {
                if (valueNode) valueNode.textContent = `${slider.value}%`;
                paintSlider(slider);
                applyGainValues();
            });
        };
        bindGain(micGain, micGainValue);
        bindGain(systemGain, systemGainValue);

        if (micCheckbox) {
            micCheckbox.addEventListener('change', () => {
                if (isPublishing && micCheckbox.checked && !micGainNode) {
                    micCheckbox.checked = false;
                    showToast('Restart the broadcast to add the microphone.', 'info');
                }
                applyGainValues();
                refreshAudioHint();
            });
        }

        if (systemAudioCheckbox) {
            systemAudioCheckbox.addEventListener('change', () => {
                systemAudioUserMuted = !systemAudioCheckbox.checked;
                applyGainValues();
                refreshAudioHint();
            });
        }
    }

    // Media stays in the Windows sender. This connection only carries
    // selected settings, consent state, and measurements from the sender.
    async function startDesktop() {
        if (!windowsPC || desktopBtn.disabled || desktopJob || pickingSource || isTearingDown) return;
        const settings = {
            height: Number(resolutionSelect.value), fps: Number(framerateSelect.value),
            kbps: Number(bitrateSlider.value), audioBitrate: Number(audioBitrateSelect.value),
            cbr: cbrCheckbox.checked
        };
        if (!settings.height) {
            showToast('Select an output resolution before choosing a Windows display.', 'warning');
            resolutionSelect.focus();
            return;
        }
        const job = new AbortController();
        desktopJob = job;
        isStarting = true;
        const pausedText = previewPaused.textContent;
        const previousMic = micCheckbox.checked;
        const controls = [micCheckbox, micGain, systemAudioCheckbox, systemGain, ...modeButtons];
        controls.forEach(control => { control.disabled = true; });
        setEncoderControlsLocked(true);
        setStatus('connecting', 'Confirm in Windows');
        refreshTransport('Choose a display and confirm sharing in Windows.');
        let failed = false;
        try {
            if (await isAlreadyPublishing()) throw new Error('Another publisher is live. Stop it before broadcasting.');
            if (job.signal.aborted) return;
            const response = await fetch('http://127.0.0.1:17321/broadcast', {
                method:'POST', headers:{'Content-Type':'application/json', 'X-Studio-Intent':'desktop'},
                credentials:'omit', redirect:'error', signal:job.signal, body:JSON.stringify(settings)
            });
            if (response.status === 409) throw new Error('Another Windows sharing request is active.');
            if (!response.ok || !response.body) throw new Error('Windows capture is unavailable for this Studio address.');
            const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
            let buffer = '';
            while (!job.signal.aborted) {
                const {value, done} = await reader.read();
                if (done || job.signal.aborted) break;
                buffer += value;
                const lines = buffer.split('\n');
                buffer = lines.pop();
                for (const line of lines) {
                    const event = JSON.parse(line);
                    if (event.type === 'cancelled') return;
                    if (event.type === 'error') throw new Error(event.message);
                    if (event.type === 'preparing') refreshTransport('Preparing Windows speaker capture…');
                    if (event.type === 'approved') {
                        // Preserve samples collected while the first upload is pending.
                        resetMeters();
                        teardownAudioGraph();
                        teardownCapture();
                        updateSourceUi();
                        previewEmpty.hidden = true;
                        previewPaused.hidden = false;
                        previewPaused.textContent = 'Windows capture · Waiting for the relay…';
                        audioHint.textContent = 'Starting speaker capture. The microphone is off.';
                        micCheckbox.checked = false;
                        systemAudioCheckbox.checked = true;
                        systemGainRow.hidden = true;
                        setStatus('connecting', 'Connecting');
                        refreshTransport('Waiting for the first frame…');
                    }
                    if (event.type === 'live') {
                        isStarting = false;
                        isPublishing = true;
                        setStatus('live', 'Live');
                        previewPaused.textContent = 'Sharing the entire display and PC sound. Preview off to save GPU time.';
                        audioHint.textContent = 'Windows speaker audio is being sent. The microphone is off.';
                        meters.hidden = false;
                        meterResolution.textContent = event.width + '×' + event.height;
                        meterResolution.title = 'Windows output resolution';
                        meterCodec.textContent = 'H.264 (NVENC)';
                        meterKeyframes.textContent = '—';
                        meterDropped.textContent = '—';
                        meterDropped.title = 'Frames dropped by the relay when reported';
                        refreshTransport(event.encoder === 'copy' ? 'Live. The relay forwards the GPU output directly.' : 'Live. The relay is re-encoding video.');
                    }
                    if (event.type === 'level') outgoingLevel.style.width = event.percent + '%';
                    if (event.type === 'stats') {
                        meterFps.textContent = String(event.fps);
                        meterFps.title = 'Frames acknowledged per second. Network bursts can temporarily exceed the target.';
                        meterBitrate.textContent = formatBitrate(event.bitrate);
                        desktopDiagnostics(event, settings);
                        pressureNote.hidden = event.queued < settings.fps / 3 && event.fps >= settings.fps * 0.9;
                        pressureNote.textContent = event.fps + ' of ' + settings.fps + ' fps sent. '
                            + event.queued + ' frames waiting for upload.';
                    }
                }
            }
            if (!job.signal.aborted && !isPublishing) throw new Error('Windows capture ended before the first frame.');
        } catch (err) {
            if (!job.signal.aborted) {
                failed = true;
                showToast(err instanceof TypeError
                    ? 'Restart start_host.bat on this Windows PC and allow Studio to connect locally. Windows capture requires NVIDIA graphics.'
                    : err.message, 'error');
            }
        } finally {
            job.abort();
            desktopJob = null;
            isPublishing = isStarting = false;
            controls.forEach(control => { control.disabled = false; });
            micCheckbox.checked = previousMic;
            systemGainRow.hidden = false;
            previewPaused.textContent = pausedText;
            meters.hidden = pressureNote.hidden = true;
            resetMeters();
            stopLevelMeter();
            if (!hasSource()) teardownCapture();
            updateSourceUi();
            syncAudioAvailability();
            setEncoderControlsLocked(false);
            setStatus(failed ? 'error' : 'idle', failed ? 'Failed' : 'Stopped');
            refreshTransport();
        }
    }

    function initTransport() {
        document.getElementById('desktop-source').hidden = !windowsPC;
        desktopBtn.addEventListener('click', startDesktop);
        desktopSoundBtn.addEventListener('click', startDesktop);
        previewToggle?.addEventListener('click', () => {
            previewChoice = previewPaused.hidden;
            setPreviewCovered(previewChoice);
        });
        shareSoundBtn?.addEventListener('click', addSharedSound);
        if (pickSourceBtn) {
            pickSourceBtn.addEventListener('click', () => {
                if (isPublishing || isStarting) {
                    showToast('Stop the broadcast before choosing a different source.', 'warning');
                    return;
                }
                pickSource();
            });
        }

        if (audioRecoveryBtn) {
            audioRecoveryBtn.addEventListener('click', () => {
                if (isPublishing || isStarting) {
                    showToast('Stop the broadcast before choosing a different source.', 'warning');
                    return;
                }
                pickSource();
            });
        }

        if (startBtn) {
            startBtn.addEventListener('click', async () => {
                if (isPublishing || isStarting) return;
                if (canBroadcast !== true) {
                    showToast('Broadcasting is unavailable on this server.', 'warning');
                    return;
                }
                if (!hasSource()) {
                    showToast('Choose a screen, window or tab first.', 'warning');
                    return;
                }
                if (otherPublisherLive) {
                    // The button is disabled in this state, but the flag can
                    // flip between the probe and the click. Re-check in the
                    // background so a stopped OBS unblocks Start without a
                    // reload.
                    showToast('Another publisher is live. Stop OBS (or whatever is publishing) to broadcast from here.', 'warning');
                    isAlreadyPublishing().then(() => refreshTransport());
                    return;
                }

                isStarting = true;
                refreshTransport('Starting the encoder…');
                setBusy(true, 'Starting the encoder…');
                setStatus('connecting', 'Starting');

                try {
                    await requestMicrophone();
                    if (!hasSource()) return;
                    await startPublishing();
                } catch (err) {
                    console.error('[Studio] Failed to start broadcasting:', err);
                    const active = publisher;
                    publisher = null;
                    if (active) {
                        try { await active.stop(); } catch (stopErr) { /* already gone */ }
                    }
                    teardownAudioGraph();
                    stopMicrophone();
                    isPublishing = false;
                    setBusy(false);
                    setStatus('error', 'Failed');
                    setEncoderControlsLocked(false);
                    refreshTransport('Could not start. Check the message and try again.');
                    showToast(describeStartError(err), 'error');
                } finally {
                    isStarting = false;
                    // Unlock controls without overwriting a relay wait or
                    // failure message with the generic Live/Ready note.
                    refreshTransport(transportNote && transportNote.textContent);
                }
            });
        }

        if (stopBtn) {
            stopBtn.addEventListener('click', async () => {
                if (desktopJob) {
                    desktopJob.abort();
                    return;
                }
                if (isTearingDown) return;
                await stopBroadcast();
                setStatus('idle', 'Stopped');
                refreshTransport(stoppedNote());
                showToast('Broadcast stopped.', 'info');
            });
        }

        if (toastClose) {
            toastClose.addEventListener('click', () => {
                if (toast) toast.hidden = true;
            });
        }
    }

    function describeStartError(err) {
        const message = (err && err.message) || String(err);
        if (err && err.name === 'AbortError') {
            return 'The start request timed out. Is the host server still running?';
        }
        if (/WebCodecs|VideoEncoder|OffscreenCanvas/i.test(message)) {
            return 'H.264 is unavailable in this browser. On the Windows host, use “Broadcast screen + PC sound”.';
        }
        if (/host machine|host laptop|host-only/i.test(message)) {
            return 'This server still restricts broadcasting to the host laptop. Update the host and reload.';
        }
        return `Could not start broadcasting: ${message}`;
    }

    // ==========================================================================
    // Unload and visibility
    // ==========================================================================
    // Leaving the page with a live session would leave the relay's ffmpeg
    // publishing into a stream nobody is encoding for. pagehide is used rather
    // than beforeunload because it fires on mobile and bfcache navigations.

    window.addEventListener('pagehide', () => {
        desktopJob?.abort();
        if (cancelRelayWait) cancelRelayWait();
        // Best-effort and synchronous: an await here would not complete during
        // unload. The client's DELETE uses keepalive, and the relay also frees
        // the session when the upload socket closes.
        const active = publisher;
        publisher = null;
        if (active) {
            active.stop({ keepalive: true }).catch(() => {});
        }
        stopStatsLoop();
        stopLevelMeter();
        isPublishing = false;
        isStarting = false;
        teardownCapture();
        teardownAudioGraph();
    });

    window.addEventListener('pageshow', () => {
        if (isPublishing || isStarting) return;
        // pageshow fires after the async access check has often already run. Do
        // not overwrite its verdict with a cheerful "Ready": a page the server
        // refused would then show a Ready badge next to a disabled Start button.
        if (unsupported) {
            setStatus('error', 'Unsupported');
        } else if (canBroadcast === false) {
            setStatus('error', 'Unavailable');
        } else {
            setStatus('idle', 'Ready');
        }
        updateSourceUi();
        setEncoderControlsLocked(false);
        refreshTransport();
    });

    document.addEventListener('visibilitychange', () => {
        if (!isPublishing || document.hidden) return;
        // The encoder is driven by its worker heartbeat while hidden, so the
        // meters may have been showing a throttled page timer. Refresh them
        // as soon as the tab is visible again.
        updateStats();
    });

    // ==========================================================================
    // Initialisation
    // ==========================================================================

    function init() {
        initModeSelector();
        initEncoderControls();
        initAudioControls();
        initTransport();

        if (bitrateValue && bitrateSlider) bitrateValue.textContent = `${bitrateSlider.value} kbps`;
        if (micGainValue && micGain) micGainValue.textContent = `${micGain.value}%`;
        if (systemGainValue && systemGain) systemGainValue.textContent = `${systemGain.value}%`;
        resetMeters();
        setEncoderControlsLocked(false);
        setNotice(DEFAULT_NOTICE);

        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
            unsupported = true;
            setStatus('error', 'Unsupported');
            refreshTransport();
            if (windowsPC) checkBroadcastAccess();
            return;
        }

        if (!window.StudioIngest || typeof window.StudioIngest.createPublisher !== 'function') {
            unsupported = true;
            setStatus('error', 'Unsupported');
            refreshTransport('The ingest client did not load. Reload the page.');
            if (windowsPC) checkBroadcastAccess();
            showToast('The ingest client did not load. Reload the page.', 'error');
            return;
        }

        if (!window.VideoEncoder || !window.VideoFrame || !window.OffscreenCanvas) {
            unsupported = true;
            setStatus('error', 'Unsupported');
            refreshTransport();
            if (windowsPC) checkBroadcastAccess();
            return;
        }

        setStatus('idle', 'Ready');
        refreshTransport();
        checkBroadcastAccess();
    }

    init();
});
