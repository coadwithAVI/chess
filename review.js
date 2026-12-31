import { DEFAULT_POSITION } from './vendor/chess.js';

/**
 * Completed engine reviews are functions of a starting position and its main
 * line, not of a Chess.com/Lichess username. Keep the complete signature in
 * the key: a short hash alone could confuse two different games.
 */
export const REVIEW_KEY_PREFIX = 'postmortem-review-v1:';
const MAX_KEY_LENGTH = 65536;
const MAX_MOVES = 2000;

const STRING_MOVE_FIELDS = [
  'san', 'uci', 'from', 'to', 'promotion', 'captured', 'piece', 'before', 'after',
  'phase', 'classification', 'bestMove', 'bestUci', 'bestSan',
];
const NUMBER_MOVE_FIELDS = [
  'index', 'ply', 'moveNumber', 'beforeCp', 'afterCp', 'afterForPlayer', 'rawCpLoss',
  'cpLoss', 'winBefore', 'winAfter', 'depth',
];
const ARRAY_MOVE_FIELDS = ['themes', 'bestLine', 'bestLineUci'];
const STRING_EVAL_FIELDS = ['fen', 'bestMove', 'terminal'];
const NUMBER_EVAL_FIELDS = ['cp', 'mate', 'depth', 'nodes', 'time'];

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function moveUci(move) {
  return String(move?.uci || `${move?.from || ''}${move?.to || ''}${move?.promotion || ''}` || '');
}

function identityFromKey(key) {
  try {
    const identity = JSON.parse(key.slice(REVIEW_KEY_PREFIX.length));
    if (!isObject(identity) || typeof identity.initialFen !== 'string' || typeof identity.variant !== 'string'
      || !Array.isArray(identity.moves) || identity.moves.length > MAX_MOVES
      || !identity.moves.every((move) => typeof move === 'string')
      || (identity.pgn != null && typeof identity.pgn !== 'string')) throw new Error('Invalid review identity.');
    return identity;
  } catch {
    throw new Error('The review key does not contain a valid game identity.');
  }
}

function cleanString(value, label, { allowEmpty = true } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && !value)) throw new Error(`${label} must be a string.`);
  if (value.length > 10000 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${label} contains unsupported characters.`);
  return value;
}

function cleanNumber(value, label, { nullable = true } = {}) {
  if (nullable && value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a finite number.`);
  return value;
}

function cleanStringArray(value, label, max = 100) {
  if (!Array.isArray(value) || value.length > max) throw new Error(`${label} must be a bounded string array.`);
  return value.map((item) => cleanString(item, label));
}

function cleanMove(move) {
  if (!isObject(move)) throw new Error('Each review move must be an object.');
  const result = {};
  for (const field of STRING_MOVE_FIELDS) {
    if (move[field] != null) result[field] = cleanString(move[field], `move.${field}`);
  }
  for (const field of NUMBER_MOVE_FIELDS) {
    if (move[field] != null) result[field] = cleanNumber(move[field], `move.${field}`);
  }
  for (const field of ARRAY_MOVE_FIELDS) {
    if (move[field] != null) result[field] = cleanStringArray(move[field], `move.${field}`);
  }
  if (move.missedWin != null) {
    if (typeof move.missedWin !== 'boolean') throw new Error('move.missedWin must be boolean.');
    result.missedWin = move.missedWin;
  }
  if (result.uci && !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(result.uci)) throw new Error('move.uci is not a standard UCI move.');
  return result;
}

function cleanEval(evaluation) {
  if (!isObject(evaluation)) throw new Error('Each review evaluation must be an object.');
  const result = {};
  for (const field of STRING_EVAL_FIELDS) {
    if (evaluation[field] != null) result[field] = cleanString(evaluation[field], `evaluation.${field}`);
  }
  for (const field of NUMBER_EVAL_FIELDS) {
    if (evaluation[field] != null) result[field] = cleanNumber(evaluation[field], `evaluation.${field}`);
  }
  if (evaluation.pv != null) result.pv = cleanStringArray(evaluation.pv, 'evaluation.pv', 20);
  return result;
}

/**
 * Validate and allow-list an untrusted shared-review payload. In particular,
 * playerId, username, PGN, clocks, reports, and arbitrary extra fields are
 * never copied to the server or returned to another player.
 */
