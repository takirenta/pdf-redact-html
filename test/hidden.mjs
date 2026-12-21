// ページ外の隠れ内容サンプルを、両ページとも -3度デスキュー補正して
// 保存する（黒塗りなし）。保存先ファイル名は引数で指定する。
//   CHROMIUM=... node test/hidden.mjs hidden-redacted.pdf
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const work = resolve("test/work-hidden");
const outName = process.argv[2] || "hidden-redacted.pdf";
const manifest = JSON.parse(readFileSync(`${work}/manifest.json`, "utf8"));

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
await page.evaluate((deg) => {
  window.__redactTest.setCorrection(0, deg, 0);
  window.__redactTest.setCorrection(1, deg, 0);
}, manifest.correction_fine);
const st = await page.evaluate(() => window.__redactTest.state());
console.log("fixes:", JSON.stringify(st.fixes));
const dlPromise = page.waitForEvent("download", { timeout: 120000 });
await page.click("#save");
const dl = await dlPromise;
await dl.saveAs(`${work}/${outName}`);
console.log("saved", outName, "pageerrors:", errors.length, errors.join(" | "));
await browser.close();
