"""HTML -> the X4's 480x800 four-grey image, with headless Chromium.

One chrome-headless-shell is kept warm and driven over the DevTools protocol on a pipe
(--remote-debugging-pipe: no port, no Playwright); each render opens a target and closes it.
Layouts cannot reach local files. A layout can ask for dithering (for photographs) with
<meta name="x4-dither" content="on">; otherwise each pixel takes the nearest grey, which
keeps text and flat shapes crisp.
"""
from __future__ import annotations

import base64
import io
import json
import os
import queue
import re
import select
import subprocess
import tempfile
import threading
import time
from concurrent.futures import Future

from PIL import Image

from . import bmp2

W, H = 480, 800
CHROME = os.environ.get("CHROME_BIN", "/opt/chrome/chrome-headless-shell")
CHROME_ARGS = ["--remote-debugging-pipe", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
               "--hide-scrollbars", "--mute-audio", "--no-first-run", "--user-data-dir=/tmp/x4hub-chrome"]

# Like Playwright's set_content: write the page, then wait for load, images and fonts.
_LOAD = """(async () => {
  if (document.readyState !== 'complete') await new Promise(r => addEventListener('load', r, {once: true}));
  await Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; })));
  if (document.fonts) await document.fonts.ready;
  return true;
})()"""

# One worker thread owns the browser and every render is handed to it.
_jobs: "queue.Queue[tuple[str, int, Future]]" = queue.Queue()
_worker: threading.Thread | None = None
_start_lock = threading.Lock()