export function validateSharedReviewPayload(payload) {
  if (!isObject(payload) || typeof payload.key !== 'string') throw new Error('A review key is required.');
  const key = payload.key;
  if (!key.startsWith(REVIEW_KEY_PREFIX) || key.length > MAX_KEY_LENGTH) throw new Error('The review key has an invalid format.');
  if (!isObject(payload.review)) throw new Error('A completed review is required.');
  const source = payload.review;
  if (source.status && source.status !== 'complete') throw new Error('Only completed reviews can be shared.');
  const engine = cleanString(source.engine, 'review.engine', { allowEmpty: false });
  if (engine.length > 120) throw new Error('review.engine is too long.');
  const depth = Number(source.depth);
  if (!Number.isInteger(depth) || depth < 1 || depth > 100) throw new Error('review.depth must be a positive integer.');
  if (!Array.isArray(source.moves) || source.moves.length > MAX_MOVES) throw new Error('review.moves is invalid or too large.');
  if (!Array.isArray(source.evals) || source.evals.length > MAX_MOVES + 1) throw new Error('review.evals is invalid or too large.');
  const review = {
    engine,
    depth,
    moves: source.moves.map(cleanMove),
    evals: source.evals.map(cleanEval),
  };
  const identity = identityFromKey(key);
  if (identity.moves.length !== review.moves.length) throw new Error('The review moves do not match its key.');
  for (let index = 0; index < review.moves.length; index++) {
    const actual = moveUci(review.moves[index]) || review.moves[index].san || '';
    if (identity.moves[index] !== actual) throw new Error('A review move does not match its key.');
  }
  if (review.evals.length) {
    if (review.evals.length !== review.moves.length + 1) throw new Error('A complete review needs one evaluation per position.');
    const expectedFens = review.moves.map((move) => move.before);
    expectedFens.push(review.moves.at(-1)?.after || identity.initialFen);
    for (let index = 0; index < review.evals.length; index++) {
      if (review.evals[index].fen !== expectedFens[index]) throw new Error('A review evaluation does not match its position.');
    }
  }
  if (source.completedAt != null) review.completedAt = cleanString(source.completedAt, 'review.completedAt');
  return { key, review };
}

export function isCompleteAnalysis(analysis) {
  return Boolean(analysis && (analysis.status === 'complete'
    || (!analysis.status && Array.isArray(analysis.moves) && analysis.moves.length > 0)));
}

/** Return the canonical, username-independent key for a normalized game. */
export function reviewKeyForGame(game) {
  const moves = Array.isArray(game?.moves) ? game.moves : [];
  const signature = moves.map((move, index) => moveUci(move) || String(move?.san || `missing-${index}`));
  const variant = String(game?.variant || game?.headers?.Variant || 'standard').toLowerCase();
  return `${REVIEW_KEY_PREFIX}${JSON.stringify({
    initialFen: game?.initialFen || DEFAULT_POSITION,
    variant,
    moves: signature,
  })}`;
}

/**
 * Convert a local completed analysis to the small public review payload.
 * The validator's allow-list deliberately removes identity and game metadata.
 */
export function reviewRecordForAnalysis(game, analysis) {
  if (!isCompleteAnalysis(analysis) || !Array.isArray(analysis?.moves) || !Array.isArray(analysis?.evals)) return null;
  try {
    return validateSharedReviewPayload({
      key: reviewKeyForGame(game),
      review: {
        engine: analysis.engine,
        depth: analysis.depth,
        completedAt: analysis.completedAt,
        status: 'complete',
        moves: analysis.moves,
        evals: analysis.evals,
      },
    });
  } catch {
    return null;
  }
}

const ENGINE_MOVE_FIELDS = [
  'phase', 'beforeCp', 'afterCp', 'afterForPlayer', 'rawCpLoss', 'cpLoss',
  'classification', 'missedWin', 'themes', 'bestMove', 'bestUci', 'bestSan',
  'bestLine', 'bestLineUci', 'winBefore', 'winAfter', 'engine', 'depth',
];

function engineFields(move) {
  const result = {};
  for (const field of ENGINE_MOVE_FIELDS) if (move[field] !== undefined) result[field] = move[field];
  return result;
}

/**
 * Adapt a validated shared/local review to a newly imported game. Current
 * game moves supply clocks and other import-specific metadata; only the real
 * engine-derived fields come from the saved review. A key or FEN mismatch is
 * rejected instead of risking a review for the wrong position.
 */
export function adaptReviewForGame(record, game, { reuseSource = 'shared' } = {}) {
  try {
    const key = reviewKeyForGame(game);
    const payload = validateSharedReviewPayload(record);
    if (payload.key !== key) return null;
    const review = payload.review;
    const expectedMoves = Array.isArray(game?.moves) ? game.moves : [];
    if (review.moves.length !== expectedMoves.length) return null;
    const expectedEvals = expectedMoves.map((move) => move.before);
    expectedEvals.push(expectedMoves.at(-1)?.after || game?.finalFen || game?.initialFen || DEFAULT_POSITION);
    // Empty evals are supported for legacy records whose move records contain
    // the old fallback evaluations. New complete records have one per ply.
    if (review.evals.length && review.evals.length !== expectedEvals.length) return null;
    const moves = [];
    for (let index = 0; index < expectedMoves.length; index++) {
      const expected = expectedMoves[index];
      const saved = review.moves[index];
      if (moveUci(expected) !== moveUci(saved)) return null;
      if (expected.before && saved.before && expected.before !== saved.before) return null;
      if (expected.after && saved.after && expected.after !== saved.after) return null;
      moves.push({ ...expected, ...engineFields(saved) });
    }
    const evals = [];
    for (let index = 0; index < review.evals.length; index++) {
      if (review.evals[index].fen && review.evals[index].fen !== expectedEvals[index]) return null;
      evals.push(review.evals[index]);
    }
    return {
      gameId: game.id,
      playerId: game.playerId,
      reviewKey: key,
      engine: review.engine,
      depth: review.depth,
      status: 'complete',
      completedAt: review.completedAt || null,
      moves,
      evals,
      error: null,
      reuseSource,
    };
  } catch {
    return null;
  }
}
