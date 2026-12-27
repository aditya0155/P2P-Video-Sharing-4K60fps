"""Real H.264 + PCM ingest via the Studio HTTP API, FFmpeg and local MediaMTX.

RYDIUS_TEST_MEDIAMTX=/path/to/mediamtx RYDIUS_TEST_FFMPEG=/path/to/ffmpeg \
    python -m unittest -v check_studio_relay
"""
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import time
import unittest

from test_stream_host import free_port, host, request


class Relay(unittest.TestCase):
    def test_video_and_audio_reach_the_same_publisher(self):
        mtx = os.environ.get('RYDIUS_TEST_MEDIAMTX')
        ffmpeg = os.environ.get('RYDIUS_TEST_FFMPEG')
        if not (mtx and ffmpeg):
            self.skipTest('set RYDIUS_TEST_MEDIAMTX and RYDIUS_TEST_FFMPEG')
        api, rtsp = free_port(), free_port()
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / 'mtx.yml'
            config.write_text(f"""logLevel: warn
api: yes
apiAddress: 127.0.0.1:{api}
rtspAddress: 127.0.0.1:{rtsp}
rtspTransports: [tcp]
rtmp: no
hls: no
webrtc: no
moq: no
srt: no
paths:
  live:
""")
            child = subprocess.Popen([mtx, config], stdin=subprocess.DEVNULL)
            try:
                with host(STUDIO_FFMPEG=ffmpeg, MEDIAMTX_API_PORT=str(api),
                          STUDIO_RTSP_URL=f'rtsp://127.0.0.1:{rtsp}/live') as port:
                    self.publish(port, api, ffmpeg)
            finally:
                child.terminate()
                try:
                    child.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()

    def publish(self, port, api, ffmpeg):
        video = subprocess.check_output([
            ffmpeg, '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25',
            '-frames:v', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
            '-f', 'h264', '-'], timeout=15)
        pcm = bytes(48000 * 4 // 25)
        body = json.dumps(dict(width=320, height=180, fps=25, bitrate=500000, audio=True))
        code, _, reply = request(port, '/stream-api/studio/session',
                                 {'Content-Type': 'application/json'}, 'POST', body)
        self.assertEqual(code, 201)
        session = json.loads(reply)
        try:
            start = time.monotonic()
            for i in range(300):
                pts = (i + 1) * 40000
                batch = (struct.pack('>BIQ', 1, len(video), pts) + video
                         + struct.pack('>BIQ', 2, len(pcm), pts) + pcm)
                code, _, result = request(port, session['ingestUrl'],
                                          {'Content-Type': 'application/octet-stream'}, 'POST', batch)
                self.assertEqual(code, 200, result)
                self.assertEqual(json.loads(result)['frames'], 2)
                if i % 5 == 4:
                    paths = json.loads(request(api, '/v3/paths/list')[2])['items']
                    if any(p['name'] == 'live' and p['ready']
                           and {'H264', 'Opus'}.issubset(p['tracks']) and p['bytesReceived'] > 0
                           for p in paths):
                        return
                time.sleep(max(0, start + (i + 1) / 25 - time.monotonic()))
            self.fail('MediaMTX did not receive a live H264/Opus stream')
        finally:
            stop = session['stopUrl'] + '?token=' + session['token']
            self.assertEqual(request(port, stop, method='DELETE')[0], 200)
