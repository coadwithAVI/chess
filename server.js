import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateSharedReviewPayload, REVIEW_KEY_PREFIX } from './review.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const MAX_LOOKUP_KEYS = 500;
const PUBLIC_ROOT_FILES = new Set(['index.html', 'app.js', 'core.js', 'review.js', 'tactics.js', 'board-assets.js', 'sw.js', 'postmortem.html']);
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.css': 'text/css; charset=utf-8',
};

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Accept',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Cache-Control': 'no-store',
  };
}

function sendJson(req, res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { ...corsHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function readJson(req) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_BODY_BYTES) throw httpError(413, 'The review payload is too large.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw httpError(413, 'The review payload is too large.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw httpError(400, 'The request body must be valid JSON.'); }
}

/** Atomic, persistent storage for public completed reviews only. */
export class ReviewStore {
  constructor(directory) {
    this.directory = directory;
    this.reviewsDirectory = path.join(directory, 'reviews');
    this.ready = fsp.mkdir(this.reviewsDirectory, { recursive: true });
  }

  fileFor(key) {
    const digest = crypto.createHash('sha256').update(key).digest('hex');
    return path.join(this.reviewsDirectory, `${digest}.json`);
  }

  async get(key) {
    await this.ready;
    let text;
    try { text = await fsp.readFile(this.fileFor(key), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    let record;
    try { record = JSON.parse(text); }
    catch { throw new Error('A saved review file is corrupt.'); }
    // Never return a record whose opaque key does not match its filename.
    const clean = validateSharedReviewPayload({ key: record.key, review: record.review });
    if (clean.key !== key) return null;
    return { ...clean, sharedAt: record.sharedAt || null };
  }

  async put(payload) {
    await this.ready;
    const record = { ...payload, sharedAt: new Date().toISOString() };
    const destination = this.fileFor(payload.key);
    const temporary = `${destination}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(temporary, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
      await fsp.rename(temporary, destination);
    } catch (error) {
      await fsp.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    return record;
  }
}

const rateBuckets = new Map();
function allowRequest(req) {
  const now = Date.now();
  const windowMs = 60_000;
  const ip = req.socket.remoteAddress || 'unknown';
  const bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.startedAt >= windowMs) {
    rateBuckets.set(ip, { startedAt: now, count: 1 });
    return true;
  }
  if (bucket.count >= 240) return false;
  bucket.count++;
  return true;
}

function validLookupKey(key) {
  return typeof key === 'string' && key.startsWith(REVIEW_KEY_PREFIX) && key.length <= 65536;
}

async function handleApi(req, res, pathname, reviewStore) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/health') {
    sendJson(req, res, 200, { ok: true, service: 'postmortem-review-store' });
    return true;
  }
  if (!pathname.startsWith('/api/')) return false;
  if (!allowRequest(req)) {
    res.setHeader('Retry-After', '60');
    sendJson(req, res, 429, { error: { code: 'rate_limited', message: 'Too many review requests. Retry after 60 seconds.' } });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/reviews/lookup') {
    const body = await readJson(req);
    if (!Array.isArray(body.keys) || !body.keys.length || body.keys.length > MAX_LOOKUP_KEYS || !body.keys.every(validLookupKey)) {
      throw httpError(400, `Provide between 1 and ${MAX_LOOKUP_KEYS} valid review keys.`);
    }
    const records = await Promise.all(body.keys.map((key) => reviewStore.get(key)));
    sendJson(req, res, 200, { reviews: records.filter(Boolean) });
    return true;
  }
  if ((req.method === 'PUT' || req.method === 'POST') && pathname === '/api/reviews') {
    let payload;
    try { payload = validateSharedReviewPayload(await readJson(req)); }
    catch (error) { throw httpError(400, error.message); }
    const record = await reviewStore.put(payload);
    sendJson(req, res, 200, { ok: true, key: record.key, sharedAt: record.sharedAt });
    return true;
  }
  throw httpError(404, 'Review API endpoint not found.');
}

function publicFile(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); }
  catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  if (relative.split('/').includes('..')) return null;
  if (PUBLIC_ROOT_FILES.has(relative)) return relative;
  if (relative.startsWith('vendor/') || relative.startsWith('assets/')) return relative;
  return null;
}

async function serveStatic(req, res, pathname) {
  const relative = publicFile(pathname);
  if (!relative) return false;
  const filename = path.resolve(ROOT, relative);
  if (filename !== ROOT && !filename.startsWith(`${ROOT}${path.sep}`)) return false;
  let stat;
  try { stat = await fsp.stat(filename); }
  catch { return false; }
  if (!stat.isFile()) return false;
  const extension = path.extname(filename).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[extension] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') { res.end(); return true; }
  fs.createReadStream(filename).pipe(res);
  return true;
}

export function createPostmortemServer({ dataDir = process.env.DATA_DIR || path.join(os.tmpdir(), 'postmortem-reviews') } = {}) {
  const reviewStore = new ReviewStore(dataDir);
  const server = http.createServer(async (req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url || '/', 'http://postmortem.internal').pathname; }
    catch { sendJson(req, res, 400, { error: { message: 'Invalid request URL.' } }); return; }
    try {
      if (pathname.startsWith('/api/') && await handleApi(req, res, pathname, reviewStore)) return;
      if ((req.method === 'GET' || req.method === 'HEAD') && await serveStatic(req, res, pathname)) return;
      if (pathname.startsWith('/api/')) sendJson(req, res, 404, { error: { message: 'Review API endpoint not found.' } });
      else sendJson(req, res, 404, { error: { message: 'Not found.' } });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error('Postmortem server error:', error.message);
      if (!res.headersSent) sendJson(req, res, status, { error: { code: error.code || 'request_failed', message: status >= 500 ? 'The review service could not complete this request.' : error.message } });
      else res.end();
    }
  });
  server.reviewStore = reviewStore;
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const port = Number(process.env.PORT) || 8000;
  const server = createPostmortemServer();
  server.listen(port, '0.0.0.0', () => console.log(`Postmortem listening on 0.0.0.0:${port}; review data: ${server.reviewStore.directory}`));
}
