#!/usr/bin/env python3
"""Refine the two-rotated-star ("twostar") concept.

    python3 design/twostar.py
"""

from __future__ import annotations

import os
import sys

from PIL import ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
from concepts import P, polar, poly_pts, round_line, ring, dot, poly_outline, MARK

SS = c1.SS
C = c1.C
CLEAR = (0, 0, 0, 0)


def star_pts(R, r, offset=0.0, points=8):
    pts = []
    step = 360.0 / points
    for i in range(points):
        pts.append(polar(R, 90 + step * i + offset))
        pts.append(polar(r, 90 + step * i + step / 2 + offset))
    return pts


def r1_union_aperture(d):
    R, r = 280, 168
    d.polygon(star_pts(R, r), fill=MARK)
    d.polygon(star_pts(R, r, 22.5), fill=MARK)
    rr = 74 * SS
    d.ellipse([C[0] - rr, C[1] - rr, C[0] + rr, C[1] + rr], fill=CLEAR)


def r2_solid_inscribed(d):
    d.polygon(star_pts(284, 150), fill=MARK)
    poly_outline(d, star_pts(198, 104, 22.5), 26, CLEAR)
    poly_outline(d, star_pts(120, 62, 0), 22, CLEAR)


def r3_rosette_clean(d):
    for off in (0, 22.5):
        poly_outline(d, star_pts(276, 196, off), 36)


def r4_star_hole(d):
    d.polygon(star_pts(286, 158), fill=MARK)
    d.polygon(star_pts(178, 96, 22.5), fill=CLEAR)


def r5_layered(d):
    poly_outline(d, star_pts(280, 178, 0), 36)
    d.polygon(star_pts(168, 92, 22.5), fill=MARK)


def r6_union_outline(d):
    d.polygon(star_pts(282, 176), fill=MARK)
    d.polygon(star_pts(282, 176, 22.5), fill=MARK)
    poly_outline(d, star_pts(180, 108, 11.25), 24, CLEAR)


CONCEPTS = {
    "t1_union_aperture": r1_union_aperture,
    "t2_solid_inscribed": r2_solid_inscribed,
    "t3_rosette_clean": r3_rosette_clean,
    "t4_star_hole": r4_star_hole,
    "t5_layered": r5_layered,
    "t6_union_outline": r6_union_outline,
}


def main():
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "concepts")
    os.makedirs(outdir, exist_ok=True)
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
    sheet.save(os.path.join(outdir, "_twostar.png"))
    print("wrote _twostar.png")


if __name__ == "__main__":
    main()
