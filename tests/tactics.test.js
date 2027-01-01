import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POSITION } from '../vendor/chess.js';
import { buildTacticalReview, findLegalCapture, formatLine, replayLine } from '../tactics.js';

test('engine UCI lines replay into ordered SAN with legal moves only', () => {
  const replay = replayLine(DEFAULT_POSITION, ['e2e4', 'e7e5', 'g1f3']);
  assert.equal(replay.complete, true);
  assert.deepEqual(replay.moves.map((move) => move.san), ['e4', 'e5', 'Nf3']);
  assert.equal(formatLine(replay.moves), '1. e4 1… e5 2. Nf3');
  const invalid = replayLine(DEFAULT_POSITION, ['e2e4', 'e2e5']);
  assert.equal(invalid.complete, false);
  assert.equal(invalid.moves.length, 1);
});

test('a legal capture identifies the captured piece and square', () => {
  const fen = 'k3q3/8/8/8/8/8/4R3/K7 b - - 0 1';
  const capture = findLegalCapture(fen);
  assert.ok(capture);
  assert.equal(capture.uci, 'e8e2');
  assert.equal(capture.targetPiece.type, 'r');
  assert.equal(capture.targetPiece.color, 'w');
  assert.equal(capture.targetSquare, 'e2');
});

test('tactical review shows the engine response capture and best-move idea', () => {
  const beforeFen = 'k3q3/8/8/8/8/8/8/K3R3 w - - 0 1';
  const afterFen = 'k3q3/8/8/8/8/8/4R3/K7 b - - 0 1';
  const playedMove = { san: 'Re2', uci: 'e1e2', from: 'e1', to: 'e2', before: beforeFen, after: afterFen, color: 'w' };
  const review = buildTacticalReview({
    fen: afterFen,
    playedMove,
    playedAnalysis: { classification: 'Blunder', cpLoss: 600, themes: ['hanging piece'], bestLineUci: ['a1b1'], bestSan: 'Kb1' },
    positionEval: { pv: ['e8e2'], cp: -600 },
    beforeEval: { pv: ['a1b1'], bestMove: 'a1b1', bestSan: 'Kb1' },
  });
  assert.equal(review.bestMove.san, 'Kb1');
  assert.equal(review.captureSource, 'engine');
  assert.equal(review.capture.uci, 'e8e2');
  assert.equal(review.captureLine.length, 1);
  assert.match(review.explanation, /Qxe2/);
  assert.match(review.explanation, /white rook/);
  assert.match(review.bestIdea, /Kb1/);
});

test('a hanging-piece tag does not invent a capture when none is available', () => {
  const review = buildTacticalReview({
    fen: DEFAULT_POSITION,
    playedMove: { san: 'e4', uci: 'e2e4', before: DEFAULT_POSITION, after: DEFAULT_POSITION, color: 'w' },
    playedAnalysis: { classification: 'Blunder', cpLoss: 500, themes: ['hanging piece'] },
    positionEval: { pv: [] },
  });
  assert.equal(review.captureLine.length, 0);
  assert.match(review.explanation, /no capture is claimed/);
});

test('played capture, preferred alternative, and reply are labeled by position', () => {
  const beforeFen = 'rn1qkbnr/ppp2p1p/3p2p1/4N3/2B1P1b1/2N5/PPPP1PPP/R1BQK2R b KQ - 0 5';
  const afterFen = 'rn1qkbnr/ppp2p1p/3p2p1/4N3/2B1P3/2N5/PPPP1PPP/R1BbK2R w KQ - 0 6';
  const playedMove = { san: 'Bxd1', uci: 'g4d1', from: 'g4', to: 'd1', before: beforeFen, after: afterFen, color: 'b' };
  const review = buildTacticalReview({
    fen: afterFen,
    playedMove,
    playedAnalysis: { classification: 'Blunder', cpLoss: 1000, themes: ['fork'], bestLineUci: ['d6e5'], bestSan: 'dxe5' },
    positionEval: { pv: ['c4f7', 'e8e7', 'c3d5'] },
    beforeEval: { pv: ['d6e5'] },
  });
  assert.equal(review.playedCapture.san, 'Bxd1');
  assert.equal(review.playedCapture.targetSquare, 'd1');
  assert.equal(review.bestMove.san, 'dxe5');
  assert.equal(review.capture.san, 'Bxf7+');
  assert.match(review.explanation, /Before Bxd1.*dxe5/);
  assert.match(review.explanation, /played move captures the white queen on d1/);
  assert.match(review.explanation, /After Bxd1.*Bxf7\+/);
  assert.doesNotMatch(review.bestIdea, /fork according/);
});

test('a PV beyond the display limit is marked truncated, not fully verified', () => {
  const review = buildTacticalReview({
    fen: DEFAULT_POSITION,
    positionEval: { pv: ['e2e4', 'c7c5', 'g1f3', 'b8c6', 'b1c3', 'e7e6', 'd2d4', 'c5d4', 'f3d4'] },
  });
  assert.equal(review.bestLineTruncated, true);
  assert.equal(review.bestLineVerified, false);
  assert.equal(review.bestLine.length, 8);
});

test('an invalid saved PV is not presented as a verified engine line', () => {
  assert.equal(replayLine('not a FEN', ['e2e4']).complete, false);
  assert.doesNotThrow(() => buildTacticalReview({ fen: 'not a FEN', positionEval: { pv: ['e2e4'] } }));
  const review = buildTacticalReview({
    fen: DEFAULT_POSITION,
    positionEval: { pv: ['e2e4', 'e2e5'] },
    beforeEval: { pv: ['e2e4', 'e2e5'] },
  });
  assert.equal(review.bestLineVerified, false);
  assert.equal(review.bestLine.length, 1);
});

