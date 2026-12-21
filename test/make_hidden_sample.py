#!/usr/bin/env python3
"""ページ外に隠れた内容が、デスキュー回転で見えるようになるかの
再現サンプルを作る。要 PyMuPDF。
使い方: make_hidden_sample.py <出力フォルダ>

ページ1 (595x842, MediaBox=CropBox):
  - 全面に薄いグレー (200,200,200) を敷き、見えている文字と
    端近くの赤マーカー (60,60)-(110,85) を置く
  - ページ外に、色違いのパッチ4つと秘密文字を置く（元では全く見えない）
      上辺の外（左寄り）  : マゼンタ (255,0,255)   (20,-60)-(170,-8)
      左辺の外（下寄り）  : シアン   (0,220,255)   (-60,640)-(-8,790)
      下辺の外（右寄り）  : 橙       (255,128,0)   (425,850)-(575,902)
      右辺の外（上寄り）  : 紫       (128,0,255)   (603,60)-(655,210)
      上辺の外の文字      : マゼンタ文字 "HIDDENTEXT" 基準点 (60,-20) 30pt
ページ2 (MediaBox 595x842, CropBoxは上下左右50pt内側):
  - CropBox内に薄いグレーと見えている文字
  - CropBoxの外（左上の余白）にマゼンタのパッチ (5,5)-(40,40) と
    マゼンタ文字 "CROPHIDDEN" (5, 30)。CropBoxの外なので見えない。
座標はすべて PyMuPDF の左上原点で書く。
"""
import json
import os
import sys

import pymupdf as fitz

out = sys.argv[1] if len(sys.argv) > 1 else "test/work-hidden"
os.makedirs(out, exist_ok=True)

MAGENTA = (1, 0, 1)
CYAN = (0, 220 / 255, 1)
ORANGE = (1, 128 / 255, 0)
PURPLE = (128 / 255, 0, 1)
GRAY = (200 / 255, 200 / 255, 200 / 255)
RED = (1, 0, 0)

doc = fitz.open()

# ---------- ページ1: ページ外パッチ ----------
p = doc.new_page(width=595, height=842)
p.draw_rect(p.rect, color=None, fill=GRAY)
p.insert_text((180, 421), "VISIBLE PAGE ONE", fontsize=20, color=(0, 0, 0))
p.draw_rect(fitz.Rect(60, 60, 110, 85), color=None, fill=RED)
# ページ外（元のレンダリングでは一切見えない）
p.draw_rect(fitz.Rect(20, -60, 170, -8), color=None, fill=MAGENTA)
p.draw_rect(fitz.Rect(-60, 640, -8, 790), color=None, fill=CYAN)
p.draw_rect(fitz.Rect(425, 850, 575, 902), color=None, fill=ORANGE)
p.draw_rect(fitz.Rect(603, 60, 655, 210), color=None, fill=PURPLE)
p.insert_text((60, -20), "HIDDENTEXT", fontsize=30, color=MAGENTA)

# ---------- ページ2: CropBox外 ----------
p = doc.new_page(width=595, height=842)
p.draw_rect(fitz.Rect(50, 50, 545, 792), color=None, fill=GRAY)
p.insert_text((180, 421), "VISIBLE PAGE TWO", fontsize=20, color=(0, 0, 0))
p.draw_rect(fitz.Rect(70, 70, 120, 95), color=None, fill=RED)
# CropBoxの外（余白）。MediaBox内だが見えないはず
p.draw_rect(fitz.Rect(5, 5, 40, 40), color=None, fill=MAGENTA)
p.insert_text((5, 30), "CROPHIDDEN", fontsize=16, color=MAGENTA)
# CropBoxの4辺のすぐ外にも色違いパッチ（余白は上下左右50pt）
p.draw_rect(fitz.Rect(100, 8, 250, 44), color=None, fill=MAGENTA)   # 上
p.draw_rect(fitz.Rect(8, 500, 44, 650), color=None, fill=CYAN)      # 左
p.draw_rect(fitz.Rect(350, 798, 500, 834), color=None, fill=ORANGE)  # 下
p.draw_rect(fitz.Rect(551, 150, 587, 300), color=None, fill=PURPLE)  # 右
p.set_cropbox(fitz.Rect(50, 50, 545, 792))

doc.save(os.path.join(out, "hidden.pdf"), deflate=True)
doc.close()

manifest = {
    "correction_fine": -3.0,
    "hidden_colors": {
        "magenta": [255, 0, 255],
        "cyan": [0, 220, 255],
        "orange": [255, 128, 0],
        "purple": [128, 0, 255],
    },
    "gray": [200, 200, 200],
    "red": [255, 0, 0],
}
with open(os.path.join(out, "manifest.json"), "w") as f:
    json.dump(manifest, f, indent=2, ensure_ascii=False)
print("hidden sample done", manifest)
