'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const relay = require('./studio_ingest');
const {createInternetRendition, internetRenditionArgs} = require('./internet_rendition');

test('simultaneous fallback requests share the same startup and skip unsupported broadcasts', async () => {
    let polls = 0;
    let tracks = ['AV1', 'Opus'];
    const worker = createInternetRendition(async () => {
        polls++;
        return [{name:'live', ready:true, tracks}, {name:'live-lite', ready:true}];
    });
    assert.equal(await worker.request(), false);
    tracks = ['H264', 'Opus'];
    const first = worker.request();
    assert.equal(worker.request(), first);
    assert.equal(await first, true);
    assert.equal(polls, 2);
    worker.close();
    assert.equal(await worker.request(), false);
    const args = internetRenditionArgs('rtsp://127.0.0.1:6554/live');
    assert.equal(args.at(-1), 'rtsp://127.0.0.1:6554/live-lite');
    assert.equal(args[args.indexOf('-fps_mode') + 1], 'passthrough');
    assert.equal(args[args.indexOf('-c:a') + 1], 'libopus');
    const gpu = internetRenditionArgs('rtsp://127.0.0.1:6554/live', true);
    assert.equal(gpu[gpu.indexOf('-c:v')+1], 'h264_nvenc');
    for (const path of [args,gpu]) {
        const filter = path[path.indexOf('-vf')+1];
        assert.match(filter,/prev_selected_t\*60/);
        assert.ok(filter.indexOf('select=') < filter.indexOf('scale'));
    }
});

function packet(type, data, pts = 12345678900) {
    const header = Buffer.alloc(relay.HEADER_BYTES);
    header[0] = type;
    header.writeUInt32BE(data.length, 1);
    header.writeBigUInt64BE(BigInt(pts), 5);
    return Buffer.concat([header, data]);
}

test('fragmented and coalesced POST frames preserve exact payloads and timestamps', () => {
    const frames = [[1, Buffer.from('video'), 12345678900], [2, Buffer.alloc(0), 3],
        [2, Buffer.alloc(1920, 42), 4], [1, Buffer.alloc(64001, 7), 5]];
    const data = Buffer.concat(frames.map(args => packet(...args)));
    for (const size of [1, 7, 13, 14, 4096, 65536, data.length]) {
        const output = [];
        const reader = relay.createFrameReader((...args) => output.push(args));
        for (let i = 0; i < data.length; i += size) reader.push(data.subarray(i, i + size));
        assert.equal(reader.partial, false);
        assert.deepEqual(output, frames);
    }
});

test('truncated and oversized inputs cannot emit a frame', () => {
    const reader = relay.createFrameReader(assert.fail);
    const bad = packet(1, Buffer.alloc(0));
    bad.writeUInt32BE(relay.MAX_FRAME_BYTES + 1, 1);
    reader.push(bad.subarray(0, 12));
    assert.ok(reader.partial);
    assert.throws(() => reader.push(bad.subarray(12)), /exceeds/);
});

test('60fps release clock sheds transient delay without burst writes', () => {
    const step = 1e6 / 60;
    let last = 0, clock;
    for (let i = 0; i <= 420; ++i) {
        const pts = Math.round(i * step);
        const arrival = 1e6 + Math.max(pts, i >= 60 ? 1250000 : 0);
        clock = relay.advancePlayoutClock(clock, arrival, pts, 1e6, relay.PLAYOUT_DECAY_RATE);
        const due = relay.playoutDueUs(pts, clock, relay.PLAYOUT_MARGIN_US);
        const next = relay.releaseTime(due, last, step);
        assert.ok(next - last >= step * 0.95 - 0.01);
        last = next;
    }
    assert.ok(Math.abs(last - 8020000) < 2);
});

test('relay IDR search respects slice boundaries and mixed Annex B start codes', () => {
    const delta = Buffer.concat([
        Buffer.from([0, 0, 0, 1, 0x41, 0, 0, 3, 1, 0x65]),
        Buffer.alloc(64000, 1),
        Buffer.from([0, 0, 1, 0x61])
    ]);
    for (const prefix of [[0, 0, 1], [0, 0, 0, 1]]) {
        const batch = Buffer.concat([delta, Buffer.from([...prefix, 0x65])]);
        assert.equal(relay.containsIdr(batch.subarray(0, delta.length)), false);
        assert.equal(relay.containsIdr(batch.subarray(0, -1)), false);
        assert.equal(relay.containsIdr(batch), true);
    }
});

test('queue loss discards dependants up to a buffered IDR or requests one', () => {
    const delta = Buffer.from([0, 0, 1, 0x41]);
    const key = Buffer.from([0, 0, 0, 1, 0x67, 0, 0, 1, 0x65]);
    for (const tail of [[], [key, delta]]) {
        const videoQueue = [delta, delta, ...tail].map(payload => ({payload}));
        const session = { videoQueue, droppedVideo: 0,
            videoQueueBytes: videoQueue.reduce((n, item) => n + item.payload.length, 0) };
        relay.repairVideoQueue(session);
        assert.equal(session.needKeyframe, !tail.length);
        assert.deepEqual(videoQueue.map(v => v.payload), tail);
        assert.equal(session.droppedVideo, 2);
        assert.equal(session.videoQueueBytes, Buffer.concat(tail).length);
    }
});

const fs = require('node:fs');
const vm = require('node:vm');
function publisher(window = {}, now = () => 5000) {
    vm.runInNewContext(fs.readFileSync(__dirname + '/studio_ingest_client.js', 'utf8'),
        {window, performance: {now}, console, setTimeout, clearTimeout});
    const pub = window.StudioIngest.createPublisher({fps: 60});
    pub.running = true;
    return pub;
}

test('sender waits for a successfully queued key before opening audio or sending deltas', () => {
    const pub = publisher();
    pub.queue.push({data: new Uint8Array(3 * 1024 * 1024)});
    const key = {type:'key', timestamp:5000000, byteLength:1, copyTo() {}};
    pub._onChunk(key);
    pub.queue.clear();
    pub._onChunk({...key, type:'delta', copyTo:assert.fail});
    assert.equal(pub.queue.length, 0);
    assert.equal(pub.audioOpen, false);
    pub._onChunk(key);
    assert.equal(pub.audioOpen, true);
    assert.equal(pub.queue.length, 1);
    assert.equal(pub.droppedVideo, 2);
});

test('sustained encoder delay sheds stale inputs and recovers after drain', () => {
    const pub = publisher();
    const chunk = {type:'key', timestamp:4500000, byteLength:1, copyTo() {}};
    for (let i=0; i<5; ++i) pub._onChunk(chunk);
    assert.ok(pub.overloaded);
    pub.encoder = {state:'configured', encodeQueueSize:2};
    pub._frameForEncode = assert.fail;
    pub._tick();
    assert.ok(pub.encoderSkipped > 0);
    for (let i=0; i<12; ++i) pub._onChunk({...chunk, timestamp:5000000});
    assert.equal(pub.overloaded, false);
});

test('codec-internal work stays bounded even when encodeQueueSize is zero', () => {
    const pub = publisher();
    pub.encoderWarm = pub.overloaded = true;
    pub.encoder = {state:'configured', encodeQueueSize:0, encode:assert.fail};
    pub.pendingTimestamps = [4700000, 4800000];
    pub.lastOutputAt = 4900;
    pub._tick();
    assert.equal(pub.pendingTimestamps.length, 2);
    pub._onChunk({type:'key', timestamp:4800000, byteLength:1, copyTo() {}});
    assert.equal(pub.pendingTimestamps.length, 0);
});

test('resumed telemetry ignores obsolete requests and recovers when video reports never appear', async () => {
    const source = fs.readFileSync(__dirname + '/app.js', 'utf8');
    const body = source.slice(source.indexOf('    function selectedMediaPair('),
        source.indexOf('    function stopTelemetry()'));
    let now = 0, requests = 0, switches = 0, releases = 0, resolveOld;
    const sandbox = {
        setInterval: fn => fn, clearInterval() {}, setTimeout: () => 1, clearTimeout,
        statsInterval:null, performance:{now: () => now}, console:{error: assert.fail},
        peerConnection: {connectionState:'connected', getStats() {
            requests++;
            return requests === 1 ? new Promise(r => {resolveOld = r;}) : Promise.resolve(new Map());
        }},
        isConnected:true, player:null, viewerPausedByChoice:false, isConnecting:false,
        lastLossPct:null, lastNetJitterMs:null, currentBitrateMbps:null,
        renditionPathsItems:null, lastRenditionSwitchAt:-60000,
        viewerIsActive:() => true, viewerMeasurementValid:() => true, measureAudioStats() {},
        activeStreamPath:'live', noMediaRejoinCount:0, connectionStartTime:0, hudRoute:null, hudLatency:{}, streamRtt:null,
        superviseAdaptiveBuffer() { releases++; }, switchRendition() { switches++; }
    };
    vm.runInNewContext(body, sandbox);
    sandbox.beginStatsLoop();
    const old = sandbox.statsInterval();
    sandbox.beginStatsLoop();
    await sandbox.statsInterval();
    resolveOld(new Map());
    await old;
    assert.equal(requests, 2);
    assert.equal(releases, 1);
    now = 10001;
    await sandbox.statsInterval();
    assert.equal(switches, 1);
});

