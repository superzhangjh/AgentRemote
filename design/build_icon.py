#!/usr/bin/env python3
"""Build and install the "Agent 控制台" / "Agent Cli" icon.

Default mark: a hollow two-star rosette — two overlapping 6-point star
outlines (12 points total), thin strokes. Other point counts / strokes
and the earlier medallion family are also selectable.

    python3 design/build_icon.py --concept rosette12 --install --android
    python3 design/build_icon.py --concept rosette12 --svg
    python3 design/build_icon.py --list
"""

from __future__ import annotations

import argparse
import os
import sys

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import concepts as c1
import make_icon as mk
import twostar3
import twostar_shapes2 as ts2

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

# ----------------------------------------------------------------------------
# Buildable shapes
# ----------------------------------------------------------------------------
# hollow rosettes: name -> (points per star, stroke width in canvas px)
ROSETTES = {
    "rosette16": (8, 34),
    "rosette14": (7, 31),
    "rosette12": (6, 28),
    "rosette10": (5, 24),
    "rosette8": (4, 20),
}

BUILDABLE = dict(twostar3.CONCEPTS)  # medallion family (v1..v6)
for _k, (_n, _s) in ROSETTES.items():
    BUILDABLE[_k] = ts2.twostar(_n, _s)

DEFAULT = "rosette12"
ANDROID_BG = "#141416"


def build(concept: str, size: int = 1024) -> Image.Image:
    return c1.render(BUILDABLE[concept], size)


# ----------------------------------------------------------------------------
# Android icon sets
# ----------------------------------------------------------------------------
def _square_bg() -> Image.Image:
    """Full-bleed vertical gradient (no squircle) for legacy Android icons."""
    W = mk.W
    rgb = mk.gradient(W)
    y = np.linspace(0.0, 1.0, W, dtype=np.float32)[:, None, None]
    rgb = np.clip(rgb + np.clip((0.55 - y) / 0.55, 0.0, 1.0) * 10.0, 0, 255)
    alpha = np.full((W, W, 1), 255.0, dtype=np.float32)
    return Image.fromarray(np.dstack([rgb, alpha]).astype(np.uint8), "RGBA")


