// PDF黒塗りツール（HTML単体版）
// デスクトップ版 pdf-redact の基本機能を、ブラウザ内だけで行う。
// PDFの読み込み・表示・黒塗りはすべて MuPDF.js (WebAssembly) が
// このページの中で処理する。通信は一切しない。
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
  count: $("count"), warn: $("warn"),
  angle: $("angle"), angleVal: $("angle-val"),
};

let doc = null;            // 表示用ドキュメント（変更しない）
let originalBytes = null;  // 元PDFのバイト列（保存時はこれを開き直す）
let originalName = "";
let originalHandle = null; // 元PDFのFileSystemFileHandle（保存先の既定に使う）
let pageIndex = 0;
let redactions = new Map(); // pageIndex -> [[x0,y0,x1,y1,angle], ...] PDF座標
let scale = 1;              // 表示px / PDF pt
let bounds = [0, 0, 0, 0];  // 表示中ページの境界（PDF座標）
let selected = -1;          // 選択中の矩形index（表示中ページ）
let lastAngle = 0;          // 角度スライダーの値（度）。新規の矩形が引き継ぐ
let imageUrl = null;
let busy = false;
let placementCache = new Map(); // pageIndex -> {outside}

function setStatus(text) { els.status.textContent = text || ""; }
const tick = () => new Promise((r) => setTimeout(r, 0));

function totalRects() {
  let n = 0; for (const v of redactions.values()) n += v.length; return n;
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
    pageIndex = 0; redactions = new Map(); selected = -1;
    placementCache = new Map(); lastAngle = 0;
    document.title = "PDF黒塗りツール - " + originalName;
    drawPage();
  } finally { busy = false; setStatus(""); }
}

// ---------- 画像配置の検査 ----------
//
// スキャンPDFでは、ページ全面の画像がページの外へはみ出していることがある。
// はみ出した部分は画面にも映らず、黒塗りもできないので、
// ページを開いたときに警告を出す。斜めに置いてあるだけなら警告しない。
//
// 画像の配置行列（CTM）は MuPDF の Device コールバックで取れる。
// ctm は [a,b,c,d,e,f] で、page.getBounds() や黒塗り矩形と同じ y-down の
// 座標系。検査はページごとに一度だけ行い、結果をキャッシュする。

const OUTSIDE_TOL = 0.5; // pt。ページ外とみなすはみ出し量

function imageCtmList(page) {
  const list = [];
  const dev = new mupdf.Device({
    fillImage(image, ctm) { list.push([...ctm]); },
    fillImageMask(image, ctm) { list.push([...ctm]); },
  });
  try { page.run(dev, mupdf.Matrix.identity); }
  finally { try { dev.close(); } finally { dev.destroy(); } }
  return list;
}

function inspectPlacement(page, pb) {
  let outside = false;
  let reach = 0; // 画像がページ境界から外へ出ている最大量（pt）
  for (const [a, b, c, d, e, f] of imageCtmList(page)) {
    // 画像の四隅をページ座標に写して外接矩形を取る
    const xs = [e, a + e, c + e, a + c + e];
    const ys = [f, b + f, d + f, b + d + f];
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    if (minX < pb[0] - OUTSIDE_TOL ||
        maxX > pb[2] + OUTSIDE_TOL ||
        minY < pb[1] - OUTSIDE_TOL ||
        maxY > pb[3] + OUTSIDE_TOL) {
      outside = true;
      reach = Math.max(reach, pb[0] - minX, maxX - pb[2],
                       pb[1] - minY, maxY - pb[3]);
    }
  }
  return { outside, reach };
}

function imagePlacement(index, page, b) {
  if (placementCache.has(index)) return placementCache.get(index);
  let info;
  // 検査に失敗したページは黙って見逃す（読み込みは止めない）
  try { info = inspectPlacement(page, b); }
  catch (e) { info = { outside: false }; }
  placementCache.set(index, info);
  return info;
}

function drawWarn(info) {
  if (!(info && info.outside)) {
    els.warn.textContent = "";
    els.warn.hidden = true;
    return;
  }
  els.warn.textContent = "⚠ 画像がページの外にはみ出しています。" +
    "見えない部分は黒塗りできません。" +
    "Acrobatなどで真っ直ぐに補正してから使うのがおすすめです。";
  els.warn.hidden = false;
}

// ---------- ページ表示 ----------

