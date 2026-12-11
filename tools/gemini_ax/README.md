# Gemini macOS AX Bridge (validation)

Unofficial, local-only automation for the **Gemini macOS app** using macOS
Accessibility (`AXUIElement`). It does not proxy Google traffic, read cookies,
or modify the app bundle.

## Why AX instead of DOM

The Gemini Mac app is native Swift/AppKit with several `WKWebView`s
(`ReactTranscriptWKWebView`, `CodeModeWKWebView`, `CanvasWKWebView`, …).
The chat transcript and composer are web content, but the app does not expose
`isInspectable`/WebKit developer extras. The stable local interface is the
macOS Accessibility tree, not JavaScript DOM.

## Prerequisites

- macOS, Gemini app running (`com.google.GeminiMacOS`)
- Python 3.13 (this directory already has `.venv`)
- Accessibility permission for the terminal/host running these scripts
- **The screen must be unlocked.** While locked, AX only exposes
  `loginwindow`, not the Gemini window.

```bash
cd tools/gemini_ax
python3 -m venv .venv
.venv/bin/pip install pyobjc-framework-ApplicationServices pyobjc-framework-Quartz pyobjc-framework-Cocoa
```

## 1. Probe (read-only)

```bash
# normal run (screen already unlocked)
.venv/bin/python probe.py --max-depth 12 --max-nodes 12000 --limit 300

# if the Mac is locked, start this and then unlock; it waits up to 15 min
.venv/bin/python probe.py --wait-unlock --wait-timeout 900 \
  --max-depth 12 --max-nodes 12000 --limit 300 > probe.log 2>&1
```

Outputs:

- `probe_out.json` — full node dump (`role`, `title`, `value`, `AXDOMIdentifier`, …)
- console summary: candidate `AXTextArea`/`AXTextField` and allow/deny buttons

Look for:

- a `AXWebArea` containing the transcript
- the composer `AXTextArea`/`AXTextField` (placeholder/title)
- `AXButton` whose title/description contains `允许` / `Allow`

## 2. Bridge

```bash
.venv/bin/python bridge.py dump --json bridge_tree.json
.venv/bin/python bridge.py read --tail 80
.venv/bin/python bridge.py send "hello from the bridge" --no-submit
.venv/bin/python bridge.py allow --timeout 60
.venv/bin/python bridge.py serve --port 8765
```

HTTP API (localhost only):

- `GET /health`
- `GET /transcript`
- `GET /tree`
- `POST /send` `{"text": "...", "submit": true}`
- `POST /allow` `{"timeout": 60, "deny": false}`

Optional auth: set `GEMINI_AX_TOKEN` and send `X-Auth-Token`.

## Notes

- This is UI automation. AX selectors can change between Gemini app updates.
- `send` tries `AXValue` first, then falls back to clipboard + Cmd+V + Return.
- `allow` uses `AXPress`, matching the existing `Gemini Auto Allow` approach.
- Do not expose the HTTP port beyond `127.0.0.1`.
