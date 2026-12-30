"""Synthetic fixtures for both Studio CSV formats. No device or network needed."""
import csv
from io import StringIO
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from analyze_sender import analyze


def fixture(*changes, native=False):
    rows = []
    for i, change in enumerate(changes):
        row = dict(uptimeMs=5000 + i * 1000, targetFps=120, relayDroppedTotal=7)
        if native:
            row.update(parsedFps=120, acknowledgedFps=120, queuedFrames=0, pendingAckMs=None)
        else:
            row.update(sourceFps=120, submittedFps=120, encodedFps=120, encoderSkippedTotal=20,
                       uploadSkippedTotal=4, queuedBytes=0, inFlight=1, smoothedOutputAgeMs=12)
        rows.append({**row, **change})
    buf = StringIO()
    out = csv.DictWriter(buf, fieldnames=list(dict.fromkeys(k for row in rows for k in row)))
    out.writeheader()
    out.writerows(rows)
    return buf.getvalue()


class SenderSummaryTests(unittest.TestCase):
    def test_smooth_window_excludes_startup_and_prior_drops(self):
        report = analyze(fixture(dict(uptimeMs=200, encodedFps=9000, relayDroppedTotal=0), {}, {}, {}))
        self.assertIn('startup excluded (<3 s) 1', report)
        self.assertIn('encodedFps  120 / 120 / 120', report)
        self.assertIn('relayDroppedTotal  +0', report)
        self.assertIn('Insufficient evidence', report)

    def test_distinguish_delivery_and_encoder_pressure(self):
        low = analyze(fixture({}, dict(sourceFps=55), dict(sourceFps=60)))
        self.assertIn('Source delivery below', low)
        self.assertNotIn('Encoder backlog', low)
        late = analyze(fixture({}, dict(encodedFps=90, smoothedOutputAgeMs=60, inFlight=6),
                               dict(encoderSkippedTotal=28)))
        self.assertIn('Encoder backlog grew', late)
        self.assertIn('Encoder skips increased by 8', late)
        self.assertNotIn('Upload backlog', late)

    def test_browser_upload_and_partial_ack_age(self):
        report = analyze(fixture({}, dict(queuedBytes=15000, pendingAckMs=220),
                                 dict(queuedBytes=90000, pendingAckMs=1220, uploadSkippedTotal=12)))
        self.assertIn('pendingAckMs  220 / 720 / 1220 (2/3)', report)
        self.assertIn('Upload backlog grew', report)
        self.assertIn('Upload skips increased by 8', report)

    def test_native_pending_then_burst_is_not_capture_failure(self):
        report = analyze(fixture(dict(acknowledgedFps=0, pendingAckMs=800, queuedFrames=90),
                                 dict(acknowledgedFps=0, pendingAckMs=1800, queuedFrames=208),
                                 dict(acknowledgedFps=330, maxAckMs=1890, lastAckAgeMs=0), native=True))
        self.assertIn('acknowledgedFps  0 / 0 / 330', report)
        self.assertIn('sourceFps  unavailable', report)
        self.assertIn('lastAckAgeMs  0 / 0 / 0 (1/3)', report)
        self.assertIn('Upload backlog grew', report)
        self.assertNotIn('Source delivery below', report)
        self.assertIn('cannot separate', report)

    def test_native_low_output_and_missing_queue(self):
        report = analyze(fixture({}, dict(parsedFps=0, queuedFrames=None),
                                 dict(parsedFps=12), native=True))
        self.assertIn('FFmpeg output read by helper below', report)
        self.assertIn('queuedFrames  0 / 0 / 0 (2/3)', report)
        self.assertNotIn('Upload backlog', report)

    def test_missing_and_reset_totals_are_not_deltas(self):
        report = analyze(fixture({}, dict(encoderSkippedTotal=0, uploadSkippedTotal=None),
                                 dict(encoderSkippedTotal=25, uploadSkippedTotal=9)))
        self.assertIn('encoderSkippedTotal  reset detected', report)
        self.assertIn('uploadSkippedTotal  unavailable', report)
        self.assertNotIn('skips increased', report)

    def test_restart_and_untimed_rows_break_the_window(self):
        report = analyze(fixture({}, {}, dict(uptimeMs=200), dict(uptimeMs=None), dict(uptimeMs=4000)))
        self.assertIn('Time reset', report)
        self.assertIn('missing uptime', report)
        self.assertIn('Samples used 1', report)
        self.assertIn('Insufficient evidence', report)

    def test_startup_short_and_changed_target_are_inconclusive(self):
        for text in [fixture(dict(uptimeMs=1000)), fixture({}, {}),
                     fixture({}, dict(targetFps=60), {}), fixture({}, {}, dict(uptimeMs=6200))]:
            self.assertIn('Insufficient evidence', analyze(text))

    def test_cli_compares_by_order_without_echoing_unknown_fields_or_paths(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'fixture-name.csv'
            path.write_text(fixture(dict(extra='fixture-value'), {}, {}), encoding='utf-8-sig')
            args = [sys.executable, str(Path(__file__).with_name('analyze_sender.py')), str(path)]
            run = subprocess.run(args + [str(path)], capture_output=True, text=True, check=True)
            self.assertIn('Run 2', run.stdout)
            self.assertNotIn('fixture-', run.stdout + run.stderr)
            path.write_text(fixture(dict(targetFps='fixture-invalid')), encoding='utf-8')
            run = subprocess.run(args, capture_output=True, text=True)
            self.assertNotEqual(run.returncode, 0)
            self.assertNotIn('fixture-', run.stdout + run.stderr)

    def test_malformed_or_oversized_window(self):
        for text in ['', 'uptimeMs,targetFps,encodedFps\n1,2', fixture(dict(encodedFps='nan')),
                     fixture(*([{}] * 16)), fixture(dict(acknowledgedFps=60))]:
            with self.assertRaises(ValueError):
                analyze(text)
