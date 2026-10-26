#!/usr/bin/env python3
"""Generate the "Agent 控制台" app icon.

Monochrome "Silicon" starburst mark on a dark squircle, in the spirit of
Claude / Codex style app icons. Rendered with 4x supersampling for clean
anti-aliased edges at every size.

Usage:
    python3 design/make_icon.py --preview     # write 1024px variants to design/preview
    python3 design/make_icon.py --install     # write macOS + Android icon sets
"""

from __future__ import annotations

import argparse
import math
import os

import numpy as np
from PIL import Image, ImageDraw

# ----------------------------------------------------------------------------
# Brand / style constants
# ----------------------------------------------------------------------------
CANVAS = 1024
SS = 4  # supersampling factor
W = CANVAS * SS

# Icon body inside the canvas (Apple template: 824/1024 of the canvas).
BODY = 824
RADIUS = 186  # ~22.4% of 824
SQUIRCLE_N = 5.0

BG_TOP = (32, 32, 35)      # #202023
BG_BOTTOM = (10, 10, 12)   # #0A0A0C
MARK = (244, 244, 239)     # off-white #F4F4EF
MARK_SOFT = (216, 216, 210)


# ----------------------------------------------------------------------------
# Background: rounded "squircle" with a subtle vertical gradient
# ----------------------------------------------------------------------------
def squircle_mask(px: int) -> np.ndarray:
    """Return a float mask (0..1) of an Apple-style superellipse."""
    half = BODY * SS / 2.0
    c = px / 2.0
    y, x = np.mgrid[0:px, 0:px]
    nx = np.abs((x - c) / half)
    ny = np.abs((y - c) / half)
    # superellipse: |x/a|^n + |y/b|^n <= 1
    inside = (nx ** SQUIRCLE_N + ny ** SQUIRCLE_N) <= 1.0
    # soft edge over ~2 device pixels
    edge = np.clip((1.0 - (nx ** SQUIRCLE_N + ny ** SQUIRCLE_N)) * px / 2.5, 0.0, 1.0)
    m = np.where(inside, edge, 0.0)
    return m.astype(np.float32)


def gradient(px: int) -> np.ndarray:
    """Vertical linear gradient RGBA image as float array."""
    t = np.linspace(0.0, 1.0, px, dtype=np.float32)[:, None, None]
    top = np.array(BG_TOP, dtype=np.float32)[None, None, :]
    bot = np.array(BG_BOTTOM, dtype=np.float32)[None, None, :]
    rgb = top * (1.0 - t) + bot * t  # (px,1,3)
    rgb = np.repeat(rgb, px, axis=1)  # (px,px,3)
    return rgb


def background(px: int) -> Image.Image:
    mask = squircle_mask(px)
    rgb = gradient(px)
    # subtle top sheen: brighten the upper third a touch
    y = np.linspace(0.0, 1.0, px, dtype=np.float32)[:, None, None]
    sheen = np.clip((0.55 - y) / 0.55, 0.0, 1.0) * 10.0
    rgb = np.clip(rgb + sheen, 0, 255)
    alpha = mask * 255.0
    arr = np.dstack([rgb, alpha]).astype(np.uint8)
    return Image.fromarray(arr, "RGBA")


# ----------------------------------------------------------------------------
# Mark: radial tapered "petals" forming a starburst
# ----------------------------------------------------------------------------
def petal(cx, cy, angle, r_in, r_out, half_w, power=0.85, steps=80, profile="lens", bias=0.5):
    """Points of a tapered ray radiating at `angle` (radians).

    profile="lens"  -> widest near the middle, pointed at both ends
    profile="spike" -> widest near the base, tapering to a point at the tip
    bias shifts the widest point along the ray (lens only).
    """
    ax, ay = math.cos(angle), math.sin(angle)
    px, py = -ay, ax
    side_a, side_b = [], []
    for i in range(steps + 1):
        t = i / steps
        r = r_in + (r_out - r_in) * t
        if profile == "spike":
            w = half_w * (1.0 - t) ** power
        else:
            w = half_w * math.sin(math.pi * (t ** bias / (t ** bias + (1 - t) ** bias))) ** power
        side_a.append((cx + ax * r + px * w, cy + ay * r + py * w))
        side_b.append((cx + ax * r - px * w, cy + ay * r - py * w))
    return side_a + side_b[::-1]


def draw_starburst(px: int, spec: dict) -> Image.Image:
    layer = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    cx = cy = px / 2.0
    R = spec["radius"] * px
    r_in = spec["inner"] * px
    for ray in spec["rays"]:
        ang = math.radians(ray["angle"] - 90.0)
        r_out = R * ray["len"]
        half_w = R * spec["width"] * ray["w"]
        pts = petal(cx, cy, ang, r_in, r_out, half_w,
                    power=spec["power"], profile=spec.get("profile", "lens"),
                    bias=spec.get("bias", 0.5))
        d.polygon(pts, fill=MARK + (255,))
    return layer


