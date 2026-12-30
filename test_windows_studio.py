"""Windows Studio protocol checks with no capture or external connections."""
from io import BytesIO
import json
import struct
import threading
import unittest
from unittest.mock import patch

from windows_studio import AUD, PCM_SIZE, RATES, Relay, Speakers, VideoClock, access_units, encoder_command, packet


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

    def test_remote_destination_must_be_https(self):
        for address in ('http://example.org', 'https://example.org/path', 'https://name@example.org'):
            with self.assertRaises(ValueError):
                Relay(address)


if __name__ == '__main__':
    unittest.main()
