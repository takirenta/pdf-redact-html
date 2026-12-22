// PDF黒塗りツール（HTML単体版）
// デスクトップ版 pdf-redact の基本機能を、ブラウザ内だけで行う。
// PDFの読み込み・表示・黒塗りはすべて MuPDF.js (WebAssembly) が
// このページの中で処理する。通信は一切しない。
//
// 作業の順序は「まずページをまっすぐにする → まっすぐな四角で黒塗り」の2段。
// ページの直し方はページごとに覚える:
//   - 細かい傾き（デスキュー）: -10〜+10度を0.1刻みで合わせる
//   - 90度回転: 横向き印刷をスキャンしたページだけを90度単位で回す
// 保存時は、直したページの中身（コンテンツ）を行列で回して焼き込み、
// 90度回転はページの /Rotate に足す。見た目だけ直して保存で戻ることはない。
// そのうえで黒塗りを軸平行の矩形として applyRedactions するので、
// 罫線などの線画も含めてデータから消える。
//
// 保存は2ファイル同時に出す:
//   1. 黒塗り版 redact_<元名>.pdf … 下記のとおり物理的に削除した提出用
//   2. 確認用   redact_<元名>_check.pdf … 同じ範囲を半透明の黄色
//      マーカー（Square注釈）で示しただけの起案・内部確認用。
//      下の文字も画像もデータごと残っているので、透けて見える。
//      内部確認専用で、外部に出してはいけない（保存時の確認にも明記）。
//
// 黒塗りは見た目に黒い矩形を重ねるのではなく、保存時に
// PDFPage.applyRedactions() で該当領域のテキストを物理的に削除し、
// 画像は黒塗り範囲に覆われたピクセルだけを消去して、黒箱を焼き込む。
// そのため、1ページ全体が1枚の画像のスキャンPDFでも、範囲外は残る。
// 保存は garbage=4 + 圧縮で、未参照データの残骸も取り除く。
// あわせて、文書情報・XMP・添付ファイル・JavaScriptなどの
// 見えていないメタデータも、できるだけ削除する（scrubMetadata）。
//
// ライセンス: MuPDF を含むため、このファイル全体が
// GNU AGPL v3 以降の条件で配布される（ページ下部の表示を参照）。

import * as mupdf from "../vendor/dist/mupdf.js";

const $ = (id) => document.getElementById(id);
const els = {
  open: $("open"), save: $("save"), file: $("file"),
  prev: $("prev"), next: $("next"), pageLabel: $("page-label"),
  status: $("status"), stageWrap: $("stage-wrap"), stage: $("stage"),
  img: $("page-img"), overlay: $("overlay"), empty: $("empty"),
  count: $("count"),
  deskew: $("deskew"), deskewVal: $("deskew-val"), deskewZero: $("deskew-zero"),
  rotLeft: $("rot-left"), rotRight: $("rot-right"), fixLabel: $("fix-label"),
  zoomOut: $("zoom-out"), zoomIn: $("zoom-in"), zoomFit: $("zoom-fit"),
  zoomLabel: $("zoom-label"),
};

let doc = null;            // 表示用ドキュメント（変更しない）
let originalBytes = null;  // 元PDFのバイト列（保存時はこれを開き直す）
let originalName = "";
let originalHandle = null; // 元PDFのFileSystemFileHandle（保存先の既定に使う）
let pageIndex = 0;
let redactions = new Map(); // pageIndex -> [[x0,y0,x1,y1], ...] PDF座標（直したあとの座標系）
let corrections = new Map(); // pageIndex -> {fine, quarter}
                             // fine: 時計回りの補正角（度）。quarter: 右90度回転の回数 0..3
let scale = 1;              // 表示px / PDF pt
// ズーム: null は「全体」（画面に収まる倍率）。それ以外は段階式の
// 表示px / PDF pt そのもの（0.5〜3）。ページを切り替えても倍率は保つ。
const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
let zoom = null;
let fitScale = 1;           // 「全体」のときの scale（±ボタンの起点）
let bounds = [0, 0, 0, 0];  // 表示中ページの元の境界（PDF座標）
let viewBounds = [0, 0, 0, 0]; // 直したあとの表示の境界（矩形の座標系はこちら）
let selected = -1;          // 選択中の矩形index（表示中ページ）
let imageUrl = null;
let busy = false;

function setStatus(text) { els.status.textContent = text || ""; }
const tick = () => new Promise((r) => setTimeout(r, 0));

function totalRects() {
  let n = 0; for (const v of redactions.values()) n += v.length; return n;
}
function correctionOf(idx) {
  return corrections.get(idx) || { fine: 0, quarter: 0 };
}
function hasCorrections() {
  for (const c of corrections.values())
    if (c.fine || c.quarter) return true;
  return false;
}

// ---------- PDFを開く ----------

function openBytes(bytes) {
  // PDF形式でないものは開かない（先頭付近に %PDF- があること）
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  if (!head.includes("%PDF-")) throw new Error("not-pdf");
  const d = mupdf.Document.openDocument(bytes, "application/pdf");
  const pdf = d.asPDF();
  if (!pdf) { d.destroy(); throw new Error("not-pdf"); }
  if (pdf.needsPassword()) { pdf.destroy(); throw new Error("password"); }
  if (pdf.countPages() < 1) { pdf.destroy(); throw new Error("not-pdf"); }
  return pdf;
}