test('a multi-move capture identifies the moved piece and shows the ordered line', () => {
  const beforeFen = 'k3q3/8/8/8/8/8/8/K3R3 w - - 0 1';
  const afterFen = 'k3q3/8/8/8/8/8/4R3/K7 b - - 0 1';
  const playedMove = { san: 'Re2', uci: 'e1e2', from: 'e1', to: 'e2', before: beforeFen, after: afterFen, color: 'w' };
  const review = buildTacticalReview({
    fen: afterFen,
    playedMove,
    playedAnalysis: { classification: 'Blunder', cpLoss: 600, themes: ['hanging piece'], bestLineUci: ['a1b1'], bestSan: 'Kb1' },
    positionEval: { pv: ['e8e7', 'a1b1', 'e7e2'], cp: -600 },
    beforeEval: { pv: ['a1b1'], bestMove: 'a1b1', bestSan: 'Kb1' },
  });
  assert.equal(review.captureTarget, 'played-piece');
  assert.deepEqual(review.captureLine.map((move) => move.san), ['Qe7', 'Kb1', 'Qxe2']);
  assert.equal(review.capture.targetSquare, 'e2');
  assert.match(review.explanation, /moved white rook/);
});

test('a forced mate explains the loss with the saved move order', () => {
  const beforeFen = 'rn1qkbnr/ppp2p1p/3p2p1/4N3/2B1P1b1/2N5/PPPP1PPP/R1BQK2R b KQ - 0 5';
  const afterFen = 'rn1qkbnr/ppp2p1p/3p2p1/4N3/2B1P3/2N5/PPPP1PPP/R1BbK2R w KQ - 0 6';
  const playedMove = { san: 'Bxd1', uci: 'g4d1', from: 'g4', to: 'd1', before: beforeFen, after: afterFen, color: 'b' };
  const review = buildTacticalReview({
    fen: afterFen,
    playedMove,
    playedAnalysis: { classification: 'Blunder', cpLoss: 1000, themes: ['hanging piece'], bestLineUci: ['d6e5'], bestSan: 'dxe5' },
    positionEval: { mate: 1, pv: ['c4f7', 'e8e7', 'c3d5'] },
    beforeEval: { pv: ['d6e5'] },
  });
  assert.equal(review.opponentMate, true);
  assert.deepEqual(review.lossLine.map((move) => move.san), ['Bxf7+', 'Ke7', 'Nd5#']);
  assert.equal(review.lossLineVerified, true);
  assert.match(review.explanation, /forced mate/);
  assert.match(review.explanation, /Nd5#/);
});

test('a PV mate without a mate score is not overstated as forced', () => {
  const beforeFen = 'rn1qkbnr/ppp2p1p/3p2p1/4N3/2B1P1b1/2N5/PPPP1PPP/R1BQK2R b KQ - 0 5';
  const afterFen = 'rn1qkbnr/ppp2p1p/3p2p1/4N3/2B1P3/2N5/PPPP1PPP/R1BbK2R w KQ - 0 6';
  const playedMove = { san: 'Bxd1', uci: 'g4d1', from: 'g4', to: 'd1', before: beforeFen, after: afterFen, color: 'b' };
  const review = buildTacticalReview({
    fen: afterFen,
    playedMove,
    playedAnalysis: { classification: 'Blunder', cpLoss: 1000, bestLineUci: ['d6e5'], bestSan: 'dxe5' },
    positionEval: { pv: ['c4f7', 'e8e7', 'c3d5'] },
    beforeEval: { pv: ['d6e5'] },
  });
  assert.equal(review.opponentMate, true);
  assert.equal(review.forcedMate, false);
  assert.match(review.explanation, /ends in mate for the opponent/);
  assert.doesNotMatch(review.explanation, /forced mate/);
});

test('en passant is tracked against the advanced pawn square', () => {
  const beforeFen = 'k7/8/8/8/3p4/8/4P3/K7 w - - 0 1';
  const afterFen = 'k7/8/8/8/3pP3/8/8/K7 b - e3 0 1';
  const playedMove = { san: 'e4', uci: 'e2e4', from: 'e2', to: 'e4', before: beforeFen, after: afterFen, color: 'w' };
  const review = buildTacticalReview({
    fen: afterFen,
    playedMove,
    playedAnalysis: { classification: 'Blunder', cpLoss: 300, bestLineUci: ['a1b1'], bestSan: 'Kb1' },
    positionEval: { pv: ['d4e3'] },
    beforeEval: { pv: ['a1b1'] },
  });
  assert.equal(review.captureTarget, 'played-piece');
  assert.equal(review.capture.san, 'dxe3');
  assert.equal(review.capture.targetSquare, 'e4');
});

test('a legal capture of the moved piece is not labelled as engine-backed', () => {
  const beforeFen = 'k3q3/8/8/8/8/8/8/K3R3 w - - 0 1';
  const afterFen = 'k3q3/8/8/8/8/8/4R3/K7 b - - 0 1';
  const playedMove = { san: 'Re2', uci: 'e1e2', from: 'e1', to: 'e2', before: beforeFen, after: afterFen, color: 'w' };
  const review = buildTacticalReview({
    fen: afterFen,
    playedMove,
    playedAnalysis: { classification: 'Mistake', cpLoss: 200, bestLineUci: ['a1b1'], bestSan: 'Kb1' },
    positionEval: { pv: [] },
    beforeEval: { pv: ['a1b1'] },
  });
  assert.equal(review.captureSource, 'legal');
  assert.equal(review.captureTarget, 'played-piece');
  assert.equal(review.capture.san, 'Qxe2');
  assert.match(review.explanation, /legal capture of the moved white rook/);
});
