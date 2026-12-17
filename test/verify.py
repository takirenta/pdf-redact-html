#!/usr/bin/env python3
"""保存されたPDFを再オープンして黒塗り結果を検証する。要 PyMuPDF。

ページの見た目だけでなく、埋め込み画像（XObject）そのものを抽出し、
黒塗り範囲内の元ピクセルが残っていないことをピクセル単位で確認する。
使い方: verify.py <test/work のパス>"""
import math
import os
import sys

import pymupdf as fitz

work = sys.argv[1] if len(sys.argv) > 1 else "test/work"
checks = []
def check(name, ok): checks.append((name, bool(ok)))

class Pixels:
    """Pixmapのピクセル読み取り（samplesは一度だけ取り出す）。"""
    def __init__(self, pix):
        self.pix, self.data, self.n = pix, pix.samples, pix.n
    def __call__(self, x, y):
        i = (y * self.pix.width + x) * self.n
        return tuple(self.data[i:i + self.n])
    def colors(self, x0, y0, x1, y1):
        return {self(x, y) for y in range(y0, y1) for x in range(x0, x1)}
    def all_colors(self):
        return self.colors(0, 0, self.pix.width, self.pix.height)

def embedded(doc, page=0):
    """ページの埋め込み画像を (配置矩形, Pixels) の一覧で返す。"""
    result = []
    for info in doc[page].get_images(full=True):
        xref = info[0]
        rects = doc[page].get_image_rects(xref)
        result.append((rects[0] if rects else None, Pixels(fitz.Pixmap(doc, xref))))
    return result

def close(a, b, tol=12):
    return len(a) == len(b) and all(abs(x - y) <= tol for x, y in zip(a, b))

# --- 通常の文字PDF ---
doc = fitz.open(os.path.join(work, "redacted.pdf"))
check("3ページ", len(doc) == 3)
t0, t1, t2 = doc[0].get_text(), doc[1].get_text(), doc[2].get_text()
check("p1 秘密A抽出不可", "秘密情報A" not in t0)
check("p1 秘密B抽出不可", "秘密情報B" not in t0)
check("p1 公開1残存", "公開してよい情報: 会議の開催日時" in t0)
check("p1 公開2残存", "公開してよい情報: 担当部署" in t0)
images = embedded(doc)
check("p1 一部に掛けた画像が全体削除されず残る", len(images) == 1)
if images:
    px = images[0][1]
    check("p1 埋め込み画像の黒塗り外（左）は元の赤",
          px.colors(5, 5, 90, 115) == {(200, 30, 30)})
    check("p1 埋め込み画像の黒塗り内（右）は均一に消去",
          px.colors(110, 5, 195, 115) == {(255, 255, 255)})
check("p2 秘密A抽出不可", "秘密情報A" not in t1)
check("p2 公開残存", "ページ2 の公開情報" in t1)
check("p3 公開残存", "ページ3 の公開情報" in t2)
render = Pixels(doc[0].get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False))
check("黒箱が焼き込まれている", render(400, 340) == (0, 0, 0))
check("画像の黒塗り外は見た目も赤のまま", render(200, 720) == (200, 30, 30))
check("黒塗り外は白", render(800, 1200) == (255, 255, 255))
doc.close()

# --- スキャン模擬 ---
# 黒塗り矩形 x=100..500, y=300..430 の少し内側。UIドラッグの丸めを避ける。
INNER = (105, 305, 495, 425)
MAGENTA, CYAN = (255, 0, 255), (0, 220, 255)

def secretish(c):
    return len(c) >= 3 and ((c[0] > 180 and c[1] < 100 and c[2] > 180)
                            or (c[0] < 80 and c[1] > 170 and c[2] > 200))