async function loadFile(file, handle = null) {
  if (!file || busy) return;
  busy = true; setStatus("読み込み中…"); await tick();
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let d;
    try {
      d = openBytes(bytes);
    } catch (e) {
      if (e && e.message === "password") {
        alert("この PDF はパスワードで保護されています。\nパスワードを解除してから開き直してください。");
      } else {
        alert("PDF を開けませんでした。\nファイルが破損しているか、PDF 形式ではない可能性があります。\n元のファイルを確認してください。");
      }
      return;
    }
    if (doc) doc.destroy();
    doc = d; originalBytes = bytes; originalName = file.name || "document.pdf";
    originalHandle = handle;
    pageIndex = 0; redactions = new Map(); corrections = new Map();
    selected = -1; zoom = null;
    document.title = "PDF黒塗りツール - " + originalName;
    drawPage();
  } finally { busy = false; setStatus(""); }
}

// ---------- ページ表示 ----------

// 直したあとの見た目を作る。元のページ画像を、ページと同じ大きさの
// キャンバス（90度回転時は縦横を入れ替えた大きさ）へ、中心まわりに
// 合計角度だけ回して描く。はみ出した角は切り落とされ、足りない角は
// 白くなる。これは保存時の焼き込み（中身の回転＋/Rotate）と同じ姿。
function makeViewImage(pngBytes, pw, ph, corr, rs, done) {
  if (!corr.fine && !corr.quarter) { done(pngBytes); return; }
  const url = URL.createObjectURL(new Blob([pngBytes], { type: "image/png" }));
  const img = new Image();
  img.onload = () => {
    const swap = corr.quarter % 2 === 1;
    const vw = swap ? ph : pw, vh = swap ? pw : ph;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(vw * rs));
    canvas.height = Math.max(1, Math.round(vh * rs));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((corr.quarter * 90 + corr.fine) * Math.PI / 180);
    ctx.drawImage(img, -img.width / 2, -img.height / 2);
    URL.revokeObjectURL(url);
    canvas.toBlob((b) => {
      if (!b) { done(pngBytes); return; }
      b.arrayBuffer().then((ab) => done(new Uint8Array(ab)));
    }, "image/png");
  };
  img.onerror = () => { URL.revokeObjectURL(url); done(pngBytes); };
  img.src = url;
}

function drawPage() {
  selected = -1;
  if (!doc) {
    els.empty.style.display = ""; els.stage.style.display = "none";
    els.pageLabel.textContent = "PDFを開いてください";
    els.count.textContent = "";
    syncFixUI();
    return;
  }
  const corr = correctionOf(pageIndex);
  const page = doc.loadPage(pageIndex);
  let png;
  try {
    bounds = page.getBounds();
    const pw = bounds[2] - bounds[0], ph = bounds[3] - bounds[1];
    const swap = corr.quarter % 2 === 1;
    const vw = swap ? ph : pw, vh = swap ? pw : ph;
    viewBounds = [bounds[0], bounds[1], bounds[0] + vw, bounds[1] + vh];
    const cw = Math.max(els.stageWrap.clientWidth - 16, 100);
    const ch = Math.max(els.stageWrap.clientHeight - 16, 100);
    fitScale = Math.min(cw / vw, ch / vh);
    scale = zoom === null ? fitScale : zoom;
    // 表示より細かく描いて、拡大しても粗くならないようにする
    const rs = scale * Math.min(window.devicePixelRatio || 1, 2);
    const pix = page.toPixmap(mupdf.Matrix.scale(rs, rs),
      mupdf.ColorSpace.DeviceRGB, false);
    png = pix.asPNG().slice();
    pix.destroy();
    els.stage.style.width = (vw * scale) + "px";
    els.stage.style.height = (vh * scale) + "px";
    const myPage = pageIndex, myCorr = { ...corr };
    makeViewImage(png, pw, ph, myCorr, rs, (bytes) => {
      // 描いている間にページや補正が変わっていたら捨てる
      if (!doc || pageIndex !== myPage) return;
      const now = correctionOf(pageIndex);
      if (now.fine !== myCorr.fine || now.quarter !== myCorr.quarter) return;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      imageUrl = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      els.img.src = imageUrl;
    });
  } finally { page.destroy(); }
  els.empty.style.display = "none"; els.stage.style.display = "";
  els.pageLabel.textContent = `${pageIndex + 1} / ${doc.countPages()} ページ`;
  syncFixUI();
  drawRects();
}

function drawRects() {
  els.overlay.textContent = "";
  const rects = redactions.get(pageIndex) || [];
  rects.forEach((r, i) => {
    const d = document.createElement("div");
    d.className = "rect" + (i === selected ? " selected" : "");
    d.style.left = ((r[0] - viewBounds[0]) * scale) + "px";
    d.style.top = ((r[1] - viewBounds[1]) * scale) + "px";
    d.style.width = ((r[2] - r[0]) * scale) + "px";
    d.style.height = ((r[3] - r[1]) * scale) + "px";
    els.overlay.appendChild(d);
  });
  const n = totalRects();
  els.count.textContent = !n ? "" : `黒塗り ${n} か所`;
}

// ページの直しUI（傾きスライダーと回転ボタン）は表示中ページの補正を出す。
function syncFixUI() {
  const c = correctionOf(pageIndex);
  const has = !!doc;
  els.deskew.disabled = !has;
  els.deskewZero.disabled = !has;
  els.rotLeft.disabled = !has;
  els.rotRight.disabled = !has;
  els.deskew.value = String(c.fine);
  els.deskewVal.textContent = c.fine.toFixed(1) + "°";
  els.fixLabel.textContent = !has ? ""
    : c.quarter ? `このページ: 右へ${c.quarter * 90}°回転中`
    : "";
  syncZoomUI();
}

