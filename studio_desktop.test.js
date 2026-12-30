'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { desktopServer } = require('./studio_desktop');

test('Windows confirmation is restricted to local Studio and shuts down on disconnect', async t => {
    let args;
    const child = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()});
    const server = desktopServer((cmd, argv) => {
        assert.equal(cmd, 'python');
        args = argv;
        return child;
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const url = 'http://127.0.0.1:' + server.address().port + '/broadcast';
    const origin = 'https://stream.rydius.in';
    const settings = {height:1440, fps:120, kbps:9250, audioBitrate:128000, cbr:true};
    function post(headers = {}, body = settings) {
        return fetch(url, {method:'POST', headers:{origin, 'Content-Type':'application/json',
            'X-Studio-Intent':'desktop', ...headers}, body:JSON.stringify(body)});
    }
    const cors = await fetch(url, {method:'OPTIONS', headers:{origin}});
    assert.equal(cors.status,204);
    assert.equal(cors.headers.get('access-control-allow-origin'),origin);
    assert.equal((await post({origin:'https://other.example'})).status,403);
    assert.equal((await post({'X-Forwarded-For':'192.0.2.1'})).status,403);
    assert.equal((await post({'X-Studio-Intent':''})).status,403);
    assert.equal((await post({}, {...settings, fps:999})).status,400);
    assert.equal((await post({}, {...settings, padding:'!'.repeat(2000)})).status,413);
    assert.equal(args,undefined);
    const response = await post({}, {...settings, url:'https://other.example'});
    assert.equal(response.status,200);
    assert.deepEqual(args,['-u','windows_studio.py','--from-studio',origin,'1440','120','9250','128000','1']);
    assert.equal((await post()).status,409);
    const disconnected = once(child.stdin, 'finish');
    child.stdout.write('{"type":"approved"}\n');
    const reader = response.body.getReader();
    assert.equal(JSON.parse(new TextDecoder().decode((await reader.read()).value)).type,'approved');
    await reader.cancel();
    await disconnected;
    child.emit('close',0);
});
