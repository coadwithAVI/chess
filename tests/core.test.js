import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../vendor/chess.js';
import {
  cpToWinPercent, classifyMove, parsePgn, normalizeLichessGame, gameFromPgn,
  buildReport, buildWeaknesses, schedulePuzzle, parseLichessPuzzlePayload,
  annotatePgn, analysisAcpl, timeControlLabel, timeControlSeconds, detectTacticalThemes, generatePuzzles,
  reviewEvalAtPly, normalizeReviewArrows, gameReviewMetrics, estimateGameRating,
} from '../core.js';

const PGN = `[Event "Test"]\n[White "Alice"]\n[Black "Bob"]\n[Result "1-0"]\n[ECO "C20"]\n[Opening "King's Pawn Game"]\n\n1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0`;

test('PGN parser retains legal moves and before/after FENs', () => {
  const parsed = parsePgn(PGN);
  assert.equal(parsed.moves.length, 7);
  assert.equal(parsed.moves[0].san, 'e4');
  assert.equal(parsed.moves[0].uci, 'e2e4');
  assert.equal(parsed.moves.at(-1).san, 'Qxf7#');
  const replay = new Chess(parsed.initialFen);
  for (const move of parsed.moves) {
    assert.equal(replay.fen(), move.before);
    replay.move({ from: move.from, to: move.to, promotion: move.promotion || undefined });
    assert.equal(replay.fen(), move.after);
  }
  assert.equal(replay.isCheckmate(), true);
});

test('Chess.com clock comments become per-move clock evidence', () => {
  const parsed = parsePgn('[White "Alice"]\n[Black "Bob"]\n[Result "*"]\n\n1. e4 {[%clk 0:05:00]} e5 {[%clk 0:04:59]} *');
  assert.equal(parsed.moves[0].clockRemaining, 300);
  assert.equal(parsed.moves[1].clockRemaining, 299);
});

test('Lichess NDJSON game normalization uses real metadata and result', () => {
  const game = normalizeLichessGame({
    id: 'abc123', createdAt: 1700000000000, speed: 'blitz', rated: true,
    players: { white: { user: { name: 'Alice' }, rating: 1500 }, black: { user: { name: 'Bob' }, rating: 1400 } },
    winner: 'white', status: 'mate', moves: 'e2e4 e7e5', opening: { name: 'Open Game', eco: 'C20' },
  }, 'alice');
  assert.equal(game.id, 'lichess:abc123');
  assert.equal(game.playerColor, 'w');
  assert.equal(game.resultForPlayer, 'win');
  assert.equal(game.moves.length, 2);
  assert.equal(game.opening, 'Open Game');
  assert.match(game.pgn, /1\. e4 e5/);
});

test('Lichess clock arrays and draw statuses are normalized without guessing', () => {
  const game = normalizeLichessGame({
    id: 'clock1', createdAt: 1700000000000, speed: 'blitz', status: 'threefoldRepetition',
    players: { white: { user: { name: 'Alice' } }, black: { user: { name: 'Bob' } } },
    moves: 'e2e4 e7e5', clock: { initial: 300000, increment: 0 }, clocks: [299900, 299800],
  }, 'alice');
  assert.equal(game.resultForPlayer, 'draw');
  assert.equal(game.moves[0].clockRemaining, 2999);
  assert.equal(game.moves[1].clockRemaining, 2998);
});

test('time controls use the public speed bands and PGN increment syntax', () => {
  assert.equal(timeControlLabel(60), 'Bullet');
  assert.equal(timeControlLabel(300), 'Blitz');
  assert.equal(timeControlLabel(600), 'Rapid');
  assert.equal(timeControlLabel(3600), 'Classical');
  assert.equal(timeControlSeconds('300+0'), 300);
  assert.equal(timeControlSeconds('1/86400'), 86400);
});

test('win percentage curve is centered and bounded', () => {
  assert.equal(cpToWinPercent(0), 50);
  assert.ok(cpToWinPercent(100) > 50);
  assert.ok(cpToWinPercent(-100) < 50);
  assert.equal(cpToWinPercent(1000000), 100);
  assert.equal(cpToWinPercent(-1000000), 0);
});

test('classification thresholds and mate-loss cap are deterministic', () => {
  assert.equal(classifyMove({ cpLoss: 10, ply: 30 }).classification, 'Excellent');
  assert.equal(classifyMove({ cpLoss: 60, ply: 30 }).classification, 'Inaccuracy');
  assert.equal(classifyMove({ cpLoss: 250, ply: 30 }).classification, 'Mistake');
  assert.equal(classifyMove({ cpLoss: 600, ply: 30 }).classification, 'Blunder');
  assert.equal(classifyMove({ cpLoss: 99934, ply: 30 }).cpLoss, 1000);
  assert.equal(classifyMove({ cpLoss: 0, playedUci: 'e2e4', bestUci: 'e2e4' }).classification, 'Best');
});