def _mark_layer(concept: str, px: int, frac: float) -> Image.Image:
    """Transparent layer with the mark's bounding box scaled to `frac` of the canvas."""
    W = mk.W
    layer = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    BUILDABLE[concept](ImageDraw.Draw(layer))
    box = layer.getbbox()
    layer = layer.crop(box)
    s = (frac * W) / max(layer.width, layer.height)
    layer = layer.resize((max(1, int(round(layer.width * s))),
                          max(1, int(round(layer.height * s)))), Image.LANCZOS)
    canvas = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    canvas.paste(layer, ((W - layer.width) // 2, (W - layer.height) // 2), layer)
    return canvas.resize((px, px), Image.LANCZOS)


def install_android(concept: str):
    res = os.path.join(ROOT, "android/app/src/main/res")

    # legacy full-bleed icons (pre-API 26)
    bg = _square_bg()
    for folder, size in (("mipmap-mdpi", 48), ("mipmap-hdpi", 72),
                         ("mipmap-xhdpi", 96), ("mipmap-xxhdpi", 144),
                         ("mipmap-xxxhdpi", 192)):
        icon = bg.copy()
        m = _mark_layer(concept, mk.W, 0.48)
        icon.paste(m, (0, 0), m)
        icon.resize((size, size), Image.LANCZOS).save(
            os.path.join(res, folder, "ic_launcher.png"))
        print("android legacy", folder, size)

    # adaptive foreground (API 26+); mark kept inside the ~66% safe zone
    for folder, size in (("mipmap-mdpi", 108), ("mipmap-hdpi", 162),
                         ("mipmap-xhdpi", 216), ("mipmap-xxhdpi", 324),
                         ("mipmap-xxxhdpi", 432)):
        _mark_layer(concept, size, 0.50).save(
            os.path.join(res, folder, "ic_launcher_foreground.png"))
        print("android foreground", folder, size)

    os.makedirs(os.path.join(res, "values"), exist_ok=True)
    os.makedirs(os.path.join(res, "mipmap-anydpi-v26"), exist_ok=True)

    colors = os.path.join(res, "values", "colors.xml")
    if not os.path.exists(colors):
        with open(colors, "w") as f:
            f.write('<?xml version="1.0" encoding="utf-8"?>\n'
                    '<resources>\n'
                    f'    <color name="ic_launcher_background">{ANDROID_BG}</color>\n'
                    '</resources>\n')
        print("android wrote values/colors.xml")

    with open(os.path.join(res, "mipmap-anydpi-v26", "ic_launcher.xml"), "w") as f:
        f.write('<?xml version="1.0" encoding="utf-8"?>\n'
                '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
                '    <background android:drawable="@color/ic_launcher_background"/>\n'
                '    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n'
                '</adaptive-icon>\n')
    print("android wrote mipmap-anydpi-v26/ic_launcher.xml")


IOS_DIR = os.path.join(ROOT, "ios/Runner/Assets.xcassets/AppIcon.appiconset")
IOS_ICONS = {
    "Icon-App-20x20@1x.png": 20, "Icon-App-20x20@2x.png": 40, "Icon-App-20x20@3x.png": 60,
    "Icon-App-29x29@1x.png": 29, "Icon-App-29x29@2x.png": 58, "Icon-App-29x29@3x.png": 87,
    "Icon-App-40x40@1x.png": 40, "Icon-App-40x40@2x.png": 80, "Icon-App-40x40@3x.png": 120,
    "Icon-App-60x60@2x.png": 120, "Icon-App-60x60@3x.png": 180,
    "Icon-App-76x76@1x.png": 76, "Icon-App-76x76@2x.png": 152,
    "Icon-App-83.5x83.5@2x.png": 167,
    "Icon-App-1024x1024@1x.png": 1024,
}


def install_ios(concept: str):
    """iOS icons are full-bleed squares with no alpha; iOS adds the rounded mask."""
    bg = _square_bg()
    m = _mark_layer(concept, mk.W, 0.60)
    icon = bg.copy()
    icon.paste(m, (0, 0), m)
    for name, size in IOS_ICONS.items():
        icon.resize((size, size), Image.LANCZOS).convert("RGB").save(os.path.join(IOS_DIR, name))
        print("iOS", name)


def install(concept: str, android: bool, ios: bool):
    icon = build(concept, 1024)
    icon.save(os.path.join(HERE, "agent_console_icon_1024.png"))

    mac = os.path.join(ROOT, "macos/Runner/Assets.xcassets/AppIcon.appiconset")
    for size in (16, 32, 64, 128, 256, 512, 1024):
        icon.resize((size, size), Image.LANCZOS).save(os.path.join(mac, f"app_icon_{size}.png"))
        print("macOS", size)

    if android:
        install_android(concept)
    if ios:
        install_ios(concept)


# ----------------------------------------------------------------------------
# SVG export
# ----------------------------------------------------------------------------
def _to_canvas(p):
    return ((p[0] - c1.C[0]) / c1.SS + 512, (p[1] - c1.C[1]) / c1.SS + 512)


def _poly_svg(pts):
    return "M" + " L".join(f"{x:.1f},{y:.1f}" for x, y in pts) + " Z"


def _defs_and_bg() -> str:
    C, body, x0 = 1024, mk.BODY, (1024 - mk.BODY) / 2.0
    top = "#%02X%02X%02X" % mk.BG_TOP
    bot = "#%02X%02X%02X" % mk.BG_BOTTOM
    return (f'  <defs>\n'
            f'    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">\n'
            f'      <stop offset="0" stop-color="{top}"/>\n'
            f'      <stop offset="1" stop-color="{bot}"/>\n'
            f'    </linearGradient>\n'
            f'  </defs>\n'
            f'  <rect x="{x0:.0f}" y="{x0:.0f}" width="{body}" height="{body}" '
            f'rx="{mk.RADIUS}" ry="{mk.RADIUS}" fill="url(#bg)"/>')


def write_svg(concept: str, path: str):
    mark = "#%02X%02X%02X" % mk.MARK
    if concept in ROSETTES:
        n, stroke = ROSETTES[concept]
        off = 360.0 / n * 0.5
        paths = []
        for o in (0.0, off):
            pts = [_to_canvas(p) for p in ts2.star_pts(n, 270, 0.556, o)]
            paths.append(f'<path d="{_poly_svg(pts)}"/>')
        g = (f'  <g fill="none" stroke="{mark}" stroke-width="{stroke}" '
             f'stroke-linejoin="round" stroke-linecap="round">\n    '
             + "\n    ".join(paths) + "\n  </g>")
    else:
        # medallion family: reproduce from twostar3 parameters
        params = {
            "v1_medallion": dict(stars=[(284, 172, 0), (284, 172, 22.5)], hole=106, core=48),
            "v2_spiky": dict(stars=[(286, 150, 0), (286, 150, 22.5)], hole=96, core=56),
            "v3_ringcore": dict(stars=[(284, 172, 0), (284, 172, 22.5)], hole=120, core_ring=80),
            "v4_sunburst": dict(stars=[(294, 152, 0), (228, 152, 22.5)], hole=66, core=32),
            "v5_medallion_soft": dict(stars=[(280, 186, 0), (280, 186, 22.5)], hole=112, core=52),
            "v6_sunburst_soft": dict(stars=[(290, 236, 0), (290, 236, 22.5)], hole=74, core=38),
        }[concept]
        from twostar import star_pts as _sp
        star_paths = []
        for R, r, o in params["stars"]:
            star_paths.append(_poly_svg([_to_canvas(p) for p in _sp(R, r, o)]))
        hole = params["hole"]
        extra = ""
        if params.get("core"):
            extra += f'  <circle cx="512" cy="512" r="{params["core"]}" fill="{mark}"/>\n'
        if params.get("core_ring"):
            extra += (f'  <circle cx="512" cy="512" r="{params["core_ring"]}" fill="none" '
                      f'stroke="{mark}" stroke-width="26"/>\n')
        g = (f'  <defs><mask id="aperture">\n'
             f'    <rect x="0" y="0" width="1024" height="1024" fill="#fff"/>\n'
             f'    <circle cx="512" cy="512" r="{hole}" fill="#000"/>\n'
             f'  </mask></defs>\n'
             f'  <g fill="{mark}" mask="url(#aperture)">\n    '
             + "\n    ".join(star_paths) + "\n  </g>\n" + extra.rstrip("\n"))

    svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" '
           'viewBox="0 0 1024 1024">\n' + _defs_and_bg() + "\n" + g + "\n</svg>\n")
    with open(path, "w") as f:
        f.write(svg)
    print("wrote", path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--concept", default=DEFAULT, choices=sorted(BUILDABLE))
    ap.add_argument("--install", action="store_true")
    ap.add_argument("--android", action="store_true")
    ap.add_argument("--ios", action="store_true")
    ap.add_argument("--svg", action="store_true")
    ap.add_argument("--list", action="store_true")
    args = ap.parse_args()

    if args.list:
        for k in sorted(BUILDABLE):
            print(k)
        return
    if args.svg:
        write_svg(args.concept, os.path.join(HERE, "agent_console_icon.svg"))
    if args.install:
        install(args.concept, args.android, args.ios)
    if not (args.svg or args.install):
        ap.print_help()


if __name__ == "__main__":
    main()
