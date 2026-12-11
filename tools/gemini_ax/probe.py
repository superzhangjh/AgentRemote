#!/usr/bin/env python3
"""Read-only probe for the Gemini macOS app's Accessibility (AX) tree.

This is the first validation step for a Gemini AX bridge:
- confirm the app is reachable through AXUIElement
- inspect windows / web areas / text areas / buttons
- locate the chat transcript, composer, and allow/deny controls

It never clicks or types anything.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections import Counter
from dataclasses import dataclass, asdict
from typing import Any

import ApplicationServices as AS
import Quartz
from Cocoa import NSRunningApplication

BUNDLE_ID = "com.google.GeminiMacOS"

ATTRS = (
    "AXRole",
    "AXSubrole",
    "AXTitle",
    "AXDescription",
    "AXValue",
    "AXPlaceholderValue",
    "AXDOMIdentifier",
    "AXDOMClassList",
    "AXIdentifier",
    "AXHelp",
    "AXFocused",
    "AXEnabled",
    "AXPosition",
    "AXSize",
)

INTERESTING_ROLES = {
    "AXWindow",
    "AXWebArea",
    "AXTextArea",
    "AXTextField",
    "AXButton",
    "AXStaticText",
    "AXLink",
    "AXGroup",
    "AXScrollArea",
    "AXList",
    "AXRow",
}

ALLOW_WORDS = ("允许", "allow", "同意", "approve", "always allow", "始终允许")
DENY_WORDS = ("拒绝", "deny", "decline", "不允许", "cancel", "取消")


def copy_attr(el: Any, attr: str) -> Any:
    try:
        err, value = AS.AXUIElementCopyAttributeValue(el, attr, None)
    except Exception:
        return None
    if err != 0:
        return None
    return value


def as_text(value: Any, limit: int = 240) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        text = value
    elif isinstance(value, (int, float, bool)):
        text = str(value)
    else:
        try:
            text = str(value)
        except Exception:
            text = repr(value)
    text = " ".join(text.split())
    return text[:limit] + ("…" if len(text) > limit else "")


def children_of(el: Any) -> list[Any]:
    value = copy_attr(el, "AXChildren")
    if not value:
        return []
    try:
        return list(value)
    except Exception:
        return []


def windows_of(app: Any) -> list[Any]:
    value = copy_attr(app, "AXWindows")
    if not value:
        return []
    try:
        return list(value)
    except Exception:
        return []


@dataclass
class Node:
    depth: int
    role: str
    subrole: str
    title: str
    description: str
    value: str
    placeholder: str
    dom_id: str
    dom_class: str
    identifier: str
    focused: str
    enabled: str


def describe(el: Any, depth: int) -> Node:
    dom_class = copy_attr(el, "AXDOMClassList")
    if isinstance(dom_class, (list, tuple)):
        dom_class_text = " ".join(str(x) for x in dom_class)
    else:
        dom_class_text = as_text(dom_class, 120)
    return Node(
        depth=depth,
        role=as_text(copy_attr(el, "AXRole"), 80),
        subrole=as_text(copy_attr(el, "AXSubrole"), 80),
        title=as_text(copy_attr(el, "AXTitle")),
        description=as_text(copy_attr(el, "AXDescription")),
        value=as_text(copy_attr(el, "AXValue")),
        placeholder=as_text(copy_attr(el, "AXPlaceholderValue")),
        dom_id=as_text(copy_attr(el, "AXDOMIdentifier"), 120),
        dom_class=dom_class_text[:200],
        identifier=as_text(copy_attr(el, "AXIdentifier"), 120),
        focused=as_text(copy_attr(el, "AXFocused"), 20),
        enabled=as_text(copy_attr(el, "AXEnabled"), 20),
    )


def walk(el: Any, depth: int, max_depth: int, max_nodes: int, out: list[Node], counts: Counter) -> None:
    if depth > max_depth or len(out) >= max_nodes:
        return
    node = describe(el, depth)
    out.append(node)
    counts[node.role] += 1
    for child in children_of(el):
        if len(out) >= max_nodes:
            break
        walk(child, depth + 1, max_depth, max_nodes, out, counts)


def find_gemini_pid() -> int:
    apps = NSRunningApplication.runningApplicationsWithBundleIdentifier_(BUNDLE_ID)
    if apps and len(apps) > 0:
        return int(apps[0].processIdentifier())
    raise SystemExit(f"Gemini app not running ({BUNDLE_ID})")


def screen_locked() -> bool:
    info = Quartz.CGSessionCopyCurrentDictionary()
    return bool(info and info.get("CGSSessionScreenIsLocked"))


def wait_for_unlock(timeout: int) -> bool:
    if not screen_locked():
        return True
    print(f"screen is locked; waiting up to {timeout}s for unlock…", flush=True)
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not screen_locked():
            print("screen unlocked", flush=True)
            return True
        time.sleep(1)
    return False


def role_of(el: Any) -> str:
    return as_text(copy_attr(el, "AXRole"), 80)


def window_from_children(app: Any) -> Any | None:
    for attr in ("AXMainWindow", "AXFocusedWindow", "AXChildrenInNavigationOrder"):
        value = copy_attr(app, attr)
        if value is None:
            continue
        items = list(value) if isinstance(value, (list, tuple)) else [value]
        for item in items:
            if role_of(item) == "AXWindow":
                return item
    return None


def window_from_screen(pid: int) -> Any | None:
    """Fallback: locate the on-screen window and walk up to its AXWindow."""
    infos = Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly, Quartz.kCGNullWindowID)
    candidates = []
    for info in infos:
        if info.get("kCGWindowOwnerPID") != pid:
            continue
        bounds = info.get("kCGWindowBounds") or {}
        width = float(bounds.get("Width", 0))
        height = float(bounds.get("Height", 0))
        if width >= 400 and height >= 300:
            candidates.append((width * height, bounds))
    if not candidates:
        return None
    _, bounds = max(candidates, key=lambda item: item[0])
    x = float(bounds.get("X", 0)) + float(bounds.get("Width", 0)) / 2
    y = float(bounds.get("Y", 0)) + float(bounds.get("Height", 0)) / 2
    system = AS.AXUIElementCreateSystemWide()
    err, el = AS.AXUIElementCopyElementAtPosition(system, x, y, None)
    if err != 0 or el is None:
        return None
    current = el
    for _ in range(12):
        if role_of(current) == "AXWindow":
            return current
        current = copy_attr(current, "AXParent")
        if current is None:
            break
    return el


def main() -> int:
    parser = argparse.ArgumentParser(description="Probe the Gemini macOS app AX tree (read-only)")
    parser.add_argument("--max-depth", type=int, default=10)
    parser.add_argument("--max-nodes", type=int, default=8000)
    parser.add_argument("--json", dest="json_path", default="probe_out.json")
    parser.add_argument("--show", choices=("interesting", "all"), default="interesting")
    parser.add_argument("--limit", type=int, default=120, help="max rows to print")
    parser.add_argument("--wait-unlock", action="store_true", help="wait for the screen to unlock")
    parser.add_argument("--wait-timeout", type=int, default=600, help="seconds to wait for unlock")
    args = parser.parse_args()

    if not AS.AXIsProcessTrusted():
        print("AXIsProcessTrusted() = False", file=sys.stderr)
        print("Grant Accessibility permission to the terminal/app running this script.", file=sys.stderr)
        return 2

    if screen_locked() and not args.wait_unlock:
        print("screen is locked; unlock the Mac or pass --wait-unlock", file=sys.stderr)
        return 3

    if not wait_for_unlock(args.wait_timeout):
        print("timed out waiting for screen unlock", file=sys.stderr)
        return 3

    pid = find_gemini_pid()
    app = AS.AXUIElementCreateApplication(pid)
    # Bring it to the front; this also makes WKWebView content build its AX tree.
    apps = NSRunningApplication.runningApplicationsWithBundleIdentifier_(BUNDLE_ID)
    if apps:
        apps[0].activateWithOptions_(3)  # IgnoringOtherApps | AllWindows
        time.sleep(1.0)

    wins = [w for w in windows_of(app) if role_of(w) == "AXWindow"]
    if not wins:
        fallback = window_from_children(app) or window_from_screen(pid)
        if fallback is not None:
            wins = [fallback]
    print(f"pid={pid} windows={len(wins)} screen_locked={screen_locked()}", flush=True)

    all_nodes: list[Node] = []
    counts: Counter = Counter()
    for win in wins:
        walk(win, 0, args.max_depth, args.max_nodes, all_nodes, counts)

    print("roles:", dict(counts.most_common(20)))

    def matches(n: Node) -> bool:
        if args.show == "all":
            return True
        return n.role in INTERESTING_ROLES or n.dom_id or n.title or n.description

    rows = [n for n in all_nodes if matches(n)]
    for n in rows[: args.limit]:
        indent = "  " * n.depth
        bits = [f"{n.role or '?'}"]
        if n.subrole:
            bits.append(f"sub={n.subrole}")
        if n.title:
            bits.append(f"title={n.title!r}")
        if n.description:
            bits.append(f"desc={n.description!r}")
        if n.placeholder:
            bits.append(f"placeholder={n.placeholder!r}")
        if n.value:
            bits.append(f"value={n.value!r}")
        if n.dom_id:
            bits.append(f"dom={n.dom_id!r}")
        if n.dom_class:
            bits.append(f"class={n.dom_class!r}")
        if n.focused and n.focused != "0":
            bits.append(f"focused={n.focused}")
        print(f"{indent}- " + " ".join(bits))

    print("\n=== candidate allow/deny buttons ===")
    for n in all_nodes:
        text = " ".join([n.title, n.description, n.value, n.dom_id]).lower()
        if n.role == "AXButton" and any(w in text for w in ALLOW_WORDS + DENY_WORDS):
            print(f"  {n.role} title={n.title!r} desc={n.description!r} dom={n.dom_id!r} value={n.value!r}")

    print("\n=== candidate input fields ===")
    for n in all_nodes:
        if n.role in ("AXTextArea", "AXTextField"):
            print(f"  {n.role} title={n.title!r} desc={n.description!r} placeholder={n.placeholder!r} dom={n.dom_id!r} value={n.value!r} focused={n.focused}")

    payload = {
        "pid": pid,
        "window_count": len(wins),
        "counts": dict(counts),
        "nodes": [asdict(n) for n in all_nodes],
    }
    with open(args.json_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
    print(f"\nwrote {args.json_path} ({len(all_nodes)} nodes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