class _Chrome:
    """chrome-headless-shell with the DevTools protocol on fds 3 (in) and 4 (out)."""

    def __init__(self) -> None:
        self._log = tempfile.TemporaryFile()  # chrome's stderr, quoted when it dies
        to_chrome, self._out = os.pipe()
        self._in, from_chrome = os.pipe()
        # sh puts the pipe ends on fds 3 and 4, where --remote-debugging-pipe expects them.
        self.proc = subprocess.Popen(
            ["sh", "-c", f'exec "$0" "$@" 3<&{to_chrome} 4>&{from_chrome} {to_chrome}<&- {from_chrome}>&-',
             CHROME, *CHROME_ARGS, "about:blank"],
            pass_fds=(to_chrome, from_chrome), stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=self._log)
        os.close(to_chrome)
        os.close(from_chrome)
        self._buf = b""
        self._id = 0

    def alive(self) -> bool:
        return self.proc.poll() is None

    def close(self) -> None:
        self.proc.kill()
        self.proc.wait()
        os.close(self._in)
        os.close(self._out)
        self._log.close()

    def _message(self, deadline: float) -> dict:
        while b"\0" not in self._buf:
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([self._in], [], [], left)[0]:
                raise TimeoutError("chrome did not answer")
            chunk = os.read(self._in, 1 << 20)
            if not chunk:
                self._log.seek(0)
                tail = self._log.read()[-600:].decode(errors="replace").strip()
                raise RuntimeError(f"chrome exited: {tail or 'no output'}")
            self._buf += chunk
        raw, self._buf = self._buf.split(b"\0", 1)
        return json.loads(raw)

    def _send(self, msg: dict) -> None:
        data = json.dumps(msg).encode() + b"\0"
        while data:
            data = data[os.write(self._out, data):]

    def call(self, method: str, params: dict | None = None, session: str | None = None,
             timeout_ms: int = 8000) -> dict:
        self._id += 1
        msg = {"id": self._id, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        self._send(msg)
        deadline = time.monotonic() + timeout_ms / 1000
        while True:
            reply = self._message(deadline)
            if reply.get("method") == "Fetch.requestPaused":  # file:// is off limits for layouts
                self._send({"id": 0, "sessionId": reply.get("sessionId"), "method": "Fetch.failRequest",
                            "params": {"requestId": reply["params"]["requestId"], "errorReason": "BlockedByClient"}})
            elif reply.get("id") == self._id:
                if "error" in reply:
                    raise RuntimeError(f"{method}: {reply['error'].get('message')}")
                return reply.get("result", {})

    def screenshot(self, html: str, timeout_ms: int) -> bytes:
        target = self.call("Target.createTarget", {"url": "about:blank"})["targetId"]
        try:
            s = self.call("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
            self.call("Emulation.setDeviceMetricsOverride",
                      {"width": W, "height": H, "deviceScaleFactor": 1, "mobile": False}, s)
            self.call("Fetch.enable", {"patterns": [{"urlPattern": "file://*"}]}, s)
            write = f"document.open(); document.write({json.dumps(html)}); document.close(); true"
            self.call("Runtime.evaluate", {"expression": write}, s, timeout_ms)
            done = self.call("Runtime.evaluate", {"expression": _LOAD, "awaitPromise": True, "returnByValue": True},
                             s, timeout_ms)
            if "exceptionDetails" in done:
                raise RuntimeError(f"layout script error: {done['exceptionDetails'].get('text')}")
            shot = self.call("Page.captureScreenshot", {
                "format": "png", "clip": {"x": 0, "y": 0, "width": W, "height": H, "scale": 1}}, s, timeout_ms)
            return base64.b64decode(shot["data"])
        finally:
            self.call("Target.closeTarget", {"targetId": target})


def _run() -> None:
    chrome: _Chrome | None = None
    while True:
        html, timeout_ms, fut = _jobs.get()
        try:
            if chrome is None or not chrome.alive():
                chrome = _Chrome()
            fut.set_result(chrome.screenshot(html, timeout_ms))
        except Exception as e:  # noqa: BLE001
            if chrome is not None:  # a hung or broken browser is replaced on the next render
                chrome.close()
                chrome = None
            fut.set_exception(e)


_FONT_CSS = None


def _font_css() -> str:
    """Sarabun (regular and bold) as data: URIs, so every layout has it without a network."""
    global _FONT_CSS
    if _FONT_CSS is None:
        import base64
        from pathlib import Path
        fonts = Path(__file__).parent / "fonts"
        faces = []
        for weight, name in ((400, "Sarabun-Regular.ttf"), (700, "Sarabun-Bold.ttf")):
            b64 = base64.b64encode((fonts / name).read_bytes()).decode()
            faces.append(f"@font-face{{font-family:Sarabun;font-weight:{weight};"
                         f"src:url(data:font/ttf;base64,{b64}) format('truetype')}}")
        _FONT_CSS = "<style>" + "".join(faces) + "</style>"
    return _FONT_CSS


def with_fonts(html: str) -> str:
    m = re.search(r"<head[^>]*>", html, re.I)
    if m:
        return html[:m.end()] + _font_css() + html[m.end():]
    return _font_css() + html


def wants_dither(html: str) -> bool:
    return bool(re.search(r'<meta\s+name=["\']x4-dither["\']\s+content=["\']on["\']', html, re.I))


def screenshot(html: str, timeout_ms: int = 8000) -> Image.Image:
    global _worker
    with _start_lock:
        if _worker is None or not _worker.is_alive():
            _worker = threading.Thread(target=_run, name="x4-render", daemon=True)
            _worker.start()
    fut: Future = Future()
    _jobs.put((with_fonts(html), timeout_ms, fut))
    png = fut.result(timeout=timeout_ms / 1000 + 20)
    return Image.open(io.BytesIO(png)).convert("L")


def to_panel(im: Image.Image, dither: bool) -> Image.Image:
    """L image -> L image in the panel's four greys (what the X4 will show)."""
    if not dither:
        return bmp2.preview(im)
    pal = Image.new("P", (1, 1))
    pal.putpalette(sum(([v, v, v] for v in bmp2.LEVELS), []) + [0] * (256 - 4) * 3)
    q = im.convert("RGB").quantize(palette=pal, dither=Image.Dither.FLOYDSTEINBERG)
    return q.convert("L")
