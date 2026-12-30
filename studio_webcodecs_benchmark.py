"""Optional offline Studio H.264 benchmark. Requires Node, ffprobe and Python Playwright.

    python -m playwright install chromium
    python studio_webcodecs_benchmark.py
    python studio_webcodecs_benchmark.py --fps 60 120 240 --seconds 3

Use --chromium PATH for an existing Chromium executable. Each rate runs a
capture-only control then Studio's publisher with immediate in-memory replies.
Both use a generated 720p track. No screen, microphone, network or relay service
is needed. GPU acceleration is disabled. This measures neither device capture
nor Internet delivery. Timer jitter and CPU contention can limit the source.

Rows contain counts over elapsedMs. encodeP95Ms measures submission to output.
The snapshot precedes shutdown, so submitted, encoded and posted counts can
differ at the tail. Only posted frames enter the offline parser and decoder.
Skips from Studio can overlap. Compare stages without adding skip counters.
Unsupported browser features or AVC configurations print SKIP. Throughput is
descriptive. Invalid wire data, non-increasing PTS and decode mismatches fail.
"""
import argparse
import base64
import json
from pathlib import Path
import subprocess

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent

RUN = """async ({fps, seconds, control}) => {
    for (const api of ['VideoEncoder', 'VideoFrame', 'MediaStreamTrackGenerator',
                       'MediaStreamTrackProcessor', 'OffscreenCanvas']) {
        if (!window[api]) return {skip: api + ' unavailable'};
    }
    const options = {width: 1280, height: 720, fps, bitrate: 4000000, cbr: true};
    const config = await StudioIngest._pure.chooseEncoderConfig(options);
    if (!config) return {skip: 'H.264 configuration unsupported'};

    const now = () => performance.now();
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const canvas = new OffscreenCanvas(options.width, options.height);
    const ctx = canvas.getContext('2d', {alpha: false});
    // Some browsers advertise AVC but reject the first real keyframe.
    let supported = false;
    const probe = new VideoEncoder({
        output: chunk => { supported = chunk.type === 'key' && chunk.byteLength > 0; },
        error: () => {}
    });
    const sample = new VideoFrame(canvas, {timestamp: 0});
    try {
        probe.configure(config);
        probe.encode(sample, {keyFrame: true});
        await probe.flush();
    } catch (err) {
        if (!['NotSupportedError', 'EncodingError'].includes(err.name)) throw err;
    } finally {
        sample.close();
        if (probe.state !== 'closed') probe.close();
    }
    if (!supported) {
        return {skip: 'H.264 keyframe unavailable'};
    }

    const track = new MediaStreamTrackGenerator({kind: 'video'});
    const writer = track.writable.getWriter();
    const video = document.createElement('video');
    video.srcObject = new MediaStream([track]);
    video.muted = true;
    async function draw(slot) {
        ctx.fillStyle = 'navy';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = 'yellow';
        ctx.fillRect(slot * 7 % 1200, 100, 80, 500);
        ctx.fillText(String(slot), 30, 30);
        const frame = new VideoFrame(canvas, {timestamp: Math.round(now() * 1000)});
        try { await writer.write(frame); } finally { frame.close(); }
    }

    const playing = video.play();
    for (let i = 0; i < 10 && video.readyState < 2; i++) {
        await draw(i);
        await sleep(25);
    }
    await playing;
    let reader, publisher, captured = 0;
    const posts = [], delays = [], errors = [];
    if (control) {
        reader = new MediaStreamTrackProcessor({track, maxBufferSize: 1}).readable.getReader();
        (async () => {
            while (true) {
                const {done, value} = await reader.read();
                if (done) return;
                captured++;
                value.close();
            }
        })().catch(err => errors.push(String(err)));
    } else {
        window.fetch = async (url, init) => {
            if (url === '/stream-api/studio/session') {
                return Response.json({ingestUrl: '/upload', statusUrl: '/status', stopUrl: '/end'});
            }
            if (url === '/upload') {
                posts.push(init.body);
                return new Response('');
            }
            if (url === '/status') return Response.json({state: 'live', videoFrames: posts.length});
            if (init?.method === 'DELETE') return new Response('');
            throw Error('Unexpected local fixture request');
        };
        publisher = StudioIngest.createPublisher({...options, video, onEvent(type, detail) {
            if (type === 'error') errors.push(detail);
        }});
        // Observe the real encoder, including any replacements, without counting probes.
        const pending = new Map();
        const open = publisher._openEncoder.bind(publisher);
        publisher._openEncoder = cfg => {
            open(cfg);
            const encoder = publisher.encoder;
            const encode = encoder.encode.bind(encoder);
            encoder.encode = (frame, opts) => {
                pending.set(frame.timestamp, now());
                encode(frame, opts);
            };
        };
        const output = publisher._onChunk.bind(publisher);
        publisher._onChunk = chunk => {
            if (pending.has(chunk.timestamp)) {
                delays.push(now() - pending.get(chunk.timestamp));
                pending.delete(chunk.timestamp);
            }
            output(chunk);
        };
        await publisher.start();
    }

    const start = now();
    let slot = 0, generated = 0;
    while (now() - start < seconds * 1000 && !errors.length) {
        const current = Math.floor((now() - start) * fps / 1000);
        if (current >= slot) {
            slot = current + 1;
            await draw(slot);
            generated++;
        }
        await sleep(Math.max(0, start + slot * 1000 / fps - now() - 0.5));
    }
    const row = {fps, control, elapsedMs: Math.round(now() - start), generated, captured};
    if (errors.length) throw Error(JSON.stringify(errors));
    if (control) {
        await reader.cancel();
    } else {
        const stats = publisher.getStats();
        delays.sort((a, b) => a - b);
        if (!delays.length || !posts.length) throw Error('No timed output or uploads');
        Object.assign(row, {
            targetFps: stats.targetFps, codec: stats.config.codec,
            captured: stats.captureFps === null ? null : stats.captureFrames,
            submitted: publisher.frameIndex, encoded: stats.videoChunks,
            encodeP95Ms: +delays[Math.ceil(delays.length * 0.95) - 1].toFixed(2),
            encoderSkipped: stats.encoderSkipped, scheduleSkipped: stats.scheduleSkipped,
            uploadSkipped: stats.uploadSkipped, inFlight: stats.inFlight
        });
        const blob = new Blob(posts);
        await publisher.stop();
        row.data = await new Promise((resolve, reject) => {
            const file = new FileReader();
            file.onload = () => resolve(file.result.split(',')[1]);
            file.onerror = () => reject(file.error);
            file.readAsDataURL(blob);
        });
    }
    video.pause();
    track.stop();
    return row;
}"""

