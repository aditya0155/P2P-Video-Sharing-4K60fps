'use strict';

const { spawn } = require('node:child_process');
const { defaultFfmpegPath } = require('./studio_ingest');

// One shared encoder per host. The main publisher and the codec bridge are
// independent of its lifetime. Never take a URL or encoder option from a viewer.
function internetRenditionArgs(source) {
    const output = new URL('/live-lite', source);
    return [
        '-nostdin', '-hide_banner', '-loglevel', 'error',
        '-rtsp_transport', 'tcp', '-timeout', '8000000',
        '-analyzeduration', '500000', '-probesize', '2097152',
        '-threads:v', '2', '-filter_threads', '1', '-i', source,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-vf', "scale=w='min(iw,960)':h='min(ih,540)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear",
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
        '-threads:v', '2', '-pix_fmt', 'yuv420p', '-bf', '0',
        '-b:v', '1500k', '-maxrate', '1500k', '-bufsize', '750k',
        '-g', '60', '-sc_threshold', '0', '-force_key_frames', 'expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+1))',
        '-fps_mode', 'passthrough', '-enc_time_base', '1:90000',
        '-c:a', 'libopus', '-ar', '48000', '-ac', '2', '-b:a', '96k',
        '-application', 'lowdelay', '-f', 'rtsp', '-rtsp_transport', 'tcp',
        '-pkt_size', '1120', output.href
    ];
}

function createInternetRendition(readPaths) {
    let child = null;
    let starting = null;
    let retryAfter = 0;
    let closed = false;
    let lastReader = 0;

    async function start() {
        const paths = await readPaths();
        const live = paths?.find(item => item?.name === 'live');
        if (closed || !(live?.ready || live?.online)) return false;
        const codecs = [live.tracks, live.tracks2].flat().map(track =>
            typeof track === 'string' ? track : track?.codec);
        if (!codecs.some(codec => /^h264$/i.test(codec))) return false;
        if (paths.some(item => item?.name === 'live-lite' && (item.ready || item.online))) return true;

        const source = process.env.STUDIO_RTSP_URL || 'rtsp://127.0.0.1:8554/live';
        const worker = spawn(defaultFfmpegPath(), internetRenditionArgs(source), {
            windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']
        });
        child = worker;
        let error = '';
        worker.stderr.on('data', chunk => { error = (error + chunk).slice(-512); });
        worker.on('error', err => { error = err.message; });

        const started = performance.now();
        lastReader = started;
        let lastProgress = started;
        let bytes = 0;
        let checking = false;
        const monitor = setInterval(async () => {
            if (checking || child !== worker) return;
            checking = true;
            const items = await readPaths();
            checking = false;
            if (child !== worker || closed) return;
            const now = performance.now();
            const lite = items?.find(item => item?.name === 'live-lite');
            if (lite?.readers?.length) lastReader = now;
            if (lite?.bytesReceived > bytes || (lite?.ready && !Number.isFinite(lite.bytesReceived))) {
                bytes = lite.bytesReceived ?? 0;
                lastProgress = now;
            }
            // A viewer can still be finishing ICE after the encoder starts.
            // Require several missing polls before declaring a stuck worker.
            if (now - lastReader > 45000 || now - lastProgress > 20000) worker.kill();
        }, 5000);
        monitor.unref();
        worker.once('close', code => {
            clearInterval(monitor);
            if (child !== worker) return;
            child = null;
            if (code !== 0 && !closed && !worker.killed) {
                retryAfter = performance.now() + 30000;
                console.warn('[Internet rendition] Encoder ended:', error.trim() || code);
            }
        });
        return true;
    }

    return {
        request() {
            if (closed || performance.now() < retryAfter) return false;
            if (child) return !child.killed;
            if (!starting) {
                starting = start().finally(() => { starting = null; });
            }
            return starting;
        },
        joining() {
            if (child) lastReader = performance.now();
        },
        close() {
            closed = true;
            if (child) child.kill();
        }
    };
}

module.exports = { createInternetRendition, internetRenditionArgs };
