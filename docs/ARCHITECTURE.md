# Architecture

## Goals

Postmortem is a static, local-first application. The browser is both the API client and the analysis runtime. There is no Postmortem backend, account system, analytics pipeline, or remote game database.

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
```

## Modules

- `index.html`: semantic app shell, design system, responsive board styles, and print styles.
- `app.js`: rendering, event delegation, API clients, sync jobs, IndexedDB access, Stockfish UCI client, review and puzzle interactions.
- `core.js`: DOM-independent chess/data helpers, including visible-ply evaluation lookup and arrow validation. This file is directly unit-tested in Node.
- `board-assets.js`: generated data URLs for the local wooden textures and Merida SVG pieces; no runtime image requests.
- `postmortem.html`: generated standalone/raw build. `scripts/build-standalone.py` bundles a classic script and embeds the worker and WASM as Blob URLs.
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

The principal variation is replayed through chess.js before it is saved or shown as SAN. An invalid PV is truncated rather than displayed as a legal line.

## Review positions and annotations

`analysis.evals[ply]` describes the position currently displayed at `ply`; `analysis.moves[ply]` is the fallback for older records without a separate eval array. Review therefore shows the recommendation for the visible position rather than the recommendation for the preceding move. Left/Right keys and Previous/Next buttons use the same bounded ply setter.

User-drawn arrows are stored as `game.customArrows[ply]`, with square validation, deduplication, and a 12-arrow limit. They are yellow and separate from the blue engine arrow. Because they live on the normalized game record, IndexedDB backups and imports include them automatically. Sounds are generated with Web Audio only after a user interaction and can be disabled.

## Standalone and raw HTML

The modular site uses ES modules and needs HTTP. The optional builder creates an IIFE bundle, replaces the Stockfish worker URL with a Blob URL, embeds the pinned worker source and WASM bytes, and inlines all application/artwork data. It refuses to ship unresolved worker URLs or external script/stylesheet references. `file://` storage and CORS behavior vary by browser; static HTTP hosting is recommended for consistent API imports. The raw download button fetches this generated file over HTTP, or downloads a clean local standalone copy when already opened through `file://` (dynamic game panels are cleared first).

## Jobs and persistence

Sync and analysis jobs are in-memory controllers with persisted results. Every few positions, the analysis object is written to IndexedDB. Stop saves a `paused` status. Reloading can resume from saved position evals when engine and depth match. A paused/error/analyzing record is not considered complete by reports or puzzle generation.

Only one engine job runs at once. This prevents UCI commands from different games interleaving on the same worker.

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

API calls go directly from the browser to Chess.com/Lichess. No game data is sent to another Postmortem service. Settings, a validated username/sync-timestamp index, active player, and access tokens live in localStorage; full player/game/analysis records live in IndexedDB. Access tokens are excluded from exports. The service worker caches static assets, not API responses or private records.
