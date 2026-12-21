// 90度回転（/Rotate）だけではページ外の隠れ内容が見えるようにならない
// ことの実測用。hidden.pdf の両ページに右90°だけをかけて保存する。
//   CHROMIUM=... node test/hidden_rotate.mjs
import { chromium } from "playwright-core";
import { resolve } from "node:path";

const work = resolve("test/work-hidden");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  args: ["--no-sandbox"],
});
const ctx = await browser.newContext({
  viewport: { width: 1000, height: 1200 }, acceptDownloads: true });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("dialog", async (d) => { await d.accept(); });
await page.goto("file://" + resolve("pdf-redact.html"));
await page.waitForFunction(() => window.__redactTest, null, { timeout: 30000 });
await page.evaluate(() => { window.showSaveFilePicker = undefined; });
await page.setInputFiles("#file", `${work}/hidden.pdf`);
await page.waitForFunction(
  () => window.__redactTest.state().loaded
    && window.__redactTest.state().pages === 2, null, { timeout: 30000 });
await page.evaluate(() => {
  window.__redactTest.setCorrection(0, 0, 1);
  window.__redactTest.setCorrection(1, 0, 1);
});
const dlPromise = page.waitForEvent("download", { timeout: 120000 });
await page.click("#save");
const dl = await dlPromise;
await dl.saveAs(`${work}/hidden-rotated.pdf`);
console.log("saved hidden-rotated.pdf pageerrors:", errors.length);
await browser.close();
