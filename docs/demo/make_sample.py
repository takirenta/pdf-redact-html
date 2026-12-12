#!/usr/bin/env python3
"""README用の架空の開示文書サンプル（支出命令書）を作る。要 Pillow と Noto CJK。

紙をスキャンしたPDFを模して、A4全面を画像1枚にしたPDFを出す。
実在の自治体・団体・個人とは関係ない。黒塗りする位置は rects.json に
PDF座標（pt）で書き出し、capture.mjs が実画面をドラッグするときに使う。

  python3 docs/demo/make_sample.py /tmp/pdf-demo
"""
import json
import os
import random
import sys

from PIL import Image, ImageDraw, ImageFilter, ImageFont

S = 3  # px / pt
W, H = 595, 842
PAPER = (247, 245, 239)
INK = (28, 28, 30)
LINE = (70, 70, 72)
LABEL_BG = (232, 229, 220)
SEAL = (178, 44, 38)
NOTO = "/usr/share/fonts/opentype/noto/"


def font(kind, pt):
    return ImageFont.truetype(f"{NOTO}Noto{kind}CJK-Regular.ttc"
                              if "Bold" not in kind else
                              f"{NOTO}Noto{kind[:-4]}CJK-Bold.ttc",
                              round(pt * S), index=0)


serif = lambda pt: font("Serif", pt)
serif_b = lambda pt: font("SerifBold", pt)
sans = lambda pt: font("Sans", pt)
sans_b = lambda pt: font("SansBold", pt)

img = Image.new("RGB", (W * S, H * S), PAPER)
d = ImageDraw.Draw(img)


def text(x, y, s, f, fill=INK, anchor="la"):
    d.text((x * S, y * S), s, font=f, fill=fill, anchor=anchor)
    return d.textlength(s, font=f) / S


def box(x0, y0, x1, y1, fill=None, outline=LINE, width=1):
    d.rectangle([x0 * S, y0 * S, x1 * S, y1 * S], fill=fill,
                outline=outline, width=round(width * S / 2))


def hanko(cx, cy, r, name):
    d.ellipse([(cx - r) * S, (cy - r) * S, (cx + r) * S, (cy + r) * S],
              outline=SEAL, width=round(1.4 * S / 2))
    f = serif_b(r * 0.78)
    for i, ch in enumerate(name):
        text(cx, cy + (i - (len(name) - 1) / 2) * r * 0.82, ch, f,
             fill=SEAL, anchor="mm")


L, R = 56, 539
text(L, 42, "青総庶第456号", sans(11))
text(R, 42, "令和8年11月18日　起案", sans(11), anchor="ra")
text(W / 2, 88, "支 出 命 令 書", serif_b(25), anchor="mm")
d.line([(W / 2 - 105) * S, 108 * S, (W / 2 + 105) * S, 108 * S],
       fill=INK, width=round(S / 2))

text(L, 128, "所管　総務部総務課庶務係", sans(11.5))
text(L, 150, "会計年度　令和8年度　一般会計", sans(11.5))
text(L, 176, "下記のとおり支出してよろしいか伺います。", serif(11.5))

# 決裁欄
for i, (role, name) in enumerate([("課長", "佐藤"), ("係長", "鈴木"),
                                  ("担当", "高橋")]):
    x0 = 372 + i * 56
    box(x0, 122, x0 + 56, 192)
    box(x0, 122, x0 + 56, 142, fill=LABEL_BG)
    text(x0 + 28, 132, role, sans_b(10.5), anchor="mm")
    hanko(x0 + 28, 167, 17, name)

# 本文の表
rows = [
    ("件名", 42, "庁舎案内業務委託料（10月分）"),
    ("支出金額", 50, None),
    ("予算科目", 40, "総務費　総務管理費　一般管理費　委託料"),
    ("履行期間", 40, "令和8年10月1日 〜 令和8年10月31日"),
    ("履行確認", 42, "令和8年10月31日　業務完了報告書により確認済み"),
    ("支払先", 42, "株式会社みどり事務サービス"),
    ("所在地", 40, "青空市中央町2丁目3番4号"),
    ("代表者", 54, None),
    ("振込先", 60, None),
    ("連絡先", 42, None),
    ("備考", 42, "請求書（令和8年11月5日付け）添付　支払期限 令和8年12月5日"),
]
rects = {}
y = 212
for label, h, value in rows:
    box(L, y, 148, y + h, fill=LABEL_BG)
    box(148, y, R, y + h)
    text(102, y + h / 2, label, sans_b(12), anchor="mm")
    x = 164
    if value:
        text(x, y + h / 2, value, serif(13), anchor="lm")
    elif label == "支出金額":
        text(x, y + h / 2, "金　621,500 円", serif_b(17), anchor="lm")
        text(310, y + h / 2, "（消費税及び地方消費税を含む）", serif(10.5),
             anchor="lm")
    elif label == "代表者":
        text(x, y + h / 2, "代表取締役　小林 健一", serif(13), anchor="lm")
        cx, cy, r = 452, y + h / 2, 21
        d.ellipse([(cx - r) * S, (cy - r) * S, (cx + r) * S, (cy + r) * S],
                  outline=SEAL, width=round(1.6 * S / 2))
        text(cx, cy - 8, "みどり", serif_b(10), fill=SEAL, anchor="mm")
        text(cx, cy + 8, "事務", serif_b(10), fill=SEAL, anchor="mm")
        rects["seal"] = [cx - r - 3, cy - r - 3, cx + r + 3, cy + r + 3]
    elif label == "振込先":
        text(x, y + 16, "第三ひるね銀行　本店営業部", serif(13), anchor="lm")
        w1 = text(x, y + 42, "普通預金　1234567", serif(13), anchor="lm")
        text(x + w1 + 18, y + 42, "口座名義　カ）ミドリジムサービス",
             serif(11.5), anchor="lm")
        rects["account"] = [x - 4, y + 30, x + w1 + 6, y + 54]
    elif label == "連絡先":
        w = text(x, y + h / 2, "担当　山田 花子　携帯 090-0000-1234",
                 serif(13), anchor="lm")
        rects["contact"] = [x - 4, y + 8, x + w + 6, y + h - 8]
    y += h

text(L, y + 22, "※ 架空のサンプル文書です。実在の自治体・団体・個人とは関係ありません。",
     sans(9.5), fill=(90, 90, 90))
text(R, 800, "1 / 1", sans(9.5), fill=(90, 90, 90), anchor="ra")

# スキャンらしい薄いムラ。読みやすさは落とさない程度に
random.seed(20261118)
px = img.load()
for _ in range(9000):
    x, y = random.randrange(W * S), random.randrange(H * S)
    if px[x, y] == PAPER:
        v = random.randint(-7, 5)
        px[x, y] = tuple(max(0, min(255, c + v)) for c in PAPER)
img = img.filter(ImageFilter.GaussianBlur(0.5))

out = sys.argv[1] if len(sys.argv) > 1 else "."
os.makedirs(out, exist_ok=True)
img.save(os.path.join(out, "sample.pdf"), resolution=72 * S)
img.save(os.path.join(out, "sample.png"))
with open(os.path.join(out, "rects.json"), "w") as f:
    json.dump(rects, f, ensure_ascii=False, indent=1)
print(rects)
