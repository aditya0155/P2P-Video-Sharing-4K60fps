"""Loopback Studio UI -> Node -> FFmpeg -> MediaMTX -> WHEP decode.

Requires Playwright, aiortc, Chromium, FFmpeg, Node and MediaMTX 1.21.1.
TEST_MEDIAMTX=/path/to/mediamtx python e2e_studio_synthetic.py --height 2160
Does not request real devices. The receiver is independent of the browser.
"""
import argparse
import http.client
import re
import struct
import subprocess
import asyncio
import json
import math
import os
from pathlib import Path
import shutil
import socket
import statistics
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parent

SOURCE = """([height, sync]) => {
    const canvas = document.createElement('canvas');
    canvas.height = height;
    canvas.width = height * 16 / 9;
    const ctx = canvas.getContext('2d');
    function draw() {
        ctx.fillStyle = 'navy';
        ctx.fillRect(0, 0, canvas.width, height);
        ctx.fillStyle = 'yellow';
        ctx.fillRect(performance.now() % canvas.width, 0, 100, height);
        if (sync && window.synthetic) {
            // One visual level and tone per second. Encode the marker ID
            // on both tracks so a missed frame cannot shift later matches.
            const id = window.synthetic.marker;
            for (let k = 0; k < 2; k++) {
                const y = 20 + 30 * ((id >> (3*k)) & 7);
                ctx.fillStyle = 'rgb(' + y + ',' + y + ',' + y + ')';
                ctx.fillRect(128*k, 0, 128, 128);
            }
        }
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
        window.synthetic = {audio, osc, stream, canvas, marker:0};
        if (sync) {
            osc.frequency.value = 300;
            window.beginMarkers = () => setInterval(() => {
                const id = ++window.synthetic.marker;
                osc.frequency.value = 300 + 150 * id;
            }, 1000);
        }
        return stream;
    };
    navigator.mediaDevices.getUserMedia = async () => {throw Error('no devices')};
    const create = StudioIngest.createPublisher;
    StudioIngest.createPublisher = opts => {
        const pub = window.publisher = create(opts);
        const output = pub._onChunk.bind(pub);
        window.encodeTimes = [];
        window.encodePts = [];
        pub._onChunk = chunk => {
            encodeTimes.push(performance.now());
            encodePts.push(chunk.timestamp / 1000);
            output(chunk);
        };
        return pub;
    };
}"""


def free_port(kind=socket.SOCK_STREAM):
    with socket.socket(type=kind) as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def intervals(times_ms):
    gaps = sorted(b - a for a, b in zip(times_ms, times_ms[1:]))
    if not gaps:
        return {}
    result = {f"p{p}_ms": round(gaps[math.ceil(len(gaps) * p / 100) - 1], 2)
              for p in (50, 95, 99)}
    result.update(max_ms=round(gaps[-1], 2), over_50=sum(g > 50 for g in gaps),
                  over_100=sum(g > 100 for g in gaps), over_250=sum(g > 250 for g in gaps))
    return result


def marker_id(frame, kind):
    # Read two luma samples, avoiding a full RGB conversion at 4K. Opus
    # decodes to stereo packed signed 16-bit samples in aiortc.
    if kind == 'video':
        plane = frame.planes[0]
        value = 0
        for k in range(2):
            level = memoryview(plane)[64 * plane.line_size + 64 + 128*k]
            intensity = level if frame.color_range == 2 else (level - 16) * 255 / 219
            digit = round((intensity - 20) / 30)
            if not 0 <= digit <= 7:
                return None
            value += digit << (3*k)
        return value
    assert frame.format.name == 's16' and len(frame.layout.channels) == 2
    channel = memoryview(frame.planes[0]).cast('h')[:frame.samples*2:2]
    if max(channel) < 200:
        return None
    crossings = sum(a <= 0 < b for a, b in zip(channel, channel[1:]))
    return round((crossings * frame.sample_rate / frame.samples - 300) / 150)


def marker_skew(samples):
    video, audio = (samples[k]['markers'] for k in ('video', 'audio'))
    delays = [round(video[i] - audio[i], 1) for i in sorted(video.keys() & audio.keys())]
    # Receiver callback timing includes decode and browser/source scheduling.
    # This does not measure the physical display or speaker.
    return dict(video_minus_audio_ms=delays, matched=len(delays),
                median_ms=statistics.median(delays) if delays else None,
                span_ms=round(max(delays)-min(delays), 1) if delays else None,
                max_abs_ms=max(map(abs, delays), default=None))


