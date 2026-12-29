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

for (const [hint, ttl] of [['25000', 25000], ['30000', 30000], [null, 30000],
                           ['invalid', 30000], ['86400000', 600000]]) {
    test('ICE cache lifetime for header ' + hint, async () => {
        let now = 1000;
        let requests = 0;
        const context = load('let cachedIceServers = null;', 'async function connectStream()', {
            Date: { now: () => now }, performance: { now: () => now },
            async fetch() {
                requests++;
                now += 1000; // Include network time in the credential lifetime.
                return {
                    ok: true, headers: { get: (name) => name === 'X-Rydius-Ice-Cache-Ms' ? hint : null },
                    json: async () => ({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] })
                };
            }
        });
        const get = () => context.fetchIceServers();
        const results = await Promise.all([get(), get()]);
        assert.equal(results[0].length, 1);
        assert.equal(requests, 1);
        now = 1000 + ttl - 1;
        await get();
        assert.equal(requests, 1, 'refetched before expiry');
        now++;
        await get();
        assert.equal(requests, 2, 'kept stale credentials or a failed relay fallback');
    });
}

function viewer(overrides = {}) {
    const timers = new Map();
    const calls = { disconnected: 0, created: 0, answered: 0, posted: 0 };
    const ctx = load('async function connectStream()', 'function handleConnected()', {
        timers, calls, connectionAttemptId: 0, connectTimeout: null, isConnected: false, isConnecting: false,
        gatherTimeout: null, whepPostTimeout: null, whepAbortController: null,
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
    ctx.peerConnection = replacement;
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

test('AAC rescue selects the rendition actually published by the bridge', () => {
    const bridge = require('./codec_bridge');
    const ctx = load('function pathTrackNames(', 'async function pollStreamStatus()', {});
    for (const codec of ['H265', 'HEVC', 'VP8', 'VP9', 'H264']) {
        const tracks = [codec, 'MPEG-4 Audio'];
        const { target } = bridge.decideBridge(tracks);
        const items = [{ name: 'live', ready: true, tracks }, { name: target, ready: true }];
        assert.equal(ctx.chooseStreamPath(items, true, true), target, codec);
        if (target === 'live-av1') {
            assert.equal(ctx.chooseStreamPath(items, false), null);
            assert.equal(ctx.chooseStreamPath(items, true, false), null);
        }
    }
});

test('concurrent capability checks share a bounded AV1 result', async () => {
    let calls = 0;
    let expire;
    const ctx = load('let av1DecodeSmooth = null;', 'function rememberH264Rescue()', {
        navigator: { mediaCapabilities: { decodingInfo() { calls++; return new Promise(() => {}); } } },
        setTimeout(fn) { expire = fn; return fn; }, clearTimeout() {}
    });
    const results = [ctx.probeAv1DecodeSmooth(), ctx.probeAv1DecodeSmooth()];
    assert.equal(calls, 1);
    assert.equal(typeof expire, 'function');
    expire();
    assert.deepEqual(await Promise.all(results), [null, null]);
});

test('a pending decode check cannot override a connection started on resume', async () => {
    const ctx = load('async function pollStreamStatus()', 'function schedulePoll()', {
        connectionAttemptId: 0, isConnected: false, isConnecting: false, activeStreamPath: 'live',
        fetch: async () => ({ ok: true, json: async () => ({ items: [{ name: 'live', ready: true }] }) }),
        browserSupportsAv1: () => true, browserSupportsH265: () => true,
        async probeAv1DecodeSmooth() { ctx.isConnected = true; return true; },
        chooseStreamPath: () => 'live-av1', connectStream() { ctx.starts++; }, starts: 0
    });
    await ctx.pollStreamStatus();
    assert.equal(ctx.activeStreamPath, 'live');
    assert.equal(ctx.starts, 0);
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
