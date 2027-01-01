import { Chess, DEFAULT_POSITION } from './vendor/chess.js';

export { reviewKeyForGame } from './review.js';

/** Postmortem's pure data helpers. No network or DOM access lives in this file. */

export const ENGINE_NAME = 'Stockfish 19 Lite WASM';
export const DEFAULT_SETTINGS = Object.freeze({
  depth: 10,
  maxGames: 500,
  maxMonths: 12,
  theme: 'dark',
  analyzeEveryMove: true,
  weaknessThreshold: 3,
  sounds: true,
  shareReviews: true,
  reviewServiceUrl: '',
});

export const PIECE_VALUES = Object.freeze({ p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 });
export const CLASSIFICATION_ORDER = Object.freeze(['Best', 'Excellent', 'Good', 'Book', 'Inaccuracy', 'Mistake', 'Blunder']);

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Return the engine result for the position currently shown in Review.
 * evals[ply] is the position before move ply; moves[ply] is the fallback
 * for older records that do not have a separate evals array.
 */
export function reviewEvalAtPly(analysis, ply) {
  const index = Math.max(0, Number.isFinite(Number(ply)) ? Math.trunc(Number(ply)) : 0);
  return analysis?.evals?.[index] || analysis?.moves?.[index] || null;
}

/** Validate and bound user-drawn review arrows without trusting backups. */
export function normalizeReviewArrows(value) {
  if (!Array.isArray(value)) return [];
  const square = /^[a-h][1-8]$/;
  const seen = new Set();
  const arrows = [];
  for (const arrow of value) {
    const from = String(arrow?.from || '');
    const to = String(arrow?.to || '');
    if (!square.test(from) || !square.test(to) || from === to) continue;
    const key = `${from}:${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    arrows.push({ from, to });
    if (arrows.length >= 12) break;
  }
  return arrows;
}

export function normalizeUsername(username) {
  return String(username || '').trim().replace(/^@/, '').toLowerCase();
}

export function playerId(source, username) {
  return `${source}:${normalizeUsername(username)}`;
}

export function stableHash(value) {
  let hash = 2166136261;
  for (const char of String(value)) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function otherColor(color) {
  return color === 'w' ? 'b' : 'w';
}

export function colorName(color) {
  return color === 'w' ? 'White' : color === 'b' ? 'Black' : 'Unknown';
}

export function cpToWinPercent(cp) {
  const numeric = Number.isFinite(Number(cp)) ? Number(cp) : 0;
  // Lichess' public win-percentage curve, with cp from the side-to-move perspective.
  const win = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * numeric)) - 1);
  return clamp(win, 0, 100);
}

export function scoreToCp(score) {
  if (!score) return 0;
  if (Number.isFinite(score.cp)) return Math.round(score.cp);
  if (Number.isFinite(score.mate)) {
    const mate = score.mate;
    return (mate > 0 ? 1 : -1) * (100000 - Math.min(1000, Math.abs(mate) * 100));
  }
  return 0;
}

export function formatCp(cp) {
  const value = Number(cp) || 0;
  if (Math.abs(value) >= 90000) return value > 0 ? 'M' : '-M';
  return `${value > 0 ? '+' : ''}${(value / 100).toFixed(2)}`;
}

export function formatDate(value, includeTime = false) {
  if (!value) return 'Unknown date';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown date';
  return new Intl.DateTimeFormat(undefined, includeTime
    ? { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
}

export function timeControlLabel(value, speed = '') {
  if (speed) return String(speed).charAt(0).toUpperCase() + String(speed).slice(1);
  const seconds = timeControlSeconds(value);
  if (seconds == null) return 'Classical';
  if (seconds >= 86400) return seconds >= 172800 ? 'Correspondence' : 'Daily';
  if (seconds >= 3600) return 'Classical';
  if (seconds >= 600) return 'Rapid';
  if (seconds >= 180) return 'Blitz';
  return 'Bullet';
}

export function timeControlSeconds(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^P\d+D$/i.test(text)) return Number(text.match(/\d+/)?.[0]) * 86400;
    if (/^\d+\/\d+$/.test(text)) {
      const [parts, days] = text.split('/').map(Number);
      return parts > 0 ? days / parts : null;
    }
    const seconds = Number(text.split('+')[0].trim());
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  }
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

export function resultForPlayer(result, color) {
  if (!color || !result) return 'unknown';
  if (result === '1/2-1/2' || result === '½-½') return 'draw';
  if (result === '1-0') return color === 'w' ? 'win' : 'loss';
  if (result === '0-1') return color === 'b' ? 'win' : 'loss';
  return 'unknown';
}

export function resultLabel(result) {
  return ({ win: 'Win', loss: 'Loss', draw: 'Draw', unknown: 'Ongoing' })[result] || 'Unknown';
}

function headersFromPgn(pgn) {
  const headers = {};
  const expression = /\[([A-Za-z0-9_]+)\s+"([^"]*)"\]/g;
  let match;
  while ((match = expression.exec(pgn))) headers[match[1]] = match[2];
  return headers;
}

function parsePgnWithChess(pgn) {
  const chess = new Chess();
  chess.loadPgn(pgn);
  const headers = chess.getHeaders();
  const verbose = chess.history({ verbose: true });
  const initialFen = headers.FEN || DEFAULT_POSITION;
  const clockByFen = new Map();
  for (const entry of chess.getComments()) {
    const match = String(entry.comment || '').match(/\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/);
    if (match) clockByFen.set(entry.fen, Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]));
  }
  const moves = verbose.map((move, index) => ({
    index,
    ply: index + 1,
    moveNumber: Number(move.before.split(/\s+/)[5]) || Math.floor(index / 2) + 1,
    color: move.color,
    piece: move.piece || null,
    san: move.san,
    uci: `${move.from}${move.to}${move.promotion || ''}`,
    from: move.from,
    to: move.to,
    promotion: move.promotion || null,
    captured: move.captured || null,
    before: move.before,
    after: move.after,
    clock: clockByFen.get(move.after) != null ? `${clockByFen.get(move.after)}` : null,
    clockRemaining: clockByFen.get(move.after) ?? null,
  }));
  return {
    moves,
    headers,
    initialFen,
    finalFen: moves.length ? moves[moves.length - 1].after : initialFen,
    result: headers.Result || '*',
  };
}

/** Parse the main line of a PGN, retaining FENs for every ply. */
export function parsePgn(pgn) {
  if (!pgn || typeof pgn !== 'string') throw new Error('This game has no PGN data.');
  try {
    return parsePgnWithChess(pgn);
  } catch (firstError) {
    // Chess.com sometimes adds clock comments which older PGN parsers dislike.
    // Retry without comments, while retaining the original PGN on the game record.
    try {
      const cleaned = pgn.replace(/\{[^}]*\}/g, ' ').replace(/;[^\n\r]*/g, ' ');
      return parsePgnWithChess(cleaned);
    } catch {
      throw new Error(`Could not parse this PGN: ${firstError.message}`);
    }
  }
}

export function movesToPgn(moves, headers = {}, result = '*') {
  const tags = {
    Event: headers.Event || 'Postmortem import',
    Site: headers.Site || '',
    Date: headers.Date || '????.??.??',
    Round: headers.Round || '-',
    White: headers.White || 'White',
    Black: headers.Black || 'Black',
    Result: result || headers.Result || '*',
    ...(headers.FEN ? { SetUp: '1', FEN: headers.FEN } : {}),
    ...(headers.ECO ? { ECO: headers.ECO } : {}),
    ...(headers.Opening ? { Opening: headers.Opening } : {}),
  };
  const headerText = Object.entries(tags).filter(([, value]) => value !== '' && value != null)
    .map(([key, value]) => `[${key} "${String(value).replace(/"/g, '\\"')}"]`).join('\n');
  let movetext = '';
  let lastNumber = null;
  for (const move of moves) {
    const number = move.moveNumber || Math.floor(move.index / 2) + 1;
    if (number !== lastNumber) {
      movetext += `${movetext ? ' ' : ''}${number}.${move.color === 'b' ? '..' : ''} `;
      lastNumber = number;
    } else if (move.color === 'b') {
      movetext += ' ';
    }
    movetext += move.san;
  }
  movetext += ` ${result || '*'}`;
  return `${headerText}\n\n${movetext.trim()}\n`;
}

