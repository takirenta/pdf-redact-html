// 回帰検証（v1.0.0+傾き+掃除直し ビルド用）:
//  1) 多ページスキャン: 架空A4・300dpi行政文書（白黒/カラー x 3/10ページ）に
//     黒塗りして保存し、出力PDFのパスを test/work-admin/ に書く。
//     画像が全ページ残っているかの判定は verify_admin.py で行う。
//  2) ドラッグ中の回転プレビュー: 角度を設定した状態でドラッグし、
//     離す前に .draft へ rotate() が付くことを確認する。
//   CHROMIUM=... node test/regression.mjs
import { chromium } from "playwright-core";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const work = resolve("test/work-admin");
mkdirSync(work, { recursive: true });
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
page.on("dialog", async (d) => { await d.accept(); });
page.on("pageerror", (e) => console.log("PAGEERROR", String(e)));
await page.goto("file://" + resolve("pdf-redact.html"));
await page.waitForFunction(() => window.__redactTest, null, { timeout: 30000 });
// 保存はダウンロード経路で受け取る（大きな出力でもバイト列を
// evaluate で往復させない）。実ピッカーはヘッドレスで開けないので外す。
await page.evaluate(() => { window.showSaveFilePicker = undefined; });

const RECTS = [[165, 180, 360, 200, 0], [165, 252, 430, 272, 0],
               [165, 276, 360, 296, 0]];
for (const type of ["bwscan", "color"]) {
  for (const pages of [3, 10]) {
    const name = `admin-${type}-${pages}p`;
    await page.setInputFiles("#file", `${work}/${name}.pdf`);
    await page.waitForFunction((n) => document.title.includes(n + ".pdf")
      && window.__redactTest.state().loaded, name, { timeout: 120000 });
    await page.evaluate(([n, r]) => window.__redactTest.setRects(
      Array.from({ length: n }, (_, i) => [i, r])), [pages, RECTS]);
    const dlPromise = page.waitForEvent("download", { timeout: 300000 });
    await page.click("#save");
    const dl = await dlPromise;
    const outPath = `${work}/${name}-redacted.pdf`;
    await dl.saveAs(outPath);
    const size = (await import("node:fs")).statSync(outPath).size;
    check(`${name}: 保存できた`, size > 10000, `${size} bytes`);
  }
}

// --- ドラッグ中の回転プレビュー ---
await page.setInputFiles("#file", `${work}/admin-bwscan-3p.pdf`);
await page.waitForFunction(() => window.__redactTest.state().loaded);
const stageBox = await page.locator("#stage").boundingBox();
const st = await page.evaluate(() => window.__redactTest.state());
const toPx = (pt) => [
  stageBox.x + (pt[0] - st.bounds[0]) * st.scale,
  stageBox.y + (pt[1] - st.bounds[1]) * st.scale,
];
// 矩形を1つ描いて選択し、スライダーで5度付ける
let [ax, ay] = toPx([150, 180]); let [bx, by] = toPx([450, 220]);
await page.mouse.move(ax, ay); await page.mouse.down();
await page.mouse.move(bx, by, { steps: 5 }); await page.mouse.up();
await page.mouse.click((ax + bx) / 2, (ay + by) / 2);
await page.evaluate(() => {
  const a = document.getElementById("angle");
  a.value = "5"; a.dispatchEvent(new Event("input", { bubbles: true }));
});
// 新しいドラッグの途中で draft の transform を見る
[ax, ay] = toPx([150, 400]); [bx, by] = toPx([450, 450]);
await page.mouse.move(ax, ay); await page.mouse.down();
await page.mouse.move(bx, by, { steps: 5 });
const draftTransform = await page.evaluate(() => {
  const d = document.querySelector(".draft");
  return d ? d.style.transform : null;
});
check("ドラッグ中: draftに rotate(5deg) が付く",
  draftTransform === "rotate(5deg)", String(draftTransform));
await page.mouse.up();
const rectsNow = await page.evaluate(() => window.__redactTest.state().rects);
check("ドラッグ後: 新規矩形が角度5を引き継ぐ",
  rectsNow.length === 1 && rectsNow[0][1].length === 2 &&
    rectsNow[0][1].every((r) => Math.abs((r[4] || 0) - 5) < 1e-9),
  JSON.stringify(rectsNow));

await browser.close();
console.log(failures ? `${failures} FAILURES` : "ALL PASS");
process.exit(failures ? 1 : 0);