test('a stop during session creation releases the late token without restarting', async () => {
    let release;
    const deletes = [];
    const window = {
        VideoEncoder: class {
            static async isConfigSupported(config) { return {supported:true, config}; }
            configure() {}
            close() {}
        },
        VideoFrame: class {},
        OffscreenCanvas: class {getContext() {return {fillRect() {}};}}
    };
    vm.runInNewContext(fs.readFileSync(__dirname + '/studio_ingest_client.js', 'utf8'), {
        window, console, performance, setTimeout, clearTimeout, clearInterval, AbortSignal,
        fetch(url, options) {
            if (options.method === 'DELETE') {
                deletes.push(url);
                return Promise.resolve({});
            }
            return new Promise(r => {release = r;});
        }
    });
    const pub = window.StudioIngest.createPublisher({});
    const starting = pub.start();
    await new Promise(resolve => setImmediate(resolve));
    await pub.stop();
    release({ok:true, json:async () => ({stopUrl:'/stop', token:'late'})});
    await starting;
    assert.equal(pub.running, false);
    assert.equal(pub.session, null);
    assert.deepEqual(deletes, ['/stop?token=late']);
});

test('PCM framing is reserved before assigning bandwidth to video', () => {
    const window = {};
    vm.runInNewContext(fs.readFileSync(__dirname + '/studio_ingest_client.js', 'utf8'), {window});
    const adapt = window.StudioIngest._pure.adaptiveEncoderBitrate;
    assert.equal(adapt(4000000, 4000000, 500000, false), 3000000);
    assert.equal(adapt(4000000, 4000000, 500000, true), 1450000);
    assert.equal(adapt(4000000, 4000000, 100000, true), 500000);
});

test('freeze recovery cannot replace tracks or resume playback after teardown or pause', async () => {
    const source = fs.readFileSync(__dirname + '/app.js', 'utf8');
    const body = source.slice(source.indexOf('    function stopFreezeWatchdog('),
        source.indexOf('    /* ===', source.indexOf('    async function triggerFreezeRecovery(')));
    for (const action of ['disconnect', 'pause']) {
        let release;
        const sandbox = {
            console:{log() {}, warn() {}}, performance,
            recoveryEpoch:0, recoveryCooldownTimer:null, isRecovering:false,
            freezeWatchdogId:null, freezeCheckInterval:null, stallTimeout:null,
            viewerPausedByChoice:false, isConnected:true, recoveryCount:0, MAX_RECOVERIES:5,
            setTimeout(fn, delay) { if (delay < 1000) fn(); },
            player: {play() {return new Promise(r => {release = r;});}},
            stage2AttemptedThisSession:false, addSystemMessage:assert.fail,
            peerConnection:{connectionState:'connected', getReceivers:assert.fail}
        };
        vm.runInNewContext(body, sandbox);
        const pending = sandbox.triggerFreezeRecovery('decoder_stall');
        assert.ok(sandbox.isRecovering);
        if (action === 'disconnect') {
            sandbox.stopFreezeWatchdog();
            sandbox.isRecovering = true; // replacement owns its own guard
        } else sandbox.viewerPausedByChoice = true;
        release();
        await pending;
        assert.equal(sandbox.isRecovering, action === 'disconnect');
        assert.equal(sandbox.stage2AttemptedThisSession, false);
    }
});

test('watchdog uses each measured interval once and does not invent compositor stalls', () => {
    const source = fs.readFileSync(__dirname + '/app.js', 'utf8');
    const body = source.slice(source.indexOf('    function startFreezeWatchdog()'),
        source.indexOf('    function stopFreezeWatchdog('));
    const spans = [];
    let now = 100;
    const sandbox = {
        console:{log() {}, warn() {}, error() {}}, performance:{now:() => now},
        player:{paused:false, readyState:4}, HTMLVideoElement:class {},
        isConnected:true, peerConnection:{}, document:{hidden:false}, isRecovering:false,
        viewerIsActive:() => true, rearmVideoFrameCallback() {}, freezeCheckInterval:null,
        setInterval:fn => fn, healthyPlaybackSeconds:0, FREEZE_THRESHOLD_MS:3000,
        INBOUND_SNAPSHOT_MAX_AGE_MS:3000, FOCUSED_STALL_MS:2000, FOCUSED_STALL_CONFIRM_MS:1000,
        isDecoderStalled(bytes, frames, fps, elapsed) { spans.push(elapsed); return false; },
        triggerFreezeRecovery:assert.fail
    };
    vm.runInNewContext(body, sandbox);
    sandbox.startFreezeWatchdog();
    for (const at of [1100,1100,4100,5100,7100]) {
        now += 1500;
        sandbox.inboundSnapshot = {at, bytes:at*1000, decoded:at, fps:60};
        sandbox.freezeCheckInterval();
    }
    assert.deepEqual(spans, [1,3,1,2]);
});

test('cold encoder preserves captured PCM in order behind the first picture', async () => {
    const pub = publisher();
    const pcm = timestamp => ({timestamp, format:'s16le', buffer:new ArrayBuffer(1920)});
    pub.audioOriginUs = 4900000;
    pub._onPcm(pcm(4890000));
    for (let t=4900000; t<5000000; t+=10000) pub._onPcm(pcm(t));
    assert.equal(pub.queue.length, 0);
    pub._onChunk({type:'key', timestamp:4900000, byteLength:1, copyTo() {}});
    pub._onPcm(pcm(5000000));
    const batch = await pub.queue.takeBatch(65536, 0);
    assert.equal(batch[0].kind, 'video');
    assert.equal(batch.length, 12);
    batch.slice(1).forEach((item,i) => {
        assert.equal(item.kind, 'audio');
        assert.equal(Number(Buffer.from(item.data).readBigUInt64BE(5)),4900000+i*10000);
    });
});

test('clock resets and implausible timestamps cannot wedge following frames', () => {
    const clock = {};
    const step = 1e6 / 60;
    const points = [1, 16668, 33334, 66668, 0, 500, 17167, Number.MAX_SAFE_INTEGER, 9001, 25668];
    const pts = points.map((stamp,i) => relay.videoTimestamp(clock, stamp,
        1000000 + i * step, step, 1500000));
    assert.deepEqual(pts.slice(0,4), [0,16667,33333,66667]);
    for (let i = 4; i < pts.length; ++i) assert.ok(Math.abs(pts[i]-pts[i-1]-step) <= 1);
    assert.equal(clock.repairs, 3);
});

test('queue byte limit leaves room for a high-rate remote playout buffer and one batch', () => {
    assert.equal(relay.queueByteBudget({bitrate:4000000},100000), 4*1024*1024);
    const high = relay.queueByteBudget({bitrate:50000000},720000);
    assert.ok(high >= 50000000 / 8 * 1.02);
    // The 6 Mbps profile delivered 44 Mbps into the relay on fast motion.
    // At 24 fps the regularly buffered frames alone exceeded the old limit.
    const burst = relay.queueByteBudget({remote:true, bitrate:6000000},720000);
    assert.ok(burst >= 44000000 / 8 * (0.72 + 0.3));
    assert.equal(burst, high);
    assert.ok(high < 8*1024*1024);
});

test('already coalesced batches skip the timer without splitting whole frames', async () => {
    const pub = publisher();
    const queue = pub.queue;
    for (let i = 0; i < 4; ++i) queue.push({data:Buffer.alloc(100), i});
    const items = await queue.takeBatch(200, 16, assert.fail);
    assert.deepEqual(Array.from(items, item => item.i), [0,1]);
    assert.equal(queue.bytes,200);
});