export function parseUciMoves(movesString, initialFen = DEFAULT_POSITION) {
  const chess = new Chess(initialFen || DEFAULT_POSITION);
  const tokens = String(movesString || '').trim().split(/\s+/).filter(Boolean);
  const moves = [];
  tokens.forEach((uci, index) => {
    if (uci.length < 4) throw new Error(`Invalid UCI move “${uci}”.`);
    const before = chess.fen();
    const move = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
    moves.push({
      index,
      ply: index + 1,
    moveNumber: Number(before.split(/\s+/)[5]) || Math.floor(index / 2) + 1,
    color: move.color,
    piece: move.piece || null,
    san: move.san,
    uci: `${move.from}${move.to}${move.promotion || ''}`,
      from: move.from,
      to: move.to,
      promotion: move.promotion || null,
      captured: move.captured || null,
      before,
      after: chess.fen(),
      clock: null,
    });
  });
  return { moves, initialFen: initialFen || DEFAULT_POSITION, finalFen: chess.fen() };
}

function playerColorFromNames(username, white, black) {
  const name = normalizeUsername(username);
  if (!name) return null;
  if (normalizeUsername(white) === name) return 'w';
  if (normalizeUsername(black) === name) return 'b';
  return null;
}

function cleanOpening(value) {
  return String(value || '').trim() || null;
}

export function normalizeChessComGame(raw, username) {
  if (!raw?.pgn) throw new Error('Chess.com returned a game without a PGN.');
  const parsed = parsePgn(raw.pgn);
  const headers = { ...headersFromPgn(raw.pgn), ...parsed.headers };
  const whiteName = raw.white?.username || headers.White || 'White';
  const blackName = raw.black?.username || headers.Black || 'Black';
  const color = playerColorFromNames(username, whiteName, blackName);
  const result = raw.pgnResult || headers.Result || (raw.white && raw.black ? '*' : '*');
  const endTime = Number(raw.end_time) ? Number(raw.end_time) * 1000 : null;
  const date = endTime ? new Date(endTime).toISOString() : (headers.Date ? headers.Date.replace(/\./g, '-') : null);
  const id = `chesscom:${raw.url || `${normalizeUsername(username)}:${date || parsed.finalFen}`}`;
  return {
    id,
    source: 'chesscom',
    sourceId: raw.url || id,
    playerId: playerId('chesscom', username),
    username: normalizeUsername(username),
    playerColor: color,
    opponent: color === 'w' ? blackName : color === 'b' ? whiteName : (whiteName === normalizeUsername(username) ? blackName : whiteName),
    opponentRating: color === 'w' ? raw.black?.rating : raw.white?.rating,
    playerRating: color === 'w' ? raw.white?.rating : raw.black?.rating,
    white: { name: whiteName, rating: raw.white?.rating || null },
    black: { name: blackName, rating: raw.black?.rating || null },
    result,
    resultForPlayer: resultForPlayer(result, color),
    date,
    endTime,
    url: raw.url || null,
    pgn: raw.pgn,
    initialFen: parsed.initialFen,
    finalFen: parsed.finalFen,
    moves: parsed.moves,
    headers,
    timeControl: raw.time_control || headers.TimeControl || null,
    timeControlLabel: timeControlLabel(raw.time_control || headers.TimeControl),
    speed: timeControlLabel(raw.time_control || headers.TimeControl).toLowerCase(),
    rated: raw.rated ?? /\brated\b/i.test(raw.pgn),
    opening: cleanOpening(headers.Opening),
    eco: headers.ECO || null,
    termination: raw.termination || headers.Termination || null,
    clocks: parsed.moves.some((move) => move.clockRemaining != null) ? { perMove: true } : null,
    importedAt: new Date().toISOString(),
  };
}

