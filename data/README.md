# Puzzle data policy

Postmortem does not bundle unverified puzzle FENs or invented solutions.

Personalized puzzles are derived from completed engine analyses and validated by replaying the engine line with chess.js. Daily and themed puzzles are fetched from Lichess' public API on demand. This avoids shipping a large, license-unclear database dump while keeping every displayed puzzle tied to a real source.

If you add a bundled bank later, record its source URL, license, FEN, UCI solution, themes, and rating in a JSON file and add validation tests before enabling it in the UI.