test('pipe drain resumes FIFO audio and discards undecodable video after a stall', () => {
    const {EventEmitter} = require('node:events');
    let now = 0;
    const source = fs.readFileSync(__dirname + '/studio_ingest.js', 'utf8')
        .replace('        _sessions: sessions,','        pumpVideo, writeAudio, _sessions: sessions,');
    const context = {module:{}, require, Buffer, console, __dirname,
        process:{env:{}, hrtime:{bigint:() => BigInt(now)*1000n}}};
    vm.runInNewContext(source, context);
    const manager = context.module.exports.createStudioIngest({log() {}});
    function slowPipe() {
        const stream = new EventEmitter();
        stream.written = [];
        stream.write = data => { stream.written.push(data); return stream.written.length !== 1; };
        return stream;
    }
    const videoSocket = slowPipe(), audioSocket = slowPipe();
    const session = {videoSocket, audioSocket, config:{audio:true}, pendingAudio:[],
        pendingAudioBytes:0, audioFrames:0, audioBytes:0, videoQueue:[], videoQueueBytes:0,
        droppedVideo:0, resyncs:0, lateDropUs:300000, pipeBackpressure:0, muxVideo:data=>data};
    for (let i=0; i<3; i++) manager.writeAudio(session,Buffer.from([i]));
    assert.equal(session.pendingAudioBytes, 2);
    assert.equal(audioSocket.listenerCount('drain'),1);
    audioSocket.emit('drain');
    assert.deepEqual(audioSocket.written.map(buf => buf[0]),[0,1,2]);
    assert.equal(session.pendingAudioBytes,0);

    const key = Buffer.from([0,0,1,0x65]), delta = Buffer.from([0,0,1,0x41]);
    for (const [payload,dueUs] of [[key,0],[delta,10000],[delta,380000],[key,400000]]) {
        session.videoQueue.push({payload,dueUs});
        session.videoQueueBytes += payload.length;
        manager.pumpVideo(session);
    }
    assert.equal(videoSocket.listenerCount('drain'),1);
    assert.equal(videoSocket.written.length,1);
    now = 400000;
    videoSocket.emit('drain');
    assert.deepEqual(videoSocket.written,[key,key]);
    assert.equal(session.droppedVideo,2);
    assert.equal(session.videoQueueBytes,0);
    assert.equal(session.needKeyframe,false);
});

test('mid-body disconnect and lost ACK commit each PCM frame once in order', () => {
    const {EventEmitter} = require('node:events');
    const manager = relay.createStudioIngest();
    const session = {state:'live',token:'test', config:{audio:true}, audioFrames:0, audioBytes:0,
        pendingAudio:[], pendingAudioBytes:0, batchCursor:{next:0, committed:0, previous:0}};
    manager._sessions.set('abc',session);
    const upload = id => {
        const req = Object.assign(new EventEmitter(),{method:'POST',resume() {}});
        const res = {writeHead(status) {req.status = status;},end(data) {req.body = JSON.parse(data);}};
        manager.handle(req,res,new URL('http://localhost/stream-api/studio/ingest/abc?token=test&batch='+id));
        return req;
    };
    const data = Buffer.concat([0,1,2].map(n => packet(2,Buffer.alloc(4,n))));
    const first = upload(0);
    first.emit('data',data.subarray(0,25));
    assert.equal(session.audioFrames,1);
    assert.equal(upload(0).status,425);
    first.emit('aborted');
    for (let i=0;i<2;i++) {
        const retry = upload(0);
        retry.emit('data',data);
        retry.emit('end');
        assert.equal(retry.status,200);
        assert.equal(retry.body.frames,3);
        assert.equal(retry.body.batch,0);
        assert.equal(session.audioFrames,3);
    }
    assert.equal(upload(2).status,409);
    const next = upload(1);
    next.emit('data',packet(2,Buffer.alloc(4,3)));
    next.emit('end');
    assert.equal(next.status,200);
    assert.deepEqual(session.pendingAudio.map(item => item[0]),[0,1,2,3]);
    assert.equal(upload(0).status,409);
});

test('a cold encoder can collect several inputs without dropping its oldest timestamp', () => {
    let now = 1000;
    const pub = publisher({}, () => now);
    const stamps = [];
    pub.startedAt = now;
    pub._fail = assert.fail;
    pub._frameForEncode = timestamp => ({timestamp, close() {}});
    pub.encoder = {state:'configured', encodeQueueSize:0, encode(frame) {
        stamps.push(frame.timestamp);
        if (stamps.length === 4) {
            pub._onChunk({timestamp:stamps[0], type:'key', byteLength:1, copyTo() {}});
        }
    }};
    for (; now <= 1150; now += 10) pub._tick();
    assert.equal(stamps.length, 4);
    assert.equal(pub.pendingTimestamps.length, 3);
    assert.equal(pub.encoderWarm, true);
    assert.equal(pub.encoderRestarts, 0);
});

test('16-frame H.264 pipeline keeps receiving 60 fps without flush/restart starvation', () => {
    for (const userAgent of ['Firefox/162.0', 'unknown']) {
        let now = 1000;
        const pub = publisher({navigator:{userAgent}}, () => now);
        const fifo = [];
        pub.startedAt = now;
        pub._frameForEncode = timestamp => ({timestamp, close() {}});
        pub._fail = assert.fail;
        pub._drainEncoder = () => assert.fail('premature flush');
        pub.encoder = {state:'configured', encodeQueueSize:0, encode(frame) {
            fifo.push(frame.timestamp);
            if (fifo.length > 16) {
                pub._onChunk({timestamp:fifo.shift(), type:'key', byteLength:1, copyTo() {}});
            }
        }};
        for (; now < 2000; now += 4) pub._tick();
        assert.equal(pub.codecDepth,16);
        const baseline = pub.videoChunks;
        for (; now < 7000; now += 4) pub._tick();
        assert.equal(pub.videoChunks - baseline,300);
        assert.equal(pub.encoderRestarts,0);
        assert.equal(pub.encoderSkipped,0);
        assert.equal(pub.overloaded,false);
        assert.equal(pub.pendingTimestamps.length,16);
    }
});

test('4K internet batches allow a full round trip at 24 Mbps without delaying small batches', () => {
    const pub = publisher();
    pub.bitrate = 24000000;
    assert.equal(pub._batchLimit(),256 * 1024);
    pub.remote = true;
    pub.audioEnabled = true;
    assert.ok(pub._batchLimit() >= (3000000 + 192000) * 0.4);
    pub.bitrate = 50000000;
    assert.equal(pub._batchLimit(),2 * 1024 * 1024);
});

test('UHD output preserves source dimensions on upload only with negotiated host scaling', () => {
    const scope = {};
    publisher(scope);
    for (const [videoWidth,videoHeight,relayScaling,expected] of [
        [2560,1440,true,2560], [1920,1080,true,1920], [3840,2160,true,3840],
        [2560,1440,false,3840], [2560,1600,true,3840], [0,0,true,3840]
    ]) {
        const pub = scope.StudioIngest.createPublisher({
            video:{videoWidth,videoHeight}, width:3840, height:2160, fps:60, relayScaling
        });
        const stats = pub.getStats();
        assert.equal(stats.width,3840);
        assert.equal(stats.height,2160);
        assert.equal(stats.inputWidth,expected);
        assert.equal(relay.canScaleAtRelay(stats, stats), expected !== 3840);
    }
});

test('Gecko still primes with a busy input queue and recovers depth after a short flush', () => {
    let now = 1000;
    const pub = publisher({navigator:{userAgent:'Firefox/162.0'}}, () => now);
    pub.startedAt = now;
    pub._frameForEncode = timestamp => ({timestamp, close() {}});
    const fifo = [];
    pub.encoder = {state:'configured', encodeQueueSize:2, encode(frame) {
        fifo.push(frame.timestamp);
        if (fifo.length > 18) {
            pub._onChunk({timestamp:fifo.shift(), type:'key', byteLength:1, copyTo() {}});
        }
    }};
    pub._drainEncoder = () => assert.fail('flush before filling codec');
    // Simulate a previous short flush leaving the encoder warm but with
    // zero measured depth. The old overload limit of eight starved it.
    pub.encoderWarm = true;
    pub.overloaded = true;
    pub.encoder.encodeQueueSize = 0;
    for (; now < 1150; now += 4) pub._tick();
    pub.overloaded = false;
    pub.encoder.encodeQueueSize = 2;
    for (; now < 5000; now += 4) pub._tick();
    assert.equal(pub.codecDepth,16);
    assert.equal(pub.videoChunks,222);
    assert.equal(pub.encoderSkipped,0);
});

