#!/usr/bin/env python3
"""デスキュー試作の保存結果を検証する。要 PyMuPDF。
使い方: verify_deskew.py <test/work-deskew のパス>"""
import json
import math
import os
import sys

import pymupdf as fitz

work = sys.argv[1] if len(sys.argv) > 1 else "test/work-deskew"
manifest = json.load(open(os.path.join(work, "manifest.json")))
checks = []


def check(name, ok, extra=""):
    checks.append((name, bool(ok)))
    print(("PASS" if ok else "FAIL"), name, extra)


def slope_deg(page, w1, w2):
    ws = {w[4]: w for w in page.get_text("words")}
    if w1 not in ws or w2 not in ws:
        return None
    a, b = ws[w1], ws[w2]
    return math.degrees(math.atan2(b[1] - a[1], b[0] - a[0]))


# ---------- (a) 傾いたスキャンを直して黒塗り ----------
d = fitz.open(os.path.join(work, "skewed-scan-redacted.pdf"))
p = d[0]
check("a: ページサイズは元のまま600x800",
      (p.rect.width, p.rect.height) == (600, 800), str(p.rect))
s = slope_deg(p, "LEFTWORD", "RIGHTWORD")
check("a: 保存後に文字の並びが水平（傾き0.3度以内）",
      s is not None and abs(s) < 0.3, f"slope={s}")
text = p.get_text()
check("a: 不可視OCRの秘密が抽出不可", "SECRET OCR" not in text)
check("a: 見えている秘密文字も抽出不可", "SECRETVISIBLE" not in text)
check("a: 公開OCRは残る",
      "PUBLIC OCR TOP" in text and "PUBLIC OCR BOTTOM" in text)
images = p.get_images(full=True)
check("a: ページ画像が残る", len(images) == 1)
if images:
    pix = fitz.Pixmap(d, images[0][0])
    px = {(pix.samples[i], pix.samples[i + 1], pix.samples[i + 2])
          for i in range(0, len(pix.samples), 3 * 997)}
    check("a: 埋め込み画像に秘密の市松色（マゼンタ/シアン）が無い",
          (255, 0, 255) not in px and (0, 220, 255) not in px)
render = p.get_pixmap(alpha=False)
rp = render.samples
rn = render.n


def rpx(x, y):
    i = (y * render.width + x) * rn
    return tuple(rp[i:i + 3])


check("a: 黒塗り中心が黒", rpx(300, 365) == (0, 0, 0), str(rpx(300, 365)))
check("a: 黒塗り外の公開バーが残る",
      rpx(90, 95) == (0, 70, 180) and rpx(90, 565) == (0, 140, 70),
      f"{rpx(90, 95)} {rpx(90, 565)}")
d.close()

# ---------- (b) 縦＋横向き混在 ----------
d = fitz.open(os.path.join(work, "mixed-redacted.pdf"))
check("b: 2ページのまま", len(d) == 2)
p1, p2 = d[0], d[1]
check("b: 1ページ目は回転なし・縦のまま",
      p1.rotation == 0 and p1.rect.width == 595 and p1.rect.height == 842,
      f"rot={p1.rotation} rect={p1.rect}")
check("b: 1ページ目の秘密が抽出不可", "SECRETONE" not in p1.get_text())
check("b: 1ページ目の公開は残る", "PUBLICONE" in p1.get_text())
check("b: 2ページ目だけ /Rotate=90",
      p2.rotation == 90, f"rot={p2.rotation}")
check("b: 2ページ目の大きさが横向き 842x595",
      p2.rect.width == 842 and p2.rect.height == 595, str(p2.rect))
check("b: 2ページ目の秘密が抽出不可", "SECRETSIDE" not in p2.get_text())
check("b: 2ページ目の公開は残る", "PUBLICSIDE" in p2.get_text())
render = p2.get_pixmap(alpha=False)
rp, rn = render.samples, render.n


def rpx2(x, y):
    i = (y * render.width + x) * rn
    return tuple(rp[i:i + 3])


m = manifest["mixed"]["page2_rect_mapped"]
cx, cy = int((m[0] + m[2]) / 2), int((m[1] + m[3]) / 2)
check("b: 回転後の秘密位置が黒", rpx2(cx, cy) == (0, 0, 0),
      f"at {(cx, cy)} = {rpx2(cx, cy)}")
# 緑マーカー (430,80)-(560,320) は回転後 (522,430)-(762,560) へ移る
check("b: 緑マーカーが回転後の位置に見える",
      rpx2(640, 495) == (0, 153, 0), str(rpx2(640, 495)))
d.close()