def check_scan(name, label, gray=False, jpeg=False, ocr=False):
    d = fitz.open(os.path.join(work, f"{name}-redacted.pdf"))
    images = embedded(d)
    check(f"{label}: ページ画像が残る", len(images) == 1)
    if not images:
        d.close(); return
    px = images[0][1]
    check(f"{label}: 埋め込み画像は600x800のまま",
          (px.pix.width, px.pix.height) == (600, 800))
    white = (255,) if gray else (255, 255, 255)
    check(f"{label}: 黒塗り内の埋め込みピクセルが均一に消去",
          px.colors(*INNER) == {white})
    if gray:
        check(f"{label}: 範囲外の開示部分が残る",
              px(90, 95) == (0,) and px(90, 565) == (0,))
    elif jpeg:
        check(f"{label}: 不開示色のピクセルが画像全体に無い",
              not any(secretish(c) for c in px.all_colors()))
        check(f"{label}: 範囲外の開示部分が残る",
              close(px(90, 95), (0, 70, 180)) and close(px(90, 565), (0, 140, 70)))
    else:
        check(f"{label}: 不開示色のピクセルが画像全体に無い",
              not ({MAGENTA, CYAN} & px.all_colors()))
        check(f"{label}: 範囲外の開示部分が元の色のまま",
              px(90, 95) == (0, 70, 180) and px(90, 565) == (0, 140, 70))
    if ocr:
        text = d[0].get_text()
        check(f"{label}: 不可視OCRの不開示文字が抽出不可", "SECRET OCR" not in text)
        check(f"{label}: 不可視OCRの開示文字は残る",
              "PUBLIC OCR TOP" in text and "PUBLIC OCR BOTTOM" in text)
    d.close()

# 入力が本当にJPEG／CCITTであることを先に押さえる
for name, expected in [("scan-jpeg", "DCTDecode"), ("scan-ccitt", "CCITTFaxDecode")]:
    d = fitz.open(os.path.join(work, f"{name}.pdf"))
    check(f"{name} 入力は{expected}",
          d[0].get_images(full=True)[0][8] == expected)
    d.close()

check_scan("scan", "スキャン（可逆RGB＋OCR）", ocr=True)
# 画像が3度斜めのスキャン。MuPDF は黒塗り矩形を画像側へ逆変換した
# 外接矩形で画素を消すので、指定した範囲より広めに消える。
# ここでは、範囲内が消えて開示部分が残ることだけを確認している。
check_scan("scan-skewed", "斜めスキャン（3度）", ocr=True)
check_scan("scan-jpeg", "スキャン（JPEG）", jpeg=True)
check_scan("scan-ccitt", "スキャン（CCITT G4）", gray=True)
check_scan("scan-rotated", "ページ90度回転スキャン", ocr=True)
check_scan("image-rotated", "画像90度回転")
check_scan("scan-clipped", "クリッピングされた画像（範囲内）")
check_scan("scan-invisible", "表示オフのレイヤー（範囲内）")

d = fitz.open(os.path.join(work, "scan-rotated-redacted.pdf"))
check("ページ90度回転スキャン: 回転が保たれる", d[0].rotation == 90)
d.close()

# --- ページ外にはみ出した画像（clip-hidden） ---
# 595x842のページに200x280pxの画像を (-20,-20,615,862) に置いてクリップ。
# 全面薄いグレー、ページ内に青い帯、ページ外（上端）にマゼンタの帯。
# 保存時にページ外の画素だけが白くなる。
BLUE = (0, 70, 180)
d_in = fitz.open(os.path.join(work, "clip-hidden.pdf"))
d = fitz.open(os.path.join(work, "clip-hidden-redacted.pdf"))
images = embedded(d)
check("ページ外画像: 埋め込み画像が残る", len(images) == 1)
if images:
    px = images[0][1]
    check("ページ外画像: マゼンタ画素が残らない（ページ外は白）",
          not any(c[0] > 180 and c[1] < 100 and c[2] > 180
                  for c in px.all_colors()))
    check("ページ外画像: ページ内の青い帯が残る",
          BLUE in px.all_colors())
# 見た目が元とだいたい同じであることを数点の色で確認
pin = Pixels(d_in[0].get_pixmap(alpha=False))
pout = Pixels(d[0].get_pixmap(alpha=False))
for label, (x, y) in [("青い帯", (300, 340)), ("背景(左上)", (40, 40)),
                      ("背景(右下)", (550, 800))]:
    check(f"ページ外画像: 描画の{label}が元と同じ",
          close(pin(x, y), pout(x, y)))