// ズーム操作（−／＋／全体）。拡大したときはステージ領域が
// スクロールするので、見たい所はスクロールバーやホイールで動かす。
// 黒塗りのドラッグ描画はステージ上の操作のまま変えない。
function syncZoomUI() {
  const has = !!doc;
  const cur = zoom === null ? fitScale : zoom;
  els.zoomLabel.textContent = zoom === null ? "全体"
    : Math.round(zoom * 100) + "%";
  els.zoomIn.disabled = !has || !ZOOM_STEPS.some((s) => s > cur + 1e-9);
  els.zoomOut.disabled = !has || !ZOOM_STEPS.some((s) => s < cur - 1e-9);
  els.zoomFit.disabled = !has || zoom === null;
}

function setZoom(next) {
  if (!doc || next === zoom) return;
  // 画面の中心に見えている場所が、倍率を変えてもだいたい保たれるように
  const wrap = els.stageWrap;
  const fx = wrap.scrollWidth > 0
    ? (wrap.scrollLeft + wrap.clientWidth / 2) / wrap.scrollWidth : 0.5;
  const fy = wrap.scrollHeight > 0
    ? (wrap.scrollTop + wrap.clientHeight / 2) / wrap.scrollHeight : 0.5;
  zoom = next;
  drawPage();
  requestAnimationFrame(() => {
    wrap.scrollLeft = fx * wrap.scrollWidth - wrap.clientWidth / 2;
    wrap.scrollTop = fy * wrap.scrollHeight - wrap.clientHeight / 2;
  });
}

els.zoomIn.addEventListener("click", () => {
  const cur = zoom === null ? fitScale : zoom;
  const next = ZOOM_STEPS.find((s) => s > cur + 1e-9);
  if (next !== undefined) setZoom(next);
});
els.zoomOut.addEventListener("click", () => {
  const cur = zoom === null ? fitScale : zoom;
  const prev = [...ZOOM_STEPS].reverse().find((s) => s < cur - 1e-9);
  if (prev !== undefined) setZoom(prev);
});
els.zoomFit.addEventListener("click", () => setZoom(null));

// 補正を変えると、そのページに置いた黒塗り範囲は座標がずれて
// 隠したい場所を外す恐れがあるので、そのページの分だけ消す。
function setCorrection(idx, corr) {
  const old = correctionOf(idx);
  if (old.fine === corr.fine && old.quarter === corr.quarter) return;
  if (corr.fine || corr.quarter) corrections.set(idx, { ...corr });
  else corrections.delete(idx);
  if (redactions.has(idx)) {
    redactions.delete(idx);
    if (idx === pageIndex) selected = -1;
    setStatus("ページの直し方を変えたので、このページの黒塗り範囲は消しました。先にページを直してから範囲を指定してください。");
  }
}

function prevPage() { if (doc && pageIndex > 0) { pageIndex--; drawPage(); } }
function nextPage() {
  if (doc && pageIndex < doc.countPages() - 1) { pageIndex++; drawPage(); }
}

// ---------- 矩形の操作 ----------

let drag = null; // {x, y, moved, draft}
let lastClick = null;

function stagePos(e) {
  const r = els.stage.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

function rectAt(x, y) {
  const rects = redactions.get(pageIndex) || [];
  const px = viewBounds[0] + x / scale, py = viewBounds[1] + y / scale;
  for (let i = rects.length - 1; i >= 0; i--) {
    const r = rects[i];
    if (px >= r[0] - 2 / scale && px <= r[2] + 2 / scale &&
        py >= r[1] - 2 / scale && py <= r[3] + 2 / scale) return i;
  }
  return -1;
}

function deleteRect(i) {
  const rects = redactions.get(pageIndex) || [];
  if (i < 0 || i >= rects.length) return;
  rects.splice(i, 1);
  if (!rects.length) redactions.delete(pageIndex);
  selected = -1; drawRects();
}

els.stage.addEventListener("pointerdown", (e) => {
  if (!doc || e.button !== 0) return;
  // ページをクリックしたら、ヘッダーの入力欄（傾きスライダー）から
  // フォーカスを外す。スライダーにフォーカスが残ったままだと、
  // Delete や ← / → がページではなくスライダーの操作になってしまう。
  const ae = document.activeElement;
  if (ae && ae !== document.body && typeof ae.blur === "function") ae.blur();
  const [x, y] = stagePos(e);
  drag = { x, y, moved: false, draft: null };
  els.stage.setPointerCapture(e.pointerId);
  e.preventDefault();
});

els.stage.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const [x, y] = stagePos(e);
  if (Math.abs(x - drag.x) > 3 || Math.abs(y - drag.y) > 3) drag.moved = true;
  if (!drag.moved) return;
  if (!drag.draft) {
    drag.draft = document.createElement("div");
    drag.draft.className = "draft";
    els.overlay.appendChild(drag.draft);
  }
  const d = drag.draft;
  d.style.left = Math.min(drag.x, x) + "px";
  d.style.top = Math.min(drag.y, y) + "px";
  d.style.width = Math.abs(x - drag.x) + "px";
  d.style.height = Math.abs(y - drag.y) + "px";
});

els.stage.addEventListener("pointerup", (e) => {
  if (!drag) return;
  const [x, y] = stagePos(e);
  const d = drag; drag = null;
  if (d.draft) d.draft.remove();
  if (!d.moved) {
    // ダブルクリック（pointerdownのpreventDefaultでdblclickが
    // 来ないブラウザがあるため、ここでも判定する）
    const now = performance.now();
    if (lastClick && now - lastClick.t < 400 &&
        Math.abs(x - lastClick.x) < 6 && Math.abs(y - lastClick.y) < 6) {
      lastClick = null; deleteRect(rectAt(x, y)); return;
    }
    lastClick = { t: now, x, y };
    selected = rectAt(x, y); drawRects(); return;
  }
  lastClick = null;
  let x0 = Math.min(d.x, x), x1 = Math.max(d.x, x);
  let y0 = Math.min(d.y, y), y1 = Math.max(d.y, y);
  if (x1 - x0 < 3 || y1 - y0 < 3) return;
  // PDF座標（直したあとのページの座標系）へ変換し、ページ内へ切り詰める
  const r = [
    Math.max(viewBounds[0] + x0 / scale, viewBounds[0]),
    Math.max(viewBounds[1] + y0 / scale, viewBounds[1]),
    Math.min(viewBounds[0] + x1 / scale, viewBounds[2]),
    Math.min(viewBounds[1] + y1 / scale, viewBounds[3]),
  ];
  if (r[2] <= r[0] || r[3] <= r[1]) return;
  if (!redactions.has(pageIndex)) redactions.set(pageIndex, []);
  redactions.get(pageIndex).push(r);
  selected = redactions.get(pageIndex).length - 1;
  drawRects();
});

