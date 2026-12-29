"""Opt-in real viewer smoke test with local FFmpeg, MediaMTX and Chromium.

python check_loopback_viewer.py /path/to/mediamtx --size 1280x720 --fps 60
Requires Python Playwright and a Chromium executable. All listeners bind to
loopback. ICE-TCP is enabled for this test because Chromium can omit loopback
UDP candidates. External stylesheets and the public STUN service are excluded.
"""
import argparse
from contextlib import contextmanager
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from playwright.sync_api import sync_playwright
from test_stream_host import host, free_port


@contextmanager
def running(*args):
    child = subprocess.Popen(args, stdin=subprocess.DEVNULL)
    try:
        yield child
    finally:
        child.terminate()
        try:
            child.wait(timeout=4)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def run(options):
    api, web, media, rtsp = (free_port() for _ in range(4))
    with tempfile.TemporaryDirectory() as tmp:
        config = Path(tmp) / 'mtx.yml'
        config.write_text(f"""logLevel: warn
api: yes
apiAddress: 127.0.0.1:{api}
rtsp: yes
rtspAddress: 127.0.0.1:{rtsp}
rtspTransports: [tcp]
hls: no
rtmp: no
moq: no
srt: no
webrtc: yes
webrtcAddress: 127.0.0.1:{web}
webrtcLocalUDPAddress: 127.0.0.1:{media}
webrtcLocalTCPAddress: 127.0.0.1:{media}
webrtcIPsFromInterfaces: no
webrtcAdditionalHosts: [127.0.0.1]
paths:
  live:
""")
        with running(options.mediamtx, config) as mtx, host(
                MEDIAMTX_API_PORT=str(api), MEDIAMTX_PORT=str(web)) as port, sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=options.chromium, headless=True,
                                         args=['--autoplay-policy=no-user-gesture-required'])
            page = browser.new_page()
            errors, signals = [], []
            origin = f'http://127.0.0.1:{port}'
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.on('response', lambda r: signals.append(r.status) if r.url.endswith('/whep') else None)
            page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(origin + '/') else r.abort())
            page.route(origin + '/stream-api/turn', lambda r: r.fulfill(json={'iceServers': []}))
            if options.verbose:
                page.on('console', lambda m: print(m.text[:180], flush=True))
            assert mtx.poll() is None
            url = f'rtsp://127.0.0.1:{rtsp}/live'
            # Prepare the motion clip offline so x264 doesn't compete with
            # the browser's software decoder during playback.
            clip = Path(tmp) / 'motion.mkv'
            subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i',
                            f'testsrc2=s={options.size}:r={options.fps}', '-f', 'lavfi', '-i',
                            'anullsrc=r=48000:cl=stereo', '-t', '3', '-c:a', 'libopus', '-c:v',
                            'libx264', '-threads', '2', '-preset', 'ultrafast', '-tune', 'zerolatency',
                            '-b:v', '8M', '-maxrate', '8M', '-bufsize', '8M', '-g', str(options.fps),
                            '-bf', '0', clip], check=True, timeout=90)
            page.goto(origin + '/streaming/', wait_until='domcontentloaded')
            probe = """() => {
                const v = document.getElementById('stream-player');
                const q = v.getVideoPlaybackQuality();
                return [performance.now(), v.videoWidth, v.videoHeight,
                        q.totalVideoFrames, q.droppedVideoFrames, v.currentTime,
                        v.srcObject?.getAudioTracks().length || 0];
            }"""
            for cycle in range(options.cycles):
                signal_start = len(signals)
                start = time.monotonic()
                with running('ffmpeg', '-loglevel', 'error', '-re', '-stream_loop', '-1',
                             '-i', clip, '-c', 'copy', '-f', 'rtsp', '-rtsp_transport', 'tcp', url) as source:
                    page.wait_for_function("""() => {
                        const v = document.getElementById('stream-player');
                        return v.srcObject && v.srcObject !== window.previousStream &&
                            !v.paused && v.currentTime > 0.2 && v.videoWidth > 0;
                    }""", timeout=35000)
                    join = time.monotonic() - start
                    page.evaluate('window.previousStream = document.getElementById("stream-player").srcObject')
                    before = page.evaluate(probe)
                    page.wait_for_timeout(5000)
                    after = page.evaluate(probe)
                    frames = after[3] - before[3]
                    dropped = after[4] - before[4]
                    print(json.dumps(dict(cycle=cycle+1, join_seconds=round(join, 2),
                                          size=after[1:3], frames=frames, dropped=dropped,
                                          presented_fps=round(1000*(frames-dropped)/(after[0]-before[0]), 2),
                                          audio_tracks=after[6], signaling=signals, errors=errors)), flush=True)
                    assert source.poll() is None and not errors
                    assert frames > dropped and after[5] > before[5] and after[6] == 1
                    assert f'{after[1]}x{after[2]}' == options.size and 201 in signals[signal_start:]
                if cycle + 1 < options.cycles:
                    page.wait_for_timeout(6000)
            browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mediamtx')
    parser.add_argument('--chromium', default=shutil.which('chromium'))
    parser.add_argument('--fps', type=int, default=60)
    parser.add_argument('--size', default='1280x720')
    parser.add_argument('--cycles', type=int, default=2)
    parser.add_argument('--verbose', action='store_true')
    run(parser.parse_args())
