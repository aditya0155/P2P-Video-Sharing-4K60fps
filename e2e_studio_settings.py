"""End-to-end studio settings check on the real machine.

Opt-in: set STUDIO_E2E=1 (it opens a headed Chrome window and takes ~70s).

The unit tests can only prove that the selected resolution, video bitrate and
audio bitrate are handed to the encoder config and to ffmpeg. This check proves
they reach the actual encoded output:

  * boots an isolated MediaMTX + server.js on free ports;
  * broadcasts a real screen capture through the real studio page on the host
    profile (720p, 1 Mbps video, 64 kbps audio);
  * repeats through a loopback proxy that adds CF-Connecting-IP, so server.js
    treats the page exactly like the remote tunnel page (host=false), with the
    1080p, 6 Mbps, 192 kbps profile;
  * records the published RTSP stream with ffmpeg and reads the real encoded
    dimensions, frame count and packet-size-derived video/audio bitrates with
    ffprobe;
  * fails if either profile silently falls back to another resolution, if the
    two profiles do not produce materially different payload rates, or if the
    relay drops/re-synchronises frames.

Prints one failure reason per line and returns 1 when a setting did not reach
the output. Returns 2 when the machine lacks an E2E prerequisite.
"""

import http.client
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from array import array

from e2e_studio_60fps import (
    Browser,
    CHROME_CANDIDATES,
    CONFIG,
    MEDIAMTX,
    Page,
    ROOT,
    browser_process_id,
    free_port,
    http_json,
    keep_system_awake,
    kill_tree,
    maximize_window,
    set_window_topmost,
    tail,
    target_ws,
    wait_debug_port,
    wait_http,
    wait_window,
    window_is_topmost,
)

FFMPEG = (
    ROOT / "ffmpeg_win" / "ffmpeg-n8.1-latest-win64-gpl-shared-8.1"
    / "bin" / "ffmpeg.exe"
)
FFPROBE = FFMPEG.with_name("ffprobe.exe")
PROXY_IP = "203.0.113.47"

# The session request body is the browser's declaration of the selected
# profile. The RTSP recording below is the independent proof that the encoder
# and muxer honoured it.
STUDIO_INJECT = """(() => {
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
        try {
            const url = String(input);
            const method = String((init && init.method) || 'GET').toUpperCase();
            if (method === 'POST' && url.indexOf('/stream-api/studio/session') >= 0
                    && init && typeof init.body === 'string') {
                try {
                    window.__studioSessionRequest = JSON.parse(init.body);
                } catch (err) { /* not the session body */ }
            }
        } catch (err) { /* ignore */ }
        const response = await realFetch(input, init);
        try {
            const url = String(input);
            const method = String((init && init.method) || 'GET').toUpperCase();
            if (method === 'POST' && url.indexOf('/stream-api/studio/session') >= 0) {
                response.clone().json()
                    .then((body) => { window.__studioSession = body; })
                    .catch(() => {});
            }
        } catch (err) { /* not the session response */ }
        return response;
    };

    // Keep the exact DisplayMediaStreamOptions object the page passed to the
    // real API. This is how the check verifies that the system/tab audio
    // preferences are top-level members, in a real browser, rather than only
    // by reading the source.
    const installPickerProbe = () => {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return false;
        if (navigator.mediaDevices.__settingsProbe) return true;
        const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getDisplayMedia = async (options) => {
            window.__displayOptions = options;
            const stream = await real(options);
            if (!window.__testSystemAudio) return stream;
            for (const track of stream.getAudioTracks()) {
                stream.removeTrack(track);
                track.stop();
            }
            const ctx = new AudioContext({sampleRate: 48000});
            const output = ctx.createMediaStreamDestination();
            const tone = ctx.createOscillator();
            const level = ctx.createGain();
            tone.frequency.value = 997;
            level.gain.value = 0.2;
            tone.connect(level).connect(output);
            tone.start();
            await ctx.resume();
            stream.addTrack(output.stream.getAudioTracks()[0]);
            stream.getVideoTracks()[0].addEventListener('ended', () => ctx.close(), {once: true});
            return stream;
        };
        navigator.mediaDevices.__settingsProbe = true;
        return true;
    };
    if (!installPickerProbe()) {
        document.addEventListener('DOMContentLoaded', installPickerProbe, { once: true });
    }
})();"""

