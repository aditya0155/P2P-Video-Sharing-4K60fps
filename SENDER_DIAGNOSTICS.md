# Compare Studio sender diagnostics locally

Use Python 3.9 or newer. The analyzer reads up to two local CSV files and
prints numeric summaries in input order. It uses the standard library and
does not upload, save or send the report.

1. Use a repeatable moving test pattern. Start at 60 FPS. Repeat at 120 or
   240 FPS only if your display, source and sender support that rate. Keep
   the sender mode, motion, resolution, bitrate, sound and FPS fixed within
   each pair.
2. During smooth playback, allow at least 15 seconds to settle. Open
   **Sender diagnostics → Copy diagnostic summary** before stopping. Paste
   the entire CSV including its header into a plain UTF-8 file called
   `smooth.csv`. Repeat during a stutter and save `stutter.csv`. Each copy
   holds at most 15 samples from the last 15 seconds. Keep the files separate.
3. From the project folder run `python analyze_sender.py smooth.csv stutter.csv`.
   Run 1 is the smooth reference. Run 2 is the stutter. A single file also works.
   Use `python -m unittest test_analyze_sender` to check synthetic examples.

## Read the two summaries

- Compare the same fields in both runs. FPS values are observed rates. Bps
  fields are **bits per second**. Ms fields are milliseconds. Ranges show
  minimum, median and maximum across available rows, with coverage in parentheses.
  Blanks can mean unsupported or no pending or completed upload. A measured
  zero is shown as zero. Counter changes exclude earlier session totals.
- **Browser** — Low source FPS can also mean little motion. If submissions
  exceed output while both in-flight frames and output age rise, investigate
  encoding pressure. Check deadline skips separately. Output age includes
  scheduling delay. Compare requested and target bitrates for adaptation.
- **Windows** — Parsed FPS counts complete H.264 pictures read from FFmpeg.
  Capture and encoding cannot be separated here. Acknowledged FPS can spike
  after a pause. Look for growth in queued frames and pending upload age
  together. Last acknowledgement age measures elapsed time since success.
  Maximum acknowledgement time covers completed batches only.
- **Both** — A growing queue alongside a growing pending age suggests upload
  backlog. Consecutive source or parsed readings below 90% of target flag
  low delivery. These observations can coexist and cannot identify faulty
  hardware or distinguish network delay from relay delays.

The tool keeps the last strictly increasing uptime sequence and excludes
samples below three seconds of uptime. It needs at least three remaining
samples spanning 1.5 seconds at one known target to flag patterns. A missing
or decreasing total makes its delta unavailable. For sparse or inconclusive
runs, repeat the same motion and copy closer to the stutter.
