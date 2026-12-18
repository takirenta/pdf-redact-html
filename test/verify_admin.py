#!/usr/bin/env python3
"""多ページスキャン回帰の保存後検証。要 PyMuPDF。

test/work-admin/admin-{bwscan,color}-{3,10}p-redacted.pdf について:
- 全ページに画像が残っている（ストリームが落ちていない）
- 各ページを描画して、ほぼ白紙でないこと
- 黒塗り3か所の中心が黒いこと
使い方: verify_admin.py <test/work-admin のパス>
"""
import os
import sys

import pymupdf as fitz

work = sys.argv[1] if len(sys.argv) > 1 else "test/work-admin"
failures = 0


def check(name, ok, extra=""):
    global failures
    print(f"{'PASS' if ok else 'FAIL'} {name} {extra}")
    if not ok:
        failures += 1


# 黒塗り矩形（regression.mjs と同じ）の中心
CENTERS = [(262, 190), (297, 262), (262, 286)]

for typ in ("bwscan", "color"):
    for pages in (3, 10):
        path = os.path.join(work, f"admin-{typ}-{pages}p-redacted.pdf")
        doc = fitz.open(path)
        check(f"{typ}-{pages}p: ページ数", len(doc) == pages, f"{len(doc)}")
        for i, page in enumerate(doc):
            imgs = page.get_images(full=True)
            check(f"{typ}-{pages}p p{i + 1}: 画像が残る", len(imgs) >= 1,
                  f"{len(imgs)} images")
            pix = page.get_pixmap(dpi=72)
            samples = pix.samples
            # ほぼ白紙判定: 非白ピクセルの割合
            total = pix.width * pix.height
            nonwhite = 0
            step = 7
            cnt = 0
            for idx in range(0, len(samples), pix.n * step):
                cnt += 1
                if samples[idx] < 240:
                    nonwhite += 1
            ratio = nonwhite / max(cnt, 1)
            check(f"{typ}-{pages}p p{i + 1}: 白紙でない", ratio > 0.02,
                  f"nonwhite={ratio:.3f}")
            for (cx, cy) in CENTERS:
                px = page.get_pixmap(dpi=72, clip=fitz.Rect(cx, cy, cx + 1, cy + 1))
                v = px.samples
                check(f"{typ}-{pages}p p{i + 1}: 黒塗り中心({cx},{cy})が黒",
                      v[0] < 60 and v[1] < 60 and v[2] < 60,
                      f"rgb={tuple(v[:3])}")
        doc.close()

print(f"{failures} FAILURES" if failures else "ALL PASS")
sys.exit(1 if failures else 0)