# A high-entropy, full-window animation. CBR encoders are allowed to undershoot
# a static desktop, which would make the bitrate control look inert even when
# it was applied. Fresh random pixels keep both profiles producing real payload
# so the packet rates can be compared. It updates at 15 Hz rather than 60 Hz:
# the stream is 24 fps, and repainting 1080p noise at 60 Hz stole GPU time from
# the encoder and produced dropped frames that had nothing to do with the
# settings under test.
SETTINGS_ANIM_JS = """(() => {
    const previous = document.getElementById('__settings_noise');
    if (previous) previous.remove();
    const token = (window.__settingsAnimToken || 0) + 1;
    window.__settingsAnimToken = token;
    window.__settingsAnimFrames = 0;
    const canvas = document.createElement('canvas');
    canvas.id = '__settings_noise';
    Object.assign(canvas.style, {
        position: 'fixed', left: '0', top: '0', width: '100vw', height: '100vh',
        zIndex: '2147483647', pointerEvents: 'none'
    });
    document.body.appendChild(canvas);
    // 4x4 blocks after scaling to a 720p canvas. Softer content (16x16 or
    // larger) is compressed below every requested rate by the hardware
    // encoder's quality floor, which made 1 Mbps and 4 Mbps produce the same
    // payload. This is the block size that keeps both profiles above that
    // floor so the requested rate is what separates them.
    const off = document.createElement('canvas');
    off.width = 320;
    off.height = 180;
    const offCtx = off.getContext('2d');
    const image = offCtx.createImageData(off.width, off.height);
    let seed = 0x9e3779b9;
    const draw = () => {
        if (window.__settingsAnimToken !== token) return;
        const width = window.innerWidth || 1280;
        const height = window.innerHeight || 720;
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
        }
        const data = image.data;
        for (let i = 0; i < data.length; i += 4) {
            seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
            data[i] = seed & 255;
            data[i + 1] = (seed >>> 8) & 255;
            data[i + 2] = (seed >>> 16) & 255;
            data[i + 3] = 255;
        }
        offCtx.putImageData(image, 0, 0);
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(off, 0, 0, width, height);
        window.__settingsAnimFrames += 1;
        if (window.__settingsAnimToken === token) {
            setTimeout(draw, 1000 / 15);
        }
    };
    draw();
})();"""


class ProxyServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, upstream_port):
        self.upstream_port = upstream_port
        super().__init__(("127.0.0.1", 0), ProxyHandler)


class ProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _forward(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        headers = {
            key: value
            for key, value in self.headers.items()
            if key.lower() not in (
                "host", "connection", "proxy-connection",
                "content-length", "transfer-encoding",
            )
        }
        # server.js requires the forwarded header AND a same-origin request.
        # Keeping the page's own Host value here makes Origin match exactly.
        headers["Host"] = f"127.0.0.1:{self.server.server_port}"
        headers["CF-Connecting-IP"] = PROXY_IP
        if body is not None:
            headers["Content-Length"] = str(len(body))

        connection = http.client.HTTPConnection(
            "127.0.0.1", self.server.upstream_port, timeout=60)
        try:
            connection.request(self.command, self.path, body=body, headers=headers)
            response = connection.getresponse()
            payload = response.read()
            self.send_response(response.status)
            for key, value in response.getheaders():
                if key.lower() in ("connection", "transfer-encoding", "content-length"):
                    continue
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(payload)))
            try:
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(payload)
            except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                # Chrome cancels requests when navigating to the next profile.
                self.close_connection = True
        finally:
            connection.close()

    do_GET = _forward
    do_HEAD = _forward
    do_POST = _forward
    do_DELETE = _forward
    do_OPTIONS = _forward


def load_studio(page, url, expect_remote):
    # Navigating to the same URL is a full reload, but document.readyState can
    # still say "complete" from the OLD document for a moment. Returning then
    # injects the animation into a page that is about to be replaced, which
    # silently freezes the captured screen on the next profile. performance.
    # timeOrigin identifies the actual document, so wait for a fresh one.
    try:
        previous_origin = page.evaluate("performance.timeOrigin")
    except Exception:
        previous_origin = None
    page.navigate(url)
    deadline = time.time() + 25
    state = {}
    while time.time() < deadline:
        state = page.json_eval("""JSON.stringify({
            ready: document.readyState,
            origin: performance.timeOrigin,
            hasStart: Boolean(document.getElementById('btn-start')),
            pickDisabled: document.getElementById('btn-pick-source')
                ? document.getElementById('btn-pick-source').disabled : true,
            hint: (document.getElementById('encoder-hint') || {}).textContent || '',
            status: (document.getElementById('studio-status-text') || {}).textContent || ''
        })""")
        remote_hint = "Remote page" in (state.get("hint") or "")
        fresh = previous_origin is None or state.get("origin") != previous_origin
        if (fresh and state.get("ready") == "complete" and state.get("hasStart")
                and not state.get("pickDisabled")
                and remote_hint == expect_remote):
            return state
        time.sleep(0.25)
    raise RuntimeError(f"studio page did not become ready for remote={expect_remote}: {state}")


