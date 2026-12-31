# API notes

All endpoints are called directly by the browser. No API key is required for public profiles/games/daily puzzles. A Lichess personal access token is optional and is sent only to Lichess.

## Chess.com

### Profile

```http
GET https://api.chess.com/pub/player/{username}
```

Used to validate the username and read public profile metadata.

### Stats

```http
GET https://api.chess.com/pub/player/{username}/stats
```

Ratings and records are read from `chess_bullet`, `chess_blitz`, `chess_rapid`, and `chess_daily`. A stats failure is recorded as a warning; the profile can still be connected and game imports can continue.

### Archives

```http
GET https://api.chess.com/pub/player/{username}/games/archives
```

Response: `{ "archives": [".../games/YYYY/MM", ...] }`. The client sorts newest first and applies `maxMonths`.

### Monthly games

```http
GET https://api.chess.com/pub/player/{username}/games/{YYYY}/{MM}
```

Response: `{ "games": [{ "pgn", "white", "black", "time_control", "end_time", "url", ... }] }`.

The client throttles requests to approximately one per second, including the archive-index-to-first-month transition. It honors 429 with a specific retry message. Newest-first incremental sync stops at a fully stored month; **Fetch more** deliberately continues through stored months to reach older history.

Clock comments such as `[%clk 0:05:00]` are read when present. Missing clock data is never inferred.

## Lichess

### Profile

```http
GET https://lichess.org/api/user/{username}
```

Current ratings are read from `perfs`. Game counts come from `count.game` when available.

### Games

```http
GET https://lichess.org/api/games/user/{username}
    ?max=200
    &moves=true
    &clocks=true
    &evals=true
    &opening=true
    &tags=true
    &since=<optional unix ms>
    &until=<optional unix ms>
```

The client requests `Accept: application/x-ndjson` and also accepts a JSON array for compatibility. Initial sync pages newest first using `until = oldestCreatedAt - 1`. Incremental sync uses `since = lastSync - 60s` to avoid a boundary gap. Existing IDs are skipped on write.

Optional token header:

```http
Authorization: Bearer <token>
```

The token is never included in backups. Rate limiting and `Retry-After` failures are shown honestly. Unsupported variants/malformed records are skipped with a count and first error rather than silently invented.

## Daily and themed puzzles

```http
GET https://lichess.org/api/puzzle/daily
GET https://lichess.org/api/puzzle/next?theme={theme}&difficulty=normal
```

Both are fetched only on user action. The parser accepts `puzzle.fen` when supplied. Older `PuzzleAndGame` responses may omit FEN and instead include `game.pgn` plus `initialPly`; the app reconstructs a prefix only if the entire supplied UCI solution is legal. If reconstruction fails, it reports the API-shape problem.

Themed practice is an on-demand public API source, not a bundled or fabricated puzzle bank. The API may require authentication for a particular request; that failure is surfaced rather than hidden.

## Render completed-review API

The optional `server.js` service serves the modular app and these same-origin endpoints. It requires no API key or account. CORS is enabled for public, credential-free requests so a static GitHub Pages deployment can use an HTTPS Render origin.

### Health

```http
GET /api/health
```

Returns `{ "ok": true, "service": "postmortem-review-store" }` for the Render health check.

### Batch lookup

```http
POST /api/reviews/lookup
Content-Type: application/json

{ "keys": ["postmortem-review-v1:..."] }
```

Accepts 1–500 canonical keys and returns `{ "reviews": [...] }`; missing keys are omitted. The browser splits larger library lookups into multiple requests of at most 500 keys. Requests are serialized and gently throttled by the browser. The server also applies a per-IP request limit and returns `429` with `Retry-After` when needed.

### Publish a completed review

```http
PUT /api/reviews
Content-Type: application/json

{
  "key": "postmortem-review-v1:...",
  "review": {
    "engine": "Stockfish 19 Lite WASM",
    "depth": 10,
    "completedAt": "...",
    "moves": [],
    "evals": []
  }
}
```

Only complete, validated review payloads are accepted. The server allow-lists fields again, so client-supplied `playerId`, `username`, `pgn`, clocks, reports, tokens, and unknown properties are discarded. `POST /api/reviews` is accepted as an alias for `PUT`.

`ReviewStore` stores each record below `DATA_DIR/reviews` using a SHA-256 hash of the full key as its filename. Writes use a temporary file and atomic rename. Render must mount a persistent disk at `/var/data` (configured in `render.yaml`) for reviews to survive restarts. The default local data directory is under the system temporary directory and is intended for development/tests, not durable deployment.

## Error handling

- **404:** check the username/resource; no player or game is created.
- **403:** profile may be private or token permission may be insufficient.
- **429:** rate limit reached; retry after the indicated delay.
- **Network/CORS:** a specific host/connection message is shown with retry.
- **Storage quota:** export/clear guidance is shown; no success is claimed for an unsaved write.
- **Offline:** saved state remains available; new fetches and puzzles require connectivity.
- **Review service unavailable/404:** the UI reports that shared lookup/publish failed; local analyses and same-device reuse remain available. Configure the Render URL in Settings for static or standalone hosting.

## Verification note

The repository's automated tests are offline and use controlled fixtures. Live API availability depends on the user's network and CORS environment. The manual checklist in README.md is the authoritative live verification procedure.
