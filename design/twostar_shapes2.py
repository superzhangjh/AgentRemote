#!/usr/bin/env python3
"""Hollow two-star rosette: fewer points paired with thinner strokes.

    python3 design/twostar_shapes2.py
"""

from __future__ import annotations

import os
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
from concepts import polar, poly_outline

SS = c1.SS
W = c1.W


def star_pts(n, R, r, offset=0.0):
    pts = []
    step = 360.0 / n
    for i in range(n):
        pts.append(polar(R, 90 + step * i + offset))
        pts.append(polar(R * r, 90 + step * i + step / 2 + offset))
    return pts


def twostar(n, stroke, R=270, r=0.556, offset_frac=0.5):
    off = (360.0 / n) * offset_frac

    def draw(d):
        poly_outline(d, star_pts(n, R, r, 0), stroke)
        poly_outline(d, star_pts(n, R, r, off), stroke)
    return draw


def compose(fn, px):
    layer = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    fn(ImageDraw.Draw(layer))
    return Image.alpha_composite(c1.mk.background(W), layer).resize((px, px), Image.LANCZOS)


# fewer points -> thinner stroke
VARIANTS = {
    "P8_s34": twostar(8, 34),
    "P7_s31": twostar(7, 31),
    "P6_s28": twostar(6, 28),
    "P5_s24": twostar(5, 24),
    "P4_s20": twostar(4, 20),
}


def main():
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "concepts")
    for name, fn in VARIANTS.items():
        compose(fn, 512).save(os.path.join(outdir, f"tw2_{name}.png"))

    cell, pad, lab = 300, 24, 40
    cols = 5
    sheet = Image.new("RGB", (cols * (cell + pad) + pad, cell + 2 * pad + lab), (232, 232, 235))
    sd = ImageDraw.Draw(sheet)
    font = c1._font(18)
    for i, (name, fn) in enumerate(VARIANTS.items()):
        img = compose(fn, cell).convert("RGBA")
        x = pad + i * (cell + pad)
        sheet.paste(img, (x, pad), img)
        sd.text((x, pad + cell + 6), name, fill=(60, 60, 64), font=font)
    sheet.save(os.path.join(outdir, "_twostar_thin.png"))
    print("wrote _twostar_thin.png")

    n = len(VARIANTS)
    small = Image.new("RGB", (pad + n * (110 + pad), 180), (232, 232, 235))
    sd2 = ImageDraw.Draw(small)
    for i, (name, fn) in enumerate(VARIANTS.items()):
        img = compose(fn, 104).convert("RGBA")
        small.paste(img, (pad + i * (110 + pad), 26), img)
        sd2.text((pad + i * (110 + pad), 138), name, fill=(60, 60, 64), font=font)
    small.save(os.path.join(outdir, "_twostar_thin_small.png"))
    print("wrote _twostar_thin_small.png")


if __name__ == "__main__":
    main()
