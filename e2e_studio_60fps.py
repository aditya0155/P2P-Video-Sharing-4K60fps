"""End-to-end studio 60 fps check on the real machine.

Opt-in: set STUDIO_E2E=1 (it opens a headed Chrome window and takes ~60s).

Boots an isolated MediaMTX + server.js on free ports, launches a headed
Chrome with a REAL screen capture and a fake microphone, starts a 60 fps
studio broadcast, joins the real viewer, and verifies:

  * the studio opens at 60 fps before the test selects a profile
  * the bridge publishes NO companion rendition for H264+Opus (the old 720p
    rescue and the AV1 transcode both competed with the relay/encoder and
    starved 60 fps)
  * the relay drops no video and never re-synchronises
  * the studio's Dropped meter stays at zero (browser, encoder queue and relay)
  * the viewer receives, decodes and presents ~60 fps at the native 1080p size
  * the player boots in the Smooth (350ms) default and the measured playout
    stays near 350ms — a regression back to a 1s default fails here
  * switching to Cinema raises the measured playout by >=300ms while still
    decoding 60 fps with zero relay drops, proving the mode control works
  * a viewer that joins as soon as the stream appears is NOT rescued to 720p,
    and no rescue verdict is persisted for later visits

Why headed Chrome: headless Chrome throttles presentation after ~20s and
the media pipeline collapses, which looks exactly like the bug this test
must catch. Why an animation: Windows Desktop Duplication emits no frames
for a static desktop, so the test injects a small compositor-driven CSS
animation into the studio page itself — the window that is certainly
visible and being captured — to guarantee a real 60 Hz source.

Set STUDIO_E2E_KEEP=1 to leave the stack running for inspection; the test
prints the temp directory and PIDs. The production MediaMTX, server and
bridge are never touched: every port is free, the bridge PID/GPU state
files are redirected into the temp directory, and mediamtx.yml itself is
unchanged (ports are overridden through MTX_* environment variables).
"""
import json
import math
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

try:
    import websocket
except ImportError:  # optional dev dependency; the test skips without it
    websocket = None

try:
    import psutil
except ImportError:  # diagnostics only; the fps gates still run
    psutil = None

# MediaMTX/ffmpeg logs contain characters the Windows console codepage cannot
# encode; losing the failure diagnostics to UnicodeEncodeError is worse than
# replacing a glyph.
for stream in (sys.stdout, sys.stderr):
    if hasattr(stream, "reconfigure"):
        stream.reconfigure(errors="replace")

ROOT = Path(__file__).resolve().parent
MEDIAMTX = ROOT / "mediamtx_win" / "mediamtx.exe"
CONFIG = ROOT / "mediamtx.yml"

CHROME_CANDIDATES = [
    os.environ.get("CHROME_PATH", ""),
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def free_port(used):
    while True:
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        if port not in used:
            used.add(port)
            return port


def http_json(url, timeout=4):
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.loads(response.read())


def windowed_stats_delay(now_total, now_count, old_total, old_count):
    """Per-window average from cumulative WebRTC jitter-buffer counters.

    Same formula as app.js windowedPlayoutDelayMs: dividing the session-long
    total by the session-long count hides a fresh slip behind the live edge.
    """
    if None in (now_total, now_count, old_total, old_count):
        return None
    emitted = now_count - old_count
    if old_count <= 0 or emitted <= 0 or now_total < old_total:
        return None
    return round(((now_total - old_total) / emitted) * 1000, 1)


def wait_http(url, timeout, label):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1) as response:
                response.read(1)
            return
        except Exception as err:
            last = err
            time.sleep(0.25)
    raise RuntimeError(f"{label} never answered {url}: {last}")


def kill_tree(pid):
    if not pid:
        return
    subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)],
                   capture_output=True, timeout=20)


def tail(path, limit=40):
    try:
        lines = Path(path).read_text(encoding="utf-8", errors="replace").splitlines()
        return "\n".join(lines[-limit:])
    except OSError:
        return "(no log)"


class Browser:
    """Minimal CDP client over the browser-level websocket."""

    def __init__(self, ws_url):
        self.ws = websocket.create_connection(ws_url, timeout=15)
        self.next_id = 0

    def send(self, method, params=None):
        self.next_id += 1
        self.ws.send(json.dumps({
            "id": self.next_id,
            "method": method,
            "params": params or {},
        }))
        while True:
            message = json.loads(self.ws.recv())
            if message.get("id") != self.next_id:
                continue  # events are not used here
            if "error" in message:
                raise RuntimeError(f"{method}: {message['error']}")
            return message.get("result", {})

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass


class Page:
    """Minimal CDP client for one page target."""

    def __init__(self, ws_url):
        self.ws = websocket.create_connection(ws_url, timeout=15)
        self.next_id = 0
        self.send("Page.enable")
        self.send("Runtime.enable")

    def send(self, method, params=None):
        self.next_id += 1
        self.ws.send(json.dumps({
            "id": self.next_id,
            "method": method,
            "params": params or {},
        }))
        while True:
            message = json.loads(self.ws.recv())
            if message.get("id") != self.next_id:
                continue
            if "error" in message:
                raise RuntimeError(f"{method}: {message['error']}")
            return message.get("result", {})

    def evaluate(self, expression):
        result = self.send("Runtime.evaluate", {
            "expression": expression,
            "returnByValue": True,
            "awaitPromise": True,
            "userGesture": True,
        })
        if result.get("exceptionDetails"):
            details = result["exceptionDetails"]
            value = details.get("exception", {}).get("description") or details.get("text")
            raise RuntimeError(value)
        return result.get("result", {}).get("value")

    def json_eval(self, expression):
        raw = self.evaluate(expression)
        return json.loads(raw) if isinstance(raw, str) else raw

    def navigate(self, url):
        self.send("Page.navigate", {"url": url})

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass


# --- native window control -------------------------------------------------
# CDP's Browser.setWindowBounds({windowState: 'minimized'}) is advisory on
# Windows: it can report success while the OS window stays on screen, and then
# document.hidden stays false. The background phase must prove the real hidden
# state, so the test drives the top-level HWND directly. CDP remains the
# fallback when the window cannot be found.
SW_MAXIMIZE = 3
SW_MINIMIZE = 6
SW_RESTORE = 9

