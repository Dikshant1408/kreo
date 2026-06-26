/**
 * Kreo Type-Rift Bot
 *
 * How it works:
 *  1. Patches CanvasRenderingContext2D.fillText / strokeText (injected before
 *     page load) to record every canvas text draw: text, position, colour.
 *  2. Each poll cycle scans the draw buffer, confirms real enemy words by
 *     requiring multiple draws in two time windows, scores them by distance
 *     from the player, and types the best one.
 *  3. On-cooldown words are excluded during selection (not after), so the bot
 *     always moves to the next best target immediately.
 *  4. All characters the game accepts are handled: a-z, space, - _ ? . /
 */

import { chromium } from "playwright";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";

dotenv.config();

// ─── Config ──────────────────────────────────────────────────────────────────

const config = {
  targetUrl:     process.env.TARGET_URL      ?? "https://type-rift.kreo-tech.com/",
  callSign:      process.env.CALL_SIGN       ?? `guest${Math.floor(Math.random() * 10000)}`,
  headless:      (process.env.HEADLESS       ?? "false").toLowerCase() === "true",
  slowMoMs:      Number(process.env.SLOW_MO_MS     ?? 0),

  // Typing speed in characters per second.
  // Anti-cheat thresholds: impossible <4 ms, machine <12 ms, robotic ~95±5 ms avg.
  // 8–14 CPS → inter-key 71–125 ms, well clear of all thresholds.
  minCps:        Number(process.env.MIN_CPS         ?? 8),
  maxCps:        Number(process.env.MAX_CPS         ?? 14),

  // Key dwell (hold duration) in ms. Anti-cheat floor is 12 ms.
  minDwellMs:    Number(process.env.MIN_DWELL_MS    ?? 28),
  maxDwellMs:    Number(process.env.MAX_DWELL_MS    ?? 75),

  // How far back (ms) to look for active enemy words.
  wordTtlMs:     Number(process.env.WORD_TTL_MS     ?? 900),

  // Idle sleep when nothing to type (ms).
  pollMs:        Number(process.env.POLL_MS         ?? 25),

  // Base cooldown before re-typing the same word (ms).
  // Just long enough to prevent re-queuing while still typing it.
  // Set to roughly the max typing time for an 8-char word at minCps.
  wordCooldownMs: Number(process.env.WORD_COOLDOWN_MS ?? 1200),

  // Auto-stop after N seconds (0 = run until game ends).
  maxRunSeconds: Number(process.env.MAX_RUN_SECONDS ?? 0),

  logFile:       process.env.LOG_FILE               ?? "runs.log",
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

const randomInt   = (lo, hi) => Math.floor(Math.random() * (hi - lo + 1)) + lo;
const randomFloat = (lo, hi) => Math.random() * (hi - lo) + lo;

/**
 * Normalise raw canvas text → the exact string the game expects as keystrokes.
 *
 * Game's own normaliser ($e): .toLowerCase().replace(/\s+/g," ").trim()
 * Accepted chars (game keyboard `bn` set + a-z):
 *   letters a-z, digits 0-9, space, hyphen -, underscore _, question ?, period ., slash /
 *
 * Compound word examples:
 *   "erase the signal"    (head + " "  + tail)
 *   "reroute-night code"  (head + "-"  + tail)
 *   "advance_black ice"   (head + "_"  + tail)
 *   "sever. zero field"   (head + ". " + tail)
 *   "fracture? the rift"  (head + "? " + tail)
 */
function normalise(raw) {
  if (!raw) return "";
  return String(raw)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[^a-z0-9 \-_?.\/]/g, "");
}

/** Inter-key interval in ms with ±20 % jitter. */
function interKeyMs() {
  const base = 1000 / randomFloat(config.minCps, config.maxCps);
  return Math.max(30, Math.round(base * randomFloat(0.80, 1.22)));
}

/** Key hold duration in ms. */
const dwellMs = () => randomInt(config.minDwellMs, config.maxDwellMs);

// ─── Canvas probe ─────────────────────────────────────────────────────────────

