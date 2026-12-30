"""Independent loopback tests: python -m unittest -v test_stream_host.

Set STREAM_TEST_ROOT to compare another checkout. No external servers, TURN
credentials, hardware encoders or Windows binaries are required.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import gzip
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
from threading import Thread
import time
import unittest

ROOT = Path(os.environ.get('STREAM_TEST_ROOT', Path(__file__).resolve().parent))


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def request(port, path, headers=None, method='GET', body=None):
    conn = HTTPConnection('127.0.0.1', port, timeout=8)
    try:
        conn.request(method, path, headers=headers or {}, body=body)
        response = conn.getresponse()
        return response.status, response.headers, response.read()
    finally:
        conn.close()


@contextmanager
def host(root=ROOT, preload=None, **env):
    port = free_port()
    cmd = ['node'] + (['--require', str(preload)] if preload else []) + ['server.js']
    defaults = dict(PORT=str(port), MEDIAMTX_PORT=str(free_port()),
                    MEDIAMTX_API_PORT=str(free_port()), CF_TURN_KEY_ID='', CF_TURN_KEY_TOKEN='')
    with tempfile.TemporaryFile() as output:
        child = subprocess.Popen(cmd, cwd=root, env={**os.environ, **defaults, **env},
                                 stdout=output, stderr=subprocess.STDOUT)
        try:
            for _ in range(200):
                if child.poll() is not None:
                    break
                try:
                    if request(port, '/streaming/')[0] == 200:
                        break
                except OSError:
                    pass
                time.sleep(.025)
            else:
                raise TimeoutError('host did not become ready')
            if child.poll() is not None:
                output.seek(0)
                raise RuntimeError(output.read().decode())
            yield port
        finally:
            child.terminate()
            child.wait(timeout=5)
            output.seek(0)
            if b'[Resilience]' in output.read():
                raise AssertionError('host hit a process-wide exception handler')


@contextmanager
def upstream(reply):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.server.paths.append(self.path)
            reply(self)

        do_POST = do_GET

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        server.paths = []
        thread = Thread(target=server.serve_forever, args=(.05,), daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


class HostChecks(unittest.TestCase):
    def test_static_variants(self):
        with host() as port:
            path = '/streaming/app.js'
            expected = (ROOT / 'app.js').read_bytes()
            for encoding, compressed in [('gzip;q=0, *;q=1', False), ('x-gzip-extra', False),
                                         ('GZIP; q=0.8', True), ('identity', False),
                                         ('gzip;q=0.1, identity;q=1', False), ('*', True)]:
                with self.subTest(encoding=encoding):
                    status, h, data = request(port, path, {'Accept-Encoding': encoding})
                    self.assertEqual(status, 200)
                    self.assertEqual(h.get('Content-Encoding'), 'gzip' if compressed else None)
                    self.assertEqual(h.get('Vary'), 'Accept-Encoding')
                    self.assertEqual(gzip.decompress(data) if compressed else data, expected)
            self.assertEqual(request(port, path, {'Accept-Encoding': 'gzip;q=0, identity;q=0'})[0], 406)
            strong = h['ETag'].removeprefix('W/')
            self.assertEqual(request(port, path, {'If-None-Match': strong})[0], 304)

    def test_gzip_refresh_after_same_size_replacement(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ('index.html', 'studio_ingest.js', 'internet_rendition.js', 'server.js'):
                shutil.copyfile(ROOT / name, Path(tmp) / name)
            asset = Path(tmp) / 'app.js'
            with host(tmp) as port:
                def get(_):
                    return request(port, '/app.js', {'Accept-Encoding': 'gzip'})
                etags = set()
                for value in (b'a', b'b'):
                    asset.write_bytes(value * 65536)
                    os.utime(asset, (1700000000, 1700000000))
                    with ThreadPoolExecutor(8) as pool:
                        for status, h, data in pool.map(get, range(12)):
                            self.assertEqual(status, 200)
                            etags.add(h['ETag'])
                            self.assertEqual(gzip.decompress(data), asset.read_bytes())
                    time.sleep(.05)
                self.assertEqual(len(etags), 2)

    def test_mint_single_flight_and_expired_renewal(self):
        def mint(handler):
            handler.rfile.read(int(handler.headers['Content-Length']))
            time.sleep(.15)
            handler.send_response(503 if handler.server.failed else 200)
            handler.end_headers()
            handler.wfile.write(b'{"iceServers":[{"urls":"turn:fixture.invalid:3478"}]}')

        with tempfile.TemporaryDirectory() as tmp, upstream(mint) as stub:
            stub.failed = False
            clock = Path(tmp) / 'clock.js'
            clock.write_text("const now = Date.now; Date.now = () => now() + "
                             "(require('fs').existsSync(__dirname + '/late') ? 90000 : 0)")
            with host(preload=clock, CF_TURN_API_BASE=f'http://127.0.0.1:{stub.server_port}',
                      CF_TURN_KEY_ID='fixture', CF_TURN_KEY_TOKEN='fixture', CF_TURN_TTL_SECONDS='60') as port:
                def get(_):
                    status, headers, body = request(port, '/stream-api/turn')
                    self.assertEqual(status, 200)
                    self.assertEqual(headers['X-Rydius-Ice-Cache-Ms'], '30000' if stub.failed else '25000')
                    return json.loads(body)['iceServers']
                with ThreadPoolExecutor(8) as pool:
                    answers = list(pool.map(get, range(8)))
                self.assertTrue(all(len(answer) == 2 for answer in answers))
                with self.subTest('concurrent requests'):
                    self.assertEqual(len(stub.paths), 1)
                stub.failed = True
                (Path(tmp) / 'late').touch()
                self.assertEqual(len(get(None)), 1, 'expired TURN returned after failed refresh')
                self.assertEqual(len(get(None)), 1)
                self.assertEqual(len(stub.paths), 2, 'backoff did not suppress a second retry')

    def test_proxy_response_and_relative_location(self):
        def respond(handler):
            handler.send_response(201)
            handler.send_header('Connection', 'close, X-Local')
            handler.send_header('X-Local', 'upstream only')
            handler.send_header('Location', 'whep/session?x=1')
            handler.send_header('ETag', '"session"')
            handler.end_headers()
            handler.wfile.write(b'answer')
        with upstream(respond) as stub, host(MEDIAMTX_PORT=str(stub.server_port)) as port:
            status, h, body = request(port, '/stream-api/live/whep', method='POST')
            self.assertEqual((status, body), (201, b'answer'))
            self.assertEqual(h['ETag'], '"session"')
            self.assertEqual(h['Location'], '/stream-api/live/whep/session?x=1')
            self.assertNotIn('X-Local', h)

    def test_chat_rejects_oversize_ids_and_refunds_quota(self):
        with host() as port:
            for endpoint, fields in [('messages', {'text': 'hello'}), ('reactions', {'emoji': 'fire'})]:
                path = '/stream-api/chat/' + endpoint
                for _ in range(6):
                    status, _, _ = request(port, path, method='POST',
                                           body=json.dumps(dict(fields, clientId='x'*12000)))
                    self.assertEqual(status, 400)
                self.assertEqual(request(port, path, method='POST', body=json.dumps(fields))[0], 200)

    def test_slow_chat_recovers_missed_messages_on_drain(self):
        # Exercise the real HTTP handlers with deterministic backpressure.
        # The first five reactions fill the queue. The second missed message
        # triggers drain, with no client reconnect or new message to wake it.
        with tempfile.TemporaryDirectory() as tmp:
            setup = Path(tmp) / 'pressure.js'
            setup.write_text("""
