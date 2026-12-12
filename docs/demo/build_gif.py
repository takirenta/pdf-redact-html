#!/usr/bin/env python3
"""capture.mjs のコマにカーソルを描き、ffmpegで docs/demo.gif にする。

画面そのものは実物の pdf-redact.html のスクリーンショットで、
足すのはヘッドレスでは写らないマウスカーソルだけ。

  python3 docs/demo/build_gif.py <workdir>
"""
import json
import os
import subprocess
import sys

from PIL import Image, ImageDraw

work = sys.argv[1]
frames = json.load(open(os.path.join(work, "frames.json")))
seq = os.path.join(work, "seq")
os.makedirs(seq, exist_ok=True)

# 普通の矢印カーソル（先端がマウス位置）
CURSOR = [(0, 0), (0, 17), (4.5, 13), (7, 19), (9.5, 18), (7, 12), (12, 12)]
for i, fr in enumerate(frames):
    img = Image.open(os.path.join(work, "frames", fr["name"])).convert("RGB")
    x, y = fr["mouse"]
    d = ImageDraw.Draw(img)
    d.polygon([(x + a * 1.3, y + b * 1.3) for a, b in CURSOR],
              fill=(255, 255, 255), outline=(0, 0, 0), width=2)
    img.save(os.path.join(seq, f"{i:04d}.png"))

subprocess.run([
    "ffmpeg", "-y", "-loglevel", "error", "-framerate", "10",
    "-i", os.path.join(seq, "%04d.png"),
    "-vf", "split[a][b];[a]palettegen=max_colors=128[p];"
           "[b][p]paletteuse=dither=none",
    "-loop", "0", "docs/demo.gif",
], check=True)
print(f"{len(frames) / 10:.1f} 秒, {os.path.getsize('docs/demo.gif')} バイト")
