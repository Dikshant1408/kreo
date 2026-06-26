import { chromium } from "playwright";

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();

await context.addInitScript(() => {
  const records = [];
  globalThis.__kreoDiagRecords = records;

  const proto = CanvasRenderingContext2D.prototype;
  const originalFillText = proto.fillText;
  const originalStrokeText = proto.strokeText;

  function capture(ctx, text, x, y) {
    if (typeof text !== "string") {
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }

    records.push({
      t: performance.now(),
      text: trimmed,
      x: Number(x) || 0,
      y: Number(y) || 0,
      font: ctx.font || ""
    });

    if (records.length > 20000) {
      records.splice(0, records.length - 20000);
    }
  }

  proto.fillText = function patchedFillText(text, x, y, maxWidth) {
    capture(this, text, x, y);
    return originalFillText.call(this, text, x, y, maxWidth);
  };

  proto.strokeText = function patchedStrokeText(text, x, y, maxWidth) {
    capture(this, text, x, y);
    return originalStrokeText.call(this, text, x, y, maxWidth);
  };
});

const page = await context.newPage();

await page.goto("https://type-rift.kreo-tech.com/", { waitUntil: "domcontentloaded" });
await page.locator("#guestEntryButton").click();
await page.locator("#usernameInput").fill(`diag${Math.floor(Math.random() * 10000)}`);
await page.getByRole("button", { name: /proceed/i }).click();
await page.getByRole("button", { name: /play now/i }).click();
await page.locator("#gameCanvas").waitFor({ timeout: 15000 });
await page.locator("#gameCanvas").click({ position: { x: 8, y: 8 }, force: true }).catch(() => undefined);

await page.waitForTimeout(12000);

const report = await page.evaluate(() => {
  const records = globalThis.__kreoDiagRecords || [];
  const normalized = records
    .map((r) => String(r.text || "").trim().toLowerCase().replace(/[^a-z]/g, ""))
    .filter(Boolean);

  const countByWord = new Map();
  for (const word of normalized) {
    countByWord.set(word, (countByWord.get(word) || 0) + 1);
  }

  const top = [...countByWord.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 120);

  return {
    totalRecords: records.length,
    uniqueWords: countByWord.size,
    top
  };
});

console.log(JSON.stringify(report, null, 2));
await browser.close();
