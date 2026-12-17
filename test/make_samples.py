#!/usr/bin/env python3
"""テスト用サンプルPDFを生成する。要 PyMuPDF と Pillow（CCITT生成用）。

スキャン模擬は、600x800ptのページ全面を600x800ピクセルの画像1枚で埋める。
上下に開示部分の文字状パターン、中央（x=145..460, y=335..400）に
不開示部分の市松模様を置く。テストでは x=100..500, y=300..430 を黒塗りする。
"""
import io
import math
import os
import sys

import pymupdf as fitz
from PIL import Image

SECRET_A = "秘密情報A: 個人の氏名と住所"
SECRET_B = "秘密情報B: 連絡先電話番号"
PUBLIC_1 = "公開してよい情報: 会議の開催日時"
PUBLIC_2 = "公開してよい情報: 担当部署"
out = sys.argv[1] if len(sys.argv) > 1 else "."
os.makedirs(out, exist_ok=True)

# --- 通常の文字PDF（既存の回帰テスト用） ---
doc = fitz.open()
p = doc.new_page(width=595, height=842)
p.insert_text((72, 100), PUBLIC_1, fontname="japan")
p.insert_text((72, 160), SECRET_A, fontname="japan")
p.insert_text((72, 220), SECRET_B, fontname="japan")
w, h = 200, 120
pix = fitz.Pixmap(fitz.csRGB, w, h, bytes((200, 30, 30)) * (w * h), False)
p.insert_image(fitz.Rect(50, 300, 250, 420), pixmap=pix)
p.insert_text((72, 480), PUBLIC_2, fontname="japan")
p = doc.new_page(width=595, height=842)
p.insert_text((72, 100), "ページ2 の公開情報", fontname="japan")
p.insert_text((72, 160), SECRET_A, fontname="japan")
p = doc.new_page(width=595, height=842)
p.insert_text((72, 100), "ページ3 の公開情報", fontname="japan")
doc.save(os.path.join(out, "sample.pdf")); doc.close()

doc = fitz.open(); p = doc.new_page(width=595, height=842)
p.insert_text((72, 100), SECRET_A, fontname="japan")
doc.save(os.path.join(out, "password.pdf"),
         encryption=fitz.PDF_ENCRYPT_AES_256,
         user_pw="testpass", owner_pw="ownerpass"); doc.close()

with open(os.path.join(out, "broken.pdf"), "wb") as f:
    f.write(b"this is not a pdf file at all %%%%")

# --- スキャン模擬画像 ---
W, H = 600, 800

