#!/usr/bin/env python3
"""Regenerate the CloudCLI web branding (logo / favicon / PWA icons) from the
new two-star rosette mark.

Replaces the old terminal-prompt SVGs and their PNG rasters in
cloudcli/public (the sidebar header, auth screens, favicon and PWA icons all
point at these).

    python3 design/gen_web_icons.py
"""

from __future__ import annotations

import math
import os

from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PUBLIC = os.path.join(ROOT, "cloudcli/public")
ICONS = os.path.join(PUBLIC, "icons")

# 512-unit design space
C = 256.0
R = 145.0
R_RATIO = 0.556
STROKE = 16.0
POINTS = 6
BG_TOP = (32, 32, 35)
BG_BOTTOM = (10, 10, 12)
MARK = "#F4F4EF"

PNG_LOGO = {"logo-32.png": 32, "logo-64.png": 64, "logo-128.png": 128,
            "logo-256.png": 256, "logo-512.png": 512, "favicon.png": 64}
PNG_ICONS = {f"icon-{s}x{s}.png": s for s in (72, 96, 128, 144, 152, 192, 384, 512)}
SVG_ICONS = {f"icon-{s}x{s}.svg": s for s in (72, 96, 128, 144, 152, 192, 384, 512)}


def star_pts(offset_deg: float):
    step = 360.0 / POINTS
    pts = []
    for i in range(POINTS):
        for ang, rad in ((90 + step * i + offset_deg, R),
                         (90 + step * i + step / 2 + offset_deg, R * R_RATIO)):
            a = math.radians(ang)
            pts.append((C + rad * math.cos(a), C + rad * math.sin(a)))
    return pts


def svg_path(offset_deg: float) -> str:
    return "M" + " L".join(f"{x:.1f},{y:.1f}" for x, y in star_pts(offset_deg)) + " Z"


def make_svg(size: int) -> str:
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" '
        f'viewBox="0 0 512 512" fill="none">\n'
        f'  <defs>\n'
        f'    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">\n'
        f'      <stop offset="0" stop-color="#202023"/>\n'
        f'      <stop offset="1" stop-color="#0A0A0C"/>\n'
        f'    </linearGradient>\n'
        f'  </defs>\n'
        f'  <rect width="512" height="512" fill="url(#bg)"/>\n'
        f'  <g fill="none" stroke="{MARK}" stroke-width="{STROKE}" '
        f'stroke-linejoin="round" stroke-linecap="round">\n'
        f'    <path d="{svg_path(0.0)}"/>\n'
        f'    <path d="{svg_path(30.0)}"/>\n'
        f'  </g>\n'
        f'</svg>\n'
    )


def render_png(size: int, ss: int = 8) -> Image.Image:
    s = size * ss
    k = s / 512.0
    # gradient background
    bg = Image.new("RGB", (s, s))
    px = bg.load()
    top, bot = BG_TOP, BG_BOTTOM
    for y in range(s):
        t = y / (s - 1)
        col = tuple(int(top[i] * (1 - t) + bot[i] * t) for i in range(3))
        for x in range(s):
            px[x, y] = col
    layer = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    mark = (244, 244, 239, 255)
    w = max(1, int(round(STROKE * k)))
    for off in (0.0, 30.0):
        pts = [(x * k, y * k) for x, y in star_pts(off)]
        d.line(pts + [pts[0]], fill=mark, width=w, joint="curve")
        r = w / 2
        for x, y in pts:
            d.ellipse([x - r, y - r, x + r, y + r], fill=mark)
    out = Image.alpha_composite(bg.convert("RGBA"), layer)
    return out.resize((size, size), Image.LANCZOS)


def write_electron():
    """Refresh the bundled Electron app icons too."""
    import shutil
    import subprocess
    import tempfile

    assets = os.path.join(ROOT, "cloudcli/electron/assets")
    if not os.path.isdir(assets):
        return
    render_png(1024).convert("RGBA").save(os.path.join(assets, "logo-macos.png"))
    print("wrote cloudcli/electron/assets/logo-macos.png")

    ico = render_png(256).convert("RGBA")
    ico.save(os.path.join(assets, "logo-windows.ico"), format="ICO",
             sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print("wrote cloudcli/electron/assets/logo-windows.ico")

    iconset = tempfile.mkdtemp(suffix=".iconset")
    try:
        for name, size in (("icon_16x16.png", 16), ("icon_16x16@2x.png", 32),
                           ("icon_32x32.png", 32), ("icon_32x32@2x.png", 64),
                           ("icon_128x128.png", 128), ("icon_128x128@2x.png", 256),
                           ("icon_256x256.png", 256), ("icon_256x256@2x.png", 512),
                           ("icon_512x512.png", 512), ("icon_512x512@2x.png", 1024)):
            render_png(size).convert("RGBA").save(os.path.join(iconset, name))
        subprocess.run(["iconutil", "-c", "icns", iconset, "-o",
                        os.path.join(assets, "logo-macos.icns")], check=True)
        print("wrote cloudcli/electron/assets/logo-macos.icns")
    finally:
        shutil.rmtree(iconset, ignore_errors=True)


def main():
    # SVG branding
    for path, size in ((os.path.join(PUBLIC, "logo.svg"), 512),
                       (os.path.join(PUBLIC, "favicon.svg"), 512)):
        with open(path, "w") as f:
            f.write(make_svg(size))
        print("wrote", os.path.relpath(path, ROOT))
    for name, size in SVG_ICONS.items():
        with open(os.path.join(ICONS, name), "w") as f:
            f.write(make_svg(size))
        print("wrote", os.path.relpath(os.path.join(ICONS, name), ROOT))

    # PNG rasters
    for name, size in {**PNG_LOGO, **PNG_ICONS}.items():
        folder = ICONS if name.startswith("icon-") else PUBLIC
        render_png(size).convert("RGBA").save(os.path.join(folder, name))
        print("wrote", os.path.relpath(os.path.join(folder, name), ROOT))

    write_electron()


if __name__ == "__main__":
    main()