d_in.close()
d.close()

# --- 角度つきの黒塗り（scan-tilted） ---
# 帯: 中心 (300,380)、中心線 y = 380 + (x-300)*tan(2.5度)、x=150..450、半厚30px。
# 黒塗りは 300x30 の矩形 (150,365,450,395) を 2.5 度回転したもの。
# 外接矩形は x=149.49..450.51, y=358.47..401.53。
d = fitz.open(os.path.join(work, "scan-tilted-redacted.pdf"))
images = embedded(d)
check("傾きスキャン: ページ画像が残る", len(images) == 1)
if images:
    px = images[0][1]
    tan = math.tan(math.radians(2.5))
    # 回転矩形の内側（帯の中心線上の点）が白
    inner = [(200, round(380 - 100 * tan)), (300, 380),
             (400, round(380 + 100 * tan))]
    check("傾きスキャン: 回転矩形の内側（中心線）が白",
          all(px(x, y) == (255, 255, 255) for x, y in inner))
    # 回転矩形の外接矩形の四隅側（回転矩形の外だが帯の中）に
    # 元のマゼンタが残る = 外接矩形で消していない証拠
    corners = [(156, 398), (444, 362)]
    check("傾きスキャン: 外接矩形の四隅側に元のマゼンタが残る",
          all(px(x, y) == MAGENTA for x, y in corners))
    check("傾きスキャン: 上下の公開部が残る",
          px(90, 95) == (0, 70, 180) and px(90, 565) == (0, 140, 70))
d.close()

# --- 角度つき矩形とベクター線画（vector-seal） ---
# 600x800のページに赤い正方形の輪郭（270..330, 350..410、線幅3）、
# 横線 (100,300)-(500,300)、文字 "SECRET TEXT"。
# 黒塗りは [150,330,450,430] を2.5度回転したもので、外接矩形は
# x=147.96..452.04, y=323.51..436.49。正方形は完全に入り、横線は外に出る。
# MuPDFの線画削除は「1つの矩形にbboxが完全に入っているか」で判定するので、
# スラブに割った注釈だけでは正方形は消えない（外接矩形の段が必要）。
d = fitz.open(os.path.join(work, "vector-seal-redacted.pdf"))
drawings = d[0].get_drawings()
check("ベクター: 正方形の輪郭（270..330, 350..410）が消えている",
      not any(dr["rect"].x0 > 265 and dr["rect"].x1 < 335
              and dr["rect"].y0 > 345 and dr["rect"].y1 < 415
              for dr in drawings))
check("ベクター: 赤い線画がページに残っていない",
      not any(dr.get("color") and dr["color"][0] > 0.8 and dr["color"][1] < 0.2
              for dr in drawings))
check("ベクター: 横線（100..500, 300）は残っている",
      any(abs(dr["rect"].x0 - 100) < 1.5 and abs(dr["rect"].x1 - 500) < 1.5
          and abs(dr["rect"].y0 - 300) < 1.5 and abs(dr["rect"].y1 - 300) < 1.5
          for dr in drawings))
t0 = d[0].get_text()
check("ベクター: 範囲内の文字 SECRET TEXT が抽出できない",
      "SECRET TEXT" not in t0)
check("ベクター: 開示文字は残る", "PUBLIC VECTOR PAGE" in t0)
render = Pixels(d[0].get_pixmap(alpha=False))
check("ベクター: 正方形の位置に赤が残っていない",
      all(not (c[0] > 150 and c[1] < 80 and c[2] < 80)
          for c in render.colors(255, 335, 345, 425)))
check("ベクター: 黒箱が焼き込まれている",
      render(300, 380) == (0, 0, 0))
check("ベクター: 2ページ目は残る",
      "PUBLIC VECTOR PAGE 2" in d[1].get_text())
