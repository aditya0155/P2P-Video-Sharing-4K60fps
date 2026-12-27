'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const relay = require('./studio_ingest');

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
