#!/usr/bin/env python3
"""Small local bridge for the Gemini macOS app, built on AXUIElement.

This is intentionally conservative:
- it only talks to the running Gemini app (com.google.GeminiMacOS)
- it binds HTTP to 127.0.0.1 only
- it does not touch network traffic, cookies, tokens, or the app bundle

Commands:
  dump                 dump the AX tree (read-only)
  read                 print transcript text
  send "hello"         put text in the composer and press Return
  allow --timeout 60   wait for an allow button and press it
  serve                expose the same operations over localhost HTTP

Run `probe.py` first while the screen is unlocked to verify selectors.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
from dataclasses import dataclass, asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import ApplicationServices as AS
import Quartz
from Cocoa import NSRunningApplication, NSPasteboard, NSStringPboardType

import probe

BUNDLE_ID = probe.BUNDLE_ID
ALLOW_WORDS = tuple(w.lower() for w in ("允许", "allow", "同意", "approve", "always allow", "始终允许"))
DENY_WORDS = tuple(w.lower() for w in ("拒绝", "deny", "decline", "不允许", "cancel", "取消"))
COMPOSER_WORDS = tuple(w.lower() for w in ("询问", "ask", "message", "输入", "prompt", "gemini"))

LOCK = threading.Lock()


@dataclass
class ElementInfo:
    depth: int
    role: str
    title: str
    description: str
    value: str
    placeholder: str
    dom_id: str
    dom_class: str
    enabled: str


class GeminiAX:
    def __init__(self, activate: bool = True) -> None:
        apps = NSRunningApplication.runningApplicationsWithBundleIdentifier_(BUNDLE_ID)
        if not apps:
            raise RuntimeError(f"Gemini app is not running ({BUNDLE_ID})")
        self.app = apps[0]
        self.pid = int(self.app.processIdentifier())
        self.ax_app = AS.AXUIElementCreateApplication(self.pid)
        if activate:
            self.activate()
        self.window = self._find_window()

    def activate(self) -> None:
        self.app.activateWithOptions_(3)  # IgnoringOtherApps | AllWindows
        time.sleep(0.4)

    def _find_window(self) -> Any:
        wins = [w for w in probe.windows_of(self.ax_app) if probe.as_text(probe.copy_attr(w, "AXRole")) == "AXWindow"]
        if wins:
            return wins[0]
        fallback = probe.window_from_children(self.ax_app) or probe.window_from_screen(self.pid)
        if fallback is None:
            raise RuntimeError("could not find a Gemini AXWindow (is the screen unlocked?)")
        return fallback

    def _info(self, el: Any, depth: int) -> ElementInfo:
        dom_class = probe.copy_attr(el, "AXDOMClassList")
        if isinstance(dom_class, (list, tuple)):
            dom_class_text = " ".join(str(x) for x in dom_class)
        else:
            dom_class_text = probe.as_text(dom_class, 120)
        return ElementInfo(
            depth=depth,
            role=probe.as_text(probe.copy_attr(el, "AXRole"), 80),
            title=probe.as_text(probe.copy_attr(el, "AXTitle")),
            description=probe.as_text(probe.copy_attr(el, "AXDescription")),
            value=probe.as_text(probe.copy_attr(el, "AXValue")),
            placeholder=probe.as_text(probe.copy_attr(el, "AXPlaceholderValue")),
            dom_id=probe.as_text(probe.copy_attr(el, "AXDOMIdentifier"), 120),
            dom_class=dom_class_text[:200],
            enabled=probe.as_text(probe.copy_attr(el, "AXEnabled"), 20),
        )

    def walk(self, max_depth: int = 12, max_nodes: int = 12000) -> list[tuple[Any, ElementInfo]]:
        out: list[tuple[Any, ElementInfo]] = []

        def rec(el: Any, depth: int) -> None:
            if depth > max_depth or len(out) >= max_nodes:
                return
            info = self._info(el, depth)
            # Skip the menu bar entirely; it is huge and irrelevant here.
            if info.role == "AXMenuBar":
                return
            out.append((el, info))
            for child in probe.children_of(el):
                if len(out) >= max_nodes:
                    break
                rec(child, depth + 1)

        rec(self.window, 0)
        return out

    def text_areas(self) -> list[tuple[Any, ElementInfo]]:
        return [(el, info) for el, info in self.walk() if info.role in ("AXTextArea", "AXTextField")]

    def buttons(self, words: tuple[str, ...]) -> list[tuple[Any, ElementInfo]]:
        found = []
        for el, info in self.walk():
            if info.role != "AXButton":
                continue
            haystack = " ".join([info.title, info.description, info.value, info.dom_id]).lower()
            if any(w in haystack for w in words):
                found.append((el, info))
        return found

    def transcript(self, tail: int = 80) -> list[str]:
        lines: list[str] = []
        seen: set[str] = set()
        for _, info in self.walk():
            if info.role not in ("AXStaticText", "AXHeading"):
                continue
            text = info.value or info.title or info.description
            text = " ".join(text.split())
            if not text or text in seen:
                continue
            seen.add(text)
            lines.append(text)
        return lines[-tail:]

    def choose_composer(self) -> Any:
        areas = [(el, info) for el, info in self.text_areas() if info.enabled not in ("0", "false", "False")]
        if not areas:
            raise RuntimeError("no AXTextArea/AXTextField found")
        scored = []
        for el, info in areas:
            haystack = " ".join([info.title, info.description, info.placeholder, info.dom_id]).lower()
            score = 0
            if any(w in haystack for w in COMPOSER_WORDS):
                score += 10
            if info.value:
                score += 1
            if info.placeholder:
                score += 2
            scored.append((score, el, info))
        scored.sort(key=lambda item: item[0], reverse=True)
        return scored[0][1]

    def set_text(self, el: Any, text: str) -> None:
        err = AS.AXUIElementSetAttributeValue(el, "AXValue", text)
        if err == 0:
            return
        # Fallback: focus + clipboard paste.
        AS.AXUIElementSetAttributeValue(el, "AXFocused", True)
        pb = NSPasteboard.generalPasteboard()
        pb.clearContents()
        pb.setString_forType_(text, NSStringPboardType)
        self.press_key(9, flags=Quartz.kCGEventFlagMaskCommand)  # Cmd+V

    def press_key(self, keycode: int, flags: int = 0) -> None:
        source = Quartz.CGEventSourceCreate(Quartz.kCGEventSourceStateHIDSystemState)
        down = Quartz.CGEventCreateKeyboardEvent(source, keycode, True)
        up = Quartz.CGEventCreateKeyboardEvent(source, keycode, False)
        if flags:
            Quartz.CGEventSetFlags(down, flags)
            Quartz.CGEventSetFlags(up, flags)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)

    def send(self, text: str, submit: bool = True) -> dict[str, Any]:
        composer = self.choose_composer()
        self.set_text(composer, text)
        time.sleep(0.2)
        if submit:
            self.press_key(36)  # Return
        return {"ok": True, "submitted": submit, "chars": len(text)}

    def wait_for_allow(self, timeout: float = 60.0, deny: bool = False) -> dict[str, Any]:
        words = DENY_WORDS if deny else ALLOW_WORDS
        deadline = time.time() + timeout
        while time.time() < deadline:
            matches = self.buttons(words)
            if matches:
                el, info = matches[0]
                err = AS.AXUIElementPerformAction(el, "AXPress")
                return {"ok": err == 0, "error": err, "title": info.title, "description": info.description}
            time.sleep(0.5)
        return {"ok": False, "error": "timeout", "word": "deny" if deny else "allow"}

    def dump(self, max_depth: int = 12, max_nodes: int = 12000) -> list[dict[str, Any]]:
        return [asdict(info) for _, info in self.walk(max_depth=max_depth, max_nodes=max_nodes)]


def json_response(handler: BaseHTTPRequestHandler, status: int, payload: Any) -> None:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(data)))
    handler.end_headers()
    handler.wfile.write(data)


def make_handler(bridge_factory, token: str | None):
    class Handler(BaseHTTPRequestHandler):
        def _authorized(self) -> bool:
            if not token:
                return True
            return self.headers.get("X-Auth-Token") == token

        def _payload(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b"{}"
            return json.loads(raw.decode("utf-8") or "{}")

        def do_GET(self) -> None:  # noqa: N802
            if not self._authorized():
                json_response(self, 401, {"ok": False, "error": "unauthorized"})
                return
            path = self.path.split("?", 1)[0]
            try:
                with LOCK:
                    bridge = bridge_factory()
                    if path == "/health":
                        json_response(self, 200, {"ok": True, "pid": bridge.pid})
                    elif path == "/transcript":
                        json_response(self, 200, {"ok": True, "lines": bridge.transcript()})
                    elif path == "/tree":
                        json_response(self, 200, {"ok": True, "nodes": bridge.dump()})
                    else:
                        json_response(self, 404, {"ok": False, "error": "not found"})
            except Exception as exc:
                json_response(self, 500, {"ok": False, "error": str(exc)})

        def do_POST(self) -> None:  # noqa: N802
            if not self._authorized():
                json_response(self, 401, {"ok": False, "error": "unauthorized"})
                return
            path = self.path.split("?", 1)[0]
            try:
                payload = self._payload()
                with LOCK:
                    bridge = bridge_factory()
                    if path == "/send":
                        json_response(self, 200, bridge.send(str(payload.get("text", "")), bool(payload.get("submit", True))))
                    elif path == "/allow":
                        json_response(self, 200, bridge.wait_for_allow(float(payload.get("timeout", 60)), bool(payload.get("deny", False))))
                    else:
                        json_response(self, 404, {"ok": False, "error": "not found"})
            except Exception as exc:
                json_response(self, 500, {"ok": False, "error": str(exc)})

        def log_message(self, fmt: str, *args: Any) -> None:
            print(f"[http] {fmt % args}", flush=True)

    return Handler


def main() -> int:
    parser = argparse.ArgumentParser(description="AX bridge for the Gemini macOS app")
    sub = parser.add_subparsers(dest="command", required=True)

    p_dump = sub.add_parser("dump")
    p_dump.add_argument("--json", dest="json_path", default="bridge_tree.json")
    p_dump.add_argument("--max-depth", type=int, default=12)
    p_dump.add_argument("--max-nodes", type=int, default=12000)

    p_read = sub.add_parser("read")
    p_read.add_argument("--tail", type=int, default=80)

    p_send = sub.add_parser("send")
    p_send.add_argument("text")
    p_send.add_argument("--no-submit", action="store_true")

    p_allow = sub.add_parser("allow")
    p_allow.add_argument("--timeout", type=float, default=60)
    p_allow.add_argument("--deny", action="store_true")

    p_serve = sub.add_parser("serve")
    p_serve.add_argument("--port", type=int, default=8765)
    p_serve.add_argument("--token", default=os.environ.get("GEMINI_AX_TOKEN"))

    args = parser.parse_args()

    if probe.screen_locked():
        print("screen is locked; unlock the Mac first", file=sys.stderr)
        return 3

    if args.command == "serve":
        handler = make_handler(lambda: GeminiAX(activate=True), args.token)
        server = ThreadingHTTPServer(("127.0.0.1", args.port), handler)
        print(f"Gemini AX bridge on http://127.0.0.1:{args.port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        return 0

    bridge = GeminiAX(activate=True)
    if args.command == "dump":
        nodes = bridge.dump(args.max_depth, args.max_nodes)
        with open(args.json_path, "w", encoding="utf-8") as fh:
            json.dump(nodes, fh, ensure_ascii=False, indent=2)
        print(f"wrote {args.json_path} ({len(nodes)} nodes)")
    elif args.command == "read":
        for line in bridge.transcript(args.tail):
            print(line)
    elif args.command == "send":
        print(json.dumps(bridge.send(args.text, submit=not args.no_submit), ensure_ascii=False))
    elif args.command == "allow":
        print(json.dumps(bridge.wait_for_allow(args.timeout, args.deny), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
