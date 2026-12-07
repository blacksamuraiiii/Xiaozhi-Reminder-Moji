#!/usr/bin/env python3
"""Turn a WSL-built xiaozhi image into an esp-web-tools flash site.

The board's USB port lives on Windows and WSL cannot open it, so the proven path is a
tiny local web page with Web Serial (Edge/Chromium only). Offsets come from
`build/flasher_args.json`; never hand-copy them.

    python3 tools/make_flash_site.py --build build --out ~/flash-site-moji

Then serve it and open http://localhost:8780/ in Edge:

    cd ~/flash-site-moji && python3 -m http.server 8780 --bind 0.0.0.0
"""
from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path

INDEX_HTML = """<!doctype html>
<meta charset="utf-8">
<title>xiaozhi moji flash</title>
<style>body{font:16px system-ui;margin:40px}code{background:#eee;padding:2px 4px}</style>
<h1>xiaozhi moji 固件烧录</h1>
<p>1. 用 Edge 打开本页。2. 点下面的按钮选 COM 口。3. 勾选擦除后点 Install。</p>
<p>烧录期间串口被浏览器独占：<code>idf.py monitor</code>、relay 都必须先退出。</p>
<script type="module" src="https://unpkg.com/esp-web-tools@10/dist/web/install-button.js?module"></script>
<esp-web-install-button manifest="manifest.json"></esp-web-install-button>
<p id="note"></p>
<script>
  // Web Serial 只在 https 或 localhost 下可用；用局域网 IP 打开时给出明确提示。
  if (!window.isSecureContext) {
    document.getElementById('note').textContent =
      '当前不是安全上下文：请用 http://localhost:8780/ 打开，不要用局域网 IP。';
  }
</script>
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--build", default="build")
    ap.add_argument("--out", default=str(Path.home() / "flash-site-moji"))
    ap.add_argument("--chip", default="ESP32-S3")
    ap.add_argument("--name", default="xiaozhi-moji")
    ap.add_argument("--version", default="dev")
    args = ap.parse_args()

    build = Path(args.build).resolve()
    args_json = build / "flasher_args.json"
    if not args_json.exists():
        raise SystemExit(f"{args_json} missing: build the firmware first")
    spec = json.loads(args_json.read_text())

    out = Path(args.out).expanduser().resolve()
    out.mkdir(parents=True, exist_ok=True)

    parts = []
    for offset, rel in spec["flash_files"].items():
        src = build / rel
        if not src.exists():
            raise SystemExit(f"{src} missing: listed in flasher_args.json but not built")
        shutil.copy2(src, out / src.name)
        parts.append({"path": src.name, "offset": int(offset, 0)})
    parts.sort(key=lambda p: p["offset"])

    manifest = {
        "name": args.name,
        "version": args.version,
        "new_install_prompt_erase": True,
        "builds": [{"chipFamily": args.chip, "parts": parts}],
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    (out / "index.html").write_text(INDEX_HTML, encoding="utf-8")

    print(f"flash site: {out}")
    for p in parts:
        size = (out / p["path"]).stat().st_size
        print(f"  {p['offset']:#010x}  {p['path']:<32} {size/1024:8.1f} KiB")
    print("\nserve:  cd %s && python3 -m http.server 8780 --bind 0.0.0.0" % out)
    print("open :  Edge -> http://localhost:8780/")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
