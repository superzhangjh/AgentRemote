#!/usr/bin/env python3
"""Final proportion polish for the twostar medallion.

    python3 design/twostar3.py
"""

from __future__ import annotations

import os
import sys

from PIL import ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
from concepts import P, dot, ring, MARK
from twostar import star_pts

SS = c1.SS
C = c1.C
CLEAR = (0, 0, 0, 0)


def punch_circle(r):
    rr = r * SS
    return [C[0] - rr, C[1] - rr, C[0] + rr, C[1] + rr]


def medallion(R, r, hole, core=None, core_ring=None):
    def draw(d):
        d.polygon(star_pts(R, r, 0), fill=MARK)
        d.polygon(star_pts(R, r, 22.5), fill=MARK)
        d.ellipse(punch_circle(hole), fill=CLEAR)
        if core is not None:
            dot(d, core)
        if core_ring is not None:
            ring(d, core_ring, 26)
    return draw


def sunburst(R1, R2, r, hole, core):
    def draw(d):
        d.polygon(star_pts(R1, r, 0), fill=MARK)
        d.polygon(star_pts(R2, r, 22.5), fill=MARK)
        d.ellipse(punch_circle(hole), fill=CLEAR)
        dot(d, core)
    return draw


CONCEPTS = {
    "v1_medallion": medallion(284, 172, 106, core=48),
    "v2_spiky": medallion(286, 150, 96, core=56),
    "v3_ringcore": medallion(284, 172, 120, core_ring=80),
    "v4_sunburst": sunburst(294, 228, 152, 66, 32),
    "v5_medallion_soft": medallion(280, 186, 112, core=52),
    "v6_sunburst_soft": sunburst(290, 236, 170, 74, 38),
}


def main():
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "concepts")
    for name, fn in CONCEPTS.items():
        c1.render(fn).save(os.path.join(outdir, f"{name}.png"))
        print("wrote", name)

    from PIL import ImageDraw as ID
    cell, pad, lab = 300, 24, 40
    cols = 3
    rows = (len(CONCEPTS) + cols - 1) // cols
    sheet = c1.Image.new("RGB", (cols * (cell + pad) + pad,
                                 rows * (cell + pad + lab) + pad), (232, 232, 235))
    sd = ID.Draw(sheet)
    font = c1._font(22)
    for i, (name, fn) in enumerate(CONCEPTS.items()):
        img = c1.render(fn, cell).convert("RGBA")
        x = pad + (i % cols) * (cell + pad)
        y = pad + (i // cols) * (cell + pad + lab)
        sheet.paste(img, (x, y), img)
        sd.text((x, y + cell + 6), name, fill=(60, 60, 64), font=font)
    sheet.save(os.path.join(outdir, "_twostar3.png"))
    print("wrote _twostar3.png")


if __name__ == "__main__":
    main()
