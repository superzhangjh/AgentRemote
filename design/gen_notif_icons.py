#!/usr/bin/env python3
"""Generate the Android notification (status-bar) icons from the app mark.

Both are white silhouettes on a transparent background (Android tints small
icons). Agent messages use the hollow two-star rosette; the persistent
connection uses the same rosette plus a centre dot so the two entries stay
distinguishable.

    python3 design/gen_notif_icons.py
"""

from __future__ import annotations

import math
import os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DRAWABLE = os.path.join(ROOT, "android/app/src/main/res/drawable")

CX = CY = 12.0
R = 10.0               # outer radius in the 24dp viewport
R_IN = R * 0.556       # inner radius
STROKE = 1.1
POINTS = 6             # points per star -> 12-point rosette


def star_path(offset_deg: float) -> str:
    step = 360.0 / POINTS
    coords = []
    for i in range(POINTS):
        for ang, rad in ((90 + step * i + offset_deg, R),
                         (90 + step * i + step / 2 + offset_deg, R_IN)):
            a = math.radians(ang)
            coords.append((CX + rad * math.cos(a), CY + rad * math.sin(a)))
    d = "M" + " L".join(f"{x:.2f},{y:.2f}" for x, y in coords) + " Z"
    return d


def dot_path(radius: float) -> str:
    r = radius
    return (f"M{CX - r:.2f},{CY:.2f} a{r:.2f},{r:.2f} 0 1,0 {2 * r:.2f},0 "
            f"a{r:.2f},{r:.2f} 0 1,0 {-2 * r:.2f},0 Z")


def vector(comment: str, extra: str = "", with_dot: bool = False) -> str:
    stars = "\n".join(
        f'    <path\n'
        f'        android:fillColor="#00000000"\n'
        f'        android:pathData="{star_path(off)}"\n'
        f'        android:strokeColor="#FFFFFFFF"\n'
        f'        android:strokeWidth="{STROKE}"\n'
        f'        android:strokeLineCap="round"\n'
        f'        android:strokeLineJoin="round" />'
        for off in (0.0, 30.0)
    )
    dot = ""
    if with_dot:
        dot = (f'\n    <path\n'
               f'        android:fillColor="#FFFFFFFF"\n'
               f'        android:pathData="{dot_path(R_IN * 0.30)}" />')
    return (f'<!--\n{comment}\n-->\n'
            f'<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
            f'    android:width="24dp"\n'
            f'    android:height="24dp"\n'
            f'    android:viewportWidth="24"\n'
            f'    android:viewportHeight="24">\n'
            f'{stars}{dot}\n</vector>\n')


AGENT_COMMENT = """  Status-bar icon for Agent messages (a run finishing, a question, an approval).
  The hollow two-star rosette from the launcher mark, drawn as a white
  silhouette on a transparent background; Android tints small icons, so only
  the shape matters. The persistent connection notification uses the same
  rosette with a centre dot (ic_stat_connection) so the two never read as one."""

CONNECTION_COMMENT = """  Status-bar icon for the persistent background connection to CloudCLI.
  The launcher rosette plus a centre dot, so the always-on entry is distinct
  from an Agent message entry in the shade and status bar. White silhouette on
  a transparent background."""


def main():
    os.makedirs(DRAWABLE, exist_ok=True)
    with open(os.path.join(DRAWABLE, "ic_stat_agentremote.xml"), "w") as f:
        f.write(vector(AGENT_COMMENT))
    with open(os.path.join(DRAWABLE, "ic_stat_connection.xml"), "w") as f:
        f.write(vector(CONNECTION_COMMENT, with_dot=True))
    print("wrote ic_stat_agentremote.xml, ic_stat_connection.xml")


if __name__ == "__main__":
    main()
