#!/usr/bin/env python3
"""Build the shareable, self-contained postmortem.html file.

The normal app remains a no-build ES-module site. This optional script uses
esbuild only to bundle the existing modules for the standalone HTML deliverable.
"""

from __future__ import annotations

import base64
import json
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ESBUILD_VERSION = "0.25.0"


def js_string(value: str) -> str:
    """Encode a JavaScript string without allowing an HTML script terminator."""
    return json.dumps(value, ensure_ascii=True).replace("</", "<\\/")


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="postmortem-standalone-") as directory:
        bundle_path = Path(directory) / "app.bundle.js"
        subprocess.run(
            [
                "npx",
                "--yes",
                f"esbuild@{ESBUILD_VERSION}",
                str(ROOT / "app.js"),
                "--bundle",
                "--format=iife",
                "--platform=browser",
                "--target=es2020",
                # The standalone build replaces this one worker reference below.
                "--log-override:empty-import-meta=silent",
                f"--outfile={bundle_path}",
            ],
            cwd=ROOT,
            check=True,
        )
        bundle = bundle_path.read_text()

    worker_reference = 'new Worker(new URL("./vendor/stockfish-19-lite-single.js", import_meta.url))'
    if bundle.count(worker_reference) != 1:
        raise RuntimeError("Could not find the Stockfish worker reference in the bundle")
    bundle = bundle.replace(
        worker_reference,
        "new Worker(globalThis.__POSTMORTEM_ENGINE_WORKER_URL__)",
    )

    service_worker_reference = 'if ("serviceWorker" in navigator && location.protocol !== "file:") navigator.serviceWorker.register("./sw.js")'
    if bundle.count(service_worker_reference) != 1:
        raise RuntimeError("Could not find the service-worker registration in the bundle")
    # A service worker cannot be embedded in one HTML file. The standalone file
    # itself is the offline copy; the modular app retains sw.js caching.
    bundle = bundle.replace(
        service_worker_reference,
        'if (false && "serviceWorker" in navigator && location.protocol !== "file:") navigator.serviceWorker.register("./sw.js")',
    )

    worker_source = (ROOT / "vendor/stockfish-19-lite-single.js").read_text()
    wasm_base64 = base64.b64encode(
        (ROOT / "vendor/stockfish-19-lite-single.wasm").read_bytes()
    ).decode("ascii")

    # stockfish.js supports #<encoded-wasm-url> in its worker URL. Blob URLs
    # keep the real WASM binary inside this HTML without a sidecar request.
    setup = f"""<script>
// Standalone build: the real Stockfish worker and WASM are embedded below.
const STANDALONE_WASM_BASE64 = {js_string(wasm_base64)};
const STANDALONE_STOCKFISH_SOURCE = {js_string(worker_source)};
const standaloneWasmBytes = Uint8Array.from(atob(STANDALONE_WASM_BASE64), (char) => char.charCodeAt(0));
const standaloneWasmUrl = URL.createObjectURL(new Blob([standaloneWasmBytes], {{ type: 'application/wasm' }}));
const standaloneWorkerUrl = URL.createObjectURL(new Blob([STANDALONE_STOCKFISH_SOURCE], {{ type: 'text/javascript' }})) + '#' + encodeURIComponent(standaloneWasmUrl);
globalThis.__POSTMORTEM_ENGINE_WORKER_URL__ = standaloneWorkerUrl;
</script>
<script>
{bundle}
</script>"""

    html = (ROOT / "index.html").read_text()
    notice_files = [
        ROOT / "LICENSE",
        ROOT / "vendor/CHESS.JS-LICENSE.txt",
        ROOT / "vendor/STOCKFISH-LICENSE.txt",
        ROOT / "vendor/STOCKFISH-README.md",
    ]
    notices = "\n\n".join(
        f"{path.relative_to(ROOT)}\n{path.read_text()}" for path in notice_files
    )
    # HTML comments cannot contain a double hyphen; preserve the notice text
    # with a typographic dash while keeping the standalone file self-contained.
    notices = notices.replace("--", "—")
    html = html.replace(
        "<head>",
        "<head>\n<!-- Third-party and application license notices\n\n" + notices + "\n-->",
        1,
    )
    module_script = '  <script type="module" src="./app.js"></script>'
    if html.count(module_script) != 1:
        raise RuntimeError("Could not find the app script in index.html")
    html = html.replace(module_script, setup)
    output = ROOT / "postmortem.html"
    output.write_text(html)
    print(f"Wrote {output} ({output.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