def configure_profile(page, resolution, bitrate_kbps, audio_bitrate, fps, chrome_pid=None,
                      *, cbr=True, system_audio=False):
    config = {
        "resolution": str(resolution),
        "bitrate": bitrate_kbps,
        "audio": audio_bitrate,
        "fps": fps,
        "cbr": cbr,
        "systemAudio": system_audio,
    }
    page.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
    # The studio window must be the visible thing being captured. A previous
    # E2E (or another app) can leave a window on top, which silently makes the
    # entire-screen capture static and the bitrate comparison meaningless.
    # CDP's Page.bringToFront only activates the tab; the OS window itself is
    # raised and maximised natively so the full-screen noise really reaches
    # Desktop Duplication.
    page.evaluate("document.title = 'Rydius settings E2E'")
    page.send("Page.bringToFront")
    hwnd = wait_window(chrome_pid, "Rydius settings E2E", 4)
    if hwnd:
        maximize_window(hwnd)
        set_window_topmost(hwnd, True)
        time.sleep(0.6)
        print(f"[settings] studio window topmost={window_is_topmost(hwnd)}")
    else:
        print("[settings] WARN: native Chrome window not found; relying on CDP focus")
        time.sleep(0.5)
    page.evaluate(SETTINGS_ANIM_JS)
    result = page.json_eval("""(async () => {
        const config = %s;
        const setValue = (id, value) => {
            const el = document.getElementById(id);
            if (!el) throw new Error('missing control ' + id);
            el.value = String(value);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        setValue('sel-resolution', config.resolution);
        setValue('sel-framerate', config.fps);
        setValue('rng-bitrate', config.bitrate);
        setValue('sel-audio-bitrate', config.audio);
        setValue('sel-content-hint', config.systemAudio ? 'motion' : 'detail');
        const cbr = document.getElementById('chk-cbr');
        if (cbr) {
            cbr.checked = config.cbr;
            cbr.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const mic = document.getElementById('chk-mic');
        if (mic) {
            mic.checked = !config.systemAudio;
            mic.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (window.StudioIngest && !window.__publisherProbe) {
            const realCreate = window.StudioIngest.createPublisher;
            window.StudioIngest.createPublisher = function (options) {
                const created = realCreate(options);
                window.__publisher = created;
                return created;
            };
            window.__publisherProbe = true;
        }
        window.__testSystemAudio = config.systemAudio;
        document.getElementById('btn-pick-source').click();
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline
                && document.getElementById('btn-start').disabled) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (config.systemAudio) setValue('system-gain', 50);
        return JSON.stringify({
            startDisabled: document.getElementById('btn-start').disabled,
            source: (document.getElementById('source-info-text') || {}).textContent || null,
            options: window.__displayOptions || null
        });
    })()""" % json.dumps(config))
    if isinstance(result, str):
        result = json.loads(result)
    if result.get("startDisabled"):
        raise RuntimeError("the real screen capture never produced a startable source")
    options = result.get("options") or {}
    audio = options.get("audio")
    if not isinstance(audio, dict):
        raise RuntimeError(
            f"getDisplayMedia did not receive an audio dictionary: {options!r}")
    for key in ("echoCancellation", "noiseSuppression", "autoGainControl"):
        if audio.get(key) is not False:
            raise RuntimeError(
                f"display audio still enables {key}: {audio!r}")
    expected = {
        "systemAudio": "include",
        "windowAudio": "system",
        "monitorTypeSurfaces": "include",
        "audioSelection": "preferred",
        "surfaceSwitching": "include",
        "selfBrowserSurface": "exclude",
    }
    for key, value in expected.items():
        if options.get(key) != value:
            raise RuntimeError(
                f"getDisplayMedia did not receive top-level {key}={value!r}: {options!r}")
    if options.get("video", {}).get("displaySurface") != "monitor":
        raise RuntimeError(f"displaySurface was not in the video constraints: {options!r}")
    return result


def start_broadcast(page):
    page.evaluate("""(async () => {
        document.getElementById('btn-start').click();
        const deadline = Date.now() + 25000;
        while (Date.now() < deadline) {
            const status = (document.getElementById('studio-status-text') || {}).textContent || '';
            if (window.__studioSession && /live/i.test(status)) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error('broadcast did not go live: '
            + ((document.getElementById('studio-status-text') || {}).textContent || ''));
    })()""")
    session = page.json_eval("JSON.stringify(window.__studioSession || null)")
    request = page.json_eval("JSON.stringify(window.__studioSessionRequest || null)")
    if not session or not session.get("id"):
        raise RuntimeError("the studio never created an ingest session")
    if not request:
        raise RuntimeError("the studio never sent a session request")
    return session, request


def stop_broadcast(page):
    try:
        page.evaluate("""(async () => {
            const stop = document.getElementById('btn-stop');
            if (stop) stop.click();
            const deadline = Date.now() + 12000;
            while (Date.now() < deadline) {
                const start = document.getElementById('btn-start');
                if (start && !start.disabled) return;
                await new Promise((resolve) => setTimeout(resolve, 150));
            }
        })()""")
    except Exception:
        pass
    time.sleep(1.5)


def wait_for_live(api_port, timeout=25):
    deadline = time.time() + timeout
    items = []
    while time.time() < deadline:
        items = http_json(f"http://127.0.0.1:{api_port}/v3/paths/list").get("items", [])
        live = next((item for item in items if item.get("name") == "live"), None)
        if live and live.get("ready"):
            return live
        time.sleep(0.25)
    raise RuntimeError(f"the live path never became ready: {items}")


def record_stream(rtsp_port, path_stem, seconds):
    """Record the published stream without re-encoding.

    Matroska gives exact packet sizes, but it needs the H.264 dimensions at
    header time. A just-live RTSP session can briefly expose tracks before its
    SDP carries them, so fall back to MPEG-TS (which is happy to start without
    a TrackEntry) if the first attempt fails.
    """
    attempts = [("matroska", ".mkv"), ("mpegts", ".ts")]
    errors = []
    for container, suffix in attempts:
        path = path_stem.with_suffix(suffix)
        command = [
            str(FFMPEG), "-hide_banner", "-loglevel", "error",
            "-rtsp_transport", "tcp",
            "-i", f"rtsp://127.0.0.1:{rtsp_port}/live",
            "-t", str(seconds),
            "-map", "0:v:0", "-map", "0:a:0?",
            "-c", "copy", "-f", container, "-y", str(path),
        ]
        result = subprocess.run(
            command, capture_output=True, text=True, timeout=seconds + 40)
        if result.returncode == 0 and path.is_file() and path.stat().st_size > 0:
            return path
        errors.append(f"{container}: {result.stderr[-800:]}")
    raise RuntimeError("ffmpeg could not record the RTSP output: " + " | ".join(errors))


