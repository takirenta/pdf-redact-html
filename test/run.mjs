// ヘッドレスChromiumで pdf-redact.html を file:// から開き、
// 実際のUI操作（ファイル選択・ドラッグ・ページ移動・保存）で検証する。
// 前提: test/work/ に make_samples.py のサンプルがあること。
//   CHROMIUM=/path/to/chrome-headless-shell node test/run.mjs
import { chromium } from "playwright-core";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const work = resolve("test/work");
mkdirSync(work, { recursive: true });
const hash = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const before = hash(`${work}/sample.pdf`);
let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`);
  if (!ok) failures++;
};

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1000, height: 1200 } });
const requests = [], dialogs = [], errors = [];
page.on("request", (r) => requests.push(r.url()));
page.on("dialog", async (d) => { dialogs.push(d.message()); await d.accept(); });
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

await page.goto("file://" + resolve("pdf-redact.html"));
await page.waitForFunction(() => window.__redactTest, null, { timeout: 30000 });
check("file:// で起動（WASM初期化）", true);

const state = () => page.evaluate(() => window.__redactTest.state());
async function dragPdfRect(r) {
  const s = await state();
  const box = await page.locator("#stage").boundingBox();
  const X = (x) => box.x + (x - s.bounds[0]) * s.scale;
  const Y = (y) => box.y + (y - s.bounds[1]) * s.scale;
  await page.mouse.move(X(r[0]), Y(r[1]));
  await page.mouse.down();
  await page.mouse.move(X(r[2]), Y(r[3]), { steps: 8 });
  await page.mouse.up();
}
async function clickPdf(x, y, opts = {}) {
  const s = await state();
  const box = await page.locator("#stage").boundingBox();
  await page.mouse.click(box.x + (x - s.bounds[0]) * s.scale,
    box.y + (y - s.bounds[1]) * s.scale, opts);
}

// パスワード付き・破損の拒否
await page.setInputFiles("#file", `${work}/password.pdf`);
await page.waitForTimeout(500);
check("パスワード付きを拒否", dialogs.some((m) => m.includes("パスワード"))
  && !(await state()).loaded);
await page.setInputFiles("#file", `${work}/broken.pdf`);
await page.waitForTimeout(500);
check("破損・非PDFを拒否", dialogs.some((m) => m.includes("破損"))
  && !(await state()).loaded);

// 本体
await page.setInputFiles("#file", `${work}/sample.pdf`);
await page.waitForFunction(() => window.__redactTest.state().loaded);
check("3ページ読み込み", (await state()).pages === 3);
await dragPdfRect([40, 140, 555, 200]);   // 秘密A
await dragPdfRect([40, 200, 555, 260]);   // 秘密B
await dragPdfRect([150, 290, 300, 440]);  // 画像の右半分だけ
// 余分な矩形 → クリック選択 → Delete
await dragPdfRect([350, 550, 450, 600]);
await clickPdf(400, 575);
await page.keyboard.press("Delete");
check("Deleteで矩形削除", (await state()).rects[0][1].length === 3);
// 余分な矩形 → ダブルクリック削除
await dragPdfRect([350, 550, 450, 600]);
await clickPdf(400, 575, { clickCount: 2 });
check("ダブルクリックで矩形削除", (await state()).rects[0][1].length === 3);
await page.screenshot({ path: `${work}/screenshot.png` });

await page.click("#next");
await dragPdfRect([40, 140, 555, 200]);
check("複数ページに矩形", (await state()).rects.length === 2);
await page.keyboard.press("ArrowRight");
check("→キーでページ移動", (await state()).pageIndex === 2);
await page.keyboard.press("ArrowLeft");

dialogs.length = 0;
// ヘッドレスではOSの保存ダイアログを開けないので、
// showSaveFilePicker の受け口だけ差し替えて書き込み内容を受け取る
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
await installSavePicker();
await page.click("#save");
await page.waitForFunction(() => window.__savedAll && window.__savedAll.length === 2);
const savedAll = await page.evaluate(() => window.__savedAll);
const saved = savedAll[0];
check("保存前確認あり", dialogs.some((m) => m.includes("保存しますか")));
check("別名で保存", saved.name === "redact_sample.pdf", saved.name);
check("確認用も保存", savedAll[1].name === "redact_sample_check.pdf", savedAll[1].name);
writeFileSync(`${work}/redacted.pdf`, Buffer.from(saved.bytes));
writeFileSync(`${work}/review.pdf`, Buffer.from(savedAll[1].bytes));
// 保存ダイアログが無い環境向けのダウンロード経路も確認（2ファイル出る）
await page.evaluate(() => { window.showSaveFilePicker = undefined; });
const dlGot = [];
page.on("download", (dl) => dlGot.push(dl));
await page.click("#save");
for (let i = 0; i < 100 && dlGot.length < 2; i++)
  await page.waitForTimeout(100);
const dlNames = [];
for (const dl of dlGot) {
  const n = dl.suggestedFilename();
  dlNames.push(n);
  if (n === "redact_sample.pdf")
    await dl.saveAs(`${work}/redacted-download.pdf`);
  else await dl.saveAs(`${work}/review-download.pdf`);
}
check("ダウンロード経路でも2ファイル出る",
  dlNames.includes("redact_sample.pdf") && dlNames.includes("redact_sample_check.pdf"),
  dlNames.join(","));
check("ダウンロード経路でもPDFが出る",
  readFileSync(`${work}/redacted-download.pdf`).subarray(0, 5).toString() === "%PDF-");

// スキャン模擬ほか。すべて実際のUIで開き、マウスドラッグで指定して保存する。
// 矩形は画面表示上のPDF座標（回転ページでは回転後の見た目の座標）。
const cases = [
  ["scan", [100, 300, 500, 430]],            // 1ページ=画像1枚＋不可視OCR
  ["scan-jpeg", [100, 300, 500, 430]],       // JPEG圧縮
  ["scan-ccitt", [100, 300, 500, 430]],      // 白黒CCITT Group 4
  ["scan-rotated", [370, 100, 500, 500]],    // ページ90度回転＋OCR
  ["image-rotated", [300, 100, 430, 500]],   // 画像自体が90度回転
  ["shared-image", [50, 150, 250, 215]],     // 同じXObjectの片方だけ
  ["scan-clipped", [100, 300, 500, 430]],    // クリッピングで見えていない中央
  ["scan-invisible", [100, 300, 500, 430]],  // 表示オフのレイヤー
  ["metadata", [40, 140, 555, 200]],         // メタデータ満載
];
const caseHashes = new Map(cases.map(([n]) => [n, hash(`${work}/${n}.pdf`)]));
for (const [name, rect] of cases) {
  await page.setInputFiles("#file", `${work}/${name}.pdf`);
  await page.waitForFunction((n) => document.title.includes(n + ".pdf")
    && window.__redactTest.state().loaded, name);
  await dragPdfRect(rect);
  check(`${name}: UIで矩形指定`, (await state()).rects.length === 1);
  await installSavePicker();
  await page.click("#save");
  await page.waitForFunction(() => window.__savedAll && window.__savedAll.length === 2);
  const out = await page.evaluate(() => window.__savedAll[0]);
  writeFileSync(`${work}/${name}-redacted.pdf`, Buffer.from(out.bytes));
  check(`${name}: 元ファイル不変`, hash(`${work}/${name}.pdf`) === caseHashes.get(name));
}


// --- File System Access API の経路 ---
// OSのダイアログ自体はヘッドレスで開けないので、APIが file:// で
// 露出していることと、ハンドルの保持・startIn・キャンセル・
// 元ファイル保護のコード経路を、受け口の差し替えで確認する。
const api = await page.evaluate(() => ({
  secure: window.isSecureContext,
  open: typeof window.showOpenFilePicker,
  dnd: typeof DataTransferItem.prototype.getAsFileSystemHandle,
}));
check("file:// でshowOpenFilePickerが使える",
  api.secure && api.open === "function" && api.dnd === "function",
  JSON.stringify(api));

dialogs.length = 0;
await page.evaluate(() => {
  window.showOpenFilePicker = async () => {
    throw new DOMException("cancelled", "AbortError");
  };
});
await page.click("#open");
await page.waitForTimeout(300);
check("開くダイアログのキャンセルはエラーにならない", dialogs.length === 0);

const sampleBytes = [...readFileSync(`${work}/sample.pdf`)];
await page.evaluate((bytes) => {
  const file = new File([new Uint8Array(bytes)], "sample.pdf",
    { type: "application/pdf" });
  window.__origHandle = { kind: "file", name: "sample.pdf",
    getFile: async () => file };
  window.showOpenFilePicker = async () => [window.__origHandle];
}, sampleBytes);
await page.click("#open");
await page.waitForFunction(() => window.__redactTest.hasOriginalHandle());
check("ピッカーで開くと元PDFのハンドルを保持", (await state()).loaded);
await dragPdfRect([40, 140, 555, 200]);
await page.evaluate(() => {
  window.__saved = null; window.__saveOpts = null;
  window.showSaveFilePicker = async (opts) => {
    if (!window.__saveOpts)
      window.__saveOpts = { suggestedName: opts.suggestedName,
        startInIsOriginal: opts.startIn === window.__origHandle };
    return { name: opts.suggestedName, isSameEntry: async () => false,
      createWritable: async () => ({
        write: async (b) => { window.__saved = [...b]; },
        close: async () => {} }) };
  };
});
await page.click("#save");
await page.waitForFunction(() => window.__saved);
const saveOpts = await page.evaluate(() => window.__saveOpts);
check("保存ダイアログのstartInに元PDFを渡す（同じフォルダが既定）",
  saveOpts.startInIsOriginal && saveOpts.suggestedName === "redact_sample.pdf",
  JSON.stringify(saveOpts));

// 元ファイル自体を選んだ場合: ダイアログで空にされる仕様なので、
// 元の内容を書き戻して断ること
dialogs.length = 0;
await page.evaluate(() => {
  window.__restored = null;
  window.showSaveFilePicker = async () => ({
    name: "sample.pdf", isSameEntry: async () => true,
    createWritable: async () => ({
      write: async (b) => { window.__restored = [...b]; },
      close: async () => {} }) });
});
await page.click("#save");
await page.waitForFunction(() => window.__restored);
const restored = await page.evaluate(() => window.__restored);
check("元ファイルを選ぶと上書きせず元の内容を戻す",
  Buffer.from(restored).equals(readFileSync(`${work}/sample.pdf`))
  && dialogs.some((m) => m.includes("上書きできません")));

// ドラッグ＆ドロップでもハンドルを保持する
await page.evaluate((bytes) => {
  const file = new File([new Uint8Array(bytes)], "scan.pdf",
    { type: "application/pdf" });
  const handle = { kind: "file", name: "scan.pdf", getFile: async () => file };
  const e = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "dataTransfer", { value: {
    files: [file],
    items: [{ kind: "file", getAsFileSystemHandle: async () => handle }],
  }});
  document.dispatchEvent(e);
}, [...readFileSync(`${work}/scan.pdf`)]);
await page.waitForFunction(() => document.title.includes("scan.pdf")
  && window.__redactTest.hasOriginalHandle());
check("ドロップでも元PDFのハンドルを保持", true);

// APIが無い環境では通常のファイル選択へ落ちる
await page.evaluate(() => { window.showOpenFilePicker = undefined; });
const [chooser] = await Promise.all([
  page.waitForEvent("filechooser"), page.click("#open"),
]);
await chooser.setFiles(`${work}/sample.pdf`);
await page.waitForFunction(() => document.title.includes("sample.pdf"));
check("APIなしではinputへフォールバック",
  !(await page.evaluate(() => window.__redactTest.hasOriginalHandle())));

check("元ファイルのハッシュ不変", hash(`${work}/sample.pdf`) === before);
const external = requests.filter((u) => !u.startsWith("file://")
  && !u.startsWith("blob:") && !u.startsWith("data:"));
check("外部リクエスト0件", external.length === 0, JSON.stringify(requests));
check("ページエラーなし", errors.length === 0, errors.join(" | "));
await browser.close();
process.exit(failures ? 1 : 0);