test('relay prefers the GPU at high pixel rates even without scaling', () => {
    assert.equal(relay.writesPerTurn(60),3);
    assert.ok(relay.writesPerTurn(240) > 240 * 0.016);
    assert.equal(relay.preferGpuRelay({width:1920,height:1080,fps:30}), false);
    assert.equal(relay.preferGpuRelay({width:1920,height:1080,fps:60}), true);
    assert.equal(relay.preferGpuRelay({width:1920,height:1080,fps:120}), true);
    assert.equal(relay.preferGpuRelay({width:1280,height:720,fps:240}), true);
});

test('a covered Gecko preview with frozen counters cannot cap 120 fps to 10', () => {
    let now = 1000;
    const pub = publisher({}, () => now);
    pub.fps = 120;
    pub.startedAt = now;
    pub.video = {getVideoPlaybackQuality: () => ({totalVideoFrames:0})};
    pub._frameForEncode = timestamp => ({timestamp, close() {}});
    pub.encoder = {state:'configured', encodeQueueSize:0, encode(frame) {
        pub._onChunk({type:'key', timestamp:frame.timestamp, byteLength:1, copyTo() {}});
    }};
    for (; now < 2000; now++) pub._tick();
    assert.equal(pub.videoChunks, 120);
    assert.equal(pub.unchangedSlots, 0);
});

test('a false positive codec probe steps down before opening the relay', async () => {
    const closed = [];
    const scope = {
        OffscreenCanvas: class { getContext() { return {fillRect() {}}; } },
        VideoFrame: class { close() { closed.push('frame'); } },
        VideoEncoder: class {
            static async isConfigSupported(config) { return {config, supported:true}; }
            constructor(callbacks) { this.callbacks = callbacks; }
            configure(config) { this.rate = config.framerate; }
            encode() {
                if (this.rate > 165) this.callbacks.error(new Error('unsupported'));
                else this.callbacks.output({type:'key', byteLength:10});
            }
            async flush() {}
            close() { closed.push(this.rate); }
        }
    };
    publisher(scope);
    const selected = await scope.StudioIngest._pure.negotiateVideoRate({
        width:2560, height:1440, fps:240, bitrate:9250000, cbr:true
    }, () => false);
    assert.equal(selected.fps,165);
    assert.equal(selected.config.framerate,165);
    assert.deepEqual(closed,[240,200,180,165,'frame']);
});

test('240 fps is preserved end to end and slow capture avoids duplicate encodes', () => {
    const scope = {};
    let now = 1000;
    publisher(scope, () => now);
    const pub = scope.StudioIngest.createPublisher({fps:240});
    assert.equal(pub.fps,240);
    assert.equal(relay.normaliseConfig({fps:240}).fps,240);
    assert.equal(relay.normaliseConfig({fps:480}).fps,240);
    assert.equal(scope.StudioIngest._pure.h264LevelIdc(3840,2160,240),61);
    pub.running = true;
    pub.startedAt = now;
    pub.captureReader = {};
    pub.latestCapture = {};
    pub._frameForEncode = timestamp => ({timestamp, close() {}});
    pub.encoder = {state:'configured', encodeQueueSize:0, encode(frame) {
        pub._onChunk({type:'key', timestamp:frame.timestamp, byteLength:1, copyTo() {}});
    }};
    for (; now < 2000; now++) {
        pub.captureFrames = Math.floor((now - 1000) * 0.24);
        pub.captureAt = now;
        pub._tick();
    }
    assert.equal(pub.videoChunks,240);
    for (; now < 3000; now++) {
        pub.captureFrames = 240 + Math.floor((now - 2000) * 0.06);
        pub.captureAt = now;
        pub._tick();
    }
    assert.equal(pub.videoChunks,300);
    // Close the last deferred slot with the next capture.
    pub.captureFrames++;
    pub.captureAt = now;
    pub._tick();
    assert.equal(pub.videoChunks,301);
    assert.equal(pub.unchangedSlots,180);
    assert.equal(pub.encoderSkipped,0);
});

test('persistent 8 fps on a 60 fps broadcast changes encoders only for codec starvation', () => {
    for (const cause of ['encoder','scheduling','upload','relay','capture']) {
        const pub = publisher();
        pub.encoderWarm = true;
        pub.encoderConfig = {hardwareAcceleration:'prefer-hardware'};
        const switches = [];
        pub._recoverEncoder = (reason, slow) => switches.push(slow);
        pub._checkOutputRate(1000);
        for (let i=2; i<=7; i++) {
            pub.videoChunks += 8;
            if (cause === 'capture') pub.captureSkipped += 52;
            else if (cause === 'relay') pub.serverDropped += 52;
            else pub.encoderSkipped += 52;
            if (cause === 'scheduling') pub.scheduleSkipped += 52;
            if (cause === 'upload') pub.uploadSkipped += 52;
            pub._checkOutputRate(i*1000);
            assert.equal(pub.bottleneck, cause);
            if (i<4) assert.equal(switches.length, 0);
        }
        assert.deepEqual(switches, cause === 'encoder' ? [true] : []);
    }
});

test('oversized frames on a congested connection trigger rate control with PCM headroom', () => {
    const pub = publisher();
    pub.encoderWarm = pub.audioEnabled = true;
    pub.encoderConfig = {hardwareAcceleration:'prefer-hardware'};
    pub.bitrate = pub.requestedBitrate = 8500000;
    pub.uploadRate = 1000000;
    let changes = 0;
    pub._recoverEncoder = () => changes++;
    pub._checkOutputRate(1000);
    for (let i=2; i<=4; i++) {
        pub.videoChunks += 8;
        pub.videoBytes += 300000;
        pub.uploadSkipped += 52;
        pub.encoderSkipped += 52;
        pub._checkOutputRate(i*1000);
    }
    assert.equal(changes,1);
    assert.equal(pub.bitrate,4450000);
    assert.equal(pub.requestedBitrate,8500000);
});

test('a delayed encoder releases its tail before the restart deadline', async () => {
    const pub = publisher();
    pub.encoderWarm = true;
    pub.waitingSince = 4200;
    pub.pendingTimestamps.push(4200000);
    pub.encoder = {state:'configured', encodeQueueSize:0, async flush() {
        pub._onChunk({timestamp:4200000, type:'key', byteLength:1, copyTo() {}});
    }};
    pub._tick();
    await Promise.resolve();
    assert.equal(pub.waitingSince, null);
    assert.equal(pub.forceKeyframe, true);
    assert.equal(pub.encoderRestarts, 0);
});

test('a hung flush cannot block live recovery or reset the audio clock', async () => {
    let now = 4700;
    let finish;
    const pub = publisher({VideoEncoder:class {
        constructor(callbacks) { this.callbacks = callbacks; }
        configure() { this.state = 'configured'; }
    }}, () => now);
    pub.encoderConfig = {hardwareAcceleration:'prefer-hardware'};
    pub.encoder = {state:'configured', close() {}, flush() { return new Promise(r => {finish = r;}); }};
    pub.startedAt = 1000;
    pub.audioOpen = pub.audioEnabled = pub.encoderWarm = true;
    pub.audioOriginUs = 1234;
    pub.waitingSince = 4000;
    pub._fail = assert.fail;
    pub._tick();
    assert.equal(pub.drainPending, true);
    now = 5500;
    pub._tick();
    assert.equal(pub.encoderRestarts, 1);
    assert.equal(pub.drainPending, false);
    assert.equal(pub.audioOriginUs, 1234);
    assert.equal(pub.startedAt, 1000);
    assert.equal(pub.audioOpen, true);
    assert.equal(pub.forceKeyframe, true);
    pub.encoder.callbacks.output({timestamp:4500001,type:'delta',byteLength:1,copyTo:assert.fail});
    assert.equal(pub.queue.length, 0);
    pub.encoder.callbacks.output({timestamp:4516668,type:'key',byteLength:1,copyTo() {}});
    assert.equal(pub.queue.length, 1);
    pub.forceKeyframe = false;
    finish();
    await Promise.resolve();
    assert.equal(pub.forceKeyframe, false);
});