function drawPage() {
  selected = -1;
  if (!doc) {
    els.empty.style.display = ""; els.stage.style.display = "none";
    els.pageLabel.textContent = "PDFを開いてください";
    els.count.textContent = "";
    drawWarn(null);
    return;
  }
  const page = doc.loadPage(pageIndex);
  try {
    bounds = page.getBounds();
    // 警告バーの分だけステージの高さが変わるので、scale を出す前に反映する
    drawWarn(imagePlacement(pageIndex, page, bounds));
    const pw = bounds[2] - bounds[0], ph = bounds[3] - bounds[1];
    const cw = Math.max(els.stageWrap.clientWidth - 16, 100);
    const ch = Math.max(els.stageWrap.clientHeight - 16, 100);
    scale = Math.min(cw / pw, ch / ph);
    // 表示より細かく描いて、拡大しても粗くならないようにする
    const rs = scale * Math.min(window.devicePixelRatio || 1, 2);
    const pix = page.toPixmap(mupdf.Matrix.scale(rs, rs),
      mupdf.ColorSpace.DeviceRGB, false);
    const png = pix.asPNG().slice();
    pix.destroy();
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = URL.createObjectURL(new Blob([png], { type: "image/png" }));
    els.img.src = imageUrl;
    els.stage.style.width = (pw * scale) + "px";
    els.stage.style.height = (ph * scale) + "px";
  } finally { page.destroy(); }
  els.empty.style.display = "none"; els.stage.style.display = "";
  els.pageLabel.textContent = `${pageIndex + 1} / ${doc.countPages()} ページ`;
  drawRects();
}

function drawRects() {
  els.overlay.textContent = "";
  const rects = redactions.get(pageIndex) || [];
  rects.forEach((r, i) => {
    const d = document.createElement("div");
    d.className = "rect" + (i === selected ? " selected" : "");
    d.style.left = ((r[0] - bounds[0]) * scale) + "px";
    d.style.top = ((r[1] - bounds[1]) * scale) + "px";
    d.style.width = ((r[2] - r[0]) * scale) + "px";
    d.style.height = ((r[3] - r[1]) * scale) + "px";
    // 回転は表示だけ。left/top/width/height は回転前の矩形。
    // transform-origin は既定の中央なので、中心まわりに回る。
    if (r[4]) d.style.transform = `rotate(${r[4]}deg)`;
    els.overlay.appendChild(d);
  });
  syncAngleUI(rects);
  const n = totalRects();
  const sel = selected >= 0 ? rects[selected] : null;
  els.count.textContent = !n ? ""
    : sel ? `黒塗り ${n} か所（選択中 ${(sel[4] || 0).toFixed(1)}°）`
    : `黒塗り ${n} か所`;
}

