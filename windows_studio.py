"""Windows desktop -> D3D11/NVENC + WASAPI -> the existing Studio HTTPS relay."""
import http.client
import json
import os
from pathlib import Path
from queue import Empty, Full, Queue
import shutil
import struct
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / '.studio-runtime'))
PUBLIC = 'https://stream.rydius.in'
RATES = (15, 24, 30, 60, 90, 120, 144, 165, 180, 200, 240)
PCM_SIZE = 480 * 4  # 10 ms stereo at 48 kHz, independent of video FPS
AUD = b'\0\0\0\1\x09'


def encoder_command(width, height, bitrate, monitor, fps=60, cbr=False):
    ffmpeg = os.getenv('BRIDGE_FFMPEG') or next(
        ROOT.glob('ffmpeg_win/*/bin/ffmpeg.exe'), None) or shutil.which('ffmpeg')
    if not ffmpeg:
        raise RuntimeError('Install FFmpeg with gfxcapture and h264_nvenc support.')
    # Keep the capture, scaling and encoding on the same D3D device even
    # when the laptop panel is wired to the integrated graphics adapter.
    graph = (f'gfxcapture=monitor_idx={monitor}:width={width}:height={height}:'
             f'resize_mode=scale_aspect:max_framerate={fps}:display_border=1')
    # For high refresh capture, never inflate a 60 Hz source to 240 by
    # repeatedly feeding the same texture to NVENC. Timestamp each output
    # at the sender and let a silent/static desktop spend less GPU time.
    if fps <= 60:
        graph += f',fps={fps}'
    return [str(ffmpeg), '-nostdin', '-hide_banner', '-loglevel', 'error',
            '-init_hw_device', 'd3d11va=gpu:,vendor_id=0x10de', '-filter_hw_device', 'gpu',
            '-filter_complex', graph, '-an', '-fps_mode', 'passthrough',
            '-c:v', 'h264_nvenc', '-preset', 'p1' if fps > 60 else 'p2',
            '-tune', 'ull', '-profile:v', 'main', '-bf', '0', '-g', str(fps),
            '-rc', 'cbr' if cbr else 'vbr', '-b:v', str(bitrate), '-maxrate', str(bitrate),
            '-bufsize', str(bitrate // 2), '-rc-lookahead', '0', '-zerolatency', '1',
            # Let NVENC overlap capture and bitstream readback at high rates.
            # Four surfaces cost 17 ms at 240 fps without B-frame reordering.
            '-delay', '4' if fps > 60 else '0', '-aud', '1',
            '-colorspace', 'bt709', '-color_range', 'tv',
            '-forced-idr', '1', '-force_key_frames', 'expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+1))',
            '-flush_packets', '1', '-f', 'h264', 'pipe:1']


def access_units(pipe):
    """NVENC inserts one four-byte-start-code AUD per access unit."""
    data = bytearray()
    pos = 0
    while chunk := pipe.read1(128 * 1024):
        data.extend(chunk)
        while True:
            end = data.find(AUD, max(1, pos))
            if end < 0:
                pos = len(data) - len(AUD) + 1
                break
            if not data.startswith(AUD):
                raise ValueError('Expected an H.264 access unit delimiter from NVENC.')
            yield bytes(data[:end])
            del data[:end]
            pos = 1
        if len(data) > 8 * 1024 * 1024:
            raise ValueError('NVENC frame exceeded the relay limit.')
    if data.startswith(AUD):
        yield bytes(data)


class Speakers:
    """Keep a short FIFO of playback samples. Never open the default microphone."""
    def __init__(self):
        self.data = bytearray()
        self.lock = threading.Lock()
        self.stream = None
        self.audio = None

    def open(self):
        import pyaudiowpatch as pa
        self.audio = pa.PyAudio()
        device = self.audio.get_default_wasapi_loopback()
        if not device.get('isLoopbackDevice'):
            raise RuntimeError('Windows playback loopback is unavailable.')

        def receive(data, count, timing, status):
            with self.lock:
                self.data.extend(data)
                del self.data[:-PCM_SIZE * 200]
            return None, pa.paContinue

        self.stream = self.audio.open(format=pa.paInt16, channels=2, rate=48000,
                                      input=True, input_device_index=device['index'],
                                      frames_per_buffer=480, stream_callback=receive)
        return device['name']

    def take(self, first=False):
        if not self.stream.is_active():
            raise RuntimeError('Speaker playback stopped. Check the default Windows output.')
        with self.lock:
            if first:
                del self.data[:-PCM_SIZE * 3]
            block = bytes(self.data[:PCM_SIZE])
            del self.data[:PCM_SIZE]
        # WASAPI can stop issuing callbacks during digital silence.
        return block.ljust(PCM_SIZE, b'\0')

    def close(self):
        if self.stream:
            self.stream.close()
        if self.audio:
            self.audio.terminate()


def packet(kind, stamp, payload):
    return struct.pack('>BIQ', kind, len(payload), stamp) + payload


class VideoClock:
    """Smooth short callback bursts while retaining real time during stalls."""
    def __init__(self, fps):
        self.fps = fps
        self.index = 0
        self.offset = 0
        self.last = -1

    def stamp(self, elapsed_us):
        target = self.index * 1000000 // self.fps
        self.index += 1
        pts = target + self.offset
        if self.fps > 60:
            # A single Windows wake can deliver four 240 Hz frames. Preserve
            # their spacing instead of stamping the tail microseconds apart.
            # A slower source still tracks elapsed time within one timer tick.
            step = 1000000 // self.fps
            pts = max(elapsed_us - step, min(pts, elapsed_us + max(16000, step)))
        elif abs(elapsed_us - pts) > 600000:
            # CFR captures can arrive hundreds of ms apart and then catch
            # up in a single read. Preserve their grid within the relay's
            # prebuffer. Only bridge longer outages, gradually on recovery.
            pts = max(elapsed_us - 600000, pts - 1000)
        self.offset = pts - target
        self.last = max(self.last + 1, pts)
        return self.last + 1


class Relay:
    """Only send to the selected origin. Never follow a redirect with screen data."""
    def __init__(self, origin):
        url = urlsplit(origin)
        local = url.hostname in ('127.0.0.1', 'localhost', '::1')
        if (not url.hostname or url.username is not None or url.path not in ('', '/')
                or url.query or url.fragment or
                (url.scheme != 'https' and not (local and url.scheme == 'http'))):
            raise ValueError('Enter an HTTPS server address without a path.')
        cls = http.client.HTTPSConnection if url.scheme == 'https' else http.client.HTTPConnection
        self.conn = cls(url.hostname, url.port, timeout=6)
        self.session = None
        self.batch = 0
        # Some relay modes omit drop counts from batch acknowledgements.
        self.dropped = None
        self.retries = 0

    def request(self, method, path, body=None, media='application/json'):
        if not path.startswith('/stream-api/studio/'):
            raise ValueError('Unexpected relay path.')
        self.conn.request(method, path, body, {'Content-Type': media})
        response = self.conn.getresponse()
        data = response.read()
        if response.status in (408, 425, 502, 503, 504):
            raise ConnectionError(f'Relay temporarily unavailable ({response.status})')
        if response.status >= 300:
            raise RuntimeError(f'Relay {response.status} {data[:180].decode(errors="replace")}')
        return json.loads(data)

    def start(self, config):
        self.session = self.request('POST', '/stream-api/studio/session', json.dumps(config))
        if not self.session.get('sequenced'):
            raise RuntimeError('Update the host to support acknowledged Studio uploads.')

    def send(self, data, count, stop):
        path = self.session['ingestUrl'] + '&batch=' + str(self.batch)
        for attempt in range(3):
            if stop.is_set():
                return
            try:
                ack = self.request('POST', path, data, 'application/octet-stream')
                if ack.get('batch') != self.batch or ack.get('frames') != count:
                    raise RuntimeError('Relay did not acknowledge all frames.')
                self.batch += 1
                self.dropped = ack.get('droppedVideo')
                return
            except (OSError, http.client.HTTPException):
                self.conn.close()
                if attempt == 2:
                    raise
                self.retries += 1
                stop.wait(0.12 * (attempt + 1))

    def close(self):
        try:
            if self.session:
                self.request('DELETE', self.session['stopUrl'] + '?token=' + self.session['token'])
        finally:
            self.conn.close()


class StudioProgress:
    """One bounded counter window shared with the existing Windows dialog poll."""
    def __init__(self):
        self.lock = threading.Lock()
        self.epoch = self.last = self.pending = self.last_ack = None
        self.parsed = self.previous_parsed = 0
        self.acked = self.previous_acked = self.sent = 0
        self.max_gap = self.max_wait = self.max_ack = None
        self.dropped = None
        self.pending_frames = 0
        self.queue = self.relay = None

    def sending(self, epoch, queue, relay, oldest, video_count, gap):
        with self.lock:
            if self.epoch is None:
                self.epoch = self.last = epoch
                self.queue, self.relay = queue, relay
            self.pending = time.monotonic_ns()
            self.pending_frames = video_count
            if oldest is not None:
                self.max_wait = max(self.max_wait or 0, self.pending - oldest)
            if gap is not None:
                self.max_gap = max(self.max_gap or 0, gap)

    def acknowledged(self, size):
        with self.lock:
            self.last_ack = time.monotonic_ns()
            self.max_ack = max(self.max_ack or 0, self.last_ack - self.pending)
            self.acked += self.pending_frames
            self.sent += size
            self.dropped = self.relay.dropped
            self.pending = None
            self.pending_frames = 0

    def close(self):
        with self.lock:
            self.last = self.queue = self.relay = None

    def sample(self):
        with self.lock:
            now = time.monotonic_ns()
            if self.last is None or now - self.last < 1_000_000_000:
                return None
            seconds = (now - self.last) / 1e9
            parsed = self.parsed  # single writer in the FFmpeg reader
            acknowledged = self.acked - self.previous_acked
            event = dict(type='stats', uptimeMs=round((now - self.epoch) / 1e6),
                         intervalMs=round(seconds * 1000), queued=self.queue.qsize(),
                         parsedFps=round((parsed - self.previous_parsed) / seconds, 1),
                         fps=round(acknowledged / seconds, 1), acknowledgedFrames=acknowledged,
                         bitrate=round(self.sent * 8 / seconds), pendingFrames=self.pending_frames,
                         pendingAckMs=None if self.pending is None else round((now - self.pending) / 1e6),
                         lastAckAgeMs=None if self.last_ack is None else round((now - self.last_ack) / 1e6),
                         maxPtsGapMs=None if self.max_gap is None else round(self.max_gap / 1000, 1),
                         maxQueueWaitMs=None if self.max_wait is None else round(self.max_wait / 1e6, 1),
                         maxAckMs=None if self.max_ack is None else round(self.max_ack / 1e6, 1),
                         dropped=self.dropped or 0, relayDroppedTotal=self.dropped,
                         retriesTotal=self.relay.retries)
            self.previous_parsed, self.previous_acked = parsed, self.acked
            self.last, self.sent = now, 0
            self.max_gap = self.max_wait = self.max_ack = None
            return event


def broadcast(origin, height, mbps, monitor, sound, stop, report, fps=60, *, command=None,
              telemetry=None, progress=None, audio_bitrate=192000, cbr=False):
    width = 854 if height == 480 else height * 16 // 9
    bitrate = round(mbps * 1000000)
    if fps not in RATES:
        raise ValueError('Unsupported capture rate.')
    config = dict(width=width, height=height, fps=fps, bitrate=bitrate, cbr=cbr,
                  audio=sound, audioBitrate=audio_bitrate, remote=True, sequenced=True,
                  videoSource='desktop-nvenc')
    relay = Relay(origin)
    speakers = Speakers() if sound else None
    frames = Queue(maxsize=2 * fps)
    failure = []
    # Direct callers without a dialog can still sample on completed posts.
    sample_on_ack = telemetry and progress is None
    if sample_on_ack:
        progress = StudioProgress()
    previous_pts = None
    process = reader = None

    def capture():
        try:
            for frame in access_units(process.stdout):
                if stop.is_set():
                    return
                if progress:
                    progress.parsed += 1
                frames.put_nowait((time.monotonic_ns(), frame))
            if not stop.is_set():
                detail = process.stderr.read(2048).decode(errors='replace')
                raise RuntimeError(detail or 'Windows capture ended.')
        except Full:
            failure.append(RuntimeError('Upload is over two seconds behind. Reduce the bitrate.'))
        except Exception as exc:
            failure.append(exc)
        finally:
            stop.set()

    try:
        if speakers:
            report('Sharing ' + speakers.open())
        if stop.is_set():
            return
        relay.start(config)
        if stop.is_set():
            return
        process = subprocess.Popen(command or encoder_command(width, height, bitrate, monitor, fps, cbr),
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
        reader = threading.Thread(target=capture, daemon=True)
        reader.start()
        count = prev_count = sent = audio_count = 0
        peak = last_level = 0
        epoch = None
        clock = VideoClock(fps)
        last = time.monotonic()
        last_video = last
        while not stop.is_set():
            batch = bytearray()
            total = 0
            try:
                first = frames.get(timeout=0.02 if sound else 0.2)
            except Empty:
                if time.monotonic() - last_video > (12 if epoch is None else 6):
                    raise RuntimeError('No frames from Windows. Check the monitor and NVIDIA driver.')
                first = None
            if first and epoch is None:
                epoch = first[0]
                last = time.monotonic()
            if epoch is None:
                continue
            oldest = first[0] if first else None
            batch_gap = None
            while first:
                captured, data = first
                stamp = clock.stamp((captured - epoch) // 1000)
                if progress:
                    if previous_pts is not None:
                        batch_gap = max(batch_gap or 0, stamp - previous_pts)
                    previous_pts = stamp
                batch.extend(struct.pack('>BIQ', 1, len(data), stamp))
                batch.extend(data)
                last_video = time.monotonic()
                total += 1
                count += 1
                if total >= fps // 2 or len(batch) >= 2 * 1024 * 1024:
                    break
                try:
                    first = frames.get_nowait()
                except Empty:
                    break
            video_count = total
            # Use the wall clock for PCM, including intervals with a frozen
            # or slow GPU. Never round fractional samples per video frame.
            if speakers:
                due = (time.monotonic_ns() - epoch) // 10000000 + 1
                while audio_count < due:
                    block = speakers.take(audio_count == 0)
                    if telemetry:
                        samples = memoryview(block).cast('h')
                        peak = max(peak, max(samples), -min(samples))
                    batch.extend(packet(2, audio_count * 10000 + 1, block))
                    total += 1
                    audio_count += 1
            if not batch:
                continue
            if progress:
                progress.sending(epoch, frames, relay, oldest, video_count, batch_gap)
            relay.send(batch, total, stop)
            if stop.is_set():
                break
            if progress:
                progress.acknowledged(len(batch))
            if telemetry and relay.batch == 1:
                telemetry(dict(type='live', width=width, height=height, encoder=relay.session['videoEncoder']))
            sent += len(batch)
            now = time.monotonic()
            if telemetry and speakers and now - last_level >= 0.15:
                telemetry(dict(type='level', percent=round(peak * 100 / 32768)))
                peak, last_level = 0, now
            if sample_on_ack:
                event = progress.sample()
                if event:
                    telemetry(event)
            if now - last >= (1 if telemetry else 3):
                actual = (count - prev_count) / (now - last)
                rate = sent * 8 / (now - last) / 1e6
                drops = (f'{relay.dropped} relay drops' if relay.dropped is not None
                         else 'relay drops unavailable')
                report(f'{width}×{height}   {actual:.1f}/{fps} fps sent   {rate:.1f} Mbps   '
                       f'{frames.qsize()} waiting   {drops}   '
                       f'{relay.session["videoEncoder"]}')
                prev_count, sent, last = count, 0, now
        if failure:
            raise failure[0]
    finally:
        stop.set()
        if progress:
            progress.close()
        if process:
            if process.poll() is None:
                process.kill()
            process.wait()
            if reader:
                reader.join()
            process.stdout.close()
            process.stderr.close()
        try:
            if speakers:
                speakers.close()
        finally:
            relay.close()


def main():
    import tkinter as tk
    from tkinter import ttk

    root = tk.Tk()
    root.title('Rydius  •  Windows Studio')
    root.resizable(False, False)
    form = ttk.Frame(root, padding=20)
    form.grid()
    ttk.Label(form, text='Windows Studio', font=('Segoe UI', 17, 'bold')).grid(
        row=0, column=0, columnspan=2, sticky='w')
    ttk.Label(form, text='NVIDIA H.264   /   Up to 240 fps   /   Entire screen', padding=(0, 4, 0, 12)).grid(
        row=1, column=0, columnspan=2, sticky='w')
    origin = tk.StringVar(value=PUBLIC)
    height = tk.StringVar(value='2160')
    fps = tk.StringVar(value='60')
    monitor = tk.StringVar(value='0')
    mbps = tk.StringVar(value='24')
    sound = tk.BooleanVar(value=True)
    status = tk.StringVar(value='Ready. Check the destination before sharing your screen.')
    widgets = [
        ('Internet destination', ttk.Entry(form, textvariable=origin, width=39)),
        ('Monitor index', ttk.Spinbox(form, from_=0, to=15, textvariable=monitor)),
        ('Output height (pixels)', ttk.Combobox(form, values=['2160', '1440', '1080', '720'],
                                                textvariable=height, state='readonly')),
        ('Frame rate (fps)', ttk.Combobox(form, values=RATES, textvariable=fps, state='readonly')),
        ('Video rate (Mbps)', ttk.Spinbox(form, from_=1, to=50, increment=0.5, textvariable=mbps)),
        ('PC sound', ttk.Checkbutton(form, variable=sound, text='Share speaker output (no microphone)'))
    ]
    for row, (label, control) in enumerate(widgets, 2):
        ttk.Label(form, text=label, padding=(0, 6, 16, 6)).grid(row=row, column=0, sticky='w')
        control.grid(row=row, column=1, sticky='ew')
    ttk.Label(form, text='Monitor 0 is the first display. Smaller screens are upscaled. For high frame rates, try 1080p first. The display, encoder and viewer all limit actual fps.',
              wraplength=445, padding=(0, 8)).grid(row=8, column=0, columnspan=2, sticky='w')
    ttk.Label(form, textvariable=status, wraplength=440, padding=(0, 10)).grid(
        row=9, column=0, columnspan=2, sticky='w')
    events = Queue()
    stop = threading.Event()
    worker = None
    closing = False

    def run(options):
        try:
            broadcast(*options, stop, events.put)
            events.put('Stopped. Screen and speaker capture released.')
        except Exception as error:
            events.put('Stopped. ' + str(error)[:380])
        finally:
            events.put(None)

    def toggle():
        nonlocal worker
        if worker:
            stop.set()
            button.configure(text='Stopping…', state='disabled')
            return
        try:
            options = (origin.get().strip(), int(height.get()), float(mbps.get()),
                       int(monitor.get()), sound.get(), int(fps.get()))
            if not 1 <= options[2] <= 50 or not 0 <= options[3] <= 15:
                raise ValueError
        except ValueError:
            status.set('Use a rate from 1 to 50 Mbps and a monitor index from 0 to 15.')
            return
        stop.clear()
        status.set('Connecting to the Studio relay…')
        for _, control in widgets:
            control.state(['disabled'])
        button.configure(text='Stop sharing')
        worker = threading.Thread(target=run, args=(options,))
        worker.start()

    def poll():
        nonlocal worker
        while not events.empty():
            text = events.get_nowait()
            if text is None:
                worker = None
                if closing:
                    root.destroy()
                    return
                button.configure(text='Start broadcasting', state='normal')
                for _, control in widgets:
                    control.state(['!disabled'])
            else:
                status.set(text)
        root.after(100, poll)

    def close():
        nonlocal closing
        if worker:
            closing = True
            toggle()
        else:
            root.destroy()

    button = ttk.Button(form, text='Start broadcasting', command=toggle, padding=9)
    button.grid(row=10, column=0, columnspan=2, sticky='ew')
    root.protocol('WM_DELETE_WINDOW', close)
    poll()
    try:
        root.mainloop()
    finally:
        stop.set()


def from_studio(origin, height, fps, kbps, audio_bitrate, cbr):
    """Only the local Windows dialog can start capture, never an HTTP request."""
    import importlib.util
    import tkinter as tk
    from tkinter import ttk

    if origin not in (PUBLIC, 'http://127.0.0.1:3000', 'http://localhost:3000'):
        raise ValueError('Unknown Studio destination.')

    stop = threading.Event()
    finished = threading.Event()

    def disconnected():
        try:
            os.read(0, 1)
        finally:
            stop.set()

    threading.Thread(target=disconnected, daemon=True).start()
    root = tk.Tk()
    root.title('Rydius Studio')
    root.attributes('-topmost', True)
    form = ttk.Frame(root, padding=20)
    form.pack()
    needs_audio = importlib.util.find_spec('pyaudiowpatch') is None
    prompt = (f'Broadcast your entire display and all PC sound to\n{origin}?\n\n'
              f'{height}p at up to {fps} fps. Your microphone stays off.')
    if needs_audio:
        prompt += '\nThis will install PyAudioWPatch in the project folder first.'
    ttk.Label(form, text=prompt).pack(anchor='w')
    ttk.Label(form, text='Display number (0 is the first display)').pack(anchor='w', pady=(12, 3))
    display = ttk.Combobox(form, values=list(range(16)), state='readonly', width=6)
    display.current(0)
    display.pack(anchor='w')
    buttons = ttk.Frame(form)
    buttons.pack(fill='x', pady=(16, 0))
    started = False
    deadline = time.monotonic() + 45

    progress = StudioProgress()
    output_lock = threading.Lock()

    def emit(event):
        # Keep poll samples and worker events on distinct NDJSON lines.
        with output_lock:
            print(json.dumps(event), flush=True)

    def send(monitor):
        try:
            if needs_audio:
                emit(dict(type='preparing'))
                subprocess.run([sys.executable, '-m', 'pip', 'install', '--only-binary=:all:',
                                '--target', str(ROOT / '.studio-runtime'), 'PyAudioWPatch==0.2.12.9'],
                               stdout=sys.stderr, check=True, timeout=90,
                               creationflags=subprocess.CREATE_NO_WINDOW)
            if not stop.is_set():
                emit(dict(type='approved'))
                broadcast(origin, int(height), int(kbps) / 1000, monitor, True, stop,
                          lambda line: None, int(fps), telemetry=emit, progress=progress,
                          audio_bitrate=int(audio_bitrate), cbr=cbr == '1')
        except Exception as exc:
            emit(dict(type='error', message=str(exc)[:400]))
        finally:
            finished.set()

    def approve():
        nonlocal started
        if started or stop.is_set() or time.monotonic() >= deadline:
            return
        started = True
        share.destroy()
        display.configure(state='disabled')
        cancel.configure(text='Stop sharing')
        root.title('Sharing with Rydius Studio')
        root.attributes('-topmost', False)
        root.iconify()
        threading.Thread(target=send, args=(display.current(),)).start()

    cancel = ttk.Button(buttons, text='Cancel', command=stop.set)
    cancel.pack(side='left')
    share = ttk.Button(buttons, text='Install and broadcast' if needs_audio else 'Start broadcasting',
                       command=approve)
    share.pack(side='right')
    cancel.focus_set()
    root.protocol('WM_DELETE_WINDOW', stop.set)

    def poll():
        if not started and (stop.is_set() or time.monotonic() >= deadline):
            emit(dict(type='cancelled'))
            root.destroy()
        elif finished.is_set():
            root.destroy()
        else:
            if started and not stop.is_set():
                event = progress.sample()
                if event and not stop.is_set():
                    try:
                        emit(event)
                    except OSError:
                        stop.set()
            root.after(100, poll)

    root.after(100, poll)
    root.mainloop()


if __name__ == '__main__':
    if sys.argv[1:2] == ['--from-studio']:
        from_studio(*sys.argv[2:])
    else:
        main()