test('silent encoder switches devices, ignores obsolete callbacks and bounds retries', () => {
    const instances = [];
    const pub = publisher({VideoEncoder: class {
        constructor(callbacks) { this.callbacks = callbacks; instances.push(this); }
        configure(config) { this.config = config; this.state = 'configured'; }
        close() { this.state = 'closed'; }
    }});
    pub.bitrate = 4000000;
    pub.encoderConfig = {bitrate: pub.bitrate, hardwareAcceleration:'prefer-hardware'};
    pub.audioOriginUs = 100;
    pub.audioPreroll.push({timestamp:200});
    pub._openEncoder(pub.encoderConfig);
    pub.forceKeyframe = false;
    pub.waitingSince = 1000;
    pub.lastOutputAt = 4900; // a recent probe, no real output
    pub.pendingTimestamps.push(1000000);
    pub._fail = assert.fail;
    pub._tick();
    assert.equal(instances[0].state, 'closed');
    assert.equal(instances[1].config, pub.encoderConfig);
    assert.equal(pub.encoderConfig.hardwareAcceleration, 'prefer-software');
    assert.equal(pub.encoderConfig.bitrate, 4000000);
    assert.equal(pub.audioPreroll.length, 0);
    assert.equal(pub.audioOriginUs, null);
    assert.equal(pub.canvasOnly, true);
    assert.equal(pub.pendingTimestamps.length, 0);
    assert.equal(pub.forceKeyframe, true);
    instances[0].callbacks.error(Error('old codec'));
    instances[0].callbacks.output({type:'key', copyTo:assert.fail});
    pub.waitingSince = 1000;
    let failure;
    pub._fail = message => { failure = message; };
    pub._tick();
    assert.equal(failure, undefined);
    assert.equal(instances[2].config.hardwareAcceleration, 'no-preference');
    pub.waitingSince = 1000;
    pub._tick();
    assert.match(failure, /H.264 could not resume/);
    assert.equal(instances.length, 3);
});

test('healthy upload traffic cannot mask a blocked video or audio pipe', () => {
    const now = 50000000;
    const session = { config:{audio:true}, lastActivityUs:now,
        videoProgressUs:now, audioProgressUs:0 };
    assert.equal(relay.stalledPipe(session, now), 'audio');
    session.config.audio = false;
    assert.equal(relay.stalledPipe(session, now), null);
    session.videoProgressUs = now - 45000000;
    assert.equal(relay.stalledPipe(session, now), null);
    session.audioProgressUs = now;
    session.config.audio = true;
    assert.equal(relay.stalledPipe(session, now + 1), 'video');
});

test('rate control drains internal work before a downshift and forces an IDR', () => {
    const pub = publisher();
    const calls = [];
    pub.bitrate = pub.requestedBitrate = 4000000;
    pub.encoderConfig = {bitrate:pub.bitrate};
    pub.encoder = {state:'configured', encodeQueueSize:0,
        configure(config) {calls.push(config.bitrate);},
        encode(frame, opts) {calls.push(opts.keyFrame);}};
    pub.pendingTimestamps.push(4800000);
    pub.queue.push({data:new Uint8Array(150000)});
    pub._noteUpload(300000, 2000);
    assert.equal(pub.pendingRate.target,900000);
    assert.equal(pub._setEncoderBitrate(900000),false);
    pub._frameForEncode = assert.fail;
    pub._tick();
    assert.deepEqual(calls,[]);
    assert.equal(pub.lastAdaptAt,0);
    pub._onChunk({type:'key',timestamp:4800000,byteLength:1,copyTo() {}});
    pub.lastVideoSlot--;
    pub.forceKeyframe = false;
    pub.lastKeyAt = 4999;
    pub._frameForEncode = () => ({close() {}});
    pub._tick();
    assert.deepEqual(calls,[900000,true]);
    assert.equal(pub.lastAdaptAt,5000);
    assert.equal(pub.pendingRate,null);
});

test('a buffered Gecko downshift flushes the tail once instead of starving the encoder', async () => {
    const pub = publisher();
    pub.codecDepth = 16;
    pub.expectBufferedCodec = true;
    pub.encoderConfig = {bitrate:4000000};
    pub.bitrate = 4000000;
    pub.pendingTimestamps = [4750000, 4800000];
    pub.pendingRate = {target:2000000, until:5300};
    const actions = [];
    pub.encoder = {state:'configured', encodeQueueSize:0,
        async flush() { actions.push('flush'); },
        configure(config) { actions.push(config.bitrate); },
        encode(frame, opts) { actions.push(opts.keyFrame); }};
    pub._frameForEncode = () => ({close() {}});
    pub._tick();
    await Promise.resolve();
    pub.lastVideoSlot--;
    pub._tick();
    assert.deepEqual(actions,['flush',2000000,true]);
});

test('an expired drain request cannot freeze capture or apply stale bitrate', () => {
    const pub = publisher();
    pub.pendingRate = {target:500000,until:4999};
    pub.encoder = {state:'configured', encodeQueueSize:0, configure:assert.fail, encode() {}};
    pub._frameForEncode = () => ({close() {}});
    pub._tick();
    assert.equal(pub.pendingRate,null);
    assert.equal(pub.frameIndex,1);
});

test('a stranded ACK can only be confirmed by matching live session, sequence and count', () => {
    const pub = publisher();
    pub.session = {id:'current'};
    const abort = new AbortController();
    pub.pendingAck = {batch:12,frames:4,startedAt:4950,abort};
    const status = {state:'live',id:'current',uploadAck:{batch:12,frames:4}};
    pub._confirmUpload(status);
    assert.equal(abort.signal.aborted,false);
    pub.pendingAck.startedAt = 4000;
    for (const change of [{id:'previous'}, {state:'failed'}, {uploadAck:null},
            {uploadAck:{batch:11,frames:4}}, {uploadAck:{batch:12,frames:3}}]) {
        pub._confirmUpload({...status,...change});
        assert.equal(abort.signal.aborted,false);
    }
    pub._confirmUpload(status);
    assert.ok(abort.signal.aborted && pub.pendingAck.confirmed);
});

test('backup mixer preserves stereo and carries partial 10 ms frames across callbacks', () => {
    const pub = publisher();
    const node = {connect() {}, disconnect() {}};
    pub.audioContext = {currentTime:1, destination:{}, createScriptProcessor:() => node,
        createGain:() => ({...node, gain:{}})};
    pub.audioInput = {connect() {}, disconnect() {}};
    pub.audioEnabled = true;
    pub.audioProcessorFailed = true;
    pub.audioOriginUs = 0;
    const frames = [];
    pub._onPcm = packet => frames.push(new Int16Array(packet.buffer));
    pub._tick();
    assert.equal(pub.backupAudio, true);
    for (let n=0; n<15; n++) {
        pub.audioContext.currentTime += 1024/48000;
        node.onaudioprocess({inputBuffer:{numberOfChannels:2, length:1024,
            getChannelData:ch => new Float32Array(1024).fill(ch ? -0.25 : 0.5)}});
    }
    assert.equal(frames.length, 32);
    assert.equal(frames[2].length, 960);
    assert.equal(frames[2][0], 16384);
    assert.equal(frames[2][959], -8192);
    pub._closeLocal();
    assert.equal(node.onaudioprocess, null);
});

test('a dead audio worklet cannot leave a video-only zombie publisher', () => {
    for (const error of [false,true]) {
        const pub = publisher();
        pub.audioEnabled = true;
        pub.audioProcessorFailed = error;
        pub.lastPcmAt = error ? 4999 : -1;
        let failure;
        pub._fail = message => {failure = message;};
        pub._tick();
        assert.match(failure,/Audio capture stopped/);
    }
    const pub = publisher();
    pub._fail = assert.fail;
    pub.audioEnabled = true;
    pub.lastPcmAt = 0;
    pub._tick();
    pub.lastPcmAt = -1;
    pub.audioEnabled = false;
    pub._tick();
});

test('high pixel rate relay reserves time for 60 fps without changing rate control', () => {
    const encoder = {name:'libx264', args:['-preset','veryfast','-tune','zerolatency']};
    const video = {width:1920,height:1080,fps:60,bitrate:8500000,cbr:true};
    const fast = relay.relayVideoArgs(encoder,video);
    assert.equal(fast[fast.indexOf('-preset')+1],'ultrafast');
    assert.equal(fast[fast.indexOf('-thread_type:v')+1],'frame');
    assert.equal(fast[fast.indexOf('-bf')+1],'0');
    assert.equal(relay.relayVideoArgs(encoder,{...video,fps:30}),encoder.args);
    assert.equal(relay.relayVideoArgs({name:'h264_nvenc',args:encoder.args},video),encoder.args);
    assert.ok(relay.relayRateControl(encoder.name,video).includes('8500000'));
});

