#!/usr/bin/env python3
"""Further twostar refinements.

    python3 design/twostar2.py
"""

from __future__ import annotations

import os
import sys

from PIL import ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
from concepts import P, polar, poly_pts, round_line, ring, dot, poly_outline, MARK
from twostar import star_pts

SS = c1.SS
C = c1.C
CLEAR = (0, 0, 0, 0)


def u1_alt_sunburst(d):
    d.polygon(star_pts(292, 152, 0), fill=MARK)
    d.polygon(star_pts(226, 150, 22.5), fill=MARK)
    rr = 66 * SS
    d.ellipse([C[0] - rr, C[1] - rr, C[0] + rr, C[1] + rr], fill=CLEAR)


def u2_core(d):
    d.polygon(star_pts(280, 168, 0), fill=MARK)
    d.polygon(star_pts(280, 168, 22.5), fill=MARK)
    rr = 100 * SS
    d.ellipse([C[0] - rr, C[1] - rr, C[0] + rr, C[1] + rr], fill=CLEAR)
    dot(d, 44)


def u3_layered2(d):
    poly_outline(d, star_pts(282, 182, 0), 38)
    d.polygon(star_pts(158, 86, 22.5), fill=MARK)


def u4_inscribed_simple(d):
    d.polygon(star_pts(286, 152), fill=MARK)
    poly_outline(d, star_pts(196, 110, 22.5), 30, CLEAR)


def u5_concentric(d):
    poly_outline(d, star_pts(282, 176, 0), 40)
    poly_outline(d, star_pts(200, 122, 22.5), 34)


def u6_bevel(d):
    d.polygon(star_pts(288, 156), fill=MARK)
    poly_outline(d, star_pts(288, 156, 22.5), 30, CLEAR)
    rr = 70 * SS
    d.ellipse([C[0] - rr, C[1] - rr, C[0] + rr, C[1] + rr], fill=CLEAR)


CONCEPTS = {
    "u1_alt_sunburst": u1_alt_sunburst,
    "u2_core": u2_core,
    "u3_layered2": u3_layered2,
    "u4_inscribed_simple": u4_inscribed_simple,
    "u5_concentric": u5_concentric,
    "u6_bevel": u6_bevel,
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
    sheet.save(os.path.join(outdir, "_twostar2.png"))
    print("wrote _twostar2.png")


if __name__ == "__main__":
    main()
