# Architecture

## Goals

Postmortem is a local-first application with an optional Render review-sharing service. The browser is both the public-API client and the Stockfish analysis runtime. Game records, PGNs, reports, puzzles, progress, and tokens remain in browser storage. The optional Node service stores only allow-listed completed engine reviews; it never performs analysis and has no account system or analytics pipeline.

```text
Chess.com / Lichess public APIs
              |
              v
       normalize + validate
              |
              v
          IndexedDB games
              |
              v
 Stockfish WASM Web Worker (one position search at a time)
              |
              v
 IndexedDB analyses -> reports + weakness evidence / puzzles / review
              |
              +-> optional Render completed-review store
                    (allow-listed engine evidence only; persistent disk)
```

## Modules

- `index.html`: semantic app shell, design system, responsive board styles, and print styles.
- `app.js`: rendering, event delegation, API clients, sync jobs, IndexedDB access, Stockfish UCI client, review and puzzle interactions.
- `core.js`: DOM-independent chess/data helpers, including visible-ply evaluation lookup and arrow validation. This file is directly unit-tested in Node.
- `review.js`: canonical initial-FEN/variant/main-line identity, strict payload allow-listing, and adaptation to a new player's game record.
- `server.js`: dependency-free Node HTTP server for the static app and the completed-review API. `ReviewStore` writes atomic JSON files under `DATA_DIR`.
- `render.yaml`: Render web-service blueprint with `/var/data` persistent-disk mount.
- `board-assets.js`: generated data URLs for the local wooden textures and Merida SVG pieces; no runtime image requests.
- `postmortem.html`: generated standalone/raw build. `scripts/build-standalone.py` bundles a classic script, embeds the worker source and WASM bytes, and instantiates the real engine directly inside its worker.
- `sw.js`: same-origin app-shell cache. Cross-origin API requests bypass it; the standalone build does not register it.
- `vendor/`: pinned chess.js ESM and single-threaded Stockfish browser WASM.

## Game normalization

Chess.com monthly records are parsed from their PGN. Lichess NDJSON records are replayed from UCI moves and an optional initial FEN. Both paths produce the same shape:

```js
{
  id, playerId, playerColor, opponent, result, resultForPlayer,
  date, url, pgn, initialFen, finalFen, moves,
  timeControl, speed, opening, eco, clocks
}
```

Every move retains `san`, `uci`, `before`, `after`, color, move number, and optional clock evidence. A malformed record is skipped with a visible warning; it is never replaced with a sample.

Chess.com and Lichess source IDs are not unique to one player's library. When another username imports the same source game, `prepareGamesForPlayer` gives that player a collision-safe library ID instead of overwriting the first player's record. Sync deduplication uses the source game key within each player library.

Review identity is deliberately different from library identity. `reviewKeyForGame` serializes the initial FEN, normalized variant, and every UCI move. Usernames, URLs, ratings, results, and import timestamps are excluded. This makes engine reuse independent of who imported the game; identical chess main lines intentionally share the same analysis, while any changed position or move produces a different key.

## Engine protocol

The app starts `vendor/stockfish-19-lite-single.js` as a classic Web Worker. The matching `.wasm` file sits beside it. The client speaks UCI:

```text
uci -> wait uciok
isready -> wait readyok
position fen <FEN>
go depth <configured depth>
wait bestmove
```

Only one search is active at a time. A game analysis searches each position once, including the final position. For move *i*:

```text
before = eval[i]       // side to move = player making move i
after  = eval[i + 1]   // side to move = opponent
afterForPlayer = -after.cp
rawCpLoss = max(0, before.cp + after.cp)
```

This avoids two searches per move while preserving the eval swing. Mate scores remain in `beforeCp`, `afterCp`, and `mate`; aggregate `cpLoss` is capped at 1,000. Terminal checkmate/draw positions use explicit terminal evals instead of asking Stockfish to search a position with no legal move.

The principal variation is replayed through chess.js before it is saved or shown as SAN. An invalid PV is truncated rather than displayed as a legal line. Review prefers the full saved PV and falls back to older four-ply records when necessary.

Tactic tiles distinguish a legal capture of the piece just moved, a capture in the saved engine continuation, and an opponent forced mate. Capture and mate sequences show their verified move order; legal-only captures are labelled as not engine-backed, and missing or truncated lines remain explicitly partial or unavailable instead of being presented as invented tactics.

## Review positions and annotations

`analysis.evals[ply]` describes the position currently displayed at `ply`; `analysis.moves[ply]` is the fallback for older records without a separate eval array. Review therefore shows the recommendation for the visible position rather than the recommendation for the preceding move. Left/Right keys and Previous/Next buttons use the same bounded ply setter.