els.stage.addEventListener("dblclick", (e) => {
  if (!doc) return;
  const [x, y] = stagePos(e);
  deleteRect(rectAt(x, y));
});

els.deskew.addEventListener("input", () => {
  if (!doc) return;
  let deg = Number(els.deskew.value) || 0;
  if (Math.abs(deg) <= 0.2) { deg = 0; els.deskew.value = "0"; } // 0付近は吸着
  const c = correctionOf(pageIndex);
  setCorrection(pageIndex, { fine: deg, quarter: c.quarter });
  drawPage();
});

els.deskewZero.addEventListener("click", () => {
  if (!doc) return;
  const c = correctionOf(pageIndex);
  setCorrection(pageIndex, { fine: 0, quarter: c.quarter });
  drawPage();
});

els.rotRight.addEventListener("click", () => {
  if (!doc) return;
  const c = correctionOf(pageIndex);
  setCorrection(pageIndex,
    { fine: c.fine, quarter: (c.quarter + 1) % 4 });
  drawPage();
});
els.rotLeft.addEventListener("click", () => {
  if (!doc) return;
  const c = correctionOf(pageIndex);
  setCorrection(pageIndex,
    { fine: c.fine, quarter: (c.quarter + 3) % 4 });
  drawPage();
});

// ---------- 保存 ----------

// ---------- メタデータの削除 ----------
//
// MuPDF.js には scrub 相当のAPIが無いので、辞書を直接掃除する。
// 消すもの: 文書情報（題名・作成者・日時・カスタム項目など全部）、
// XMPメタデータ、PieceInfo、サムネイル、文書ID、添付ファイル、
// JavaScriptと自動実行アクション、XFA、構造ツリー（代替テキスト）、
// 署名、注釈のコメント・作者・日時、フォームのツールチップなど。
// 残すもの: ページの見える内容、しおり、リンク先、フォームの値、
// 注釈の見た目、レイヤー設定、フォント名など。

function resolveObj(obj) {
  // 無いキーの get() は Null を返し、その resolve() は例外になる
  return obj && !obj.isNull() ? obj.resolve() : null;
}
function nameOf(obj) {
  const r = resolveObj(obj);
  return r && r.isName() ? r.asName() : "";
}
function isJavaScriptAction(obj) {
  const r = resolveObj(obj);
  return !!(r && r.isDictionary() && nameOf(r.get("S")) === "JavaScript");
}

const ANNOT_SUBTYPES = new Set(["Text", "Link", "FreeText", "Line", "Square",
  "Circle", "Polygon", "PolyLine", "Highlight", "Underline", "Squiggly",
  "StrikeOut", "Stamp", "Caret", "Ink", "Popup", "FileAttachment", "Sound",
  "Movie", "RichMedia", "Widget", "Screen", "PrinterMark", "TrapNet",
  "Watermark", "3D", "Projection", "Redact"]);
// 添付やメディアそのものを持つ注釈は、注釈ごと外す
const DROP_ANNOTS = new Set(["FileAttachment", "Sound", "Movie",
  "RichMedia", "Screen", "3D"]);

function scrubDict(d) {
  // どの辞書にあっても見えていないメタデータ
  for (const k of ["Metadata", "PieceInfo", "Thumb", "AF", "AA",
                   "LastModified", "XFA", "TU", "SpiderInfo", "Legal"])
    d.delete(k);
  // JavaScriptアクションへの参照を外す（リンク等の通常アクションは残す）
  for (const k of ["A", "Next", "OpenAction"])
    if (isJavaScriptAction(d.get(k))) d.delete(k);
  const type = nameOf(d.get("Type")), subtype = nameOf(d.get("Subtype"));
  if (type === "Annot" || ANNOT_SUBTYPES.has(subtype)) {
    // 注釈の見た目（AP）は残し、コメント・作者・日時などを消す
    for (const k of ["Contents", "RC", "T", "M", "CreationDate", "Subj",
                     "NM", "IRT", "Popup", "FS", "Sound", "Movie"])
      d.delete(k);
  }
  if (type === "Filespec") d.delete("EF");
  if (type === "Page") d.delete("ID");
  if (nameOf(d.get("FT")) === "Sig") d.delete("V"); // 署名（編集で無効になる）
  if (type === "Sig")
    for (const k of ["Contents", "Cert", "Name", "M", "Reason", "Location",
                     "ContactInfo", "ByteRange"]) d.delete(k);
}