async def measure(track, seconds, sync=False):
    markers = {}
    previous = None
    consecutive = 0
    times = []
    pts = []
    start = time.monotonic()
    while time.monotonic() - start < seconds or len(times) < 2:
        try:
            frame = await asyncio.wait_for(track.recv(), 6)
        except asyncio.TimeoutError:
            return track.kind, dict(count=len(times), timeout=True)
        times.append(time.monotonic())
        pts.append(frame.time)
        if sync:
            current = marker_id(frame, track.kind)
            consecutive = consecutive + 1 if current == previous else 1
            previous = current
            # A codec transient may mimic a higher frequency for a packet.
            # Require stable evidence and reject IDs before the source could
            # have emitted them. Leave 100 ms for the browser-to-Python call.
            required = 5 if track.kind == 'audio' else 2
            if current is not None and current > 0 and consecutive == required:
                onset = times[-required] - start
                if onset >= current - 0.1 and current > max(markers, default=0):
                    markers[current] = round(onset * 1000, 1)
    result = dict(count=len(times), first_ms=round((times[0] - start) * 1000),
                  delivery=intervals([t * 1000 for t in times]),
                  pts=intervals([p * 1000 for p in pts]),
                  media_seconds=round(pts[-1] - pts[0], 3))
    if sync:
        result['markers'] = markers
    if track.kind == 'video':
        result.update(height=frame.height, fps=round((len(times)-1) / (times[-1] - times[0]), 2))
    return track.kind, result


async def connect_receiver(origin, pc):
    for kind in ('audio', 'video'):
        pc.addTransceiver(kind, direction='recvonly')
    await pc.setLocalDescription(await pc.createOffer())
    offer = Request(origin + '/stream-api/live/whep', data=pc.localDescription.sdp.encode(),
                    headers={'Content-Type': 'application/sdp'})
    # Keep sending media during signaling, including on a cold RTSP start.
    def post():
        with urlopen(offer, timeout=8) as response:
            return response.read().decode()

    for attempt in range(80):
        try:
            answer = await asyncio.to_thread(post)
            break
        except HTTPError as err:
            if err.code != 404 or attempt == 79:
                raise
            await asyncio.sleep(.25)
    await pc.setRemoteDescription(RTCSessionDescription(answer, 'answer'))


def make_gop(height):
    """One second of self-contained 60 Hz H.264 with AUD boundaries."""
    raw = subprocess.check_output([
        os.getenv('TEST_FFMPEG', 'ffmpeg'), '-loglevel', 'error', '-f', 'lavfi', '-i',
        f'testsrc2=size={height*16//9}x{height}:rate=60', '-frames:v', '60',
        '-c:v', 'libx264', '-tune', 'zerolatency', '-preset', 'ultrafast',
        '-pix_fmt', 'yuv420p', '-b:v', '12M', '-maxrate', '15M', '-bufsize', '15M',
        '-x264-params', 'aud=1:scenecut=0:keyint=60', '-f', 'h264', 'pipe:1'
    ], timeout=60)
    indices = [m.start() for m in re.finditer(b'\x00\x00\x00\x01\x09', raw)]
    assert len(indices) == 60 and indices[0] == 0
    indices.append(len(raw))
    return [raw[a:b] for a, b in zip(indices, indices[1:])]