export function normalizeLichessGame(raw, username) {
  if (!raw?.id) throw new Error('Lichess returned a game without an id.');
  const white = raw.players?.white?.user?.name || raw.players?.white?.user?.id || 'White';
  const black = raw.players?.black?.user?.name || raw.players?.black?.user?.id || 'Black';
  const color = playerColorFromNames(username, white, black)
    || (normalizeUsername(raw.players?.white?.user?.id) === normalizeUsername(username) ? 'w' : null)
    || (normalizeUsername(raw.players?.black?.user?.id) === normalizeUsername(username) ? 'b' : null);
  const initialFen = raw.initialFen || DEFAULT_POSITION;
  let parsed;
  let parseError = null;
  try {
    parsed = parseUciMoves(raw.moves, initialFen);
  } catch (error) {
    parsed = { moves: [], initialFen, finalFen: initialFen };
    parseError = error.message;
  }
  const winner = raw.winner || null;
  const rawClocks = Array.isArray(raw.clocks) ? raw.clocks.map((value) => Number(value)) : [];
  const initialClock = Number(raw.clock?.initial);
  const incrementClock = Number(raw.clock?.increment);
  const firstClock = rawClocks.find((value) => Number.isFinite(value) && value > 0);
  const clockRatio = Number.isFinite(initialClock) && initialClock > 0 && firstClock > 0 ? initialClock / firstClock : null;
  const dailySecondClocks = raw.speed === 'daily' && rawClocks.every((value) => !Number.isFinite(value) || value < 1000000);
  const clockScale = !dailySecondClocks && (initialClock > 10000 || rawClocks.some((value) => value > 10000) || (clockRatio != null && (clockRatio > 10 || clockRatio < 0.1))) ? 100 : 1;
  if (rawClocks.length) parsed.moves.forEach((move, index) => {
    const value = rawClocks[index];
    if (Number.isFinite(value) && value >= 0) {
      move.clockRemaining = value / clockScale;
      move.clock = String(move.clockRemaining);
    }
  });
  const drawStatuses = new Set(['draw', 'stalemate', 'insufficientMaterial', 'threefoldRepetition', 'fiftyMove', 'fifty-move', 'timevsinsufficient']);
  const result = winner ? (winner === 'white' ? '1-0' : '0-1') : (drawStatuses.has(raw.status) ? '1/2-1/2' : '*');
  const date = raw.createdAt ? new Date(raw.createdAt).toISOString() : (raw.lastMoveAt ? new Date(raw.lastMoveAt).toISOString() : null);
  const headers = {
    Event: 'Lichess game', Site: `https://lichess.org/${raw.id}`, Date: date ? date.slice(0, 10).replace(/-/g, '.') : '????.??.??',
    White: white, Black: black, Result: result,
    ...(raw.initialFen && raw.initialFen !== DEFAULT_POSITION ? { SetUp: '1', FEN: raw.initialFen } : {}),
    ...(raw.opening?.eco ? { ECO: raw.opening.eco } : {}),
    ...(raw.opening?.name ? { Opening: raw.opening.name } : {}),
  };
  const pgn = movesToPgn(parsed.moves, headers, result);
  return {
    id: `lichess:${raw.id}`,
    source: 'lichess',
    sourceId: raw.id,
    playerId: playerId('lichess', username),
    username: normalizeUsername(username),
    playerColor: color,
    opponent: color === 'w' ? black : color === 'b' ? white : (white === username ? black : white),
    opponentRating: color === 'w' ? raw.players?.black?.rating : raw.players?.white?.rating,
    playerRating: color === 'w' ? raw.players?.white?.rating : raw.players?.black?.rating,
    white: { name: white, rating: raw.players?.white?.rating || null, title: raw.players?.white?.title || null },
    black: { name: black, rating: raw.players?.black?.rating || null, title: raw.players?.black?.title || null },
    result,
    resultForPlayer: resultForPlayer(result, color),
    date,
    endTime: raw.lastMoveAt || raw.createdAt || null,
    url: `https://lichess.org/${raw.id}`,
    pgn,
    initialFen,
    finalFen: parsed.finalFen,
    moves: parsed.moves,
    headers,
    timeControl: raw.speed || null,
    timeControlLabel: timeControlLabel(null, raw.speed),
    speed: raw.speed || 'classical',
    rated: Boolean(raw.rated),
    opening: cleanOpening(raw.opening?.name),
    eco: raw.opening?.eco || null,
    termination: raw.status || null,
    clocks: raw.clock || rawClocks.length ? { initial: Number.isFinite(initialClock) ? initialClock / clockScale : null, increment: Number.isFinite(incrementClock) ? incrementClock / clockScale : null, perMove: rawClocks.length > 0 } : null,
    lichessEvals: raw.analyses || null,
    parseError,
    importedAt: new Date().toISOString(),
  };
}

export function gameFromPgn(pgn, username = 'Imported player', source = 'pgn') {
  const parsed = parsePgn(pgn);
  const headers = parsed.headers;
  const white = headers.White || 'White';
  const black = headers.Black || 'Black';
  const color = playerColorFromNames(username, white, black) || 'w';
  const result = parsed.result || headers.Result || '*';
  return {
    id: `${source}:import:${stableHash(`${normalizeUsername(username)}:${pgn}`)}`,
    source, sourceId: null, playerId: playerId(source, username), username: normalizeUsername(username), playerColor: color,
    opponent: color === 'w' ? black : white, opponentRating: Number(color === 'w' ? headers.BlackElo : headers.WhiteElo) || null,
    playerRating: Number(color === 'w' ? headers.WhiteElo : headers.BlackElo) || null,
    white: { name: white, rating: Number(headers.WhiteElo) || null }, black: { name: black, rating: Number(headers.BlackElo) || null },
    result, resultForPlayer: resultForPlayer(result, color), date: headers.Date ? headers.Date.replace(/\./g, '-') : null,
    url: headers.Site && headers.Site !== '?' ? headers.Site : null, pgn, initialFen: parsed.initialFen, finalFen: parsed.finalFen, moves: parsed.moves, headers,
    timeControl: headers.TimeControl || null, timeControlLabel: timeControlLabel(headers.TimeControl), speed: timeControlLabel(headers.TimeControl).toLowerCase(), rated: true,
    opening: cleanOpening(headers.Opening), eco: headers.ECO || null, termination: headers.Termination || null, clocks: null, importedAt: new Date().toISOString(),
  };
}

export function materialCount(fen) {
  const board = String(fen || '').split(' ')[0] || '';
  let total = 0;
  for (const char of board) total += PIECE_VALUES[char.toLowerCase()] || 0;
  return total;
}

export function phaseForMove(fen, ply) {
  if (ply <= 20) return 'opening';
  return materialCount(fen) <= 13 ? 'endgame' : 'middlegame';
}

function squareFromIndex(index) {
  const file = 'abcdefgh'[index % 8];
  const rank = 8 - Math.floor(index / 8);
  return `${file}${rank}`;
}

/** A deliberately small attack-map heuristic; it tags evidence, not engine truth. */
export function attackMap(fen) {
  const chess = new Chess(fen);
  const board = chess.board();
  const attacks = new Map();
  const add = (from, to) => {
    if (!attacks.has(to)) attacks.set(to, []);
    attacks.get(to).push(from);
  };
  const inside = (file, rank) => file >= 0 && file < 8 && rank >= 0 && rank < 8;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const piece = board[row][col];
      if (!piece || piece.color !== 'w' && piece.color !== 'b') continue;
      const from = squareFromIndex(row * 8 + col);
      const type = piece.type;
      if (type === 'p') {
        const direction = piece.color === 'w' ? -1 : 1;
        for (const dc of [-1, 1]) if (inside(col + dc, row + direction)) add(from, squareFromIndex((row + direction) * 8 + col + dc));
      } else if (type === 'n') {
        for (const [dr, dc] of [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]]) {
          if (inside(row + dr, col + dc)) add(from, squareFromIndex((row + dr) * 8 + col + dc));
        }
      } else if (type === 'k') {
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
          if ((dr || dc) && inside(row + dr, col + dc)) add(from, squareFromIndex((row + dr) * 8 + col + dc));
        }
      } else {
        const directions = type === 'b' ? [[-1, -1], [-1, 1], [1, -1], [1, 1]]
          : type === 'r' ? [[-1, 0], [1, 0], [0, -1], [0, 1]]
            : [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
        for (const [dr, dc] of directions) {
          let row2 = row + dr;
          let col2 = col + dc;
          while (inside(row2, col2)) {
            const to = squareFromIndex(row2 * 8 + col2);
            add(from, to);
            if (board[row2][col2]) break;
            row2 += dr;
            col2 += dc;
          }
        }
      }
    }
  }
  return attacks;
}