def compose(spec: dict) -> Image.Image:
    bg = background(W)
    mark = draw_starburst(W, spec)
    out = Image.alpha_composite(bg, mark)
    return out.resize((CANVAS, CANVAS), Image.LANCZOS)


# ----------------------------------------------------------------------------
# Variants
# ----------------------------------------------------------------------------
def rays_uniform(n, offset=0.0, length=1.0, width=1.0):
    return [
        {"angle": offset + 360.0 * i / n, "len": length, "w": width}
        for i in range(n)
    ]


VARIANTS = {
    # 8 pointed petals, medium body — balanced starburst
    "E_8_petal": {
        "radius": 0.31, "inner": 0.030, "width": 0.103, "power": 1.10,
        "profile": "lens", "rays": rays_uniform(8),
    },
    # 8 straight spikes, small centre: bold, sunburst
    "F_8_spike": {
        "radius": 0.325, "inner": 0.020, "width": 0.104, "power": 1.12,
        "profile": "spike", "rays": rays_uniform(8),
    },
    # 8 full petals: softer, friendlier
    "G_8_soft": {
        "radius": 0.30, "inner": 0.032, "width": 0.120, "power": 0.95,
        "profile": "lens", "rays": rays_uniform(8),
    },
}


def svg_petal(cx, cy, angle, r_in, r_out, half_w, power, profile, bias, steps=64):
    pts = petal(cx, cy, angle, r_in, r_out, half_w, power=power,
                profile=profile, bias=bias, steps=steps)
    d = "M" + " L".join(f"{x:.1f},{y:.1f}" for x, y in pts) + " Z"
    return d


def write_svg(spec: dict, path: str):
    C = 1024
    body = BODY
    x0 = (C - body) / 2.0
    r = RADIUS
    cx = cy = C / 2.0
    R = spec["radius"] * C
    r_in = spec["inner"] * C
    def hexc(t):
        return "#%02X%02X%02X" % t
    paths = []
    for ray in spec["rays"]:
        ang = math.radians(ray["angle"] - 90.0)
        paths.append(svg_petal(
            cx, cy, ang, r_in, R * ray["len"], R * spec["width"] * ray["w"],
            spec["power"], spec.get("profile", "lens"), spec.get("bias", 0.5),
        ))
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{C}" height="{C}" viewBox="0 0 {C} {C}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="{hexc(BG_TOP)}"/>
      <stop offset="1" stop-color="{hexc(BG_BOTTOM)}"/>
    </linearGradient>
  </defs>
  <rect x="{x0:.0f}" y="{x0:.0f}" width="{body}" height="{body}" rx="{r}" ry="{r}" fill="url(#bg)"/>
  <g fill="{hexc(MARK)}">
    ''' + "\n    ".join(f'<path d="{p}"/>' for p in paths) + f'''
  </g>
</svg>
'''
    with open(path, "w") as f:
        f.write(svg)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--preview", action="store_true")
    ap.add_argument("--install", action="store_true", help="write the macOS icon set")
    ap.add_argument("--android", action="store_true", help="also write Android launcher icons")
    ap.add_argument("--svg", action="store_true", help="write an editable SVG source")
    ap.add_argument("--variant", default="E_8_petal")
    ap.add_argument("--out", default="design")
    args = ap.parse_args()

    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.dirname(here)

    if args.preview:
        outdir = os.path.join(here, "preview")
        os.makedirs(outdir, exist_ok=True)
        for name, spec in VARIANTS.items():
            img = compose(spec)
            path = os.path.join(outdir, f"{name}.png")
            img.save(path)
            print("wrote", path)
        return

    if args.svg:
        path = os.path.join(here, "agent_console_icon.svg")
        write_svg(VARIANTS[args.variant], path)
        print("wrote", path)
        return

    if args.install:
        icon = compose(VARIANTS[args.variant])
        icon.save(os.path.join(here, "agent_console_icon_1024.png"))

        mac = os.path.join(root, "macos/Runner/Assets.xcassets/AppIcon.appiconset")
        for size in (16, 32, 64, 128, 256, 512, 1024):
            icon.resize((size, size), Image.LANCZOS).save(
                os.path.join(mac, f"app_icon_{size}.png")
            )
            print("macOS", size)

        if args.android:
            android = os.path.join(root, "android/app/src/main/res")
            for folder, size in (
                ("mipmap-mdpi", 48), ("mipmap-hdpi", 72), ("mipmap-xhdpi", 96),
                ("mipmap-xxhdpi", 144), ("mipmap-xxxhdpi", 192),
            ):
                icon.resize((size, size), Image.LANCZOS).save(
                    os.path.join(android, folder, "ic_launcher.png")
                )
                print("android", folder, size)
        return

    ap.print_help()


if __name__ == "__main__":
    main()
