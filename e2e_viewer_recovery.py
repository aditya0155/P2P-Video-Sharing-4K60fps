"""Run with Python Playwright and Chromium. No publisher or external services."""
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
WHEP = '/stream-api/live/whep'


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split('?')[0]
        if path in ('/streaming/', '/streaming/app.js', '/streaming/style.css'):
            file = ROOT / (path.split('/')[-1] or 'index.html')
            data = file.read_bytes()
            mime = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css'}[file.suffix]
        elif path == '/stream-api/v3/paths/list':
            self.server.polls.append(time.monotonic())
            if len(self.server.polls) == 1:
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', '100')
                self.end_headers()
                self.wfile.write(b'{')
                self.server.stop.wait(45)
                return
            data = b'{"items":[{"name":"live","ready":true,"tracks":["H264","Opus"]}]}'
            mime = 'application/json'
        elif path == '/stream-api/turn':
            data, mime = b'{"iceServers":[]}', 'application/json'
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header('Content-Type', mime)
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        offer = self.rfile.read(int(self.headers['Content-Length']))
        if self.path != WHEP or b'm=video' not in offer:
            self.send_error(400)
            return
        self.server.events.append(('POST', time.monotonic()))
        self.send_response(201)
        self.send_header('Location', WHEP + '/reader')
        self.send_header('Content-Length', '100')
        self.end_headers()
        self.wfile.write(b'v=0\r\n')
        self.server.stop.wait(30)  # Leave the SDP incomplete beyond both watchdogs.

    def do_DELETE(self):
        self.server.events.append((self.path, time.monotonic()))
        self.send_response(204)
        self.end_headers()


def main():
    with ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as server, sync_playwright() as pw:
        server.events = []
        server.polls = []
        server.stop = threading.Event()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = f'http://127.0.0.1:{server.server_port}'
        browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            page = browser.new_page()
            page.route('**/*', lambda route: route.continue_()
                       if route.request.url.startswith(origin + '/') else route.abort())
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto(origin + '/streaming/')
            deadline = time.monotonic() + 39
            while len(server.events) < 3 and time.monotonic() < deadline:
                page.wait_for_timeout(100)
            assert not errors, errors
            assert len(server.polls) >= 2, server.polls
            retry = server.polls[1] - server.polls[0]
            assert 5 <= retry < 9, retry
            print(f'Retried stalled status probe after {retry:.2f}s')
            events = server.events[:3]
            assert [event for event, _ in events] == ['POST', WHEP + '/reader', 'POST'], events
            elapsed = events[1][1] - events[0][1]
            assert 9 < elapsed < 13, elapsed
            print(f'Released stalled reader after {elapsed:.2f}s and retried automatically')
        finally:
            server.stop.set()
            browser.close()
            server.shutdown()


if __name__ == '__main__':
    main()