def frame_digest(path, at_seconds):
    """MD5 of one decoded frame, used to prove the capture is not frozen."""
    result = subprocess.run(
        [str(FFMPEG), "-hide_banner", "-loglevel", "error",
         "-ss", f"{at_seconds:.2f}", "-i", str(path),
         "-frames:v", "1", "-f", "md5", "-"],
        capture_output=True, text=True, timeout=60)
    return (result.stdout or "").strip()


def probe_recording(path):
    result = subprocess.run(
        [str(FFPROBE), "-v", "error", "-show_streams", "-show_format",
         "-show_packets", "-of", "json", str(path)],
        capture_output=True, text=True, timeout=60)
    if result.returncode != 0:
        raise RuntimeError(f"ffprobe could not read the recording: {result.stderr[-2000:]}")
    data = json.loads(result.stdout)
    streams = data.get("streams") or []
    video = next((item for item in streams if item.get("codec_type") == "video"), None)
    audio = next((item for item in streams if item.get("codec_type") == "audio"), None)
    if not video:
        raise RuntimeError("the recording has no video stream")
    if not audio:
        raise RuntimeError("the recording has no audio stream (the microphone tap never reached ffmpeg)")

    duration = float(data.get("format", {}).get("duration") or 0)
    video_sizes = 0
    video_times = []
    audio_sizes = 0
    audio_times = []
    for packet in data.get("packets") or []:
        index = packet.get("stream_index")
        size = int(packet.get("size") or 0)
        when = packet.get("dts_time", packet.get("pts_time"))
        if when is None:
            continue
        when = float(when)
        if index == video.get("index"):
            video_sizes += size
            video_times.append(when)
        elif index == audio.get("index"):
            audio_sizes += size
            audio_times.append(when)
    if duration <= 0:
        all_times = video_times + audio_times
        duration = max(all_times) - min(all_times) if all_times else 0
    if duration <= 0:
        raise RuntimeError("the recording has no duration")

    video_times.sort()
    audio_times.sort()
    # An RTSP reader can receive audio while waiting for its first video
    # keyframe. Report that wait separately from the ongoing frame rate.
    video_span = video_times[-1] - video_times[0] if video_times else 0
    video_fps = (len(video_times) - 1) / video_span if video_span > 0 else 0

    def max_gap(times):
        return max((b - a for a, b in zip(times, times[1:])), default=0.0)

    def max_gap_at(times):
        gaps = [((b - a), a) for a, b in zip(times, times[1:])]
        if not gaps:
            return 0.0
        _, at = max(gaps)
        return round(at - (times[0] if times else 0), 3)

    return {
        "width": int(video.get("width") or 0),
        "height": int(video.get("height") or 0),
        "duration": round(duration, 3),
        "video_kbps": round(video_sizes * 8 / duration / 1000, 1),
        "audio_kbps": round(audio_sizes * 8 / duration / 1000, 1),
        "video_packets": len(video_times),
        "audio_packets": len(audio_times),
        "video_fps": round(video_fps, 2),
        "video_start_ms": round(video_times[0] * 1000, 1) if video_times else None,
        "audio_rate": round(len(audio_times) / duration, 1),
        "video_max_gap_ms": round(max_gap(video_times) * 1000, 1),
        "video_max_gap_at": max_gap_at(video_times),
        "audio_max_gap_ms": round(max_gap(audio_times) * 1000, 1),
        "video_codec": video.get("codec_name"),
        "audio_codec": audio.get("codec_name"),
    }


def tone_amplitude(recording):
    result = subprocess.run(
        [str(FFMPEG), "-hide_banner", "-loglevel", "error", "-ss", "3",
         "-i", str(recording), "-map", "0:a:0", "-t", "1", "-af", "pan=mono|c0=c0",
         "-ar", "48000", "-f", "f32le", "pipe:1"],
        capture_output=True, check=True, timeout=15)
    samples = array("f")
    samples.frombytes(result.stdout)
    if len(samples) < 24000:
        raise RuntimeError("Insufficient decoded audio to verify the mixer")
    step = math.tau * 997 / 48000
    sine = sum(sample * math.sin(i * step) for i, sample in enumerate(samples))
    cosine = sum(sample * math.cos(i * step) for i, sample in enumerate(samples))
    return 2 * math.hypot(sine, cosine) / len(samples)