function analyzedGame() {
  const game = gameFromPgn(PGN, 'Alice', 'pgn');
  const parsed = parsePgn(PGN);
  const moves = parsed.moves.map((move, index) => ({
    ...move, cpLoss: index === 4 ? 600 : 0, classification: index === 4 ? 'Blunder' : 'Best',
    themes: index === 4 ? ['hanging piece'] : [], phase: index < 4 ? 'opening' : 'middlegame',
    beforeCp: index === 4 ? 0 : 20, afterCp: index === 4 ? 600 : -20,
  }));
  return { game, analysis: { gameId: game.id, status: 'complete', engine: 'Stockfish test', moves, evals: [] } };
}

test('reports use analyzed records and attach evidence', () => {
  const { game, analysis } = analyzedGame();
  const report = buildReport([game], { [game.id]: analysis }, { playerId: game.playerId, weaknessThreshold: 1 });
  assert.equal(report.overview.gamesAnalyzed, 1);
  assert.equal(report.overview.acpl, 600 / 4); // four white moves, including the blunder
  assert.equal(report.weaknesses.length > 0, true);
  assert.equal(report.weaknesses[0].evidence[0].gameId, game.id);
  assert.equal(report.perGame[0].keyMoment.san, 'Qh5');
  assert.equal(analysisAcpl(analysis, 'w'), 150);
});

test('unknown player color cannot produce two-sided personal statistics', () => {
  const { game, analysis } = analyzedGame();
  game.playerColor = null;
  assert.equal(analysisAcpl(analysis, null), null);
  assert.equal(buildReport([game], { [game.id]: analysis }).overview.gamesAnalyzed, 0);
});

test('paused analysis is not treated as a complete report', () => {
  const { game, analysis } = analyzedGame();
  analysis.status = 'paused';
  const report = buildReport([game], { [game.id]: analysis });
  assert.equal(report.overview.gamesAnalyzed, 0);
});

test('weakness grouping requires the configured evidence threshold', () => {
  const { game, analysis } = analyzedGame();
  const analyses = { [game.id]: analysis };
  assert.equal(buildWeaknesses([game], analyses, { threshold: 2 }).length, 0);
  assert.equal(buildWeaknesses([game], analyses, { threshold: 1 }).length > 0, true);
});

test('SM-2-lite schedules a solve and a failed review honestly', () => {
  const solved = schedulePuzzle({ ease: 2.5, interval: 1 }, true, 1000);
  assert.equal(solved.correct, 1);
  assert.ok(solved.due > 1000);
  const failed = schedulePuzzle(solved, false, 2000);
  assert.equal(failed.interval, 0);
  assert.equal(failed.correct, 1);
  assert.equal(failed.reviews, 2);
});

test('a validated mate blunder produces a personalized tactical puzzle', () => {
  const parsed = parsePgn(PGN);
  const move = parsed.moves[5];
  const themes = detectTacticalThemes({ beforeFen: move.before, afterFen: move.after, playedMove: move, bestMove: { uci: 'g7g6', from: 'g7', to: 'g6' }, beforeEval: { cp: 34, mate: null }, afterEval: { cp: 99900, mate: 1 }, bestSan: 'g6', playedSan: 'Nf6' });
  assert.ok(themes.includes('missed mate'));
  const game = gameFromPgn(PGN, 'Alice', 'pgn'); game.playerColor = 'b'; game.playerRating = 1500;
  const analyzedMove = { ...move, classification: 'Blunder', cpLoss: 1000, themes, bestMove: 'g7g6', bestSan: 'g6', bestLineUci: ['g7g6', 'h5d1'] };
  const puzzles = generatePuzzles([game], { [game.id]: { status: 'complete', moves: [analyzedMove] } });
  assert.equal(puzzles.length, 1);
  assert.equal(puzzles[0].solution[0], 'g7g6');
  assert.equal(puzzles[0].theme, themes[0]);
  assert.equal(puzzles[0].rating, 1500);
  assert.equal(game.url, null);
  const unratedPuzzles = generatePuzzles([{ ...game, playerRating: null }], { [game.id]: { status: 'complete', moves: [analyzedMove] } });
  assert.equal(unratedPuzzles[0].rating, null);
  const otherPlayerPuzzles = generatePuzzles([{ ...game, playerId: 'lichess:other' }], { [game.id]: { status: 'complete', moves: [analyzedMove] } });
  assert.notEqual(otherPlayerPuzzles[0].id, puzzles[0].id);
});

test('daily puzzle payload validates FEN and solution', () => {
  const puzzle = parseLichessPuzzlePayload({ puzzle: {
    id: 'mate1', fen: '7k/5Q2/6K1/8/8/8/8/8 w - - 0 1', solution: ['f7f8'], themes: ['mateIn1'], rating: 1500,
  }, game: { id: 'game1' } });
  assert.equal(puzzle.fen.includes(' w '), true);
  assert.deepEqual(puzzle.solution, ['f7f8']);
  assert.equal(puzzle.solutionSan[0], 'Qf8#');
  assert.equal(puzzle.gameUrl, 'https://lichess.org/game1');
});

