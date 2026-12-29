'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFrameReader, HEADER_BYTES, MAX_FRAME_BYTES, VIDEO, AUDIO } = require('./studio_ingest');

function frame(type, data, pts) {
    const header = Buffer.alloc(HEADER_BYTES);
    header[0] = type;
    header.writeUInt32BE(data.length, 1);
    header.writeBigUInt64BE(BigInt(pts), 5);
    return Buffer.concat([header, data]);
}

test('all header and payload splits preserve queued bytes, timestamps and frame order', () => {
    const messages = [
        [VIDEO, Buffer.from('first frame'), 2 ** 39],
        [AUDIO, Buffer.alloc(44, 113), 999],
        [77, Buffer.alloc(0), 0],
        [VIDEO, Buffer.from('last frame'), 1234]
    ];
    const batch = Buffer.concat(messages.map(args => frame(...args)));
    for (let i = 0; i <= batch.length; i++) {
        const seen = [];
        const parser = createFrameReader((...args) => seen.push(args));
        parser.push(batch.subarray(0, i));
        parser.push(batch.subarray(i));
        assert.equal(parser.partial, false);
        assert.deepEqual(seen, messages);
    }
});

test('fragmented large IDR is assembled once before dispatch', () => {
    const data = Buffer.alloc(2 * 1024 * 1024 + 1);
    for (let i = 0; i < data.length; i += 349) data[i] = i & 255;
    const packet = frame(VIDEO, data, 42);
    const seen = [];
    const parser = createFrameReader((...args) => seen.push(args));
    for (let i = 0; i < packet.length - 1; i += 257) {
        parser.push(packet.subarray(i, Math.min(i + 257, packet.length - 1)));
        assert.equal(parser.partial, true);
        assert.equal(seen.length, 0);
    }
    parser.push(packet.subarray(-1));
    assert.deepEqual(seen, [[VIDEO, data, 42]]);
    assert.equal(parser.partial, false);
});

test('reject oversized frames as soon as the length header completes', () => {
    const packet = frame(VIDEO, Buffer.alloc(0), 1);
    packet.writeUInt32BE(MAX_FRAME_BYTES + 1, 1);
    const parser = createFrameReader(assert.fail);
    parser.push(packet.subarray(0, HEADER_BYTES - 1));
    assert.throws(() => parser.push(packet.subarray(HEADER_BYTES - 1)), RangeError);
});

test('complete payloads use incoming storage and a stopped consumer receives no more frames', () => {
    const packet = frame(VIDEO, Buffer.alloc(5000, 9), 1);
    const batch = Buffer.concat([packet, packet]);
    let count = 0;
    createFrameReader((type, payload) => {
        assert.equal(payload.buffer, batch.buffer);
        count++;
        return false;
    }).push(batch);
    assert.equal(count, 1);
});
