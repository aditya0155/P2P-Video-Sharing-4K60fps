'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const relay = require('./studio_ingest');

// Virtual milliseconds. Exercise Studio's actual publisher, batch pump and
// relay parser. No network, hardware codec or wall-clock speed assumptions.
async function replay(fps, latency) {
    const seconds = 6;
    const bitrate = 12000000;
    let now = 1000, upload, posts = 0;
    const pictures = new Set();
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
        const delay = [6, 11, 8, 24, 9, 14, 40, 7][posts++ % 8];
        return new Promise(resolve => {
            upload = {at:now + delay, finish() {
                const before = parsed.length + audio.length;
                reader.push(body.bytes);
                resolve({ok:true, text:async () => JSON.stringify({frames:parsed.length + audio.length - before})});
            }};
        });
    }
    vm.runInNewContext(fs.readFileSync(__dirname + '/studio_ingest_client.js', 'utf8'),
        {window, performance:{now:() => now}, console, setTimeout, clearTimeout, AbortController, fetch});
    const pub = window.StudioIngest.createPublisher({fps, bitrate,
        audioContext:{get currentTime() { return (now - 1000) / 1000; }}, audioInput:{}});
    pub.running = true;
    pub.startedAt = now;
    pub.captureReader = {};
    pub.latestCapture = {};
    pub.heartbeat = {postMessage() {}};
    pub.session = {ingestUrl:'fixture'};
    pub._maybePollStatus = () => {};
    pub._fail = assert.fail;
    pub._frameForEncode = timestamp => ({timestamp, close() {}});
    pub.encoder = {state:'configured', encodeQueueSize:0, encode(frame, options) {
        pictures.add(pub.captureFrames);
        submitted.push(frame.timestamp);
        wait.push(now - pub.captureAt);
        // Driver accepts immediately, then dispatches completed pictures
        // in order on an 8 ms callback cadence.
        pending.push({at:Math.ceil((now + latency) / 8) * 8, captured:pub.captureAt,
            timestamp:frame.timestamp, type:options.keyFrame ? 'key' : 'delta',
            byteLength:Math.round(bitrate / 8 / fps), copyTo() {}});
        peakPending = Math.max(peakPending, pub.pendingTimestamps.length);
    }};
    const pump = pub._pump();
    const interval = Math.max(4, Math.floor(1000 / fps));
    for (let t = 0; t < seconds * 1000 + 500; t += 0.5) {
        now = 1000 + t;
        if (upload && upload.at <= now) {
            upload.finish();
            upload = undefined;
        }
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
    pub.queue.close();
    await pump;
    function p95(values) {
        values.sort((a, b) => a - b);
        return Math.round(values[Math.ceil(values.length * 0.95) - 1] * 10) / 10;
    }
    console.log({fps, latency, seconds, captured:pub.captureFrames, submitted:submitted.length,
        encoded:pub.videoChunks, parsed:parsed.length, encoderSkipped:pub.encoderSkipped,
        uploadSkipped:pub.uploadSkipped, scheduleSkipped:pub.scheduleSkipped, unchanged:pub.unchangedSlots,
        coldSkipped, audio:audio.length, peakPending, peakBytes, posts, submitP95:p95(wait), outputP95:p95(output), relayP95:p95(delivery)});
    assert.equal(pub.captureFrames, seconds * fps);
    assert.deepEqual(parsed, submitted);
    assert.equal(pub.videoChunks, submitted.length);
    assert.equal(pictures.size, submitted.length);
    assert.equal(pub.bitrate, bitrate);
    assert.equal(pub.uploadSkipped, 0);
    assert.equal(pub.droppedVideo, 0);
    assert.ok(peakPending <= 12);
    assert.ok(peakBytes < 128 * 1024);
    assert.equal(pub.scheduleSkipped, 0);
    assert.equal(pub.unchangedSlots, 0);
    assert.equal(pub.pendingTimestamps.length, 0);
    assert.equal(pub.queue.bytes, 0);
    assert.deepEqual(audio, Array.from({length:seconds * 100}, (_, i) => i * 10000));
    assert.equal(pub.droppedAudio, 0);
    for (let i = 1; i < parsed.length; ++i) assert.ok(parsed[i] > parsed[i-1]);
    assert.equal(pub.captureFrames - submitted.length, pub.encoderSkipped + coldSkipped);
    if (latency === 45) assert.ok(pub.encoderSkipped <= pub.captureFrames * 0.03);
    else assert.ok(pub.encoderSkipped > pub.captureFrames * 0.25);
}

for (const fps of [120, 240]) {
    test('Studio with batched asynchronous output and variable upload delay at ' + fps,
        () => replay(fps, 45));
}

test('sustained encoder pressure still sheds input and drains audio', () => replay(240, 80));