export function hangingPieces(fen, color) {
  const chess = new Chess(fen);
  const opponent = otherColor(color);
  const attacks = attackMap(fen);
  const hanging = [];
  for (const [target, attackers] of attacks.entries()) {
    const piece = chess.get(target);
    if (piece && piece.color === color && piece.type !== 'k' && attackers.some((from) => chess.get(from)?.color === opponent)) hanging.push(target);
  }
  return hanging;
}

function movedPieceAttacks(fen, move) {
  const chess = new Chess(fen);
  const played = chess.move({ from: move.from || move.uci.slice(0, 2), to: move.to || move.uci.slice(2, 4), promotion: move.promotion || move.uci[4] });
  const attacks = attackMap(chess.fen());
  // attackMap stores attackers by target; select attacks made by the moved piece.
  const attacked = [...attacks.entries()].filter(([, attackers]) => attackers.includes(played.to))
    .map(([square]) => square).filter((square) => {
      const target = chess.get(square);
      return target && target.color !== played.color;
    });
  return { chess, move: played, attacked: [...new Set(attacked)] };
}

function isPinAfterBestMove(beforeFen, bestMove) {
  try {
    const { chess, move } = movedPieceAttacks(beforeFen, bestMove);
    const attacks = attackMap(chess.fen());
    for (const [target, attackers] of attacks.entries()) {
      if (!attackers.includes(move.to)) continue;
      const targetPiece = chess.get(target);
      if (!targetPiece || targetPiece.color === move.color) continue;
      const file = target.charCodeAt(0) - 97;
      const rank = Number(target[1]);
      const dr = Math.sign(rank - Number(move.to[1]));
      const df = Math.sign(file - (move.to.charCodeAt(0) - 97));
      if (!dr && !df) continue;
      let r = rank + dr;
      let f = file + df;
      while (f >= 0 && f < 8 && r >= 1 && r <= 8) {
        const behind = chess.get(`${'abcdefgh'[f]}${r}`);
        if (behind) {
          if (behind.color === targetPiece.color && behind.type !== 'k') return true;
          break;
        }
        r += dr;
        f += df;
      }
    }
  } catch { /* A heuristic tag should never invalidate an otherwise valid analysis. */ }
  return false;
}

export function detectTacticalThemes({ beforeFen, afterFen, playedMove, bestMove, bestSan = '', playedSan = '', beforeEval = {}, afterEval = {} }) {
  const themes = [];
  const add = (theme) => { if (!themes.includes(theme)) themes.push(theme); };
  try {
    const beforeChess = new Chess(beforeFen);
    const color = playedMove.color || beforeChess.turn();
    const beforeHanging = new Set(hangingPieces(beforeFen, color));
    const afterHanging = hangingPieces(afterFen, color);
    if (afterHanging.some((square) => !beforeHanging.has(square))) add('hanging piece');
    if (bestMove) {
      const best = movedPieceAttacks(beforeFen, bestMove);
      let playedAttacks = 0;
      let playedPin = false;
      try {
        playedAttacks = movedPieceAttacks(beforeFen, playedMove).attacked.length;
        playedPin = isPinAfterBestMove(beforeFen, playedMove);
      } catch { /* The played move is already known to be legal. */ }
      if (best.attacked.length >= 2 && playedAttacks < 2) add('fork');
      if (isPinAfterBestMove(beforeFen, bestMove) && !playedPin) add('pin');
      if ((best.move.san.includes('=') || /=[QRBN]/.test(best.move.san)) && !/=[QRBN]/.test(playedSan)) add('promotion');
      if (best.move.san.includes('x') && !playedSan.includes('x')) add('wrong recapture');
    }
    // Eval mate scores are from the side to move. A positive after mate means
    // the opponent (the next side to move) has the forced mate.
    if (beforeEval.mate > 0 && afterEval.mate > 0) add('missed mate');
    if (beforeEval.mate > 0 && afterEval.mate == null && Number(afterEval.cp) < 0) add('missed mate');
    if (afterEval.mate > 0 && (beforeEval.mate == null || beforeEval.mate <= 0)) add('missed mate');
    if (bestSan.includes('#') && !playedSan.includes('#')) add('missed mate');
  } catch { /* Invalid positions are handled by the caller's parse error. */ }
  return themes;
}

/** Classify one played move using two side-to-move engine evaluations. */
export function classifyMove({
  cpLoss = 0, playedUci = '', bestUci = '', ply = 0, beforeCp = 0, afterForPlayer = 0,
  beforeMate = null, afterMate = null, themes = [],
} = {}) {
  const loss = Math.min(1000, Math.max(0, Math.round(Number(cpLoss) || 0)));
  const lostForcedWin = beforeCp >= 300 || beforeMate > 0
    ? afterForPlayer <= 50 && (afterMate == null || afterMate > 0)
    : false;
  const missedWin = lostForcedWin;
  let classification;
  if (loss >= 500 || missedWin || (beforeMate > 0 && (afterMate > 0 || (afterMate == null && afterForPlayer <= 50)))) classification = 'Blunder';
  else if (loss >= 200) classification = 'Mistake';
  else if (loss >= 50) classification = 'Inaccuracy';
  else if (loss >= 25) classification = 'Good';
  else if (loss >= 10) classification = 'Excellent';
  else classification = 'Best';
  if (playedUci && bestUci && playedUci === bestUci && loss < 50) classification = 'Best';
  if (ply <= 20 && loss < 50 && classification !== 'Best') classification = 'Book';
  if (classification === 'Best' && ply > 20 && themes.some((theme) => ['fork', 'missed mate', 'pin'].includes(theme))) classification = 'Brilliant';
  return { classification, cpLoss: loss, missedWin, themes: [...new Set(themes)] };
}

export function analysisAcpl(analysis, playerColor) {
  if (!analysis?.moves?.length || !playerColor) return null;
  const moves = analysis.moves.filter((move) => move.color === playerColor);
  if (!moves.length) return null;
  return moves.reduce((sum, move) => sum + (Number(move.cpLoss) || 0), 0) / moves.length;
}

