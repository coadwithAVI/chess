import test from 'node:test';
import assert from 'node:assert/strict';
import { gameFromPgn, parsePgn } from '../core.js';
import {
  reviewKeyForGame, reviewRecordForAnalysis, adaptReviewForGame,
  validateSharedReviewPayload, isCompleteAnalysis,
} from '../review.js';

const PGN = `[Event "Test"]\n[White "Alice"]\n[Black "Bob"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 1-0`;

function analysisFor(game) {
  const parsed = parsePgn(game.pgn);
  const moves = parsed.moves.map((move, index) => ({
    ...move,
    phase: 'opening', beforeCp: 20, afterCp: -20, afterForPlayer: 20, rawCpLoss: 0,
    cpLoss: 0, classification: 'Best', missedWin: false, themes: [],
    bestMove: move.uci, bestUci: move.uci, bestSan: move.san,
    bestLine: [move.san], bestLineUci: [move.uci], winBefore: 50, winAfter: 50,
    engine: 'Stockfish test', depth: 10,
  }));
  const evals = parsed.moves.map((move, index) => ({
    fen: move.before, cp: 20, mate: null, bestMove: move.uci, pv: [move.uci],
    depth: 10, nodes: 100 + index, time: 1, terminal: null,
  }));
  evals.push({ fen: parsed.finalFen, cp: -20, mate: null, bestMove: '', pv: [], depth: 10, nodes: 200, time: 1, terminal: null });
  return {
    gameId: game.id, playerId: game.playerId, engine: 'Stockfish test', depth: 10,
    status: 'complete', completedAt: '2026-01-01T00:00:00.000Z', moves, evals,
  };
}

test('review identity ignores usernames and import URLs but includes the complete main line', () => {
  const alice = gameFromPgn(PGN, 'Alice', 'pgn');
  const bob = gameFromPgn(PGN.replace('[White "Alice"]', '[White "Bob"]').replace('[Black "Bob"]', '[Black "Alice"]'), 'Bob', 'pgn');
  bob.url = 'https://www.chess.com/game/live/12345?foo=bar';
  alice.url = 'http://chess.com/game/live/12345#other';
  assert.equal(reviewKeyForGame(alice), reviewKeyForGame(bob));
  const different = gameFromPgn(PGN.replace('2. Nf3', '2. Nc3'), 'Alice', 'pgn');
  assert.notEqual(reviewKeyForGame(alice), reviewKeyForGame(different));
  assert.equal(reviewKeyForGame({ ...alice, initialFen: '8/8/8/8/8/8/8/8 w - - 0 1' }) === reviewKeyForGame(alice), false);
});

test('shared review payloads contain engine evidence but no player or game metadata', () => {
  const game = gameFromPgn(PGN, 'Alice', 'pgn');
  game.moves[0].clockRemaining = 123;
  const analysis = analysisFor(game);
  const record = reviewRecordForAnalysis(game, analysis);
  assert.ok(record);
  assert.equal(record.key, reviewKeyForGame(game));
  const serialized = JSON.stringify(record);
  for (const forbidden of ['playerId', 'username', 'pgn', 'clockRemaining', 'opponent', 'white', 'black']) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
  assert.equal(record.review.moves[0].uci, 'e2e4');
  assert.equal(record.review.evals.length, game.moves.length + 1);
});

test('a saved review adapts to another username and preserves current import metadata', () => {
  const alice = gameFromPgn(PGN, 'Alice', 'pgn');
  const bob = gameFromPgn(PGN, 'Bob', 'pgn');
  bob.moves[0].clockRemaining = 456;
  const record = reviewRecordForAnalysis(alice, analysisFor(alice));
  const adapted = adaptReviewForGame(record, bob);
  assert.ok(adapted);
  assert.equal(adapted.gameId, bob.id);
  assert.equal(adapted.playerId, bob.playerId);
  assert.equal(adapted.status, 'complete');
  assert.equal(adapted.reuseSource, 'shared');
  assert.equal(adapted.moves[0].clockRemaining, 456);
  assert.equal(adapted.moves[0].classification, 'Best');
  assert.equal(isCompleteAnalysis(adapted), true);
});

test('review reuse rejects a changed key, move, or evaluation position', () => {
  const alice = gameFromPgn(PGN, 'Alice', 'pgn');
  const bob = gameFromPgn(PGN, 'Bob', 'pgn');
  const record = reviewRecordForAnalysis(alice, analysisFor(alice));
  assert.equal(adaptReviewForGame({ ...record, key: `${record.key}x` }, bob), null);
  const changedMove = structuredClone(record);
  changedMove.review.moves[0].uci = 'd2d4';
  assert.equal(adaptReviewForGame(changedMove, bob), null);
  const changedEval = structuredClone(record);
  changedEval.review.evals[0].fen = changedEval.review.evals[1].fen;
  assert.equal(adaptReviewForGame(changedEval, bob), null);
});

test('shared payload validation rejects a key that disagrees with its moves or eval FENs', () => {
  const game = gameFromPgn(PGN, 'Alice', 'pgn');
  const valid = reviewRecordForAnalysis(game, analysisFor(game));
  assert.ok(valid);
  const otherGame = gameFromPgn(PGN.replace('2. Nf3', '2. Nc3'), 'Alice', 'pgn');
  assert.throws(() => validateSharedReviewPayload({ ...valid, key: reviewKeyForGame(otherGame) }), /move does not match/);
  const changedMove = structuredClone(valid);
  changedMove.review.moves[0].uci = 'd2d4';
  assert.throws(() => validateSharedReviewPayload(changedMove), /move does not match/);
  const changedEval = structuredClone(valid);
  changedEval.review.evals[0].fen = changedEval.review.evals[1].fen;
  assert.throws(() => validateSharedReviewPayload(changedEval), /evaluation does not match/);
});

test('only complete reviews can be published and invalid records are rejected', () => {
  const game = gameFromPgn(PGN, 'Alice', 'pgn');
  const analysis = analysisFor(game);
  analysis.status = 'paused';
  assert.equal(reviewRecordForAnalysis(game, analysis), null);
  const valid = reviewRecordForAnalysis(game, { ...analysis, status: 'complete' });
  assert.throws(() => validateSharedReviewPayload({ ...valid, review: { ...valid.review, depth: 0 } }));
  const withExtra = { ...valid, playerId: 'lichess:alice', review: { ...valid.review, pgn: PGN } };
  const clean = validateSharedReviewPayload(withExtra);
  assert.equal(clean.playerId, undefined);
  assert.equal(clean.review.pgn, undefined);
});
