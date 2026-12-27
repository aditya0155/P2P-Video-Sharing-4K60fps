"""Opt-in legacy /broadcast checks with Playwright and Chromium.

Real canvas capture and DOM, synthetic colored sources, simulated peer and
signaling to force disconnect and cancellation races without camera access.
Run with python -m unittest -v check_broadcast_browser.
"""
import shutil
import unittest
from playwright.sync_api import sync_playwright
from test_stream_host import host

FIXTURES = """
const capture = HTMLCanvasElement.prototype.captureStream;
function source(color) {
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 240;
    const stream = capture.call(c, 30);
    const ctx = c.getContext('2d');
    ctx.fillStyle = color;
    const timer = setInterval(() => ctx.fillRect(0, 0, c.width, c.height), 33);
    stream.getTracks()[0].onended = () => clearInterval(timer);
    return stream;
}
navigator.mediaDevices.getDisplayMedia = async () => window.screenSource = source('blue');
navigator.mediaDevices.getUserMedia = async () => window.cameraSource = source('red');
window.deleted = [];
const nativeFetch = window.fetch;
window.fetch = async (url, opts) => {
    if (url === '/stream-api/turn') return Response.json({iceServers: []});
    if (opts?.method === 'DELETE') { deleted.push(url); return new Response(); }
    if (opts?.method !== 'POST') return nativeFetch(url, opts);
    const response = new Response('v=0\\r\\n', {
        status: 201, headers: {Location: window.badLocation || '/stream-api/live/whip/session-' + window.peer.id}
    });
    if (window.stallAnswer) {
        response.text = () => new Promise((resolve, reject) => {
            opts.signal.addEventListener('abort', () => reject(opts.signal.reason), {once: true});
        });
    }
    if (window.delayPost) await new Promise(resolve => window.finishPost = resolve);
    return response;
};
let serial = 0;
window.RTCPeerConnection = class extends EventTarget {
    constructor() {
        super();
        this.id = ++serial;
        this.iceGatheringState = 'complete';
        window.peer = this;
    }
    addTransceiver() { return {sender: {}}; }
    async createOffer() { return {sdp: 'v=0\\r\\n'}; }
    async setLocalDescription(offer) {
        this.localDescription = offer;
        setTimeout(() => this.dispatchEvent(new Event('icegatheringstatechange')), 50);
    }
    async setRemoteDescription() { this.setState('connected'); }
    setState(s) { this.connectionState = s; this.onconnectionstatechange?.(); }
    async getStats() { return new Map(); }
    close() { this.closed = true; }
};
const timer = window.setTimeout;
window.setTimeout = (fn, ms, ...args) => timer(fn, ms === 8000 || ms === 25000 ? 600 : ms, ...args);
"""