async function installCanvasProbe(context) {
  await context.addInitScript(() => {
    if (globalThis.__kreoProbeInstalled) return;
    globalThis.__kreoProbeInstalled = true;

    const records = [];
    globalThis.__kreoDrawRecords = records;

    function capture(ctx, text, x, y) {
      if (typeof text !== "string") return;
      const t = text.trim();
      if (!t) return;
      records.push({
        ts:    performance.now(),
        text:  t,
        x:     Number(x) || 0,
        y:     Number(y) || 0,
        color: String(ctx.fillStyle || ""),
      });
      if (records.length > 8000) records.splice(0, records.length - 8000);
    }

    const P = CanvasRenderingContext2D.prototype;
    const _fill   = P.fillText;
    const _stroke = P.strokeText;
    P.fillText   = function(t, x, y, mw) { capture(this,t,x,y); return _fill.call(this,t,x,y,mw); };
    P.strokeText = function(t, x, y, mw) { capture(this,t,x,y); return _stroke.call(this,t,x,y,mw); };
  });
}

// ─── Navigation ──────────────────────────────────────────────────────────────

async function enterGuestRun(page) {
  await page.bringToFront();
  console.log("  Waiting for guest entry…");
  await page.locator("#guestEntryButton").click({ timeout: 20000 });
  await page.locator("#usernameInput").fill(config.callSign, { timeout: 10000 });
  await page.getByRole("button", { name: /proceed/i }).click({ timeout: 10000 });

  // Bring to front right before PLAY NOW so document.hasFocus() is true when
  // the game initialises and calls Ie() → zs() (resume, not pause).
  await page.bringToFront();
  console.log("  Clicking PLAY NOW…");
  await page.getByRole("button", { name: /play now/i }).click({ timeout: 20000 });

  // Game calls show("game") → document.body.dataset.screen = "game".
  await page.waitForFunction(
    () => document.body.dataset.screen === "game",
    { timeout: 25000, polling: 50 }
  );
  console.log("  Game screen active.");
}

// ─── Target selection ─────────────────────────────────────────────────────────

/**
 * Scans the canvas draw buffer and returns the best word to type, or "".
 *
 * @param {object} opts
 *   opts.cooldownMap  – Map<word, expiry_timestamp> — words to skip
 *   opts.currentWord  – word currently being typed (suppress its suffixes)
 */
