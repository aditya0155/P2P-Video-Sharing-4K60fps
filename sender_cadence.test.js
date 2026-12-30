'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const relay = require('./studio_ingest');

// Replay two independent browser clocks without depending on host timer jitter.
// Synthetic synchronous codec and lossless in-memory upload isolate pacing.
async function replay(fps) {
    let now = 1000;
    const window = {};
    vm.runInNewContext(fs.readFileSync(__dirname + '/studio_ingest_client.js', 'utf8'),
        {window, performance: {now: () => now}, console, setTimeout, clearTimeout});
    const pub = window.StudioIngest.createPublisher({fps});
    pub.running = true;
    pub.startedAt = now;
    pub.captureReader = {};
    pub.latestCapture = {};
    const submitted = [], received = [];
    const reader = relay.createFrameReader((type, data, pts) => received.push(pts));
    pub._frameForEncode = timestamp => ({timestamp, close() {}});
    pub.encoder = {state:'configured', encodeQueueSize:0, encode(frame, options) {
        submitted.push(frame.timestamp);
        pub._onChunk({type:options.keyFrame ? 'key' : 'delta', timestamp:frame.timestamp,
            byteLength:1024, copyTo() {}});
    }};
    const seconds = 5;
    const events = [];
    for (let i = 0; i < fps * seconds; ++i) {
        // One new picture per slot, varying delivery delay from 0 to 3 ms.
        events.push({ms:i * 1000 / fps + (i * 7 % 31) / 10, capture:true});
    }
    const interval = Math.max(4, Math.floor(1000 / fps));
    for (let ms = interval; ms < seconds * 1000; ms += interval) events.push({ms});
    let peakBytes = 0;
    for (const event of events.sort((a,b) => a.ms - b.ms)) {
        now = pub.startedAt + event.ms;
        if (event.capture) {
            pub.captureFrames++;
            pub.captureAt = now;
            pub._tick();
        } else pub._heartbeatTick();
        peakBytes = Math.max(peakBytes, pub.queue.bytes);
        while (pub.queue.length) reader.push(Buffer.from((await pub.queue.shift()).data));
    }
    console.log({fps, seconds, captured:pub.captureFrames, submitted:submitted.length,
        encoded:pub.videoChunks, unchanged:pub.unchangedSlots, schedule:pub.scheduleSkipped,
        uploadSkipped:pub.uploadSkipped, peakBytes, parsed:received.length});
    assert.deepEqual(received, submitted);
    assert.equal(submitted.length, fps * seconds);
    assert.equal(pub.unchangedSlots, 0);
    for (let i = 0; i < submitted.length; ++i) {
        assert.equal(submitted[i], Math.round(i * (1000000 / fps)) + 1);
    }
}

for (const fps of [120, 165, 240]) {
    test('a heartbeat before fresh capture keeps the current slot open at ' + fps + ' fps',
        () => replay(fps));
}
