#!/usr/bin/env python3
"""Hollow two-star rosette variants with fewer points.

Two overlapping n-point star outlines, offset by half a step so they
interlock. Fewer points -> calmer, less busy.

    python3 design/twostar_shapes.py
"""

from __future__ import annotations

import math
import os
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
from concepts import polar, poly_outline, MARK

SS = c1.SS
W = c1.W


def star_pts(n, R, r, offset=0.0):
    pts = []
    step = 360.0 / n
    for i in range(n):
        pts.append(polar(R, 90 + step * i + offset))
        pts.append(polar(r, 90 + step * i + step / 2 + offset))
    return pts


def twostar(n, stroke, R=270, r=150, offset_frac=0.5, fill_second=False):
    off = (360.0 / n) * offset_frac

    def draw(d):
        poly_outline(d, star_pts(n, R, r, 0), stroke)
        if fill_second:
            d.polygon(star_pts(n, R * 0.62, r * 0.62, off), fill=MARK)
        else:
            poly_outline(d, star_pts(n, R, r, off), stroke)
    return draw


def compose(fn, px):
    layer = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    fn(ImageDraw.Draw(layer))
    out = Image.alpha_composite(c1.mk.background(W), layer)
    return out.resize((px, px), Image.LANCZOS)


VARIANTS = {
    "A_8pt_stroke34": twostar(8, 34),          # current reference
    "B_8pt_stroke48": twostar(8, 48),
    "C_7pt": twostar(7, 48),
    "D_6pt": twostar(6, 48),
    "E_5pt": twostar(5, 50),
    "F_4pt": twostar(4, 52),
    "G_6pt_deep": twostar(6, 46, r=104),
    "H_5pt_round": twostar(5, 50, r=170),
}


def main():
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "concepts")
    for name, fn in VARIANTS.items():
        compose(fn, 512).save(os.path.join(outdir, f"tw_{name}.png"))
        print("wrote", name)

    cell, pad, lab = 300, 24, 40
    cols = 4
    rows = (len(VARIANTS) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * (cell + pad) + pad,
                              rows * (cell + pad + lab) + pad), (232, 232, 235))
    sd = ImageDraw.Draw(sheet)
    font = c1._font(20)
    for i, (name, fn) in enumerate(VARIANTS.items()):
        img = compose(fn, cell).convert("RGBA")
        x = pad + (i % cols) * (cell + pad)
        y = pad + (i // cols) * (cell + pad + lab)
        sheet.paste(img, (x, y), img)
        sd.text((x, y + cell + 6), name, fill=(60, 60, 64), font=font)
    sheet.save(os.path.join(outdir, "_twostar_shapes.png"))
    print("wrote _twostar_shapes.png")

    # small-size strip to check legibility
    n = len(VARIANTS)
    small = Image.new("RGB", (pad + n * (100 + pad), 190), (232, 232, 235))
    sd2 = ImageDraw.Draw(small)
    for i, (name, fn) in enumerate(VARIANTS.items()):
        img = compose(fn, 96).convert("RGBA")
        small.paste(img, (pad + i * (100 + pad), 30), img)
        sd2.text((pad + i * (100 + pad), 140), name.split("_")[0], fill=(60, 60, 64), font=font)
    small.save(os.path.join(outdir, "_twostar_shapes_small.png"))
    print("wrote _twostar_shapes_small.png")


if __name__ == "__main__":
    main()
