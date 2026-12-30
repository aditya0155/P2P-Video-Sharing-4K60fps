"""Offline Studio diagnostics. Run python analyze_sender.py smooth.csv [stutter.csv]."""
import csv
from io import StringIO
from math import isfinite
from pathlib import Path
from statistics import median
import sys

COMMON = "targetFps sourceFps submittedFps pendingAckMs requestedBps".split()
BROWSER = ("encodedFps smoothedOutputAgeMs inFlight encoderQueue heldFrames queuedBytes "
           "uploadBps targetBps lastBitrateChangeMs").split()
WINDOWS = ("parsedFps acknowledgedFps acknowledgedFrames pendingFrames queuedFrames "
           "lastAckAgeMs maxAckMs maxQueueWaitMs maxPtsGapMs acknowledgedBps intervalMs").split()
TOTALS = ["retriesTotal", "relayDroppedTotal"]
BROWSER_TOTALS = ("captureSkippedTotal deadlineSkippedTotal encoderSkippedTotal uploadSkippedTotal "
                  "browserDroppedTotal unchangedTotal restartsTotal bitrateChangesTotal").split()


def parse(text):
    reader = csv.reader(StringIO(text.lstrip('\ufeff')), strict=True)
    header = next(reader, [])
    native = 'acknowledgedFps' in header
    if (native == ('encodedFps' in header) or len(set(header)) != len(header)
            or not {'uptimeMs', 'targetFps'}.issubset(header)):
        raise ValueError('Expected one Studio CSV header')
    fields = COMMON + (WINDOWS if native else BROWSER)
    totals = TOTALS if native else TOTALS + BROWSER_TOTALS
    allowed = set(fields + totals + ['uptimeMs'])
    rows = []
    for cells in reader:
        if not cells:
            continue
        if len(cells) != len(header) or len(rows) >= 15:
            raise ValueError('Expected a single Studio export')
        row = {}
        for key, cell in zip(header, cells):
            if key not in allowed or not cell.strip():
                continue
            value = float(cell)
            if not isfinite(value) or value < 0 or (key in totals and not value.is_integer()):
                raise ValueError('Invalid measurement')
            row[key] = value
        rows.append(row)
    if not rows:
        raise ValueError('Empty export')
    return native, fields, totals, rows


def evidence(rows, native, deltas):
    """Conservative observations only. Bursty acknowledgement FPS alone is inconclusive."""
    targets = {r.get('targetFps') for r in rows}
    if (len(rows) < 3 or rows[-1]['uptimeMs'] - rows[0]['uptimeMs'] < 1500
            or len(targets) != 1 or not rows[0].get('targetFps')):
        return ['Insufficient evidence. Need three timed samples spanning 1.5 s at one known target.']

    notes = []
    for key, label in [('captureSkippedTotal', 'Capture skips'), ('deadlineSkippedTotal', 'Missed deadlines'),
                       ('encoderSkippedTotal', 'Encoder skips'), ('uploadSkippedTotal', 'Upload skips'),
                       ('relayDroppedTotal', 'Relay drops')]:
        if deltas.get(key):
            notes.append(f'{label} increased by {deltas[key]}.')

    stage = 'parsedFps' if native else 'sourceFps'
    queue = 'queuedFrames' if native else 'queuedBytes'
    pairs = list(zip(rows, rows[1:]))
    if any(all(stage in r and r[stage] < 0.9 * r['targetFps'] for r in pair) for pair in pairs):
        label = 'FFmpeg output read by helper' if native else 'Source delivery'
        notes.append(f'{label} below 90% of target in consecutive samples.')
    if not native and any(all(k in r for r in (a, b) for k in ('inFlight', 'smoothedOutputAgeMs'))
                          and b['inFlight'] > a['inFlight']
                          and b['smoothedOutputAgeMs'] > a['smoothedOutputAgeMs']
                          and 'submittedFps' in b and 'encodedFps' in b
                          and b['submittedFps'] > b['encodedFps'] for a, b in pairs):
        notes.append('Encoder backlog grew while output trailed submissions.')
    if any(all(k in r for r in (a, b) for k in (queue, 'pendingAckMs'))
           and b[queue] > a[queue] and b['pendingAckMs'] > a['pendingAckMs'] for a, b in pairs):
        notes.append('Upload backlog grew alongside pending acknowledgement age.')
    return notes or ['Insufficient evidence to isolate a stage. Compare with a matched run.']


def analyze(text):
    native, fields, totals, rows = parse(text)
    lines = ['Windows native' if native else 'Browser']
    # Keep the latest uninterrupted time sequence. Never bridge a restart or unknown time.
    start = 0
    for i, row in enumerate(rows):
        if 'uptimeMs' not in row:
            start = i + 1
            lines.append(f'Sample {i + 1} missing uptime. Earlier comparisons discarded.')
        elif i and row['uptimeMs'] <= rows[i - 1].get('uptimeMs', -1):
            start = i
            lines.append(f'Time reset or duplicate at sample {i + 1}. Starting a new window.')
    timed = rows[start:]
    steady = [r for r in timed if r['uptimeMs'] >= 3000]
    lines.append(f'Samples used {len(steady)} | startup excluded (<3 s) {len(timed) - len(steady)} | '
                 f'earlier or untimed excluded {start}')
    if not steady:
        return '\n'.join(lines + ['Insufficient evidence. Copy again after startup.'])

    lines.append(f"Uptime {steady[0]['uptimeMs'] / 1000:g} to {steady[-1]['uptimeMs'] / 1000:g} s")
    lines.append('Minimum / median / maximum (observed samples)')
    for key in fields:
        values = [r[key] for r in steady if key in r]
        summary = (f'{min(values):g} / {median(values):g} / {max(values):g} ({len(values)}/{len(steady)})'
                   if values else 'unavailable')
        lines.append(f'  {key}  {summary}')

    lines.append('Counter changes from first to last included sample')
    deltas = {}
    for key in totals:
        values = [int(r[key]) for r in steady if key in r]
        if any(b < a for a, b in zip(values, values[1:])):
            result = 'reset detected, delta unavailable'
        elif len(values) != len(steady) or len(values) < 2:
            result = f'unavailable ({len(values)}/{len(steady)} observed)'
        else:
            deltas[key] = values[-1] - values[0]
            result = f'+{deltas[key]}'
        lines.append(f'  {key}  {result}')
    lines.append('Observations')
    lines.extend('  ' + note for note in evidence(steady, native, deltas))
    if native:
        lines.append('  FFmpeg output cannot separate raw capture from encoding.')
    return '\n'.join(lines)


def main(paths):
    if not 1 <= len(paths) <= 2:
        print('Usage: python analyze_sender.py smooth.csv [stutter.csv]', file=sys.stderr)
        return 2
    for index, path in enumerate(paths, 1):
        try:
            with Path(path).open('rb') as stream:
                data = stream.read(65537)
            if len(data) > 65536:
                raise ValueError('Oversized export')
            print(f'Run {index}\n{analyze(data.decode("utf-8-sig"))}\n')
        except (OSError, ValueError, csv.Error):
            # Never echo paths, unrecognized headers or raw cell values.
            print(f'Run {index} could not be read. Use one original numeric Studio CSV per file.',
                  file=sys.stderr)
            return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