test('quota-limited x264 relays bound decoder and encoder pools independently', () => {
    const small = relay.relayThreadBudget('libx264',2);
    assert.deepEqual(small.input,['-threads:v','1','-filter_threads','1']);
    assert.deepEqual(small.output,['-threads:v','2']);
    assert.deepEqual(relay.relayThreadBudget('libx264',1).output,['-threads:v','1']);
    const desktop = relay.relayThreadBudget('libx264',16);
    assert.deepEqual(desktop.input,['-threads:v','3','-filter_threads','2']);
    assert.deepEqual(desktop.output,['-threads:v','8']);
    for (const args of [['libx264',8], ['libx264',undefined], ['copy',2], ['h264_nvenc',2]]) {
        assert.deepEqual(relay.relayThreadBudget(...args),{input:[],output:[]});
    }
});

test('failed stats require independent presentation failure, and fresh frames protect the peer', async () => {
    const source = fs.readFileSync(__dirname + '/app.js','utf8');
    const body = source.slice(source.indexOf('    function selectedMediaPair('),
        source.indexOf('    function stopTelemetry()'));
    let now = 0, switches = 0;
    const env = {
        setInterval:fn => fn, clearInterval() {}, setTimeout:fn => {fn();}, clearTimeout,
        statsInterval:null, performance:{now:() => now}, console:{error:assert.fail},
        peerConnection:{connectionState:'connected',getStats:() => new Promise(() => {})},
        isConnected:true, viewerPausedByChoice:false, viewerIsActive:() => true,
        activeStreamPath:'live', noMediaRejoinCount:2, connectionStartTime:0,
        player:{requestVideoFrameCallback() {}}, lastPresentedFrames:0, lastFrameTime:100,
        switchRendition:() => switches++
    };
    vm.runInNewContext(body,env);
    env.beginStatsLoop();
    await env.statsInterval();
    assert.equal(env.noMediaRejoinCount,2); // watchdog initialization isn't a frame
    for (now of [5000,11000,18000]) {
        env.lastPresentedFrames++;
        env.lastFrameTime = now - 10;
        await env.statsInterval();
    }
    assert.equal(switches,0);
    assert.equal(env.noMediaRejoinCount,0);
    now = 24000;
    await env.statsInterval();
    now = 35000;
    await env.statsInterval();
    assert.equal(switches,1);
    env.player = {};
    now = 50000;
    await env.statsInterval();
    assert.equal(switches,1);
});

test('native capture allocates no staging surface, recovers after a monitor switch', () => {
    let buffers = 0, native = 0, transient = false, draws = 0;
    const video = {videoWidth:1920,videoHeight:1080,readyState:4};
    const pub = publisher({
        OffscreenCanvas:class {
            constructor() {buffers++;}
            getContext() {return {fillRect() {},drawImage() {draws++;}};}
        },
        VideoFrame:class {
            constructor(source, opts) {
                if (source === video) {
                    native++;
                    if (transient) throw Object.assign(Error('changing monitor'),{name:'InvalidStateError'});
                }
                Object.assign(this,{timestamp:opts.timestamp,displayWidth:1920,displayHeight:1080});
            }
            close() {}
        }
    });
    pub.video = video;
    pub._frameForEncode(1,16667).close();
    assert.equal(buffers,0);
    transient = true;
    pub._frameForEncode(16668,16667).close();
    transient = false;
    pub._frameForEncode(33335,16667).close();
    assert.equal(native,2);
    assert.equal(buffers,1);
    assert.equal(draws,2);
    pub._frameForEncode(300001,16667).close();
    assert.equal(pub.directFrames,2);
    video.videoWidth = 1280;
    pub._frameForEncode(316668,16667).close();
    assert.equal(draws,3);
    assert.equal(buffers,1);
});

test('bad capture surfaces signal one failure instead of throwing through the heartbeat', () => {
    for (const unreadable of [false,true]) {
        const pub = publisher();
        pub.encoder = {state:'configured',encodeQueueSize:0,encode:assert.fail};
        const reasons = [];
        pub._fail = message => reasons.push(message);
        pub.captureMissingSince = 0;
        pub._frameForEncode = () => {
            if (unreadable) return null;
            throw Error('surface lost');
        };
        pub._tick();
        assert.equal(reasons.length,1);
        assert.match(reasons[0], unreadable ? /readable video/ : /surface lost/);
    }
});

test('warm recovery deadline respects cold start and prior encode latency', () => {
    for (const [warm,delay,recover] of [[true,80,true],[false,0,false],[true,400,false]]) {
        const pub = publisher();
        pub.encoderWarm = warm;
        pub.encodeDelayMs = delay;
        pub.waitingSince = 3300;
        let resets = 0;
        pub._recoverEncoder = () => resets++;
        pub._tick();
        assert.equal(resets,Number(recover));
    }
});

test('an isolated later stall is recoverable only after sustained output', () => {
    let now = 1000;
    const pub = publisher({},() => now);
    pub.recoveryStep = 2;
    const deliver = () => pub._onChunk({type:'key', timestamp:now*1000,byteLength:1,copyTo() {}});
    deliver();
    now += 65000;
    for (let i=0;i<60;i++,now+=1000) deliver();
    assert.equal(pub.recoveryStep,2);
    deliver();
    assert.equal(pub.recoveryStep,0);
});

test('a stale Studio process cannot reclaim an active foreign path', () => {
    const source = fs.readFileSync(__dirname + '/server.js','utf8');
    const check = vm.runInNewContext('(' + source.slice(source.indexOf('function isForeignPublisher('),
        source.indexOf('async function livePathHasForeignPublisher(')) + ')');
    const live = type => ({online:true,source:{type}});
    assert.equal(check(live('rtspSession'),true),false);
    assert.equal(check(live('rtspSession'),false),true);
    for (const type of ['rtmpConn','srtConn','webRTCSession']) {
        assert.equal(check(live(type),true),true);
    }
    assert.equal(check({ready:true},true),false);
    assert.equal(check({ready:true},false),true);
    assert.equal(check({ready:false},true),false);
    assert.equal(check(null,false),false);
});

test('a failed RTSP muxer is reported before process exit, even across stderr chunks', () => {
    const source = fs.readFileSync(__dirname + '/studio_ingest.js','utf8');
    const body = source.slice(source.indexOf('    function noteStderr('),source.indexOf('    function clearTimers('));
    const failures = [];
    const env = {options:{},failSession(session,reason) {session.stopping = true; failures.push(reason);}};
    vm.runInNewContext(body,env);
    const send = (session,line) => env.noteStderr(session,Buffer.from(line));
    const session = {stderrTail:''};
    send(session,'[input] Broken pipe\n[rtsp] Failed reading RTSP data: End of file\n');
    send(session,'[vost] Error submitting a packet to the muxer: Bro');
    assert.deepEqual(failures,[]);
    send(session,'ken pipe\n');
    send(session,'Error submitting a packet to the muxer: Broken pipe\n');
    send({stopping:true,stderrTail:''},'av_interleaved_write_frame(): Broken pipe');
    assert.equal(failures.length,1);
    assert.match(failures[0],/Broken pipe/);
});

test('a tunnel stall inside the prebuffer does not move the playout deadline', () => {
    const timer = relay.PLAYOUT_MARGIN_US;
    const margin = 700000 + timer;
    const step = 1e6 / 60;
    let clock = null;
    let previous = 0;
    for (let i = 0; i < 900; i++) {
        const pts = Math.round(i * step);
        const arrival = 1000000 + Math.max(pts, i >= 240 && i < 273 ? 4550000 : 0);
        clock = relay.advancePlayoutClock(clock,arrival,pts,2500000,relay.PLAYOUT_DECAY_RATE);
        const due = relay.playoutDueUs(pts,clock,margin);
        assert.equal(due,1000000 + margin + pts);
        if (previous) assert.ok(Math.abs(due - previous - step) < 1);
        previous = due;
    }
});

test('excess jitter adds only uncovered delay and always leaves timer headroom', () => {
    const clock = {baseOffsetUs:1000000,jitterUs:850000};
    const timer = relay.PLAYOUT_MARGIN_US;
    assert.equal(relay.playoutDueUs(4000000,clock,700000+timer),5850000+timer);
    assert.equal(relay.playoutDueUs(4000000,clock,timer),5850000+timer);
});