export function analysisBlunders(analysis, playerColor) {
  return (analysis?.moves || []).filter((move) => playerColor && move.color === playerColor
    && ['Mistake', 'Blunder'].includes(move.classification)).length;
}

/**
 * A transparent, bounded accuracy heuristic for one analyzed game. This is
 * intentionally labelled as an estimate: ACPL is not an official rating or
 * accuracy system. The formula gives 100% at zero ACPL and 50% at 100 cp.
 */
export function gameAccuracy(analysis, playerColor) {
  const acpl = analysisAcpl(analysis, playerColor);
  if (acpl == null || !Number.isFinite(acpl)) return null;
  const normalizedAcpl = Math.max(0, acpl);
  return Math.round((100 / (1 + (normalizedAcpl / 100) ** 2)) * 10) / 10;
}

/**
 * Estimate a rating from an accuracy percentage and a saved rating anchor.
 * Accuracy is treated as a rough expected-score proxy, not as an official
 * Elo calculation. Clamping keeps missing/extreme input from producing Infinity.
 */
export function estimateGameRating(accuracy, baselineRating) {
  if (accuracy == null || accuracy === '' || baselineRating == null || baselineRating === '') return null;
  const score = Number(accuracy);
  const baseline = Number(baselineRating);
  if (!Number.isFinite(score) || !Number.isFinite(baseline) || baseline <= 0 || score < 0 || score > 100) return null;
  const expectedScore = clamp(score / 100, 0.05, 0.95);
  const estimate = baseline - 400 * Math.log10((1 - expectedScore) / expectedScore);
  return Math.round(clamp(estimate, 100, 3000));
}

/** Aggregate only the imported player's observed move classifications. */
export function gameReviewMetrics(analysis, game) {
  const playerColor = game?.playerColor;
  const playerMoves = (analysis?.moves || []).filter((move) => playerColor && move.color === playerColor);
  const classificationCounts = {};
  for (const move of playerMoves) {
    const label = move.classification || 'Unclassified';
    classificationCounts[label] = (classificationCounts[label] || 0) + 1;
  }
  const acpl = analysisAcpl(analysis, playerColor);
  const accuracy = gameAccuracy(analysis, playerColor);
  return {
    acpl,
    accuracy,
    estimatedElo: estimateGameRating(accuracy, game?.playerRating),
    classificationCounts,
    playerMoves: playerMoves.length,
  };
}

export function filterGames(games, filters = {}) {
  return games.filter((game) => {
    if (filters.playerId && game.playerId !== filters.playerId) return false;
    if (filters.color && game.playerColor !== filters.color) return false;
    if (filters.timeControl && game.speed !== filters.timeControl && game.timeControlLabel?.toLowerCase() !== filters.timeControl) return false;
    if (filters.from && game.date && new Date(game.date) < new Date(filters.from)) return false;
    if (filters.to && game.date && new Date(game.date) > new Date(`${filters.to}T23:59:59.999`)) return false;
    if (filters.search) {
      const query = String(filters.search).toLowerCase();
      if (!`${game.opponent} ${game.opening || ''} ${game.eco || ''} ${game.url || ''}`.toLowerCase().includes(query)) return false;
    }
    return true;
  });
}

function evidenceForMove(game, move) {
  return {
    gameId: game.id,
    moveIndex: move.index ?? move.ply - 1,
    ply: move.ply,
    moveNumber: move.moveNumber,
    san: move.san,
    fen: move.before,
    url: game.url,
    opponent: game.opponent,
    date: game.date,
  };
}

function movedPieceForMove(move) {
  if (move.piece) return move.piece;
  try {
    const chess = new Chess(move.before);
    const from = move.from || String(move.uci || '').slice(0, 2);
    return chess.get(from)?.type || null;
  } catch { return null; }
}

function opponentStrengthBand(rating) {
  const value = Number(rating);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value < 1200) return 'under1200';
  if (value < 1600) return '1200to1599';
  if (value < 2000) return '1600to1999';
  return '2000plus';
}

function weaknessTitle(group, count, games) {
  const labels = {
    'hanging piece': 'Leaving pieces en prise', fork: 'Missing forks', pin: 'Missing pins',
    'wrong recapture': 'Wrong recaptures', 'missed mate': 'Missing mates', promotion: 'Missing promotions',
    opening: 'Opening inaccuracies', middlegame: 'Middlegame mistakes', endgame: 'Endgame mistakes',
    time: 'Time-trouble decisions', white: 'Decisions as White', black: 'Decisions as Black',
    p: 'Pawn-move mistakes', n: 'Knight-move mistakes', b: 'Bishop-move mistakes', r: 'Rook-move mistakes', q: 'Queen-move mistakes',
    bullet: 'Bullet time-control mistakes', blitz: 'Blitz time-control mistakes', rapid: 'Rapid time-control mistakes', classical: 'Classical time-control mistakes', correspondence: 'Correspondence time-control mistakes',
    under1200: 'Against opponents under 1200', '1200to1599': 'Against opponents rated 1200–1599', '1600to1999': 'Against opponents rated 1600–1999', '2000plus': 'Against opponents rated 2000+',
    under5: 'Decisions under five minutes', under1: 'Decisions under one minute',
  };
  const title = labels[group] || `Recurring ${group} mistakes`;
  return `${title} · ${count} ${count === 1 ? 'moment' : 'moments'} across ${games} ${games === 1 ? 'game' : 'games'}`;
}

/**
 * Aggregate only observed moves. Small groups are labelled as early signals;
 * no group is presented as a statistical conclusion without evidence.
 */
