'use strict';

// Optional local benchmark. Requires Node 18+ and FFmpeg 6+ with libx264
// and ffprobe on PATH. All synthetic video stays in memory.
//   node relay_benchmark.js             1080p120, 12 Mbps, 120 frames
//   node relay_benchmark.js --high      same workload at 48 Mbps
//   node relay_benchmark.js --baseline  240 frames each at 60 and 120 fps
// Compare repeated runs on the same host and tool versions. Codec timings
// include process startup. Stages run sequentially without capture or network.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const relay = require('./studio_ingest');

function run(command, args, input) {
    return execFileSync(command, ['-v', 'error', ...args], {
        input, timeout: 90000, maxBuffer: 64 * 1024 * 1024
    });
}

function verify(ts, count, fps) {
    const {frames} = JSON.parse(run('ffprobe', ['-f', 'mpegts', '-select_streams', 'v:0',
        '-show_entries', 'frame=pts,width,height,pkt_size', '-of', 'json', 'pipe:0'], ts));
    assert.equal(frames.length, count);
    frames.forEach((frame, i) => {
        assert.equal(frame.width, 1920);
        assert.equal(frame.height, 1080);
        assert.equal(frame.pts - frames[0].pts, i * 90000 / fps);
    });
    return frames.reduce((sum, frame) => sum + Number(frame.pkt_size), 0);
}

function mux(frames) {
    const packetize = relay.createVideoTransportStream();
    return frames.map(frame => packetize(frame.payload, frame.pts));
}

function measure(operation) {
    const samples = [];
    for (let i = 0; i < 80; i++) {
        const start = performance.now();
        operation();
        if (i >= 20) samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    return {medianMs: +((samples[29] + samples[30]) / 2).toFixed(3), p95Ms: +samples[56].toFixed(3)};
}

function recovery(frames, gop, fps) {
    // Lose picture zero. Buffer the dependent pictures and five from the next GOP.
    const queue = frames.slice(1, gop + 5);
    const bytes = queue.reduce((n, frame) => n + frame.payload.length, 0);
    function repair() {
        const session = {videoQueue: queue.slice(), videoQueueBytes: bytes, droppedVideo: 0};
        relay.repairVideoQueue(session);
        return session;
    }
    const result = repair();
    assert.equal(result.needKeyframe, false);
    assert.equal(result.droppedVideo, gop - 1);
    assert.deepEqual(result.videoQueue, frames.slice(gop, gop + 5));
    const retained = result.videoQueue.concat(frames.slice(gop + 5));
    verify(Buffer.concat(mux(retained)), frames.length - gop, fps);
    return {queueBytes: bytes, recoveredFrames: retained.length, ...measure(repair)};
}

function benchmark(fps, mbps, count, gop) {
    const config = {width: 1920, height: 1080, fps, bitrate: mbps * 1e6, cbr: true};
    const start = performance.now();
    const clip = run('ffmpeg', ['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=' + fps,
        '-frames:v', String(count), '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
        '-threads:v', '4', '-b:v', String(config.bitrate), '-x264-params', 'aud=1:scenecut=0',
        '-g', String(gop), '-f', 'h264', 'pipe:1']);
    const sourceFps = count * 1000 / (performance.now() - start);

    // The generated x264 stream starts each access unit with a delimiter.
    const delimiter = Buffer.from([0, 0, 0, 1, 9]);
    const offsets = [];
    for (let i = clip.indexOf(delimiter); i >= 0; i = clip.indexOf(delimiter, i + delimiter.length)) {
        offsets.push(i);
    }
    assert.equal(offsets.length, count, 'Unexpected H.264 access unit count');
    assert.equal(offsets[0], 0);
    const frames = offsets.map((offset, i) => ({
        payload: clip.subarray(offset, offsets[i + 1]), pts: Math.round(i * 1e6 / fps)
    }));
    const ts = Buffer.concat(mux(frames));
    verify(ts, count, fps);
    const muxTime = measure(() => mux(frames));
    const repairTime = recovery(frames, gop, fps);

    // Pin the same relay thread profile across machines for comparison.
    const threads = relay.relayThreadBudget('libx264', 9);
    const args = [...threads.input, '-f', 'mpegts', '-i', 'pipe:0', '-map', '0:v:0',
        '-fps_mode', 'passthrough', '-c:v', 'libx264', ...threads.output,
        ...relay.relayVideoArgs({name: 'libx264'}, config), ...relay.relayRateControl('libx264', config),
        '-pix_fmt', 'yuv420p', '-f', 'mpegts', 'pipe:1'];
    const before = performance.now();
    const output = run('ffmpeg', args, ts);
    const transcodeFps = count * 1000 / (performance.now() - before);
    const videoBytes = verify(output, count, fps);
    console.log(JSON.stringify({fps, targetMbps: mbps, frames: count, sourceBytes: clip.length,
        sourceFps: +sourceFps.toFixed(1), muxClip: muxTime, recovery: repairTime,
        transcodeFps: +transcodeFps.toFixed(1), outputMbps: +(videoBytes * 8 * fps / count / 1e6).toFixed(2)}));
}

const mode = process.argv[2];
if (process.argv.length > 3 || (mode && !['--baseline', '--high'].includes(mode))) {
    throw Error('Usage: node relay_benchmark.js [--baseline | --high]');
}
if (mode === '--baseline') {
    for (const fps of [60, 120]) benchmark(fps, 12, 240, fps);
} else {
    benchmark(120, mode === '--high' ? 48 : 12, 120, 80);
}