function scrubMetadata(out) {
  const trailer = out.getTrailer();
  trailer.delete("Info"); // 文書情報ごと（カスタム項目も含む）
  trailer.delete("ID");   // 文書ID（保存時に再生成されない）
  const root = resolveObj(trailer.get("Root"));
  if (root && root.isDictionary()) {
    for (const k of ["Info", "Metadata", "PieceInfo", "OpenAction", "AA",
                     "StructTreeRoot", "MarkInfo", "Legal", "SpiderInfo",
                     "Collection", "DSS", "Perms", "AF", "Threads",
                     "Requirements", "NeedsRendering"])
      root.delete(k);
    const names = resolveObj(root.get("Names"));
    if (names && names.isDictionary())
      // しおりの飛び先（Dests）や見た目（AP）は残す
      for (const k of ["JavaScript", "EmbeddedFiles", "AlternatePresentations",
                       "Renditions", "IDS", "URLS", "Templates"])
        names.delete(k);
    const form = resolveObj(root.get("AcroForm"));
    if (form && form.isDictionary()) { form.delete("XFA"); form.delete("SigFlags"); }
  }
  // ページと注釈を1つずつ掃除し、添付・メディア注釈は注釈ごと外す。
  // 全オブジェクトを列挙して舐める方法は取らない。MuPDF.js では、
  // 黒塗り後に全ての間接オブジェクトを resolve して回ると、
  // 複数ページの大きなスキャン画像のストリームが落ちるため。
  for (let i = 0; i < out.countPages(); i++) {
    const page = resolveObj(out.findPage(i));
    if (page && page.isDictionary()) scrubDict(page);
    const annots = page && resolveObj(page.get("Annots"));
    if (!annots || !annots.isArray()) continue;
    for (let j = annots.length - 1; j >= 0; j--) {
      const a = resolveObj(annots.get(j));
      if (a && a.isDictionary()) {
        scrubDict(a);
        if (DROP_ANNOTS.has(nameOf(a.get("Subtype"))))
          annots.delete(j);
      }
    }
  }
}

// ---------- ページの直しを保存へ焼き込む ----------

// ページの見える範囲（CropBox、無ければMediaBox）を PDF の素の座標
// （左下原点・y上向き）で返す。継承も見る。
function pageBoxNative(pageObj, key) {
  const box = resolveObj(pageObj.getInheritable(key));
  if (!box || !box.isArray() || box.length < 4) return null;
  const v = [];
  for (let i = 0; i < 4; i++) {
    const n = resolveObj(box.get(i));
    if (!n || !n.isNumber()) return null;
    v.push(n.asNumber());
  }
  return v;
}

// 細かい傾き: ページの中身全体を、中心まわりに回す行列で包む。
// PDF素の座標では、画面で時計回りに θ 回すのは角度 -θ の行列になる
// （実測で確認済み: 素の角度 +10 の行列で、見た目は反時計回りに10度回る）。
// ページの大きさは変えないので、回した分だけ角が少し欠け、
// 反対側の角には白い三角が出る（プレビューと同じ姿になる）。
// 回す前に、もともと見えていた範囲（CropBox、無ければMediaBox）で
// 切り取る（re W n）。切り取らずに回すと、ページの外に隠れていた
// 部分（はみ出した画像の端やページ外の文字・図形）が回転で
// 白い三角の領域へ入り、保存後に見えるようになってしまうため。
// 切り取りの矩形は、回転の行列（cm）を入れた後に、元の範囲の
// 座標のまま指定する。PDFの切り取り範囲は指定した時点の座標系で
// 固定されるので、これで切り取り範囲ごと中身と一緒に回り、
// もともと見えていた部分だけが回って出てくる。cm より前に
// 指定すると切り取り範囲はページの枠に固定され、効果が無い
// （実測で確認済み）。見えていた内容の見た目や白い三角の
// 出方は変わらない。
function applyFineAngle(out, pageObj, fine) {
  const box = pageBoxNative(pageObj, "CropBox") ||
              pageBoxNative(pageObj, "MediaBox");
  if (!box) return;
  const cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2;
  const a = -fine * Math.PI / 180;
  const cos = Math.cos(a), sin = Math.sin(a);
  const e = cx - cos * cx + sin * cy;
  const f = cy - sin * cx - cos * cy;
  const num = (n) => {
    const s = n.toFixed(6).replace(/0+$/, "").replace(/\.$/, ".0");
    return s;
  };
  // 中身のストリームを全部つなぎ、行列で包んだ新しいストリームにする。
  // ストリームは resolve せず間接参照のまま読む（resolve すると
  // MuPDF.js ではストリームとして読めなくなることを実測で確認済み）。
  const cont = pageObj.get("Contents");
  if (!cont || cont.isNull()) return;
  const rc = resolveObj(cont);
  const parts = [];
  const enc = new TextEncoder();
  if (rc && rc.isArray()) {
    for (let i = 0; i < rc.length; i++)
      parts.push(rc.get(i).readStream().asUint8Array().slice());
  } else {
    parts.push(cont.readStream().asUint8Array().slice());
  }
  let total = 0; for (const p of parts) total += p.length;
  const clip = `${num(box[0])} ${num(box[1])} ${num(box[2] - box[0])} ` +
    `${num(box[3] - box[1])} re W n\n`;
  const pre = enc.encode(
    `q ${num(cos)} ${num(sin)} ${num(-sin)} ${num(cos)} ${num(e)} ${num(f)} cm ${clip}`);
  const post = enc.encode("\nQ\n");
  const merged = new Uint8Array(pre.length + total + post.length);
  merged.set(pre, 0);
  let off = pre.length;
  for (const p of parts) { merged.set(p, off); off += p.length; }
  merged.set(post, off);
  const streamObj = out.addStream(merged, out.newDictionary());
  pageObj.put("Contents", streamObj);
}