async def replay(port, height, seconds, batch_frames, stall_ms):
    gop = await asyncio.to_thread(make_gop, height)
    origin = f'http://127.0.0.1:{port}'
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=6)

    def request(method, url, data=None):
        connection.request(method, url, data, {'Content-Type': 'application/octet-stream'})
        response = connection.getresponse()
        result = json.loads(response.read())
        if response.status >= 400:
            raise RuntimeError(result.get('error', response.status))
        return result

    config = dict(width=height*16//9, height=height, fps=60, bitrate=12000000,
                  remote=batch_frames > 2, audio=True)
    session = await asyncio.to_thread(request, 'POST', '/stream-api/studio/session',
                                      json.dumps(config).encode())
    pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    receiver = asyncio.create_task(connect_receiver(origin, pc))
    start = time.monotonic()
    reads = None
    pcm = b''.join(struct.pack('<hh', *([round(4000*math.sin(2*math.pi*i/48))]*2))
                   for i in range(800))
    times = []
    index = 0
    next_stall = 4
    stalls = 0
    try:
        while time.monotonic() - start < seconds + 25:
            if receiver.done() and reads is None:
                await receiver
                reads = asyncio.gather(*(measure(r.track, seconds) for r in pc.getReceivers()))
            if reads is not None and reads.done():
                break
            data = bytearray()
            for _ in range(batch_frames):
                stamp = round(index * 1e6 / 60) + 1
                for kind, payload in ((1, gop[index % 60]), (2, pcm)):
                    data.extend(struct.pack('>BIQ', kind, len(payload), stamp))
                    data.extend(payload)
                index += 1
            await asyncio.sleep(max(0, start + index / 60 - time.monotonic()))
            # Model a tunnel holding a POST while capture continues. Keep
            # the original PTS and send the accumulated batches after release.
            if stall_ms and index / 60 >= next_stall:
                await asyncio.sleep(stall_ms / 1000)
                next_stall += 6
                stalls += 1
            times.append(time.monotonic() * 1000)
            await asyncio.to_thread(request, 'POST', session['ingestUrl'], data)
        assert reads is not None and reads.done(), "receiver did not finish"
        result = dict(await reads)
        status = await asyncio.to_thread(request, 'GET', session['statusUrl'])
        result['relay'] = {key:status[key] for key in ('videoEncoder', 'receivedVideo', 'queuedVideo',
                            'droppedVideo', 'droppedAudio', 'resyncs', 'jitterUs')}
        result.update(stalls=stalls, stall_ms=stall_ms)
        result.update(input_mbps=round(sum(map(len, gop))*8/1e6, 2),
                      batch_frames=batch_frames, batch_intervals=intervals(times))
        result['rtp'] = {r.kind:dict(received=r.packetsReceived, lost=r.packetsLost)
                         for r in (await pc.getStats()).values() if r.type == 'inbound-rtp'}
        print(json.dumps(result, indent=2))
        assert result['video'].get('height') == height and not result['audio'].get('timeout')
    finally:
        if not receiver.done():
            receiver.cancel()
        if reads is not None and not reads.done():
            reads.cancel()
        await pc.close()
        await asyncio.to_thread(request, 'DELETE', session['stopUrl']+'?token='+session['token'])
        connection.close()


