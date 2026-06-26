# Kreo Type-Rift Bot

Automated Playwright bot for [type-rift.kreo-tech.com](https://type-rift.kreo-tech.com/).

The game renders everything — including enemy words — on a `<canvas>` element.
This bot patches `CanvasRenderingContext2D.fillText` / `strokeText` to intercept
every text draw call, analyses which words are active enemy targets, and types
them at human-paced speeds with realistic keystroke timing.

> **Use this only if automation is permitted by the challenge rules.**

---

## Quick start

```bash
# 1. Install dependencies (first time only)
npm install

# 2. Copy the example env and tune if desired
copy .env.example .env

# 3. Run
npm start
```

---

## How it works

1. **Canvas probe** — injected before page load, wraps `fillText`/`strokeText`
   to record every draw call: text content, position, font, and fill colour.

2. **Target detection** — each poll cycle inspects the recent draw buffer:
   - Words drawn in **cyan** (`#54d6ff`) are the already-typed prefix of the
     current target (the game highlights the typed portion in cyan).
   - Words filtered by position and recency are ranked by *threat score*
     (distance from player + small age penalty).
   - The bot prefers to finish a word it already started before switching.

3. **Human-paced typing** — each key fires a proper `keydown` + `keyup` pair
   with configurable dwell time and randomised inter-key gaps to stay clear of
   the game's anti-cheat timing thresholds.

4. **Run logging** — results are appended as JSON lines to `runs.log`.

---

## Configuration (`.env`)

| Variable | Default | Description |
|---|---|---|
| `TARGET_URL` | game URL | URL to open |
| `CALL_SIGN` | `bottest` | Guest name shown in-game |
| `HEADLESS` | `false` | Hide the browser window |
| `SLOW_MO_MS` | `0` | Extra delay between Playwright actions (debug) |
| `MIN_CPS` | `7` | Minimum typing speed (chars/sec) |
| `MAX_CPS` | `13` | Maximum typing speed (chars/sec) |
| `MIN_DWELL_MS` | `28` | Minimum key-hold duration (ms) |
| `MAX_DWELL_MS` | `80` | Maximum key-hold duration (ms) |
| `FRAME_WINDOW_MS` | `200` | Look-back window for "current frame" draws (ms) |
| `WORD_TTL_MS` | `1000` | How long a word stays in the candidate pool (ms) |
| `POLL_MS` | `20` | Idle sleep when no target visible (ms) |
| `WORD_COOLDOWN_MS` | `500` | Minimum ms before re-queuing the same word |
| `MAX_RUN_SECONDS` | `0` | Auto-stop after N seconds (0 = no limit) |
| `LOG_FILE` | `runs.log` | Path for run history (JSON lines) |
| `DEBUG` | `false` | Print full stack traces on errors |

### Tuning tips

- **Too many misses / wrong words** — lower `FRAME_WINDOW_MS` (e.g. 150) so
  only the freshest draws are considered.
- **Bot skips valid words** — raise `WORD_TTL_MS` (e.g. 1200) to keep words
  in the pool longer.
- **Typing speed** — `MIN_CPS`/`MAX_CPS` of 7–13 is the sweet spot: fast
  enough to clear enemies, varied enough to avoid robotic-pattern detection.
- **Key dwell** — keep `MIN_DWELL_MS` ≥ 20 ms; the game flags dwell < 12 ms
  as machine-like.

---

## Utilities

### Canvas diagnostic tool

Prints the top words drawn by the canvas in a 12-second sample (headless):

```bash
node diagnose-canvas.mjs
```

Useful for verifying the probe captures words correctly after a game update.

---

## Notes

- Detection is heuristic; if the game's rendering changes, tweak the timing
  values in `.env`.
- The bot does not modify game memory or intercept network traffic — it only
  reads what the canvas draws and sends keyboard events.
- Run results are stored locally in `runs.log`; the file is created
  automatically on the first completed run.
