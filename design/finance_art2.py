#!/usr/bin/env python3
"""Third batch: more artistic finance marks.

    python3 design/finance_art2.py
"""

from __future__ import annotations

import math
import os
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
import make_icon as mk
from concepts import P, polar, round_line, ring, dot, poly_outline, MARK

SS = c1.SS
W = c1.W
C = c1.C
CLEAR = (0, 0, 0, 0)


def spark4(d, c, R, inner, w):
    pts = []
    for i in range(4):
        pts.append((c[0] + R * SS * math.cos(math.radians(90 * i)),
                    c[1] + R * SS * math.sin(math.radians(90 * i))))
    # filled 4-point sparkle
    poly = []
    for i in range(4):
        poly.append(polar(R, 90 * i))
        poly.append(polar(inner, 90 * i + 45))
    d.polygon(poly, fill=MARK)


def arrow(d, tail, tip, w, head=60):
    round_line(d, tail, tip, w)
    ang = math.degrees(math.atan2(tip[1] - tail[1], tip[0] - tail[0]))
    for da in (150, -150):
        b = math.radians(ang + da)
        end = (tip[0] + head * SS * math.cos(b), tip[1] + head * SS * math.sin(b))
        round_line(d, tip, end, w)


def f_compass(d):
    """Compass rose: alternating long/short star points around a core."""
    pts = []
    for i in range(8):
        R = 252 if i % 2 == 0 else 172
        pts.append(polar(R, 90 + 45 * i))
        pts.append(polar(66, 90 + 45 * i + 22.5))
    poly_outline(d, pts, 28)
    ring(d, 44, 22)


def f_tree(d):
    """Wealth tree: symmetric branches with coin buds."""
    round_line(d, P(0, 236), P(0, 24), 36)
    for sx in (-1, 1):
        b1 = P(sx * 94, -70)
        round_line(d, P(0, 24), b1, 30)
        for s2 in (-1, 1):
            tip = P(sx * 94 + s2 * 60, -168)
            round_line(d, b1, tip, 26)
            dot(d, 30)
            d.ellipse([tip[0] - 30 * SS, tip[1] - 30 * SS,
                       tip[0] + 30 * SS, tip[1] + 30 * SS], fill=MARK)


def f_peak(d):
    """Mountain range with a star at the summit."""
    m = [P(-238, 182), P(-96, -26), P(-6, 78), P(98, -122), P(238, 182)]
    for a, b in zip(m, m[1:]):
        round_line(d, a, b, 34)
    spark4(d, P(98, -122), 74, 20, 0)


def f_coins(d):
    """Stack of coins with a rising arrow."""
    for y in (74, 26, -22):
        d.ellipse([C[0] - 176 * SS, C[1] + (y - 56) * SS,
                   C[0] - 30 * SS, C[1] + (y + 56) * SS], outline=MARK, width=26 * SS)
    arrow(d, P(96, 150), P(210, -110), 26)


def f_helix(d):
    """Double helix (growth)."""
    for phase in (0, math.pi):
        pts = []
        for k in range(0, 121):
            t = k / 120.0
            y = -232 + t * 464
            x = 128 * math.sin(2 * math.pi * 1.5 * t + phase)
            pts.append(P(x, y))
        for a, b in zip(pts, pts[1:]):
            round_line(d, a, b, 26)


def f_mandala(d):
    """Radial gauge: ring with ticks of alternating length."""
    ring(d, 138, 40)
    for i in range(16):
        ang = 90 + 22.5 * i
        L = 252 if i % 2 == 0 else 206
        round_line(d, polar(178, ang), polar(L, ang), 24)


def f_orbit(d):
    """Ring with an orbiting arrow."""
    ring(d, 158, 40)
    d.arc([C[0] - 232 * SS, C[1] - 232 * SS, C[0] + 232 * SS, C[1] + 232 * SS],
          start=196, end=344, fill=MARK, width=int(34 * SS))
    tip = polar(232, -16)
    ang = -16 + 90
    for da in (150, -150):
        b = math.radians(ang + da)
        end = (tip[0] + 58 * SS * math.cos(b), tip[1] + 58 * SS * math.sin(b))
        round_line(d, tip, end, 30)
    dot(d, 40)


def f_spark_growth(d):
    """Ascending bars topped by an AI spark."""
    xs = [-150, 0, 150]
    tops = [120, 30, -60]
    for xi, top in zip(xs, tops):
        d.rounded_rectangle([C[0] + (xi - 42) * SS, C[1] + top * SS,
                             C[0] + (xi + 42) * SS, C[1] + 200 * SS],
                            radius=30 * SS, fill=MARK)
    spark4(d, P(0, -150), 92, 26, 0)


CONCEPTS = {
    "11_compass": f_compass,
    "12_tree": f_tree,
    "13_peak": f_peak,
    "14_coins": f_coins,
    "15_helix": f_helix,
    "16_mandala": f_mandala,
    "17_orbit": f_orbit,
    "18_spark_growth": f_spark_growth,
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
    sheet.save(os.path.join(outdir, "_art2_sheet.png"))
    print("wrote _art2_sheet.png")


if __name__ == "__main__":
    main()