async def exercise(origin, height, seconds, faults, sync, disrupt):
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            executable_path=os.getenv('TEST_CHROME') or shutil.which('chromium'),
            args=['--autoplay-policy=no-user-gesture-required'])
        page = await browser.new_page()
        await page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(origin + '/')
                         else r.abort())
        injected = set()
        if faults:
            async def interrupt(route):
                sequence = route.request.url.partition('&batch=')[-1]
                if sequence not in ('4','12','20','28') or sequence in injected:
                    await route.continue_()
                    return
                injected.add(sequence)
                if sequence == '28':
                    # A black-holed POST, never handed to the server.
                    return
                if sequence in ('12','20'):
                    # The server has already consumed the body. Lose only the ACK.
                    response = await route.fetch()
                    assert response.ok
                    if sequence == '20':
                        # Leave the response indefinitely pending. A separate
                        # status poll must unblock the next batch.
                        return
                await route.abort('connectionreset')
            await page.route(origin + '/stream-api/studio/ingest/**', interrupt)
        page.on('pageerror', lambda err: print('page error', err))
        page.on('console', lambda msg: print(msg.text, flush=True) if '[Studio]' in msg.text else None)
        await page.goto(origin + '/streaming/studio')
        await page.evaluate(SOURCE, [height, sync])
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
            await connect_receiver(origin, pc)
            whep_ms = round((time.monotonic() - start) * 1000)
            if disrupt:
                # Exercise the actual capture path at a different aspect
                # ratio, then restore native frames and silence only the
                # original codec's output callbacks.
                await page.evaluate("""() => {
                    const {canvas} = synthetic;
                    const width = canvas.width;
                    const pub = publisher;
                    window.recovery = {initialCanvas: !!pub.canvas};
                    setTimeout(() => { canvas.width = width / 2; }, 1000);
                    setTimeout(() => {
                        recovery.scaled = !!pub.canvas;
                        recovery.directBefore = pub.directFrames;
                        canvas.width = width;
                    }, 2500);
                    setTimeout(() => {
                        recovery.directAfter = pub.directFrames;
                        const original = pub.encoder;
                        const output = pub._onChunk.bind(pub);
                        pub._onChunk = chunk => {
                            if (pub.encoder === original) return;
                            if (!recovery.first) recovery.first = chunk.type;
                            output(chunk);
                        };
                    }, 4000);
                }""")
            if sync:
                await page.evaluate('beginMarkers()')
            samples = dict(await asyncio.gather(*(measure(r.track, seconds, sync) for r in pc.getReceivers())))
            if sync:
                samples['skew'] = marker_skew(samples)
                assert samples['skew']['matched'] >= 3, samples
            samples['start_to_whep_ms'] = whep_ms
            # The UI consumes getStats() deltas itself. Use cumulative totals.
            sender = await page.evaluate('publisher.getStats()')
            # Distinguish a starved Web Audio clock from upload loss. The
            # context starts before the first captured picture.
            sender['audioClockMs'], sender['baseLatencyMs'] = await page.evaluate('''[
                publisher.audioContext.currentTime * 1000 - publisher.audioOriginUs / 1000,
                publisher.audioContext.baseLatency * 1000
            ]''')
            sender['audioClockLagMs'] = round(sender['uptimeMs'] - sender['audioClockMs'], 2)
            sender['fps'] = round(sender['videoChunks'] * 1000 / sender['uptimeMs'], 2)
            wall, media = await page.evaluate('[encodeTimes, encodePts]')
            sender.update(delivery=intervals(wall), pts=intervals(media))
            if faults:
                assert injected == {'4','12','20','28'} and sender['uploadRetries'] == 3
                assert sender['idleRetries'] == 1
                assert sender['recoveredAcks'] == 1
                counters = await page.evaluate('publisher.lastStatus')
                assert counters and counters['timestampRepairs'] == 0 and counters['uploadAck']['batch'] > 28
            if disrupt:
                recovery = samples['recovery'] = await page.evaluate('recovery')
                assert not recovery['initialCanvas'] and recovery['scaled'], recovery
                assert recovery['directAfter'] > recovery['directBefore'], recovery
                assert sender['encoderRestarts'] == 1 and recovery.get('first') == 'key', recovery
                assert samples['video'].get('media_seconds', 0) > seconds - 3, samples['video']
            samples['sender'] = sender
            samples['rtp'] = {stat.kind: dict(received=stat.packetsReceived, lost=stat.packetsLost)
                              for stat in (await pc.getStats()).values() if stat.type == 'inbound-rtp'}
            print(json.dumps(samples, indent=2))
            assert samples['video'].get('height') == height and samples['audio']['count'] > 1
            assert not samples['audio'].get('timeout')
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
    parser.add_argument('--replay', type=int, choices=[1, 2, 6, 12, 18],
                        help='Upload generated frames in batches of this size instead of running Studio')
    parser.add_argument('--faults', action='store_true', help='Lose a request and a completed ACK')
    parser.add_argument('--sync', action='store_true', help='Measure decoded tone and luma marker arrival skew')
    parser.add_argument('--disrupt', action='store_true', help='Resize capture, then silence one encoder')
    parser.add_argument('--stall-ms', type=int, default=0, help='Hold replay uploads every six seconds')
    args = parser.parse_args()
    if not 0 <= args.stall_ms <= 2000 or (args.stall_ms and not args.replay):
        parser.error('--stall-ms requires replay and a delay of 0-2000 ms')
    if args.disrupt and (args.replay or args.seconds < 11):
        parser.error('--disrupt requires live Studio for at least 11 seconds')
    if args.sync and (args.replay or not 6 <= args.seconds <= 30):
        parser.error('--sync requires live Studio and 6 to 30 seconds')
    if args.faults and args.replay:
        parser.error('--faults requires browser Studio')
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
            task = (replay(port, args.height, args.seconds, args.replay, args.stall_ms) if args.replay else
                    exercise(f'http://127.0.0.1:{port}', args.height, args.seconds, args.faults, args.sync, args.disrupt))
            await asyncio.wait_for(task, timeout=args.seconds + 100)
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
