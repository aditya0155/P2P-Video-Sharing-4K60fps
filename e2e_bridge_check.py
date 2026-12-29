"""E2E verification of the codec bridge on the real machine.

Phase 1: boots the bundled MediaMTX with free ports, lets the
runOnAvailable hook launch codec_bridge.js for real, publishes a synthetic
H264+AAC stream with the bundled ffmpeg (the RTMP default workflow), and
verifies live-h264 comes up as a video-copy + Opus audio rescue — with NO
live-av1 re-encode alongside it. The AV1 transcode was the extra GPU load
that dropped OBS frames for AV1-capable viewers.

Phase 2: stops the publisher and starts it again (the OBS stop/start flow).
With runOnAvailableRestart: false MediaMTX may never re-run the hook, which
would silently lose all renditions for the second broadcast — a critical bug
if real.
"""
import array
import json
import math
import os
import socket
import signal
import subprocess
import sys
import threading
import tempfile
import time
import shutil
from urllib.request import urlopen


def drain(pipe, sink):
    """Continuously drain a subprocess pipe so the child never blocks on a
    full buffer (a filled stdout pipe froze MediaMTX's logger in earlier
    runs, which then froze the hook's console.log — a harness bug)."""
    for line in iter(pipe.readline, b""):
        sink.append(line)

ROOT = os.path.dirname(os.path.abspath(__file__))
FFMPEG = os.path.join(ROOT, "ffmpeg_win", "ffmpeg-n8.1-latest-win64-gpl-shared-8.1", "bin", "ffmpeg.exe")
MEDIAMTX = os.path.join(ROOT, "mediamtx_win", "mediamtx.exe")


FFMPEG = os.getenv("TEST_FFMPEG", FFMPEG)
MEDIAMTX = os.getenv("TEST_MEDIAMTX", MEDIAMTX)
# Explicit paths let a Linux test exercise the same hook without replacing
# binaries in the working tree. The defaults remain the laptop bundles.
FFMPEG = os.environ.get("RYDIUS_TEST_FFMPEG", FFMPEG)
MEDIAMTX = os.environ.get("RYDIUS_TEST_MEDIAMTX", MEDIAMTX)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def kill_tree(pid):
    if os.name != "nt":
        # Each process below owns a fresh session including its hook children.
        os.killpg(pid, signal.SIGTERM)
        return
    subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)],
                   capture_output=True, timeout=15)


