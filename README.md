# Postmortem

**Know your game. Own your weaknesses.**

Postmortem is a free, local-first chess coach. It imports your real games from Chess.com and Lichess, analyzes them with Stockfish WASM in your browser, and turns the saved evidence into reviews, reports, and training puzzles. There are no accounts, analytics, app paywalls, sample games, or hardcoded statistics. An optional Render web service can store **completed engine reviews only**, letting another username or device reuse the same review without running Stockfish again.

## Quick start

The modular app has no build step and no npm runtime dependencies. The included Node server serves both the static app and the optional review API:

```bash
npm start                 # Node app + review API on 0.0.0.0:8000
npm run start:static      # static-only alternative
# or: python3 -m http.server 8000 --bind 0.0.0.0
```

Open the served app URL. For a static host such as GitHub Pages, use `npm run start:static` locally or deploy the static files; cross-device review sharing then requires the Render service URL in **Settings**. Do **not** open the modular `index.html` through `file://`: ES modules, Web Workers, and WASM need an HTTP origin. The single-threaded Stockfish build does not require COOP/COEP cross-origin isolation headers.

### Render deployment

`render.yaml` defines a Node web service, `/api/health`, and a persistent disk mounted at `/var/data`. It selects the paid **Starter** plan because Render persistent disks require a paid web-service plan; adjust the plan/disk in the Render dashboard if your deployment needs different resources. Deploy the repository as a Render Blueprint/web service with `node server.js` as the start command (the blueprint already supplies it). Keep the disk attached: Render's ephemeral filesystem is not a durable review database. No account, database credential, email collection, or external runtime package is required. Creating the Render service may incur the selected plan's charges; this repository change does not deploy it or make a payment.

The Render origin serves the modular app and `/api` together, so the default blank **Render service URL** setting works without configuration. For GitHub Pages or standalone HTML, enter the Render service's `https://` origin in **Settings → Shared completed reviews**. The API allows cross-origin requests without credentials; tokens are never sent to it.

For a double-clickable deliverable, use **`postmortem.html`**. It embeds the app, chess.js, local board/piece artwork, the Stockfish worker, and the real WASM binary. It was tested directly through `file://` in Chromium as well as over HTTP. Settings → **Download raw HTML** downloads that complete file; a raw static file is simply served bytes with an attachment disposition, and the browser—not a server—runs the inline classic script. Keep a local copy for offline use. Live Chess.com/Lichess imports still need internet and may be subject to CORS.

```bash
npm test                 # pure review, API persistence, parsing, scoring, report, and puzzle tests
npm start                # Node app + review API (see above)
python3 scripts/build-standalone.py  # regenerate postmortem.html (optional build)
```

The optional builder uses pinned esbuild `0.25.0`; the normal modular app still has no build step.

## Connect real games

1. Open **Dashboard → Connect your chess life**.
2. Choose **Lichess** or **Chess.com** and enter a public username.
3. Select **Validate & fetch games**. The app validates the profile before importing anything.
4. Use **Games → Sync now** for an incremental sync. **Fetch more** raises the caps and requests older history.
5. Open a game in **Review → Analyze with Stockfish**. Analysis progress is saved; stop and save pauses it, and **Resume analysis** continues the saved positions.

You can add a second player with **+ Add player** without deleting the first player's records.

### Optional Lichess token

Public Lichess games do not need a token. To include private or unlisted games, create a personal access token on Lichess and paste it into the optional token field. The token is sent only to `lichess.org` as a bearer token and is stored in this browser's `localStorage` under a player-specific key.

**Tokens are never included in Postmortem JSON backups.** Remove them with **Settings → Clear token**. Revoke a token on Lichess if it is no longer needed.

### Fetch limits

Defaults are 500 games per Lichess sync and 12 Chess.com months per sync. Chess.com archives are requested newest first with approximately one request per second. Lichess requests are paced and `Retry-After`/429 responses are surfaced. Change the limits in **Settings**, or use **Fetch more**. A cap notice appears when more history remains.

## Analysis and review

The default and only included engine provider is **Stockfish 19 Lite WASM**, pinned locally in `vendor/`. It runs in a Web Worker, so the page remains responsive. Quick, standard, deep, and very deep depth settings are available. Every completed analysis records:

- the position FEN and side-to-move engine score;
- best move and a legal principal variation (up to four plies);
- played move, centipawn loss, win percentages, and classification;
- heuristic tactic tags, phase, clock remaining when present, depth, nodes, and time;
- the exact engine label and depth.