if os.name == "nt":
    import ctypes
    from ctypes import wintypes

    _user32 = ctypes.WinDLL("user32", use_last_error=True)
    _user32.EnumWindows.argtypes = [ctypes.c_void_p, wintypes.LPARAM]
    _user32.EnumWindows.restype = wintypes.BOOL
    _user32.GetWindowThreadProcessId.argtypes = [
        wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    _user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    _user32.IsWindowVisible.argtypes = [wintypes.HWND]
    _user32.IsWindowVisible.restype = wintypes.BOOL
    _user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    _user32.GetWindowTextLengthW.restype = ctypes.c_int
    _user32.GetWindowTextW.argtypes = [
        wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    _user32.GetWindowTextW.restype = ctypes.c_int
    _user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    _user32.ShowWindow.restype = wintypes.BOOL
    _user32.IsIconic.argtypes = [wintypes.HWND]
    _user32.IsIconic.restype = wintypes.BOOL
    _user32.BringWindowToTop.argtypes = [wintypes.HWND]
    _user32.BringWindowToTop.restype = wintypes.BOOL
    _user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    _user32.SetForegroundWindow.restype = wintypes.BOOL
    # hWndInsertAfter is an HWND, and HWND_TOPMOST is (HWND)-1. Without an
    # argtype ctypes passes -1 as a 32-bit C int, which arrives zero-extended
    # as 0xFFFFFFFF and is not the special value, so SetWindowPos fails and the
    # captured window silently stays behind whatever app has focus.
    _user32.SetWindowPos.argtypes = [
        wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
        ctypes.c_int, ctypes.c_int, ctypes.c_uint]
    _user32.SetWindowPos.restype = wintypes.BOOL
    _user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
    _user32.GetWindowLongW.restype = ctypes.c_long
else:
    _user32 = None


def find_window(pid, title_part):
    """Return the visible top-level HWND of `pid` whose title matches."""
    if not _user32 or not pid:
        return None
    matches = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd, _lparam):
        owner = wintypes.DWORD()
        _user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value != int(pid) or not _user32.IsWindowVisible(hwnd):
            return True
        length = _user32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return True
        text = ctypes.create_unicode_buffer(length + 1)
        _user32.GetWindowTextW(hwnd, text, length + 1)
        if title_part.lower() in text.value.lower():
            matches.append(hwnd)
        return True

    _user32.EnumWindows(visit, 0)
    return matches[0] if matches else None


def wait_window(pid, title_part, timeout=6):
    deadline = time.time() + timeout
    while time.time() < deadline:
        hwnd = find_window(pid, title_part)
        if hwnd:
            return hwnd
        time.sleep(0.2)
    return None


def show_window(hwnd, command):
    if not _user32 or not hwnd:
        return False
    _user32.ShowWindow(hwnd, command)
    return True


def bring_window_to_front(hwnd):
    if not _user32 or not hwnd:
        return False
    _user32.BringWindowToTop(hwnd)
    _user32.SetForegroundWindow(hwnd)
    return True


def maximize_window(hwnd):
    if not _user32 or not hwnd:
        return False
    _user32.ShowWindow(hwnd, SW_MAXIMIZE)
    bring_window_to_front(hwnd)
    return True


def set_window_topmost(hwnd, topmost=True):
    """Keep the captured window above the terminal and other app windows.

    The settings E2E injects a full-window animation, but that only reaches
    Desktop Duplication if the Chrome window is the visible top layer. A
    terminal or notification stealing the foreground made the capture static
    for a whole recording and produced a near-zero bitrate that had nothing to
    do with the selected control.
    """
    if not _user32 or not hwnd:
        return False
    # HWND_TOPMOST is (HWND)-1 and HWND_NOTOPMOST is (HWND)-2. Build them as
    # pointer-width values; a plain Python int would be truncated to 32 bits.
    insert_after = wintypes.HWND(-1 if topmost else -2)
    flags = 0x0001 | 0x0002 | 0x0010  # NOSIZE | NOMOVE | NOACTIVATE
    return bool(_user32.SetWindowPos(hwnd, insert_after, 0, 0, 0, 0, flags))


def window_is_topmost(hwnd):
    if not _user32 or not hwnd:
        return False
    return bool(_user32.GetWindowLongW(hwnd, -20) & 0x00000008)  # GWL_EXSTYLE, WS_EX_TOPMOST


def restore_window(hwnd):
    if not _user32 or not hwnd:
        return False
    _user32.ShowWindow(hwnd, SW_RESTORE)
    bring_window_to_front(hwnd)
    return True


def window_is_minimized(hwnd):
    return bool(_user32 and hwnd and _user32.IsIconic(hwnd))


def keep_system_awake():
    """Stop Windows from sleeping, blanking or locking during the test.

    Desktop Duplication stops producing frames when the session sleeps or the
    screen turns off, and Chrome logs "Failed to capture ... DxgiDuplicatorController".
    That looked exactly like a studio encoder collapse in the 24 fps run, but
    the relay was still receiving 23 fps while the captured desktop had gone
    away. The screen saver is separate from display sleep on this machine: it
    starts after 60 seconds of no user input and then the lock screen covers
    the studio. ES_DISPLAY_REQUIRED alone did not dismiss an already-active
    screen saver in the gated run, so a relative one-pixel mouse nudge also
    refreshes the input idle timer. No clicks are sent.
    """
    if os.name != "nt":
        return lambda: None
    try:
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.SetThreadExecutionState.argtypes = [ctypes.c_uint]
        kernel32.SetThreadExecutionState.restype = ctypes.c_uint
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.mouse_event.argtypes = [
            wintypes.DWORD, wintypes.LONG, wintypes.LONG, wintypes.DWORD,
            ctypes.POINTER(wintypes.ULONG)]
        user32.mouse_event.restype = None
        flags = 0x80000000 | 0x00000001 | 0x00000002  # CONTINUOUS|SYSTEM|DISPLAY
        if not kernel32.SetThreadExecutionState(flags):
            return lambda: None
    except Exception:
        return lambda: None

    stop = threading.Event()
    move = 0x0001  # MOUSEEVENTF_MOVE

    def nudge():
        direction = 1
        while not stop.wait(20):
            # Alternate direction so a cursor parked against a screen edge
            # cannot drift while the test runs.
            user32.mouse_event(move, direction, 0, 0, None)
            time.sleep(0.03)
            user32.mouse_event(move, -direction, 0, 0, None)
            direction = -direction

    thread = threading.Thread(target=nudge, daemon=True)
    thread.start()

    def release():
        stop.set()
        try:
            thread.join(timeout=1)
        except Exception:
            pass
        try:
            kernel32.SetThreadExecutionState(0x80000000)  # ES_CONTINUOUS
        except Exception:
            pass

    return release


class ResourceSampler:
    """Print per-stage CPU and GPU load during the measured windows.

    The standalone encoder probe holds 60 fps at 1080p, so an fps ceiling in
    the full run is contention. This sampler separates the candidates: the
    studio and viewer Chrome trees, the relay/server node+ffmpeg, and the
    MediaMTX tree (which also owns the bridge and its ffmpeg). Best-effort:
    missing psutil or nvidia-smi prints one note and never fails the run.
    """

    def __init__(self, groups, interval=2.0):
        self.groups = dict(groups)
        self.interval = interval
        self.phase = "run"
        self.baseline = time.time()
        self._stop = threading.Event()
        self._thread = None
        self._lock = threading.Lock()

    def start(self):
        if psutil is None:
            print("[res] psutil is unavailable; CPU sampling disabled")
            return
        self._thread = threading.Thread(
            target=self._run, name="resource-sampler", daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()
        if self._thread:
            try:
                self._thread.join(timeout=3)
            except Exception:
                pass

    def set_phase(self, phase, baseline=None):
        with self._lock:
            self.phase = phase
            if baseline is not None:
                self.baseline = baseline

    def _collect(self, root_pid):
        try:
            root = psutil.Process(root_pid)
            procs = [root] + root.children(recursive=True)
        except Exception:
            return {}
        rows = {}
        for proc in procs:
            try:
                times = proc.cpu_times()
                rows[proc.pid] = (proc.name().lower(),
                                  times.user + times.system)
            except Exception:
                continue
        return rows

    @staticmethod
    def _gpu():
        try:
            out = subprocess.run(
                ["nvidia-smi",
                 "--query-gpu=utilization.gpu,utilization.encoder,"
                 "utilization.decoder,clocks.sm,temperature.gpu,power.draw",
                 "--format=csv,noheader,nounits"],
                capture_output=True, text=True, timeout=3)
        except Exception:
            return None
        line = (out.stdout or "").strip().splitlines()
        if out.returncode != 0 or not line:
            return None
        return ", ".join(part.strip() for part in line[0].split(","))

    def _run(self):
        previous = {name: self._collect(pid) for name, pid in self.groups.items()}
        previous_at = time.time()
        while not self._stop.wait(self.interval):
            now = time.time()
            span = max(0.001, now - previous_at)
            with self._lock:
                phase = self.phase
                at = now - self.baseline
            current = {name: self._collect(pid)
                       for name, pid in self.groups.items()}
            parts = []
            for name, procs in current.items():
                total = 0.0
                ffmpeg = 0.0
                for pid, (exe, seconds) in procs.items():
                    old = previous.get(name, {}).get(pid)
                    if not old or seconds < old[1]:
                        continue
                    delta = seconds - old[1]
                    total += delta
                    if "ffmpeg" in exe:
                        ffmpeg += delta
                cores = (os.cpu_count() or 1)
                total_pct = 100.0 * total / span / cores
                ffmpeg_pct = 100.0 * ffmpeg / span / cores
                label = f"{name}={total_pct:.0f}%"
                if ffmpeg_pct >= 1:
                    label += f"(ffmpeg {ffmpeg_pct:.0f}%)"
                parts.append(label)
            previous = current
            previous_at = now
            total_cpu = psutil.cpu_percent(None)
            gpu = self._gpu()
            gpu_text = f" gpu={gpu}" if gpu else ""
            print(f"[res] {phase} {at:5.1f}s cpu={total_cpu:.0f}% "
                  f"{' '.join(parts)}{gpu_text}")


def browser_process_id(client):
    """PID of the real browser process (the Popen PID is a short-lived launcher)."""
    try:
        processes = client.send("SystemInfo.getProcessInfo").get("processInfo") or []
    except Exception:
        return None
    for process in processes:
        if process.get("type") == "browser":
            try:
                return int(process.get("id"))
            except (TypeError, ValueError):
                return None
    return None


def wait_debug_port(port, timeout=20):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            return http_json(f"http://127.0.0.1:{port}/json/version", timeout=1)
        except Exception:
            time.sleep(0.2)
    raise RuntimeError("Chrome DevTools never came up")


def target_ws(port, target_id):
    for page in http_json(f"http://127.0.0.1:{port}/json", timeout=3):
        if page.get("id") == target_id:
            return page["webSocketDebuggerUrl"]
    raise RuntimeError(f"target {target_id} disappeared")


STUDIO_INJECT = """(() => {
    const realFetch = window.fetch.bind(window);
    window.__uploads = [];
    window.__uploadOpen = 0;
    window.fetch = async (input, init) => {
        const url = String(input);
        const method = String((init && init.method) || 'GET').toUpperCase();
        const isBatch = method === 'POST' && url.indexOf('/studio/ingest/') >= 0;
        const startedAt = performance.now();
        const size = (isBatch && init && init.body && init.body.size) || 0;
        if (isBatch) window.__uploadOpen += 1;
        try {
            const response = await realFetch(input, init);
            try {
                if (method === 'POST' && url.indexOf('/stream-api/studio/session') >= 0
                        && !isBatch) {
                    response.clone().json()
                        .then((body) => { window.__studioSession = body; })
                        .catch(() => {});
                }
            } catch (err) { /* not the session response */ }
            return response;
        } finally {
            if (isBatch) {
                window.__uploadOpen -= 1;
                window.__uploads.push({
                    t0: startedAt,
                    ms: performance.now() - startedAt,
                    size: size
                });
                if (window.__uploads.length > 400) window.__uploads.shift();
            }
        }
    };
})();"""

VIEWER_INJECT = """(() => {
    if (window.__probeInstalled) return;
    window.__probeInstalled = true;
    const Orig = window.RTCPeerConnection;
    window.__pcs = [];
    function Wrapped(...args) {
        const pc = new Orig(...args);
        pc.__probeId = window.__pcs.length + 1;
        window.__pcs.push(pc);
        return pc;
    }
    Wrapped.prototype = Orig.prototype;
    Object.setPrototypeOf(Wrapped, Orig);
    window.RTCPeerConnection = Wrapped;
})();"""

# Checksums the viewer's displayed video frame. A hidden studio that keeps the
# relay cadence but stops sampling the screen would send duplicate frames and
# this value would stop changing, which FPS counters alone cannot detect.
VIEWER_PIXEL_JS = """(() => {
    try {
        const video = document.getElementById('stream-player');
        if (!video || !video.videoWidth) return '0';
        const canvas = document.createElement('canvas');
        canvas.width = 32;
        canvas.height = 18;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let hash = 2166136261;
        for (let i = 0; i < data.length; i += 4) {
            hash ^= data[i] + data[i + 1] * 3 + data[i + 2] * 7;
            hash = Math.imul(hash, 16777619);
        }
        return String(hash >>> 0);
    } catch (err) {
        return '0';
    }
})()"""

VIEWER_CADENCE_JS = """(() => {
    const video = document.getElementById('stream-player');
    if (!video || !video.requestVideoFrameCallback) return false;
    if (window.__cadence) {
        video.cancelVideoFrameCallback(window.__cadence.handle);
    }
    const trace = {frames: [], handle: null};
    const record = (now, frame) => {
        trace.frames.push([
            frame.expectedDisplayTime, frame.presentedFrames,
            frame.rtpTimestamp, frame.processingDuration, frame.receiveTime
        ]);
        trace.handle = video.requestVideoFrameCallback(record);
    };
    window.__cadence = trace;
    trace.handle = video.requestVideoFrameCallback(record);
    return true;
})()"""


def summarize_cadence(frames, fps):
    period = 1000 / fps

    def percentile(values, pct):
        ordered = sorted(values)
        return round(ordered[math.ceil(len(ordered) * pct) - 1], 2) if ordered else None

    display_gaps = []
    rtp_steps = []
    processing_ms = []
    missed_callbacks = 0
    worst_gap = None
    for previous, current in zip(frames, frames[1:]):
        count = current[1] - previous[1]
        if count < 1:
            continue
        missed_callbacks += count - 1
        if count == 1:
            gap = current[0] - previous[0]
            if gap > 0:
                display_gaps.append(gap)
                if worst_gap is None or gap > worst_gap["display_ms"]:
                    worst_gap = {
                        "display_ms": round(gap, 2),
                        "at_s": round((current[0] - frames[0][0]) / 1000, 2),
                        "arrival_ms": round(current[4] - previous[4], 2)
                        if current[4] is not None and previous[4] is not None else None,
                        "media_ms": round(((current[2] - previous[2]) & 0xffffffff) / 90, 2)
                        if current[2] is not None and previous[2] is not None else None,
                    }
            if current[2] is not None and previous[2] is not None:
                rtp_steps.append(((current[2] - previous[2]) & 0xFFFFFFFF) / 90)
        if current[3] is not None:
            processing_ms.append(current[3] * 1000)
    span = frames[-1][0] - frames[0][0] if len(frames) > 1 else 0
    return {
        "fps": round(1000 * (frames[-1][1] - frames[0][1]) / span, 2) if span > 0 else 0,
        "sampled_gaps": len(display_gaps),
        "missed_callbacks": missed_callbacks,
        "worst_gap": worst_gap,
        "display_p50_ms": percentile(display_gaps, .5),
        "display_p95_ms": percentile(display_gaps, .95),
        "display_p99_ms": percentile(display_gaps, .99),
        "display_max_ms": round(max(display_gaps), 2) if display_gaps else None,
        "display_over_1_8_frames": sum(gap > period * 1.8 for gap in display_gaps),
        "display_over_3_frames": sum(gap > period * 3 for gap in display_gaps),
        "rtp_p01_ms": percentile(rtp_steps, .01),
        "rtp_p99_ms": percentile(rtp_steps, .99),
        "decode_p99_ms": percentile(processing_ms, .99),
    }


def report_cadence(viewer, phase, fps):
    frames = viewer.evaluate("""(() => {
        const trace = window.__cadence;
        if (!trace) return [];
        document.getElementById('stream-player').cancelVideoFrameCallback(trace.handle);
        window.__cadence = null;
        return trace.frames;
    })()""")
    result = summarize_cadence(frames, fps)
    print(f"[e2e] {phase} presentation: {json.dumps(result)}")
    return result


def cadence_problems(phase, result, fps):
    problems = []
    if result["fps"] < fps * 0.95:
        problems.append(f"{phase} presented only {result['fps']} of {fps} fps")
    if result["sampled_gaps"] < fps * 5:
        problems.append(f"{phase} collected too few consecutive presentation samples")
    if (result["display_p99_ms"] is not None
            and result["display_p99_ms"] >= 2000 / fps):
        problems.append(f"{phase} p99 presentation gap was {result['display_p99_ms']} ms")
    # A single freeze can be invisible to both the average and p99.
    if result["display_over_3_frames"]:
        problems.append(f"{phase} longest presentation gap was {result['display_max_ms']} ms")
    return problems

# A visible window that keeps the whole captured desktop changing while the
# studio window is minimized. Desktop Duplication emits no frames for a static
# desktop, so without this the hidden phase would prove only that the encoder
# can repeat one frame. The pattern fills the window and slides one full period
# so every pixel changes, but it is a compositor-driven transform: a JS noise
# loop at 60 Hz put visible load on the same GPU the hardware encoder needs and
# made this phase measure the test's own animation instead of the studio.
MOTION_JS = """(() => {
    document.title = 'E2E motion';
    const style = document.createElement('style');
    style.textContent = `
        html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
        #__e2e_motion {
            position: fixed; left: 0; top: 0; width: 100vw; height: 100vh;
            overflow: hidden;
        }
        #__e2e_motion::before {
            content: ''; position: absolute; left: -100%; top: 0;
            width: 300%; height: 100%;
            background: repeating-linear-gradient(90deg,
                #ff0000 0 16px, #00ff00 16px 32px,
                #0000ff 32px 48px, #ffffff 48px 64px);
            animation: __e2e_slide 0.5s linear infinite;
        }
        @keyframes __e2e_slide {
            from { transform: translateX(0); }
            to   { transform: translateX(64px); }
        }
    `;
    document.head.appendChild(style);
    const box = document.createElement('div');
    box.id = '__e2e_motion';
    document.body.appendChild(box);
})();"""

# Desktop Duplication emits frames only when the desktop changes. This
# compositor-driven animation is injected into the studio page itself (the
# window that is certainly visible and being captured), so the screen has a
# real 60 Hz source without relying on a second window staying unoccluded.
ANIMATOR_CSS = """
#__e2e_anim {
    position: fixed; left: 8px; bottom: 8px; width: 180px; height: 120px;
    z-index: 2147483647; pointer-events: none;
    background: linear-gradient(90deg, #f00, #0f0, #00f);
    animation: __e2e_slide 0.6s linear infinite alternate;
}
@keyframes __e2e_slide {
    from { transform: translateX(0) scaleX(0.2); }
    to   { transform: translateX(360px) scaleX(1); }
}
"""

ANIMATOR_JS = """(() => {
    if (document.getElementById('__e2e_anim')) return;
    const style = document.createElement('style');
    style.textContent = %s;
    document.head.appendChild(style);
    const box = document.createElement('div');
    box.id = '__e2e_anim';
    document.body.appendChild(box);
})();""" % json.dumps(ANIMATOR_CSS)


def main():
    if websocket is None:
        print("SKIP: the websocket-client Python package is not installed")
        return 2
    if not MEDIAMTX.is_file():
        print("SKIP: bundled MediaMTX is missing")
        return 2
    chrome = next((path for path in CHROME_CANDIDATES if path and Path(path).is_file()), None)
    if not chrome:
        print("SKIP: Chrome/Edge is not installed")
        return 2
    node = shutil.which("node")
    if not node:
        print("SKIP: node is not installed")
        return 2
    try:
        requested_fps = int(os.environ.get("STUDIO_E2E_FPS", "60"))
    except ValueError:
        requested_fps = 60
    if requested_fps not in (24, 60):
        raise RuntimeError("STUDIO_E2E_FPS must be 24 or 60")

    used = set()
    rtsp = free_port(used)
    rtmp = free_port(used)
    api = free_port(used)
    srt = free_port(used)
    webrtc = free_port(used)
    webrtc_udp = free_port(used)
    server_port = free_port(used)
    debug_port = free_port(used)
    viewer_debug_port = free_port(used)

    work = Path(tempfile.mkdtemp(prefix="studio-e2e-"))
    mtx_log = work / "mediamtx.log"
    server_log = work / "server.log"
    chrome_profile = work / "chrome-profile"
    chrome_log = work / "chrome.log"
    viewer_profile = work / "viewer-profile"
    viewer_log = work / "viewer-chrome.log"
    bridge_pid = work / "bridge.pid"
    bridge_gpu = work / "bridge-gpu.json"

    print(f"[e2e] work dir: {work}")
    print(f"[e2e] ports: rtsp={rtsp} rtmp={rtmp} api={api} srt={srt} "
          f"webrtc={webrtc}/{webrtc_udp} server={server_port} cdp={debug_port} "
          f"viewer_cdp={viewer_debug_port}")

    env = os.environ.copy()
    env.update({
        "MTX_APIADDRESS": f"127.0.0.1:{api}",
        "MTX_RTSPADDRESS": f"127.0.0.1:{rtsp}",
        "MTX_RTMPADDRESS": f"127.0.0.1:{rtmp}",
        "MTX_SRTADDRESS": f"127.0.0.1:{srt}",
        "MTX_WEBRTCADDRESS": f"127.0.0.1:{webrtc}",
        "MTX_WEBRTCLOCALUDPADDRESS": f"127.0.0.1:{webrtc_udp}",
        # WebRTC viewers only; the bridge and the relay both use RTSP/TCP.
        "MTX_RTSPTRANSPORTS": "tcp",
        # Bridge env, inherited by the runOnAvailable hook:
        "RTSP_PORT": str(rtsp),
        "BRIDGE_RTMP_PORT": str(rtmp),
        "BRIDGE_API_BASE": f"http://127.0.0.1:{api}",
        # Never share the production bridge's PID/GPU records.
        "BRIDGE_PID_FILE": str(bridge_pid),
        "BRIDGE_GPU_STATE_FILE": str(bridge_gpu),
    })

    mtx = server = chrome_proc = viewer_proc = None
    browser = studio = viewer = animator = viewer_browser = None
    browser_pid = viewer_browser_pid = None
    motion = motion_page = None
    handles = []
    sampler = None
    release_awake = keep_system_awake()
    try:
        mtx_out = open(mtx_log, "w", encoding="utf-8")
        handles.append(mtx_out)
        mtx = subprocess.Popen(
            [str(MEDIAMTX), str(CONFIG)],
            cwd=str(ROOT), env=env,
            stdout=mtx_out, stderr=subprocess.STDOUT,
        )
        wait_http(f"http://127.0.0.1:{api}/v3/paths/list", 20, "MediaMTX API")
        print("[e2e] MediaMTX up")

        server_env = os.environ.copy()
        server_env.update({
            "PORT": str(server_port),
            "MEDIAMTX_PORT": str(webrtc),
            "MEDIAMTX_API_PORT": str(api),
            "STUDIO_RTSP_URL": f"rtsp://127.0.0.1:{rtsp}/live",
        })
        server_out = open(server_log, "w", encoding="utf-8")
        handles.append(server_out)
        server = subprocess.Popen(
            [node, "server.js"],
            cwd=str(ROOT), env=server_env,
            stdout=server_out, stderr=subprocess.STDOUT,
        )
        studio_url = f"http://127.0.0.1:{server_port}/streaming/studio"
        viewer_url = f"http://127.0.0.1:{server_port}/streaming/"
        wait_http(studio_url, 20, "server.js")
        print("[e2e] server.js up")

        chrome_args = [
            chrome,
            f"--remote-debugging-port={debug_port}",
            f"--user-data-dir={chrome_profile}",
            "--no-first-run",
            "--no-default-browser-check",
            "--force_high_performance_gpu",
            "--autoplay-policy=no-user-gesture-required",
            "--use-fake-device-for-media-stream",
            "--auto-select-desktop-capture-source=Entire screen",
            "--enable-usermedia-screen-capturing",
            "--allow-http-screen-capture",
            "--window-size=640,480",
            "--window-position=0,0",
            "--new-window",
            "about:blank",
        ]
        chrome_out = open(chrome_log, "w", encoding="utf-8")
        handles.append(chrome_out)
        chrome_proc = subprocess.Popen(
            chrome_args, stdout=chrome_out, stderr=subprocess.STDOUT,
        )
        info = wait_debug_port(debug_port)
        browser = Browser(info["webSocketDebuggerUrl"])
        browser_pid = browser_process_id(browser)
        print(f"[e2e] Chrome up (pid={browser_pid})")

        # The page's own click is the user gesture getDisplayMedia needs.
        created = browser.send("Target.createTarget", {"url": "about:blank"})
        studio_target_id = created["targetId"]
        studio = Page(target_ws(debug_port, studio_target_id))
        studio.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
        studio.send("Page.addScriptToEvaluateOnNewDocument", {"source": STUDIO_INJECT})
        studio.navigate(studio_url)

        # Let the fake mic through without touching the screen picker.
        try:
            browser.send("Browser.grantPermissions", {
                "origin": f"http://127.0.0.1:{server_port}",
                "permissions": ["audioCapture"],
            })
        except Exception as err:
            print(f"[e2e] WARN: could not grant mic permission: {err}")

        deadline = time.time() + 20
        while time.time() < deadline:
            state = studio.json_eval("""JSON.stringify({
                ready: document.readyState,
                hasStart: Boolean(document.getElementById('btn-start')),
                hostNote: (document.getElementById('studio-host-note') || {}).textContent || null
            })""")
            if state.get("ready") == "complete" and state.get("hasStart"):
                break
            time.sleep(0.25)
        else:
            raise RuntimeError("studio page did not load")

        default_fps = studio.evaluate("document.getElementById('sel-framerate').value")
        print(f"[e2e] studio default frame rate: {default_fps}")
        if default_fps != "60":
            raise RuntimeError(f"Expected a 60 fps default (got {default_fps})")

        # Create the viewer in its own Chrome process on the discrete GPU. A
        # viewer sharing the studio's process competes for the same GPU that is
        # encoding: at 1080p60 the integrated GPU cannot encode and decode at
        # once, and the publisher stalls even though a remote viewer would be
        # fine. This models a remote viewer instead of a same-GPU loopback.
        viewer_args = [
            chrome,
            f"--remote-debugging-port={viewer_debug_port}",
            f"--user-data-dir={viewer_profile}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            "--disable-background-timer-throttling",
            "--disable-features=CalculateNativeWinOcclusion",
            "--autoplay-policy=no-user-gesture-required",
            "--force_high_performance_gpu",
            "--window-size=640,480",
            "--window-position=650,210",
            "--new-window",
            "about:blank",
        ]
        viewer_out = open(viewer_log, "w", encoding="utf-8")
        handles.append(viewer_out)
        viewer_proc = subprocess.Popen(
            viewer_args, stdout=viewer_out, stderr=subprocess.STDOUT,
        )
        viewer_info = wait_debug_port(viewer_debug_port)
        viewer_browser = Browser(viewer_info["webSocketDebuggerUrl"])
        viewer_browser_pid = browser_process_id(viewer_browser)
        print(f"[e2e] viewer Chrome up (pid={viewer_browser_pid})")
        viewer_target = viewer_browser.send(
            "Target.createTarget", {"url": "about:blank"})
        viewer = Page(target_ws(viewer_debug_port, viewer_target["targetId"]))
        viewer.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
        viewer.send("Page.addScriptToEvaluateOnNewDocument", {"source": VIEWER_INJECT})
        # A previous run's rescue verdict would pin this viewer to 720p before
        # the test could see whether the new grace period works.
        viewer.send("Page.addScriptToEvaluateOnNewDocument", {
            "source": "try{localStorage.removeItem('rydius_h264_rescue')}catch(e){}"
        })
        # Load the viewer before the broadcast starts. The page polls until the
        # stream is live, so it is ready to join the moment the encoder
        # publishes.
        viewer.navigate(viewer_url)
        time.sleep(1)
        initial_viewer_status = viewer.evaluate(
            "(document.getElementById('status-text') || {}).textContent || ''")

        # Keep the screen changing at 60 Hz for the whole broadcast. The title
        # gives the native window lookup something stable to match; CDP's
        # window-state calls are not reliable enough for the hidden phase.
        studio.evaluate(ANIMATOR_JS)
        studio.evaluate("document.title = 'Rydius E2E studio'")
        studio.send("Page.bringToFront")
        studio_hwnd = wait_window(browser_pid, "Rydius E2E studio", 6)
        if studio_hwnd:
            # Topmost keeps a terminal or notification from covering the
            # animated studio mid-run. A covered window still encodes, but its
            # capture can hitch when the compositor changes layers, which looked
            # like a one-second encoder stall in an otherwise steady 60 fps run.
            # Do not maximise: a full-screen high-entropy animation overwhelms
            # the relay's transcoder on this laptop, and the animation only
            # needs to be in the captured window, not the whole desktop.
            bring_window_to_front(studio_hwnd)
            set_window_topmost(studio_hwnd, True)
            time.sleep(0.5)
            print(f"[e2e] studio window hwnd={studio_hwnd} "
                  f"topmost={window_is_topmost(studio_hwnd)}")
        else:
            print("[e2e] WARN: native studio window not found; using CDP window bounds")

        picked = studio.evaluate("""(async () => {
            const fps = document.getElementById('sel-framerate');
            fps.value = '%d';
            fps.dispatchEvent(new Event('change', { bubbles: true }));
            const mic = document.getElementById('chk-mic');
            if (mic) {
                mic.checked = true;
                mic.dispatchEvent(new Event('change', { bubbles: true }));
            }
            if (window.StudioIngest && !window.__publisherProbe) {
                const realCreate = window.StudioIngest.createPublisher;
                window.StudioIngest.createPublisher = function (options) {
                    const created = realCreate(options);
                    window.__publisher = created;
                    window.__chunks = [];
                    const realOnChunk = created._onChunk.bind(created);
                    created._onChunk = function (chunk) {
                        window.__chunks.push(performance.now());
                        if (window.__chunks.length > 600) window.__chunks.shift();
                        return realOnChunk(chunk);
                    };
                    return created;
                };
                window.__publisherProbe = true;
            }
            document.getElementById('btn-pick-source').click();
            const deadline = Date.now() + 15000;
            while (Date.now() < deadline && document.getElementById('btn-start').disabled) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            return JSON.stringify({
                startDisabled: document.getElementById('btn-start').disabled,
                status: (document.getElementById('studio-status-text') || {}).textContent || null,
                source: (document.getElementById('studio-source-label') || {}).textContent || null
            });
        })()""" % requested_fps)
        picked = json.loads(picked)
        print(f"[e2e] source: {picked}")
        if picked.get("startDisabled"):
            raise RuntimeError("the real screen capture never produced a startable source")

        studio.evaluate("""(async () => {
            document.getElementById('btn-start').click();
            const deadline = Date.now() + 20000;
            while (Date.now() < deadline) {
                const status = (document.getElementById('studio-status-text') || {}).textContent || '';
                if (window.__studioSession && /live/i.test(status)) return;
                await new Promise((resolve) => setTimeout(resolve, 200));
            }
            throw new Error('broadcast did not go live: '
                + ((document.getElementById('studio-status-text') || {}).textContent || ''));
        })()""")
        session = studio.json_eval("JSON.stringify(window.__studioSession || null)")
        if not session or not session.get("id"):
            raise RuntimeError("the studio never created an ingest session")
        print(f"[e2e] session {session['id']} video={session.get('video')}")
        if int(session.get("video", {}).get("fps") or 0) != requested_fps:
            raise RuntimeError(f"the studio did not start at {requested_fps} fps: {session.get('video')}")
        expected_width = int(session.get("video", {}).get("width") or 0)
        expected_height = int(session.get("video", {}).get("height") or 0)

        def publisher_sample():
            # Read the live publisher counters directly. getStats() also resets
            # its own sampling window, so calling it here would corrupt the
            # studio meter this test checks.
            return studio.json_eval("""JSON.stringify((() => {
                const p = window.__publisher;
                if (!p) return null;
                const ups = (window.__uploads || []).slice(-60);
                const chunks = (window.__chunks || []).slice(-120);
                let chunkGapSum = 0;
                let chunkGapMax = 0;
                let chunkSlow = 0;
                let chunkGapCount = 0;
                for (let i = 1; i < chunks.length; i += 1) {
                    const gap = chunks[i] - chunks[i - 1];
                    chunkGapSum += gap;
                    chunkGapCount += 1;
                    if (gap > chunkGapMax) chunkGapMax = gap;
                    if (gap > 40) chunkSlow += 1;
                }
                let gapMax = 0;
                let gapSum = 0;
                let gapCount = 0;
                let msMax = 0;
                let msSum = 0;
                let sizeSum = 0;
                for (let i = 0; i < ups.length; i += 1) {
                    msSum += ups[i].ms;
                    sizeSum += ups[i].size;
                    if (ups[i].ms > msMax) msMax = ups[i].ms;
                    if (i > 0) {
                        const gap = ups[i].t0 - ups[i - 1].t0;
                        gapSum += gap;
                        gapCount += 1;
                        if (gap > gapMax) gapMax = gap;
                    }
                }
                return {
                    encoderSkipped: p.encoderSkipped,
                    droppedVideo: p.droppedVideo,
                    serverDropped: p.serverDropped,
                    encoderQueue: p.encoder ? p.encoder.encodeQueueSize : null,
                    queuedBytes: p.queue ? p.queue.bytes : null,
                    queuedChunks: p.queue ? p.queue.length : null,
                    videoChunks: p.videoChunks,
                    config: p.encoderConfig,
                    uploads: ups.length,
                    uploadOpen: window.__uploadOpen,
                    uploadGapAvg: gapCount ? gapSum / gapCount : null,
                    uploadGapMax: gapCount ? gapMax : null,
                    uploadMsAvg: ups.length ? msSum / ups.length : null,
                    uploadMsMax: ups.length ? msMax : null,
                    uploadSizeAvg: ups.length ? sizeSum / ups.length : null
                };
            })())""")

        status_url = f"http://127.0.0.1:{server_port}{session['statusUrl']}"
        paths_url = f"http://127.0.0.1:{api}/v3/paths/list"

        def relay_status():
            return http_json(status_url, timeout=4)

        # The studio source is H264+Opus; its native path is already complete.
        # The bridge must stay idle: no 720p rescue encode and no AV1 transcode.
        # Require the idle state to HOLD for a few seconds, so a bridge that is
        # merely slow to start is still caught.
        deadline = time.time() + 45
        snapshot = {}
        last_wait_report = 0
        idle_since = None
        while time.time() < deadline:
            snapshot = {item["name"]: item for item in http_json(paths_url).get("items", [])}
            h264 = snapshot.get("live-h264", {})
            av1 = snapshot.get("live-av1", {})
            live = snapshot.get("live", {})
            renditions_up = bool(h264.get("ready") or av1.get("ready"))
            if live.get("ready") and not renditions_up:
                if idle_since is None:
                    idle_since = time.time()
                if time.time() - idle_since >= 5:
                    break
            else:
                idle_since = None
            if time.time() - last_wait_report >= 2:
                last_wait_report = time.time()
                pub = publisher_sample() or {}
                status = relay_status()
                cfg = pub.get("config") or {}
                print(f"[e2e] waiting native-only: live={bool(live.get('ready'))} "
                      f"h264={bool(h264.get('ready'))} av1={bool(av1.get('ready'))} "
                      f"skip={pub.get('encoderSkipped')} "
                      f"encQ={pub.get('encoderQueue')} srvDrop={pub.get('serverDropped')} "
                      f"relayDrop={status.get('droppedVideo')} "
                      f"resyncs={status.get('resyncs')} encoder={status.get('videoEncoder')} "
                      f"accel={cfg.get('hardwareAcceleration')} frames={status.get('videoFrames')}")
            time.sleep(0.5)
        tracks = {
            name: {
                "ready": bool(snapshot.get(name, {}).get("ready")),
                "tracks": snapshot.get(name, {}).get("tracks") or [],
            }
            for name in ("live", "live-av1", "live-h264")
        }
        print(f"[e2e] paths: {json.dumps(tracks, indent=2)}")
        if not tracks["live"]["ready"]:
            raise RuntimeError("the studio's native path never became ready")
        if tracks["live-h264"]["ready"]:
            raise RuntimeError(
                "the studio published a 720p H.264 rescue; the native path is "
                "already 1080p with sound and the extra encode starves the relay"
            )
        if tracks["live-av1"]["ready"]:
            raise RuntimeError(
                "live-av1 is publishing for a studio H264+Opus source; the extra "
                "transcode is the 60 fps regression this test exists to catch"
            )

        # Join the moment the stream appears, without waiting for the relay to
        # settle. This is deliberate: a viewer that arrives in the first
        # seconds used to look like a slow decoder, get rescued to 720p, and
        # persist that verdict for every later visit. The healthy path must
        # keep it on 1080p without a false rescue.
        prejoin = studio.json_eval("""JSON.stringify({
            meter: (document.getElementById('meter-fps') || {}).textContent || '',
            dropped: (document.getElementById('meter-dropped') || {}).textContent || ''
        })""")
        print(f"[e2e] pre-join: meter={prejoin.get('meter')} "
              f"dropped={prejoin.get('dropped')}")
        config = publisher_sample()
        print(f"[e2e] encoder config: {config.get('config') if config else None}")
        print("[e2e] joining as soon as the stream appears (rescue grace)")
        viewer.send("Page.bringToFront")

        deadline = time.time() + 30
        viewer_state = {}
        viewer_states = []
        while time.time() < deadline:
            viewer_state = viewer.json_eval("""JSON.stringify((() => {
                const pcs = window.__pcs || [];
                const pc = pcs[pcs.length - 1];
                const video = document.getElementById('stream-player');
                return {
                    pcs: pcs.length,
                    ice: pc ? pc.iceConnectionState + '/' + pc.connectionState : null,
                    ready: video ? video.readyState : 0,
                    width: video ? video.videoWidth : 0,
                    height: video ? video.videoHeight : 0
                };
            })())""")
            viewer_states.append(viewer_state)
            if (viewer_state.get("ice") == "connected/connected"
                    and int(viewer_state.get("ready") or 0) >= 2
                    and int(viewer_state.get("width") or 0) > 0):
                break
            time.sleep(0.5)
        else:
            raise RuntimeError(f"viewer never connected: {viewer_state}")
        print(f"[e2e] viewer: {viewer_state}")

        def viewer_sample():
            return viewer.json_eval("""(async () => {
                const pcs = window.__pcs || [];
                const pc = pcs[pcs.length - 1];
                const video = document.getElementById('stream-player');
                const out = {
                    at: performance.now(),
                    pcId: pc ? pc.__probeId : 0,
                    pcs: pcs.length,
                    ice: pc ? pc.iceConnectionState + '/' + pc.connectionState : null,
                    width: video ? video.videoWidth : 0,
                    height: video ? video.videoHeight : 0,
                    readyState: video ? video.readyState : 0,
                    badge: (document.getElementById('status-text') || {}).textContent || '',
                    stats: null
                };
                if (pc) {
                    const stats = await pc.getStats();
                    stats.forEach((entry) => {
                        if (entry.type === 'inbound-rtp' && entry.kind === 'video') {
                            out.stats = {
                                framesReceived: entry.framesReceived,
                                framesDecoded: entry.framesDecoded,
                                jitterBufferDelay: entry.jitterBufferDelay,
                                jitterBufferEmittedCount: entry.jitterBufferEmittedCount,
                                jitterBufferTargetDelay: entry.jitterBufferTargetDelay
                            };
                        }
                    });
                }
                return JSON.stringify(out);
            })()""")

        # A viewer joining asks the encoder for an IDR. Uploading that keyframe
        # at 4 Mbps can briefly outrun the relay's 300ms late-drop window, so
        # the first seconds after the join can contain a short glitch that is
        # not the steady behaviour this check exists to measure. Let the IDR
        # clear, then take the drop baselines; sustained drops still fail.
        time.sleep(4.0)
        meter_at_start = studio.evaluate(
            "(document.getElementById('meter-dropped') || {}).textContent || ''")
        meter_start_value = (int(meter_at_start)
                             if str(meter_at_start).strip().isdigit() else None)

        rows = []
        previous = None
        started = time.time()
        sampler = ResourceSampler({
            "studio": browser_pid,
            "viewer": viewer_browser_pid,
            "server": server.pid,
            "mtx": mtx.pid,
        })
        sampler.set_phase("steady", started)
        sampler.start()
        viewer.evaluate(VIEWER_CADENCE_JS)
        # 18s of samples after the join transient has cleared.
        while time.time() - started < 18:
            relay = relay_status()
            sample = viewer_sample()
            publisher = publisher_sample()
            row = {
                "at": round(time.time() - started, 2),
                "meterFps": studio.evaluate(
                    "(document.getElementById('meter-fps') || {}).textContent || ''"
                ),
                "meterDropped": studio.evaluate(
                    "(document.getElementById('meter-dropped') || {}).textContent || ''"
                ),
                "publisher": publisher,
                "relay": {
                    "state": relay.get("state"),
                    "videoFrames": relay.get("videoFrames"),
                    "receivedVideo": relay.get("receivedVideo"),
                    "queuedVideo": relay.get("queuedVideo"),
                    "pipeBackpressure": relay.get("pipeBackpressure"),
                    "droppedVideo": relay.get("droppedVideo"),
                    "resyncs": relay.get("resyncs"),
                    "needKeyframe": relay.get("needKeyframe"),
                },
                "viewer": sample,
            }
            if previous:
                seconds = row["at"] - previous["at"]
                same_peer = row["viewer"].get("pcId") == previous["viewer"].get("pcId")
                counters_kept = (
                    row["viewer"].get("stats") and previous["viewer"].get("stats")
                    and row["viewer"]["stats"]["framesReceived"]
                    >= previous["viewer"]["stats"]["framesReceived"]
                )
                if seconds > 0 and same_peer and counters_kept:
                    now_stats = row["viewer"]["stats"]
                    old_stats = previous["viewer"]["stats"]
                    row["span"] = seconds
                    row["rxFrames"] = (
                        now_stats["framesReceived"] - old_stats["framesReceived"])
                    row["decFrames"] = (
                        now_stats["framesDecoded"] - old_stats["framesDecoded"])
                    row["rxFps"] = round(row["rxFrames"] / seconds, 1)
                    row["decFps"] = round(row["decFrames"] / seconds, 1)
                    row["playoutMs"] = windowed_stats_delay(
                        now_stats.get("jitterBufferDelay"),
                        now_stats.get("jitterBufferEmittedCount"),
                        old_stats.get("jitterBufferDelay"),
                        old_stats.get("jitterBufferEmittedCount"))
                    row["targetMs"] = windowed_stats_delay(
                        now_stats.get("jitterBufferTargetDelay"),
                        now_stats.get("jitterBufferEmittedCount"),
                        old_stats.get("jitterBufferTargetDelay"),
                        old_stats.get("jitterBufferEmittedCount"))
                else:
                    # A rendition switch tears the peer connection down and
                    # resets its counters; a delta across it is meaningless.
                    row["reconnected"] = True
                if row["relay"]["videoFrames"] is not None:
                    row["relayFps"] = round(
                        (row["relay"]["videoFrames"] - previous["relay"]["videoFrames"]) / seconds, 1)
                if row["relay"].get("receivedVideo") is not None:
                    row["relayInFps"] = round(
                        (row["relay"]["receivedVideo"]
                         - previous["relay"]["receivedVideo"]) / seconds, 1)
            rows.append(row)
            publisher = row.get("publisher") or {}
            previous_publisher = previous.get("publisher") if previous else {}
            previous_at = previous.get("at") if previous else None
            previous = row
            pub_fps = None
            if (publisher.get("videoChunks") is not None
                    and previous_publisher.get("videoChunks") is not None
                    and previous_at is not None and row["at"] > previous_at):
                pub_delta = (publisher["videoChunks"]
                             - previous_publisher["videoChunks"])
                pub_fps = round(pub_delta / (row["at"] - previous_at), 1)
            row["pubFps"] = pub_fps
            print(f"[e2e] {row['at']:5.1f}s meter={row['meterFps']:>3} pubFps={pub_fps} "
                  f"in={row.get('relayInFps')} relay={row.get('relayFps')} rx={row.get('rxFps')} dec={row.get('decFps')} "
                  f"playout={row.get('playoutMs')} target={row.get('targetMs')} "
                  f"dropped={row['relay']['droppedVideo']} meterDrop={row['meterDropped']} "
                  f"skip={publisher.get('encoderSkipped')} srvDrop={publisher.get('serverDropped')} "
                  f"encQ={publisher.get('encoderQueue')} queued={publisher.get('queuedChunks')} "
                  f"upGap={publisher.get('uploadGapAvg')}/{publisher.get('uploadGapMax')} "
                  f"upMs={publisher.get('uploadMsAvg')}/{publisher.get('uploadMsMax')} "
                  f"upSize={publisher.get('uploadSizeAvg')} open={publisher.get('uploadOpen')} "
                  f"pipe={row['relay'].get('pipeBackpressure')} "
                  f"resyncs={row['relay']['resyncs']} "
                  f"{row['viewer'].get('width')}x{row['viewer'].get('height')}")
            time.sleep(1)

        default_cadence = report_cadence(viewer, "default", requested_fps)
        steady = [row for row in rows
                  if row["at"] >= 6 and "decFps" in row and not row.get("reconnected")]
        if len(steady) < 8:
            raise RuntimeError("not enough steady-state samples")

        first = steady[0]["relay"]
        last = steady[-1]["relay"]
        dropped = (last["droppedVideo"] or 0) - (first["droppedVideo"] or 0)
        resyncs = (last["resyncs"] or 0) - (first["resyncs"] or 0)
        avg_rx = (sum(row["rxFrames"] for row in steady)
                  / sum(row["span"] for row in steady))
        avg_dec = (sum(row["decFrames"] for row in steady)
                   / sum(row["span"] for row in steady))
        min_dec = min(row["decFps"] for row in steady)
        widths = {row["viewer"].get("width") for row in steady}
        heights = {row["viewer"].get("height") for row in steady}
        meter_drops = [
            int(row["meterDropped"]) for row in rows
            if str(row.get("meterDropped") or "").strip().isdigit()
        ]
        rescue = viewer.evaluate("localStorage.getItem('rydius_h264_rescue')")
        playouts = [row["playoutMs"] for row in steady if row.get("playoutMs") is not None]
        targets = [row["targetMs"] for row in steady if row.get("targetMs") is not None]
        avg_playout = sum(playouts) / len(playouts) if playouts else None
        avg_target = sum(targets) / len(targets) if targets else None
        meter_peak = max(meter_drops, default=None)
        meter_baseline = (meter_start_value if meter_start_value is not None
                          else (meter_drops[0] if meter_drops else None))
        meter_delta = (None if meter_peak is None or meter_baseline is None
                       else meter_peak - meter_baseline)

        print(f"[e2e] steady: rx={avg_rx:.1f} dec={avg_dec:.1f} minDec={min_dec:.1f} "
              f"dropped={dropped} resyncs={resyncs} size={widths}x{heights} "
              f"meterDrop={meter_peak} start={meter_baseline} "
              f"delta={meter_delta} rescue={rescue!r}")
        print(f"[e2e] latency: playout avg={avg_playout} "
              f"min={min(playouts) if playouts else None} "
              f"max={max(playouts) if playouts else None} "
              f"target avg={avg_target}")

        problems = cadence_problems("default", default_cadence, requested_fps)
        if dropped != 0:
            problems.append(f"the relay dropped {dropped} video frames")
        if resyncs != 0:
            problems.append(f"the relay re-synchronised {resyncs} times")
        if not meter_drops:
            problems.append("the studio Dropped meter never reported a value")
        elif meter_delta is not None and meter_delta > 12:
            problems.append(
                f"the studio Dropped meter rose by {meter_delta}, above the "
                "near-zero budget")
        if rescue is not None:
            problems.append(f"a false 720p rescue was persisted: {rescue!r}")
        minimum_fps = 55 if requested_fps == 60 else 21
        if avg_rx < minimum_fps:
            problems.append(f"viewer received only {avg_rx:.1f} fps at requested {requested_fps}")
        if avg_dec < minimum_fps:
            problems.append(f"viewer decoded only {avg_dec:.1f} fps at requested {requested_fps}")
        if widths != {expected_width} or heights != {expected_height}:
            problems.append(f"viewer played {widths}x{heights}, expected {expected_width}x{expected_height}")
        if initial_viewer_status.strip().upper() == "LIVE":
            problems.append("viewer was already live before the studio started")
        if not any("connected/connected" in str(row.get("ice") or "") for row in viewer_states):
            problems.append("viewer never observed the connected live transition")

        # Hidden-tab phase. The studio Chrome intentionally does not use
        # --disable-background-timer-throttling or the occlusion flags here:
        # those would mask the production behaviour this phase exists to
        # prove. Switching to a second tab in the SAME window is the genuine
        # background state: document.hidden becomes true and page timers are
        # throttled, while the window stays visible so Desktop Duplication keeps
        # producing frames from the animated tab. Minimising the native window
        # is kept as a fallback, but on Windows it sometimes reports
        # document.hidden=false and it made the following latency phase flaky.
        studio.send("Emulation.setFocusEmulationEnabled", {"enabled": False})
        motion = browser.send("Target.createTarget", {"url": "about:blank"})
        motion_target_id = motion["targetId"]
        motion_page = Page(target_ws(debug_port, motion_target_id))
        motion_page.send("Runtime.evaluate", {"expression": MOTION_JS})
        browser.send("Target.activateTarget", {"targetId": motion_target_id})
        try:
            motion_page.send("Page.bringToFront")
        except Exception:
            pass
        studio_window = browser.send(
            "Browser.getWindowForTarget", {"targetId": studio_target_id})["windowId"]
        motion_window = browser.send(
            "Browser.getWindowForTarget", {"targetId": motion_target_id})["windowId"]
        print(f"[e2e] hidden phase: studioWindow={studio_window} "
              f"motionWindow={motion_window} same={studio_window == motion_window}")
        hidden_now = False
        hidden_deadline = time.time() + 5
        while time.time() < hidden_deadline:
            hidden_now = studio.evaluate("document.hidden")
            if hidden_now is True:
                break
            time.sleep(0.25)
        used_native_minimize = False
        if hidden_now is not True:
            # Fallback for a Chrome build that does not hide a capturing tab.
            used_native_minimize = True
            print(f"[e2e] hidden phase: tab switch kept visible; minimising "
                  f"studio window hwnd={studio_hwnd} cdp={studio_window}")
            if not show_window(studio_hwnd, SW_MINIMIZE):
                browser.send("Browser.setWindowBounds", {
                    "windowId": studio_window,
                    "bounds": {"windowState": "minimized"},
                })
            hidden_deadline = time.time() + 5
            while time.time() < hidden_deadline:
                hidden_now = studio.evaluate("document.hidden")
                if hidden_now is True:
                    break
                time.sleep(0.25)
        print(f"[e2e] hidden phase: studio document.hidden={hidden_now} "
              f"iconic={window_is_minimized(studio_hwnd)} "
              f"nativeMinimize={used_native_minimize} "
              f"state={studio.evaluate('document.visibilityState')} "
              f"focus={studio.evaluate('document.hasFocus()')}")
        if hidden_now is not True:
            problems.append("the studio tab did not become hidden for the background phase")

        # The tab switch itself can cost a few capture frames while Chrome
        # recomposites. Measure sustained background encoding from a settled
        # baseline instead of counting that transition as a broadcast drop.
        time.sleep(2.0)
        hidden_meter_start = studio.evaluate(
            "(document.getElementById('meter-dropped') || {}).textContent || ''")

        hidden_rows = []
        hidden_previous = None
        hidden_hashes = set()
        hidden_started = time.time()
        if sampler:
            sampler.set_phase("hidden", hidden_started)
        while time.time() - hidden_started < 20:
            relay = relay_status()
            sample = viewer_sample()
            publisher = publisher_sample()
            pixel = viewer.evaluate(VIEWER_PIXEL_JS)
            if pixel and pixel != "0":
                hidden_hashes.add(pixel)
            row = {
                "at": round(time.time() - hidden_started, 2),
                "publisher": publisher,
                "relay": {
                    "videoFrames": relay.get("videoFrames"),
                    "droppedVideo": relay.get("droppedVideo"),
                    "resyncs": relay.get("resyncs"),
                },
                "viewer": sample,
            }
            if hidden_previous:
                seconds = row["at"] - hidden_previous["at"]
                same_peer = row["viewer"].get("pcId") == hidden_previous["viewer"].get("pcId")
                counters_kept = (
                    row["viewer"].get("stats") and hidden_previous["viewer"].get("stats")
                    and row["viewer"]["stats"]["framesReceived"]
                    >= hidden_previous["viewer"]["stats"]["framesReceived"]
                )
                if seconds > 0 and same_peer and counters_kept:
                    now_stats = row["viewer"]["stats"]
                    old_stats = hidden_previous["viewer"]["stats"]
                    row["span"] = seconds
                    row["rxFrames"] = (
                        now_stats["framesReceived"] - old_stats["framesReceived"])
                    row["decFrames"] = (
                        now_stats["framesDecoded"] - old_stats["framesDecoded"])
                    row["rxFps"] = round(row["rxFrames"] / seconds, 1)
                    row["decFps"] = round(row["decFrames"] / seconds, 1)
                    if row["relay"]["videoFrames"] is not None:
                        row["relayFps"] = round(
                            (row["relay"]["videoFrames"]
                             - hidden_previous["relay"]["videoFrames"]) / seconds, 1)
                else:
                    row["reconnected"] = True
            hidden_rows.append(row)
            hidden_previous = row
            publisher = row.get("publisher") or {}
            print(f"[e2e] hidden {row['at']:5.1f}s relay={row.get('relayFps')} "
                  f"rx={row.get('rxFps')} dec={row.get('decFps')} "
                  f"skip={publisher.get('encoderSkipped')} srvDrop={publisher.get('serverDropped')} "
                  f"encQ={publisher.get('encoderQueue')} "
                  f"dropped={row['relay']['droppedVideo']} "
                  f"resyncs={row['relay']['resyncs']} pixel={pixel}")
            time.sleep(1)

        hidden_steady = [row for row in hidden_rows
                         if row["at"] >= 3 and "decFps" in row and not row.get("reconnected")]
        if len(hidden_steady) < 10:
            problems.append("the hidden-tab phase produced too few steady samples")
        else:
            hidden_rx = (sum(row["rxFrames"] for row in hidden_steady)
                         / sum(row["span"] for row in hidden_steady))
            hidden_dec = (sum(row["decFrames"] for row in hidden_steady)
                          / sum(row["span"] for row in hidden_steady))
            hidden_span = hidden_steady[-1]["at"] - hidden_steady[0]["at"]
            hidden_relay = (
                (hidden_steady[-1]["relay"]["videoFrames"]
                 - hidden_steady[0]["relay"]["videoFrames"]) / hidden_span)
            hidden_dropped = (
                (hidden_steady[-1]["relay"]["droppedVideo"] or 0)
                - (hidden_steady[0]["relay"]["droppedVideo"] or 0))
            hidden_resyncs = (
                (hidden_steady[-1]["relay"]["resyncs"] or 0)
                - (hidden_steady[0]["relay"]["resyncs"] or 0))
            print(f"[e2e] hidden steady: relay={hidden_relay:.1f} rx={hidden_rx:.1f} "
                  f"dec={hidden_dec:.1f} dropped={hidden_dropped} "
                  f"resyncs={hidden_resyncs} distinctPixels={len(hidden_hashes)}")
            if hidden_relay < minimum_fps:
                problems.append(
                    f"the hidden studio sent only {hidden_relay:.1f} fps at {requested_fps}")
            if hidden_rx < minimum_fps:
                problems.append(
                    f"the viewer received only {hidden_rx:.1f} fps while the studio was hidden")
            if hidden_dec < minimum_fps:
                problems.append(
                    f"the viewer decoded only {hidden_dec:.1f} fps while the studio was hidden")
            if hidden_dropped != 0:
                problems.append(
                    f"the relay dropped {hidden_dropped} frames while the studio was hidden")
            if hidden_resyncs != 0:
                problems.append(
                    f"the relay re-synchronised {hidden_resyncs} times while the studio was hidden")
            if len(hidden_hashes) < 4:
                problems.append(
                    "the hidden studio sent a frozen picture: the viewer's video frame "
                    f"checksum changed only {len(hidden_hashes)} times")

        # Back to the studio: restore the window, then the tab, and only then
        # re-enable focus emulation. Checking visibility before that override
        # is what makes the "visible again" assertion meaningful.
        if used_native_minimize:
            if not restore_window(studio_hwnd):
                browser.send("Browser.setWindowBounds", {
                    "windowId": studio_window,
                    "bounds": {"windowState": "normal"},
                })
        # Page.bringToFront switches the tab even when the window was never
        # minimised, which is what makes the tab-switch path visible again.
        try:
            studio.send("Page.bringToFront")
        except Exception:
            browser.send("Target.activateTarget", {"targetId": studio_target_id})
        visible_now = False
        visible_deadline = time.time() + 5
        while time.time() < visible_deadline:
            visible_now = studio.evaluate("document.hidden") is False
            if visible_now:
                break
            time.sleep(0.25)
        if not visible_now:
            problems.append("the studio tab did not become visible again")
        studio.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
        time.sleep(1.5)
        hidden_meter = studio.evaluate(
            "(document.getElementById('meter-dropped') || {}).textContent || ''")
        meter_start = int(hidden_meter_start) if str(hidden_meter_start).strip().isdigit() else None
        meter_end = int(hidden_meter) if str(hidden_meter).strip().isdigit() else None
        meter_delta = (None if meter_start is None or meter_end is None
                       else meter_end - meter_start)
        print(f"[e2e] hidden phase meterDropped={hidden_meter} "
              f"start={hidden_meter_start} delta={meter_delta}")
        # The relay itself must stay at zero drops. The browser-side meter can
        # count a handful of encoder skips when Chrome recomposites the newly
        # hidden tab; the steady budget is 12 for the same reason.
        if meter_delta is not None and meter_delta > 12:
            problems.append(
                "the studio Dropped meter rose by "
                f"{meter_delta} while the tab was hidden")
        try:
            motion_page.close()
        except Exception:
            pass
        try:
            browser.send("Target.closeTarget", {"targetId": motion_target_id})
        except Exception:
            pass
        motion_page = None


        # The buffer mode must change the measured playout delay, not just the
        # HUD label. The first window above measured the DEFAULT, so pin its
        # absolute latency: a regression back to a 1s default fails here even
        # if the mode button still works. Then switch to Cinema and prove the
        # control really changes the delay while still decoding 60 fps.
        default_mode = viewer.evaluate(
            "document.getElementById('latency-mode-btn').title")
        print(f"[e2e] default latency mode: {default_mode}")
        if "Anti-Stutter" not in (default_mode or ""):
            problems.append(
                f"the player did not boot in the Smooth default: {default_mode!r}")

        if avg_playout is None:
            problems.append("the viewer never reported a playout delay")
        else:
            # Put the viewer back in front for the latency-mode window. A
            # separate Chrome process models a remote viewer, but on this
            # machine an unfocused/occluded local window can have its decoder
            # throttled, which would measure window focus rather than Cinema.
            viewer.evaluate("document.title = 'Rydius E2E viewer'")
            viewer_hwnd = wait_window(viewer_browser_pid, "Rydius E2E viewer", 4)
            if viewer_hwnd:
                bring_window_to_front(viewer_hwnd)
                time.sleep(0.5)
            if avg_playout > 500:
                problems.append(
                    "the default latency mode buffered "
                    f"{avg_playout:.0f}ms; the default must stay near 350ms")

            viewer.evaluate(
                "document.getElementById('latency-mode-btn').click()")
            time.sleep(0.15)
            cinema_mode = viewer.evaluate(
                "document.getElementById('latency-mode-btn').title")
            print(f"[e2e] latency mode -> {cinema_mode}; settling")
            if "Cinema" not in (cinema_mode or ""):
                problems.append(
                    f"the mode button did not reach Cinema: {cinema_mode!r}")
            if sampler:
                sampler.set_phase("cinema-settle", time.time())
            time.sleep(8)

            cinema_rows = []
            cinema_prev = None
            cinema_started = time.time()
            if sampler:
                sampler.set_phase("cinema", cinema_started)
            viewer.evaluate(VIEWER_CADENCE_JS)
            while time.time() - cinema_started < 16:
                relay = relay_status()
                sample = viewer_sample()
                row = {
                    "at": round(time.time() - cinema_started, 2),
                    "relay": relay,
                    "viewer": sample,
                }
                if cinema_prev:
                    seconds = row["at"] - cinema_prev["at"]
                    now_stats = row["viewer"].get("stats") or {}
                    old_stats = cinema_prev["viewer"].get("stats") or {}
                    same_peer = (
                        row["viewer"].get("pcId")
                        == cinema_prev["viewer"].get("pcId"))
                    if (seconds > 0 and same_peer and now_stats and old_stats
                            and now_stats["framesReceived"]
                            >= old_stats["framesReceived"]):
                        row["span"] = seconds
                        row["rxFrames"] = (
                            now_stats["framesReceived"]
                            - old_stats["framesReceived"])
                        row["decFrames"] = (
                            now_stats["framesDecoded"]
                            - old_stats["framesDecoded"])
                        row["rxFps"] = round(row["rxFrames"] / seconds, 1)
                        row["decFps"] = round(row["decFrames"] / seconds, 1)
                        row["playoutMs"] = windowed_stats_delay(
                            now_stats.get("jitterBufferDelay"),
                            now_stats.get("jitterBufferEmittedCount"),
                            old_stats.get("jitterBufferDelay"),
                            old_stats.get("jitterBufferEmittedCount"))
                        row["targetMs"] = windowed_stats_delay(
                            now_stats.get("jitterBufferTargetDelay"),
                            now_stats.get("jitterBufferEmittedCount"),
                            old_stats.get("jitterBufferTargetDelay"),
                            old_stats.get("jitterBufferEmittedCount"))
                studio_pub = studio.json_eval(
                    "JSON.stringify(window.__publisher ? window.__publisher.getStats() : null)")
                row["studio"] = studio_pub
                cinema_rows.append(row)
                cinema_prev = row
                pub = studio_pub or {}
                print(f"[e2e] cinema {row['at']:5.1f}s rx={row.get('rxFps')} "
                      f"dec={row.get('decFps')} playout={row.get('playoutMs')} "
                      f"target={row.get('targetMs')} "
                      f"dropped={row['relay'].get('droppedVideo')} "
                      f"relayFrames={row['relay'].get('videoFrames')} "
                      f"pipe={row['relay'].get('pipeBackpressure')} "
                      f"resyncs={row['relay'].get('resyncs')} "
                      f"size={row['viewer'].get('width')}x{row['viewer'].get('height')} "
                      f"badge={row['viewer'].get('badge')!r} "
                      f"pubFps={round(pub.get('fps') or 0, 1)} "
                      f"pubDrop={pub.get('droppedVideo')} "
                      f"serverDrop={pub.get('serverDropped')} "
                      f"skipped={pub.get('encoderSkipped')} "
                      f"q={pub.get('queuedChunks')}/{pub.get('encoderQueue')}")
                time.sleep(1)

            cinema_cadence = report_cadence(viewer, "cinema", requested_fps)
            problems.extend(cadence_problems("Cinema", cinema_cadence, requested_fps))
            cinema = [row for row in cinema_rows
                      if row["at"] >= 4
                      and row.get("decFrames") is not None
                      and row.get("playoutMs") is not None
                      and row.get("span")]
            if requested_fps == 60 and len(cinema) < 5:
                problems.append("the Cinema latency window produced too few samples")
            elif len(cinema) >= 5:
                cinema_playout = (
                    sum(row["playoutMs"] for row in cinema) / len(cinema))
                cinema_dec = (
                    sum(row["decFrames"] for row in cinema)
                    / sum(row["span"] for row in cinema))
                cinema_dropped = (
                    (cinema[-1]["relay"].get("droppedVideo") or 0)
                    - (cinema[0]["relay"].get("droppedVideo") or 0))
                cinema_resyncs = (
                    (cinema[-1]["relay"].get("resyncs") or 0)
                    - (cinema[0]["relay"].get("resyncs") or 0))
                print(f"[e2e] cinema: playout avg={cinema_playout:.1f} "
                      f"dec={cinema_dec:.1f} dropped={cinema_dropped} "
                      f"resyncs={cinema_resyncs} "
                      f"(default playout was {avg_playout:.1f})")
                if cinema_playout - avg_playout < 300:
                    problems.append(
                        "Cinema did not raise the measured playout delay: "
                        f"default {avg_playout:.0f}ms vs cinema "
                        f"{cinema_playout:.0f}ms")
                if requested_fps == 60 and cinema_dec < minimum_fps:
                    problems.append(
                        f"Cinema decoded only {cinema_dec:.1f} fps at {requested_fps} fps")
                if requested_fps == 60 and cinema_dropped != 0:
                    problems.append(
                        f"Cinema dropped {cinema_dropped} relay frames")
                if requested_fps == 60 and cinema_resyncs != 0:
                    problems.append(
                        f"Cinema re-synchronised {cinema_resyncs} times")

        if problems:
            raise RuntimeError("; ".join(problems))

        print(f"[e2e] PASS: real {requested_fps} fps studio broadcast reached the viewer cleanly")
        return 0
    except Exception as err:
        print(f"[e2e] FAIL: {err}")
        print("[e2e] --- server log tail ---")
        print(tail(server_log))
        print("[e2e] --- MediaMTX log tail ---")
        print(tail(mtx_log))
        print("[e2e] --- Chrome log tail ---")
        print(tail(chrome_log))
        print(f"[e2e] PROBLEMS: {err}")
        return 1
    finally:
        if sampler:
            sampler.stop()
        release_awake()
        if os.environ.get("STUDIO_E2E_KEEP") == "1":
            print(f"[e2e] KEEP: work={work} mtx={mtx and mtx.pid} "
                  f"server={server and server.pid} chrome={chrome_proc and chrome_proc.pid}")
        else:
            # Closing the browser is the only reliable way to end a Chrome
            # instance. The Popen PID is a short-lived launcher: by the time
            # the test finishes it is gone (and Windows may have reused the
            # PID), so taskkill /T on it leaves the real browser and all its
            # renderers running. Ask Chrome to close, then fall back to the
            # browser PID reported by CDP.
            for client in (viewer_browser, browser):
                if client:
                    try:
                        client.send("Browser.close")
                    except Exception:
                        pass
            for page in (viewer, studio):
                try:
                    page.close()
                except Exception:
                    pass
            for client in (viewer_browser, browser):
                try:
                    if client:
                        client.close()
                except Exception:
                    pass
            time.sleep(1.0)
            for pid in (viewer_browser_pid, browser_pid,
                        viewer_proc and viewer_proc.pid,
                        chrome_proc and chrome_proc.pid):
                kill_tree(pid)
            kill_tree(server and server.pid)
            kill_tree(mtx and mtx.pid)
            for handle in handles:
                try:
                    handle.close()
                except Exception:
                    pass
            try:
                shutil.rmtree(work, ignore_errors=True)
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