// 直したページを先に焼き込んでから、黒塗りをかける。
// 90度回転は /Rotate へ足す（/Rotate は90度単位しか持てないが、
// 90度回転そのものはそれで正確に表せる）。/Rotate はページの
// 見える範囲（CropBox）ごと回すので、ページ外の隠れた部分が
// 見えるようになることはなく、切り取りは要らない（実測済み）。
function applyCorrections(out) {
  for (const [idx, c] of corrections) {
    if (!c.fine && !c.quarter) continue;
    const pageObj = resolveObj(out.findPage(idx));
    if (!pageObj || !pageObj.isDictionary()) continue;
    if (c.fine) applyFineAngle(out, pageObj, c.fine);
    if (c.quarter) {
      const curObj = resolveObj(pageObj.getInheritable("Rotate"));
      const cur = curObj && curObj.isNumber() ? curObj.asNumber() : 0;
      const next = (((cur + c.quarter * 90) % 360) + 360) % 360;
      pageObj.put("Rotate", out.newInteger(next));
    }
  }
}

function addRedactAnnot(page, rect) {
  const a = page.createAnnotation("Redact");
  a.setRect(rect);
  a.update();
  a.destroy();
}

// 確認用の透かし画像（ページ全面・透明PNG）を Canvas で作る。
// ページ中央に斜めに薄く「確認用」を1つだけ＋右上に小さくラベル。
// 文字はブラウザ側のフォントで描くので日本語でも化けない。
// 注釈ではなく本文の画像として焼き込むのは、注釈だとビューアの
// 設定で消せたり印刷に出なかったりして、注意喚起にならないため。
function makeWatermarkPNG(wpt, hpt) {
  return new Promise((done) => {
    const S = 2; // 144dpi相当
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(wpt * S));
    canvas.height = Math.max(1, Math.round(hpt * S));
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    // ページ中央に1つだけ、斜めに薄く
    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(-30 * Math.PI / 180);
    const fs = Math.min(wpt, hpt) * 0.16 * S;
    ctx.font = `bold ${fs}px "Yu Gothic UI", "Hiragino Sans", sans-serif`;
    ctx.fillStyle = "rgba(204, 0, 0, 0.07)";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText("確認用", 0, 0);
    ctx.restore();
    // 右上に小さく「確認用・提出不可」
    ctx.font = `bold ${11 * S}px "Yu Gothic UI", "Hiragino Sans", sans-serif`;
    ctx.fillStyle = "rgba(204, 0, 0, 0.65)";
    ctx.textAlign = "right"; ctx.textBaseline = "top";
    ctx.fillText("確認用・提出不可", canvas.width - 10 * S, 8 * S);
    canvas.toBlob((b) => {
      if (!b) { done(null); return; }
      b.arrayBuffer().then((ab) => done(new Uint8Array(ab)));
    }, "image/png");
  });
}

// 表示中ドキュメントのページ寸法ごとに透かし画像を用意する
async function buildWatermarks() {
  const map = new Map();
  for (let i = 0; i < doc.countPages(); i++) {
    const page = doc.loadPage(i);
    try {
      const b = page.getBounds();
      const key = `${b[2] - b[0]}x${b[3] - b[1]}`;
      if (!map.has(key))
        map.set(key, await makeWatermarkPNG(b[2] - b[0], b[3] - b[1]));
    } finally { page.destroy(); }
  }
  return map;
}

// 透かし画像をページの本文（コンテンツ）の最後に描く。
// ページの直しの回転ラッパーの外側に足すので、透かしはページの
// 枠に対してまっすぐ（斜め模様は画像自体の中）になる。
function stampWatermark(out, pageObj, png) {
  const box = pageBoxNative(pageObj, "CropBox") ||
              pageBoxNative(pageObj, "MediaBox");
  if (!box || !png) return;
  const img = new mupdf.Image(png);
  const ref = out.addImage(img);
  img.destroy();
  let res = resolveObj(pageObj.get("Resources"));
  if (!res || !res.isDictionary()) {
    res = out.newDictionary();
    pageObj.put("Resources", res);
  }
  let xo = resolveObj(res.get("XObject"));
  if (!xo || !xo.isDictionary()) {
    xo = out.newDictionary();
    res.put("XObject", xo);
  }
  xo.put("WmImg", ref);
  const w = box[2] - box[0], h = box[3] - box[1];
  const num = (n) => n.toFixed(4).replace(/0+$/, "").replace(/\.$/, ".0");
  const stream = out.addStream(new TextEncoder().encode(
    `q ${num(w)} 0 0 ${num(h)} ${num(box[0])} ${num(box[1])} cm /WmImg Do Q\n`),
    out.newDictionary());
  const cont = pageObj.get("Contents");
  const rc = resolveObj(cont);
  if (rc && rc.isArray()) {
    rc.push(stream);
  } else if (cont && !cont.isNull()) {
    const arr = out.newArray();
    arr.push(cont);
    arr.push(stream);
    pageObj.put("Contents", arr);
  } else {
    pageObj.put("Contents", stream);
  }
}

// 確認用（黄色マーカー版）を作る。ページの直しは黒塗り版と同じに
// 焼き込むが、範囲には黒塗りをかけず、半透明の黄色マーカー注釈を
// 置くだけにする。下の文字・画像はデータごと残るので、受け取った
// 人は透かして中身を確認できる。逆に言えば中身は消えていないので、
// このファイルは内部確認専用。
// あわせて全ページ中央に「確認用」の透かしを薄く焼き込む。
function makeReviewBytes(watermarks) {
  const out = openBytes(originalBytes);
  try {
    applyCorrections(out);
    for (const [idx, rects] of redactions) {
      if (!rects.length) continue;
      const page = out.loadPage(idx);
      try {
        for (const r of rects) {
          const a = page.createAnnotation("Square");
          a.setRect([r[0], r[1], r[2], r[3]]);
          a.setInteriorColor([1, 1, 0]); // 中は黄色
          a.setColor([0.85, 0.65, 0]);    // 枠は濃い黄色
          a.setBorderWidth(1.5);
          a.setOpacity(0.45);            // 半透明で下が透ける
          a.update();
          a.destroy();
        }
      } finally { page.destroy(); }
    }
    if (watermarks) {
      for (let i = 0; i < out.countPages(); i++) {
        const pageObj = resolveObj(out.findPage(i));
        if (!pageObj || !pageObj.isDictionary()) continue;
        const box = pageBoxNative(pageObj, "CropBox") ||
                    pageBoxNative(pageObj, "MediaBox");
        if (!box) continue;
        stampWatermark(out, pageObj,
          watermarks.get(`${box[2] - box[0]}x${box[3] - box[1]}`));
      }
    }
    scrubMetadata(out);
    const buf = out.saveToBuffer("garbage=4,compress");
    const bytes = buf.asUint8Array().slice();
    buf.destroy();
    return bytes;
  } finally { out.destroy(); }
}

