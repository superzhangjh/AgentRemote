#!/usr/bin/env python3
"""Explore minimal geometric icon concepts for "Agent 控制台".

All concepts are monochrome, built from straight strokes with rounded
caps or simple filled polygons, on the same dark squircle background.
Render at 4x then downsample.

    python3 design/concepts.py
"""

from __future__ import annotations

import math
import os
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import make_icon as mk  # noqa: E402

SS = mk.SS
W = mk.W
C = (W / 2.0, W / 2.0)
MARK = mk.MARK + (255,)


# ----------------------------------------------------------------------------
# stroke helpers (coordinates in canvas px, scaled by SS)
# ----------------------------------------------------------------------------
def P(x, y):
    return (C[0] + x * SS, C[1] + y * SS)


def round_line(d, p1, p2, w, color=MARK):
    d.line([p1, p2], fill=color, width=max(1, int(w * SS)), joint="curve")
    r = w * SS / 2.0
    for x, y in (p1, p2):
        d.ellipse([x - r, y - r, x + r, y + r], fill=color)


def poly_outline(d, pts, w, color=MARK):
    n = len(pts)
    for i in range(n):
        round_line(d, pts[i], pts[(i + 1) % n], w, color)


def ring(d, R, w, color=MARK):
    d.ellipse([C[0] - R * SS, C[1] - R * SS, C[0] + R * SS, C[1] + R * SS],
              outline=color, width=max(1, int(w * SS)))


def dot(d, r, color=MARK):
    d.ellipse([C[0] - r * SS, C[1] - r * SS, C[0] + r * SS, C[1] + r * SS],
              fill=color)


def polar(R, deg):
    a = math.radians(deg)
    return P(R * math.cos(a), R * math.sin(a))


def poly_pts(R, angles):
    return [polar(R, a) for a in angles]


# ----------------------------------------------------------------------------
# concepts
# ----------------------------------------------------------------------------
def c_asterisk8(d):
    """Four bars through the centre -> eight even points."""
    R, w = 250, 62
    for a in (0, 45, 90, 135):
        round_line(d, polar(-R, a), polar(R, a), w)


def c_asterisk6(d):
    """Three bars -> six even points."""
    R, w = 250, 64
    for a in (90, 30, 150):
        round_line(d, polar(-R, a), polar(R, a), w)


def c_hexagon_dot(d):
    """Rounded hexagon with a centre dot."""
    R, w = 250, 60
    poly_outline(d, poly_pts(R, (90, 150, 210, 270, 330, 30)), w)
    dot(d, 78)


def c_cube(d):
    """Isometric cube: hexagonal outline with three inner edges."""
    R, w = 250, 56
    poly_outline(d, poly_pts(R, (90, 150, 210, 270, 330, 30)), w)
    for a in (30, 150, 270):
        round_line(d, P(0, 0), polar(R, a), w)


def c_target(d):
    """Ring with a centre dot."""
    ring(d, 250, 62)
    dot(d, 82)


def c_brackets(d):
    """Four corner brackets framing a centre dot."""
    h, arm, w = 236, 130, 62
    for sx in (-1, 1):
        for sy in (-1, 1):
            corner = P(sx * h, sy * h)
            round_line(d, corner, P(sx * (h - arm), sy * h), w)
            round_line(d, corner, P(sx * h, sy * (h - arm)), w)
    dot(d, 66)


def c_sparkle4(d):
    """Four-point sparkle: concentric distance field, straight edges."""
    outer, inner = 272, 60
    pts = []
    for i in range(4):
        pts.append(polar(outer, 90 * i))
        pts.append(polar(inner, 90 * i + 45))
    d.polygon(pts, fill=MARK)


def c_ring_chevron(d):
    """Console prompt chevron inside a ring."""
    ring(d, 250, 58)
    w = 64
    round_line(d, P(-68, -104), P(96, 0), w)
    round_line(d, P(96, 0), P(-68, 104), w)


def c_chevron(d):
    """A single large console chevron."""
    w = 78
    round_line(d, P(-118, -150), P(96, 0), w)
    round_line(d, P(96, 0), P(-118, 150), w)


def c_square_circle(d):
    """Rounded square with an inscribed circle (frame + node)."""
    h, w = 236, 58
    d.rounded_rectangle(
        [C[0] - h * SS, C[1] - h * SS, C[0] + h * SS, C[1] + h * SS],
        radius=72 * SS, outline=MARK, width=int(w * SS),
    )
    ring(d, 150, 58)


def c_asterisk_taper(d):
    """Eight tapered straight spikes (geometric Claude-like star)."""
    R, r_in = 272, 24
    half = 0.104 * 272
    for i in range(8):
        a = math.radians(90 + 45 * i)
        ax, ay = math.cos(a), math.sin(a)
        px, py = -ay, ax
        tip = polar(R, 90 + 45 * i)
        base_l = P(ax * r_in + px * half, ay * r_in + py * half)
        base_r = P(ax * r_in - px * half, ay * r_in - py * half)
        d.polygon([tip, base_l, base_r], fill=MARK)


CONCEPTS = {
    "01_asterisk8": c_asterisk8,
    "02_asterisk6": c_asterisk6,
    "03_hexagon_dot": c_hexagon_dot,
    "04_cube": c_cube,
    "05_target": c_target,
    "06_brackets": c_brackets,
    "07_sparkle4": c_sparkle4,
    "08_ring_chevron": c_ring_chevron,
    "09_chevron": c_chevron,
    "10_square_circle": c_square_circle,
    "11_asterisk_taper": c_asterisk_taper,
}


def _font(size):
    from PIL import ImageFont
    for p in ("/System/Library/Fonts/Supplemental/Arial.ttf",
              "/System/Library/Fonts/Helvetica.ttc"):
        try:
            return ImageFont.truetype(p, size)
        except OSError:
            continue
    return ImageFont.load_default()


def render(fn, size=512):
    bg = mk.background(W)
    layer = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    fn(ImageDraw.Draw(layer))
    out = Image.alpha_composite(bg, layer)
    return out.resize((size, size), Image.LANCZOS)


def main():
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "concepts")
    os.makedirs(outdir, exist_ok=True)
    for name, fn in CONCEPTS.items():
        img = render(fn)
        path = os.path.join(outdir, f"{name}.png")
        img.save(path)
        print("wrote", path)

    # contact sheet with labels
    from PIL import ImageDraw as ID
    from PIL import ImageFont
    cell, pad, lab = 300, 24, 40
    cols = 4
    rows = (len(CONCEPTS) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * (cell + pad) + pad,
                              rows * (cell + pad + lab) + pad), (232, 232, 235))
    sd = ID.Draw(sheet)
    font = _font(22)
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
