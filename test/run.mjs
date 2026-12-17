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
    window.__saved = null;
    window.showSaveFilePicker = async (opts) => ({
      name: opts.suggestedName,
      createWritable: async () => ({
        write: async (b) => { window.__saved =
          { name: opts.suggestedName, bytes: [...b] }; },
        close: async () => {},
      }),
    });
  });
}
await installSavePicker();
await page.click("#save");
await page.waitForFunction(() => window.__saved);
const saved = await page.evaluate(() => window.__saved);
check("保存前確認あり", dialogs.some((m) => m.includes("保存しますか")));
check("別名で保存", saved.name === "sample_黒塗り.pdf", saved.name);
writeFileSync(`${work}/redacted.pdf`, Buffer.from(saved.bytes));
// 保存ダイアログが無い環境向けのダウンロード経路も確認
await page.evaluate(() => { window.showSaveFilePicker = undefined; });
const [download] = await Promise.all([
  page.waitForEvent("download", { timeout: 30000 }),
  page.click("#save"),
]);
await download.saveAs(`${work}/redacted-download.pdf`);
check("ダウンロード経路でもPDFが出る",
  readFileSync(`${work}/redacted-download.pdf`).subarray(0, 5).toString() === "%PDF-");

// --- 画像配置の警告（斜め配置・ページ外はみ出し） ---
const warnState = () => page.evaluate(() => {
  const w = document.getElementById("warn");
  return {
    hidden: w.hidden,
    visible: w.getBoundingClientRect().height > 0,
    text: w.textContent.replace(/\n/g, " / "),
  };
});
const openPdf = async (name) => {
  await page.setInputFiles("#file", `${work}/${name}.pdf`);
  await page.waitForFunction((n) => document.title.includes(n + ".pdf")
    && window.__redactTest.state().loaded, name);
};
await openPdf("scan-skewed");
const warnSkew = await warnState();
check("scan-skewed: 警告バーが表示される", !warnSkew.hidden && warnSkew.visible);
check("scan-skewed: 警告に「ページの外」と「Acrobat」を含む",
  warnSkew.text.includes("ページの外") && warnSkew.text.includes("Acrobat"),
  warnSkew.text);
await page.screenshot({ path: `${work}/warn-skewed.png` });
await openPdf("clip-hidden");
const warnClip = await warnState();
check("clip-hidden: 警告バーが表示される", !warnClip.hidden && warnClip.visible);
check("clip-hidden: 警告に「ページの外」を含む",
  warnClip.text.includes("ページの外"), warnClip.text);
await openPdf("scan");
const warnScan = await warnState();
check("scan: 警告は出ない", warnScan.hidden && !warnScan.visible, warnScan.text);
await openPdf("image-rotated");
const warnRot = await warnState();
check("image-rotated: 90度回転の画像では警告が出ない",
  warnRot.hidden && !warnRot.visible, warnRot.text);
await openPdf("scan-rotated");
const warnPageRot = await warnState();
check("scan-rotated: ページ90度回転でも警告が出ない",
  warnPageRot.hidden && !warnPageRot.visible, warnPageRot.text);

