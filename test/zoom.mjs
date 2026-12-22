// ズーム機能の検証。実際のUI部品（−／＋／全体ボタン）を使い、
// 拡大した状態でマウスドラッグで黒塗りを引き、保存後のPDFで
// 位置がずれていないことを verify_zoom.py と合わせて確認する。
//   CHROMIUM=... node test/zoom.mjs
import { chromium } from "playwright-core";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const work = resolve("test/work");
const workD = resolve("test/work-deskew");
mkdirSync(work, { recursive: true });
const manifest = JSON.parse(readFileSync(`${workD}/manifest.json`, "utf8"));
let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`);
  if (!ok) failures++;
};

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 1200 } });
const errors = [], dialogs = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("dialog", async (d) => { dialogs.push(d.message()); await d.accept(); });
await page.goto("file://" + resolve("pdf-redact.html"));
await page.waitForFunction(() => window.__redactTest, null, { timeout: 30000 });
const state = () => page.evaluate(() => window.__redactTest.state());
const zoomLabel = () => page.textContent("#zoom-label");

async function installSavePicker() {
  await page.evaluate(() => {
    window.__saved = null; window.__savedAll = [];
    window.showSaveFilePicker = async (opts) => ({
      name: opts.suggestedName,
      createWritable: async () => ({
        write: async (b) => { const s =
          { name: opts.suggestedName, bytes: [...b] };
          window.__saved = s; window.__savedAll.push(s); },
        close: async () => {},
      }),
    });
  });
}
async function saveTo(path) {
  await installSavePicker();
  await page.click("#save");
  // 矩形があるときは黒塗り版＋確認用の2つが出る。黒塗り版は1つ目。
  await page.waitForFunction(() => window.__savedAll && window.__savedAll.length >= 1);
  const out = await page.evaluate(() => window.__savedAll[0]);
  writeFileSync(path, Buffer.from(out.bytes));
}
// 指定したPDF座標（直したあとの座標系）が画面中央に来るようスクロールし、
// ステージの表示位置からマウスでドラッグする
async function dragPdfRect(r) {
  // 矩形の中心PDF座標をステージpxへ直し、画面中央へスクロール
  await page.evaluate((rect) => {
    const st = window.__redactTest.state();
    const wrap = document.getElementById("stage-wrap");
    const stage = document.getElementById("stage");
    const wr = wrap.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const px = sr.left + ((rect[0] + rect[2]) / 2 - st.bounds[0]) * st.scale;
    const py = sr.top + ((rect[1] + rect[3]) / 2 - st.bounds[1]) * st.scale;
    wrap.scrollLeft += px - (wr.left + wr.width / 2);
    wrap.scrollTop += py - (wr.top + wr.height / 2);
  }, r);
  await page.waitForTimeout(100);
  const s2 = await state();
  const box = await page.evaluate(() => {
    const r = document.getElementById("stage").getBoundingClientRect();
    return { x: r.left, y: r.top };
  });
  const X = (x) => box.x + (x - s2.bounds[0]) * s2.scale;
  const Y = (y) => box.y + (y - s2.bounds[1]) * s2.scale;
  await page.mouse.move(X(r[0]), Y(r[1]));
  await page.mouse.down();
  await page.mouse.move(X(r[2]), Y(r[3]), { steps: 8 });
  await page.mouse.up();
}
const approxRect = (a, b, tol = 2.5) =>
  a && a.length === 4 && a.every((v, i) => Math.abs(v - b[i]) <= tol);
async function setSlider(deg) {
  await page.evaluate((v) => {
    const s = document.getElementById("deskew");
    s.value = String(v);
    s.dispatchEvent(new Event("input", { bubbles: true }));
  }, deg);
  await page.waitForTimeout(300);
}

// --- 通常ページ: ボタン操作とズーム中のドラッグ ---
await page.setInputFiles("#file", `${work}/sample.pdf`);
await page.waitForFunction(() => window.__redactTest.state().loaded);
{
  const s0 = await state();
  check("初期は全体表示", s0.zoom === "fit" && (await zoomLabel()) === "全体",
    `zoom=${s0.zoom} fitScale=${s0.fitScale}`);
  const steps = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
  const exp1 = steps.find((v) => v > s0.fitScale + 1e-9);
  await page.click("#zoom-in");
  const s1 = await state();
  check("＋で次の段階へ", s1.zoom === exp1
    && (await zoomLabel()) === Math.round(exp1 * 100) + "%",
    `zoom=${s1.zoom} expected=${exp1}`);
  const exp2 = steps.find((v) => v > exp1 + 1e-9);
  await page.click("#zoom-in");
  check("＋でもう一段", (await state()).zoom === exp2, `expected=${exp2}`);
  await page.click("#zoom-out");
  check("−で一段戻る", (await state()).zoom === exp1);
  // 200%にしてスクロール可能か
  await page.evaluate(() => window.__redactTest.setZoom(2));
  await page.waitForTimeout(200);
  const scrollable = await page.evaluate(() => {
    const w = document.getElementById("stage-wrap");
    return w.scrollWidth > w.clientWidth || w.scrollHeight > w.clientHeight;
  });
  check("200%でステージ領域がスクロールできる", scrollable);
  const rect = [40, 140, 555, 200];
  await dragPdfRect(rect);
  const st = await state();
  check("ズーム中に引いた矩形の座標が合う",
    st.rects.length === 1 && approxRect(st.rects[0][1][0], rect),
    JSON.stringify(st.rects));
  await saveTo(`${work}/zoom-redacted.pdf`);
  check("ズーム版: 保存できた", readFileSync(`${work}/zoom-redacted.pdf`)
    .subarray(0, 5).toString() === "%PDF-");
  await page.click("#zoom-fit");
  const sf = await state();
  check("全体ボタンで全体表示に戻る", sf.zoom === "fit"
    && (await zoomLabel()) === "全体");
}

// --- 傾き補正ページ: ズーム中の座標 ---
{
  const m = manifest["skewed-scan"];
  await page.setInputFiles("#file", `${workD}/skewed-scan.pdf`);
  await page.waitForFunction(() => document.title.includes("skewed-scan.pdf")
    && window.__redactTest.state().loaded);
  await setSlider(m.correction_fine);
  await page.evaluate(() => window.__redactTest.setZoom(2));
  await page.waitForTimeout(300);
  await dragPdfRect(m.rect);
  const st = await state();
  check("傾き補正+ズーム: 矩形の座標が合う",
    st.rects.length === 1 && approxRect(st.rects[0][1][0], m.rect),
    JSON.stringify(st.rects));
  await page.evaluate(() => { window.showSaveFilePicker = undefined; });
  const dl = page.waitForEvent("download", { timeout: 120000 });
  await page.click("#save");
  await (await dl).saveAs(`${workD}/zoom-skewed-redacted.pdf`);
  check("傾き補正+ズーム: 保存できた",
    readFileSync(`${workD}/zoom-skewed-redacted.pdf`)
      .subarray(0, 5).toString() === "%PDF-");
}

// --- 90°回転ページ: ズーム維持と座標 ---
{
  const m = manifest["mixed"];
  await page.setInputFiles("#file", `${workD}/mixed.pdf`);
  await page.waitForFunction(() => document.title.includes("mixed.pdf")
    && window.__redactTest.state().loaded);
  await page.evaluate(() => window.__redactTest.setZoom(1.5));
  await page.click("#next");
  await page.waitForTimeout(200);
  check("ページ切替でも倍率は維持", (await state()).zoom === 1.5,
    `zoom=${(await state()).zoom}`);
  await page.click("#rot-right");
  await page.waitForTimeout(500);
  await dragPdfRect(m.page2_rect_mapped);
  const st = await state();
  check("90°回転+ズーム: 矩形の座標が合う",
    st.rects.length === 1 && st.rects[0][0] === 1
    && approxRect(st.rects[0][1][0], m.page2_rect_mapped),
    JSON.stringify(st.rects));
  await page.evaluate(() => { window.showSaveFilePicker = undefined; });
  const dl = page.waitForEvent("download", { timeout: 120000 });
  await page.click("#save");
  await (await dl).saveAs(`${workD}/zoom-mixed-redacted.pdf`);
  check("90°回転+ズーム: 保存できた",
    readFileSync(`${workD}/zoom-mixed-redacted.pdf`)
      .subarray(0, 5).toString() === "%PDF-");
}

check("ページエラーなし", errors.length === 0, errors.join(" | "));
await browser.close();
console.log(failures ? `${failures} FAILURES` : "ALL PASS");
process.exit(failures ? 1 : 0);