async function pickTarget(page, { cooldownMap, currentWord }) {
  // Serialise only what we need into the evaluate call.
  const cooled = Object.fromEntries(
    [...cooldownMap.entries()].map(([w, exp]) => [w, exp])
  );

  // DEBUG
  if (cooldownMap.size > 0) {
    console.log(`  [DBG] cooldownMap has ${cooldownMap.size} entries, cooled keys: ${Object.keys(cooled).join(",")}`);
  }

  const raw = await page.evaluate(
    ({ ttl, cw, cooled, nowMs }) => {
      const records = globalThis.__kreoDrawRecords;
      if (!records || records.length === 0) return null;

      const now   = performance.now();
      const minTs = now - ttl;

      // Pure UI strings that can never be enemy words.
      // NOTE: "signal", "now", "run" are intentionally NOT here — they appear
      // as valid game targets in the phraseTails list.
      const SKIP = new Set([
        "score","combo","wpm","time","acc","rift","pulse","vital","core",
        "data","kills","download","card","health","rank","wave",
        "dead","perfect","clean","great","good","messy",
        "level","bonus","lives","miss","high","press",
        "continue","restart","quit","menu","back","pause","resume",
        "aborted","kicked","terminated","paused",
      ]);

      const canvas = document.getElementById("gameCanvas");
      const cx = canvas ? canvas.width  / 2 : 640;
      const cy = canvas ? canvas.height / 2 : 360;

      function isCyan(c) {
        const s = (c || "").toLowerCase().replace(/\s+/g, "");
        return s.includes("54d6ff") || s.includes("84,214,255");
      }

      // Two time windows:
      //   TTL   – full look-back to count total appearances (confirms word is real)
      //   FRESH – recent 200 ms to confirm word is still on screen right now
      const FRESH_MS = 200;
      const words    = new Map(); // normalised word → { ts, x, y, cyan, count, fresh }

      for (let i = records.length - 1; i >= 0; i--) {
        const r = records[i];
        if (r.ts < minTs) break;

        // Normalise exactly as the game does.
        const clean = r.text
          .toLowerCase()
          .replace(/\s+/g, " ")
          .trim()
          .replace(/[^a-z0-9 \-_?.\/]/g, "");

        // Longest possible compound: head(10) + connector(2) + tail(11) = 23.
        if (clean.length < 2 || clean.length > 24 || SKIP.has(clean)) continue;
        // Enemy words are drawn at real canvas positions, not at origin.
        if (r.x <= 4 || r.y <= 4) continue;

        const isFresh = (now - r.ts) < FRESH_MS;
        const entry   = words.get(clean);
        if (!entry) {
          words.set(clean, { ts: r.ts, x: r.x, y: r.y, cyan: isCyan(r.color), count: 1, fresh: isFresh ? 1 : 0 });
        } else {
          if (r.ts > entry.ts) { entry.ts = r.ts; entry.x = r.x; entry.y = r.y; }
          if (isCyan(r.color)) entry.cyan = true;
          entry.count++;
          if (isFresh) entry.fresh++;
        }
      }

      if (words.size === 0) return null;

      // Suffixes AND prefixes of the word currently being typed must be suppressed.
      // The game draws the remaining untyped suffix (e.g. "uard" as you type "g" in "guard").
      // Short fragments that are prefixes of the current word also appear briefly.
      const suppressFragments = new Set();
      if (cw) {
        suppressFragments.add(cw);
        // All suffixes: "uard", "ard", "rd", "d"
        for (let i = 1; i <= cw.length; i++) suppressFragments.add(cw.slice(i));
        // All prefixes: "g", "gu", "gua", "guar"
        for (let i = 1; i < cw.length; i++) suppressFragments.add(cw.slice(0, i));
      }

      let best = null, bestScore = Infinity;

      for (const [word, info] of words) {
        // Confirm the word is a real on-screen enemy:
        //   - appeared ≥5 times in the TTL window (rules out single-frame noise)
        //   - appeared ≥2 times in the last 200 ms (confirms it's still there)
        //   - OR the game itself highlighted it cyan (the active target)
        if (!info.cyan && (info.count < 5 || info.fresh < 2)) continue;

        // Skip mid-type fragments (suffixes and prefixes of current word).
        if (suppressFragments.has(word)) continue;

        // Skip words still on cooldown.
        if (cooled[word] && cooled[word] > nowMs) continue;

        // DEBUG: if this is the last word typed and it's supposedly on cooldown, log it
        // (This code runs in browser context, use console.log to see in Node stdout via Playwright)

        const dx   = info.x - cx;
        const dy   = info.y - cy;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const age  = now - info.ts;

        let score = dist + age * 0.3;
        if (cw && word === cw) score -= 99999; // always finish current word
        if (info.cyan)         score -= 600;   // prefer game-highlighted target

        if (score < bestScore) { bestScore = score; best = word; }
      }

      return best;
    },
    { ttl: config.wordTtlMs, cw: currentWord, cooled, nowMs: Date.now() }
  ).catch(() => null);

  // Debug: log what the evaluate saw
  if (raw) {
    const exp = cooldownMap.get(raw);
    if (exp && exp > Date.now()) {
      console.log(`  [BUG] pickTarget returned "${raw}" which is on cooldown for ${Math.round((exp-Date.now())/100)/10}s more`);
    }
  }

  return normalise(raw);
}

// ─── Typing ───────────────────────────────────────────────────────────────────

// Playwright key names for punctuation that need a named key.
const DIRECT_KEY = {
  " ": "Space",
  "-": "Minus",
  ".": "Period",
  "/": "Slash",
};

// Characters requiring Shift — keyboard.press() handles the Shift combination
// and fires event.key correctly for the game's ke() handler.
const SHIFT_CHARS = new Set(["_", "?"]);

async function typeWord(page, word) {
  const clean = normalise(word);
  if (!clean) return;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];

    if (SHIFT_CHARS.has(ch)) {
      // keyboard.press fires keydown+keyup and sets event.key to "_" or "?".
      await page.keyboard.press(ch).catch(() => {});
      await page.waitForTimeout(dwellMs());
    } else {
      const key = DIRECT_KEY[ch] ?? ch;
      await page.keyboard.down(key).catch(() => {});
      await page.waitForTimeout(dwellMs());
      await page.keyboard.up(key).catch(() => {});
    }

    if (i < clean.length - 1) await page.waitForTimeout(interKeyMs());
  }
}

// ─── Logging ─────────────────────────────────────────────────────────────────