class Broadcast(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.host = host()
        cls.origin = 'http://127.0.0.1:' + str(cls.host.__enter__())
        cls.addClassCleanup(cls.host.__exit__, None, None, None)
        cls.playwright = sync_playwright().start()
        cls.addClassCleanup(cls.playwright.stop)
        cls.browser = cls.playwright.chromium.launch(executable_path=shutil.which('chromium'))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        page = self.page = self.browser.new_page()
        self.addCleanup(page.close)
        self.errors = []
        page.on('pageerror', lambda e: self.errors.append(str(e)))
        page.add_init_script(FIXTURES)
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(self.origin + '/') else r.abort())
        page.goto(self.origin + '/streaming/broadcast')
        page.select_option('#set-resolution', '1280x720')

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def start(self):
        self.page.click('#btn-pick-screen')
        self.page.click('#btn-go-live')
        self.page.wait_for_function("document.querySelector('#studio-status-text').textContent === 'LIVE'",
                                    timeout=2500)

    def test_camera_preview_and_pip_pixels(self):
        p = self.page
        p.click('#btn-toggle-camera')
        p.wait_for_timeout(300)
        self.assertFalse(p.is_visible('#studio-preview-placeholder'))
        p.click('#btn-pick-screen')
        p.click('[data-scene=pip]')
        p.wait_for_timeout(350)
        def pixel(x, y):
            return p.evaluate("""([x,y]) => Array.from(document.querySelector('canvas')
                .getContext('2d').getImageData(x, y, 1, 1).data)""", [x, y])
        self.assertGreater(pixel(640, 360)[2], 200)
        self.assertGreater(pixel(1180, 620)[0], 200, 'camera missing inside bottom-right clip')

    def test_camera_only_unplug_stops_and_clears_preview(self):
        p = self.page
        p.click('#btn-toggle-camera')
        p.click('[data-scene=camera]')
        p.click('#btn-go-live')
        p.wait_for_timeout(300)
        self.assertEqual(p.inner_text('#studio-status-text'), 'LIVE')
        p.evaluate("cameraSource.getVideoTracks()[0].dispatchEvent(new Event('ended'))")
        self.assertEqual(p.inner_text('#studio-status-text'), 'IDLE')
        self.assertTrue(p.is_visible('#studio-preview-placeholder'))

    def test_fresh_grace_period_on_each_disconnect(self):
        p = self.page
        self.start()
        p.evaluate("peer.setState('disconnected')")
        p.wait_for_timeout(350)
        p.evaluate("peer.setState('connected'); peer.setState('disconnected')")
        p.wait_for_timeout(320)
        self.assertEqual(p.inner_text('#studio-status-text'), 'CONNECTING')
        p.evaluate("peer.setState('connected')")
        p.wait_for_timeout(350)
        self.assertEqual(p.inner_text('#studio-status-text'), 'LIVE')

    def test_capture_failure_releases_setup_immediately(self):
        p = self.page
        p.evaluate("() => { HTMLCanvasElement.prototype.captureStream = () => {throw new Error('no capture')} }")
        p.click('#btn-pick-screen')
        p.click('#btn-go-live')
        p.wait_for_timeout(300)
        self.assertEqual(p.inner_text('#studio-status-text'), 'IDLE')

    def test_stalled_answer_releases_publisher_after_deadline(self):
        p = self.page
        p.evaluate('window.stallAnswer = true')
        p.click('#btn-pick-screen')
        p.click('#btn-go-live')
        p.wait_for_function('deleted.length === 1', timeout=3000)
        self.assertEqual(p.evaluate('deleted'), [self.origin + '/stream-api/live/whip/session-1'])
        self.assertEqual(p.inner_text('#studio-status-text'), 'IDLE')

    def test_malformed_location_does_not_break_valid_answer(self):
        self.page.evaluate("window.badLocation = 'http://['")
        self.start()
        self.page.click('#btn-stop')
        self.assertEqual(self.page.evaluate('deleted'), [])

    def test_stop_before_response_headers_releases_only_old_session(self):
        p = self.page
        p.evaluate('window.delayPost = true')
        p.click('#btn-pick-screen')
        p.click('#btn-go-live')
        p.wait_for_function('!!window.finishPost', timeout=2500)
        p.click('#btn-stop')
        p.evaluate('window.delayPost = false')
        p.click('#btn-go-live')
        p.wait_for_function("document.querySelector('#studio-status-text').textContent === 'LIVE'", timeout=2500)
        p.evaluate('finishPost()')
        p.wait_for_timeout(100)
        self.assertEqual(p.evaluate('deleted'), [self.origin + '/stream-api/live/whip/session-1'])
        self.assertEqual(p.inner_text('#studio-status-text'), 'LIVE')

    def test_ended_screen_cannot_restart_or_retain_old_frame(self):
        p = self.page
        self.start()
        p.evaluate("screenSource.getVideoTracks()[0].dispatchEvent(new Event('ended'))")
        p.click('#btn-go-live')
        p.wait_for_timeout(250)
        self.assertEqual(p.inner_text('#studio-status-text'), 'IDLE')
        self.assertTrue(p.is_visible('#studio-preview-placeholder'))

    def test_live_scene_switch_keeps_pending_resolution_for_next_start(self):
        p = self.page
        self.start()
        p.select_option('#set-resolution', '1920x1080')
        p.click('[data-scene=pip]')
        self.assertEqual(p.evaluate("document.querySelector('canvas').width"), 1280)
        p.click('#btn-stop')
        self.assertEqual(p.evaluate("document.querySelector('canvas').width"), 1920)

    def test_current_studio_entry_and_source_picker(self):
        p = self.page
        p.goto(self.origin + '/streaming/studio')
        p.click('#btn-pick-source')
        p.wait_for_function("window.screenSource && !document.querySelector('#btn-start').disabled",
                            timeout=5000)
        self.assertTrue(p.is_enabled('#btn-start'))
