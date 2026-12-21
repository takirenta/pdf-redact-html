#!/usr/bin/env python3
"""ズーム中に引いた黒塗りの保存結果を検証する。要 PyMuPDF。
zoom.mjs が作った zoom-redacted.pdf / zoom-skewed-redacted.pdf /
zoom-mixed-redacted.pdf を、座標・画素・抽出文字で確認する。"""
import json
import math
import os
import sys

import pymupdf as fitz

root = sys.argv[1] if len(sys.argv) > 1 else "test"
work = os.path.join(root, "work")
work_d = os.path.join(root, "work-deskew")
manifest = json.load(open(os.path.join(work_d, "manifest.json")))
checks = []


def check(name, ok, extra=""):
    checks.append((name, bool(ok)))
    print(("PASS" if ok else "FAIL"), name, extra)


def center_black(page, rect):
    render = page.get_pixmap(alpha=False)
    cx = int((rect[0] + rect[2]) / 2 * render.width / page.rect.width)
    cy = int((rect[1] + rect[3]) / 2 * render.height / page.rect.height)
    i = (cy * render.width + cx) * render.n
    return tuple(render.samples[i:i + 3]) == (0, 0, 0), \
        tuple(render.samples[i:i + 3])


# --- 通常ページを200%で引いた黒塗り（sample.pdf 1ページ目） ---
d = fitz.open(os.path.join(work, "zoom-redacted.pdf"))
p = d[0]
text = p.get_text()
check("zoom: 秘密Aが抽出不可", "秘密情報A" not in text)
check("zoom: 公開情報は残る", "公開してよい情報" in text)
ok, px = center_black(p, [40, 140, 555, 200])
check("zoom: 黒塗り中心が黒", ok, str(px))
d.close()

# --- 傾き補正したスキャンを200%で引いた黒塗り ---
d = fitz.open(os.path.join(work_d, "zoom-skewed-redacted.pdf"))
p = d[0]
text = p.get_text()
check("zoom+傾き: 不可視OCRの秘密が抽出不可", "SECRET OCR" not in text)
check("zoom+傾き: 見えている秘密文字も抽出不可",
      "SECRETVISIBLE" not in text)
check("zoom+傾き: 公開OCRは残る", "PUBLIC OCR TOP" in text)
ws = {w[4]: w for w in p.get_text("words")}
if "LEFTWORD" in ws and "RIGHTWORD" in ws:
    a, b = ws["LEFTWORD"], ws["RIGHTWORD"]
    slope = math.degrees(math.atan2(b[1] - a[1], b[0] - a[0]))
    check("zoom+傾き: 保存後に水平（0.3度以内）", abs(slope) < 0.3,
          f"slope={slope}")
else:
    check("zoom+傾き: 保存後に水平（0.3度以内）", False, "words not found")
ok, px = center_black(p, manifest["skewed-scan"]["rect"])
check("zoom+傾き: 黒塗り中心が黒", ok, str(px))
d.close()

# --- 90°回転した2ページ目を150%で引いた黒塗り ---
d = fitz.open(os.path.join(work_d, "zoom-mixed-redacted.pdf"))
p2 = d[1]
check("zoom+90°: 2ページ目だけ /Rotate=90", p2.rotation == 90,
      f"rot={p2.rotation}")
check("zoom+90°: 2ページ目の秘密が抽出不可",
      "SECRETSIDE" not in p2.get_text())
check("zoom+90°: 2ページ目の公開は残る", "PUBLICSIDE" in p2.get_text())
ok, px = center_black(p2, manifest["mixed"]["page2_rect_mapped"])
check("zoom+90°: 回転後の秘密位置が黒", ok, str(px))
d.close()

fails = [n for n, ok in checks if not ok]
print(f"{len(checks) - len(fails)}/{len(checks)} PASS")
sys.exit(1 if fails else 0)
