# Postmortem

**Know your game. Own your weaknesses.**

Postmortem is a free, local-first chess coach. It imports your real games from Chess.com and Lichess, analyzes them with Stockfish WASM in your browser, and turns the saved evidence into reviews, reports, and training puzzles. There are no accounts, analytics, payments, sample games, or hardcoded statistics.

## Quick start

The core app has no build step and no npm dependencies to install.

```bash
python3 -m http.server 8000 --bind 0.0.0.0
```

Open `http://localhost:8000`. Use a static HTTP host such as GitHub Pages for sharing. Do **not** open the modular `index.html` through `file://`: ES modules, Web Workers, and WASM need an HTTP origin. The single-threaded Stockfish build does not require COOP/COEP cross-origin isolation headers.

```bash
npm test                 # pure parsing, scoring, report, and puzzle tests
npm start                # same static server as above
```

## Share as one HTML file

**`postmortem.html` is the shareable single-file build.** It contains the app, chess.js, the Stockfish worker, and the real Stockfish WASM binary; no sidecar JavaScript or WASM files are needed. Download or share that one file and open it in Chromium. It was tested both over HTTP and directly through `file://`.

For the most consistent storage and API behavior across browsers, host `postmortem.html` on any static HTTP host. Browser `file://` origin policies can vary, and live Chess.com/Lichess requests still require internet access and may be subject to CORS. The standalone file does not register a service worker; keep a local copy for offline use. The modular `index.html` + `sw.js` version provides service-worker offline reloading when hosted over HTTP.

To regenerate the standalone file after changing the source:

```bash
python3 scripts/build-standalone.py
```

The optional build script uses Node/npm/npx and pinned esbuild `0.25.0`; the normal app itself still has no build step.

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

Review mode includes a touch-friendly board, move list, eval bar/graph, best-move arrow, key-moment sidebar, try-it mode, and annotated PGN export. Partial, paused, failed, and complete analyses are visibly different; only complete analyses feed reports and generated puzzles.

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

**Settings → Download my data** exports all IndexedDB records (including weakness evidence) and settings except access tokens. **Choose JSON** merges a Postmortem backup by record ID and restores the local username/sync index. **Clear all local data** removes the workspace after confirmation.

A service worker caches the app shell and pinned engine assets after the first successful load. Chess.com/Lichess API responses are not cached by the service worker. Once imported and analyzed, your data remains available offline; fetching new games and loading new puzzles require a connection.

## Project layout

```text
index.html                 modular app shell and responsive/print styles
postmortem.html            self-contained shareable build (app + real engine)
app.js                     UI, API clients, IndexedDB, Stockfish worker client
core.js                    pure parsing, scoring, reports, puzzles, PGN helpers
scripts/build-standalone.py optional single-file build script
sw.js                      offline app-shell cache for the modular app
vendor/                    pinned chess.js and Stockfish WASM + licenses
tests/core.test.js         offline unit tests
docs/ARCHITECTURE.md       data flow and analysis algorithm
docs/API_NOTES.md          endpoints, pagination, errors, and quirks
data/README.md            puzzle-source policy
```

## Verify it's real

- [ ] Enter a real Lichess username with games. The profile validates and games appear with their real opponents, dates, results, and PGNs.
- [ ] Reload. The same games remain in IndexedDB and are not duplicated.
- [ ] Enter an invalid username. A specific 404/network error appears; no game is created.
- [ ] Analyze a short game. The browser's Network panel shows the local Stockfish JS/WASM files, and Review shows engine-produced evals and principal variations.
- [ ] Stop an analysis. Its status becomes paused/partial and it is excluded from reports until resumed and completed.
- [ ] Generate a report. Every number and weakness links back to saved analyzed games; Markdown and JSON downloads open correctly.
- [ ] Save as PDF and choose **Save as PDF** in the browser print dialog.
- [ ] Export all data, clear the workspace, and import the backup. Players, games, analyses, reports, puzzles, and progress return; tokens do not.
- [ ] Go offline after the first load. The app shell and saved state still open; sync shows an honest offline/error state.
- [ ] Check a mobile viewport. The board, navigation, forms, and tables remain usable.

## Known limits

- Chess.com clock comments may be incomplete. Time-trouble groups appear only when per-move clock evidence exists.
- Lichess does not provide a complete public rating-history feed here. Current profile ratings are shown; rating trends are not fabricated.
- The parser targets standard chess. Unsupported variants or malformed records are skipped with a warning rather than guessed.
- Very large libraries are capped; use **Fetch more** and expect API throttling.
- Weakness groups below 10 occurrences or 15 games are labelled early signals. The default threshold is 3 for usable small-library feedback, not statistical proof.
- The optional Leela/LC0 backend is **not included**. The UI never labels an analysis as Leela.
- The themed puzzle source is the live public Lichess API rather than a bundled 100-puzzle dataset, avoiding unverified or license-unclear entries.

## Pinned dependencies and licenses

- `chess.js` **1.4.0** — `vendor/chess.js`, MIT license in `vendor/CHESS.JS-LICENSE.txt`.
- `stockfish` **19.0.2**, `lite-single` browser build — `vendor/stockfish-19-lite-single.js` and `.wasm`, GPL-3.0 notices in `vendor/STOCKFISH-LICENSE.txt` and `vendor/STOCKFISH-README.md`. The UCI-reported label is **Stockfish 19 Lite WASM**.

To update a dependency, download the exact new pinned release, replace both engine JS/WASM files together, update this README and the engine label, and bump the service-worker cache version in `sw.js`. Run `npm test` and the browser verification checklist afterward.