function makeRedactedBytes() {
  // 元のバイト列を開き直して処理する。表示中のドキュメントも
  // 元ファイルも変更されない。
  const out = openBytes(originalBytes);
  try {
    // 先にページの直しを焼き込む。こうすると、このあと loadPage する
    // ページの座標系が、画面で見ている直したあとの姿と一致する。
    applyCorrections(out);
    for (const [idx, rects] of redactions) {
      if (!rects.length) continue;
      const page = out.loadPage(idx);
      try {
        for (const r of rects) addRedactAnnot(page, [r[0], r[1], r[2], r[3]]);
        // 黒箱あり／画像は覆われたピクセルだけ消去／線画は覆われたもの／文字削除
        page.applyRedactions(true,
          mupdf.PDFPage.REDACT_IMAGE_PIXELS,
          mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED,
          mupdf.PDFPage.REDACT_TEXT_REMOVE);
      } finally { page.destroy(); }
    }
    scrubMetadata(out);
    const buf = out.saveToBuffer("garbage=4,compress");
    const bytes = buf.asUint8Array().slice();
    buf.destroy();
    return bytes;
  } finally { out.destroy(); }
}

function downloadBytes(name, bytes) {
  const url = URL.createObjectURL(
    new Blob([bytes], { type: "application/pdf" }));
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// 1ファイルを保存する。guards は「選んではいけない既存ファイル」の
// 一覧（{handle, restore, what}）。保存ダイアログは選ばれた既存
// ファイルをその場で空にする仕様なので、guard と同じファイルが
// 選ばれたら restore の内容を書き戻してから断る。
// 戻り値: {kind: "picker"|"download"|"abort"|"forbidden", name, handle?, guard?}
async function saveOne(name, bytes, guards) {
  let handle = null;
  if (window.showSaveFilePicker) {
    try {
      const opts = {
        suggestedName: name,
        types: [{ description: "PDFファイル",
                  accept: { "application/pdf": [".pdf"] } }],
      };
      // 元PDFのハンドルがあれば、そのフォルダから開く
      if (originalHandle) opts.startIn = originalHandle;
      handle = await window.showSaveFilePicker(opts);
      name = handle.name || name;
    } catch (e) {
      if (e && e.name === "AbortError") return { kind: "abort", name };
      handle = null; // 使えなければダウンロードへ（2つ目の保存で
                     // ユーザー操作の有効期限が切れた場合もここへ落ちる）
    }
  }
  if (!handle) { downloadBytes(name, bytes); return { kind: "download", name }; }
  for (const g of guards) {
    if (g.handle && handle.isSameEntry &&
        await handle.isSameEntry(g.handle)) {
      const w = await handle.createWritable();
      await w.write(g.restore); await w.close();
      return { kind: "forbidden", name, guard: g };
    }
  }
  const w = await handle.createWritable();
  await w.write(bytes); await w.close();
  return { kind: "picker", name, handle };
}

async function save() {
  if (busy) return;
  if (!doc) { alert("先に PDF を開いてください。"); return; }
  if (!totalRects() && !hasCorrections() &&
      !confirm("黒塗り範囲が指定されていません。\nこのまま黒塗りなしの PDF を保存しますか？")) return;
  const base = originalName.replace(/\.pdf$/i, "");
  const blackName = "redact_" + base + ".pdf";
  const reviewName = "redact_" + base + "_check.pdf";
  const dual = totalRects() > 0;
  const msg = dual
    ? `2つの PDF を保存しますか？\n\n黒塗り（提出用）: ${blackName}\n確認用（黄色マーカー）: ${reviewName}\n\n確認用は下の文字や画像が透けて見え、データも残っています。\n全ページに「確認用」の透かしが入りますが、起案・内部確認だけに使い、外部には出さないでください。\n（元のファイルとは別の名前で保存してください。メタデータも削除されます）`
    : `黒塗りを適用した PDF を保存しますか？\n\n${blackName}\n（元のファイルとは別の名前で保存してください。メタデータも削除されます）`;
  if (!confirm(msg)) return;
  busy = true; setStatus("黒塗りを適用中…"); await tick();
  try {
    // 保存ダイアログは、選ばれた既存ファイルをその場で空にする仕様。
    // 処理に失敗して空のまま残さないよう、先に2つとも中身を作り切る。
    const blackBytes = makeRedactedBytes();
    const reviewBytes = dual ? makeReviewBytes(await buildWatermarks()) : null;
    setStatus("保存中…"); await tick();
    const r1 = await saveOne(blackName, blackBytes,
      [{ handle: originalHandle, restore: originalBytes, what: "元のファイル" }]);
    if (r1.kind === "abort") { setStatus(""); return; }
    if (r1.kind === "forbidden") {
      alert("元のファイルには上書きできません。\n元の内容はそのまま戻しました。別の名前で保存してください。");
      setStatus("");
      return;
    }
    if (!dual) { setStatus("保存しました: " + r1.name); return; }
    const guards = [{ handle: originalHandle, restore: originalBytes, what: "元のファイル" }];
    if (r1.handle) guards.push({ handle: r1.handle, restore: blackBytes, what: "黒塗り版" });
    const r2 = await saveOne(reviewName, reviewBytes, guards);
    if (r2.kind === "abort") {
      setStatus("黒塗り版は保存しました: " + r1.name + "（確認用はキャンセルされました）");
      return;
    }
    if (r2.kind === "forbidden") {
      alert(`${r2.guard.what}と同じファイルが選ばれたので、確認用は保存しませんでした。\n選ばれたファイルの内容はそのまま戻しました。\n黒塗り版は保存済みです: ${r1.name}`);
      setStatus("黒塗り版は保存しました: " + r1.name);
      return;
    }
    setStatus(`保存しました: ${r1.name} / ${r2.name}`);
  } catch (e) {
    alert("黒塗り処理に失敗しました: " + (e && e.message ? e.message : e));
    setStatus("");
  } finally { busy = false; }
}

// ---------- イベント ----------

async function pickPdf() {
  // File System Access API が使えれば、元PDFのハンドルを保持する。
  // ブラウザはパスを渡さないが、保存ダイアログの startIn に
  // ハンドルを渡すと、元PDFのあるフォルダから開ける。
  if (window.showOpenFilePicker) {
    try {
      const [handle] = await window.showOpenFilePicker({
        multiple: false,
        types: [{ description: "PDFファイル",
                  accept: { "application/pdf": [".pdf"] } }],
      });
      if (handle) await loadFile(await handle.getFile(), handle);
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return; // キャンセルはエラーではない
      // 使えない環境では通常のファイル選択へ落とす
    }
  }
  els.file.click();
}

els.open.addEventListener("click", pickPdf);
els.file.addEventListener("change", () => {
  loadFile(els.file.files[0]); els.file.value = "";
});
els.save.addEventListener("click", save);
els.prev.addEventListener("click", prevPage);
els.next.addEventListener("click", nextPage);

document.addEventListener("keydown", (e) => {
  const t = e.target;
  // 入力欄（傾きスライダーなど）にフォーカスがあるときは、
  // その要素の操作を邪魔しないよう Delete/←/→ を無視する。
  // ファイルを開く・保存は入力中でも使えるように残す。
  const inField = !!(t && (t.isContentEditable ||
    /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || "")));
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") {
    e.preventDefault(); pickPdf();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
    e.preventDefault(); save();
  } else if (inField) return;
  else if (e.key === "Delete" || e.key === "Backspace") {
    if (doc && selected >= 0) { e.preventDefault(); deleteRect(selected); }
  } else if (e.key === " " || e.code === "Space") {
    // 左手の親指でページめくり。右手はマウスに置いたままにする。
    // ボタンにフォーカスがあっても、そのボタンの実行には使わない
    // （keyup 側でも抑止する）。
    if (doc) {
      e.preventDefault();
      if (e.shiftKey) prevPage(); else nextPage();
    }
  } else if (e.key === "ArrowLeft") prevPage();
  else if (e.key === "ArrowRight") nextPage();
});

