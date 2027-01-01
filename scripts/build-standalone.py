#!/usr/bin/env python3
"""Build the shareable Postmortem HTML with no runtime sidecar files.

The normal app remains a no-build ES-module site. This optional script uses a
pinned esbuild release only to create a classic browser bundle for the raw HTML
deliverable. Stockfish remains the real pinned worker and WASM binary.
"""

from __future__ import annotations

import base64
import html
import json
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


def standalone_worker_source(worker_source: bytes, wasm_bytes: bytes) -> str:
    """Replace only the worker's fetch-based WASM hook with embedded bytes.

    The modular app continues to load the pinned worker unchanged. In the
    standalone file, a blob worker cannot reliably fetch a second blob URL
    from a file:// origin in Chromium. Direct instantiation keeps the real
    engine while removing that origin-dependent request.
    """
    source = worker_source.decode("utf-8")
    start_marker = ".instantiateWasm=function(e,r){"
    end_marker = "e()(i).then(d)"
    if source.count(start_marker) != 1:
        raise RuntimeError("Could not identify Stockfish's WASM instantiation hook.")
    start = source.index(start_marker)
    end = source.index(end_marker, start)
    encoded = base64.b64encode(wasm_bytes).decode("ascii")
    # The original segment ends with two closing braces: one for this hook and
    # one for the surrounding worker bootstrap. Preserve that structure.
    replacement = (
        start_marker
        + f'var bytes=Uint8Array.from(atob("{encoded}"),function(c){{return c.charCodeAt(0);}});'
        + "return WebAssembly.instantiate(bytes,e).then(function(result){r(result.instance,result.module);return result.instance.exports;})}"
        + "}"
    )
    return source[:start] + replacement + source[end:]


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
        # Catch an accidental change to either engine asset before delivery.
        if len(worker_source) < 1000 or len(wasm_bytes) < 1000:
            raise RuntimeError("Stockfish worker or WASM asset is missing or unexpectedly small.")
        patched_worker_source = standalone_worker_source(worker_source, wasm_bytes)
        patched_worker_path = Path(directory) / "stockfish-worker.js"
        patched_worker_path.write_text(patched_worker_source, encoding="utf-8")
        subprocess.run(["node", "--check", str(patched_worker_path)], check=True)
        bootstrap = f"""
window.__POSTMORTEM_STANDALONE__ = true;
(() => {{
  const workerSource = {json.dumps(patched_worker_source, ensure_ascii=True)};
  const workerUrl = URL.createObjectURL(new Blob([workerSource], {{ type: 'text/javascript' }}));
  window.__POSTMORTEM_STOCKFISH_WORKER_URL__ = workerUrl;
}})();
"""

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