test('daily puzzle can reconstruct FEN from source movetext when API omits it', () => {
  const puzzle = parseLichessPuzzlePayload({ game: { id: 'game1', pgn: 'e4 e5' }, puzzle: { id: 'p1', initialPly: 1, solution: ['g1f3'], themes: ['development'] } });
  assert.equal(puzzle.solutionSan[0], 'Nf3');
  assert.equal(new Chess(puzzle.fen).turn(), 'w');
});

test('daily puzzle reconstruction preserves a zero initialPly', () => {
  const puzzle = parseLichessPuzzlePayload({ game: { id: 'game1', pgn: 'e4 e5 Nf3' }, puzzle: { id: 'p0', initialPly: 0, solution: ['e7e5'], themes: ['development'] } });
  const chess = new Chess(puzzle.fen);
  assert.equal(chess.turn(), 'b');
  assert.equal(puzzle.fen, parsePgn('e4').moves[0].after);
});

test('mate signs classify a missed forced win without punishing a successful mate', () => {
  const missed = classifyMove({ beforeCp: 0, afterForPlayer: -99000, beforeMate: 3, afterMate: 2, cpLoss: 0, ply: 30 });
  assert.equal(missed.missedWin, true);
  assert.equal(missed.classification, 'Blunder');
  const mateDelivered = classifyMove({ beforeCp: 0, afterForPlayer: 99000, beforeMate: 3, afterMate: -2, cpLoss: 0, ply: 30 });
  assert.equal(mateDelivered.missedWin, false);
  assert.notEqual(mateDelivered.classification, 'Blunder');
});

test('annotated PGN remains parseable by chess.js', () => {
  const { game, analysis } = analyzedGame();
  const annotated = annotatePgn(game, analysis);
  assert.doesNotThrow(() => parsePgn(annotated));
  assert.match(annotated, /Postmortem: Blunder/);
});

test('Review reads the evaluation for the visible position, not the previous move', () => {
  const analysis = {
    evals: [{ cp: 20, bestMove: 'e2e4' }, { cp: -30, bestMove: 'e7e5' }, { cp: 40, bestMove: 'g1f3' }],
    moves: [{ bestMove: 'e2e4' }, { bestMove: 'e7e5' }],
  };
  assert.equal(reviewEvalAtPly(analysis, 0).bestMove, 'e2e4');
  assert.equal(reviewEvalAtPly(analysis, 1).bestMove, 'e7e5');
  assert.equal(reviewEvalAtPly(analysis, 2).bestMove, 'g1f3');
  assert.equal(reviewEvalAtPly(analysis, 3), null);
  assert.equal(reviewEvalAtPly({ moves: [{ bestMove: 'd2d4' }, { bestMove: 'd7d5' }] }, 1).bestMove, 'd7d5');
});

test('custom Review arrows are square-safe, deduplicated, and bounded', () => {
  assert.deepEqual(normalizeReviewArrows([
    { from: 'e2', to: 'e4' }, { from: 'e2', to: 'e4' },
    { from: 'bad', to: 'e4' }, { from: 'e2', to: 'e2' }, null,
  ]), [{ from: 'e2', to: 'e4' }]);
  const squares = 'abcdefgh'.split('').flatMap((file) => '12345678'.split('').map((rank) => `${file}${rank}`));
  const arrows = squares.flatMap((from, index) => squares.slice(index + 1).map((to) => ({ from, to }))).slice(0, 20);
  assert.equal(normalizeReviewArrows(arrows).length, 12);
  assert.deepEqual(normalizeReviewArrows(null), []);
});

test('Review accuracy and rating estimates use only the imported player moves', () => {
  const analysis = {
    moves: [
      { color: 'w', cpLoss: 0, classification: 'Best' },
      { color: 'b', cpLoss: 900, classification: 'Blunder' },
      { color: 'w', cpLoss: 100, classification: 'Inaccuracy' },
    ],
  };
  const metrics = gameReviewMetrics(analysis, { playerColor: 'w', playerRating: 1500 });
  assert.equal(metrics.acpl, 50);
  assert.equal(metrics.accuracy, 80);
  assert.equal(metrics.estimatedElo, 1741);
  assert.equal(metrics.playerMoves, 2);
  assert.deepEqual(metrics.classificationCounts, { Best: 1, Inaccuracy: 1 });
});

test('rating estimates are bounded and stay unavailable without a rating anchor', () => {
  assert.equal(estimateGameRating(50, 1500), 1500);
  assert.equal(estimateGameRating(20, 1500), 1259);
  assert.equal(estimateGameRating(100, 1500), 2012);
  assert.equal(estimateGameRating(80, null), null);
  assert.equal(estimateGameRating(null, 1500), null);
  const noAnalysis = gameReviewMetrics(null, { playerColor: 'w', playerRating: 1500 });
  assert.equal(noAnalysis.accuracy, null);
  assert.equal(noAnalysis.estimatedElo, null);
  const metrics = gameReviewMetrics({ moves: [{ color: 'w', cpLoss: 0 }] }, { playerColor: 'w' });
  assert.equal(metrics.accuracy, 100);
  assert.equal(metrics.estimatedElo, null);
});