Mate scores are retained in the raw eval fields. Their contribution to aggregate ACPL is capped at 1,000 cp so one forced mate does not make the average meaningless. Tactic tags are heuristics, not claims that Stockfish labelled the move with those themes.

Review mode includes a touch-friendly wooden board with local classic SVG pieces, move list, eval bar/graph, best-move arrow, key-moment sidebar, try-it mode, and annotated PGN export. Use **Previous/Next** or the **Left/Right arrow keys** to step through plies. **Draw yellow arrows** lets you choose a starting square and destination; annotations are yellow, saved per game and ply, included in backups, and removable with **Clear yellow**. Optional generated move/capture/check/annotation sounds can be turned off in Settings. Partial, paused, failed, and complete analyses are visibly different; only complete analyses feed reports and generated puzzles.

### Shared completed reviews

A review's identity is the initial FEN, variant, and complete UCI main line—not a username, game URL, or player ID. Consequently, the same chess main line imported for another person or service has the same review key. Identical move sequences intentionally share engine evidence; a changed move or starting position gets a different key.

With **Share completed reviews** enabled (the default), a newly completed analysis is published automatically. **Publish saved reviews** in Settings publishes older complete local analyses. When the same game is imported again, the app first checks local aliases and then the Render lookup API. A complete saved review is copied into IndexedDB under the current player's library ID and reopened without initializing Stockfish. **Re-analyze** remains an explicit fresh engine run.

Only engine evaluations, principal variations, and move classifications are uploaded. Player IDs, usernames, PGNs, ratings, clocks, custom arrows, reports, puzzles, progress, and Lichess tokens are excluded by an allow-list on both client and server. Shared reviews are publicly queryable by their game key; they are not private account data. Clearing local data does not delete published reviews. If sharing is off, offline, or the service is unavailable, local reuse and local Stockfish analysis continue with an honest status message.

## Reports and training

**Report** filters by date, color, and time control. A report contains observed overview statistics, ACPL and result charts, phase/theme counts, ranked weakness groups with clickable evidence, opening repertoire, per-game summaries, and a training plan. Small groups are labelled **early signal** rather than presented as statistical proof.

Exports:

- **Markdown** — complete downloadable report;
- **JSON** — raw report data;
- **Save as PDF** — the browser's print dialog with a print-optimized stylesheet.

Reports are stored in IndexedDB and can be reopened from **Progress** while offline.

**Puzzles** has three honest sources:

1. **Personalized:** a significant player mistake with a different engine best move, a replayable legal line, and a tactical signal. Invalid or non-tactical lines are not offered as puzzles.
2. **Themed practice:** an on-demand real puzzle from Lichess' public `/api/puzzle/next` endpoint, filtered by the selected theme. No unverified puzzle bank is bundled.
3. **Daily:** the public `/api/puzzle/daily` endpoint, fetched only when requested.

The puzzle player validates moves, supports hints and solutions, auto-plays supplied opponent replies for multi-move puzzles, and uses SM-2-lite scheduling on this device.

## Storage, export, and offline use

| Storage | Contents |
| --- | --- |
| IndexedDB `players` | Profiles, ratings, sync timestamps |
| IndexedDB `games` | Normalized games, PGNs, moves, FENs, metadata |
| IndexedDB `analyses` | Per-position evals and per-move classifications |
| IndexedDB `reports` | Saved report objects |
| IndexedDB `weaknesses` | Per-report weakness evidence snapshots |
| IndexedDB `puzzles` | Personalized, daily, and themed puzzles |
| IndexedDB `puzzle_progress` | SM-2-lite scheduling and solve counts |
| `localStorage` | Settings, usernames/sync timestamps, active player, optional Lichess tokens |
| Render disk `/var/data/reviews` | Allow-listed completed shared reviews, keyed by a SHA-256 filename derived from the full review key |

**Settings → Download my data** exports all IndexedDB records (including weakness evidence) and settings except access tokens. **Choose JSON** merges a Postmortem backup by record ID and restores the local username/sync index. **Clear all local data** removes the workspace after confirmation.

A service worker caches the app shell and pinned engine assets after the first successful load. Chess.com/Lichess API responses are not cached by the service worker. Once imported and analyzed, your data remains available offline; fetching new games and loading new puzzles require a connection.

## Project layout

