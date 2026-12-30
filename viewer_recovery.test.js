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

test('route display follows the selected transport, including relay and public IPv6', () => {
    const ctx = load('function selectedMediaPair(', 'const internetLink =', {});
    const pair = {type:'candidate-pair', state:'succeeded', localCandidateId:'l', remoteCandidateId:'r'};
    const remote = {candidateType:'host'};
    const stats = new Map([
        ['old', {type:'candidate-pair', state:'succeeded', nominated:true}],
        ['t', {type:'transport', selectedCandidatePairId:'current'}],
        ['current', pair], ['l', {candidateType:'host'}], ['r', remote]
    ]);
    assert.equal(ctx.selectedMediaPair(stats, {transportId:'t'}), pair);
    assert.equal(ctx.mediaRoute(stats, pair), 'direct');
    for (const [address, route] of [['127.0.0.1','local'], ['192.168.0.1','private'],
                                    ['2001:db8::1','public'], ['203.0.113.2','public']]) {
        remote.address = address;
        assert.equal(ctx.mediaRoute(stats, pair), 'direct (' + route + ')');
    }
    remote.candidateType = 'srflx';
    assert.equal(ctx.mediaRoute(stats, pair), 'direct (punched)');
    stats.get('l').candidateType = 'relay';
    assert.equal(ctx.mediaRoute(stats, pair), 'relay (TURN)');
});

test('a bandwidth-starved viewer uses host bitrate, waits for sound and returns to the OBS audio bridge', () => {
    const paths = [{name:'live', ready:true, tracks:['H264','MPEG-4 Audio']},
        {name:'live-h264', ready:true, tracks:['H264','Opus']}];
    const helpers = load('function pathTrackNames(', 'async function pollStreamStatus()', {});
    const link = load('function selectedMediaPair(', 'const internetLink =', helpers).createLinkController();
    function tick(i, options = {}) {
        const pathsAt = Math.floor(i/5)*5000;
        paths[0].bytesReceived = pathsAt * 500; // 4 Mbps even if only 1 Mbps reaches the viewer.
        return link.sample({now:i*1000, path:'live-h264', pathsAt, paths, active:true, pair:{id:'p'},
            video:{ssrc:1, packetsReceived:i*100}, loss:9, jitter:20, mbps:1, lastSwitch:-60000, ...options});
    }
    for (let i = 0; i < 5; i++) assert.equal(tick(i), null);
    assert.equal(tick(5), 'prepare');
    paths.push({name:'live-lite', ready:true, tracks:['H264']});
    for (let i = 6; i <= 9; i++) assert.equal(tick(i), null);
    paths[2].tracks.push('Opus');
    assert.equal(tick(10), 'live-lite');
    const calm = {path:'live-lite', loss:0, lastSwitch:10000};
    for (let i = 11; i < 100; i++) assert.equal(tick(i, calm), null);
    assert.equal(tick(100, calm), 'live-h264');
});

test('Zen keeps speaker output on the element and releases a stale meter after switching tracks', () => {
    const fresh = {kind:'audio'};
    const player = {volume:1, srcObject:{getAudioTracks:() => [fresh]}};
    let released = 0;
    const ctx = load('function connectPlayerToAudioNodes()', 'let lastVolumeMultiplier', {
        directPlayerAudio:true, player, lastVolumeMultiplier:0.6, meterTrack:{kind:'audio'},
        stopAudioMeter() { released++; }, startAudioMeter() {}, syncUnmuteOverlay() {},
        audioCtx:{state:'suspended',createMediaElementSource:assert.fail}
    });
    ctx.connectPlayerToAudioNodes();
    assert.equal(player.volume,0.6);
    assert.equal(released,1);
});

test('severe high-rate decoder loss can prepare a lighter stream early but respects cooldown', () => {
    let now = 4000;
    const ctx = load('function adaptInternetPlayback(', 'function beginStatsLoop()', {
        performance:{now:() => now}, lastReceivedFps:210, lastPlrPct:75,
        connectionStartTime:500, lastRenditionSwitchAt:-60000, DECODE_DEFICIT_COOLDOWN_MS:60000,
        decodeDeficitActive:true, decodeDeficitRescueAllowed:() => false,
        player:{paused:false}, activeStreamPath:'live', isConnecting:false, isConnected:true,
        lastLossPct:0, lastNetJitterMs:2, currentBitrateMbps:42, renditionPathsAt:3000,
        renditionPathsItems:[], internetLink:{sample(o) { this.limited = o.decodeLimited; }}
    });
    const check = expected => {
        ctx.adaptInternetPlayback(null,{frameHeight:2160},true);
        assert.equal(ctx.internetLink.limited,expected);
    };
    check(false);
    now = 6000;
    check(true);
    ctx.lastRenditionSwitchAt = 2000;
    check(false);
});

test('Zen can request a lighter stream for a sustained decoder deficit without ICE pair stats', () => {
    const helpers = load('function pathTrackNames(', 'async function pollStreamStatus()', {});
    const link = load('function selectedMediaPair(', 'const internetLink =', helpers).createLinkController();
    const paths = [{name:'live', ready:true, tracks:['H264','Opus']}];
    const tick = i => link.sample({now:i*1000, active:true, pair:null, paths, path:'live',
        video:{ssrc:1,packetsReceived:i*100}, loss:0, jitter:5, mbps:45,
        decodeLimited:true, lastSwitch:-60000});
    for (let i=0;i<3;i++) assert.equal(tick(i),null);
    assert.equal(tick(3),'prepare');
    paths.push({name:'live-lite',ready:true,tracks:['H264']});
    assert.equal(tick(4),null);
    assert.equal(tick(5),null);
    paths[1].tracks.push('Opus');
    assert.equal(tick(6),'live-lite');
});

test('failed handoff restores the original reader without pausing or releasing it', () => {
    const pc = {connectionState:'connected'};
    let cleanups = 0;
    const ctx = load('function restorePreviousReader()', 'function releasePreviousReader()', {
        previousReader:{pc, path:'live', url:'/old', track:{readyState:'live'}},
        currentSessionId:7, performance:{now:() => 12345},
        stopFreezeWatchdog() {}, stopTelemetry() {}, addSystemMessage() {},
        cleanupConnection(keepPicture) { assert.equal(keepPicture, true); cleanups++; },
        handleConnected() {}
    });
    assert.equal(ctx.restorePreviousReader(), true);
    assert.equal(cleanups, 1);
    assert.equal(ctx.peerConnection, pc);
    assert.equal(ctx.activeStreamPath, 'live');
    assert.equal(ctx.whepSessionUrl, '/old');
    assert.equal(ctx.previousReader, null);
    assert.equal(ctx.elementStreamSessionId, 8);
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
