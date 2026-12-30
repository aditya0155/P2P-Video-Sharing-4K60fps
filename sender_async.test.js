'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const relay = require('./studio_ingest');

// Virtual milliseconds. Exercise Studio's actual publisher, batch pump and
// relay parser. No network, hardware codec or wall-clock speed assumptions.
async function replay(fps, latency, link) {
    // Remote cases include transfer time and an independent ACK delay.
    // The original codec cases deliver whole batches on a fixed trace.
    const seconds = link?.seconds || (link ? 10 : 6);
    const bitrate = 12000000;
    let now = 1000, upload, posts = 0, burstSent = false;
    const pictures = new Set(), changes = [];
    let peakBatch = 0, peakResidual = 0;
    const submitted = [], parsed = [], audio = [], pending = [];
    const wait = [], output = [], delivery = [];
    let peakPending = 0, peakBytes = 0, coldSkipped;
    const reader = relay.createFrameReader((type, data, pts) => {
        if (type === 2) return audio.push(pts);
        parsed.push(pts);
        delivery.push(now - 1000 - pts / 1000);
    });
    // Keep bytes in memory so Blob reads cannot race the virtual clock.
    const window = {Blob: class {
        constructor(parts) {
            this.bytes = Buffer.concat(parts);
            this.size = this.bytes.length;
        }
    }};
    function fetch(url, {body}) {
        assert.equal(upload, undefined);
        const batch = posts++;
        const delays = link ? link.ack : [6, 11, 8, 24, 9, 14, 40, 7];
        const delay = delays[batch % delays.length];
        const before = parsed.length + audio.length;
        // Apply a bandwidth transition at the next POST boundary.
        const elapsedMs = now - pub.startedAt;
        const burst = link && !burstSent && elapsedMs >= link.burstAt;
        if (burst) burstSent = true;
        const mbps = link && (burst || elapsedMs >= link.recoverAt) ? link.recoverMbps : link?.mbps;
        const bytesPerMs = link ? mbps * 125 : 0;
        const transferMs = link ? body.size / bytesPerMs : 0;
        peakBatch = Math.max(peakBatch, body.size);
        peakResidual = Math.max(peakResidual, pub.queue.bytes);
        if (link) assert.equal(url, 'fixture&batch=' + batch);
        return new Promise(resolve => {
            const start = now;
            let offset = 0;
            upload = () => {
                // Deliver partial frames at the link rate, then wait for ACK.
                const elapsed = now - start;
                if (!link && elapsed < delay) return;
                const sent = link ? Math.floor(elapsed * bytesPerMs) : body.size;
                const end = Math.min(body.size, sent);
                if (end > offset) reader.push(body.bytes.subarray(offset, end));
                offset = end;
                if (offset < body.size || elapsed < delay + transferMs) return;
                const frames = parsed.length + audio.length - before;
                resolve({ok:true, text:async () => JSON.stringify({batch, frames})});
                upload = undefined;
            };
        });
    }
    vm.runInNewContext(fs.readFileSync(__dirname + '/studio_ingest_client.js', 'utf8'),
        {window, performance:{now:() => now}, console, setTimeout, clearTimeout, AbortController, AbortSignal, fetch});
    const pub = window.StudioIngest.createPublisher({fps, bitrate, remote:Boolean(link),
        audioContext:{get currentTime() { return (now - 1000) / 1000; }}, audioInput:{}});
    pub.running = true;
    pub.startedAt = now;
    pub.captureReader = {};
    pub.latestCapture = {codedWidth:link?.uhd ? 3840 : 1920, codedHeight:link?.uhd ? 2160 : 1080};
    pub.heartbeat = {postMessage() {}};
    pub.session = {ingestUrl:'fixture', sequenced:Boolean(link)};
    pub.batchBytes = pub._batchLimit();
    if (link) pub.encoderConfig = {bitrate};
    pub._maybePollStatus = () => {};
    pub._fail = assert.fail;
    let openFrames = 0, peakHeld = 0, peakTotal = 0;
    pub._frameForEncode = timestamp => {
        openFrames++;
        let closed = false;
        return {timestamp, picture:pub.captureFrames, captured:pub.captureAt,
            codedWidth:link?.uhd ? 3840 : 1920, codedHeight:link?.uhd ? 2160 : 1080,
            close() {
                assert.equal(closed, false);
                closed = true;
                openFrames--;
            }};
    };
    pub.encoder = {state:'configured', encodeQueueSize:0,
        configure(config) {
            assert.equal(pending.length, 0);
            changes.push([now - pub.startedAt, config.bitrate, pub.uploadSkipped]);
        },
        encode(frame, options) {
            pictures.add(frame.picture);
            submitted.push(frame.timestamp);
            wait.push(now - frame.captured);
            // Driver accepts immediately, then dispatches completed pictures
            // in order on an 8 ms callback cadence.
            pending.push({at:Math.ceil((now + latency) / 8) * 8, captured:frame.captured,
                timestamp:frame.timestamp, type:options.keyFrame ? 'key' : 'delta',
                byteLength:Math.round(pub.bitrate / 8 / fps), copyTo() {}});
            peakPending = Math.max(peakPending, pub.pendingTimestamps.length);
        }
    };
    const pump = pub._pump();
    const interval = Math.max(4, Math.floor(1000 / fps));
    for (let t = 0; t < seconds * 1000 + (link ? 4000 : 500); t += 0.5) {
        now = 1000 + t;
        if (upload) upload();
        while (pending.length && pending[0].at <= now) {
            // Studio reports encoder skips only after the first output.
            if (!pub.encoderWarm) coldSkipped = pub.lastVideoSlot + 1 - submitted.length;
            const chunk = pending.shift();
            output.push(now - chunk.captured);
            pub._onChunk(chunk);
        }
        if (t < seconds * 1000) {
            const i = pub.captureFrames;
            if (t >= i * 1000 / fps + (i * 7 % 5) / 2) {
                pub.captureFrames++;
                pub.captureAt = now;
                pub._tick();
            }
            if (t % 10 === 0) pub._onPcm({format:'s16le', timestamp:t * 1000, buffer:new ArrayBuffer(1920)});
            if (t % interval === 0) pub._heartbeatTick();
        } else pub._releaseBatchWaiters();
        peakHeld = Math.max(peakHeld, openFrames);
        peakTotal = Math.max(peakTotal, openFrames + pending.length);
        peakBytes = Math.max(peakBytes, pub.queue.bytes);
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(upload, undefined);
    pub.queue.close();
    await pump;
    function p95(values) {
        values.sort((a, b) => a - b);
        return Math.round(values[Math.ceil(values.length * 0.95) - 1] * 10) / 10;
    }
    console.log({link, changes, peakBatch, peakResidual, dropped:pub.droppedVideo, fps, latency, seconds,
        captured:pub.captureFrames, submitted:submitted.length,
        encoded:pub.videoChunks, parsed:parsed.length, encoderSkipped:pub.encoderSkipped,
        uploadSkipped:pub.uploadSkipped, scheduleSkipped:pub.scheduleSkipped, unchanged:pub.unchangedSlots,
        peakHeld, peakTotal, coldSkipped, audio:audio.length, peakPending, peakBytes, posts,
        submitP95:p95(wait), outputP95:p95(output), relayP95:p95(delivery)});
    assert.equal(openFrames, 0);
    assert.ok(peakHeld <= 10);
    assert.ok(peakTotal <= 22);
    assert.equal(pub.captureFrames, seconds * fps);
    assert.deepEqual(parsed, submitted);
    assert.equal(pub.videoChunks, submitted.length);
    assert.equal(pictures.size, submitted.length);
    assert.equal(pub.droppedVideo, 0);
    assert.ok(peakPending <= 12);
    assert.equal(pub.scheduleSkipped, 0);
    assert.equal(pub.unchangedSlots, 0);
    assert.equal(pub.pendingTimestamps.length, 0);
    assert.equal(pub.queue.bytes, 0);
    assert.deepEqual(audio, Array.from({length:seconds * 100}, (_, i) => i * 10000));
    assert.equal(pub.droppedAudio, 0);
    for (let i = 1; i < parsed.length; ++i) assert.ok(parsed[i] > parsed[i-1]);
    assert.equal(pub.captureFrames - submitted.length, pub.encoderSkipped + coldSkipped);
    if (link) {
        assert.equal(pub.encoderSkipped, pub.uploadSkipped);
        assert.ok(peakBytes < 2 * 1024 * 1024);
        if (link.mbps < bitrate / 1e6) {
            assert.ok(peakResidual > 0);
            assert.ok(changes.length > 0 && changes[0][1] < link.mbps * 1e6);
            assert.ok(changes[0][0] < 1800);
            // A slower first output shifts the initial upload sample by a POST.
            assert.ok(peakBytes < (latency > 24 ? 1.5 : 1) * 1024 * 1024);
            assert.ok(p95(delivery) < (latency > 24 ? 1000 : 900));
            if (link.recoverAt) {
                for (let i = 1; i < changes.length; ++i) {
                    assert.ok(changes[i][0] > link.recoverAt);
                    assert.ok(changes[i][0] - changes[i-1][0] >= 5000);
                    assert.ok(changes[i][1] > changes[i-1][1]);
                }
                assert.equal(pub.bitrate, bitrate);
                assert.ok(peakHeld > 0);
                assert.ok(changes.at(-1)[0] <= link.recoverAt + 30000);
                if (link.uhd) {
                    // UHD can exhaust the pixel budget before a drain completes.
                    assert.equal(peakHeld, 3);
                    assert.ok(pub.encoderSkipped > changes[0][2] && pub.encoderSkipped <= 25);
                } else {
                    // The initial downshift still sheds work. No extra pictures
                    // should be lost or duplicated while restoring quality.
                    assert.equal(pub.encoderSkipped, changes[0][2]);
                }
            } else {
                if (link.burstAt) assert.ok(burstSent);
                assert.equal(changes.length, 1);
                assert.ok(pub.bitrate >= 4000000);
                assert.ok(pub.uploadSkipped > 0 && pub.uploadSkipped <= 10);
            }
        } else {
            assert.equal(peakResidual, 0);
            assert.deepEqual(changes, []);
            assert.equal(pub.uploadSkipped, 0);
            assert.ok(p95(delivery) < 350);
        }
        return;
    }
    assert.equal(pub.bitrate, bitrate);
    assert.equal(pub.uploadSkipped, 0);
    assert.ok(peakBytes < 128 * 1024);
    if (latency === 45) assert.ok(pub.encoderSkipped <= pub.captureFrames * 0.03);
    else assert.ok(pub.encoderSkipped > pub.captureFrames * 0.25);
}

for (const fps of [120, 240]) {
    test('Studio with batched asynchronous output and variable upload delay at ' + fps,
        () => replay(fps, 45));
}

test('sustained encoder pressure still sheds input and drains audio', () => replay(240, 80));

for (const mbps of [60, 24, 10]) {
    test('remote Studio at ' + mbps + ' Mbps', () => replay(240, 24, {mbps, ack:[135, 150, 115, 140, 120]}));
}

for (const delay of [8, 24, 32]) {
    test('remote Studio recovers with ' + delay + ' ms codec latency', () => replay(240, delay, {
        // Allow the slower pipeline to establish a stable low-rate window.
        mbps:10, recoverAt:delay === 32 ? 12000 : 6000, recoverMbps:60,
        seconds:delay === 32 ? 48 : 40, ack:[135, 150, 115, 140, 120]
    }));
}

// The bandwidth change can arrive before a full window of low-rate
// uploads clears the queue. Keep the later recovery control above.
for (const [delay, recoverAt, ack] of [
    [32, 6000, [135, 150, 115, 140, 120]],
    [28, 7400, [135, 150, 115, 140, 120]],
    [32, 4200, [100, 125, 135, 145, 130]]
]) {
    test('early recovery at ' + recoverAt + ' ms with ' + delay + ' ms codec latency', () =>
        replay(240, delay, {mbps:10, recoverAt, recoverMbps:60, seconds:40, ack}));
}

test('one fast POST during a constrained upload does not establish recovery', () =>
    replay(240, 32, {mbps:10, burstAt:6000, recoverMbps:60, seconds:40, ack:[135, 150, 115, 140, 120]}));

test('remote Studio recovery respects the UHD pixel budget', () => replay(240, 24, {
    mbps:10, recoverAt:6000, recoverMbps:60, seconds:40, uhd:true, ack:[135, 150, 115, 140, 120]
}));

test('low RTT alone does not trigger repeated bitrate probes on a constrained link', () =>
    replay(240, 24, {mbps:10, seconds:18, ack:[10, 20, 15, 12, 23]}));

test('a blocked upward retarget bounds UHD surfaces and accounts for every discarded picture', async () => {
    for (const interrupt of ['expiry', 'stop', 'pressure']) {
        let now = 1000, created = 0, closed = 0, submissions = 0;
        const window = {};
        vm.runInNewContext(fs.readFileSync(__dirname + '/studio_ingest_client.js', 'utf8'),
            {window, performance:{now:() => now}, console, setTimeout, clearTimeout, clearInterval});
        const pub = window.StudioIngest.createPublisher({fps:240, bitrate:4000000});
        pub.running = pub.encoderWarm = true;
        pub.startedAt = pub.waitingSince = now;
        pub.encoder = {state:'configured', encodeQueueSize:0,
            encode() { submissions++; }, configure() { submissions++; }, close() {}};
        pub.captureReader = {async cancel() {}};
        pub.latestCapture = {close() {}};
        pub.pendingTimestamps.push(1);
        pub.pendingRate = {target:5000000, probe:true, until:now + 50};
        pub._frameForEncode = timestamp => {
            created++;
            return {timestamp, codedWidth:3840, codedHeight:2160, close() { closed++; }};
        };
        for (let i = 0; i < 8; i++) {
            now = 1000 + Math.ceil(i * 1000 / 240);
            pub.captureFrames++;
            pub.captureAt = now;
            pub._tick();
        }
        assert.equal(created - closed, 3);
        assert.equal(pub.uploadSkipped, 5);
        if (interrupt === 'stop') await pub.stop();
        else {
            if (interrupt === 'expiry') pub.encoder.encodeQueueSize = 10;
            if (interrupt === 'pressure') pub.queue.push({data:new Uint8Array(3 * 1024 * 1024)});
            now += interrupt === 'expiry' ? 30 : 5;
            pub._tick();
        }
        assert.equal(submissions, 0);
        assert.equal(closed, created);
        assert.equal(pub.ratePixels, 0);
        assert.equal(pub.uploadSkipped, interrupt === 'pressure' ? 9 : 8);
    }
});
