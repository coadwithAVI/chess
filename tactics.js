import { Chess } from './vendor/chess.js';

const PIECE_NAMES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

function pieceName(piece) {
  return piece ? PIECE_NAMES[piece.type] || piece.type || 'piece' : 'piece';
}

function colorName(color) {
  return color === 'w' ? 'white' : color === 'b' ? 'black' : 'unknown';
}

function uciFromVerbose(move) {
  return `${move.from}${move.to}${move.promotion || ''}`;
}

/** Replay only legal UCI moves; never present an invalid saved line as fact. */
export function replayLine(fen, ucis, maxMoves = 8) {
  let chess;
  try { chess = new Chess(fen); }
  catch { return { moves: [], fen: String(fen || ''), complete: false, truncated: false }; }
  const requested = (Array.isArray(ucis) ? ucis : []).slice(0, maxMoves).map(String);
  const moves = [];
  let valid = true;
  for (const uci of requested) {
    if (!UCI.test(uci)) { valid = false; break; }
    const color = chess.turn();
    const moveNumber = Number(chess.fen().split(' ')[5]) || 1;
    const fromPiece = chess.get(uci.slice(0, 2));
    let targetSquare = uci.slice(2, 4);
    let targetPiece = chess.get(targetSquare);
    // En passant has an empty destination square; the captured pawn is behind it.
    if (!targetPiece && fromPiece?.type === 'p' && uci[0] !== uci[2]) {
      targetSquare = `${uci[2]}${uci[1]}`;
      targetPiece = chess.get(targetSquare);
    }
    let played;
    try {
      played = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
    } catch {
      valid = false;
      break;
    }
    if (!targetPiece && played.captured) targetPiece = { type: played.captured, color: color === 'w' ? 'b' : 'w' };
    moves.push({
      san: played.san,
      uci: `${played.from}${played.to}${played.promotion || ''}`,
      from: played.from,
      to: played.to,
      color,
      moveNumber,
      label: `${moveNumber}${color === 'w' ? '.' : '…'}`,
      captured: played.captured || null,
      byPiece: fromPiece,
      targetPiece,
      targetSquare: played.captured ? targetSquare : null,
      check: played.san.includes('+'),
      mate: played.san.includes('#'),
    });
  }
  return {
    moves,
    fen: chess.fen(),
    complete: valid && moves.length === requested.length,
    truncated: (Array.isArray(ucis) ? ucis.length : 0) > maxMoves,
  };
}

export function formatLine(moves) {
  return (moves || []).map((move) => `${move.label} ${move.san}`).join(' ');
}

/** Return one real legal capture, preferring the most valuable captured piece. */
export function findLegalCapture(fen) {
  try {
    const chess = new Chess(fen);
    const captures = chess.moves({ verbose: true }).filter((move) => move.captured);
    if (!captures.length) return null;
    captures.sort((a, b) => (PIECE_VALUES[b.captured] || 0) - (PIECE_VALUES[a.captured] || 0));
    return replayLine(fen, [uciFromVerbose(captures[0])], 1).moves[0] || null;
  } catch {
    return null;
  }
}

function bestMoveIdea(move) {
  if (!move?.san) return 'No engine best move is saved for this position.';
  if (move.mate) return `${move.san} is the engine’s mating move; the saved line shows the forcing finish.`;
  const reasons = [];
  if (move.captured) reasons.push(`wins the ${colorName(move.targetPiece?.color)} ${pieceName(move.targetPiece)}`);
  if (move.check) reasons.push('gives check and forces a response');
  if (move.san.includes('=')) reasons.push('promotes the pawn');
  // Development and central pawn advances are derived from the legal move,
  // not from a heuristic tag attached to a different move.
  if (!reasons.length && move.byPiece) {
    const homeRank = move.color === 'w' ? 1 : 8;
    const fromRank = Number(move.from[1]);
    const toRank = Number(move.to[1]);
    if (['n', 'b'].includes(move.byPiece.type) && fromRank === homeRank && toRank !== fromRank) {
      reasons.push(`develops the ${colorName(move.color)} ${pieceName(move.byPiece)}`);
    } else if (move.byPiece.type === 'p' && ((move.color === 'w' && toRank >= 4) || (move.color === 'b' && toRank <= 5))) {
      reasons.push('advances a pawn toward the center');
    }
  }
  if (reasons.length) return `${move.san} ${reasons.join(' and ')}.`;
  return `The engine prefers ${move.san}; compare its saved reply line with the move played.`;
}

function captureDescription(move) {
  if (!move?.captured) return '';
  const target = move.targetPiece ? `${colorName(move.targetPiece.color)} ${pieceName(move.targetPiece)}` : 'piece';
  return `${move.san} captures the ${target} on ${move.targetSquare || move.to}`;
}

function playedUci(move) {
  if (!move) return '';
  if (move.uci) return String(move.uci);
  return move.from && move.to ? `${move.from}${move.to}${move.promotion || ''}` : '';
}

/**
 * Build a review explanation exclusively from a position and saved engine data.
 * `positionEval` is the evaluation after the displayed played move; its PV is
 * therefore the opponent's response. `beforeEval`/playedAnalysis describe the
 * engine choice before that move. No new engine search or invented tactic is
 * performed here.
 */