def scan_rgb():
    data = bytearray(bytes((255, 255, 255)) * (W * H))
    def rect(x0, y0, x1, y1, color):
        for y in range(y0, y1):
            for x in range(x0, x1):
                i = (y * W + x) * 3
                data[i:i + 3] = bytes(color)
    # 開示部分: 文字の行に見立てた青・緑の短い棒
    for y in range(90, 171, 24):
        for x in range(80, 500, 36):
            rect(x, y, min(x + 24, 520), y + 10, (0, 70, 180))
    for y in range(560, 641, 24):
        for x in range(80, 500, 36):
            rect(x, y, min(x + 24, 520), y + 10, (0, 140, 70))
    # 不開示部分: ここにしか無いマゼンタ／シアンの市松
    for y in range(335, 400, 13):
        for x in range(145, 460, 15):
            color = (255, 0, 255) if (x // 15 + y // 13) % 2 == 0 else (0, 220, 255)
            rect(x, y, min(x + 15, 460), min(y + 13, 400), color)
    return fitz.Pixmap(fitz.csRGB, W, H, bytes(data), False)

def scan_gray_bytes():
    data = bytearray([255]) * (W * H)
    def rect(x0, y0, x1, y1):
        for y in range(y0, y1):
            data[y * W + x0:y * W + x1] = bytes([0]) * (x1 - x0)
    for y in list(range(90, 171, 24)) + list(range(560, 641, 24)):
        for x in range(80, 500, 36):
            rect(x, y, min(x + 24, 520), y + 10)
    for y in range(335, 400, 13):
        for x in range(145, 460, 15):
            if (x // 15 + y // 13) % 2 == 0:
                rect(x, y, min(x + 15, 460), min(y + 13, 400))
    return bytes(data)

scan = scan_rgb()

def add_ocr(p):
    # OCRの不可視文字層（render_mode=3）
    p.insert_text((80, 210), "PUBLIC OCR TOP", fontsize=24, render_mode=3)
    p.insert_text((145, 380), "SECRET OCR TEXT", fontsize=24, render_mode=3)
    p.insert_text((80, 680), "PUBLIC OCR BOTTOM", fontsize=24, render_mode=3)

def save_scan(name, insert, ocr=False, rotation=0):
    d = fitz.open()
    p = d.new_page(width=W, height=H)
    insert(d, p)
    if ocr:
        add_ocr(p)
    if rotation:
        p.set_rotation(rotation)
    d.save(os.path.join(out, name), deflate=True)
    d.close()

# 可逆RGB＋不可視OCR文字層
save_scan("scan.pdf", lambda d, p: p.insert_image(p.rect, pixmap=scan), ocr=True)
# JPEG圧縮（DCTDecode）
save_scan("scan-jpeg.pdf",
          lambda d, p: p.insert_image(p.rect, stream=scan.tobytes("jpeg", jpg_quality=92)))
# ページ自体が90度回転＋不可視OCR文字層
save_scan("scan-rotated.pdf", lambda d, p: p.insert_image(p.rect, pixmap=scan),
          ocr=True, rotation=90)
# クリッピングで中央以降が見えていない画像
def clipped(d, p):
    p.insert_image(p.rect, pixmap=scan)
    # PDF座標（左下原点）で上端250ptだけを表示する
    d.update_stream(p.get_contents()[0],
                    b"q 0 550 600 250 re W n 600 0 0 800 0 0 cm /fzImg0 Do Q")
save_scan("scan-clipped.pdf", clipped)
# ページ外へはみ出した画像。595x842のページに200x280pxの画像を
# (-20,-20,615,862) に置いてページ枠でクリップする。全面薄いグレー、
# ページ内に青い帯、ページ外（上端）にマゼンタの帯を描く。
# 保存時にページ外の画素だけが白になる（ページ内の青い帯は残る）。
def clip_hidden():
    cw, ch = 200, 280
    data = bytearray(bytes((235, 235, 235)) * (cw * ch))
    def rect(x0, y0, x1, y1, color):
        for y in range(y0, y1):
            for x in range(x0, x1):
                i = (y * cw + x) * 3
                data[i:i + 3] = bytes(color)
    # ページの内側に入る青い帯（ページ座標でおよそ x=53..541, y=295..389）
    rect(23, 100, 177, 130, (0, 70, 180))
    # ページの外に落ちるマゼンタの帯（画像上端の6px、ページ座標で y<0）
    rect(0, 0, cw, 6, (255, 0, 255))
    return fitz.Pixmap(fitz.csRGB, cw, ch, bytes(data), False)

doc = fitz.open()
p = doc.new_page(width=595, height=842)
p.insert_image(fitz.Rect(-20, -20, 615, 862), pixmap=clip_hidden())
xref = p.get_contents()[0]
content = doc.xref_stream(xref)
doc.update_stream(xref, b"q 0 0 595 842 re W n\n" + content + b"\nQ")
doc.save(os.path.join(out, "clip-hidden.pdf"), deflate=True)
doc.close()

# 画像ごと3度回転して貼った全面スキャン＋不可視OCR
# content stream の cm 行列を、画像のスケールを保ったままページ中心
# (W/2, H/2) まわりの3度回転に差し替える。画像の外接矩形はページの外へ
# 少しはみ出す。cm は PDF のユーザ空間（y-up）で解釈されるので、
# 画面（y-down）では逆回転になるが、どちらでも斜めになる。
def skewed(d, p):
    p.insert_image(p.rect, pixmap=scan)
    name = p.get_images(full=True)[0][7]
    cx, cy = W / 2, H / 2
    t = math.radians(3)
    ca, sa = math.cos(t), math.sin(t)
    # 単位正方形 → [W*cos, W*sin, -H*sin, H*cos] で回転＋スケール、
    # 平行移動成分で回転の中心を (cx, cy) に合わせる
    e = cx - (ca * cx - sa * cy)
    f = cy - (sa * cx + ca * cy)
    d.update_stream(p.get_contents()[0],
                    f"q {W * ca:.6f} {W * sa:.6f} {-H * sa:.6f} {H * ca:.6f} "
                    f"{e:.4f} {f:.4f} cm /{name} Do Q".encode())
save_scan("scan-skewed.pdf", skewed, ocr=True)

# 画像はページに軸平行に貼り、中身に +2.5 度傾いたマゼンタの帯を描く。
# 帯の中心線: y = 380 + (x - 300) * tan(2.5度)、x=150..450、半厚30px。
# テストでは、この帯に重ねた 300x30 の矩形 (x=150..450, y=365..395) に
# 角度 2.5 度を付けて黒塗りする（回転後は帯をちょうど覆う）。
# 回転後の外接矩形は x=149.49..450.51, y=358.47..401.53。
def tilted():
    data = bytearray(bytes((255, 255, 255)) * (W * H))
    def rect(x0, y0, x1, y1, color):
        for y in range(y0, y1):
            for x in range(x0, x1):
                i = (y * W + x) * 3
                data[i:i + 3] = bytes(color)
    # 開示部分: 既存のサンプルと同じ青・緑の横棒
    for y in range(90, 171, 24):
        for x in range(80, 500, 36):
            rect(x, y, min(x + 24, 520), y + 10, (0, 70, 180))
    for y in range(560, 641, 24):
        for x in range(80, 500, 36):
            rect(x, y, min(x + 24, 520), y + 10, (0, 140, 70))
    # 不開示部分: 時計回りに 2.5 度傾いたマゼンタの帯
    t = math.tan(math.radians(2.5))
    for x in range(150, 450):
        yc = 380 + (x - 300) * t
        rect(x, int(math.floor(yc - 30)), x + 1, int(math.ceil(yc + 30)),
             (255, 0, 255))
    return fitz.Pixmap(fitz.csRGB, W, H, bytes(data), False)

save_scan("scan-tilted.pdf", lambda d, p: p.insert_image(p.rect, pixmap=tilted()))

# 表示オフのレイヤー（OCG）にある画像
def invisible(d, p):
    oc = d.add_ocg("hidden", on=False)
    p.insert_image(p.rect, pixmap=scan, oc=oc)
    p.insert_text((72, 100), "VISIBLE")
save_scan("scan-invisible.pdf", invisible)

# 白黒CCITT Group 4（CCITTFaxDecode）。PillowでG4符号化し、
# TIFFのストリップをそのままPDFの画像ストリームにする。
doc = fitz.open(); p = doc.new_page(width=W, height=H)
gray = scan_gray_bytes()
xref = p.insert_image(p.rect, pixmap=fitz.Pixmap(fitz.csGRAY, W, H, gray, False))
buf = io.BytesIO()
Image.frombytes("L", (W, H), gray).convert("1").save(
    buf, format="TIFF", compression="group4")
tiff = buf.getvalue()
tags = Image.open(io.BytesIO(tiff)).tag_v2
offset, length = tags[273][0], tags[279][0]
stream = tiff[offset:offset + length]
doc.update_stream(xref, stream, compress=0)
doc.update_object(xref, f"""<< /Type /XObject /Subtype /Image
/Width {W} /Height {H} /BitsPerComponent 1 /ColorSpace /DeviceGray
/Filter /CCITTFaxDecode
/DecodeParms << /K -1 /Columns {W} /Rows {H} /BlackIs1 true >>
/Length {len(stream)} >>""")
doc.save(os.path.join(out, "scan-ccitt.pdf")); doc.close()

# 画像自体が90度回転して配置されている
doc = fitz.open(); p = doc.new_page(width=H, height=W)
p.insert_image(p.rect, pixmap=scan, rotate=90, keep_proportion=False)
doc.save(os.path.join(out, "image-rotated.pdf"), deflate=True); doc.close()

# --- ベクター図形（角度つき矩形でも線画が消えることの確認用） ---
# 600x800のページに、赤い正方形の輪郭（270..330, 350..410、線幅3）、
# 横線 (100,300)-(500,300)、文字 "SECRET TEXT" を置く。
# テストでは [150, 330, 450, 430] をドラッグして角度2.5度を付けて黒塗りする。
# 回転後の外接矩形は x=147.96..452.04, y=323.51..436.49 なので、
# 正方形は完全に入り（→消える）、横線（y=300）は外に出る（→残る）。
# 2ページ目は、→キーでページが変わらないことの確認用。
VW, VH = 600, 800
doc = fitz.open(); p = doc.new_page(width=VW, height=VH)
p.draw_rect(fitz.Rect(270, 350, 330, 410), color=(1, 0, 0), width=3)
p.draw_line(fitz.Point(100, 300), fitz.Point(500, 300), color=(0, 0, 0), width=1)
p.insert_text((210, 400), "SECRET TEXT", fontname="helv", fontsize=20)
p.insert_text((100, 100), "PUBLIC VECTOR PAGE", fontname="helv", fontsize=12)
p = doc.new_page(width=VW, height=VH)
p.insert_text((100, 100), "PUBLIC VECTOR PAGE 2", fontname="helv", fontsize=12)
doc.save(os.path.join(out, "vector-seal.pdf")); doc.close()

# 同じ画像XObjectを2か所に配置（片方だけ黒塗りする）
doc = fitz.open(); p = doc.new_page(width=W, height=H)
xref = p.insert_image(fitz.Rect(0, 0, 300, 400), pixmap=scan)
p.insert_image(fitz.Rect(300, 400, 600, 800), xref=xref)
doc.save(os.path.join(out, "shared-image.pdf"), deflate=True); doc.close()

# --- メタデータ満載（保存時に消えることの確認用） ---
# 目印はすべて SECRET-META- で始まる。しおりとリンクは残るのが正しい。
doc = fitz.open(); p = doc.new_page(width=595, height=842)
p.insert_text((72, 100), PUBLIC_1, fontname="japan")
p.insert_text((72, 160), SECRET_A, fontname="japan")
p.insert_link({"kind": fitz.LINK_URI, "from": fitz.Rect(72, 200, 220, 220),
               "uri": "https://example.com/public"})
annot = p.add_text_annot((72, 260), "SECRET-META-COMMENT")
annot.set_info(title="SECRET-META-ANNOT-AUTHOR",
               subject="SECRET-META-ANNOT-SUBJECT")
annot.update()
doc.set_toc([[1, "公開のしおり", 1]])
doc.set_metadata({"title": "SECRET-META-TITLE", "author": "SECRET-META-AUTHOR",
                  "subject": "SECRET-META-SUBJECT", "keywords": "SECRET-META-KEYWORDS",
                  "creator": "SECRET-META-CREATOR", "producer": "SECRET-META-PRODUCER",
                  "creationDate": "D:20200101000000", "modDate": "D:20200102000000",
                  "trapped": "True"})
doc.set_xml_metadata("<x:xmpmeta xmlns:x='adobe:ns:meta/'>"
                     "<rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'>"
                     "<rdf:Description rdf:about='' "
                     "xmlns:dc='http://purl.org/dc/elements/1.1/'>"
                     "<dc:title>SECRET-META-XMP</dc:title>"
                     "</rdf:Description></rdf:RDF></x:xmpmeta>")
doc.embfile_add("secret.txt", b"SECRET-META-ATTACHMENT",
                desc="SECRET-META-ATTACH-DESC")
catalog = doc.pdf_catalog()
info = int(doc.xref_get_key(-1, "Info")[1].split()[0])
doc.xref_set_key(info, "CustomSecret", "(SECRET-META-CUSTOM)")
doc.xref_set_key(catalog, "PieceInfo",
                 "<< /App << /Private (SECRET-META-PIECEINFO) >> >>")
doc.xref_set_key(catalog, "StructTreeRoot",
                 "<< /Type /StructTreeRoot /K << /ActualText (SECRET-META-ACTUALTEXT) >> >>")
doc.xref_set_key(catalog, "OpenAction",
                 "<< /S /JavaScript /JS (SECRET-META-OPENJS) >>")
doc.xref_set_key(catalog, "AA",
                 "<< /WC << /S /JavaScript /JS (SECRET-META-DOCAA) >> >>")
doc.xref_set_key(catalog, "Names/JavaScript",
                 "<< /Names [(x) << /S /JavaScript /JS (SECRET-META-NAMEJS) >>] >>")
doc.xref_set_key(catalog, "AcroForm",
                 "<< /Fields [] /XFA (SECRET-META-XFA) /SigFlags 3 >>")
# ページのサムネイル・更新日時・ページID・自動実行
thumb = doc.get_new_xref()
doc.update_object(thumb, "<< /Type /XObject /Subtype /Image /Width 1 "
                          "/Height 1 /BitsPerComponent 8 "
                          "/ColorSpace /DeviceRGB /Length 3 >>")
doc.update_stream(thumb, b"\xff\x00\xff")
doc.xref_set_key(p.xref, "Thumb", f"{thumb} 0 R")
doc.xref_set_key(p.xref, "LastModified", "(SECRET-META-PAGEDATE)")
doc.xref_set_key(p.xref, "ID", "(SECRET-META-PAGEID)")
doc.xref_set_key(p.xref, "AA",
                 "<< /O << /S /JavaScript /JS (SECRET-META-PAGEAA) >> >>")
# 文書ID（目印の16進）
marker_id = b"SECRET-META-DOCID!".hex().upper()
doc.xref_set_key(-1, "ID", f"[<{marker_id}><{marker_id}>]")
doc.save(os.path.join(out, "metadata.pdf")); doc.close()

print("samples done")
