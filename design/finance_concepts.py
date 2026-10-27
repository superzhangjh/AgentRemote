#!/usr/bin/env python3
"""Minimal geometric finance/stock icons in the app-mark design language.

Dark squircle background, monochrome off-white geometry, thin rounded lines.
    python3 design/finance_concepts.py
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


def bar(d, cx, half_w, top, bottom, w=0, fill=True):
    r = half_w * 0.5
    x0, x1 = C[0] + (cx - half_w) * SS, C[0] + (cx + half_w) * SS
    y0, y1 = C[1] + top * SS, C[1] + bottom * SS
    if fill:
        d.rounded_rectangle([x0, y0, x1, y1], radius=r * SS, fill=MARK)
    else:
        d.rounded_rectangle([x0, y0, x1, y1], radius=r * SS, outline=MARK, width=int(w * SS))


def arrow_head(d, tip, ang_deg, size, w):
    a = math.radians(ang_deg)
    for da in (150, -150):
        b = a + math.radians(da)
        end = (tip[0] + size * SS * math.cos(b), tip[1] + size * SS * math.sin(b))
        round_line(d, tip, end, w)


def f_candles(d):
    """Four ascending candlesticks with wicks."""
    xs = [-186, -62, 62, 186]
    tops = [70, 0, -70, -140]
    for xi, top in zip(xs, tops):
        round_line(d, P(xi, top - 46), P(xi, 190), 15)      # wick
        bar(d, xi, 34, top, 130)                            # body


def f_bars(d):
    """Four ascending bars + up arrow."""
    xs = [-186, -62, 62, 186]
    tops = [130, 70, 10, -50]
    for xi, top in zip(xs, tops):
        bar(d, xi, 40, top, 190)
    round_line(d, P(-186, 60), P(210, -140), 24)
    arrow_head(d, P(210, -140), math.degrees(math.atan2(-200, 396)), 60, 24)


def f_trend(d):
    """Upward line chart with arrow."""
    pts = [P(-210, 150), P(-110, 40), P(-10, 110), P(110, -40), P(210, -140)]
    for a, b in zip(pts, pts[1:]):
        round_line(d, a, b, 28)
    round_line(d, P(-210, 190), P(210, 190), 18)            # baseline
    arrow_head(d, P(210, -140), math.degrees(math.atan2(-100, 100)), 62, 28)


def f_axis(d):
    """L axis with an ascending line."""
    round_line(d, P(-170, -180), P(-170, 180), 26)          # y axis
    round_line(d, P(-170, 180), P(210, 180), 26)            # x axis
    pts = [P(-120, 110), P(-30, 30), P(60, 70), P(180, -110)]
    for a, b in zip(pts, pts[1:]):
        round_line(d, a, b, 26)
    arrow_head(d, P(180, -110), math.degrees(math.atan2(-180, 120)), 58, 26)


def f_ring_trend(d):
    """Ring with an upward arrow inside."""
    ring(d, 250, 56)
    round_line(d, P(-96, 70), P(84, -84), 30)
    arrow_head(d, P(84, -84), math.degrees(math.atan2(-154, 180)), 62, 30)


def f_pie(d):
    """Ring split into allocation wedges."""
    ring(d, 250, 56)
    for a in (90, 210, 330):
        round_line(d, P(0, 0), polar(250, a), 50)
    dot(d, 60)


def f_gem(d):
    """Faceted diamond (wealth)."""
    w = 34
    poly_outline(d, [P(-150, -120), P(150, -120), P(0, 190)], w)
    round_line(d, P(-150, -120), P(-60, -20), w)
    round_line(d, P(150, -120), P(60, -20), w)
    round_line(d, P(-60, -20), P(60, -20), w)
    round_line(d, P(-60, -20), P(0, 190), w)
    round_line(d, P(60, -20), P(0, 190), w)


def f_candle_rose(d):
    """Candlesticks arranged radially like the rosette."""
    sides = [(1, 0.55), (0.8, 0.75), (0.62, 0.95)]
    for i in range(12):
        ang = math.radians(90 + 30 * i)
        ax, ay = math.cos(ang), math.sin(ang)
        px, py = -ay, ax
        for r0, r1 in sides:
            a = P(ax * 118 * r0, ay * 118 * r0)
            b = P(ax * 250 * r1, ay * 250 * r1)
            round_line(d, a, b, 40)


CONCEPTS = {
    "01_candles": f_candles,
    "02_bars_arrow": f_bars,
    "03_trend": f_trend,
    "04_axis": f_axis,
    "05_ring_trend": f_ring_trend,
    "06_pie": f_pie,
    "07_gem": f_gem,
    "08_candle_rose": f_candle_rose,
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
    sheet.save(os.path.join(outdir, "_sheet.png"))
    print("wrote", os.path.join(outdir, "_sheet.png"))


if __name__ == "__main__":
    main()
