#!/usr/bin/env python3
"""Second batch: richer geometric marks (still minimal, monochrome).

    python3 design/concepts2.py
"""

from __future__ import annotations

import math
import os
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1  # reuse stroke helpers
from concepts import P, polar, poly_pts, round_line, ring, dot, poly_outline, MARK

SS = c1.SS
W = c1.W
C = c1.C
CLEAR = (0, 0, 0, 0)


# ----------------------------------------------------------------------------
# batch 2 concepts
# ----------------------------------------------------------------------------
def c_octagram(d):
    """Eight-point star medallion with a round aperture."""
    R, r = 276, 150
    pts = []
    for i in range(8):
        pts.append(polar(R, 90 + 45 * i))
        pts.append(polar(r, 90 + 45 * i + 22.5))
    d.polygon(pts, fill=MARK)
    rr = 78 * SS
    d.ellipse([C[0] - rr, C[1] - rr, C[0] + rr, C[1] + rr], fill=CLEAR)


def c_twostar(d):
    """Two rotated eight-point stars, outlined -> geometric rosette."""
    w = 34
    for off in (0, 22.5):
        R, r = 268, 150
        pts = []
        for i in range(8):
            pts.append(polar(R, 90 + 45 * i + off))
            pts.append(polar(r, 90 + 45 * i + 22.5 + off))
        poly_outline(d, pts, w)


def c_asterisk_ring(d):
    """Sixteen rays crossed by two concentric rings."""
    w = 34
    R = 272
    for a in range(0, 360, 22):
        round_line(d, polar(70, a), polar(R, a), w)
    ring(d, 190, w)
    ring(d, 120, w)


def c_mesh(d):
    """Hexagonal node network."""
    R = 244
    ew, nw = 30, 46
    verts = [polar(R, 90 + 60 * i) for i in range(6)]
    for i in range(6):
        round_line(d, verts[i], verts[(i + 1) % 6], ew)
    for v in verts:
        round_line(d, P(0, 0), v, ew)
    dot(d, nw)


def c_orbit(d):
    """Ring with a gap and an orbiting node."""
    ring_r, w = 244, 52
    bbox = [C[0] - ring_r * SS, C[1] - ring_r * SS,
            C[0] + ring_r * SS, C[1] + ring_r * SS]
    d.arc(bbox, start=38, end=322, fill=MARK, width=int(w * SS))
    r = 62
    for ang, filled in ((20, True), (200, False)):
        cx, cy = C[0] + ring_r * SS * math.cos(math.radians(ang)), \
            C[1] + ring_r * SS * math.sin(math.radians(ang))
        if filled:
            d.ellipse([cx - r * SS, cy - r * SS, cx + r * SS, cy + r * SS], fill=MARK)
        else:
            d.ellipse([cx - r * SS, cy - r * SS, cx + r * SS, cy + r * SS],
                      outline=MARK, width=int(30 * SS))
    dot(d, 66)


def c_spiral(d):
    """Squared spiral, one continuous rounded stroke."""
    pts = []
    x0, y0, x1, y1 = -230, -230, 230, 230
    x, y = x0, y1
    layer_end = 34
    while (x1 - x0) > 90 and (y1 - y0) > 90:
        pts += [(x, y)]
        x = x1; pts += [(x, y)]
        y = y0; pts += [(x, y)]
        x = x0; pts += [(x, y)]
        y = y1; pts += [(x, y)]
        x0 += 34; y0 += 34; x1 -= 34; y1 -= 34
    pts = [P(px, py) for px, py in pts]
    for i in range(len(pts) - 1):
        round_line(d, pts[i], pts[i + 1], 30)


def c_gem(d):
    """Faceted round-brilliant diamond."""
    w = 34
    table_l = P(-108, -150); table_r = P(108, -150)
    gird_l = P(-210, -10); gird_r = P(210, -10)
    culet = P(0, 196)
    outline = [table_l, table_r, gird_r, culet, gird_l]
    poly_outline(d, outline, w)
    round_line(d, table_l, gird_l, w)
    round_line(d, table_r, gird_r, w)
    round_line(d, table_l, gird_r, w)
    round_line(d, table_r, gird_l, w)
    round_line(d, P(-108, -150), P(0, -190), w)
    round_line(d, P(108, -150), P(0, -190), w)
    round_line(d, P(-210, -10), P(0, -190), w)
    round_line(d, P(210, -10), P(0, -190), w)


def c_mono_a(d):
    """Geometric letter A."""
    w = 74
    round_line(d, P(-172, 168), P(0, -196), w)
    round_line(d, P(172, 168), P(0, -196), w)
    round_line(d, P(-104, 44), P(104, 44), w)


def c_nest_hex(d):
    """Nested rotated hexagons around a core."""
    layout = ((262, 0, 44), (186, 30, 40), (112, 0, 36))
    for R, rot, w in layout:
        poly_outline(d, poly_pts(R, [90 + rot + 60 * i for i in range(6)]), w)
    dot(d, 46)


def c_interlace(d):
    """Two rotated triangles forming an interlocked hexagram."""
    w = 42
    for rot in (0, 60):
        poly_outline(d, poly_pts(258, [90 + rot + 120 * i for i in range(3)]), w)


CONCEPTS = {
    "21_octagram": c_octagram,
    "22_twostar": c_twostar,
    "23_asterisk_ring": c_asterisk_ring,
    "24_mesh": c_mesh,
    "25_orbit": c_orbit,
    "26_spiral": c_spiral,
    "27_gem": c_gem,
    "28_mono_a": c_mono_a,
    "29_nest_hex": c_nest_hex,
    "30_interlace": c_interlace,
}


def main():
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "concepts")
    os.makedirs(outdir, exist_ok=True)
    for name, fn in CONCEPTS.items():
        path = os.path.join(outdir, f"{name}.png")
        c1.render(fn).save(path)
        print("wrote", path)

    from PIL import ImageDraw as ID
    cell, pad, lab = 300, 24, 40
    cols = 5
    rows = (len(CONCEPTS) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * (cell + pad) + pad,
                              rows * (cell + pad + lab) + pad), (232, 232, 235))
    sd = ID.Draw(sheet)
    font = c1._font(22)
    for i, (name, fn) in enumerate(CONCEPTS.items()):
        img = c1.render(fn, cell).convert("RGBA")
        x = pad + (i % cols) * (cell + pad)
        y = pad + (i // cols) * (cell + pad + lab)
        sheet.paste(img, (x, y), img)
        sd.text((x, y + cell + 6), name.split("_", 1)[1], fill=(60, 60, 64), font=font)
    sheet.save(os.path.join(outdir, "_sheet2.png"))
    print("wrote", os.path.join(outdir, "_sheet2.png"))


if __name__ == "__main__":
    main()
