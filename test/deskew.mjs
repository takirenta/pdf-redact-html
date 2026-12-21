// デスキュー＋90度回転の検証。実際のUI部品（傾きスライダー、
// 右へ90°ボタン）を使い、保存はダウンロード経路で受け取る。
//   CHROMIUM=... node test/deskew.mjs
import { chromium } from "playwright-core";
import { readFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const work = resolve("test/work-deskew");
mkdirSync(work, { recursive: true });
const manifest = JSON.parse(readFileSync(`${work}/manifest.json`, "utf8"));
let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`);
  if (!ok) failures++;
};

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
const state = () => page.evaluate(() => window.__redactTest.state());

async function load(name) {
  await page.setInputFiles("#file", `${work}/${name}.pdf`);
  await page.waitForFunction((n) => document.title.includes(n + ".pdf")
    && window.__redactTest.state().loaded, name);
}
async function saveAs(name) {
  const dlPromise = page.waitForEvent("download", { timeout: 120000 });
  await page.click("#save");
  const dl = await dlPromise;
  await dl.saveAs(`${work}/${name}`);
}
async function setSlider(deg) {
  await page.evaluate((v) => {
    const s = document.getElementById("deskew");
    s.value = String(v);
    s.dispatchEvent(new Event("input", { bubbles: true }));
  }, deg);
  await page.waitForTimeout(300);
}

// (a) 3度傾いたスキャン: スライダーで直してから黒塗り
{
  const m = manifest["skewed-scan"];
  await load("skewed-scan");
  const before = await state();
  check("a: 読み込み時 bounds は元の600x800",
    before.bounds[2] === 600 && before.bounds[3] === 800,
    JSON.stringify(before.bounds));
  await setSlider(m.correction_fine);
  const st = await state();
  check("a: 補正が記録された", st.fixes.length === 1
    && Math.abs(st.fixes[0][1].fine - m.correction_fine) < 1e-9,
    JSON.stringify(st.fixes));
  check("a: 細かい傾きでは bounds は変わらない",
    st.bounds[2] === 600 && st.bounds[3] === 800, JSON.stringify(st.bounds));
  // プレビュー画像が差し替わる（直した姿になる）まで少し待つ
  await page.waitForTimeout(800);
  await page.evaluate((r) =>
    window.__redactTest.setRects([[0, [r]]]), m.rect);
  check("a: 矩形1つ", (await state()).rects.length === 1);
  await saveAs("skewed-scan-redacted.pdf");
  check("a: 保存できた", readFileSync(`${work}/skewed-scan-redacted.pdf`)
    .subarray(0, 5).toString() === "%PDF-");
}

// (b) 縦＋横向き混在: 2ページ目だけ右へ90°ボタンで回す
{
  const m = manifest["mixed"];
  await load("mixed");
  await page.evaluate((r) =>
    window.__redactTest.setRects([[0, [r]]]), m.page1_rect);
  await page.click("#next");
  check("b: 2ページ目へ移動", (await state()).pageIndex === 1);
  await page.click("#rot-right");
  await page.waitForTimeout(500);
  const st = await state();
  check("b: 90度回転で bounds が 842x595 に入れ替わる",
    st.bounds[2] === 842 && st.bounds[3] === 595, JSON.stringify(st.bounds));
  check("b: 補正は2ページ目だけ", st.fixes.length === 1
    && st.fixes[0][0] === 1 && st.fixes[0][1].quarter === 1,
    JSON.stringify(st.fixes));
  await page.evaluate(([r1, r2]) =>
    window.__redactTest.setRects([[0, [r1]], [1, [r2]]]),
    [m.page1_rect, m.page2_rect_mapped]);
  check("b: 両ページに矩形", (await state()).rects.length === 2);
  await saveAs("mixed-redacted.pdf");
  check("b: 保存できた", readFileSync(`${work}/mixed-redacted.pdf`)
    .subarray(0, 5).toString() === "%PDF-");
  // 左へ90°ボタンも押せること（別ファイルで確認）
  await load("mixed");
  await page.click("#next");
  await page.click("#rot-left");
  const st2 = await state();
  check("b: 左へ90°で quarter=3・bounds入れ替わり",
    st2.fixes.length === 1 && st2.fixes[0][1].quarter === 3
    && st2.bounds[2] === 842 && st2.bounds[3] === 595,
    JSON.stringify(st2.fixes) + " " + JSON.stringify(st2.bounds));
}

// (d) 罫線つき表を2度傾けた電子PDF: スライダーで直してから黒塗り
{
  const m = manifest["table-skewed"];
  await load("table-skewed");
  await setSlider(m.correction_fine);
  await page.evaluate((r) =>
    window.__redactTest.setRects([[0, [r]]]), m.rect);
  await saveAs("table-redacted.pdf");
  check("d: 保存できた", readFileSync(`${work}/table-redacted.pdf`)
    .subarray(0, 5).toString() === "%PDF-");
}

// (e) 全面グレー画像の傾き直し（黒塗りなし、補正だけで保存）
{
  await load("edge");
  await setSlider(manifest["edge"].correction_fine);
  await saveAs("edge-redacted.pdf");
  check("e: 補正だけで保存できた", readFileSync(`${work}/edge-redacted.pdf`)
    .subarray(0, 5).toString() === "%PDF-");
}

check("ページエラーなし", errors.length === 0, errors.join(" | "));
await browser.close();
console.log(failures ? `${failures} FAILURES` : "ALL PASS");
process.exit(failures ? 1 : 0);