const proto = require('http').ServerResponse.prototype;
const write = proto.write;
const end = proto.end;
let subscriber, messages = 0;
proto.write = function(chunk, ...args) {
    const ok = write.call(this, chunk, ...args);
    if (String(chunk).startsWith('event: reaction')) {
        subscriber = this;
        return false;
    }
    return ok;
};
proto.end = function(...args) {
    const result = end.apply(this, args);
    if (this.req.url.endsWith('/messages') && ++messages === 2) subscriber.emit('drain');
    return result;
};
""")
            with host(preload=setup) as port:
                conn = HTTPConnection('127.0.0.1', port, timeout=2)
                try:
                    conn.request('GET', '/stream-api/chat/events')
                    response = conn.getresponse()
                    self.assertEqual(response.status, 200)
                    for _ in range(5):
                        self.assertEqual(request(port, '/stream-api/chat/reactions', method='POST',
                                                 body='{"emoji":"fire"}')[0], 200)
                    for text in ['first', 'second']:
                        self.assertEqual(request(port, '/stream-api/chat/messages', method='POST',
                                                 body=json.dumps({'text': text}))[0], 200)
                    snapshots = []
                    while len(snapshots) < 2:
                        line = response.readline()
                        self.assertTrue(line)
                        if line.startswith(b'data: '):
                            event = json.loads(line[6:])
                            if 'history' in event:
                                snapshots.append(event)
                    self.assertEqual([m['text'] for m in snapshots[-1]['history']], ['first', 'second'])
                    self.assertEqual(snapshots[-1]['reactionCounts']['fire'], 5)
                finally:
                    conn.close()
