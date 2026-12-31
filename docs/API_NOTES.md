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

## Error handling

- **404:** check the username/resource; no player or game is created.
- **403:** profile may be private or token permission may be insufficient.
- **429:** rate limit reached; retry after the indicated delay.
- **Network/CORS:** a specific host/connection message is shown with retry.
- **Storage quota:** export/clear guidance is shown; no success is claimed for an unsaved write.
- **Offline:** saved state remains available; new fetches and puzzles require connectivity.

## Verification note

The repository's automated tests are offline and use controlled fixtures. Live API availability depends on the user's network and CORS environment. The manual checklist in README.md is the authoritative live verification procedure.
