#!/usr/bin/env python3
"""Two interweaving horizontal curves, like crossing moving averages.

    python3 design/finance_ma.py
"""

from __future__ import annotations

import math
import os
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
import make_icon as mk
from concepts import P, round_line, dot, MARK

SS = c1.SS
W = c1.W
C = c1.C


def two_lines(d, f1, f2, p1, p2, a1, a2, trend=0.0, w1=26, w2=26, nodes=False):
    N = 360
    s1, s2 = [], []
    for k in range(N + 1):
        t = k / N
        x = -238 + 476 * t
        base = trend * x
        y1 = a1 * math.sin(2 * math.pi * f1 * t + p1) + base
        y2 = a2 * math.sin(2 * math.pi * f2 * t + p2) + base
        s1.append((x, y1))
        s2.append((x, y2))

    def draw(seq, w):
        pts = [P(x, y) for x, y in seq]
        for a, b in zip(pts, pts[1:]):
            round_line(d, a, b, w)

    draw(s1, w1)
    draw(s2, w2)

    if nodes:
        for i in range(N):
            d0 = s1[i][1] - s2[i][1]
            d1 = s1[i + 1][1] - s2[i + 1][1]
            if d0 == 0 or d0 * d1 < 0:
                t = d0 / (d0 - d1) if (d0 - d1) != 0 else 0
                x = s1[i][0] + (s1[i + 1][0] - s1[i][0]) * t
                y = s1[i][1] + (s1[i + 1][1] - s1[i][1]) * t
                xd, yd = C[0] + x * SS, C[1] + y * SS
                r = 40 * SS
                d.ellipse([xd - r, yd - r, xd + r, yd + r], fill=MARK)


def V(*a, **k):
    def f(d):
        two_lines(d, *a, **k)
    return f


CONCEPTS = {
    "21_opposite": V(1.5, 1.5, 0.0, math.pi, 96, 96),
    "22_double": V(1.0, 1.6, 0.3, 1.2, 96, 96),
    "23_double_nodes": V(1.0, 1.6, 0.3, 1.2, 96, 96, nodes=True),
    "24_rising": V(1.5, 1.5, 0.0, math.pi, 92, 92, trend=-0.16),
    "25_tight": V(2.0, 2.0, 0.0, math.pi, 88, 88),
    "26_rising_nodes": V(1.5, 1.5, 0.0, math.pi, 88, 88, trend=-0.16, nodes=True),
    "27_quad": V(1.0, 1.0, 0.0, math.pi / 2, 96, 96),
    "28_uneven": V(1.2, 1.7, 0.0, 1.0, 104, 78),
}


def render(fn, size=512):
    bg = mk.background(W)
    layer = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    fn(ImageDraw.Draw(layer))
    return Image.alpha_composite(bg, layer).resize((size, size), Image.LANCZOS)


def main():
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "finance")
    os.makedirs(outdir, exist_ok=True)
    for name, fn in CONCEPTS.items():
        render(fn).save(os.path.join(outdir, f"{name}.png"))

    cell, pad, lab = 300, 24, 40
    cols = 4
    rows = (len(CONCEPTS) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * (cell + pad) + pad,
                              rows * (cell + pad + lab) + pad), (232, 232, 235))
    sd = ImageDraw.Draw(sheet)
    font = c1._font(22)
    for i, (name, fn) in enumerate(CONCEPTS.items()):
        img = render(fn, cell).convert("RGBA")
        x = pad + (i % cols) * (cell + pad)
        y = pad + (i // cols) * (cell + pad + lab)
        sheet.paste(img, (x, y), img)
        sd.text((x, y + cell + 6), name.split("_", 1)[1], fill=(60, 60, 64), font=font)
    sheet.save(os.path.join(outdir, "_ma_sheet.png"))
    print("wrote _ma_sheet.png")


if __name__ == "__main__":
    main()
