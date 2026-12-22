#!/usr/bin/env python3
"""確認用（黄色マーカー版）を検証する。要 PyMuPDF。

確認用は「消えていない」ことが仕様:
- 範囲の下の文字が抽出できる（黒塗り版では抽出できない）
- 範囲の上に半透明の黄色マーカー注釈（Square、黄色の塗り）がある
- 描画すると範囲内が黄色みを帯び、下の文字の黒が透けて見える
使い方: verify_review.py <test/work のパス>"""
import os
import sys

import pymupdf as fitz

work = sys.argv[1] if len(sys.argv) > 1 else "test/work"
checks = []
def check(name, ok): checks.append((name, bool(ok)))

review = fitz.open(os.path.join(work, "review.pdf"))
black = fitz.open(os.path.join(work, "redacted.pdf"))
check("確認用 3ページ", len(review) == 3)
t = review[0].get_text()
check("確認用 p1 秘密Aが抽出できる（消えていない）", "秘密情報A" in t)
check("確認用 p1 秘密Bが抽出できる（消えていない）", "秘密情報B" in t)
check("黒塗り版 p1 秘密Aは抽出できない", "秘密情報A" not in black[0].get_text())

n_annots = sum(1 for _ in review[0].annots())
check("確認用 p1 マーカー注釈が3つ", n_annots == 3)
# 注釈の見た目: 塗り（IC）が黄色、透明度（CA）が1未満
raw = ""
for xref in range(1, review.xref_length()):
    try:
        raw += review.xref_object(xref, compressed=False)
    except Exception:
        pass
check("マーカーはSquare注釈", raw.count("/Subtype /Square") >= 3)
import re
check("注釈の塗りが黄色 (1 1 0)", bool(re.search(r"/IC\s*\[\s*1\s+1\s+0\s*\]", raw)))
check("注釈に透明度 CA 0.45", bool(re.search(r"/CA\s*\.45\b", raw)))

# 描画: 秘密Aの行の中心付近は黄色み（RとGが高くBが低い）、
# かつ文字の黒いピクセルが透けて残っている
pix = review[0].get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
def px(x, y):
    i = (y * pix.width + x) * pix.n
    return tuple(pix.samples[i:i + pix.n])
# 秘密Aの矩形は PDF座標 [40,140,555,200]、2倍描画で中心は (595, 340)
c = px(595, 340)
check("マーカー中心が黄色み", c[0] > 200 and c[1] > 200 and c[2] < 180, )
dark = sum(1 for y in range(300, 380) for x in range(200, 1000)
           if sum(px(x, y)) < 300)
check("マーカーの下に文字の黒が透けている", dark > 50)

# --- 透かし（中央に1つだけ・薄く）と題名 ---
title = (review.metadata or {}).get("title") or ""
check("題名は付けない（メタデータ削除のまま）", "確認用" not in title)
# 3ページ目（マーカーなし）の中央に、薄い赤の透かしが1つ
# 入っていること: 白地に赤7%が乗ると R だけ高く B が少し低い
pix3 = review[2].get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
def px3(x, y):
    i = (y * pix3.width + x) * pix3.n
    return tuple(pix3.samples[i:i + pix3.n])
tinted = 0
for y in range(640, 1040, 2):
    for x in range(240, 960, 2):
        r, g, b = px3(x, y)
        if r > 200 and 4 <= r - b <= 50 and abs(g - b) <= 20:
            tinted += 1
check("中央に透かしの薄赤が入っている", tinted > 100)
# 右上に小さなラベルがあること（濃いめの赤ピクセルがある）
label_red = 0
for y in range(0, 70):
    for x in range(820, 1190):
        r, g, b = px(x, y)
        if r > 150 and g < 130 and b < 130:
            label_red += 1
check("右上に「確認用・提出不可」ラベルがある", label_red > 20)

fails = [n for n, ok in checks if not ok]
for n, ok in checks:
    print(("PASS " if ok else "FAIL ") + n)
print(f"{len(checks) - len(fails)}/{len(checks)} passed")
sys.exit(1 if fails else 0)
