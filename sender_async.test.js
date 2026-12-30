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
    let now = 1000, upload, posts = 0;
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
        const mbps = link && now - pub.startedAt >= link.recoverAt ? link.recoverMbps : link?.mbps;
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
    pub.latestCapture = {};
    pub.heartbeat = {postMessage() {}};
    pub.session = {ingestUrl:'fixture', sequenced:Boolean(link)};
    pub.batchBytes = pub._batchLimit();
    if (link) pub.encoderConfig = {bitrate};
    pub._maybePollStatus = () => {};
    pub._fail = assert.fail;
    pub._frameForEncode = timestamp => ({timestamp, close() {}});
    pub.encoder = {state:'configured', encodeQueueSize:0,
        configure(config) { changes.push([now - pub.startedAt, config.bitrate]); },
        encode(frame, options) {
            pictures.add(pub.captureFrames);
            submitted.push(frame.timestamp);
            wait.push(now - pub.captureAt);
            // Driver accepts immediately, then dispatches completed pictures
            // in order on an 8 ms callback cadence.
            pending.push({at:Math.ceil((now + latency) / 8) * 8, captured:pub.captureAt,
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
        coldSkipped, audio:audio.length, peakPending, peakBytes, posts,
        submitP95:p95(wait), outputP95:p95(output), relayP95:p95(delivery)});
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
            assert.ok(peakBytes < 1024 * 1024);
            assert.ok(p95(delivery) < 900);
            if (link.recoverAt) {
                for (let i = 1; i < changes.length; ++i) {
                    assert.ok(changes[i][0] > link.recoverAt);
                    assert.ok(changes[i][0] - changes[i-1][0] >= 5000);
                    assert.ok(changes[i][1] > changes[i-1][1]);
                }
                assert.equal(pub.bitrate, bitrate);
                assert.ok(pub.uploadSkipped <= 48);
            } else {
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

test('remote Studio recovers after bandwidth returns', () => replay(240, 24, {
    mbps:10, recoverAt:6000, recoverMbps:60, seconds:40, ack:[135, 150, 115, 140, 120]
}));

test('low RTT alone does not trigger repeated bitrate probes on a constrained link', () =>
    replay(240, 24, {mbps:10, seconds:18, ack:[10, 20, 15, 12, 23]}));