def start_publisher(rtmp, frequency, duration=None):
    args = [FFMPEG, "-hide_banner", "-loglevel", "warning",
         "-re", "-f", "lavfi", "-i", "testsrc2=size=640x480:rate=30",
         "-f", "lavfi", "-i", f"sine=frequency={frequency}:sample_rate=44100",
         "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
         "-pix_fmt", "yuv420p", "-g", "30", "-b:v", "2000k",
         "-c:a", "aac", "-b:a", "128k",
         *(["-t", str(duration)] if duration else []),
         "-f", "flv", f"rtmp://127.0.0.1:{rtmp}/live"]
    return subprocess.Popen(
        args,
        cwd=ROOT, start_new_session=os.name != "nt", stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


LAST_API_ERROR = None

def paths_snapshot(api):
    global LAST_API_ERROR
    try:
        data = json.loads(urlopen(f"http://127.0.0.1:{api}/v3/paths/list", timeout=4).read())
        LAST_API_ERROR = None
        return {item["name"]: item for item in data.get("items", [])}
    except Exception as e:
        LAST_API_ERROR = f"{type(e).__name__}: {e}"
        return {}


def renditions_up(snapshot):
    live = snapshot.get("live", {})
    av1 = snapshot.get("live-av1", {})
    h264 = snapshot.get("live-h264", {})
    live_ok = bool(live.get("ready")) and "H264" in (live.get("tracks") or [])
    av1_up = bool(av1.get("ready") or av1.get("online"))
    h264_ok = bool(h264.get("ready")) and any("H264" in t for t in (h264.get("tracks") or [])) \
        and any("Opus" in t for t in (h264.get("tracks") or []))
    return live_ok, av1_up, h264_ok


def wait_renditions(api, timeout_s, label, mtx=None, publisher=None):
    started_at = time.monotonic()
    deadline = started_at + timeout_s
    snapshot = {}
    while time.monotonic() < deadline:
        if mtx is not None and mtx.poll() is not None:
            print(f"[e2e] {label}: MEDIAMTX EXITED with code {mtx.returncode}")
            break
        if publisher is not None and publisher.poll() is not None:
            print(f"[e2e] {label}: publisher ffmpeg EXITED with code {publisher.returncode}")
            break
        snapshot = paths_snapshot(api)
        live_ok, av1_up, h264_ok = renditions_up(snapshot)
        if live_ok and h264_ok and not av1_up and snapshot["live-h264"].get("bytesReceived", 0) > 0:
            print(f"[e2e] {label}: AUDIO RESCUE UP in {time.monotonic()-started_at:.2f}s (no AV1 transcode)")
            print("      live      tracks:", snapshot.get("live", {}).get("tracks"))
            print("      live-h264 tracks:", snapshot.get("live-h264", {}).get("tracks"))
            return True
        time.sleep(0.1)
    print(f"[e2e] {label}: renditions NOT up in {timeout_s}s")
    print(f"      last API error: {LAST_API_ERROR}")
    for name in ("live", "live-av1", "live-h264"):
        item = snapshot.get(name, {})
        print(f"      {name} ready={item.get('ready')} tracks={item.get('tracks')}")
    # Is the API responding at all right now?
    import time as _t
    t0 = _t.time()
    try:
        urlopen(f"http://127.0.0.1:{api}/v3/paths/list", timeout=10).read()
        print(f"      direct API probe: OK in {_t.time()-t0:.2f}s")
    except Exception as e:
        print(f"      direct API probe: {type(e).__name__} after {_t.time()-t0:.2f}s: {e}")
    return False


def verify_decoding(port, frequency, directory):
    # Decode independently. A different tone for each reconnect rules out
    # stale audio and a path which advertises Opus but carries silence.
    audio = os.path.join(directory, f"decoded-{frequency}.pcm")
    result = subprocess.run([
        FFMPEG, "-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp",
        "-analyzeduration", "500000", "-i", f"rtsp://127.0.0.1:{port}/live-h264",
        "-map", "0:v:0", "-t", "2", "-f", "framecrc", "pipe:1",
        "-map", "0:a:0", "-t", "2", "-ac", "1", "-ar", "48000", "-f", "s16le", audio,
    ], capture_output=True, text=True, timeout=12, check=True)
    frames = sum(line.startswith("0,") for line in result.stdout.splitlines())
    with open(audio, "rb") as fp:
        samples = array.array("h", fp.read())
    if frames < 10 or len(samples) < 48000:
        raise RuntimeError("missing audio or video from live-h264")
    rms = math.sqrt(sum(n*n for n in samples) / len(samples))
    hz = sum(x <= 0 < y for x, y in zip(samples, samples[1:])) * 48000 / len(samples)
    print(f"[e2e] decoded {frames} video frames and {len(samples)} samples, "
          f"tone {hz:.1f} Hz, RMS {rms:.0f}")
    if rms < 100 or abs(hz - frequency) > frequency * .06:
        raise RuntimeError("missing or incorrect test tone")


def main():
    if not (os.path.isfile(FFMPEG) and os.path.isfile(MEDIAMTX)):
        print("SKIP: install bundled binaries or set RYDIUS_TEST_FFMPEG and RYDIUS_TEST_MEDIAMTX")
        return 2
    node = shutil.which("node")
    assert node, "node required"

    with tempfile.TemporaryDirectory(prefix="bridge-check-") as work:
        return run_check(work)


def run_check(work):
    rtsp, rtmp, api, srt = (free_port() for _ in range(4))
    env = os.environ.copy()
    env.update({
        "MTX_APIADDRESS": f"127.0.0.1:{api}",
        "MTX_RTSPADDRESS": f"127.0.0.1:{rtsp}",
        "MTX_RTMPADDRESS": f"127.0.0.1:{rtmp}",
        "MTX_SRTADDRESS": f"127.0.0.1:{srt}",
        # The production host on this machine is running and owns the WebRTC
        # ports (8889/8189) and the RTSP UDP transport (8000/8001); this
        # sandbox needs none of those — WebRTC off, TCP-only RTSP (which is
        # exactly what the bridge reads anyway).
        "MTX_WEBRTC": "no",
        "MTX_RTSPTRANSPORTS": "tcp",
        # Bridge env (inherited by the runOnAvailable hook):
        "BRIDGE_FFMPEG": FFMPEG,
        "BRIDGE_PID_FILE": os.path.join(work, "bridge.pid"),
        "BRIDGE_GPU_STATE_FILE": os.path.join(work, "gpu.json"),
        "RTSP_PORT": str(rtsp),
        "BRIDGE_RTMP_PORT": str(rtmp),
        "BRIDGE_API_BASE": f"http://127.0.0.1:{api}",
    })

    print(f"[e2e] starting MediaMTX (api={api} rtsp={rtsp} rtmp={rtmp})")
    mtx = subprocess.Popen([MEDIAMTX, "mediamtx.yml"], cwd=ROOT, env=env, start_new_session=os.name != "nt",
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    mtx_log = []
    threading.Thread(target=drain, args=(mtx.stdout, mtx_log), daemon=True).start()
    publisher = None
    try:
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                urlopen(f"http://127.0.0.1:{api}/v3/paths/list", timeout=0.5)
                break
            except Exception:
                time.sleep(0.2)
        else:
            print("FAIL: MediaMTX API never came up")
            return 1

        for cycle, frequency in enumerate((600, 1000, 1400), 1):
            print(f"[e2e] broadcast {cycle} H264 + AAC, {frequency} Hz")
            start = len(mtx_log)
            publisher = start_publisher(rtmp, frequency, duration=12)
            if not wait_renditions(api, 40, f"broadcast {cycle}", mtx=mtx, publisher=publisher):
                for line in mtx_log[-40:]:
                    print(line.decode("utf-8", "replace").rstrip())
                return 1
            verify_decoding(rtsp, frequency, work)
            commands = [line for line in mtx_log[start:] if b"[codec_bridge] starting:" in line]
            if len(commands) != 1 or b"-c:v copy" not in commands[0]:
                raise RuntimeError(f"unexpected bridge invocation: {commands}")
            if cycle == 3:
                break
            if publisher.wait(timeout=20) != 0:
                raise RuntimeError("synthetic publisher failed")
            publisher = None
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                paths = paths_snapshot(api)
                if paths and not any(paths.get(name, {}).get(flag)
                                     for name in ("live", "live-h264")
                                     for flag in ("ready", "online")):
                    break
                time.sleep(.25)
            else:
                raise RuntimeError("source or rendition remained live after stop")
        print("E2E OK — video-copy audio rescue verified end to end, no AV1 "
              "transcode, and the bridge re-fires across OBS stop/start")
        return 0
    finally:
        for proc in (publisher, mtx):
            if proc and proc.poll() is None:
                try:
                    kill_tree(proc.pid)
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                except ProcessLookupError:
                    pass


if __name__ == "__main__":
    sys.exit(main())