PARSE = """
const {createFrameReader, VIDEO} = require('./studio_ingest');
let last = -1, frames = 0;
const reader = createFrameReader((kind, bytes, pts) => {
    if (kind !== VIDEO || !bytes.length || pts <= last) throw Error('Invalid video or PTS');
    last = pts;
    frames++;
    process.stdout.write(bytes);
});
reader.push(require('node:fs').readFileSync(0));
if (!frames || reader.partial) throw Error('Empty or incomplete upload');
console.error(frames);
"""


def validate(row):
    wire = base64.b64decode(row.pop('data'), validate=True)
    parsed = subprocess.run(['node', '-e', PARSE], cwd=ROOT, input=wire,
                            capture_output=True, timeout=20)
    if parsed.returncode:
        raise RuntimeError(parsed.stderr.decode())
    row['parsed'] = int(parsed.stderr)
    decoded = subprocess.run([
        'ffprobe', '-v', 'error', '-count_frames', '-show_entries',
        'stream=nb_read_frames', '-of', 'csv=p=0', '-f', 'h264', '-'
    ], input=parsed.stdout, capture_output=True, timeout=30, check=True)
    if decoded.stderr:
        raise RuntimeError(decoded.stderr.decode())
    row['decoded'] = int(decoded.stdout)
    if row['decoded'] != row['parsed'] or row['parsed'] > row['encoded']:
        raise ValueError(f'Frame count mismatch {row}')


def benchmark(browser, fps, seconds, control):
    page = browser.new_page()
    try:
        # A secure context for WebCodecs, fulfilled entirely by Playwright.
        page.route('**/*', lambda route: route.fulfill(content_type='text/html', body='<html></html>')
                   if route.request.url == 'http://localhost/' else route.abort())
        page.goto('http://localhost/')
        page.add_script_tag(path=str(ROOT / 'studio_ingest_client.js'))
        page.evaluate('args => { (' + RUN + ')(args).then('
                      'row => window.result = row, err => window.result = {error: String(err)}) }',
                      dict(fps=fps, seconds=seconds, control=control))
        page.wait_for_function('() => !!window.result', timeout=30000 + seconds * 1000)
        row = page.evaluate('window.result')
        if 'error' in row:
            raise RuntimeError(row['error'])
        if 'skip' in row:
            print(f"SKIP {fps} fps — {row['skip']}")
            return False
        if not control:
            validate(row)
        print(json.dumps(row), flush=True)
        return True
    finally:
        page.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--fps', nargs='+', type=int, choices=[30, 60, 120, 240], default=[30, 60])
    parser.add_argument('--seconds', type=int, choices=range(1, 6), default=3)
    parser.add_argument('--chromium')
    args = parser.parse_args()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=args.chromium, args=[
            '--disable-gpu', '--disable-accelerated-video-encode', '--disable-background-networking'])
        print('Chromium', browser.version)
        for fps in args.fps:
            if benchmark(browser, fps, args.seconds, True):
                benchmark(browser, fps, args.seconds, False)
        browser.close()


if __name__ == '__main__':
    main()