test('only two fresh idle reports can retry a missing POST, never an active parser', () => {
    const pub = publisher();
    pub.session = {id:'s'};
    const abort = new AbortController(), firstAttempt = new AbortController();
    pub.pendingAck = {abort,firstAttempt,startedAt:1000,checkAfter:2000,batch:0,frames:2};
    const idle = {id:'s',state:'starting',idleBatch:0};
    pub._confirmUpload(idle,100);
    pub._confirmUpload(idle,2100);
    pub._confirmUpload({...idle,idleBatch:undefined},2600);
    pub._confirmUpload(idle,3200);
    pub._confirmUpload({...idle,id:'obsolete'},3800);
    assert.equal(firstAttempt.signal.aborted,false);
    pub._confirmUpload(idle,3900);
    assert.equal(firstAttempt.signal.aborted,true);
    assert.equal(abort.signal.aborted,false);
    pub._confirmUpload(idle,4500);
    assert.equal(pub.idleRetries,1);
    assert.equal(pub.pendingAck.confirmed,undefined);
});

test('frame reader preserves the last exact timestamp and rejects unsafe values before dispatch', () => {
    const seen = [];
    const reader = relay.createFrameReader((type, payload, pts) => seen.push(pts));
    reader.push(packet(1, Buffer.of(1), Number.MAX_SAFE_INTEGER));
    const invalid = packet(1, Buffer.of(2), 9007199254740993n);
    reader.push(invalid.subarray(0, 8));
    assert.throws(() => reader.push(invalid.subarray(8)), /timestamp/);
    assert.deepEqual(seen, [Number.MAX_SAFE_INTEGER]);
});

function queuedStudioSession(manager) {
    const session = {
        id:'abc', state:'live', token:'test', config:{audio:true}, videoClock:{},
        videoQueue:[{payload:Buffer.alloc(100)}], videoQueueBytes:100,
        pendingAudio:[Buffer.alloc(12)], pendingAudioBytes:12,
        batchCursor:{next:0, committed:0, previous:0}
    };
    manager._sessions.set(session.id, session);
    return session;
}

function assertStudioReleased(session) {
    assert.equal(Boolean(session.uploading), false);
    assert.equal(session.videoQueue.length, 0);
    assert.equal(session.videoQueueBytes, 0);
    assert.equal(session.pendingAudio.length, 0);
    assert.equal(session.pendingAudioBytes, 0);
    assert.equal(session.batchCursor.next, 0);
}