export function buildWeaknesses(games, analyses, options = {}) {
  const threshold = Math.max(1, Number(options.threshold) || DEFAULT_SETTINGS.weaknessThreshold);
  const groups = new Map();
  const add = (key, game, move, kind) => {
    if (!groups.has(key)) groups.set(key, { key, kind, moves: [], games: new Set() });
    const group = groups.get(key);
    group.moves.push({ game, move });
    group.games.add(game.id);
  };
  for (const game of games) {
    const analysis = analyses[game.id] || analyses.get?.(game.id);
    if ((analysis?.status && analysis.status !== 'complete') || !analysis?.moves?.length) continue;
    for (const move of analysis.moves || []) {
      if (!game.playerColor || move.color !== game.playerColor) continue;
      if (!['Inaccuracy', 'Mistake', 'Blunder'].includes(move.classification) && !move.missedWin) continue;
      const phase = move.phase || phaseForMove(move.before, move.ply);
      add(`phase:${phase}`, game, move, 'phase');
      if (game.playerColor) add(`color:${game.playerColor === 'w' ? 'white' : 'black'}`, game, move, 'color');
      for (const theme of move.themes || []) add(`theme:${theme}`, game, move, 'theme');
      if (game.opening || game.eco) add(`opening:${game.eco || game.opening}`, game, move, 'opening');
      const piece = movedPieceForMove(move);
      if (piece) add(`piece:${piece}`, game, move, 'piece');
      const speed = game.speed || String(game.timeControlLabel || '').toLowerCase();
      if (speed) add(`speed:${speed}`, game, move, 'speed');
      const opponentBand = opponentStrengthBand(game.opponentRating);
      if (opponentBand) add(`opponent:${opponentBand}`, game, move, 'opponent');
      if (move.clockRemaining != null) {
        const seconds = Number(move.clockRemaining);
        if (Number.isFinite(seconds) && seconds < 60) add('time:under1', game, move, 'time');
        else if (Number.isFinite(seconds) && seconds < 300) add('time:under5', game, move, 'time');
      }
    }
  }
  const weaknesses = [...groups.values()].filter((group) => group.moves.length >= threshold).map((group) => {
    const moves = group.moves;
    const averageLoss = moves.reduce((sum, item) => sum + (Number(item.move.cpLoss) || 0), 0) / moves.length;
    const kindLabel = group.kind === 'theme' ? group.key.slice(6) : group.kind === 'phase' ? group.key.slice(6) : group.key.split(':').slice(1).join(':');
    return {
      id: group.key,
      kind: group.kind,
      group: kindLabel,
      title: weaknessTitle(kindLabel, moves.length, group.games.size),
      count: moves.length,
      gameCount: group.games.size,
      averageLoss: Math.round(averageLoss),
      severity: Math.round((moves.length / Math.max(1, group.games.size)) * 100 + averageLoss / 20),
      confidence: moves.length >= 10 || group.games.size >= 15 ? 'established' : 'early signal',
      evidence: moves.slice().sort((a, b) => (b.move.cpLoss || 0) - (a.move.cpLoss || 0)).slice(0, 12).map(({ game, move }) => evidenceForMove(game, move)),
      action: group.kind === 'time' ? 'Review your last five positions with less than five minutes left.'
        : `Practice ${moves.length} observed ${kindLabel} moment${moves.length === 1 ? '' : 's'} and compare the engine line.`,
    };
  }).sort((a, b) => b.severity - a.severity || b.count - a.count);
  return weaknesses;
}

export function buildReport(games, analyses, filters = {}) {
  const filtered = filterGames(games, filters);
  const analyzed = filtered.filter((game) => { const analysis = analyses[game.id]; return game.playerColor && analysis && (analysis.status === 'complete' || (!analysis.status && analysis.moves?.length)); });
  const playerMoves = [];
  const gameSummaries = [];
  const trend = [];
  const openings = new Map();
  const resultSplit = { win: 0, loss: 0, draw: 0, unknown: 0 };
  const resultSplitByColor = {
    w: { win: 0, loss: 0, draw: 0, unknown: 0 },
    b: { win: 0, loss: 0, draw: 0, unknown: 0 },
  };
  let totalAcpl = 0;
  let acplGames = 0;
  let totalBlunders = 0;
  for (const game of analyzed) {
    const analysis = analyses[game.id];
    const moves = (analysis.moves || []).filter((move) => game.playerColor && move.color === game.playerColor);
    const acpl = analysisAcpl(analysis, game.playerColor);
    const blunders = analysisBlunders(analysis, game.playerColor);
    if (acpl != null) { totalAcpl += acpl; acplGames++; }
    totalBlunders += blunders;
    const resultKey = game.resultForPlayer || 'unknown';
    resultSplit[resultKey] = (resultSplit[resultKey] || 0) + 1;
    if (resultSplitByColor[game.playerColor]) resultSplitByColor[game.playerColor][resultKey] = (resultSplitByColor[game.playerColor][resultKey] || 0) + 1;
    for (const move of moves) playerMoves.push({ game, move: { ...move, phase: move.phase || phaseForMove(move.before, move.ply) } });
    const keyMoment = (analysis.moves || []).filter((move) => game.playerColor && move.color === game.playerColor)
      .sort((a, b) => (b.cpLoss || 0) - (a.cpLoss || 0))[0] || null;
    gameSummaries.push({
      gameId: game.id, url: game.url, opponent: game.opponent, date: game.date, result: game.resultForPlayer,
      acpl: acpl == null ? null : Math.round(acpl), blunders, keyMoment: keyMoment ? evidenceForMove(game, keyMoment) : null,
    });
    trend.push({ date: game.date, gameId: game.id, acpl: acpl == null ? null : Math.round(acpl), blunders });
    const opening = game.opening || game.eco || 'Unknown opening';
    const openingKey = `${game.playerColor || 'unknown'}:${opening}`;
    if (!openings.has(openingKey)) openings.set(openingKey, { name: opening, eco: game.eco, color: game.playerColor || 'unknown', games: 0, wins: 0, draws: 0, losses: 0, acplTotal: 0, acplGames: 0 });
    const entry = openings.get(openingKey);
    entry.games++;
    if (game.resultForPlayer === 'win') entry.wins++;
    else if (game.resultForPlayer === 'draw') entry.draws++;
    else if (game.resultForPlayer === 'loss') entry.losses++;
    if (acpl != null) { entry.acplTotal += acpl; entry.acplGames++; }
  }
  trend.sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));
  const weaknesses = buildWeaknesses(analyzed, analyses, { threshold: filters.weaknessThreshold });
  const openingRepertoire = [...openings.values()].map((entry) => ({
    ...entry, acpl: entry.acplGames ? Math.round(entry.acplTotal / entry.acplGames) : null,
    winRate: entry.games ? Math.round((entry.wins / entry.games) * 100) : 0,
    observedLosingRecord: entry.games >= 3 && entry.losses > entry.wins,
  })).sort((a, b) => b.games - a.games).slice(0, 10);
  const dates = analyzed.map((game) => game.date).filter(Boolean).sort();
  const engines = [...new Set(analyzed.map((game) => analyses[game.id]?.engine).filter(Boolean))];
  const trainingPlan = [];
  if (weaknesses[0]) trainingPlan.push(weaknesses[0].action);
  if (weaknesses[1]) trainingPlan.push(weaknesses[1].action);
  const reviewCount = Math.min(5, gameSummaries.filter((game) => game.keyMoment).length);
  if (reviewCount) trainingPlan.push(`Review your last ${reviewCount} key moment${reviewCount === 1 ? '' : 's'} before your next game.`);
  const observedThemes = Object.entries(playerMoves.reduce((counts, { move }) => {
    if (['Inaccuracy', 'Mistake', 'Blunder'].includes(move.classification)) for (const theme of move.themes || []) counts[theme] = (counts[theme] || 0) + 1;
    return counts;
  }, {})).sort((a, b) => b[1] - a[1]);
  if (observedThemes[0]) trainingPlan.push(`Practice the observed ${observedThemes[0][0]} pattern with a themed puzzle, then compare the engine line.`);
  if (trainingPlan.length < 3 && analyzed.length) trainingPlan.push('Analyze additional games before treating an early signal as a stable pattern.');
  if (trainingPlan.length < 3 && analyzed.length) trainingPlan.push('Use the report filters to compare your results by color and time control.');
  if (!trainingPlan.length && analyzed.length) trainingPlan.push('Analyze more games to reveal a repeatable pattern; one game is not enough for a weakness conclusion.');
  trainingPlan.splice(5);
  const overallAcpl = acplGames ? Math.round(totalAcpl / acplGames) : null;
  return {
    id: `report-${Date.now()}`,
    createdAt: new Date().toISOString(),
    filters: { ...filters },
    overview: {
      gamesAnalyzed: analyzed.length,
      gamesInFilter: filtered.length,
      dateFrom: dates[0] || null,
      dateTo: dates[dates.length - 1] || null,
      acpl: overallAcpl,
      acplByColor: Object.fromEntries(['w', 'b'].map((color) => {
        const values = analyzed.filter((game) => game.playerColor === color).map((game) => analysisAcpl(analyses[game.id], color)).filter((value) => value != null);
        return [color, values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null];
      })),
      resultSplit,
      resultSplitByColor,
      winRate: (resultSplit.win + resultSplit.loss + resultSplit.draw) ? Math.round((resultSplit.win / (resultSplit.win + resultSplit.loss + resultSplit.draw)) * 100) : null,
      winRateByColor: Object.fromEntries(['w', 'b'].map((color) => {
        const split = resultSplitByColor[color];
        const total = split.win + split.loss + split.draw;
        return [color, total ? Math.round((split.win / total) * 100) : null];
      })),
      blundersPerGame: analyzed.length ? Math.round((totalBlunders / analyzed.length) * 10) / 10 : null,
      engines,
    },
    trend,
    phaseCounts: Object.fromEntries(['opening', 'middlegame', 'endgame'].map((phase) => [phase, playerMoves.filter(({ move }) => move.phase === phase && ['Inaccuracy', 'Mistake', 'Blunder'].includes(move.classification)).length])),
    themeCounts: Object.fromEntries([...new Set(playerMoves.filter(({ move }) => ['Inaccuracy', 'Mistake', 'Blunder'].includes(move.classification)).flatMap(({ move }) => move.themes || []))].map((theme) => [theme, playerMoves.filter(({ move }) => ['Inaccuracy', 'Mistake', 'Blunder'].includes(move.classification) && (move.themes || []).includes(theme)).length])),
    weaknesses,
    openingRepertoire,
    perGame: gameSummaries.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)),
    trainingPlan,
    insufficientEvidence: analyzed.length < 2,
  };
}