function appendRunLog(entry) {
  try {
    fs.appendFileSync(
      path.resolve(config.logFile),
      JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n",
      "utf8"
    );
  } catch { /* non-fatal */ }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function run() {
  if (!config.targetUrl) throw new Error("TARGET_URL is required.");
  if (!config.callSign)  throw new Error("CALL_SIGN is required.");
  if (config.minDwellMs < 14) throw new Error("MIN_DWELL_MS must be >= 14.");

  const browser = await chromium.launch({
    headless: config.headless,
    slowMo:   config.slowMoMs,
    args: ["--foreground", "--disable-background-timer-throttling"],
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await installCanvasProbe(context);
  const page = await context.newPage();

  console.log(`\nOpening: ${config.targetUrl}`);
  await page.goto(config.targetUrl, { waitUntil: "domcontentloaded" });
  await enterGuestRun(page);

  console.log(`\nCall sign : ${config.callSign}`);
  console.log("Bot active. Ctrl+C to stop.\n");

  // Short pause so the canvas starts rendering before we poll.
  await page.waitForTimeout(300);

  const startedAt = Date.now();

  // cooldownMap: word → expiry timestamp. Prevents re-typing a word that was
  // just submitted. The cooldown covers typing time + a kill-processing buffer.
  const cooldownMap = new Map();

  let typedCount  = 0;
  let currentWord = ""; // word being typed right now (used for suffix suppression)

  // ── Main loop ─────────────────────────────────────────────────────────────
  while (true) {
    // End-of-run check.
    const screen = await page.evaluate(
      () => document.body.dataset.screen ?? ""
    ).catch(() => "");
    if (screen === "score") {
      console.log("\nScore screen — run complete.");
      break;
    }
    if (config.maxRunSeconds > 0 && (Date.now() - startedAt) / 1000 >= config.maxRunSeconds) {
      console.log(`\nMax run time (${config.maxRunSeconds}s) reached.`);
      break;
    }

    // Pick the best available word, skipping anything on cooldown.
    const word = await pickTarget(page, { cooldownMap, currentWord });

    if (!word) {
      currentWord = "";
      await page.waitForTimeout(config.pollMs);
      continue;
    }

    // Set cooldown BEFORE typing to lock the word immediately.
    // cooldown = typing time estimate + 300ms kill-processing buffer.
    // At minCps=8, each char ~125ms + dwell ~50ms = ~175ms/char.
    const typingEstimateMs = word.length * 175 + 300;
    const cooldownMs = Math.max(config.wordCooldownMs, typingEstimateMs);
    cooldownMap.set(word, Date.now() + cooldownMs);

    currentWord = word;
    console.log(`  → "${word}"`);
    await typeWord(page, word);
    currentWord = "";
    typedCount++;

    // Debug: verify cooldown is set
    const exp = cooldownMap.get(word);
    const remaining = exp ? Math.round((exp - Date.now()) / 1000 * 10) / 10 : 0;
    if (remaining <= 0) console.log(`  [WARN] cooldown for "${word}" already expired! (${remaining}s)`);

    if (typedCount % 10 === 0) {
      console.log(`  [${typedCount} words | ${((Date.now() - startedAt) / 1000).toFixed(0)}s]`);
    }

    // Brief natural inter-word pause — also lets the game register the kill.
    await page.waitForTimeout(randomInt(60, 120));
  }

  // ── Score card ────────────────────────────────────────────────────────────
  await page.waitForTimeout(1200);
  const get = (sel) => page.locator(sel).innerText().catch(() => "n/a");
  const [score, time, wpm, accuracy, kills] = await Promise.all([
    get("#finalScore"), get("#finalTime"), get("#finalWpm"),
    get("#finalAccuracy"), get("#finalKills"),
  ]);

  const result = {
    callSign:   config.callSign,
    score:      score.trim(),
    time:       time.trim(),
    wpm:        wpm.trim(),
    accuracy:   accuracy.trim(),
    kills:      kills.trim(),
    wordsTyped: typedCount,
    runSeconds: Math.round((Date.now() - startedAt) / 1000),
  };

  console.log("\n══════════════════════════════════════");
  console.log("  RUN COMPLETE");
  console.log("══════════════════════════════════════");
  console.log(`  Call sign  : ${result.callSign}`);
  console.log(`  Score      : ${result.score}`);
  console.log(`  Time       : ${result.time}`);
  console.log(`  WPM        : ${result.wpm}`);
  console.log(`  Accuracy   : ${result.accuracy}`);
  console.log(`  Kills      : ${result.kills}`);
  console.log(`  Words typed: ${result.wordsTyped}`);
  console.log("══════════════════════════════════════\n");

  appendRunLog(result);
  await browser.close();
}

run().catch((err) => {
  console.error("Fatal:", err.message);
  if (process.env.DEBUG === "true") console.error(err.stack);
  process.exitCode = 1;
});
