#!/usr/bin/env python3
"""Refined crossing-curves marks (moving-average style), with over/under weave.

    python3 design/finance_ma2.py
"""

from __future__ import annotations

import math
import os
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
import make_icon as mk
from concepts import P, round_line, MARK

SS = c1.SS
W = c1.W
C = c1.C
CLEAR = (0, 0, 0, 0)


def build_curves(f1, f2, p1, p2, a1, a2, trend):
    N = 480
    s1, s2 = [], []
    for k in range(N + 1):
        t = k / N
        x = -224 + 448 * t
        base = trend * x
        s1.append((x, a1 * math.sin(2 * math.pi * f1 * t + p1) + base))
        s2.append((x, a2 * math.sin(2 * math.pi * f2 * t + p2) + base))
    return s1, s2


def crossings(s1, s2):
    out = []
    for i in range(len(s1) - 1):
        d0 = s1[i][1] - s2[i][1]
        d1 = s1[i + 1][1] - s2[i + 1][1]
        if d0 == 0 or d0 * d1 < 0:
            f = d0 / (d0 - d1) if d0 != d1 else 0
            x = s1[i][0] + (s1[i + 1][0] - s1[i][0]) * f
            y = s1[i][1] + (s1[i + 1][1] - s1[i][1]) * f
            out.append((x, y))
    return out


def draw_line(layer, seq, w):
    d = ImageDraw.Draw(layer)
    pts = [P(x, y) for x, y in seq]
    for a, b in zip(pts, pts[1:]):
        round_line(d, a, b, w)


def nearest_dir(seq, x, y):
    best = min(range(len(seq)), key=lambda i: (seq[i][0] - x) ** 2 + (seq[i][1] - y) ** 2)
    i0 = max(0, best - 4)
    i1 = min(len(seq) - 1, best + 4)
    dx = seq[i1][0] - seq[i0][0]
    dy = seq[i1][1] - seq[i0][1]
    n = math.hypot(dx, dy) or 1.0
    return dx / n, dy / n


def make(f1, f2, p1, p2, a1, a2, trend=0.0, w=26, weave=False, nodes=False):
    def f():
        s1, s2 = build_curves(f1, f2, p1, p2, a1, a2, trend)
        la = Image.new("RGBA", (W, W), (0, 0, 0, 0))
        lb = Image.new("RGBA", (W, W), (0, 0, 0, 0))
        draw_line(la, s1, w)
        draw_line(lb, s2, w)
        xs = [(x, y) for x, y in crossings(s1, s2) if -228 < x < 228]
        # A composites first (under), B on top; where A should pass over we cut a
        # clean gap in B along B's own direction, then A shows through.
        if weave:
            db = ImageDraw.Draw(lb)
            N = len(s2) - 1
            for i, (x, y) in enumerate(xs):
                if i % 2 != 0:
                    continue
                j = min(range(N + 1), key=lambda k: (s2[k][0] - x) ** 2 + (s2[k][1] - y) ** 2)
                half = int(round(w * 1.15))
                i0, i1 = j - half, j + half
                if i0 < 8:
                    i0 = 0
                if i1 > N - 8:
                    i1 = N
                seg = [P(a, b) for a, b in s2[i0:i1 + 1]]
                for a, b in zip(seg, seg[1:]):
                    round_line(db, a, b, w * 2.1, CLEAR)
        if nodes:
            dn = ImageDraw.Draw(lb)
            for x, y in xs:
                xd, yd = C[0] + x * SS, C[1] + y * SS
                r = 26 * SS
                dn.ellipse([xd - r, yd - r, xd + r, yd + r], fill=MARK)
        return (la, lb)
    return f


# variants: name -> parameters (plain, well-balanced crossings)
VARIANTS = {
    "31_x": dict(f1=1, f2=1, p1=0, p2=math.pi / 2, a1=118, a2=118),
    "32_x_rise": dict(f1=1, f2=1, p1=0, p2=math.pi / 2, a1=110, a2=110, trend=-0.16),
    "33_phi120": dict(f1=1, f2=1, p1=0, p2=2 * math.pi / 3, a1=120, a2=120),
    "34_slowfast": dict(f1=1, f2=1.8, p1=0, p2=math.pi / 2, a1=120, a2=82),
    "35_wide": dict(f1=0.8, f2=0.8, p1=0, p2=math.pi / 2, a1=124, a2=124),
    "36_asym": dict(f1=1, f2=1, p1=0, p2=math.pi / 2, a1=126, a2=92),
    "37_braid": dict(f1=1, f2=1, p1=0, p2=math.pi, a1=112, a2=112),
    "38_nodes": dict(f1=1, f2=1, p1=0, p2=math.pi / 2, a1=118, a2=118, nodes=True),
}


def render(fn, size=512):
    bg = mk.background(W)
    layer = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    for sub in fn():
        layer = Image.alpha_composite(layer, sub)
    return Image.alpha_composite(bg, layer).resize((size, size), Image.LANCZOS)


def main():
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "finance")
    os.makedirs(outdir, exist_ok=True)
    concepts = {}
    for name, kw in VARIANTS.items():
        concepts[name] = make(**kw)

    for name, fn in concepts.items():
        render(fn).save(os.path.join(outdir, f"{name}.png"))

    cell, pad, lab = 300, 24, 40
    cols = 4
    rows = (len(concepts) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * (cell + pad) + pad,
                              rows * (cell + pad + lab) + pad), (232, 232, 235))
    sd = ImageDraw.Draw(sheet)
    font = c1._font(22)
    for i, (name, fn) in enumerate(concepts.items()):
        img = render(fn, cell).convert("RGBA")
        x = pad + (i % cols) * (cell + pad)
        y = pad + (i // cols) * (cell + pad + lab)
        sheet.paste(img, (x, y), img)
        sd.text((x, y + cell + 6), name.split("_", 1)[1], fill=(60, 60, 64), font=font)
    sheet.save(os.path.join(outdir, "_ma2_sheet.png"))
    print("wrote _ma2_sheet.png")


if __name__ == "__main__":
    main()