// スキャン模擬ほか。すべて実際のUIで開き、マウスドラッグで指定して保存する。
// 矩形は画面表示上のPDF座標（回転ページでは回転後の見た目の座標）。
const cases = [
  ["scan", [100, 300, 500, 430]],            // 1ページ=画像1枚＋不可視OCR
  ["scan-skewed", [100, 300, 500, 430]],     // 画像が3度斜め＋ページ外はみ出し
  ["scan-jpeg", [100, 300, 500, 430]],       // JPEG圧縮
  ["scan-ccitt", [100, 300, 500, 430]],      // 白黒CCITT Group 4
  ["scan-rotated", [370, 100, 500, 500]],    // ページ90度回転＋OCR
  ["image-rotated", [300, 100, 430, 500]],   // 画像自体が90度回転
  ["shared-image", [50, 150, 250, 215]],     // 同じXObjectの片方だけ
  ["scan-clipped", [100, 300, 500, 430]],    // クリッピングで見えていない中央
  ["scan-invisible", [100, 300, 500, 430]],  // 表示オフのレイヤー
  ["clip-hidden", [100, 600, 250, 680]],     // ページ外へはみ出した画像
  ["metadata", [40, 140, 555, 200]],         // メタデータ満載
];
const caseHashes = new Map(cases.map(([n]) => [n, hash(`${work}/${n}.pdf`)]));
for (const [name, rect] of cases) {
  await openPdf(name);
  await dragPdfRect(rect);
  check(`${name}: UIで矩形指定`, (await state()).rects.length === 1);
  await installSavePicker();
  await page.click("#save");
  await page.waitForFunction(() => window.__saved);
  const out = await page.evaluate(() => window.__saved);
  writeFileSync(`${work}/${name}-redacted.pdf`, Buffer.from(out.bytes));
  check(`${name}: 元ファイル不変`, hash(`${work}/${name}.pdf`) === caseHashes.get(name));
}


// --- 角度つきの黒塗り（scan-tilted） ---
// サンプル: 画像の中に、画面で時計回りに +2.5 度傾いたマゼンタの帯。
//   中心 (300,380)、中心線 y = 380 + (x-300)*tan(2.5度)、x=150..450、半厚30px。
// 黒塗り: 帯に重ねた 300x30 の矩形 (x=150..450, y=365..395) を 2.5 度回す。
//   回転後の四隅は (450.51,371.56) (449.20,401.53) (149.49,388.44) (150.80,358.47)、
//   外接矩形は x=149.49..450.51, y=358.47..401.53。
await openPdf("scan-tilted");
await dragPdfRect([150, 365, 450, 395]);
check("scan-tilted: UIで矩形指定", (await state()).rects[0][1].length === 1);
await clickPdf(300, 380); // 矩形の中心をクリックして選択
const angleUi = await page.evaluate(() => {
  const el = document.getElementById("angle");
  const disabledBefore = el.disabled;
  el.value = "2.5";
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return {
    disabledBefore, value: el.value,
    label: document.getElementById("angle-val").textContent,
    count: document.getElementById("count").textContent,
  };
});
const tiltedRect = (await state()).rects[0][1][0];
check("scan-tilted: 選択すると角度スライダーが有効", !angleUi.disabledBefore);
check("scan-tilted: #angle=2.5 で矩形の角度が2.5になる",
  tiltedRect[4] === 2.5, JSON.stringify(tiltedRect));
check("scan-tilted: カウント表示に角度が出る",
  angleUi.count.includes("2.5"), angleUi.count);
await installSavePicker();
await page.click("#save");
await page.waitForFunction(() => window.__saved);
const tiltedSaved = await page.evaluate(() => window.__saved);
writeFileSync(`${work}/scan-tilted-redacted.pdf`, Buffer.from(tiltedSaved.bytes));
// 新しく引く矩形は最後に使った角度を引き継ぐ
await dragPdfRect([120, 600, 240, 640]);
const inherited = (await state()).rects[0][1][1];
check("scan-tilted: 新規の矩形が角度を引き継ぐ",
  inherited && inherited[4] === 2.5, JSON.stringify(inherited));
await clickPdf(180, 620, { clickCount: 2 }); // 後片付け

