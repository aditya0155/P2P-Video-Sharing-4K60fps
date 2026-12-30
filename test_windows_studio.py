"""Windows Studio protocol checks with no capture or external connections."""
from io import BytesIO
import json
import struct
import threading
import unittest
from unittest.mock import patch

from windows_studio import AUD, PCM_SIZE, RATES, Relay, Speakers, StudioProgress, VideoClock, access_units, broadcast, encoder_command, packet


class WindowsStudioTests(unittest.TestCase):
    def test_split_and_coalesced_access_units(self):
        frames = [AUD + b'\x10\0\0\1\x65' + bytes([n]) * 500 for n in range(1, 5)]
        for size in (1, 2, 3, 5, 109, 8192):
            class Pipe(BytesIO):
                def read1(self, requested):
                    return self.read(min(requested, size))
            self.assertEqual(list(access_units(Pipe(b''.join(frames)))), frames)

    def test_gpu_graph_does_not_copy_to_cpu(self):
        with patch('windows_studio.os.getenv', return_value='ffmpeg'):
            for fps in RATES:
                args = encoder_command(1920, 1080, 12000000, 1, fps)
                graph = args[args.index('-filter_complex') + 1]
                self.assertIn(f'max_framerate={fps}:', graph)
                self.assertNotIn('hwdownload', graph)
                self.assertEqual(args[args.index('-g') + 1], str(fps))
                self.assertEqual(',fps=' in graph, fps <= 60)
                self.assertEqual(args[args.index('-bf') + 1], '0')
                self.assertEqual(args[args.index('-delay') + 1], '4' if fps > 60 else '0')
                self.assertEqual(args[args.index('-forced-idr') + 1], '1')
                self.assertIn('-force_key_frames', args)

    def test_clock_absorbs_bursts_and_recovers_after_a_pause(self):
        clock = VideoClock(60)
        stamps = [clock.stamp(i // 12 * 200000) for i in range(121)]
        self.assertEqual(stamps, [i * 1000000 // 60 + 1 for i in range(121)])
        self.assertGreater(clock.stamp(5000000), 4300000)
        clock = VideoClock(240)
        stamps = [clock.stamp(i // 2 * 16000) for i in range(1000)]
        self.assertTrue(all(a < b for a, b in zip(stamps, stamps[1:])))
        self.assertLess(abs(stamps[-1] - 499 * 16000), 4200)
        clock = VideoClock(240)
        stamps = [clock.stamp((n // 4) * 1000000 // 60) for n in range(240)]
        self.assertEqual(stamps, [n * 1000000 // 240 + 1 for n in range(240)])

    def test_pcm_uses_whole_stereo_blocks_and_pads_silence(self):
        speakers = Speakers()
        speakers.stream = type('Stream', (), {'is_active': lambda self: True})()
        speakers.data.extend(b'\xff' * (PCM_SIZE + 4))
        self.assertEqual(speakers.take(first=True), b'\xff' * PCM_SIZE)
        out = packet(2, 10001, speakers.take())
        self.assertEqual(struct.unpack('>BIQ', out[:13]), (2, 1920, 10001))
        self.assertEqual(out[13:], b'\xff' * 4 + bytes(PCM_SIZE - 4))

    def test_upload_ack_retry_does_not_advance_sequence_twice(self):
        relay = Relay('https://example.org')
        relay.session = {'ingestUrl': '/stream-api/studio/ingest/1?token=test'}
        ack = json.loads('{"batch":0,"frames":2,"droppedVideo":1}')
        with patch.object(relay, 'request', side_effect=[ConnectionError(), ack]) as post:
            relay.send(b'frames', 2, threading.Event())
            self.assertEqual(post.call_args_list[0], post.call_args_list[1])
            self.assertEqual(relay.batch, 1)
            self.assertEqual(relay.dropped, 1)
            self.assertEqual(relay.retries, 1)

    def test_output_during_blocked_upload(self):
        stop, sending, parsed = threading.Event(), threading.Event(), threading.Event()
        frame = AUD + b'abc'
        events, batches = [], []
        now = 1_000_000_000

        def chunks():
            yield frame + AUD
            self.assertTrue(sending.wait(3))
            yield b'abc' + frame + AUD
            parsed.set()
            self.assertTrue(stop.wait(3))
            yield b''

        pipe = chunks()

        def send(batch, count, signal):
            nonlocal now
            batches.append(bytes(batch))
            relay.batch += 1
            if relay.batch == 1:
                # Two more complete pictures arrive during the first POST.
                sending.set()
                self.assertTrue(parsed.wait(3))
                now += 1_500_000_000
            else:
                now += 1_000_000_000

        def emit(event):
            if event['type'] == 'stats':
                events.append(event)
                if len(events) == 2:
                    stop.set()

        with patch('windows_studio.Relay') as factory, patch('windows_studio.time') as clock, \
                patch('windows_studio.subprocess') as process:
            relay = factory.return_value
            relay.batch = relay.retries = 0
            relay.dropped = None
            relay.session = {'videoEncoder': 'copy'}
            relay.send.side_effect = send
            process.Popen.return_value.stdout.read1.side_effect = lambda size: next(pipe)
            clock.monotonic_ns.side_effect = lambda: now
            clock.monotonic.side_effect = lambda: now / 1e9
            broadcast('mock', 1080, 12, 0, False, stop, lambda line: None, 120,
                      command=['fixture'], telemetry=emit)

        first, second = events
        self.assertEqual((first['parsedFps'], first['fps'], first['queued']), (2, 0.7, 2))
        self.assertEqual((second['parsedFps'], second['fps'], second['queued']), (0, 2, 0))
        self.assertIsNone(first['maxPtsGapMs'])
        self.assertIsNone(first['relayDroppedTotal'])
        self.assertEqual((first['maxAckMs'], second['maxAckMs']), (1500, 1000))
        self.assertEqual((first['maxQueueWaitMs'], second['maxQueueWaitMs']), (0, 1500))
        self.assertEqual((second['uptimeMs'], second['intervalMs']), (2500, 1000))
        self.assertEqual(second['maxPtsGapMs'], 8.3)
        self.assertEqual(batches, [packet(1, 1, frame), packet(1, 8334, frame) + packet(1, 16001, frame)])

    def test_dialog_samples_pending_upload_and_counts_each_ack_once(self):
        for cancel in (False, True):
            with self.subTest(cancel=cancel):
                self._poll_held_upload(cancel)

    def _poll_held_upload(self, cancel):
        stop, sending, parsed = threading.Event(), threading.Event(), threading.Event()
        release, second = threading.Event(), threading.Event()
        progress = StudioProgress()
        events, errors = [], []
        now = 1_000_000_000
        frame = AUD + b'abc'
        first_batch = packet(1, 1, frame) + packet(2, 1, bytes(PCM_SIZE))

        def chunks():
            yield frame + AUD
            self.assertTrue(sending.wait(3))
            yield b'abc' + frame + AUD
            parsed.set()
            self.assertTrue(stop.wait(3))
            yield b''

        pipe = chunks()

        def send(batch, count, signal):
            if relay.batch == 0:
                self.assertEqual(count, 2)
                self.assertEqual(batch, first_batch)
                sending.set()
                self.assertTrue(release.wait(3))
                if not signal.is_set():
                    relay.batch = 1
                    relay.dropped = 0
            else:
                second.set()
                self.assertTrue(signal.wait(3))

        def worker():
            try:
                broadcast('mock', 1080, 12, 0, True, stop, lambda line: None, 120,
                          command=['fixture'], telemetry=events.append, progress=progress)
            except Exception as error:
                errors.append(error)

        with patch('windows_studio.Relay') as factory, patch('windows_studio.time') as clock, \
                patch('windows_studio.subprocess') as process, patch('windows_studio.Speakers') as audio:
            audio.return_value.open.return_value = 'mock'
            audio.return_value.take.return_value = bytes(PCM_SIZE)
            relay = factory.return_value
            relay.batch = relay.retries = 0
            relay.dropped = None
            relay.session = {'videoEncoder': 'copy'}
            relay.send.side_effect = send
            process.Popen.return_value.stdout.read1.side_effect = lambda size: next(pipe)
            clock.monotonic_ns.side_effect = lambda: now
            clock.monotonic.side_effect = lambda: now / 1e9
            thread = threading.Thread(target=worker)
            self.assertIsNone(progress.sample())
            thread.start()
            try:
                self.assertTrue(parsed.wait(3))
                for index in (1, 2):
                    now += 1_000_000_000
                    row = progress.sample()
                    self.assertEqual(row['parsedFps'], 3 if index == 1 else 0)
                    self.assertEqual((row['queued'], row['pendingFrames']), (2, 1))
                    self.assertEqual((row['fps'], row['bitrate'], row['acknowledgedFrames']), (0, 0, 0))
                    self.assertEqual(row['pendingAckMs'], index * 1000)
                    for key in ('lastAckAgeMs', 'maxAckMs', 'relayDroppedTotal'):
                        self.assertIsNone(row[key])
                    self.assertIsNone(progress.sample())
                    self.assertEqual(events, [])
                if not cancel:
                    release.set()
                    self.assertTrue(second.wait(3))
                    now += 1_000_000_000
                    row = progress.sample()
                    self.assertEqual((row['fps'], row['acknowledgedFrames'], row['pendingFrames']), (1, 1, 2))
                    self.assertEqual(row['bitrate'], len(first_batch) * 8)
                    self.assertEqual((row['maxAckMs'], row['lastAckAgeMs']), (2000, 1000))
                    self.assertEqual(row['relayDroppedTotal'], 0)
                    now += 1_000_000_000
                    row = progress.sample()
                    self.assertEqual((row['fps'], row['bitrate'], row['acknowledgedFrames']), (0, 0, 0))
                    self.assertEqual((row['lastAckAgeMs'], row['pendingAckMs']), (2000, 2000))
                    self.assertIsNone(row['maxAckMs'])
            finally:
                stop.set()
                release.set()
                thread.join(3)
            self.assertFalse(thread.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual([event['type'] for event in events], [] if cancel else ['live', 'level'])
            audio.return_value.close.assert_called_once()
            relay.close.assert_called_once()
            process.Popen.return_value.stdout.close.assert_called_once()
            now += 1_000_000_000
            self.assertIsNone(progress.sample())
            self.assertIsNone(progress.queue)

    def test_remote_destination_must_be_https(self):
        for address in ('http://example.org', 'https://example.org/path', 'https://name@example.org'):
            with self.assertRaises(ValueError):
                Relay(address)


if __name__ == '__main__':
    unittest.main()
