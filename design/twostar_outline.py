#!/usr/bin/env python3
"""Parametric outlined two-star rosette (the "twostar" concept).

    python3 design/twostar_outline.py
"""

from __future__ import annotations

import os
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
from concepts import polar, poly_outline, MARK

SS = c1.SS
W = c1.W


def star_pts(R, r, offset=0.0, points=8):
    pts = []
    step = 360.0 / points
    for i in range(points):
        pts.append(polar(R, 90 + step * i + offset))
        pts.append(polar(r, 90 + step * i + step / 2 + offset))
    return pts


def twostar(stroke=34, R=268, r=150):
    def draw(d):
        for off in (0, 22.5):
            poly_outline(d, star_pts(R, r, off), stroke)
    return draw


def mark_layer(fn, px):
    layer = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    fn(ImageDraw.Draw(layer))
    return layer.resize((px, px), Image.LANCZOS)


def compose(fn, px):
    return Image.alpha_composite(c1.mk.background(W), mark_layer(fn, W)).resize((px, px), Image.LANCZOS)


def main():
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "concepts")
    strokes = [34, 46, 58, 70]
    # large comparison
    cell, pad, lab = 300, 24, 40
    sheet = Image.new("RGB", (len(strokes) * (cell + pad) + pad, cell + 2 * pad + lab), (232, 232, 235))
    sd = ImageDraw.Draw(sheet)
    font = c1._font(22)
    for i, s in enumerate(strokes):
        img = compose(twostar(s), cell).convert("RGBA")
        x = pad + i * (cell + pad)
        sheet.paste(img, (x, pad), img)
        sd.text((x, pad + cell + 6), f"stroke {s}", fill=(60, 60, 64), font=font)
    sheet.save(os.path.join(outdir, "_twostar_stroke.png"))

    # small-size strip for the medium stroke
    small = Image.new("RGB", (pad + 4 * (120 + pad), 200), (232, 232, 235))
    sd2 = ImageDraw.Draw(small)
    for i, s in enumerate(strokes):
        img = compose(twostar(s), 96).convert("RGBA")
        small.paste(img, (pad + i * (120 + pad), 40), img)
        sd2.text((pad + i * (120 + pad), 150), f"s{s} @96", fill=(60, 60, 64), font=font)
    small.save(os.path.join(outdir, "_twostar_small.png"))
    print("wrote _twostar_stroke.png, _twostar_small.png")


if __name__ == "__main__":
    main()
