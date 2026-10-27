#!/usr/bin/env python3
"""Finalize the "double" crossing-curves mark (two interweaving lines).

Exports a standalone icon set (SVG + PNGs) under design/finance/double/.

    python3 design/finance_double.py
"""

from __future__ import annotations

import math
import os
import sys

from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
import make_icon as mk
import finance_ma as fm

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "finance", "double")

# the chosen "double" parameters (two sine waves, different frequency)
F1, F2, P1, P2, A1, A2, W = 1.0, 1.6, 0.3, 1.2, 96.0, 96.0, 26.0
X_SPAN = 238.0

DOUBLE = fm.V(F1, F2, P1, P2, A1, A2)
SIZES = (16, 32, 64, 128, 256, 512, 1024)


def curve_pts(f, phase, a, n=200):
    pts = []
    for k in range(n + 1):
        t = k / n
        x = -X_SPAN + 2 * X_SPAN * t
        y = a * math.sin(2 * math.pi * f * t + phase)
        pts.append((512 + x, 512 + y))
    return pts


def svg_path(pts):
    return "M" + " L".join(f"{x:.1f},{y:.1f}" for x, y in pts)


def write_svg(path):
    body, x0, r = mk.BODY, (1024 - mk.BODY) / 2.0, mk.RADIUS
    top = "#%02X%02X%02X" % mk.BG_TOP
    bot = "#%02X%02X%02X" % mk.BG_BOTTOM
    mark = "#%02X%02X%02X" % mk.MARK
    d1 = svg_path(curve_pts(F1, P1, A1))
    d2 = svg_path(curve_pts(F2, P2, A2))
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="{top}"/>
      <stop offset="1" stop-color="{bot}"/>
    </linearGradient>
  </defs>
  <rect x="{x0:.0f}" y="{x0:.0f}" width="{body}" height="{body}" rx="{r}" ry="{r}" fill="url(#bg)"/>
  <g fill="none" stroke="{mark}" stroke-width="{W}" stroke-linecap="round" stroke-linejoin="round">
    <path d="{d1}"/>
    <path d="{d2}"/>
  </g>
</svg>
'''
    with open(path, "w") as f:
        f.write(svg)


def main():
    os.makedirs(OUT, exist_ok=True)
    icon = fm.render(DOUBLE, 1024)
    icon.save(os.path.join(OUT, "icon-1024.png"))
    for s in SIZES:
        icon.resize((s, s), Image.LANCZOS).save(os.path.join(OUT, f"icon-{s}.png"))
    write_svg(os.path.join(OUT, "icon.svg"))
    print("wrote", os.path.relpath(OUT, HERE), "->", "icon.svg +", ", ".join(f"icon-{s}.png" for s in SIZES))


if __name__ == "__main__":
    main()
