'use strict';

// Exercise the shipped closures with deterministic browser clocks and I/O.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function load(start, end, globals) {
    const from = app.indexOf(start);
    const to = app.indexOf(end, from);
    assert.ok(from >= 0 && to > from, 'missing viewer code');
    const context = vm.createContext({
        window: { location: { origin: 'http://localhost:3000' } },
        AbortController, URL, setTimeout, clearTimeout, ...globals
    });
    vm.runInContext(app.slice(from, to), context);
    return context;
}


function viewer(overrides = {}) {
    const timers = new Map();
    const calls = { disconnected: 0, created: 0, answered: 0, posted: 0 };
    const ctx = load('async function connectStream()', 'function handleConnected()', {
        connectionAttemptId: 0, gatherTimeout: null, whepPostTimeout: null, whepAbortController: null, timers, calls, connectTimeout: null, isConnected: false, isConnecting: false,
        peerConnection: null, currentSessionId: 0, activeStreamPath: 'live',
        WHEP_PATH: '/stream-api/live/whep', whepSessionUrl: null,
        updateUIState() {}, configureCodecPreferences() {}, optimizeSdp: (sdp) => sdp,
        handleDisconnected() { calls.disconnected++; },
        setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
        clearTimeout(fn) { timers.delete(fn); },
        fetchIceServers: async () => [],
        RTCSessionDescription: class {},
        RTCPeerConnection: class extends EventTarget {
            constructor() { super(); calls.created++; }
            getConfiguration() { return { iceServers: [] }; }
            addTransceiver() {}
            async createOffer() { return { sdp: 'v=0' }; }
            async setLocalDescription(offer) {
                this.localDescription = offer;
                this.iceGatheringState = 'complete';
            }
            async setRemoteDescription() { calls.answered++; }
        },
        async fetch() {
            calls.posted++;
            return new Response('v=0', { status: 201, headers: { Location: '/stream-api/live/whep/id' } });
        },
        ...overrides
    });
    return ctx;
}

for (const name of ['AbortError', 'OperationError']) {
    test(name + ' during setup enters the retry path once', async () => {
        const ctx = viewer({
            RTCPeerConnection: class { constructor() { throw Object.assign(new Error('setup failed'), { name }); } }
        });
        await ctx.connectStream();
        assert.equal(ctx.calls.disconnected, 1);
    });
}

test('superseded ICE prefetch cannot replace a newer connection', async () => {
    const ctx = viewer();
    const pending = ctx.connectStream();
    const replacement = {};
    ctx.connectionAttemptId++; ctx.peerConnection = replacement;
    ctx.connectTimeout = () => {};
    await new Promise(setImmediate);
    assert.equal(ctx.calls.created, 0);
    await pending;
    assert.equal(ctx.peerConnection, replacement);
});

test('an already-complete gather posts immediately and cancels the 6s timer', async () => {
    const ctx = viewer();
    const pending = ctx.connectStream();
    await new Promise(setImmediate);
    assert.equal(ctx.calls.posted, 1);
    await pending;
    assert.equal(ctx.calls.answered, 1);
    assert.deepEqual([...ctx.timers.values()], [15000]);
});

test('superseded SDP response cannot touch a closed peer or the next watchdog', async () => {
    const replacement = () => {};
    const ctx = viewer({
        fetch: async () => ({
            ok: true, headers: new Headers(),
            async text() {
                ctx.peerConnection = {};
                ctx.connectTimeout = replacement;
                return 'v=0';
            }
        })
    });
    const attempt = ctx.connectStream();
    await new Promise(setImmediate);
    for (const [fn, ms] of ctx.timers) if (ms === 6000) fn();
    await attempt;
    assert.equal(ctx.calls.answered, 0);
    assert.equal(ctx.connectTimeout, replacement);
    assert.equal(ctx.calls.disconnected, 0);
});

test('WHEP timeout covers a stalled SDP body after successful headers', async () => {
    const ctx = viewer({
        fetch: async (_, options) => ({
            ok: true, headers: new Headers({ Location: 'whep/reader' }),
            text: () => new Promise((_, reject) => {
                options.signal.addEventListener('abort', () => reject(options.signal.reason));
            })
        })
    });
    const pending = ctx.connectStream();
    await new Promise(setImmediate);
    assert.equal(ctx.whepSessionUrl, 'http://localhost:3000/stream-api/live/whep/reader');
    const timer = [...ctx.timers].find(([, ms]) => ms === 10000);
    assert.ok(timer, 'timer cleared before reading answer');
    timer[0]();
    await pending;
    assert.equal(ctx.calls.disconnected, 1);
    assert.equal(ctx.calls.answered, 0);
    assert.equal(ctx.whepPostTimeout, null);
});

test('ignore unrelated WHEP teardown destinations while playing valid SDP', async () => {
    for (const location of ['/stream-api/live/whip/other', 'https://example.invalid/live/whep/foreign']) {
        const ctx = viewer({
            fetch: async () => new Response('v=0', { status: 201, headers: { Location: location } })
        });
        await ctx.connectStream();
        assert.equal(ctx.whepSessionUrl, null);
        assert.equal(ctx.calls.answered, 1);
    }
});

for (const stage of ['headers', 'body']) {
    test('status poll bounds stalled ' + stage + ' and ignores obsolete failures', async () => {
        for (const stale of [false, true]) {
            const timers = new Map();
            const events = [];
            const ctx = load('async function pollStreamStatus()', 'function schedulePoll()', {
                isConnected: false, isConnecting: false, connectionAttemptId: 1,
                setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
                clearTimeout(fn) { timers.delete(fn); },
                updateUIState(state) { events.push(state); },
                schedulePoll() { events.push('retry'); },
                fetch(_, { signal }) {
                    const stall = () => new Promise((_, reject) =>
                        signal?.addEventListener('abort', () => reject(signal.reason)));
                    return stage === 'headers' ? stall() : { ok: true, json: stall };
                }
            });
            const pending = ctx.pollStreamStatus();
            await new Promise(setImmediate);
            assert.deepEqual([...timers.values()], [5000]);
            if (stale) ctx.connectionAttemptId++;
            timers.keys().next().value();
            await pending;
            assert.deepEqual(events, stale ? [] : ['offline', 'retry']);
            assert.equal(timers.size, 0);
        }
    });
}