// --- 角度つき矩形とベクター線画（vector-seal） ---
// 600x800のページに赤い正方形の輪郭（270..330, 350..410、線幅3）、
// 横線 (100,300)-(500,300)、文字 "SECRET TEXT" がある。
// [150,330,450,430] を2.5度回転した外接矩形は x=147.96..452.04,
// y=323.51..436.49。正方形は完全に入り、横線（y=300）は外に出る。
await openPdf("vector-seal");
check("vector-seal: 2ページ読み込み", (await state()).pages === 2);
await dragPdfRect([150, 330, 450, 430]);
check("vector-seal: UIで矩形指定", (await state()).rects[0][1].length === 1);
await clickPdf(300, 380); // 矩形の中心をクリックして選択
const sealUi = await page.evaluate(() => {
  const el = document.getElementById("angle");
  const disabledBefore = el.disabled;
  el.value = "2.5";
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return { disabledBefore, value: el.value,
    count: document.getElementById("count").textContent };
});
const sealRect = (await state()).rects[0][1][0];
check("vector-seal: 選択すると角度スライダーが有効", !sealUi.disabledBefore);
check("vector-seal: #angle=2.5 で矩形の角度が2.5になる",
  sealRect[4] === 2.5, JSON.stringify(sealRect));
check("vector-seal: カウント表示に角度が出る",
  sealUi.count.includes("2.5"), sealUi.count);
await installSavePicker();
await page.click("#save");
await page.waitForFunction(() => window.__saved);
const sealSaved = await page.evaluate(() => window.__saved);
writeFileSync(`${work}/vector-seal-redacted.pdf`, Buffer.from(sealSaved.bytes));
// キーボード: 角度スライダーにフォーカスがある間は→キーでページが変わらない
// （スライダーの値だけが0.1度動く）。入力欄の外では今までどおり動く。
await page.focus("#angle");
await page.keyboard.press("ArrowRight");
const afterKey = await page.evaluate(() => ({
  pageIndex: window.__redactTest.state().pageIndex,
  angle: window.__redactTest.state().rects[0][1][0][4],
  value: document.getElementById("angle").value,
}));
check("vector-seal: スライダーにフォーカス中の→でページが変わらない",
  afterKey.pageIndex === 0, JSON.stringify(afterKey));
check("vector-seal: →はスライダーの値（角度）だけを動かす",
  Math.abs(afterKey.angle - 2.6) < 1e-9, JSON.stringify(afterKey));
// ページをクリックすればスライダーからフォーカスが外れ、→でページが動く
await clickPdf(300, 380);
check("vector-seal: ページをクリックするとスライダーのフォーカスが外れる",
  (await page.evaluate(() => document.activeElement.id)) !== "angle");
await page.keyboard.press("ArrowRight");
check("vector-seal: フォーカスが外れていれば→でページ移動",
  (await state()).pageIndex === 1);
await page.keyboard.press("ArrowLeft");
// 角度を付けて回転後の外接矩形がページから出る場合は、中心を保って縮む
await dragPdfRect([150, 700, 450, 799]); // ページ下端に接する矩形
await clickPdf(300, 750);
const fitted = await page.evaluate(() => {
  const el = document.getElementById("angle");
  el.value = "10"; el.dispatchEvent(new Event("input", { bubbles: true }));
  return window.__redactTest.state();
});
const fitRect = fitted.rects[0][1][fitted.rects[0][1].length - 1];
const fitCx = (fitRect[0] + fitRect[2]) / 2, fitCy = (fitRect[1] + fitRect[3]) / 2;
const fitHw = (fitRect[2] - fitRect[0]) / 2, fitHh = (fitRect[3] - fitRect[1]) / 2;
const fitT = 10 * Math.PI / 180;
const fitBw = fitHw * Math.cos(fitT) + fitHh * Math.sin(fitT);
const fitBh = fitHw * Math.sin(fitT) + fitHh * Math.cos(fitT);
const fb = fitted.bounds;
check("vector-seal: 回転してページから出る矩形は中心を保って縮む",
  fitRect[4] === 10 && Math.abs(fitCx - 300) < 0.01
  && fitCx - fitBw >= fb[0] - 0.01 && fitCx + fitBw <= fb[2] + 0.01
  && fitCy - fitBh >= fb[1] - 0.01 && fitCy + fitBh <= fb[3] + 0.01,
  JSON.stringify(fitRect));
await clickPdf(300, 750, { clickCount: 2 }); // 後片付け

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
  saveOpts.startInIsOriginal && saveOpts.suggestedName === "sample_黒塗り.pdf",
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