// スペースはボタンの上では keyup で click が発火する。ページめくりに
// 使ったスペースで「保存」「開く」等が誤作動しないよう keyup も抑える。
document.addEventListener("keyup", (e) => {
  const t = e.target;
  const inField = !!(t && (t.isContentEditable ||
    /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || "")));
  if (!inField && doc && (e.key === " " || e.code === "Space")) {
    e.preventDefault();
  }
});

for (const t of ["dragenter", "dragover"]) {
  document.addEventListener(t, (e) => {
    e.preventDefault(); document.body.classList.add("dropping");
  });
}
document.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) document.body.classList.remove("dropping");
});
document.addEventListener("drop", (e) => {
  e.preventDefault(); document.body.classList.remove("dropping");
  const item = [...(e.dataTransfer.items || [])].find((i) => i.kind === "file");
  const file = e.dataTransfer.files[0];
  // ハンドル取得はドロップの最中に始める必要がある
  const handlePromise = item && item.getAsFileSystemHandle
    ? item.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null);
  handlePromise.then(async (handle) => {
    if (handle && handle.kind === "file") {
      try { await loadFile(await handle.getFile(), handle); return; }
      catch (err) { /* 通常のファイルで開き直す */ }
    }
    loadFile(file);
  });
});

let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (doc && !drag) drawPage(); }, 150);
});

drawPage();
setStatus("");

// 自動テスト用（UIと同じ処理経路を呼ぶためだけの入口。通信はしない）
window.__redactTest = {
  loadFile, save, drawPage, pickPdf, makeReviewBytes, makeRedactedBytes,
  hasOriginalHandle: () => !!originalHandle,
  state: () => ({
    loaded: !!doc, pageIndex,
    pages: doc ? doc.countPages() : 0,
    rects: [...redactions].map(([k, v]) => [k, v.map((r) => [...r])]),
    fixes: [...corrections].map(([k, v]) => [k, { ...v }]),
    scale, bounds: [...viewBounds],
    zoom: zoom === null ? "fit" : zoom, fitScale,
  }),
  setRects: (entries) => {
    redactions = new Map(entries.map(([k, v]) =>
      [k, v.map((r) => [r[0], r[1], r[2], r[3]])]));
    drawRects();
  },
  setCorrection: (idx, fine, quarter) => {
    setCorrection(idx, { fine: fine || 0, quarter: quarter || 0 });
    if (idx === pageIndex) drawPage();
  },
  goto: (i) => { pageIndex = i; drawPage(); },
  setZoom: (z) => setZoom(z === null || z === "fit" ? null : z),
};