# ---------- (d) 罫線つき表 ----------
d = fitz.open(os.path.join(work, "table-redacted.pdf"))
p = d[0]
text = p.get_text()
check("d: 秘密セルが抽出不可", "SECRETCELL" not in text)
check("d: 公開セルは残る", "PUBLICCELL" in text)
drawings = p.get_drawings()
check("d: 黒塗り外の罫線は残る", len(drawings) > 0, f"{len(drawings)} drawings")
inner = manifest["table-skewed"]["inner"]
inside = []
for dr in drawings:
    for item in dr["items"]:
        pts = [pt for pt in item[1:3] if isinstance(pt, fitz.Point)]
        if not pts:
            continue
        xs = [q.x for q in pts if hasattr(q, "x")]
        ys = [q.y for q in pts if hasattr(q, "y")]
        if xs and inner[0] <= min(xs) and max(xs) <= inner[2] \
                and inner[1] <= min(ys) and max(ys) <= inner[3] \
                and (max(xs) - min(xs) > 1 or max(ys) - min(ys) > 1):
            inside.append(item)
check("d: 黒塗り範囲の内側に線画の断片が残らない", not inside,
      f"{len(inside)} items")
# 表の上辺（y≈200）が水平に戻っていること
top = [dr for dr in drawings
       if abs(dr["rect"].y0 - 200) < 3 and dr["rect"].width > 300]
check("d: 表の上辺が水平（罫線の傾き解消）", len(top) >= 1,
      f"{len(top)} candidates")
render = p.get_pixmap(alpha=False)
i = (350 * render.width + 400) * render.n
check("d: 黒塗り中心が黒",
      tuple(render.samples[i:i + 3]) == (0, 0, 0),
      str(tuple(render.samples[i:i + 3])))
d.close()

# ---------- (e) 角の欠け・白い三角の実測 ----------
d = fitz.open(os.path.join(work, "edge-redacted.pdf"))
p = d[0]
render = p.get_pixmap(alpha=False)
rp, rn = render.samples, render.n


def epx(x, y):
    i = (y * render.width + x) * rn
    return tuple(rp[i:i + 3])


check("e: ページ中央はグレー（全面画像が残る）",
      epx(300, 400) == (100, 100, 100), str(epx(300, 400)))


def is_dark(c):
    return max(c) < 200


def top_gray(x):
    for y in range(render.height):
        if is_dark(epx(x, y)):
            return y
    return None


gy1, gy2 = top_gray(30), top_gray(280)
gslope = math.degrees(math.atan2(gy2 - gy1, 250)) \
    if gy1 is not None and gy2 is not None else None
corr = abs(manifest["edge"]["correction_fine"])
check("e: グレーの上辺が補正角どおりに回っている（±0.4度）",
      gslope is not None and abs(abs(gslope) - corr) < 0.4,
      f"slope={gslope} corr={corr}")
# 白い三角（くさび）の実測。ページと同じ大きさの画像を中心まわりに
# 角度θだけ回すと、4つの角に細長いくさび状の白が出る:
#   - 角での最大の厚みは (辺の半分)*tanθ 程度（3度・600x800なら約16〜21pt）
#   - くさびは辺に沿って長く伸び、辺の中ほどで消える
#     （縦辺に沿えば数百pt、横辺に沿えば200pt超の長さになる）
# 反対側の角では、画像がはみ出した分が同じ形で切り取られる。
def white_col(x):
    col = [epx(x, y) for y in range(render.height)]
    dark_ys = [y for y, c in enumerate(col) if is_dark(c)]
    if not dark_ys:
        return render.height, render.height
    return min(dark_ys), render.height - 1 - max(dark_ys)


def white_row(y):
    row = [epx(x, y) for x in range(render.width)]
    dark_xs = [x for x, c in enumerate(row) if is_dark(c)]
    if not dark_xs:
        return render.width, render.width
    return min(dark_xs), render.width - 1 - max(dark_xs)


thick_h = (800 / 2) * math.tan(math.radians(corr))  # 横辺での最大厚 ≈20.9
thick_v = (600 / 2) * math.tan(math.radians(corr))  # 縦辺での最大厚 ≈15.7
wt, wb = white_col(2)
check("e: 左辺の上側は薄いくさび（最大厚の程度）",
      abs(wt - thick_v) <= 6, f"top={wt} expected≈{thick_v:.1f}")
check("e: 左辺の下側は長く伸びるくさび（300pt超）",
      300 <= wb <= 520, f"bottom={wb}")
wt, wb = white_col(render.width - 3)
check("e: 右辺は上下が逆になる",
      300 <= wt <= 520 and abs(wb - thick_v) <= 6,
      f"top={wt} bottom={wb} expected≈{thick_v:.1f}")
wl, wr = white_row(2)
check("e: 上辺の右側は薄いくさび（最大厚の程度）",
      abs(wr - thick_h) <= 7, f"right={wr} expected≈{thick_h:.1f}")
check("e: 上辺の左側は長く伸びるくさび（200pt超）",
      200 <= wl <= 320, f"left={wl}")
wl, wr = white_row(render.height - 3)
check("e: 下辺は左右が逆になる",
      abs(wl - thick_h) <= 7 and 200 <= wr <= 320,
      f"left={wl} right={wr} expected≈{thick_h:.1f}")
d.close()

print(f"{sum(ok for _, ok in checks)}/{len(checks)}")
sys.exit(0 if all(ok for _, ok in checks) else 1)
