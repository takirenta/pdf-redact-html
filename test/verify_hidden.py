#!/usr/bin/env python3
"""ページ外の隠れ内容が保存後に見えるようになっていないか、画素で測る。
使い方: verify_hidden.py <work-hidden> <保存後PDFのファイル名>
元の hidden.pdf では隠れ色が 0 画素であることを前提に、
保存後の各ページで隠れ色の画素数を数える。"""
import json
import os
import sys

import pymupdf as fitz

work = sys.argv[1] if len(sys.argv) > 1 else "test/work-hidden"
outname = sys.argv[2] if len(sys.argv) > 2 else "hidden-redacted.pdf"
manifest = json.load(open(os.path.join(work, "manifest.json")))


def close(c, target, tol=45):
    return all(abs(int(a) - int(b)) <= tol for a, b in zip(c, target))


TARGETS = {k: tuple(v) for k, v in manifest["hidden_colors"].items()}
RED = tuple(manifest["red"])


def count_colors(page):
    pix = page.get_pixmap(alpha=False)
    s, n = pix.samples, pix.n
    counts = {k: 0 for k in TARGETS}
    counts["red"] = 0
    total = pix.width * pix.height
    for i in range(0, total * n, n):
        c = (s[i], s[i + 1], s[i + 2])
        for k, t in TARGETS.items():
            if close(c, t):
                counts[k] += 1
        if close(c, RED):
            counts["red"] += 1
    return counts, (pix.width, pix.height)


orig = fitz.open(os.path.join(work, "hidden.pdf"))
print("== 元PDF（隠れ色は全て0のはず） ==")
for i, p in enumerate(orig):
    counts, size = count_colors(p)
    print(f"page{i + 1} size={size} counts={counts}")
orig.close()

out = fitz.open(os.path.join(work, outname))
print(f"== 保存後 {outname} ==")
leak_total = 0
for i, p in enumerate(out):
    counts, size = count_colors(p)
    leak = sum(counts[k] for k in TARGETS)
    leak_total += leak
    print(f"page{i + 1} size={size} counts={counts} leak={leak}")
    print(f"page{i + 1} text has VISIBLE: {'VISIBLE' in p.get_text()}"
          f" / HIDDENTEXT extracted: {'HIDDENTEXT' in p.get_text()}"
          f" / CROPHIDDEN extracted: {'CROPHIDDEN' in p.get_text()}")
out.close()
print(f"LEAK_TOTAL={leak_total}")