User-drawn arrows are stored as `game.customArrows[ply]` for normal positions and `game.customArrows["try:<FEN>"]` for positions reached in Try-it mode, with square validation, deduplication, and a 12-arrow limit. Before the first Try-it move, the board is still the base ply position and reuses that ply's arrows. They are yellow and separate from the blue engine arrow. Because they live on the normalized game record, IndexedDB backups and imports include them automatically. Sounds are generated with Web Audio only after a user interaction and can be disabled.

## Standalone and raw HTML

The modular site uses ES modules and needs HTTP. The optional builder creates an IIFE bundle, replaces the Stockfish worker URL with a Blob URL, embeds the pinned worker source and WASM bytes, and inlines all application/artwork data. For standalone use, the builder patches only the worker’s WASM instantiation hook to use the embedded bytes directly instead of fetching a second blob URL; UCI analysis and the pinned engine remain real. It refuses to ship unresolved worker URLs or external script/stylesheet references. `file://` storage and CORS behavior vary by browser; static HTTP hosting is recommended for consistent API imports. The raw download button fetches this generated file over HTTP, or downloads a clean local standalone copy when already opened through `file://` (dynamic game panels are cleared first).

## Shared completed reviews

`reviewRecordForAnalysis` accepts only a complete local analysis and passes it through `validateSharedReviewPayload`. The allow-list retains engine/depth/timestamps, move evidence, and position evaluations. It drops `gameId`, `playerId`, usernames, PGN, clocks, custom arrows, reports, puzzles, tokens, and unknown fields. The server applies the same validation again before writing.

The browser sends `POST /api/reviews/lookup` with canonical keys in batches of at most 500 (larger imports are split into multiple requests) and `PUT /api/reviews` with one completed payload. `ReviewStore` hashes the full key with SHA-256 for the filename, writes a temporary file, and atomically renames it. A lookup verifies the stored key before returning it. The Render disk must persist across restarts; the blueprint uses the paid Starter plan because Render disks require a paid web-service plan. The local default is a temporary directory for development/tests.

On import, startup, player switch, Review open, and recent-analysis selection, the app links matching local analyses and fetches missing shared copies. `adaptReviewForGame` verifies the key, every move, and every supplied eval FEN before saving. Current game moves supply import-specific metadata such as clocks; only engine-derived fields come from the saved review. Reused records receive the current `gameId` and `playerId`, so existing reports, puzzles, exports, and Review rendering continue to work. Analysis startup awaits an in-flight lookup before deciding whether to initialize Stockfish. Explicit **Re-analyze** bypasses reuse.

## Jobs and persistence

Sync and analysis jobs are in-memory controllers with persisted results. Every few positions, the analysis object is written to IndexedDB. Stop saves a `paused` status. Reloading can resume from saved position evals when engine and depth match. A paused/error/analyzing record is not considered complete by reports or puzzle generation.

Only one engine job runs at once. This prevents UCI commands from different games interleaving on the same worker. Completed analyses are written locally before the optional publish request; a sharing failure never discards the local result. Older complete analyses can be published explicitly from Settings.

## Reports and evidence

`buildReport` filters normalized games, selects complete analyses, and computes player-move ACPL, result splits, trends, openings, and per-game key moments. `buildWeaknesses` groups only observed inaccuracies, mistakes, blunders, and missed wins by phase, color, theme, opening, and available clock band.

Each weakness retains evidence objects containing game ID, move index, FEN, SAN, move number, opponent, date, and source URL. The default threshold of three produces explicitly labelled early signals; it is not a statistical significance claim. Generating a report also stores its weakness records in the IndexedDB `weaknesses` store, keyed by report and group, so the evidence is included in backups.

## Puzzle validation

A personalized puzzle is created only when:

1. the analysis is complete;
2. the move belongs to the imported player;
3. it is a mistake/blunder or missed win;
4. the engine's best move differs from the played move;
5. the supplied PV can be replayed legally from the saved FEN; and
6. a tactical signal exists (capture/check/mate/promotion or a heuristic theme).

Daily and themed puzzles come from Lichess responses. If an older response omits FEN, the app reconstructs a source-PGN prefix only when the complete supplied solution is legal. Otherwise it shows a specific error instead of a board.

## Privacy and offline behavior

Chess.com/Lichess API calls go directly from the browser. Settings, a validated username/sync-timestamp index, active player, and access tokens live in localStorage; full player/game/analysis records live in IndexedDB. Access tokens are excluded from exports. If sharing is enabled, only the allow-listed completed review payload is sent to the configured Render origin. Shared reviews are publicly queryable by game key; PGNs, player identities, clocks, reports, puzzles, progress, and tokens are not uploaded. Clearing local data does not delete published reviews.

The service worker caches static assets, never `/api/` responses or private records. Offline mode retains local games and analyses; cross-device discovery requires connectivity and the review service. Static hosting and standalone `file://` remain useful for local-first use, with an HTTPS service URL required for cross-device sharing.
