'use strict';

// Run the actual hook including startup, retry, and timer callbacks. Replace
// the host boundaries so a test never spawns or signals a real encoder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const path = require('node:path');
const root = process.env.STREAM_TEST_ROOT || __dirname;
const code = fs.readFileSync(path.join(root, 'codec_bridge.js'), 'utf8');

async function bridge(tracks = ['AV1', 'MPEG-4 Audio']) {
    const state = { now: 0, probes: 0, calls: 0, children: [], tracks, counts: [1, 2] };
    const processes = {
        spawnSync(name, args) {
            if (args.includes('-decoders')) return { status: 0, stdout: '' };
            state.probes++;
            return { status: 0, stdout: 'avg_frame_rate=' + (state.fps || 60) + '/1' };
        },
        spawn(name, args) {
            const child = Object.assign(new EventEmitter(), {
                pid: 1234, stderr: new EventEmitter(), args, killed: 0,
                kill() { this.killed++; },
            });
            state.children.push(child);
            return child;
        }
    };
    const sandbox = {
        console: { log() {}, error(...args) { state.log = args; } },
        __dirname: root,
        require(name) {
            if (name === 'child_process') return processes;
            if (name === 'fs') return { writeFileSync() {}, readFileSync() {}, unlinkSync() {}, existsSync: () => false };
            return require(name);
        },
        module: {}, process: { env: { BRIDGE_FFMPEG: 'ffmpeg' }, argv: [], on() {}, exit(code) { state.exit = code; } },
        Date: class extends Date { static now() { return state.now; } },
        AbortSignal, setTimeout(cb) { setImmediate(cb); },
        setInterval(cb, ms) { state.tick = () => { state.now += ms; return cb(); }; },
        clearInterval() {},
        async fetch() {
            state.calls++;
            if (state.offline) throw new Error('offline');
            return { ok: true, json: async () => ({ items: [
                { name: 'live', ready: true, tracks: state.tracks },
                ...['live-h264', 'live-av1'].map((name, i) => ({
                    name, online: true, tracks2: [{ codec: i ? 'AV1' : 'H264' }],
                    bytesReceived: state.counts[i],
                }))
            ] }) };
        }
    };
    vm.runInNewContext(code + '\nmain();', sandbox);
    await new Promise(setImmediate);
    assert.equal(state.children.length, 1);
    state.now = 21000;
    state.calls = 0;
    return state;
}

test('H264/AAC copy skips the RTSP probe and a later transcode probes its own fps', async () => {
    const b = await bridge(['H264', 'MPEG-4 Audio']);
    assert.equal(b.probes, 0);
    b.tracks = ['AV1', 'Opus'];
    b.fps = 24;
    b.children[0].emit('close', 1);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(b.probes, 1);
    const args = b.children[1].args;
    assert.equal(args[args.indexOf('-g') + 1], '12');
});

test('use one coherent paths snapshot per tick including initial baseline', async () => {
    const b = await bridge();
    await b.tick();
    assert.equal(b.calls, 1);
    await b.tick();
    assert.equal(b.calls, 2);
});

test('alternating slow outputs do not masquerade as a single stalled output', async () => {
    const b = await bridge();
    await b.tick();
    for (let i = 0; i < 12; i++) {
        b.counts[i % 2]++;
        await b.tick();
    }
    assert.equal(b.children[0].killed, 0);
    for (let i = 0; i < 5; i++) {
        b.counts[0]++;
        await b.tick();
    }
    assert.equal(b.children[0].killed, 1);
});

for (const mode of ['offline', 'null counter']) {
    test(mode + ' breaks the streak and recovery needs a fresh baseline', async () => {
        const b = await bridge();
        await b.tick();
        for (let i = 0; i < 4; i++) await b.tick();
        b.offline = mode === 'offline';
        if (!b.offline) b.counts[1] = null;
        for (let i = 0; i < 6; i++) await b.tick();
        b.offline = false;
        b.counts = [1, 2];
        for (let i = 0; i < 5; i++) await b.tick();
        assert.equal(b.children[0].killed, 0);
        await b.tick();
        assert.equal(b.children[0].killed, 1);
    });
}