def run_profile(page, label, url, expect_remote, resolution, bitrate_kbps,
                audio_bitrate, fps, server_port, api_port, rtsp_port, work,
                chrome_pid=None, *, cbr=True, system_audio=False):
    print(f"[settings] {label}: loading {url}")
    load_studio(page, url, expect_remote)
    picked = configure_profile(
        page, resolution, bitrate_kbps, audio_bitrate, fps, chrome_pid,
        cbr=cbr, system_audio=system_audio)
    print(f"[settings] {label}: source={picked.get('source')!r}")

    session, request = start_broadcast(page)
    print(f"[settings] {label}: session={session['id']} request={json.dumps(request)}")
    stats = page.json_eval(
        "JSON.stringify(window.__publisher ? window.__publisher.getStats() : null)")
    print(f"[settings] {label}: encoder={json.dumps((stats or {}).get('config'))} "
          f"target={((stats or {}).get('targetBitrate'))!r}")
    problems = []
    encoder_config = (stats or {}).get("config") or {}
    expected_hint = 'motion' if system_audio else 'detail'
    if encoder_config.get("contentHint") != expected_hint:
        problems.append(f"{label}: encoder lost the {expected_hint} content hint")
    for key, value in (("width", resolution_width(resolution)),
                       ("height", resolution_height(resolution)),
                       ("framerate", fps),
                       ("bitrate", bitrate_kbps * 1000)):
        if encoder_config.get(key) != value:
            problems.append(
                f"{label}: encoder config {key}={encoder_config.get(key)!r}, "
                f"expected {value!r}")
    if (stats or {}).get("targetBitrate") != bitrate_kbps * 1000:
        problems.append(
            f"{label}: publisher target bitrate={(stats or {}).get('targetBitrate')!r}, "
            f"expected {bitrate_kbps * 1000}")
    wait_for_live(api_port)
    anim_before = page.json_eval("""JSON.stringify({
        frames: window.__settingsAnimFrames || 0,
        hidden: document.hidden,
        visibility: document.visibilityState
    })""")
    time.sleep(1.0)
    anim_after = page.json_eval("""JSON.stringify({
        frames: window.__settingsAnimFrames || 0,
        hidden: document.hidden,
        visibility: document.visibilityState
    })""")
    drawn = int(anim_after.get("frames") or 0) - int(anim_before.get("frames") or 0)
    if drawn < 10:
        problems.append(
            f"{label}: the high-entropy animation rendered only {drawn} frames/s "
            f"(hidden={anim_after.get('hidden')}, {anim_after.get('visibility')}); "
            "the bitrate comparison would use a static screen")

    status_url = f"http://127.0.0.1:{server_port}{session['statusUrl']}"
    # The RTSP path can report ready before the first keyframe or before its
    # SDP carries dimensions. Wait for actual frames, not only path state.
    deadline = time.time() + 15
    before = {}
    while time.time() < deadline:
        before = http_json(status_url)
        if ((before.get("videoFrames") or 0) >= 8
                and (before.get("audioFrames") or 0) >= 8):
            break
        time.sleep(0.25)
    # Let the first keyframe, the bridge's rescue rendition and the capture's
    # initial reconfiguration finish before measuring. Counting them as stream
    # problems made the first profile fail on a warm-up hiccup that no viewer
    # of the settled stream sees.
    time.sleep(3.0)
    before = http_json(status_url)
    relay_encoder = before.get("videoEncoder")
    print(f"[settings] {label}: relay video encoder={relay_encoder!r}")
    if relay_encoder == "copy":
        problems.append(
            f"{label}: the relay passed video through unchanged, so the "
            "selected bitrate could not be enforced")
    recording = work / label
    print(f"[settings] {label}: recording 12s of real RTSP output")
    recording = record_stream(rtsp_port, recording, 12)
    after = http_json(status_url)
    final_stats = page.json_eval(
        "JSON.stringify(window.__publisher ? window.__publisher.getStats() : null)")
    if final_stats:
        relay_bytes = ((after.get("videoBytes") or 0)
                       - (before.get("videoBytes") or 0))
        relay_frames = ((after.get("videoFrames") or 0)
                        - (before.get("videoFrames") or 0))
        print(f"[settings] {label}: final target={final_stats.get('targetBitrate')!r} "
              f"actual={round(final_stats.get('bitrate') or 0)} bps "
              f"fps={round(final_stats.get('fps') or 0, 1)} "
              f"chunks={final_stats.get('videoChunks')!r} "
              f"keyframes={final_stats.get('keyframes')!r} "
              f"upload={round(final_stats.get('uploadRate') or 0)} bps "
              f"encoderSkipped={final_stats.get('encoderSkipped')!r} "
              f"dropped={final_stats.get('droppedVideo')!r} "
              f"relayBytes={relay_bytes} relayFrames={relay_frames}")
        requested = bitrate_kbps * 1000
        target = final_stats.get("targetBitrate")
        if target != requested:
            # Adaptation is allowed only when the publisher's own measured
            # uplink cannot carry the requested rate with the 25% headroom the
            # client uses. A lower target on a healthy link is still a bug.
            cap = (final_stats.get("uploadRate") or 0) * 8 * 0.75
            if not (isinstance(target, (int, float)) and target < requested
                    and cap > 0 and cap < requested):
                problems.append(
                    f"{label}: publisher adapted its bitrate to "
                    f"{target!r}, even though the link measured "
                    f"{round(final_stats.get('uploadRate') or 0)} bps "
                    f"(sustainable {round(cap)} bps)")

    expected = {
        "width": resolution_width(resolution),
        "height": resolution_height(resolution),
        "fps": fps,
        "bitrate": bitrate_kbps * 1000,
        "audioBitrate": audio_bitrate,
    }
    for key, value in expected.items():
        if key in ("width", "height", "fps", "bitrate"):
            actual = (session.get("video") or {}).get(key)
        else:
            actual = session.get(key)
        if actual != value:
            problems.append(
                f"{label}: session metadata {key}={actual!r}, expected {value!r}")
    for key, value in (("width", resolution_width(resolution)),
                       ("height", resolution_height(resolution)),
                       ("fps", fps), ("bitrate", bitrate_kbps * 1000)):
        actual = (before.get("video") or {}).get(key)
        if actual != value:
            problems.append(
                f"{label}: relay status {key}={actual!r}, expected {value!r}")
    if before.get("audioBitrate") != audio_bitrate:
        problems.append(
            f"{label}: relay status audioBitrate={before.get('audioBitrate')!r}, "
            f"expected {audio_bitrate!r}")
    for name, declaration in (("request", request), ("session", session), ("status", before)):
        if declaration.get("cbr") is not cbr:
            problems.append(f"{label}: {name} lost the CBR setting {cbr}")
    if before.get("remote") is not expect_remote:
        problems.append(
            f"{label}: relay status remote={before.get('remote')!r}, "
            f"expected {expect_remote!r}")

    # The session request is flat: width/height/fps/bitrate/audioBitrate/remote
    # are the publisher's whole declaration to the relay.
    for key, value in (("width", resolution_width(resolution)),
                       ("height", resolution_height(resolution)),
                       ("bitrate", bitrate_kbps * 1000),
                       ("fps", fps),
                       ("audioBitrate", audio_bitrate),
                       ("remote", expect_remote)):
        actual = request.get(key)
        if actual != value:
            problems.append(
                f"{label}: session request {key}={actual!r}, expected {value!r}")

    probe = probe_recording(recording)
    if system_audio:
        tone = tone_amplitude(recording)
        print(f"[settings] {label}: system audio tone amplitude={tone:.3f} with mic off")
        if not 0.075 <= tone <= 0.125:
            problems.append(f"{label}: expected the 997 Hz display track at 50% gain, got {tone:.3f}")
        # Check the live mixer against decoded output while the same session
        # keeps publishing. Allow buffered packets to clear after each change.
        page.evaluate("document.getElementById('chk-system-audio').click()")
        muted = tone_amplitude(record_stream(rtsp_port, work / "muted", 5))
        page.evaluate("""(() => {
            const slider = document.getElementById('system-gain');
            slider.value = '100';
            slider.dispatchEvent(new Event('input', {bubbles: true}));
            document.getElementById('chk-system-audio').click();
        })()""")
        restored = tone_amplitude(record_stream(rtsp_port, work / "unmuted", 5))
        print(f"[settings] {label}: muted={muted:.4f}, restored at 100%={restored:.3f}")
        if muted > 0.002 or not 0.16 <= restored <= 0.24:
            problems.append(f"{label}: live system audio controls failed ({muted=}, {restored=})")
    print(f"[settings] {label}: {json.dumps(probe)}")
    # A bitrate comparison is meaningless if the captured screen is frozen.
    # Two decoded frames from the middle of the recording must differ; a
    # terminal or Explorer window that covered the studio produced a static
    # capture that looked exactly like "the bitrate control did nothing".
    first_digest = frame_digest(recording, 4.0)
    second_digest = frame_digest(recording, 4.4)
    if not first_digest or first_digest == second_digest:
        problems.append(
            f"{label}: the captured screen was static during the recording "
            f"(frame digests {first_digest!r} and {second_digest!r}); "
            "another window may have covered the studio")
    if (probe["width"], probe["height"]) != (
            resolution_width(resolution), resolution_height(resolution)):
        problems.append(
            f"{label}: encoded output is {probe['width']}x{probe['height']}, "
            f"expected {resolution_width(resolution)}x{resolution_height(resolution)}")
    if probe["video_codec"] != "h264":
        problems.append(f"{label}: encoded video codec is {probe['video_codec']!r}, expected h264")
    if probe["audio_codec"] != "opus":
        problems.append(f"{label}: encoded audio codec is {probe['audio_codec']!r}, expected opus")
    if probe["video_packets"] < fps * probe["duration"] * 0.88:
        problems.append(f"{label}: too few video frames across the full recording, "
                        f"first video at {probe['video_start_ms']} ms")
    if abs(probe["video_fps"] - fps) > max(2.0, fps * 0.12):
        problems.append(
            f"{label}: recorded {probe['video_fps']} fps, expected about {fps}")
    if probe["video_max_gap_ms"] > 1000.0 / fps * 3:
        problems.append(
            f"{label}: video timestamps have a {probe['video_max_gap_ms']}ms gap "
            f"at {probe['video_max_gap_at']}s")
    if probe["audio_rate"] < 35:
        problems.append(
            f"{label}: only {probe['audio_rate']} audio packets/s, expected about 50")
    if probe["audio_max_gap_ms"] > 120:
        problems.append(
            f"{label}: audio timestamps have a {probe['audio_max_gap_ms']}ms gap")

    dropped_video = (after.get("droppedVideo") or 0) - (before.get("droppedVideo") or 0)
    dropped_audio = (after.get("droppedAudio") or 0) - (before.get("droppedAudio") or 0)
    resyncs = (after.get("resyncs") or 0) - (before.get("resyncs") or 0)
    frames = (after.get("videoFrames") or 0) - (before.get("videoFrames") or 0)
    if dropped_video != 0:
        problems.append(f"{label}: the relay dropped {dropped_video} video frames")
    if dropped_audio != 0:
        problems.append(f"{label}: the relay dropped {dropped_audio} audio frames")
    if resyncs != 0:
        problems.append(f"{label}: the relay re-synchronised {resyncs} times")
    if frames < fps * 8:
        problems.append(f"{label}: the relay accepted only {frames} frames in the recording window")

    stop_broadcast(page)
    return probe, problems