test('Studio DELETE answers an unfinished POST without waiting for the rest of its body', {timeout:5000}, async t => {
    const http = require('node:http');
    const {once} = require('node:events');
    const manager = relay.createStudioIngest();
    const session = queuedStudioSession(manager);
    let started;
    const received = new Promise(resolve => { started = resolve; });
    const server = http.createServer((req, res) => {
        manager.handle(req, res, new URL(req.url, 'http://localhost'));
        if (req.method === 'POST') req.once('data', started);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const root = 'http://127.0.0.1:' + server.address().port + '/stream-api/studio/';
    const post = http.request(root + 'ingest/abc?token=test&batch=0', {method:'POST'});
    t.after(() => {
        post.once('error', () => {});
        post.destroy();
        server.closeAllConnections();
        server.close();
    });
    const reply = once(post, 'response', {signal:AbortSignal.timeout(2000)});
    post.write(packet(1, Buffer.alloc(256)).subarray(0, 20));
    await received;
    const stop = await fetch(root + 'session/abc?token=test', {method:'DELETE'});
    assert.equal(stop.status, 200);
    assert.equal((await stop.json()).summary.queuedVideoBytes, 100);
    const [res] = await reply;
    assert.equal(res.statusCode, 409);
    res.resume();
    assertStudioReleased(session);
});

test('invalid upload preserves its 400 response and releases queued media on failure', () => {
    const manager = relay.createStudioIngest({log() {}});
    const session = queuedStudioSession(manager);
    const req = Object.assign(new (require('node:events').EventEmitter)(), {method:'POST', resume() {}});
    const replies = [];
    const res = {writeHead(code) {replies.push(code);}, end() {}};
    manager.handle(req, res, new URL('http://localhost/stream-api/studio/ingest/abc?token=test&batch=0'));
    req.emit('data', packet(1, Buffer.of(1), 9007199254740993n));
    assertStudioReleased(session);
    assert.equal(req.listenerCount('data'), 0);
    req.emit('end');
    assert.deepEqual(replies, [400]);
    assert.match(session.error, /timestamp/);
});

test('direct FFmpeg exit drops media while retaining failure details for the status poll', () => {
    const source = fs.readFileSync(__dirname + '/studio_ingest.js', 'utf8');
    const body = source.slice(source.indexOf('    function clearTimers('),
        source.indexOf('    function killFfmpeg('));
    const manager = relay.createStudioIngest();
    const session = queuedStudioSession(manager);
    const env = {sessions:manager._sessions, activeId:'abc', FAILED_SESSION_TTL_MS:30000,
        setTimeout, clearTimeout, clearInterval};
    vm.runInNewContext(body, env);
    const req = Object.assign(new (require('node:events').EventEmitter)(), {method:'POST', resume() {}});
    const replies = [];
    const res = {writeHead(code) {replies.push(code);}, end() {}};
    manager.handle(req, res, new URL('http://localhost/stream-api/studio/ingest/abc?token=test&batch=0'));
    req.emit('data', packet(1, Buffer.alloc(32)).subarray(0, 16));
    session.state = 'failed';
    session.error = 'ffmpeg exited (1)';
    env.finalizeSession(session);
    env.finalizeSession(session);
    req.emit('aborted');
    req.emit('error', new Error('late socket error'));
    assert.deepEqual(replies, [409]);
    assertStudioReleased(session);
    assert.equal(manager.getSession('abc').error, 'ffmpeg exited (1)');
    env.reap(session);
    assert.equal(manager.getSession('abc'), null);
});

function submitStudioBatch(manager, batch, data) {
    const req = Object.assign(new (require('node:events').EventEmitter)(), {method:'POST', resume() {}});
    const replies = [];
    const res = {writeHead(status) {replies.push(status);}, end(body) {req.reply = JSON.parse(body);}};
    const suffix = batch == null ? '' : '&batch=' + batch;
    manager.handle(req, res, new URL('http://localhost/stream-api/studio/ingest/abc?token=test' + suffix));
    req.emit('data', data.subarray(0, 7));
    req.emit('data', data.subarray(7));
    req.emit('end');
    assert.equal(replies.length, 1);
    return {status:replies[0], body:req.reply};
}

test('malformed Studio media cannot be acknowledged or consume a sequence number', () => {
    for (const [type, length] of [[1,0], [2,0], [2,2], [2,7]]) {
        for (const sequenced of [true, false]) {
            const manager = relay.createStudioIngest();
            const session = queuedStudioSession(manager);
            if (!sequenced) session.batchCursor = null;
            const result = submitStudioBatch(manager, sequenced ? 0 : null, packet(type, Buffer.alloc(length)));
            assert.equal(result.status, 400);
            assert.match(result.body.error, type === 1 ? /video/i : /PCM/i);
            if (sequenced) assert.deepEqual(session.batchCursor, {next:0, committed:0, previous:0});
            assert.equal(session.state, 'live');
            assert.equal(session.uploading, null);
        }
    }
});

test('correcting a malformed PCM suffix preserves exactly-once delivery of the valid prefix', () => {
    const manager = relay.createStudioIngest();
    const session = queuedStudioSession(manager);
    session.audioFrames = session.audioBytes = 0;
    session.pendingAudio = [];
    session.pendingAudioBytes = 0;
    const first = packet(2, Buffer.alloc(4, 1));
    const last = packet(2, Buffer.alloc(4, 3));
    const send = size => submitStudioBatch(manager, 0, Buffer.concat([first, packet(2, Buffer.alloc(size, 2)), last]));
    assert.equal(send(6).status, 400);
    assert.deepEqual(session.batchCursor, {next:0, committed:1, previous:0});
    assert.equal(session.audioFrames, 1);
    assert.equal(send(4).status, 200);
    assert.equal(send(4).body.frames, 3);
    assert.equal(session.audioFrames, 3);
    assert.deepEqual(session.pendingAudio.map(data => data[0]), [1,2,3]);
    assert.deepEqual(session.batchCursor, {next:1, committed:0, previous:3});
});

test('remote 44 Mbps input bursts retain timestamps through a 6 Mbps relay', () => {
    let now = 0;
    const timers = [], pts = [];
    const context = {module:{}, require, Buffer, console, __dirname,
        process:{env:{}, hrtime:{bigint:() => BigInt(now)*1000n}},
        setTimeout(fn, ms) { timers.push({fn, at:now + ms*1000}); return {}; }};
    vm.runInNewContext(fs.readFileSync(__dirname + '/studio_ingest.js','utf8'), context);
    const manager = context.module.exports.createStudioIngest({log() {}});
    const config = {remote:true, fps:24, bitrate:6000000};
    const session = Object.assign(queuedStudioSession(manager), {
        config, videoSocket:{write(stamp) { pts.push(stamp); return true; }},
        videoQueue:[], videoQueueBytes:0, videoFrames:0, videoBytes:0, receivedVideo:0,
        droppedVideo:0, lateDropUs:1500000, maxQueueSpanUs:3000000, maxJitterUs:2500000,
        lastReleaseUs:0, playoutMarginUs:720000, queueFrameLimit:73,
        queueByteLimit:relay.queueByteBudget(config,720000), muxVideo:(_, stamp) => stamp
    });
    function advance(target) {
        while (timers.length && timers[0].at <= target) {
            const timer = timers.shift();
            now = timer.at;
            timer.fn();
        }
        now = target;
    }
    const frames = Array.from({length:48}, (_, i) => Math.round(i * 1e6 / 24));
    let peak = 0;
    for (let i = 0; i < 8; i++) {
        advance(i * 250000);
        const batch = frames.slice(i*6, i*6+6).map((stamp, j) => {
            const frame = Buffer.alloc(Math.ceil(44000000/8/24));
            frame.set([0,0,1,j === 0 ? 0x65 : 0x41]);
            return packet(1, frame, 1 + stamp);
        });
        assert.equal(submitStudioBatch(manager, i, Buffer.concat(batch)).status, 200);
        peak = Math.max(peak, session.videoQueueBytes);
    }
    advance(4000000);
    assert.ok(peak > 4*1024*1024 && peak <= session.queueByteLimit);
    assert.equal(session.droppedVideo, 0);
    assert.deepEqual(pts, frames);
});

test('blocked PCM does not retain entire mixed uploads after video drains', () => {
    const {EventEmitter} = require('node:events');
    let now = 0;
    const timers = [];
    const context = {module:{}, require, Buffer, console, __dirname,
        process:{env:{}, hrtime:{bigint:() => BigInt(now)*1000n}},
        setTimeout(fn, ms) { timers.push({fn, at:now + ms*1000}); return {}; }};
    vm.runInNewContext(fs.readFileSync(__dirname + '/studio_ingest.js','utf8'), context);
    const manager = context.module.exports.createStudioIngest({log() {}});
    const video = new EventEmitter(), audio = new EventEmitter();
    const pts = [], samples = [];
    video.write = stamp => { pts.push(stamp); return pts.length % 3 !== 0; };
    audio.write = chunk => { samples.push(chunk.readUInt32BE()); return samples.length !== 1; };
    const session = Object.assign(queuedStudioSession(manager), {
        config:{audio:true, fps:60}, videoSocket:video, audioSocket:audio,
        pendingAudio:[], pendingAudioBytes:0, audioFrames:0, audioBytes:0, droppedAudio:0,
        videoQueue:[], videoQueueBytes:0, videoFrames:0, videoBytes:0, receivedVideo:0,
        droppedVideo:0, pipeBackpressure:0, lateDropUs:300000, maxQueueSpanUs:1500000,
        maxJitterUs:1000000, lastReleaseUs:0, playoutDelayUs:80000, queueFrameLimit:91,
        queueByteLimit:4194304, muxVideo:(_, stamp) => stamp
    });
    function advance(target) {
        while (timers.length && timers[0].at <= target) {
            const timer = timers.shift();
            now = timer.at;
            timer.fn();
        }
        now = target;
        video.emit('drain');
    }
    // 4 seconds at 60 fps, 48 kHz stereo s16le. Each 50 ms upload contains
    // three 10 KB video frames and five 10 ms PCM blocks in one allocation.
    for (let i = 0; i < 80; i++) {
        advance(i * 50000);
        const frames = [];
        for (let j = 0; j < 3; j++) {
            const data = Buffer.alloc(10000);
            data.set([0,0,1,0x65]);
            frames.push(packet(1, data, 1 + Math.round((3*i+j)*1e6/60)));
        }
        for (let j = 0; j < 5; j++) {
            const data = Buffer.alloc(1920);
            data.writeUInt32BE(i*5+j);
            frames.push(packet(2, data, 1 + (i*5+j)*10000));
        }
        assert.equal(submitStudioBatch(manager, i, Buffer.concat(frames)).status, 200);
    }
    for (let i = 80; i <= 85; i++) advance(i * 50000);
    assert.equal(session.videoQueueBytes, 0);
    assert.equal(session.droppedVideo, 0);
    assert.deepEqual(pts, Array.from({length:240}, (_,i) => Math.round(i*1e6/60)));
    assert.equal(session.pendingAudioBytes, 399*1920);
    const backing = new Set(session.pendingAudio.map(chunk => chunk.buffer));
    const retained = [...backing].reduce((sum, buffer) => sum + buffer.byteLength, 0);
    audio.emit('drain');
    assert.deepEqual(samples, Array.from({length:400}, (_,i) => i));
    assert.equal(session.pendingAudioBytes, 0);
    assert.equal(session.droppedAudio, 0);
    assert.equal(retained, 399*1920);
});

test('sustained PCM pressure evicts only whole oldest blocks and ignores drain after stop', () => {
    const {EventEmitter} = require('node:events');
    const manager = relay.createStudioIngest();
    const audio = new EventEmitter();
    const sent = [];
    audio.write = data => { sent.push(data.readUInt32BE()); return false; };
    audio.end = () => {};
    const session = Object.assign(queuedStudioSession(manager), {
        audioSocket:audio, pendingAudio:[], pendingAudioBytes:0,
        audioFrames:0, audioBytes:0, droppedAudio:0
    });
    // Twelve seconds exceeds the 2 MiB PCM queue at 192,000 bytes/s.
    for (let i = 0; i < 1200; i++) {
        const pcm = Buffer.alloc(1920);
        pcm.writeUInt32BE(i);
        assert.equal(submitStudioBatch(manager, i, packet(2, pcm, 1+i*10000)).status, 200);
    }
    const limit = Math.floor(2*1024*1024/1920);
    assert.equal(session.pendingAudioBytes, limit*1920);
    assert.equal(session.droppedAudio, 1199-limit);
    assert.equal(session.pendingAudio[0].readUInt32BE(), 1200-limit);
    assert.equal(session.pendingAudio.at(-1).readUInt32BE(), 1199);
    assert.ok(session.pendingAudio.every(chunk => chunk.buffer.byteLength === 1920));
    audio.emit('drain');
    assert.deepEqual(sent, [0,1200-limit]);
    manager.stopSession('abc');
    audio.emit('drain');
    assert.deepEqual(sent, [0,1200-limit]);
    assert.equal(session.pendingAudioBytes, 0);
});

test('sender diagnostics sample track, submission and output together without inventing fallback FPS', () => {
    let now = 1000;
    const pub = publisher({}, () => now);
    const requested = pub.bitrate;
    Object.assign(pub, {
        captureReader: {}, captureFrames: 120, frameIndex: 110, videoChunks: 105,
        pendingAck: {startedAt: 940}, encoderConfig: {},
        encoder: {state:'configured', encodeQueueSize:1, configure() {}}
    });
    assert.equal(pub._setEncoderBitrate(4000000), false);
    const first = pub.getStats();
    assert.deepEqual([first.captureFps, first.submittedFps, first.fps], [120, 110, 105]);
    assert.equal(first.pendingAckMs, 60);
    assert.equal(first.bitrateChanges, 0);
    assert.equal(first.lastBitrateChangeMs, null);
    now += 500;
    pub.encoder.encodeQueueSize = 0;
    pub.pendingAck = null;
    pub.frameIndex += 3;
    pub.videoChunks += 8;
    assert.equal(pub._setEncoderBitrate(4000000), true);
    const second = pub.getStats();
    assert.deepEqual([second.captureFps, second.submittedFps, second.fps], [0, 6, 16]);
    assert.equal(second.pendingAckMs, null);
    assert.equal(second.requestedBitrate, requested);
    assert.equal(second.targetBitrate, 4000000);
    assert.equal(second.bitrateChanges, 1);
    assert.equal(second.lastBitrateChangeMs, 1500);
    pub.captureReader = null;
    now += 500;
    assert.equal(pub.getStats().captureFps, null);
});
