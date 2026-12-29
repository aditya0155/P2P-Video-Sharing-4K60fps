'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const host = '127.0.0.1';
const endpoint = '/live/whep';

async function listen(server) {
    server.listen(0, host);
    await once(server, 'listening');
    return server.address().port;
}

// Exercise the real server.js entry point with an isolated MediaMTX stand-in.
async function fixture(t) {
    const deletes = [];
    const readers = new Set();
    const upstream = http.createServer((req, res) => {
        req.resume();
        if (req.method === 'DELETE') {
            deletes.push(req.url);
            readers.delete(req.url);
            res.writeHead(204).end();
            return;
        }
        upstream.emit('offer', res);
    });
    const port = await listen(upstream);
    const reservation = http.createServer();
    const proxyPort = await listen(reservation);
    await new Promise(resolve => reservation.close(resolve));
    const child = spawn(process.execPath, [require.resolve('./server.js')], {
        env: { PATH:process.env.PATH, PORT:String(proxyPort), MEDIAMTX_PORT:String(port),
            MEDIAMTX_API_PORT:String(port) }, stdio:['ignore','pipe','pipe']
    });
    t.after(() => {
        child.kill();
        upstream.closeAllConnections();
        upstream.close();
    });
    child.stderr.resume();
    await new Promise((resolve, reject) => {
        child.stdout.on('data', resolve);
        child.once('error', reject);
        child.once('exit', code => reject(new Error('Proxy exited: ' + code)));
    });
    async function offer(path = endpoint) {
        const received = once(upstream, 'offer');
        const client = http.request({host, port:proxyPort, method:'POST',
            path:'/stream-api' + path, headers:{'Content-Type':'application/sdp'}});
        client.on('error', () => {}); // Intentional cancellation before a response.
        client.end('v=0\r\n');
        const [response] = await received;
        return {client, response};
    }
    return {offer, deletes, readers, origin:'http://' + host + ':' + port};
}

test('WHEP cancellation before headers closes the pending request without guessing a reader', {timeout:5000}, async t => {
    const {offer, deletes} = await fixture(t);
    const {client, response} = await offer();
    const closed = once(response, 'close');
    client.destroy();
    await closed;
    assert.equal(response.writableFinished, false);
    response.end('late answer');
    assert.deepEqual(deletes, []);
});

test('a cancelled partial WHEP answer releases only its own reader', {timeout:5000}, async t => {
    const {offer, readers, deletes, origin} = await fixture(t);
    const stale = await offer();
    const path = endpoint + '/stale?keep=1';
    readers.add(path);
    stale.response.writeHead(201, {Location: origin + path});
    stale.response.write('v=0\r\n');
    const [partial] = await once(stale.client, 'response');
    assert.equal(partial.headers.location, '/stream-api' + path);
    const closed = once(stale.response, 'close');
    partial.destroy();
    await closed;

    const current = await offer();
    const active = endpoint + '/active';
    readers.add(active);
    current.response.writeHead(201, {Location:active}).end('answer');
    const [ok] = await once(current.client, 'response');
    assert.equal(ok.statusCode, 201);
    assert.equal(ok.headers.location, '/stream-api' + active);
    let body = '';
    for await (const chunk of ok) body += chunk;
    assert.equal(body, 'answer');
    for (let i = 0; i < 50 && readers.has(path); i++) await delay(10);
    assert.deepEqual([...readers], [active]);
    assert.deepEqual(deletes, [path]);
});

test('abandoned answers never delete unrelated resources or failed creations', {timeout:5000}, async t => {
    const {offer, deletes} = await fixture(t);
    for (const [status, location] of [[201,'/live/whip/publisher'], [201,'/live-av1/whep/other'],
        [201,'http://127.0.0.1:1/live/whep/foreign'], [201,'/live/whep/one/two'], [201,'/live/whep/'], [400,'/live/whep/existing']]) {
        const {client, response} = await offer();
        response.writeHead(status, {Location:location});
        response.write('partial');
        const [partial] = await once(client, 'response');
        const closed = once(response, 'close');
        partial.destroy();
        await closed;
    }
    await delay(50);
    assert.deepEqual(deletes, []);
});

test('a truncated rendition response releases its relative reader exactly once', {timeout:5000}, async t => {
    const {offer, deletes} = await fixture(t);
    const {client, response} = await offer('/live-h264/whep');
    response.writeHead(201, {Location:'whep/reader-id', 'Content-Length':'100'});
    response.write('partial');
    const [partial] = await once(client, 'response');
    assert.equal(partial.headers.location, '/stream-api/live-h264/whep/reader-id');
    const closed = new Promise(resolve => partial.once('close', resolve));
    partial.on('error', () => {});
    partial.resume();
    response.destroy();
    await closed;
    assert.equal(partial.complete, false);
    for (let i = 0; i < 50 && !deletes.length; i++) await delay(10);
    assert.deepEqual(deletes, ['/live-h264/whep/reader-id']);
});