// 角度スライダーは、矩形を選んでいるときだけ有効。
// 未選択のときは最後に使った角度を表示する。
function syncAngleUI(rects) {
  const r = selected >= 0 ? rects[selected] : null;
  const deg = r ? (r[4] || 0) : lastAngle;
  els.angle.disabled = !r;
  els.angle.value = String(deg);
  els.angleVal.textContent = deg.toFixed(1) + "°";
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
  const px = bounds[0] + x / scale, py = bounds[1] + y / scale;
  for (let i = rects.length - 1; i >= 0; i--) {
    const r = rects[i];
    // クリック点を矩形の中心まわりに -angle 回転してから、
    // 軸平行の範囲で判定する。
    const cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2;
    const t = -(r[4] || 0) * Math.PI / 180;
    const dx = px - cx, dy = py - cy;
    const qx = cx + dx * Math.cos(t) - dy * Math.sin(t);
    const qy = cy + dx * Math.sin(t) + dy * Math.cos(t);
    if (qx >= r[0] - 2 / scale && qx <= r[2] + 2 / scale &&
        qy >= r[1] - 2 / scale && qy <= r[3] + 2 / scale) return i;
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
  // ページをクリックしたら、ヘッダーの入力欄（角度スライダー）から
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
  // 離す前から回った見た目にする（新規の矩形は lastAngle を引き継ぐ）
  if (lastAngle) d.style.transform = `rotate(${lastAngle}deg)`;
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
  // PDF座標へ変換し、ページ内へ切り詰める。角度を付けている場合は、
  // 回転後の外接矩形がページから出ないよう中心を保って縮める。
  const r = fitRotated([
    Math.max(bounds[0] + x0 / scale, bounds[0]),
    Math.max(bounds[1] + y0 / scale, bounds[1]),
    Math.min(bounds[0] + x1 / scale, bounds[2]),
    Math.min(bounds[1] + y1 / scale, bounds[3]),
    lastAngle,
  ]);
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

els.angle.addEventListener("input", () => {
  const deg = Number(els.angle.value) || 0;
  lastAngle = deg;
  const rects = redactions.get(pageIndex) || [];
  if (selected >= 0 && rects[selected]) {
    rects[selected][4] = deg;
    // 回転してページの外へ出る分は、中心を保って縮める
    const fit = fitRotated(rects[selected]);
    for (let i = 0; i < 4; i++) rects[selected][i] = fit[i];
  }
  drawRects();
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

function scrubWalk(obj, depth = 0) {
  // 直接オブジェクトの入れ子を辿る。間接オブジェクトは
  // 全オブジェクト走査の側で一度だけ処理する。
  if (!obj || obj.isNull() || obj.isIndirect() || depth > 30) return;
  if (obj.isDictionary()) {
    scrubDict(obj);
    const vals = [];
    obj.forEach((v) => vals.push(v));
    for (const v of vals) scrubWalk(v, depth + 1);
  } else if (obj.isArray()) {
    for (let i = 0; i < obj.length; i++) scrubWalk(obj.get(i), depth + 1);
  }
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
  // 添付・メディア注釈をページから外す
  for (let i = 0; i < out.countPages(); i++) {
    const page = resolveObj(out.findPage(i));
    const annots = page && resolveObj(page.get("Annots"));
    if (!annots || !annots.isArray()) continue;
    for (let j = annots.length - 1; j >= 0; j--) {
      const a = resolveObj(annots.get(j));
      if (a && a.isDictionary() && DROP_ANNOTS.has(nameOf(a.get("Subtype"))))
        annots.delete(j);
    }
  }
  // 全ての間接オブジェクトと、その直接の入れ子を掃除する
  for (let i = 1; i < out.countObjects(); i++) {
    const obj = resolveObj(out.newIndirect(i));
    if (!obj || obj.isNull()) continue;
    if (obj.isDictionary()) {
      scrubDict(obj);
      const vals = [];
      obj.forEach((v) => vals.push(v));
      for (const v of vals) scrubWalk(v);
    } else if (obj.isArray()) {
      for (let j = 0; j < obj.length; j++) scrubWalk(obj.get(j));
    }
  }
}

// 回転した矩形の四隅を、中心まわりに回転して返す
// （画面上で時計回りが正、y-down のページ座標）。
function rotatedCorners(r) {
  const [x0, y0, x1, y1] = r;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const t = (r[4] || 0) * Math.PI / 180;
  const cos = Math.cos(t), sin = Math.sin(t);
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => {
    const dx = x - cx, dy = y - cy;
    return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
  });
}

// 回転後の外接矩形（軸平行）。
function rotatedBounds(r) {
  const corners = rotatedCorners(r);
  return [
    Math.min(...corners.map((c) => c[0])), Math.min(...corners.map((c) => c[1])),
    Math.max(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[1])),
  ];
}

// 回転した矩形を、細い軸平行の矩形（スラブ）の列に分解する。
// MuPDF は黒塗りを軸平行の矩形として処理し、QuadPoints は使わないので、
// 回転したままの注釈では狙った形にならない。ページ座標の y 方向に
// 1pt 以下の帯に切り、帯ごとに回転矩形が含む x 範囲を出して覆う。
// x 範囲は帯の中にある多角形（辺と帯の交点、帯に含まれる頂点）の
// x の最小・最大なので、回転矩形を必ず覆う（外には少し広めに出る）。
function rotatedSlabs(r) {
  const corners = rotatedCorners(r);
  const ymin = Math.min(...corners.map((c) => c[1]));
  const ymax = Math.max(...corners.map((c) => c[1]));
  const n = Math.min(64, Math.max(1, Math.ceil(ymax - ymin)));
  const slabs = [];
  for (let i = 0; i < n; i++) {
    const ya = ymin + (ymax - ymin) * i / n;
    const yb = ymin + (ymax - ymin) * (i + 1) / n;
    const xs = [];
    for (const [x, y] of corners)
      if (y >= ya - 1e-9 && y <= yb + 1e-9) xs.push(x);
    for (let k = 0; k < 4; k++) {
      const [ax, ay] = corners[k], [bx, by] = corners[(k + 1) % 4];
      if (Math.abs(by - ay) < 1e-12) continue;
      for (const yy of [ya, yb]) {
        const s = (yy - ay) / (by - ay);
        if (s >= 0 && s <= 1) xs.push(ax + s * (bx - ax));
      }
    }
    if (!xs.length) continue;
    slabs.push([Math.min(...xs), ya, Math.max(...xs), yb]);
  }
  return slabs;
}

function redactRects(r) {
  if (Math.abs(r[4] || 0) < 1e-9) return [[r[0], r[1], r[2], r[3]]];
  return rotatedSlabs(r);
}

// 角度を付けて回転したあとの外接矩形がページの外へ出る場合は、
// 中心を保ったまま縮めてページ内に収める。角度0なら何もしない。
function fitRotated(r) {
  const deg = r[4] || 0;
  if (Math.abs(deg) < 1e-9) return r;
  const [x0, y0, x1, y1] = r;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const hw = (x1 - x0) / 2, hh = (y1 - y0) / 2;
  const t = deg * Math.PI / 180;
  // 外接矩形の半幅・半高（角度の正負によらず同じ式になるよう絶対値を取る）
  const bw = hw * Math.abs(Math.cos(t)) + hh * Math.abs(Math.sin(t));
  const bh = hw * Math.abs(Math.sin(t)) + hh * Math.abs(Math.cos(t));
  const availW = Math.min(cx - bounds[0], bounds[2] - cx);
  const availH = Math.min(cy - bounds[1], bounds[3] - cy);
  // 幅・高さが0の矩形や、中心がページの外にある矩形では何もしない
  if (!(bw > 0) || !(bh > 0) || !(availW > 0) || !(availH > 0)) return r;
  const s = Math.min(1, availW / bw, availH / bh);
  if (!(s < 1)) return r;
  return [cx - hw * s, cy - hh * s, cx + hw * s, cy + hh * s, deg];
}

function addRedactAnnot(page, rect) {
  const a = page.createAnnotation("Redact");
  a.setRect(rect);
  a.update();
  a.destroy();
}

function makeRedactedBytes() {
  // 元のバイト列を開き直して処理する。表示中のドキュメントも
  // 元ファイルも変更されない。
  const out = openBytes(originalBytes);
  try {
    for (const [idx, rects] of redactions) {
      if (!rects.length) continue;
      const page = out.loadPage(idx);
      try {
        // (1) 線画だけの段。
        // MuPDF の線画削除は「1つの Redact 注釈の矩形に bbox が完全に
        // 入っているか」で判定する。スラブに分割した注釈は1枚ずつが細い
        // ので、回転矩形の中の線画（罫線・印影の輪郭など）は消えない。
        // 角度つき矩形1つにつき、その回転後外接矩形を Redact 注釈にして
        // 1枚ずつ適用する（複数の注釈を同時に置くと、最初に交差した注釈で
        // 判定が打ち切られて漏れる）。黒箱は描かず、文字も画像も触らない。
        for (const r of rects) {
          if (Math.abs(r[4] || 0) < 1e-9) continue;
          addRedactAnnot(page, rotatedBounds(r));
          page.applyRedactions(false,
            mupdf.PDFPage.REDACT_IMAGE_NONE,
            mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED,
            mupdf.PDFPage.REDACT_TEXT_NONE);
        }
        // (2) 本番の段。全矩形（スラブ含む）を注釈にして、
        // 黒箱あり／画像は覆われたピクセルだけ消去／線画は覆われたもの／
        // 文字削除。黒箱を先に描くと (1) の線画削除で黒箱ごと消えるので、
        // 必ず (1) → (2) の順で行う。applyRedactions 後、Redact 注釈は
        // MuPDF 側で消える。
        for (const r of rects)
          for (const s of redactRects(r)) addRedactAnnot(page, s);
        page.applyRedactions(true,
          mupdf.PDFPage.REDACT_IMAGE_PIXELS,
          mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED,
          mupdf.PDFPage.REDACT_TEXT_REMOVE);
      } finally { page.destroy(); }
    }
    // (3) ページ外にはみ出した画像の画素を削除する段。
    // ページ枠の外を覆う帯4枚を Redact 注釈にして適用すると、ページ外の
    // 画像画素が白になる。黒箱・線画・文字は触らないので、黒塗り結果には
    // 影響しない。ページ外に出ている画像があるページだけ処理し、
    // そうでないページの画像は再圧縮しない。
    // 帯の外側への広がり M は、実際の画像のはみ出し量 + 余裕ぶんにする。
    // 斜めに貼られた画像では、MuPDF がページ座標の矩形を画像座標の外接矩形へ
    // 変換するため、M を極端に大きくすると見えている画素まで広く消える。
    for (let idx = 0; idx < out.countPages(); idx++) {
      const page = out.loadPage(idx);
      try {
        const pb = page.getBounds();
        const placement = inspectPlacement(page, pb);
        if (!placement.outside) continue;
        const M = Math.max(placement.reach, 0) + 10;
        const bands = [
          [pb[0] - M, pb[1] - M, pb[0], pb[3] + M],         // 左
          [pb[2], pb[1] - M, pb[2] + M, pb[3] + M],         // 右
          [pb[0] - M, pb[1] - M, pb[2] + M, pb[1]],         // 上
          [pb[0] - M, pb[3], pb[2] + M, pb[3] + M],         // 下
        ];
        for (const b of bands) addRedactAnnot(page, b);
        page.applyRedactions(false,
          mupdf.PDFPage.REDACT_IMAGE_PIXELS,
          mupdf.PDFPage.REDACT_LINE_ART_NONE,
          mupdf.PDFPage.REDACT_TEXT_NONE);
      } finally { page.destroy(); }
    }
    scrubMetadata(out);
    const buf = out.saveToBuffer("garbage=4,compress");
    const bytes = buf.asUint8Array().slice();
    buf.destroy();
    return bytes;
  } finally { out.destroy(); }
}

async function save() {
  if (busy) return;
  if (!doc) { alert("先に PDF を開いてください。"); return; }
  if (!totalRects() &&
      !confirm("黒塗り範囲が指定されていません。\nこのまま黒塗りなしの PDF を保存しますか？")) return;
  const base = originalName.replace(/\.pdf$/i, "");
  let name = base + "_黒塗り.pdf";
  if (!confirm(`黒塗りを適用した PDF を保存しますか？\n\n${name}\n（元のファイルとは別の名前で保存してください。メタデータも削除されます）`)) return;
  busy = true; setStatus("黒塗りを適用中…"); await tick();
  try {
    // 保存ダイアログは、選ばれた既存ファイルをその場で空にする仕様。
    // 処理に失敗して空のまま残さないよう、先に中身を作り切る。
    const bytes = makeRedactedBytes();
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
        name = handle.name;
      } catch (e) {
        if (e && e.name === "AbortError") { setStatus(""); return; }
        handle = null; // 使えなければダウンロードへ
      }
    }
    if (handle && originalHandle && handle.isSameEntry &&
        await handle.isSameEntry(originalHandle)) {
      // 元ファイル自体が選ばれた。ダイアログで空にされているので、
      // 読み込んだ元の内容を書き戻してから断る。
      const w = await handle.createWritable();
      await w.write(originalBytes); await w.close();
      alert("元のファイルには上書きできません。\n元の内容はそのまま戻しました。別の名前で保存してください。");
      setStatus("");
      return;
    }
    setStatus("保存中…"); await tick();
    if (handle) {
      const w = await handle.createWritable();
      await w.write(bytes); await w.close();
    } else {
      const url = URL.createObjectURL(
        new Blob([bytes], { type: "application/pdf" }));
      const a = document.createElement("a");
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
    setStatus("保存しました: " + name);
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
  // 入力欄（角度スライダーなど）にフォーカスがあるときは、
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
  } else if (e.key === "ArrowLeft") prevPage();
  else if (e.key === "ArrowRight") nextPage();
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
  loadFile, save, drawPage, pickPdf,
  hasOriginalHandle: () => !!originalHandle,
  state: () => ({
    loaded: !!doc, pageIndex,
    pages: doc ? doc.countPages() : 0,
    rects: [...redactions].map(([k, v]) => [k, v.map((r) => [...r])]),
    scale, bounds: [...bounds],
  }),
  setRects: (entries) => {
    redactions = new Map(entries.map(([k, v]) => [k, v.map((r) => [...r])]));
    drawRects();
  },
  goto: (i) => { pageIndex = i; drawPage(); },
};