export function buildTacticalReview({
  fen,
  playedMove = null,
  playedAnalysis = null,
  positionEval = null,
  beforeEval = null,
} = {}) {
  const currentFen = fen || playedMove?.after || playedMove?.before || new Chess().fen();
  const bestFen = playedMove?.before || currentFen;
  const bestEval = playedMove ? beforeEval : (positionEval || beforeEval);
  const savedBestUcis = playedAnalysis?.bestLineUci?.length
    ? playedAnalysis.bestLineUci
    : bestEval?.pv?.length
      ? bestEval.pv
      : bestEval?.bestLineUci?.length
        ? bestEval.bestLineUci
        : bestEval?.bestMove ? [bestEval.bestMove] : [];
  const bestReplay = replayLine(bestFen, savedBestUcis, 8);
  const savedBestSan = playedAnalysis?.bestSan || bestEval?.bestSan || '';
  const bestMove = bestReplay.moves[0] || (savedBestSan ? {
    san: savedBestSan,
    uci: savedBestUcis[0] || '',
    captured: null,
    check: savedBestSan.includes('+'),
    mate: savedBestSan.includes('#'),
  } : null);
  const themes = [...new Set([...(playedAnalysis?.themes || []), ...(positionEval?.themes || [])])];
  const bestIdea = bestMoveIdea(bestMove);

  const afterReplay = playedMove && positionEval?.pv?.length
    ? replayLine(currentFen, positionEval.pv, 8)
    : { moves: [], complete: true, truncated: false };
  let captureLine = [];
  let captureSource = null;
  const engineCaptureIndex = afterReplay.moves.findIndex((move) => move.captured);
  if (engineCaptureIndex >= 0) {
    captureLine = afterReplay.moves.slice(0, engineCaptureIndex + 1);
    captureSource = 'engine';
  } else if (!playedMove) {
    const bestCaptureIndex = bestReplay.moves.findIndex((move) => move.captured);
    if (bestCaptureIndex >= 0) {
      captureLine = bestReplay.moves.slice(0, bestCaptureIndex + 1);
      captureSource = 'engine';
    }
  }
  if (!captureLine.length && playedMove) {
    const legalCapture = findLegalCapture(currentFen);
    if (legalCapture) {
      captureLine = [legalCapture];
      captureSource = 'legal';
    }
  }
  const capture = captureLine.find((move) => move.captured) || null;

  const playedReplay = playedMove && playedUci(playedMove) && playedMove.before
    ? replayLine(playedMove.before, [playedUci(playedMove)], 1)
    : { moves: [], complete: false };
  const playedCapture = playedReplay.moves[0]?.captured ? playedReplay.moves[0] : null;
  const classification = playedAnalysis?.classification || null;
  const isMistake = ['Inaccuracy', 'Mistake', 'Blunder'].includes(classification) || Boolean(playedAnalysis?.missedWin);
  const cpLoss = playedAnalysis && Number.isFinite(Number(playedAnalysis.cpLoss)) ? Number(playedAnalysis.cpLoss) : null;
  const explanation = [];

  if (playedMove) {
    if (playedAnalysis) {
      if (isMistake) {
        explanation.push(`The saved analysis classifies ${playedMove.san} as ${String(classification || 'a mistake').toLowerCase()}${cpLoss != null ? ` with ${cpLoss} cp loss` : ''}.`);
      } else if (bestMove?.san && playedMove.san === bestMove.san) {
        explanation.push(`${playedMove.san} matches the engine’s saved choice.`);
      }
    }
    if (bestMove?.san) {
      const comparison = playedMove.san === bestMove.san
        ? `Before ${playedMove.san}, the engine’s saved choice was ${bestMove.san}.`
        : `Before ${playedMove.san}, the engine preferred ${bestMove.san} over ${playedMove.san}.`;
      explanation.push(`${comparison} ${bestIdea}`);
    } else {
      explanation.push(`No saved engine best move is available for the position before ${playedMove.san}.`);
    }
  } else if (bestMove) {
    explanation.push(`Best-move idea: ${bestIdea}`);
  }
  if (playedCapture) explanation.push(`The played move captures the ${colorName(playedCapture.targetPiece?.color)} ${pieceName(playedCapture.targetPiece)} on ${playedCapture.targetSquare}.`);
  if (capture) {
    const source = captureSource === 'legal'
      ? `After ${playedMove?.san || 'this position'}, a legal capture is available now`
      : playedMove
        ? `After ${playedMove.san}, the saved engine response includes a capture`
        : 'The saved engine line includes a capture';
    explanation.push(`${source}: ${formatLine(captureLine)}. ${captureDescription(capture)}.`);
  } else if (isMistake && themes.includes('hanging piece')) {
    explanation.push('The saved heuristic flags an exposed piece, but the saved response line contains no capture; no capture is claimed here.');
  }

  const derivedThemes = [...themes];
  if (playedCapture || capture || /x/.test(bestMove?.san || playedAnalysis?.bestSan || '')) derivedThemes.push('capture');
  if (bestMove?.check) derivedThemes.push('check');
  if (bestMove?.mate) derivedThemes.push('missed mate');

  return {
    bestMove,
    bestLine: bestReplay.moves,
    bestLineText: bestReplay.moves.length
      ? formatLine(bestReplay.moves)
      : Array.isArray(playedAnalysis?.bestLine) ? playedAnalysis.bestLine.join(' ') : '',
    bestLineVerified: bestReplay.complete && !bestReplay.truncated && bestReplay.moves.length > 0,
    bestLineTruncated: bestReplay.truncated,
    bestIdea,
    afterLine: afterReplay.moves,
    afterLineVerified: afterReplay.complete && !afterReplay.truncated && afterReplay.moves.length > 0,
    afterLineTruncated: afterReplay.truncated,
    captureLine,
    capture,
    captureSource,
    playedCapture,
    playedCaptureLine: playedCapture ? [playedCapture] : [],
    explanation: explanation.join(' '),
    themes: [...new Set(derivedThemes)],
    classification,
    cpLoss,
    isMistake,
  };
}
