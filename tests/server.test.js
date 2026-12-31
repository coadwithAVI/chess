import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gameFromPgn } from '../core.js';
import { reviewRecordForAnalysis } from '../review.js';
import { createPostmortemServer } from '../server.js';

function fixtureRecord() {
  const game = gameFromPgn('1. e4 e5 *', 'Alice', 'pgn');
  const moves = game.moves.map((move) => ({ ...move, classification: 'Best', cpLoss: 0 }));
  const evals = game.moves.map((move) => ({ fen: move.before, cp: 20, mate: null, bestMove: move.uci, pv: [move.uci], depth: 10, nodes: 10, time: 1 }));
  evals.push({ fen: game.finalFen, cp: -20, mate: null, bestMove: '', pv: [], depth: 10, nodes: 10, time: 1 });
  return reviewRecordForAnalysis(game, {
    gameId: game.id, playerId: game.playerId, engine: 'Stockfish test', depth: 10,
    status: 'complete', completedAt: '2026-01-01T00:00:00.000Z', moves, evals,
  });
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  if (!server?.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

test('Render API stores, strips, looks up, and persists completed reviews', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'postmortem-review-test-'));
  let server = createPostmortemServer({ dataDir: directory });
  let base = await listen(server);
  t.after(async () => { await close(server); await rm(directory, { recursive: true, force: true }); });
  const record = fixtureRecord();
  assert.ok(record);

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const put = await fetch(`${base}/api/reviews`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(record),
  });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).ok, true);

  const lookup = async (origin) => {
    const response = await fetch(`${origin}/api/reviews/lookup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: [record.key, 'postmortem-review-v1:not-present'] }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await lookup(base);
  assert.equal(first.reviews.length, 1);
  assert.equal(first.reviews[0].key, record.key);
  assert.equal(first.reviews[0].playerId, undefined);
  assert.equal(first.reviews[0].review.pgn, undefined);
  assert.equal(first.reviews[0].review.moves[0].clockRemaining, undefined);

  await close(server);
  server = createPostmortemServer({ dataDir: directory });
  base = await listen(server);
  const afterRestart = await lookup(base);
  assert.equal(afterRestart.reviews.length, 1);
  assert.equal(afterRestart.reviews[0].review.engine, 'Stockfish test');

  const invalid = await fetch(`${base}/api/reviews`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...record, review: { ...record.review, status: 'paused' } }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await import('../review.js')).isCompleteAnalysis({ status: 'paused' }), false);

  const staticResponse = await fetch(`${base}/review.js`);
  assert.equal(staticResponse.status, 200);
  assert.match(await staticResponse.text(), /reviewKeyForGame/);
  assert.equal((await fetch(`${base}/server.js`)).status, 404);
  assert.equal((await fetch(`${base}/vendor/%2e%2e/server.js`)).status, 404);

  const preflight = await fetch(`${base}/api/reviews/lookup`, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
});