```text
index.html                 app shell and responsive/print styles
postmortem.html            generated self-contained shareable/raw HTML build
app.js                     UI, API clients, IndexedDB, Stockfish worker client, shared-review reuse
core.js                    pure parsing, scoring, reports, puzzles, PGN helpers
review.js                  canonical review identity, payload allow-list, safe adaptation
server.js                  Render/static HTTP server and persistent review API
render.yaml                Render web service and persistent-disk blueprint
board-assets.js            generated data-URL board and piece assets
assets/                    local wooden textures, Merida SVGs, and attribution
scripts/build-standalone.py optional reproducible standalone builder
sw.js                      offline app-shell cache (never caches review API responses)
vendor/                    pinned chess.js, Stockfish WASM, and licenses
tests/core.test.js         offline parsing/scoring/report/puzzle tests
tests/review.test.js       identity, privacy, and reuse regression tests
tests/server.test.js       HTTP API and restart-persistence tests
docs/ARCHITECTURE.md       data flow and analysis algorithm
docs/API_NOTES.md          endpoints, pagination, errors, and quirks
data/README.md            puzzle-source policy
```

## Verify it's real

- [ ] Enter a real Lichess username with games. The profile validates and games appear with their real opponents, dates, results, and PGNs.
- [ ] Reload. The same games remain in IndexedDB and are not duplicated.
- [ ] Import the same real game for a second username. Both player libraries retain their own record; the completed review reopens without another Stockfish run.
- [ ] On Render, publish a review, restart the service with the same disk, and verify a fresh browser/device can look it up. Confirm PGNs, usernames, clocks, reports, and tokens are absent from the stored payload.
- [ ] Enter an invalid username. A specific 404/network error appears; no game is created.
- [ ] Analyze a short game. The browser's Network panel shows the local Stockfish JS/WASM files, and Review shows engine-produced evals and principal variations.
- [ ] Stop an analysis. Its status becomes paused/partial and it is excluded from reports until resumed and completed.
- [ ] Generate a report. Every number and weakness links back to saved analyzed games; Markdown and JSON downloads open correctly.
- [ ] Save as PDF and choose **Save as PDF** in the browser print dialog.
- [ ] Export all data, clear the workspace, and import the backup. Players, games, analyses, reports, puzzles, and progress return; tokens do not.
- [ ] Go offline after the first load. The app shell and saved state still open; sync shows an honest offline/error state.
- [ ] In Review, use Previous/Next and Left/Right arrow keys; confirm the best arrow belongs to the visible ply.
- [ ] Draw a yellow arrow, reload, and confirm it is restored; clear it and confirm it stays cleared.
- [ ] Download raw HTML from Settings and open the downloaded standalone file directly in Chromium; test Stockfish initialization.
- [ ] Check a mobile viewport. The board, navigation, forms, and tables remain usable.

## Known limits

- Chess.com clock comments may be incomplete. Time-trouble groups appear only when per-move clock evidence exists.
- Lichess does not provide a complete public rating-history feed here. Current profile ratings are shown; rating trends are not fabricated.
- The parser targets standard chess. Unsupported variants or malformed records are skipped with a warning rather than guessed.
- Very large libraries are capped; use **Fetch more** and expect API throttling.
- Weakness groups below 10 occurrences or 15 games are labelled early signals. The default threshold is 3 for usable small-library feedback, not statistical proof.
- The optional Leela/LC0 backend is **not included**. The UI never labels an analysis as Leela.
- The themed puzzle source is the live public Lichess API rather than a bundled 100-puzzle dataset, avoiding unverified or license-unclear entries.

- Cross-device review reuse requires the Render service (or another HTTPS-compatible deployment of `server.js`) and a persistent disk. Static hosting and `file://` still provide local analysis, backups, and same-device reuse, but cannot discover another device's review without a configured service.
- Published reviews are public by game key. There is no account system or per-user deletion API; do not publish a game you do not want others to query.

## Pinned dependencies and licenses

- `chess.js` **1.4.0** — `vendor/chess.js`, MIT license in `vendor/CHESS.JS-LICENSE.txt`.
- `stockfish` **19.0.2**, `lite-single` browser build — `vendor/stockfish-19-lite-single.js` and `.wasm`, GPL-3.0 notices in `vendor/STOCKFISH-LICENSE.txt` and `vendor/STOCKFISH-README.md`. The UCI-reported label is **Stockfish 19 Lite WASM**.
- **Merida** pieces by Armando Hernandez Marroquin — unchanged SVGs in `assets/pieces/`, GPL-2-or-later; attribution and license are in `assets/README.md` and `vendor/MERIDA-GPL-2.txt`. The wooden textures are generated locally for this project.

To update a dependency, download the exact new pinned release, replace both engine JS/WASM files together, update this README and the engine label, and bump the service-worker cache version in `sw.js`. Run `npm test` and the browser verification checklist afterward.