# 線画の段で置いた外接矩形の注釈も、黒箱の段の注釈も残らない
check("ベクター: Redact注釈が残っていない",
      not any((a.type or (None, None))[1] == "Redact"
              for a in (d[0].annots() or [])))
d.close()

# 見た目も確認: 黒箱があり、開示部分は見えている
d = fitz.open(os.path.join(work, "scan-redacted.pdf"))
render = Pixels(d[0].get_pixmap(alpha=False))
check("スキャン: 見た目に黒箱", render(300, 365) == (0, 0, 0))
check("スキャン: 見た目も開示部分が残る",
      render(90, 95) == (0, 70, 180) and render(90, 565) == (0, 140, 70))
d.close()

# 同じXObjectの2か所配置: 黒塗りした側だけ消え、していない側はそのまま
d = fitz.open(os.path.join(work, "shared-image-redacted.pdf"))
images = sorted(embedded(d), key=lambda r: (r[0].y0, r[0].x0))
check("共有XObject: 保存後は配置ごとに分かれる", len(images) == 2)
if len(images) == 2:
    redacted, kept = images[0][1], images[1][1]
    check("共有XObject: 黒塗りした側の埋め込みピクセルが消去",
          redacted.colors(*INNER) == {(255, 255, 255)})
    check("共有XObject: 黒塗りしていない側は無傷",
          MAGENTA in kept.all_colors() and kept(90, 95) == (0, 70, 180))
d.close()

# --- メタデータ削除 ---
raw = open(os.path.join(work, "metadata-redacted.pdf"), "rb").read()
d = fitz.open(os.path.join(work, "metadata-redacted.pdf"))
# バイト列そのものと、全オブジェクト・展開した全ストリームに目印が無いこと
haystack = raw
for xref in range(1, d.xref_length()):
    try:
        haystack += d.xref_object(xref).encode("latin1", "ignore")
    except Exception:
        pass
    if d.xref_is_stream(xref):
        haystack += d.xref_stream(xref) or b""
haystack += d.pdf_trailer().encode("latin1", "ignore")
check("メタデータ: 目印が保存後バイト列・全オブジェクト・全ストリームに無い",
      b"SECRET-META" not in haystack)
m = d.metadata
check("メタデータ: 文書情報が空",
      not any(m[k] for k in ("title", "author", "subject", "keywords",
                             "creator", "producer", "creationDate",
                             "modDate", "trapped")))
check("メタデータ: XMPなし", d.xref_xml_metadata() == 0)
check("メタデータ: 添付ファイルなし", d.embfile_count() == 0)
check("メタデータ: 文書IDなし", "/ID" not in d.pdf_trailer())
catalog = d.xref_object(d.pdf_catalog())
check("メタデータ: カタログにPieceInfo・構造ツリー・自動実行・XFAなし",
      not any(k in catalog for k in ("/PieceInfo", "/StructTreeRoot",
                                     "/OpenAction", "/AA", "/XFA",
                                     "/JavaScript", "/EmbeddedFiles",
                                     "/Metadata")))
page_obj = d.xref_object(d[0].xref)
check("メタデータ: ページにサムネイル・日時・ID・自動実行なし",
      not any(k in page_obj for k in ("/Thumb", "/LastModified", "/ID", "/AA")))
annots = list(d[0].annots() or [])
check("メタデータ: 注釈のコメント・作者・件名が空",
      all(not a.info["content"] and not a.info["title"]
          and not a.info["subject"] for a in annots))
check("メタデータ: 黒塗り自体も効いている", "秘密情報A" not in d[0].get_text())
check("メタデータ: 開示文字は残る", "公開してよい情報" in d[0].get_text())
check("メタデータ: しおりは残る", d.get_toc() == [[1, "公開のしおり", 1]])
check("メタデータ: リンクは残る",
      [l.get("uri") for l in d[0].get_links()] == ["https://example.com/public"])
d.close()


for name, ok in checks:
    print(("PASS" if ok else "FAIL"), name)
print(f"{sum(ok for _, ok in checks)}/{len(checks)}")
sys.exit(0 if all(ok for _, ok in checks) else 1)
