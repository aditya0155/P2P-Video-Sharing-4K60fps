"""Loopback Studio UI -> Node -> FFmpeg -> MediaMTX -> WHEP decode.

Requires Playwright, aiortc, Chromium, FFmpeg, Node and MediaMTX 1.21.1.
TEST_MEDIAMTX=/path/to/mediamtx python e2e_studio_synthetic.py --height 2160
Does not request real devices. The receiver is independent of the browser.
"""
import argparse
import asyncio
import json
import os
from pathlib import Path
import shutil
import socket
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parent

SOURCE = """height => {
    const canvas = document.createElement('canvas');
    canvas.height = height;
    canvas.width = height * 16 / 9;
    const ctx = canvas.getContext('2d');
    function draw() {
        ctx.fillStyle = 'navy';
        ctx.fillRect(0, 0, canvas.width, height);
        ctx.fillStyle = 'yellow';
        ctx.fillRect(performance.now() % canvas.width, 0, 100, height);
        requestAnimationFrame(draw);
    }
    draw();
    navigator.mediaDevices.getDisplayMedia = async () => {
        const stream = canvas.captureStream(60);
        const audio = new AudioContext({sampleRate:48000});
        const out = audio.createMediaStreamDestination();
        const osc = audio.createOscillator();
        osc.connect(out);
        osc.start();
        stream.addTrack(out.stream.getAudioTracks()[0]);
        window.synthetic = {audio, osc, stream};
        return stream;
    };
    navigator.mediaDevices.getUserMedia = async () => {throw Error('no devices')};
    const create = StudioIngest.createPublisher;
    StudioIngest.createPublisher = opts => window.publisher = create(opts);
}"""


def free_port(kind=socket.SOCK_STREAM):
    with socket.socket(type=kind) as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


async def measure(track, seconds):
    times = []
    pts = []
    start = time.monotonic()
    while time.monotonic() - start < seconds or len(times) < 2:
        frame = await asyncio.wait_for(track.recv(), 6)
        times.append(time.monotonic())
        pts.append(frame.time)
    gaps = sorted((b - a) * 1000 for a, b in zip(times, times[1:]))
    result = dict(count=len(times), first_ms=round((times[0] - start) * 1000),
                  p95_ms=round(gaps[int(len(gaps) * .95)], 2),
                  max_ms=round(gaps[-1], 2), media_seconds=round(pts[-1] - pts[0], 3))
    if track.kind == 'video':
        result.update(height=frame.height, fps=round(len(gaps) / (times[-1] - times[0]), 2))
    return track.kind, result


async def exercise(origin, height, seconds):
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            executable_path=os.getenv('TEST_CHROME') or shutil.which('chromium'),
            args=['--autoplay-policy=no-user-gesture-required'])
        page = await browser.new_page()
        await page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(origin + '/')
                         else r.abort())
        page.on('pageerror', lambda err: print('page error', err))
        page.on('console', lambda msg: print(msg.text, flush=True) if '[Studio]' in msg.text else None)
        await page.goto(origin + '/streaming/studio')
        await page.evaluate(SOURCE, height)
        if await page.is_checked('#chk-mic'):
            await page.click('label[for=chk-mic]')
        await page.select_option('#sel-resolution', str(height))
        await page.select_option('#sel-framerate', '60')
        await page.locator('#rng-bitrate').fill('20000' if height == 2160 else '4000')
        await page.click('#btn-pick-source')
        start = time.monotonic()
        await page.click('#btn-start')
        await page.wait_for_selector('#studio-status[data-state=live]', timeout=20000)
        pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        try:
            for kind in ('audio', 'video'):
                pc.addTransceiver(kind, direction='recvonly')
            await pc.setLocalDescription(await pc.createOffer())
            offer = Request(origin + '/stream-api/live/whep', data=pc.localDescription.sdp.encode(),
                            headers={'Content-Type': 'application/sdp'})
            # Relay acknowledgement precedes FFmpeg publishing to RTSP.
            for attempt in range(80):
                try:
                    with urlopen(offer, timeout=8) as response:
                        answer = response.read().decode()
                    break
                except HTTPError as err:
                    if err.code != 404 or attempt == 79:
                        raise
                    await asyncio.sleep(0.25)
            whep_ms = round((time.monotonic() - start) * 1000)
            await pc.setRemoteDescription(RTCSessionDescription(answer, 'answer'))
            samples = dict(await asyncio.gather(*(measure(r.track, seconds) for r in pc.getReceivers())))
            samples['start_to_whep_ms'] = whep_ms
            # The UI consumes getStats() deltas itself. Use cumulative totals.
            sender = await page.evaluate('publisher.getStats()')
            sender['fps'] = round(sender['videoChunks'] * 1000 / sender['uptimeMs'], 2)
            samples['sender'] = sender
            print(json.dumps(samples, indent=2))
            assert samples['video']['height'] == height and samples['audio']['count'] > 1
        finally:
            await pc.close()
            await page.click('#btn-stop', timeout=5000)
            await page.wait_for_selector('#studio-status[data-state=idle]', timeout=5000)
            assert await page.evaluate("synthetic.stream.getTracks().every(t => t.readyState === 'ended')")
            await browser.close()


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--height', type=int, default=720, choices=[720, 1080, 1440, 2160])
    parser.add_argument('--seconds', type=int, default=8)
    args = parser.parse_args()
    api, rtsp, whep, port = [free_port() for _ in range(4)]
    ice = free_port(socket.SOCK_DGRAM)
    with tempfile.TemporaryDirectory() as temp:
        config = Path(temp) / 'test.yml'
        config.write_text(f"""api: yes
apiAddress: 127.0.0.1:{api}
rtspAddress: 127.0.0.1:{rtsp}
rtspTransports: [tcp]
rtmp: no
hls: no
srt: no
moq: no
webrtcAddress: 127.0.0.1:{whep}
webrtcLocalUDPAddress: 127.0.0.1:{ice}
webrtcAdditionalHosts: [127.0.0.1]
paths:
  live:
""")
        env = dict(os.environ, MEDIAMTX_API_PORT=str(api), MEDIAMTX_PORT=str(whep),
                   STUDIO_RTSP_URL=f'rtsp://127.0.0.1:{rtsp}/live', PORT=str(port),
                   STUDIO_FFMPEG=os.getenv('TEST_FFMPEG', 'ffmpeg'))
        procs = []
        try:
            for command in ([os.getenv('TEST_MEDIAMTX', 'mediamtx'), str(config)],
                            ['node', str(ROOT / 'server.js')]):
                procs.append(await asyncio.create_subprocess_exec(*command, cwd=temp, env=env))
            await asyncio.wait_for(exercise(f'http://127.0.0.1:{port}', args.height, args.seconds),
                                   timeout=args.seconds + 70)
        finally:
            for proc in reversed(procs):
                if proc.returncode is None:
                    proc.terminate()
                    try:
                        await asyncio.wait_for(proc.wait(), 4)
                    except asyncio.TimeoutError:
                        proc.kill()
                        await proc.wait()


if __name__ == '__main__':
    asyncio.run(main())
