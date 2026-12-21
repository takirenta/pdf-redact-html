#!/usr/bin/env python3
"""デスキュー試作の検証用サンプルを作る。要 PyMuPDF。
使い方: make_deskew_samples.py <出力フォルダ>
出力フォルダにPDFと manifest.json（黒塗り矩形などの正解情報）を書く。"""
import io
import json
import math
import os
import sys

import pymupdf as fitz

out = sys.argv[1] if len(sys.argv) > 1 else "test/work-deskew"
os.makedirs(out, exist_ok=True)
manifest = {}


def skew_page_visual(doc, page, visual_deg):
    """ページの中身を画面で時計回りに visual_deg 度だけ傾ける。
    PDF素の行列では角度 -visual_deg が画面の時計回りに対応する。"""
    box = page.cropbox if page.cropbox else page.rect
    cx, cy = (box.x0 + box.x1) / 2, 0  # cyは素の座標で計算する
    # 素の座標（左下原点）での中心
    mb = page.mediabox
    ncx, ncy = (mb.x0 + mb.x1) / 2, (mb.y0 + mb.y1) / 2
    a = math.radians(-visual_deg)
    cos, sin = math.cos(a), math.sin(a)
    e = ncx - cos * ncx + sin * ncy
    f = ncy - sin * ncx - cos * ncy
    old = b"".join(doc.xref_stream(x) for x in page.get_contents())
    new = (f"q {cos:.6f} {sin:.6f} {-sin:.6f} {cos:.6f} {e:.3f} {f:.3f} cm\n"
           .encode() + old + b"\nQ\n")
    xref = doc.get_new_xref()
    doc.update_object(xref, "<<>>")
    doc.update_stream(xref, new)
    doc.xref_set_key(page.xref, "Contents", f"{xref} 0 R")


# ---------- (a) 3度傾いたスキャン模擬 ----------
W, H = 600, 800
data = bytearray(bytes((255, 255, 255)) * (W * H))


def rect_px(x0, y0, x1, y1, color):
    for y in range(y0, y1):
        for x in range(x0, x1):
            i = (y * W + x) * 3
            data[i:i + 3] = bytes(color)


for y in range(90, 171, 24):
    for x in range(80, 500, 36):
        rect_px(x, y, min(x + 24, 520), y + 10, (0, 70, 180))
for y in range(560, 641, 24):
    for x in range(80, 500, 36):
        rect_px(x, y, min(x + 24, 520), y + 10, (0, 140, 70))
for y in range(335, 400, 13):
    for x in range(145, 460, 15):
        color = (255, 0, 255) if (x // 15 + y // 13) % 2 == 0 else (0, 220, 255)
        rect_px(x, y, min(x + 15, 460), min(y + 13, 400), color)
scan = fitz.Pixmap(fitz.csRGB, W, H, bytes(data), False)

doc = fitz.open()
p = doc.new_page(width=W, height=H)
p.insert_image(p.rect, pixmap=scan)
p.insert_text((80, 210), "PUBLIC OCR TOP", fontsize=24, render_mode=3)
p.insert_text((145, 380), "SECRET OCR TEXT", fontsize=24, render_mode=3)
p.insert_text((80, 680), "PUBLIC OCR BOTTOM", fontsize=24, render_mode=3)
p.insert_text((80, 120), "LEFTWORD", fontsize=20)
p.insert_text((380, 120), "RIGHTWORD", fontsize=20)
p.insert_text((150, 370), "SECRETVISIBLE", fontsize=20)
skew_page_visual(doc, p, 3.0)
doc.save(os.path.join(out, "skewed-scan.pdf"), deflate=True)
doc.close()
manifest["skewed-scan"] = {
    "skew_visual_deg": 3.0, "correction_fine": -3.0,
    "rect": [100, 300, 500, 430],
}

# ---------- (b) 縦向き＋横向き（90度回してスキャン）混在 ----------
doc = fitz.open()
p = doc.new_page(width=595, height=842)
p.insert_text((72, 160), "SECRETONE", fontsize=20)
p.insert_text((72, 100), "PUBLICONE", fontsize=20)
p = doc.new_page(width=595, height=842)
# 横向き文書を縦ページへ90度回して入れた状態を模す
p.insert_text((520, 700), "SECRETSIDE", fontsize=20, rotate=90)
p.insert_text((220, 700), "PUBLICSIDE", fontsize=20, rotate=90)
p.draw_rect(fitz.Rect(430, 80, 560, 320), color=None, fill=(0, 0.6, 0))
doc.save(os.path.join(out, "mixed.pdf"), deflate=True)
# 元の座標で秘密文字のbboxを記録（検証側の参考）
d = fitz.open(os.path.join(out, "mixed.pdf"))
bbox = None
for w in d[1].get_text("words"):
    if w[4] == "SECRETSIDE":
        bbox = list(w[:4])
d.close()
doc.close()
manifest["mixed"] = {
    "page1_rect": [40, 130, 400, 180],
    "secret_orig_bbox": bbox,
    # 右90°回転後の座標系（842x595）への写像: (x,y) -> (842-y, x)
    "page2_rect_mapped": None,
}
if bbox:
    x0, y0, x1, y1 = bbox
    manifest["mixed"]["page2_rect_mapped"] = [
        842 - y1 - 12, x0 - 12, 842 - y0 + 12, x1 + 12]

# ---------- (d) 罫線つき表を2度傾けた電子PDF ----------
doc = fitz.open()
p = doc.new_page(width=595, height=842)
p.draw_rect(fitz.Rect(100, 200, 500, 400), color=(0, 0, 0), width=1.5)
p.draw_line((300, 200), (300, 400), color=(0, 0, 0), width=1.5)
p.draw_line((100, 300), (500, 300), color=(0, 0, 0), width=1.5)
p.insert_text((120, 260), "PUBLICCELL", fontsize=16)
p.insert_text((320, 360), "SECRETCELL", fontsize=16)
skew_page_visual(doc, p, 2.0)
doc.save(os.path.join(out, "table-skewed.pdf"), deflate=True)
doc.close()
manifest["table-skewed"] = {
    "skew_visual_deg": 2.0, "correction_fine": -2.0,
    "rect": [295, 295, 505, 405],
    "inner": [315, 315, 485, 385],
}

# ---------- (e) 角の欠け・白い三角の実測用 ----------
# 全面グレーのまっすぐな画像に、あえて補正角 -3.0 をかけて保存する。
# 全面画像を3度回すときに角がどれだけ欠け・白い三角が出るかは、
# 3度傾いたスキャンを -3度で直すときと幾何学的に同じなので、
# これで副作用の大きさを実測する。
doc = fitz.open()
p = doc.new_page(width=W, height=H)
gray = fitz.Pixmap(fitz.csRGB, W, H,
                   bytes((100, 100, 100)) * (W * H), False)
p.insert_image(p.rect, pixmap=gray)
doc.save(os.path.join(out, "edge.pdf"), deflate=True)
doc.close()
manifest["edge"] = {"correction_fine": -3.0}

with open(os.path.join(out, "manifest.json"), "w") as f:
    json.dump(manifest, f, indent=2, ensure_ascii=False)
print("deskew samples done", manifest)
