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
import os from "os";

dotenv.config();

// ─── Config ──────────────────────────────────────────────────────────────────

const config = {
  targetUrl:     process.env.TARGET_URL      ?? "https://type-rift.kreo-tech.com/",
  callSign:      process.env.CALL_SIGN       ?? `guest${Math.floor(Math.random() * 10000)}`,
  headless:      (process.env.HEADLESS       ?? "false").toLowerCase() === "true",
  slowMoMs:      Number(process.env.SLOW_MO_MS     ?? 0),
  authMode:      process.env.AUTH_MODE       ?? "guest",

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

  // Typo probability per character (0 = perfect typing, e.g. 0.06 = 6% mistake probability)
  typoRate:      Number(process.env.TYPO_RATE ?? 0),

  logFile:       process.env.LOG_FILE               ?? "runs.log",
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

const randomInt   = (lo, hi) => Math.floor(Math.random() * (hi - lo + 1)) + lo;
const randomFloat = (lo, hi) => Math.random() * (hi - lo) + lo;
const sleep       = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

const LEFT_HAND = new Set("qwerasdfzxcvtgb");
const RIGHT_HAND = new Set("yuiophjklnm");

/** Key hold duration in ms with character-based variance. */
function getDwellMs(ch) {
  let dwell = randomInt(config.minDwellMs, config.maxDwellMs);
  if (ch === " " || ch === "?" || ch === "_") {
    dwell += randomInt(6, 12);
  }
  return dwell;
}

/** Inter-key interval in ms with human hand-alternation and punctuation delays. */
function interKeyMs(prevChar, nextChar) {
  const base = 1000 / randomFloat(config.minCps, config.maxCps);
  let delay = base;

  // Add random jitter
  delay *= randomFloat(0.80, 1.20);

  // Special/connector delays
  if (nextChar === "-" || nextChar === "_" || nextChar === "?" || nextChar === "." || nextChar === "/") {
    delay += randomInt(40, 70);
  } else if (nextChar === " ") {
    delay += randomInt(20, 40);
  } else if (prevChar) {
    const prevLeft = LEFT_HAND.has(prevChar);
    const nextLeft = LEFT_HAND.has(nextChar);
    if (prevLeft === nextLeft) {
      // Same hand transition is slower
      delay += randomInt(12, 28);
    } else {
      // Opposite hand transition is faster
      delay = Math.max(15, delay - randomInt(5, 12));
    }
  }

  return Math.max(14, Math.round(delay));
}

// ─── Canvas probe ─────────────────────────────────────────────────────────────

async function installCanvasProbe(context) {
  await context.addInitScript(() => {
    // Hide webdriver automation indicator
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined
    });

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

async function enterAuthenticatedRun(page) {
  await page.bringToFront();
  console.log("\n  [AUTH] Checking authentication state...");
  
  // Wait to see if already logged in or if we need to sign in
  const isLoggedIn = await page.evaluate(() => {
    const el = document.getElementById("topAuthState");
    return el && el.textContent.trim() === "Ranked";
  });

  if (!isLoggedIn) {
    console.log("  [AUTH] Not authenticated. Waiting for manual Google Sign-In in the browser window...");
    console.log("  Please click 'SIGN IN' and complete your authentication...");
    
    // Wait until topAuthState text is "Ranked" (authenticated mode)
    await page.waitForFunction(() => {
      const el = document.getElementById("topAuthState");
      return el && el.textContent.trim() === "Ranked";
    }, { timeout: 300000, polling: 1000 }); // up to 5 minutes to log in
  }

  console.log("  [AUTH] Authentication confirmed (Ranked)!");
  await sleep(1000); // brief pause for UI state sync

  console.log("  Clicking PLAY NOW…");
  // The play now button for authenticated users is missionPlayButton
  await page.locator("#missionPlayButton").click({ timeout: 20000 });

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

  const nowMs = Date.now();
  // DEBUG
  if (cooldownMap.size > 0) {
    console.log(`  [DBG] pickTarget input: cooled=${JSON.stringify(cooled)} nowMs=${nowMs}`);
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
        //   - must be currently drawing on screen (fresh >= 2) to rule out dead/exploded words
        if (info.fresh < 2) continue;
        //   - appeared ≥3 times in the TTL window (rules out single-frame noise)
        //   - OR the game itself highlighted it cyan (the active target)
        if (!info.cyan && info.count < 3) continue;

        // Skip mid-type fragments (suffixes and prefixes of current word).
        if (suppressFragments.has(word)) continue;

        // Skip words still on cooldown.
        if (cooled[word] && cooled[word] > nowMs) continue;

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
    { ttl: config.wordTtlMs, cw: currentWord, cooled, nowMs }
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

const WRONG_CHARS = "abcdefghijklmnopqrstuvwxyz";
function getWrongChar(correctChar) {
  const filtered = WRONG_CHARS.replace(correctChar, "");
  return filtered[Math.floor(Math.random() * filtered.length)];
}

async function typeWord(page, word) {
  const clean = normalise(word);
  if (!clean) return;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];

    // Typo simulation: inject a mistyped key based on config.typoRate
    // Skip the first character (i > 0) to avoid target-switching issues
    if (i > 0 && config.typoRate > 0 && Math.random() < config.typoRate) {
      const wrong = getWrongChar(ch);
      const wrongKey = DIRECT_KEY[wrong] ?? wrong;
      
      // Press the wrong key
      await page.keyboard.down(wrongKey).catch(() => {});
      await sleep(getDwellMs(wrong));
      await page.keyboard.up(wrongKey).catch(() => {});
      
      // Fast natural human recovery pause
      await sleep(randomInt(10, 25));
    }

    if (SHIFT_CHARS.has(ch)) {
      // keyboard.press fires keydown+keyup and sets event.key to "_" or "?".
      await page.keyboard.press(ch).catch(() => {});
      await sleep(getDwellMs(ch));
    } else {
      const key = DIRECT_KEY[ch] ?? ch;
      await page.keyboard.down(key).catch(() => {});
      await sleep(getDwellMs(ch));
      await page.keyboard.up(key).catch(() => {});
    }

    if (i < clean.length - 1) {
      await sleep(interKeyMs(ch, clean[i + 1]));
    }
  }
}

/** Check if Rift Pulse is ready and activate it if health is below threshold. */
async function checkAndActivatePulse(page) {
  try {
    const pulseStatus = await page.evaluate(() => {
      const readyEl = document.getElementById("pulseReadyText");
      const healthEl = document.getElementById("healthText");
      if (!readyEl || !healthEl) return { ready: false, health: 100 };
      
      const ready = !readyEl.hidden && readyEl.style.display !== "none";
      const healthParts = healthEl.innerText.split("/");
      const health = parseInt(healthParts[0]) || 100;
      return { ready, health };
    });

    if (pulseStatus.ready && pulseStatus.health < 60) {
      console.log(`  [PULSE] Core health at ${pulseStatus.health}/100 - ACTIVATING RIFT PULSE!`);
      await page.keyboard.press("1").catch(() => {});
      await sleep(200); // brief pause to let visual effects settle
      return true;
    }
  } catch {
    // Non-fatal if page context is lost or evaluation fails
  }
  return false;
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

  let browser;
  let context;
  const userDataDir = path.resolve(".chrome-user-data");

  const launchArgs = [
    "--foreground",
    "--disable-background-timer-throttling",
    "--disable-blink-features=AutomationControlled"
  ];

  if (config.authMode === "manual") {
    console.log("  [AUTH] Launching browser with persistent profile...");
    context = await chromium.launchPersistentContext(userDataDir, {
      channel:  "chrome", // Use installed Google Chrome to bypass Google bot checks
      headless: config.headless,
      slowMo:   config.slowMoMs,
      viewport: { width: 1280, height: 720 },
      args:     launchArgs,
    }).catch(async (err) => {
      console.log(`  [WARN] Failed to launch Google Chrome: ${err.message}. Falling back to default Chromium...`);
      return await chromium.launchPersistentContext(userDataDir, {
        headless: config.headless,
        slowMo:   config.slowMoMs,
        viewport: { width: 1280, height: 720 },
        args:     launchArgs,
      });
    });
  } else {
    browser = await chromium.launch({
      headless: config.headless,
      slowMo:   config.slowMoMs,
      args:     launchArgs,
    });
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  }

  await installCanvasProbe(context);
  const page = context.pages().length > 0 ? context.pages()[0] : await context.newPage();

  console.log(`\nOpening: ${config.targetUrl}`);
  await page.goto(config.targetUrl, { waitUntil: "domcontentloaded" });

  if (config.authMode === "manual") {
    await enterAuthenticatedRun(page);
  } else {
    await enterGuestRun(page);
  }

  let activeCallSign = config.callSign;
  if (config.authMode === "manual") {
    const parsed = await page.evaluate(() => {
      const keys = ["type-rift-profile", "profile"];
      for (const k of keys) {
        const val = localStorage.getItem(k);
        if (val) {
          try {
            return JSON.parse(val).username;
          } catch {}
        }
      }
      return null;
    }).catch(() => null);
    if (parsed) {
      activeCallSign = parsed;
    } else {
      activeCallSign = "Authenticated Pilot";
    }
  }

  console.log(`\nCall sign : ${activeCallSign}`);
  console.log("Bot active. Ctrl+C to stop.\n");

  // Short pause so the canvas starts rendering before we poll.
  await sleep(300);

  const startedAt = Date.now();

  // cooldownMap: word → expiry timestamp. Prevents re-typing a word that was
  // just submitted. The cooldown covers typing time + a kill-processing buffer.
  const cooldownMap = new Map();

  let typedCount  = 0;
  let currentWord = ""; // word being typed right now (used for suffix suppression)

  let isGameRunning = true;
  const pulseInterval = setInterval(async () => {
    if (isGameRunning) {
      await checkAndActivatePulse(page);
    }
  }, 150);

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
      console.log(`\nMax run time (${config.maxRunSeconds}s) reached. Stopping bot typing and waiting for core defeat...`);
      try {
        await page.waitForFunction(
          () => document.body.dataset.screen === "score",
          { timeout: 45000, polling: 500 }
        );
        console.log("  Score screen reached after core defeat!");
      } catch (err) {
        console.log("  [WARN] Timed out waiting for score screen after stopping typing.");
      }
      break;
    }

    // Pick the best available word, skipping anything on cooldown.
    const word = await pickTarget(page, { cooldownMap, currentWord });

    if (!word) {
      currentWord = "";
      await sleep(config.pollMs);
      continue;
    }

    // Lock the word with a temporary long cooldown during typing.
    cooldownMap.set(word, Date.now() + 30000);

    currentWord = word;
    console.log(`  → "${word}"`);
    await typeWord(page, word);
    currentWord = "";
    typedCount++;

    // Set actual cooldown AFTER typing finishes to prevent duplicate typing.
    cooldownMap.set(word, Date.now() + config.wordCooldownMs);

    // Clear the draw records buffer to erase historical fragments
    await page.evaluate(() => {
      if (globalThis.__kreoDrawRecords) {
        globalThis.__kreoDrawRecords.length = 0;
      }
    }).catch(() => {});

    if (typedCount % 10 === 0) {
      console.log(`  [${typedCount} words | ${((Date.now() - startedAt) / 1000).toFixed(0)}s]`);
    }

    // Brief natural inter-word pause — also lets the game register the kill.
    await sleep(randomInt(20, 45));
  }

  isGameRunning = false;
  clearInterval(pulseInterval);

  // ── Score card ────────────────────────────────────────────────────────────
  await sleep(1200);
  const get = (sel) => page.locator(sel).innerText().catch(() => "n/a");
  const [score, time, wpm, accuracy, kills] = await Promise.all([
    get("#finalScore"), get("#finalTime"), get("#finalWpm"),
    get("#finalAccuracy"), get("#finalKills"),
  ]);

  const result = {
    callSign:   activeCallSign,
    score:      score.trim(),
    time:       time.trim(),
    wpm:        wpm.trim(),
    accuracy:   accuracy.trim(),
    kills:      kills.trim(),
    wordsTyped: typedCount,
    runSeconds: Math.round((Date.now() - startedAt) / 1000),
  };

  const submissionStatus = await get("#scoreSubmissionStatus");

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
  console.log(`  Submission : ${submissionStatus.trim()}`);
  console.log("══════════════════════════════════════\n");

  appendRunLog(result);

  // ── Download Scorecard ───────────────────────────────────────────────────
  const isScoreScreen = await page.evaluate(
    () => document.body.dataset.screen === "score"
  ).catch(() => false);

  if (isScoreScreen) {
    try {
      console.log("  Downloading scorecard image...");
      const downloadPromise = page.waitForEvent('download', { timeout: 15000 });
      await page.locator("#downloadScoreCardButton").click({ timeout: 5000 });
      const download = await downloadPromise;

      // Construct a clean filename and path in the system Downloads directory
      const cleanCallSign = result.callSign.replace(/[^a-z0-9]/gi, "_");
      const cleanScore = result.score.replace(/[^0-9]/g, "");
      const systemFilename = `type-rift-score-${cleanCallSign}-${cleanScore || "0"}.png`;
      const systemDownloadsDir = path.join(os.homedir(), "Downloads");
      const systemDest = path.join(systemDownloadsDir, systemFilename);
      const localDest = path.resolve("scorecard.png");

      // Save to system downloads directory
      await download.saveAs(systemDest);
      console.log(`  Scorecard saved successfully to system Downloads: ${systemDest}`);

      // Copy to local project directory as scorecard.png
      try {
        fs.copyFileSync(systemDest, localDest);
        console.log(`  Also saved copy to project folder: ${localDest}\n`);
      } catch (copyErr) {
        console.log(`  [WARN] Failed to write copy to local project folder: ${copyErr.message}\n`);
      }
    } catch (err) {
      console.log(`  [WARN] Scorecard download failed: ${err.message}\n`);
    }
  } else {
    console.log("  [INFO] Score screen not active (run ended early). Skipping scorecard download.\n");
  }

  console.log("Browser kept open for review. Press Ctrl+C in this terminal to exit.");
  while (true) {
    await sleep(1000);
  }
}

run().catch((err) => {
  console.error("Fatal:", err.message);
  if (process.env.DEBUG === "true") console.error(err.stack);
  process.exitCode = 1;
});