export function reportMarkdown(report, player = null) {
  const lines = [
    `# Postmortem report${player ? ` — ${player.username}` : ''}`,
    '',
    `Generated ${formatDate(report.createdAt, true)}`,
    '',
    '## Overview',
    '',
    `- Games analyzed: **${report.overview.gamesAnalyzed}**`,
    `- Date range: ${report.overview.dateFrom ? `${formatDate(report.overview.dateFrom)} – ${formatDate(report.overview.dateTo)}` : 'No dated games'}`,
    `- Average centipawn loss: **${report.overview.acpl ?? 'Not available'}**`,
    `- Win rate: **${report.overview.winRate == null ? 'Not available' : `${report.overview.winRate}%`}**`,
    `- Blunders / mistakes per game: **${report.overview.blundersPerGame ?? 'Not available'}**`,
    `- Engine: ${report.overview.engines.join(', ') || 'Not available'}`,
    '',
    '## Ranked weaknesses',
    '',
  ];
  if (!report.weaknesses.length) lines.push('No weakness group has reached the evidence threshold yet. More analyzed games are needed.');
  for (const weakness of report.weaknesses) {
    lines.push(`### ${weakness.title}`, '', `${weakness.confidence === 'early signal' ? 'Early signal — ' : ''}average centipawn loss in this group: **${weakness.averageLoss}**.`, '', weakness.action, '');
    for (const evidence of weakness.evidence.slice(0, 5)) lines.push(`- [${evidence.san || 'Move'} · move ${evidence.moveNumber}](${evidence.url || `#${evidence.gameId}`}) — ${evidence.fen}`);
    lines.push('');
  }
  lines.push('## Opening repertoire', '');
  if (!report.openingRepertoire.length) lines.push('No analyzed openings in this report.');
  for (const opening of report.openingRepertoire) lines.push(`- **${opening.name}** (${colorName(opening.color)}) — ${opening.games} games, ${opening.wins}W/${opening.draws}D/${opening.losses}L, ACPL ${opening.acpl ?? 'n/a'}${opening.observedLosingRecord ? ', observed losing record' : ''}`);
  lines.push('', '## Training plan', '');
  for (const action of report.trainingPlan) lines.push(`- ${action}`);
  lines.push('', '## Per-game summary', '');
  for (const game of report.perGame) lines.push(`- ${game.url ? `[${game.opponent}](${game.url})` : game.opponent} — ${resultLabel(game.result)}, ACPL ${game.acpl ?? 'n/a'}${game.keyMoment ? `, key moment ${game.keyMoment.san} (move ${game.keyMoment.moveNumber})` : ''}`);
  lines.push('', '_Generated from imported games and engine analysis stored on this device._', '');
  return lines.join('\n');
}

export function annotatePgn(game, analysis) {
  const headers = {
    Event: game.headers?.Event || 'Postmortem annotated game', Site: game.url || game.headers?.Site || '',
    Date: game.headers?.Date || (game.date ? game.date.slice(0, 10).replace(/-/g, '.') : '????.??.??'),
    White: game.white?.name || 'White', Black: game.black?.name || 'Black', Result: game.result || '*',
    ...(game.initialFen && game.initialFen !== DEFAULT_POSITION ? { SetUp: '1', FEN: game.initialFen } : {}),
  };
  const byPly = new Map((analysis?.moves || []).map((move) => [move.ply, move]));
  const annotated = (game.moves || []).map((move) => {
    const result = byPly.get(move.ply);
    if (!result) return move.san;
    const evaluation = result.beforeCp == null ? '' : ` [%eval ${(result.beforeCp / 100).toFixed(2)}]`;
    const comment = `{Postmortem: ${result.classification}; cp loss ${result.cpLoss ?? 'n/a'}${result.bestSan ? `; best ${result.bestSan}` : ''}${evaluation}}`;
    return `${move.san} ${comment}`;
  });
  return movesToPgn(annotated.map((san, index) => ({ ...game.moves[index], san })), headers, game.result || '*');
}

function uciFromMove(move) {
  return move.uci || `${move.from || ''}${move.to || ''}${move.promotion || ''}`;
}

export function puzzleFromMove(game, move) {
  const engineBestUci = move?.bestUci || move?.bestMove || '';
  if (!game || !move?.before || !engineBestUci || engineBestUci === uciFromMove(move)) return null;
  if (!['Mistake', 'Blunder'].includes(move.classification) && !move.missedWin) return null;
  const line = (move.bestLineUci?.length ? move.bestLineUci : [engineBestUci]).slice(0, 4);
  let chess;
  const solution = [];
  const solutionSan = [];
  try {
    chess = new Chess(move.before);
    for (const uci of line) {
      const played = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
      solution.push(`${played.from}${played.to}${played.promotion || ''}`);
      solutionSan.push(played.san);
    }
  } catch {
    return null; // Never offer a puzzle whose engine line cannot be replayed.
  }
  if (!solution.length) return null;
  const tactical = (move.themes || []).length > 0 || /[x+#]/.test(move.bestSan || '') || /=[QRBN]/.test(move.bestSan || '');
  if (!tactical) return null;
  const themes = [...new Set([
    ...(move.themes || []),
    ...(move.bestSan?.includes('x') ? ['capture'] : []),
    ...(move.bestSan?.includes('#') ? ['missed mate'] : []),
  ])];
  const theme = themes[0] || 'best move';
  const playerRating = Number(game.playerRating);
  const rating = Number.isFinite(playerRating) && playerRating > 0
    ? Math.round(playerRating)
    : null;
  return {
    id: `postmortem:${game.playerId || 'unknown'}:${game.id}:${move.ply}`,
    fen: move.before,
    solution,
    solutionSan,
    requiredMoves: 1,
    theme,
    themes,
    rating,
    source: 'postmortem',
    playerId: game.playerId,
    sourceGameId: game.id,
    gameUrl: game.url,
    moveNumber: move.moveNumber,
    explanation: `The engine preferred ${move.bestSan || move.bestUci} instead of ${move.san}. Saved line: ${solutionSan.join(' ')}. Centipawn loss: ${move.cpLoss ?? 'unavailable'}.`,
    createdAt: new Date().toISOString(),
  };
}

export function generatePuzzles(games, analyses) {
  const puzzles = [];
  const seen = new Set();
  for (const game of games) {
    const analysis = analyses[game.id];
    if (!analysis?.moves || (analysis.status && analysis.status !== 'complete')) continue;
    for (const move of analysis.moves) {
      if (!game.playerColor || move.color !== game.playerColor) continue;
      const puzzle = puzzleFromMove(game, move);
      if (puzzle && !seen.has(puzzle.id)) { puzzles.push(puzzle); seen.add(puzzle.id); }
    }
  }
  return puzzles.sort((a, b) => {
    if (a.rating == null && b.rating == null) return 0;
    if (a.rating == null) return 1;
    if (b.rating == null) return -1;
    return b.rating - a.rating;
  });
}

export function schedulePuzzle(progress = {}, solved = true, now = Date.now()) {
  const ease = Number(progress.ease) || 2.5;
  const interval = Number(progress.interval) || 0;
  const nextEase = solved ? Math.max(1.3, ease + 0.15) : Math.max(1.3, ease - 0.2);
  const nextInterval = solved ? Math.max(1, Math.round((interval || 1) * nextEase)) : 0;
  return {
    ...progress,
    ease: Math.round(nextEase * 100) / 100,
    interval: nextInterval,
    due: solved ? now + nextInterval * 86400000 : now,
    lastReviewed: now,
    reviews: (Number(progress.reviews) || 0) + 1,
    correct: (Number(progress.correct) || 0) + (solved ? 1 : 0),
  };
}

export function parseLichessPuzzlePayload(payload) {
  const puzzle = payload?.puzzle || payload?.daily?.puzzle || payload?.daily || payload;
  if (!puzzle || !Array.isArray(puzzle.solution) || !puzzle.solution.length) throw new Error('Lichess returned an unrecognized daily puzzle payload.');
  let fen = puzzle.fen;
  // Older API responses omit FEN and provide the source game's movetext instead.
  // Reconstruct only a prefix for which the complete supplied solution is legal.
  if (!fen && (payload?.game?.pgn || puzzle.game?.pgn)) {
    try {
      const source = parsePgn(payload.game?.pgn || puzzle.game.pgn);
      const initialPly = Number.isFinite(Number(puzzle.initialPly)) ? Number(puzzle.initialPly) : Math.max(0, source.moves.length - 1);
      const candidates = [...new Set([initialPly + 1, initialPly, initialPly + 2, source.moves.length])].filter((count) => count >= 0 && count <= source.moves.length);
      for (const count of candidates) {
        const chess = new Chess(source.initialFen);
        for (let index = 0; index < count; index++) moveFromUciForCore(chess, source.moves[index].uci);
        const candidate = chess.fen();
        const verification = new Chess(candidate);
        let valid = true;
        for (const uci of puzzle.solution) {
          try { moveFromUciForCore(verification, String(uci)); } catch { valid = false; break; }
        }
        if (valid) { fen = candidate; break; }
      }
    } catch { /* The explicit error below is more honest than showing a bad board. */ }
  }
  if (!fen) throw new Error('Lichess daily puzzle did not include a FEN, and its source PGN could not be reconstructed.');
  const solution = puzzle.solution.map(String);
  const solutionSan = [];
  try {
    const chess = new Chess(fen);
    for (const uci of solution) solutionSan.push(moveFromUciForCore(chess, uci).san);
  } catch { /* The UI still shows UCI if a future API variant uses another notation. */ }
  const game = payload?.game || puzzle.game;
  return {
    id: `lichess:daily:${puzzle.id || puzzle.realId || fen.slice(0, 20)}`,
    fen,
    solution,
    solutionSan,
    requiredMoves: solution.length,
    theme: Array.isArray(puzzle.themes) ? puzzle.themes[0] : (puzzle.theme || 'daily'),
    rating: puzzle.rating || null,
    source: 'lichess-daily',
    gameUrl: game?.id ? `https://lichess.org/${game.id}` : (puzzle.gameId ? `https://lichess.org/${puzzle.gameId}` : null),
    explanation: 'Daily puzzle supplied by the public Lichess API.',
  };
}

function moveFromUciForCore(chess, uci) {
  return chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
}

export function downloadText(filename, text, type = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
