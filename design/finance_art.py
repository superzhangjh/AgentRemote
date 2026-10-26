#!/usr/bin/env python3
"""A more artistic take on finance/stock marks, same design language.

Radial charts, spirals, constellations, concentric geometry: minimal,
monochrome, thin rounded lines on the dark squircle.

    python3 design/finance_art.py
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


def arrow_head(d, ang_deg, size, w, at=None):
    tip = at if at is not None else P(0, 0)
    a = math.radians(ang_deg)
    for da in (150, -150):
        b = a + math.radians(da)
        end = (tip[0] + size * SS * math.cos(b), tip[1] + size * SS * math.sin(b))
        round_line(d, tip, end, w)


def f_radial_bars(d):
    """Radial bar chart: 12 spokes growing around a core."""
    dot(d, 34)
    for i in range(12):
        ang = 90 + 30 * i
        r0 = 66
        r1 = 150 + 100 * (i / 11.0)
        round_line(d, polar(r0, ang), polar(r1, ang), 40)


def f_radial_bars_sym(d):
    """Radial bars mirrored, like a session dial."""
    dot(d, 34)
    lens = [250, 150, 200, 120, 220, 170, 250, 150, 200, 120, 220, 170]
    for i, L in enumerate(lens):
        round_line(d, polar(66, 90 + 30 * i), polar(L, 90 + 30 * i), 44)


def f_spiral(d):
    """Logarithmic spiral (growth)."""
    pts = []
    b = 0.17
    for k in range(0, 360 * 3 + 1):
        t = math.radians(k)
        r = 12 * math.exp(b * t)
        if r > 258:
            break
        pts.append(polar(r, k))
    for a, b2 in zip(pts, pts[1:]):
        round_line(d, a, b2, 26)


def f_constellation(d):
    """A rising line chart drawn as a constellation."""
    nodes = [(-210, 150), (-130, 40), (-40, 96), (46, -10), (128, -60), (206, -138)]
    pts = [P(*n) for n in nodes]
    for a, b in zip(pts, pts[1:]):
        round_line(d, a, b, 16)
    for p in pts[:-1]:
        d.ellipse([p[0] - 26 * SS, p[1] - 26 * SS, p[0] + 26 * SS, p[1] + 26 * SS], fill=MARK)
    # star at the peak
    tip = pts[-1]
    for i in range(4):
        a = math.radians(45 * i)
        round_line(d, tip,
                   (tip[0] + 60 * SS * math.cos(a), tip[1] + 60 * SS * math.sin(a)), 20)


def f_chevrons(d):
    """Stacked chevrons growing upward."""
    for i, (w, y, s) in enumerate(((150, 120, 40), (200, 0, 46), (250, -130, 52))):
        round_line(d, P(-w, y), P(0, y - w * 0.62), s)
        round_line(d, P(0, y - w * 0.62), P(w, y), s)


def f_coin_chart(d):
    """Engraved coin with a rising chart."""
    ring(d, 252, 44)
    ring(d, 196, 24)
    round_line(d, P(-108, 74), P(40, -70), 30)
    round_line(d, P(-40, 30), P(108, -108), 30)
    arrow_head(d, math.degrees(math.atan2(-138, 148)), 58, 30, at=P(108, -108))
    dot(d, 34)


def f_waves(d):
    """Layered rising waves with an arrow."""
    for off in (-80, 10, 100):
        pts = []
        for k in range(0, 101):
            t = k / 100.0
            x = -232 + t * 360
            y = off + 40 * math.sin(t * 2 * math.pi)
            pts.append(P(x, y))
        for a, b in zip(pts, pts[1:]):
            round_line(d, a, b, 22)
    tip = P(226, -176)
    round_line(d, P(128, -80), tip, 24)
    arrow_head(d, math.degrees(math.atan2(-76, 78)), 54, 24, at=tip)


def f_apex(d):
    """Nested diamonds: faceted wealth."""
    for k, s in enumerate((1.0, 0.68, 0.36)):
        r = 250 * s
        pts = [polar(r, 90), polar(r * 0.62, 0), polar(r, 270), polar(r * 0.62, 180)]
        # diamond
        diamond = [P(0, -r), P(r * 0.78, 0), P(0, r), P(-r * 0.78, 0)]
        poly_outline(d, diamond, 30 if k == 0 else 26)


CONCEPTS = {
    "01_radial_growth": f_radial_bars,
    "02_radial_dial": f_radial_bars_sym,
    "03_spiral": f_spiral,
    "04_constellation": f_constellation,
    "05_chevrons": f_chevrons,
    "06_coin_chart": f_coin_chart,
    "07_waves": f_waves,
    "08_apex": f_apex,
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
    sheet.save(os.path.join(outdir, "_art_sheet.png"))
    print("wrote _art_sheet.png")


if __name__ == "__main__":
    main()
