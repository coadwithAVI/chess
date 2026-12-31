#!/usr/bin/env python3
"""Build the shareable Postmortem HTML with no runtime sidecar files.

The normal app remains a no-build ES-module site. This optional script uses a
pinned esbuild release only to create a classic browser bundle for the raw HTML
deliverable. Stockfish remains the real pinned worker and WASM binary.
"""

from __future__ import annotations

import base64
import html
import re
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "postmortem.html"
ESBUILD_VERSION = "0.25.0"


def script_safe(source: str) -> str:
    """Keep an inline script from being terminated by a source string."""
    return re.sub(r"</script", lambda _: "<" + "\\" + "/script", source, flags=re.IGNORECASE)


def b64(path: Path) -> str:
    return base64.b64encode(path.read_bytes()).decode("ascii")


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="postmortem-standalone-") as directory:
        bundle_path = Path(directory) / "app.bundle.js"
        subprocess.run(
            [
                "npx", "--yes", f"esbuild@{ESBUILD_VERSION}", "app.js",
                "--bundle", "--format=iife", "--platform=browser", "--target=es2020",
                f"--outfile={bundle_path}", "--log-override:empty-import-meta=silent",
            ],
            cwd=ROOT,
            check=True,
        )
        bundle = bundle_path.read_text(encoding="utf-8")

        # esbuild leaves this browser URL expression in the IIFE. Replace only
        # that exact expression with the Blob URL created by the bootstrap.
        worker_expression = 'new URL("./vendor/stockfish-19-lite-single.js", import_meta.url)'
        if worker_expression not in bundle:
            raise RuntimeError(
                "Could not locate Stockfish's worker URL in the bundle. "
                "The pinned app/worker loading code may have changed; refusing to ship an unresolved URL."
            )
        bundle = bundle.replace(
            worker_expression,
            "window.__POSTMORTEM_STOCKFISH_WORKER_URL__",
        )
        safe_bundle = script_safe(bundle)
        bundle_path.write_text(safe_bundle, encoding="utf-8")
        subprocess.run(["node", "--check", str(bundle_path)], check=True)

        worker_source = (ROOT / "vendor/stockfish-19-lite-single.js").read_bytes()
        wasm_bytes = (ROOT / "vendor/stockfish-19-lite-single.wasm").read_bytes()
        bootstrap = f"""
window.__POSTMORTEM_STANDALONE__ = true;
(() => {{
  const decode = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  const workerSource = new TextDecoder().decode(decode('{b64(ROOT / 'vendor/stockfish-19-lite-single.js')}'));
  const wasmBytes = decode('{b64(ROOT / 'vendor/stockfish-19-lite-single.wasm')}');
  const wasmUrl = URL.createObjectURL(new Blob([wasmBytes], {{ type: 'application/wasm' }}));
  const workerUrl = URL.createObjectURL(new Blob([workerSource], {{ type: 'text/javascript' }}));
  // stockfish.js reads this encoded hash as its WASM locateFile override.
  window.__POSTMORTEM_STOCKFISH_WORKER_URL__ = workerUrl + '#' + encodeURIComponent(wasmUrl);
}})();
"""
        # Catch an accidental change to either engine asset before delivery.
        if len(worker_source) < 1000 or len(wasm_bytes) < 1000:
            raise RuntimeError("Stockfish worker or WASM asset is missing or unexpectedly small.")

        page = (ROOT / "index.html").read_text(encoding="utf-8")
        module_tag = '<script type="module" src="./app.js"></script>'
        if module_tag not in page:
            raise RuntimeError("The modular app script tag was not found in index.html.")
        inline_scripts = (
            f"<script>{script_safe(bootstrap)}</script>\n"
            f"<script>{safe_bundle}</script>"
        )
        page = page.replace(module_tag, inline_scripts, 1)

        notice_parts = [
            "Postmortem standalone third-party notices",
            "========================================",
            "",
            (ROOT / "assets/README.md").read_text(encoding="utf-8"),
            "",
            (ROOT / "vendor/CHESS.JS-LICENSE.txt").read_text(encoding="utf-8"),
            "",
            (ROOT / "vendor/STOCKFISH-LICENSE.txt").read_text(encoding="utf-8"),
            "",
            (ROOT / "vendor/MERIDA-GPL-2.txt").read_text(encoding="utf-8"),
        ]
        notices = html.escape("\n".join(notice_parts))
        page = page.replace(
            "</body>",
            f'<div hidden id="third-party-licenses">{notices}</div>\n</body>',
            1,
        )

        if re.search(r"<script\b[^>]*\bsrc\s*=", page, re.IGNORECASE):
            raise RuntimeError("An external script reference remains in the standalone build.")
        if re.search(r"<link\b[^>]*\brel=[\"']?stylesheet", page, re.IGNORECASE):
            raise RuntimeError("An external stylesheet reference remains in the standalone build.")
        if "__POSTMORTEM_STANDALONE__" not in page:
            raise RuntimeError("The standalone bootstrap marker is missing.")

        OUTPUT.write_text(page, encoding="utf-8")
        print(f"Wrote {OUTPUT} ({OUTPUT.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