def resolution_width(resolution):
    return 1280 if int(resolution) == 720 else 1920


def resolution_height(resolution):
    return 720 if int(resolution) == 720 else 1080


def main():
    try:
        from e2e_studio_60fps import websocket
    except Exception:
        websocket = None
    if websocket is None:
        print("SKIP: the websocket-client Python package is not installed")
        return 2
    if not MEDIAMTX.is_file():
        print("SKIP: bundled MediaMTX is missing")
        return 2
    if not FFMPEG.is_file() or not FFPROBE.is_file():
        print("SKIP: bundled ffmpeg/ffprobe is missing")
        return 2
    chrome = next((path for path in CHROME_CANDIDATES if path and Path(path).is_file()), None)
    if not chrome:
        print("SKIP: Chrome/Edge is not installed")
        return 2
    node = shutil.which("node")
    if not node:
        print("SKIP: node is not installed")
        return 2

    used = set()
    rtsp = free_port(used)
    rtmp = free_port(used)
    api = free_port(used)
    srt = free_port(used)
    webrtc = free_port(used)
    webrtc_udp = free_port(used)
    server_port = free_port(used)
    debug_port = free_port(used)

    work = Path(tempfile.mkdtemp(prefix="studio-settings-e2e-"))
    mtx_log = work / "mediamtx.log"
    server_log = work / "server.log"
    chrome_profile = work / "chrome-profile"
    chrome_log = work / "chrome.log"
    bridge_pid = work / "bridge.pid"
    bridge_gpu = work / "bridge-gpu.json"

    print(f"[settings] work dir: {work}")
    print(f"[settings] ports: rtsp={rtsp} rtmp={rtmp} api={api} webrtc={webrtc} "
          f"server={server_port} cdp={debug_port}")

    env = os.environ.copy()
    env.update({
        "MTX_APIADDRESS": f"127.0.0.1:{api}",
        "MTX_RTSPADDRESS": f"127.0.0.1:{rtsp}",
        "MTX_RTMPADDRESS": f"127.0.0.1:{rtmp}",
        "MTX_SRTADDRESS": f"127.0.0.1:{srt}",
        "MTX_WEBRTCADDRESS": f"127.0.0.1:{webrtc}",
        "MTX_WEBRTCLOCALUDPADDRESS": f"127.0.0.1:{webrtc_udp}",
        "MTX_RTSPTRANSPORTS": "tcp",
        "RTSP_PORT": str(rtsp),
        "BRIDGE_RTMP_PORT": str(rtmp),
        "BRIDGE_API_BASE": f"http://127.0.0.1:{api}",
        "BRIDGE_PID_FILE": str(bridge_pid),
        "BRIDGE_GPU_STATE_FILE": str(bridge_gpu),
    })

    mtx = server = chrome_proc = None
    browser = page = proxy = None
    browser_pid = None
    handles = []
    release_awake = keep_system_awake()
    try:
        mtx_out = open(mtx_log, "w", encoding="utf-8")
        handles.append(mtx_out)
        mtx = subprocess.Popen(
            [str(MEDIAMTX), str(CONFIG)], cwd=str(ROOT), env=env,
            stdout=mtx_out, stderr=subprocess.STDOUT)
        wait_http(f"http://127.0.0.1:{api}/v3/paths/list", 20, "MediaMTX API")
        print("[settings] MediaMTX up")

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
            [node, "server.js"], cwd=str(ROOT), env=server_env,
            stdout=server_out, stderr=subprocess.STDOUT)
        host_url = f"http://127.0.0.1:{server_port}/streaming/studio"
        wait_http(host_url, 20, "server.js")
        print("[settings] server.js up")

        proxy = ProxyServer(server_port)
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        proxy_port = proxy.server_address[1]
        remote_url = f"http://127.0.0.1:{proxy_port}/streaming/studio"
        print(f"[settings] remote-simulation proxy on {proxy_port}")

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
            # Large enough that the high-entropy animation fills most of the
            # captured screen; 6 Mbps cannot be reached by a tiny moving box.
            "--window-size=1600,900",
            "--window-position=0,0",
            "--new-window",
            "about:blank",
        ]
        chrome_out = open(chrome_log, "w", encoding="utf-8")
        handles.append(chrome_out)
        chrome_proc = subprocess.Popen(
            chrome_args, stdout=chrome_out, stderr=subprocess.STDOUT)
        info = wait_debug_port(debug_port)
        browser = Browser(info["webSocketDebuggerUrl"])
        browser_pid = browser_process_id(browser)
        print(f"[settings] Chrome up (pid={browser_pid})")

        created = browser.send("Target.createTarget", {"url": "about:blank"})
        page = Page(target_ws(debug_port, created["targetId"]))
        page.send("Page.addScriptToEvaluateOnNewDocument", {"source": STUDIO_INJECT})
        try:
            browser.send("Browser.grantPermissions", {
                "origin": f"http://127.0.0.1:{server_port}",
                "permissions": ["audioCapture"],
            })
        except Exception as err:
            print(f"[settings] WARN: could not grant host mic permission: {err}")
        try:
            browser.send("Browser.grantPermissions", {
                "origin": f"http://127.0.0.1:{proxy_port}",
                "permissions": ["audioCapture"],
            })
        except Exception as err:
            print(f"[settings] WARN: could not grant remote mic permission: {err}")

        host_probe, host_problems = run_profile(
            page, "host", host_url, False,
            720, 1000, 64000, 24, server_port, api, rtsp, work, browser_pid)
        # Same resolution and audio as the host run, only the video bitrate
        # changes. Without this, the host/remote difference could be blamed on
        # the resolution alone.
        host_high_probe, host_high_problems = run_profile(
            page, "host-high", host_url, False,
            720, 4000, 64000, 24, server_port, api, rtsp, work, browser_pid,
            cbr=False, system_audio=True)
        remote_probe, remote_problems = run_profile(
            page, "remote", remote_url, True,
            1080, 6000, 192000, 24, server_port, api, rtsp, work, browser_pid)

        problems = host_problems + host_high_problems + remote_problems
        # The two runs must not merely differ in metadata: the payload must
        # move with them. Bounds stay generous because a hardware encoder may
        # undershoot a simple screen, but a 1080p/6 Mbps profile that still
        # emits the 720p/1 Mbps rate means the control was ignored.
        if host_probe["video_kbps"] < 250:
            problems.append(
                f"host: only {host_probe['video_kbps']} kbps video reached the output")
        if host_high_probe["video_kbps"] < 1200:
            problems.append(
                f"host-high: only {host_high_probe['video_kbps']} kbps video reached the output")
        if remote_probe["video_kbps"] < 1500:
            problems.append(
                f"remote: only {remote_probe['video_kbps']} kbps video reached the output")
        # At the same 720p resolution, 4 Mbps must produce materially more
        # payload than 1 Mbps. Tolerate encoder overshoot on hard content; the
        # point is direction, not an exact rate-control model.
        if (host_high_probe["video_kbps"] < host_probe["video_kbps"] + 500
                and host_high_probe["video_kbps"] < host_probe["video_kbps"] * 1.3):
            problems.append(
                "changing the video bitrate at 720p did not move the output: "
                f"1 Mbps -> {host_probe['video_kbps']} kbps, "
                f"4 Mbps -> {host_high_probe['video_kbps']} kbps")
        if remote_probe["video_kbps"] < host_probe["video_kbps"] * 1.5:
            problems.append(
                "remote/host video bitrates are too close: "
                f"{remote_probe['video_kbps']} vs {host_probe['video_kbps']} kbps")
        if not (30 <= host_probe["audio_kbps"] <= 110):
            problems.append(
                f"host: {host_probe['audio_kbps']} kbps audio, expected about 64")
        if not (30 <= host_high_probe["audio_kbps"] <= 110):
            problems.append(
                f"host-high: {host_high_probe['audio_kbps']} kbps audio, expected about 64")
        if not (130 <= remote_probe["audio_kbps"] <= 260):
            problems.append(
                f"remote: {remote_probe['audio_kbps']} kbps audio, expected about 192")
        if remote_probe["audio_kbps"] < host_probe["audio_kbps"] * 1.5:
            problems.append(
                "remote/host audio bitrates are too close: "
                f"{remote_probe['audio_kbps']} vs {host_probe['audio_kbps']} kbps")

        print("[settings] --- summary ---")
        for label, probe in (("host 720p/1M/64k", host_probe),
                             ("host 720p/4M/64k", host_high_probe),
                             ("remote 1080p/6M/192k", remote_probe)):
            print(f"[settings] {label}: {probe['width']}x{probe['height']} "
                  f"{probe['video_kbps']} kbps video, "
                  f"{probe['audio_kbps']} kbps audio, "
                  f"{probe['video_fps']} fps, "
                  f"{probe['video_max_gap_ms']}ms video gap, "
                  f"{probe['audio_max_gap_ms']}ms audio gap")
        if problems:
            print("[settings] FAILED:")
            for problem in problems:
                print(f"[settings]  - {problem}")
            print("[settings] --- server log tail ---")
            print(tail(server_log))
            print("[settings] --- MediaMTX log tail ---")
            print(tail(mtx_log))
            print("[settings] PROBLEMS: " + "; ".join(problems))
            return 1
        print("[settings] OK: selected resolution, video bitrate and audio "
              "bitrate reached the real encoded output on host and remote pages")
        return 0
    except Exception as err:
        print(f"[settings] ERROR: {err}")
        print("[settings] --- server log tail ---")
        print(tail(server_log))
        print("[settings] --- MediaMTX log tail ---")
        print(tail(mtx_log))
        print("[settings] --- Chrome log tail ---")
        print(tail(chrome_log))
        print(f"[settings] PROBLEMS: {err}")
        return 1
    finally:
        release_awake()
        if os.environ.get("STUDIO_E2E_KEEP") == "1":
            print(f"[settings] KEEP: work={work} mtx={mtx and mtx.pid} "
                  f"server={server and server.pid} chrome={chrome_proc and chrome_proc.pid}")
        else:
            try:
                if proxy:
                    proxy.shutdown()
                    proxy.server_close()
            except Exception:
                pass
            # The Popen PID is Chrome's short-lived launcher, not the browser.
            # Close the real browser through CDP, then kill the browser PID as
            # a fallback so no renderer keeps the GPU or the screen busy for
            # the next profile or E2E run.
            try:
                if browser:
                    browser.send("Browser.close")
            except Exception:
                pass
            try:
                if page:
                    page.close()
            except Exception:
                pass
            try:
                if browser:
                    browser.close()
            except Exception:
                pass
            time.sleep(1.0)
            kill_tree(browser_pid)
            kill_tree(chrome_proc and chrome_proc.pid)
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
