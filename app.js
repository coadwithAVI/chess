import { Chess, DEFAULT_POSITION } from './vendor/chess.js';
import { PIECE_URLS, WOOD_URLS } from './board-assets.js';
import {
  ENGINE_NAME, DEFAULT_SETTINGS, clamp, normalizeUsername, playerId, colorName,
  cpToWinPercent, scoreToCp, formatCp, formatDate, resultLabel,
  parsePgn, normalizeChessComGame, normalizeLichessGame, gameFromPgn,
  phaseForMove, detectTacticalThemes, classifyMove, analysisAcpl, analysisBlunders, filterGames,
  buildReport, reportMarkdown, annotatePgn, generatePuzzles,
  schedulePuzzle, parseLichessPuzzlePayload, downloadText, reviewEvalAtPly, normalizeReviewArrows,
  gameReviewMetrics,
} from './core.js';
import {
  reviewKeyForGame, reviewRecordForAnalysis, adaptReviewForGame, isCompleteAnalysis,
} from './review.js';
import { buildTacticalReview } from './tactics.js';

const DB_NAME = 'postmortem';
const DB_VERSION = 2;
const STORES = ['players', 'games', 'analyses', 'reports', 'puzzles', 'puzzle_progress', 'weaknesses'];
const TABS = [
  ['dashboard', 'Dashboard', 'dashboard'], ['games', 'Games', 'games'], ['report', 'Report', 'report'],
  ['puzzles', 'Puzzles', 'puzzle'], ['review', 'Review', 'review'], ['progress', 'Progress', 'progress'],
  ['settings', 'Settings', 'settings'],
];
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const state = {
  tab: 'dashboard', players: [], games: [], analyses: {}, reports: [], puzzles: [], progress: {}, weaknesses: [],
  settings: { ...DEFAULT_SETTINGS }, activePlayerId: null, currentReport: null,
  connect: { source: 'lichess', chesscom: '', lichess: '', token: '', busy: false, error: '' },
  gamesFilters: { search: '', color: '', timeControl: '', result: '' },
  reportFilters: { from: '', to: '', color: '', timeControl: '' },
  review: null, reviewPanel: 'report', puzzle: null, dailyPuzzle: null, themedPuzzle: null, dailyLoading: false, themedLoading: false,
  jobs: new Map(), analysisJobs: new Map(), engine: null, engineTest: null,
  generatedPuzzlesLoading: false, storageEstimate: null, importBusy: false,
  sharedReviewStatus: { state: 'idle', message: 'Completed reviews can be shared with the Render service.' },
  sharedReviewLoads: new Map(), similarPuzzles: [],
};

let dbPromise;
let searchRenderTimer = null;
let memoryFallback = false;
let memoryWarningShown = false;
const memoryStores = Object.fromEntries(STORES.map((store) => [store, new Map()]));

function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { memoryFallback = true; warnMemoryFallback(new Error('IndexedDB is not available')); resolve(null); return; }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('players')) db.createObjectStore('players', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('games')) {
        const store = db.createObjectStore('games', { keyPath: 'id' });
        store.createIndex('playerId', 'playerId'); store.createIndex('date', 'date');
      }
      if (!db.objectStoreNames.contains('analyses')) db.createObjectStore('analyses', { keyPath: 'gameId' });
      if (!db.objectStoreNames.contains('reports')) {
        const store = db.createObjectStore('reports', { keyPath: 'id' }); store.createIndex('playerId', 'playerId');
      }
      if (!db.objectStoreNames.contains('puzzles')) db.createObjectStore('puzzles', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('puzzle_progress')) db.createObjectStore('puzzle_progress', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('weaknesses')) {
        const store = db.createObjectStore('weaknesses', { keyPath: 'id' }); store.createIndex('playerId', 'playerId'); store.createIndex('reportId', 'reportId');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { memoryFallback = true; warnMemoryFallback(request.error); resolve(null); };
    request.onblocked = () => { memoryFallback = true; warnMemoryFallback(new Error('IndexedDB is blocked by another tab')); resolve(null); };
  });
  return dbPromise;
}

async function dbAll(store) {
  const db = await openDatabase();
  if (!db || memoryFallback) return [...memoryStores[store].values()];
  return new Promise((resolve, reject) => {
    const request = db.transaction(store, 'readonly').objectStore(store).getAll();
    request.onsuccess = () => resolve(request.result || []); request.onerror = () => reject(request.error);
  });
}

async function dbGet(store, key) {
  const db = await openDatabase();
  if (!db || memoryFallback) return memoryStores[store].get(key) || null;
  return new Promise((resolve, reject) => {
    const request = db.transaction(store, 'readonly').objectStore(store).get(key);
    request.onsuccess = () => resolve(request.result || null); request.onerror = () => reject(request.error);
  });
}

function transactionError(transaction) { return transaction.error || new Error('The browser storage transaction was aborted.'); }

async function dbPut(store, value) {
  const db = await openDatabase();
  if (!db || memoryFallback) { memoryStores[store].set(value.id || value.gameId, value); return value; }
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, 'readwrite');
    transaction.objectStore(store).put(value);
    transaction.oncomplete = () => resolve(value);
    transaction.onerror = transaction.onabort = () => reject(transactionError(transaction));
  });
}

async function dbPutMany(store, values) {
  if (!values.length) return;
  const db = await openDatabase();
  if (!db || memoryFallback) { values.forEach((value) => memoryStores[store].set(value.id || value.gameId, value)); return; }
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, 'readwrite');
    const objectStore = transaction.objectStore(store);
    values.forEach((value) => objectStore.put(value));
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(transactionError(transaction));
  });
}

async function dbClear(store) {
  const db = await openDatabase();
  if (!db || memoryFallback) { memoryStores[store].clear(); return; }
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, 'readwrite'); transaction.objectStore(store).clear();
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(transactionError(transaction));
  });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function attr(value) { return escapeHtml(value); }
function safeUrl(value) {
  try { const url = new URL(String(value || ''), location.href); return ['http:', 'https:'].includes(url.protocol) ? url.href : '#'; }
  catch { return '#'; }
}
function initials(name) { return String(name || '?').replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || '?'; }
function activePlayer() { return state.players.find((player) => player.id === state.activePlayerId) || state.players[0] || null; }
function playerGames(player = activePlayer()) { return player ? state.games.filter((game) => game.playerId === player.id) : []; }
function sortedGames(games) { return [...games].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)); }
function analysisFor(gameId) { return state.analyses[gameId] || null; }
function puzzlesForPlayer(player = activePlayer()) { return state.puzzles.filter((puzzle) => !puzzle.playerId || puzzle.playerId === player?.id); }
function completeAnalyses(games = playerGames()) { return games.filter((game) => { const analysis = state.analyses[game.id]; return analysis?.status === 'complete' || (!analysis?.status && analysis?.moves?.length); }); }
function warnMemoryFallback(error) {
  if (memoryWarningShown) return;
  memoryWarningShown = true;
  setTimeout(() => toast(`IndexedDB is unavailable; using temporary in-memory storage for this tab. Export before closing. ${error?.message || ''}`, 'error', 12000), 0);
}

function storageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key, value) {
  try { localStorage.setItem(key, value); return true; }
  catch (error) { toast(`Could not save to local storage: ${error.message}. Export your data and free browser storage, then retry.`, 'error', 12000); return false; }
}
function storageRemove(key) {
  try { localStorage.removeItem(key); return true; }
  catch (error) { toast(`Could not remove local storage item: ${error.message}`, 'error', 10000); return false; }
}
function storageKeys() {
  try { return Object.keys(localStorage); } catch { return []; }
}

function saveSettings() { storageSet('postmortem.settings', JSON.stringify(state.settings)); }
function tokenKey(player) { const id = typeof player === 'string' ? player : player?.id; return `postmortem.token.${id}`; }
function tokenFor(player) { return player ? storageGet(tokenKey(player)) || '' : ''; }

const LOCAL_PLAYERS_KEY = 'postmortem.usernames';
function localPlayerMetadata(players) {
  return players.map((player) => ({
    id: player.id, source: player.source, username: player.username, lastSync: player.lastSync || null,
  })).filter((player) => player.id && ['lichess', 'chesscom', 'pgn'].includes(player.source) && typeof player.username === 'string');
}
function readLocalPlayers() {
  try {
    const value = JSON.parse(storageGet(LOCAL_PLAYERS_KEY) || '[]');
    if (!Array.isArray(value)) return [];
    return value.filter((player) => player && typeof player.id === 'string' && ['lichess', 'chesscom', 'pgn'].includes(player.source) && typeof player.username === 'string')
      .map((player) => ({ id: player.id, source: player.source, username: player.username, lastSync: typeof player.lastSync === 'string' ? player.lastSync : null }));
  } catch { return []; }
}
function savePlayerMetadata(players) { return storageSet(LOCAL_PLAYERS_KEY, JSON.stringify(localPlayerMetadata(players))); }
function restoreLocalPlayers(players) {
  const local = readLocalPlayers();
  const byId = new Map(players.map((player) => [player.id, player]));
  let changed = false;
  for (const metadata of local) {
    const existing = byId.get(metadata.id);
    if (existing) {
      if (!existing.lastSync && metadata.lastSync) { existing.lastSync = metadata.lastSync; changed = true; }
      continue;
    }
    if (!['lichess', 'chesscom'].includes(metadata.source)) continue;
    const restored = { id: metadata.id, source: metadata.source, username: metadata.username, profile: {}, ratings: {}, gameCount: null, createdAt: new Date().toISOString(), lastSync: metadata.lastSync };
    players.push(restored); byId.set(restored.id, restored); changed = true;
  }
  return { players, local, changed };
}

function toast(message, type = 'info', timeout = 6500) {
  const region = $('#toast-region');
  const element = document.createElement('div');
  element.className = `toast ${type}`;
  element.innerHTML = `<span>${escapeHtml(message)}</span><button aria-label="Dismiss notification" data-action="dismiss-toast">×</button>`;
  region.appendChild(element);
  if (timeout) setTimeout(() => element.remove(), timeout);
}

function showModal(content) { $('#modal-root').innerHTML = `<div class="modal-backdrop" data-action="modal-backdrop"><div class="modal" role="dialog" aria-modal="true">${content}</div></div>`; }
function closeModal() { $('#modal-root').innerHTML = ''; }

const paths = {
  dashboard: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  games: '<path d="M4 19V5m0 0h12l-3 4 3 4H4"/><path d="M17 5h3v14h-3"/>',
  report: '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 12h7M9 16h7M9 8h2"/>',
  puzzle: '<path d="M8 3h8v5h3a2 2 0 0 1 2 2v3h-5v3a2 2 0 0 1-2 2H8v-5H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h3z"/><path d="M9 8h6v6H9z"/>',
  review: '<path d="M4 20h16M6 16l3-3 3 2 5-7 3 3"/><circle cx="6" cy="6" r="2"/><circle cx="18" cy="18" r="2"/>',
  progress: '<path d="M4 20V10m5 10V4m5 16v-7m5 7V7"/><path d="m3 7 5-4 5 5 7-6"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3v-.2h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1z"/>',
  sync: '<path d="M20 11a8 8 0 0 0-14-5L3 9m0-5v5h5M4 13a8 8 0 0 0 14 5l3-3m0 5v-5h-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', upload: '<path d="M12 16V4m-5 5 5-5 5 5M4 16v4h16v-4"/>',
  download: '<path d="M12 4v12m-5-5 5 5 5-5M4 20h16"/>', lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  shield: '<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="m8 12 3 3 5-6"/>',
  engine: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 9h8M8 13h5M8 17h3M17 13v4"/>',
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/>',
  play: '<path d="m8 5 11 7-11 7z"/>', pause: '<path d="M8 5v14M16 5v14"/>',
  cancel: '<circle cx="12" cy="12" r="9"/><path d="m8 8 8 8m0-8-8 8"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>', external: '<path d="M14 4h6v6M20 4l-9 9M18 13v7H4V6h7"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>', trash: '<path d="M4 7h16M9 7V4h6v3m3 0-1 14H7L6 7m4 4v6m4-6v6"/>',
  file: '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5"/>', check: '<path d="m5 12 4 4L19 6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>', menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
};
function icon(name) { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.info}</svg>`; }

function renderNav() {
  const player = activePlayer();
  const counts = { games: playerGames(player).length, report: state.reports.filter((report) => report.playerId === player?.id).length, puzzles: puzzlesForPlayer(player).length };
  const nav = $('#nav');
  // Keep navigation buttons attached during board and analysis rerenders.
  if (nav.children.length !== TABS.length) {
    nav.innerHTML = TABS.map(([tab, label, iconName]) => `<button class="nav-item" data-tab="${tab}">${icon(iconName)}<span>${label}</span></button>`).join('');
  }
  for (const [tab] of TABS) {
    const button = nav.querySelector(`[data-tab="${tab}"]`);
    button.classList.toggle('active', state.tab === tab);
    const count = counts[tab];
    let badge = button.querySelector('.nav-count');
    if (count) {
      if (!badge) { badge = document.createElement('span'); badge.className = 'nav-count'; button.append(badge); }
      badge.textContent = count;
    } else badge?.remove();
  }
  const titles = Object.fromEntries(TABS.map(([tab, label]) => [tab, label]));
  $('#crumb').innerHTML = `Workspace <strong>/ ${titles[state.tab] || 'Dashboard'}</strong>`;
  $('#top-sync').disabled = !player;
  $('#top-sync span').textContent = state.jobs.has(player?.id) ? 'Syncing…' : 'Sync now';
  document.title = `Postmortem — ${titles[state.tab] || 'Dashboard'}`;
}

function render() {
  ensureReviewSelection();
  document.body.classList.toggle('light', state.settings.theme === 'light');
  document.body.classList.toggle('review-mode', state.tab === 'review' && Boolean(state.review));
  renderNav();
  const renderers = { dashboard: renderDashboard, games: renderGames, report: renderReport, puzzles: renderPuzzles, review: renderReview, progress: renderProgress, settings: renderSettings };
  $('#view').innerHTML = (renderers[state.tab] || renderDashboard)();
  $('#offline-banner').classList.toggle('visible', !navigator.onLine);
  if (state.tab === 'puzzles') setTimeout(ensureGeneratedPuzzles, 0);
  if (state.tab === 'settings') setTimeout(refreshStorageEstimate, 0);
}

function navigate(tab) {
  if (searchRenderTimer) { clearTimeout(searchRenderTimer); searchRenderTimer = null; }
  if (!TABS.some(([name]) => name === tab)) tab = 'dashboard';
  const previousTab = state.tab;
  if (tab === 'review' && previousTab !== 'review') state.reviewPanel = 'report';
  state.tab = tab;
  if (location.hash !== `#${tab}`) history.replaceState(null, '', `#${tab}`);
  $('#sidebar').classList.remove('open'); $('#mobile-overlay').classList.remove('visible');
  render(); window.scrollTo({ top: 0, behavior: tab === 'review' ? 'auto' : 'smooth' });
}

function pageHead(eyebrow, title, description, actions = '') {
  return `<div class="page-head"><div><div class="eyebrow">${escapeHtml(eyebrow)}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div>${actions ? `<div class="row">${actions}</div>` : ''}</div>`;
}
function emptyState(iconName, title, description, action = '') {
  return `<div class="empty"><div class="empty-icon">${icon(iconName)}</div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(description)}</p>${action}</div>`;
}
function playerBanner(player) {
  if (!player) return '';
  const source = player.source === 'lichess' ? 'Lichess' : player.source === 'chesscom' ? 'Chess.com' : 'PGN import';
  const importedCount = playerGames(player).length;
  return `<div class="player-banner"><div class="avatar">${escapeHtml(initials(player.username))}</div><div><h2>${escapeHtml(player.username)}</h2><p>${source} · ${importedCount} imported game${importedCount === 1 ? '' : 's'} · ${player.lastSync ? `synced ${formatDate(player.lastSync, true)}` : 'not synced yet'}</p></div><div class="row-between"><span class="pill pill-green"><span class="status-dot"></span> On this device</span><div class="row"><button class="btn btn-ghost btn-small" data-action="add-player">+ Add player</button><button class="btn btn-ghost btn-small" data-action="switch-player">Switch player</button></div></div></div>`;
}

function renderWelcome() {
  const c = state.connect;
  return `<section class="hero welcome-layout">
    <div class="hero-content"><div class="eyebrow">A post-game habit, not another paywall</div><h1>Know your game.<br><span>Own your weaknesses.</span></h1><p>Turn your real Chess.com and Lichess games into clear, evidence-backed training. Analyze with Stockfish in your browser. Keep every byte on your device.</p><div class="hero-actions"><button class="btn btn-primary btn-large" data-action="focus-connect">Connect your first account ${icon('arrow')}</button><button class="btn btn-secondary btn-large" data-tab="settings">How it works</button></div><div class="hero-meta"><span>${icon('shield')} No account or analytics</span><span>${icon('engine')} Real Stockfish WASM</span><span>${icon('download')} Export anytime</span></div></div>
    <div class="card connect-card" id="connect-card"><h2>Connect your chess life</h2><p>Validate a public username, then import real games. You can connect both services later.</p>
      <div class="source-tabs" role="tablist" aria-label="Chess service"><button class="source-tab ${c.source === 'lichess' ? 'active' : ''}" data-action="connect-source" data-source="lichess" role="tab">Lichess</button><button class="source-tab ${c.source === 'chesscom' ? 'active' : ''}" data-action="connect-source" data-source="chesscom" role="tab">Chess.com</button></div>
      <form class="form-grid" data-form="connect"><div class="field"><label for="connect-username">${c.source === 'lichess' ? 'Lichess' : 'Chess.com'} username</label><input class="input" id="connect-username" name="username" autocomplete="off" placeholder="${c.source === 'lichess' ? 'e.g. your-lichess-name' : 'e.g. your-chess.com-name'}" value="${attr(c.source === 'lichess' ? c.lichess : c.chesscom)}" required></div>
      ${c.source === 'lichess' ? `<details class="token-details"><summary>Optional: use a Lichess personal access token</summary><div class="field"><label for="connect-token">Token (stored only in this browser)</label><input class="input" id="connect-token" name="token" type="password" autocomplete="off" placeholder="lip_…" value="${attr(c.token)}"><span class="form-note">Private and unlisted games only. Never export this token with your data.</span></div></details>` : ''}
      ${c.error ? `<div class="form-error" id="connect-error">${escapeHtml(c.error)}</div>` : ''}<button class="btn btn-primary btn-large" type="submit" ${c.busy ? 'disabled' : ''}>${c.busy ? '<span class="spinner"></span> Validating…' : `Validate & fetch games ${icon('arrow')}`}</button></form>
      <div class="divider"></div><p class="form-note">Public APIs are used directly by your browser. Chess.com requests are throttled; large libraries are capped in Settings.</p>
    </div></section>
    <div class="feature-grid"><div class="feature"><div class="feature-icon">${icon('games')}</div><h3>Your real games, not demo data</h3><p>Import PGNs and public game history from Chess.com and Lichess. Failed requests produce specific errors, never invented games.</p></div><div class="feature"><div class="feature-icon">${icon('engine')}</div><h3>Analysis you can inspect</h3><p>Stockfish runs locally in a Web Worker. Every evaluation, best line, and classification is saved with the game.</p></div><div class="feature"><div class="feature-icon">${icon('target')}</div><h3>Weaknesses with evidence</h3><p>Reports group observed mistakes by phase and tactic, then link each claim back to the exact position.</p></div></div>
    <div class="privacy-strip">${icon('lock')}<p><strong>Private by architecture.</strong> Usernames, games, analyses, and reports live in this browser. Export or import everything from Settings.</p></div>`;
}

function ratingEntries(player) {
  if (!player) return [];
  if (player.source === 'lichess') return Object.entries(player.profile?.perfs || {}).filter(([, value]) => Number.isFinite(value?.rating)).slice(0, 5).map(([name, value]) => ({ name, rating: value.rating, games: value.games }));
  if (player.source === 'chesscom') return ['bullet', 'blitz', 'rapid', 'daily'].map((name) => ({ name, rating: player.profile?.stats?.[`chess_${name}`]?.last?.rating || player.ratings?.[name] || null, games: player.profile?.stats?.[`chess_${name}`]?.record?.win + player.profile?.stats?.[`chess_${name}`]?.record?.loss + player.profile?.stats?.[`chess_${name}`]?.record?.draw || 0 })).filter((entry) => entry.rating);
  return [];
}

function renderDashboard() {
  const player = activePlayer();
  if (!player) return renderWelcome();
  const games = playerGames(player);
  const analyzed = completeAnalyses(games);
  const acplValues = analyzed.map((game) => analysisAcpl(state.analyses[game.id], game.playerColor)).filter((value) => value != null);
  const acpl = acplValues.length ? Math.round(acplValues.reduce((a, b) => a + b, 0) / acplValues.length) : null;
  const blunders = analyzed.reduce((sum, game) => sum + analysisBlunders(state.analyses[game.id], game.playerColor), 0);
  const wins = games.filter((game) => game.resultForPlayer === 'win').length;
  const ratedGames = games.filter((game) => game.resultForPlayer !== 'unknown').length;
  const report = buildReport(games, state.analyses, { playerId: player.id, weaknessThreshold: state.settings.weaknessThreshold });
  const weaknesses = report.weaknesses.slice(0, 3);
  const recent = sortedGames(games).slice(0, 5);
  const availablePuzzles = puzzlesForPlayer(player);
  const due = availablePuzzles.filter((puzzle) => { const progress = state.progress[puzzle.id]; return !progress || new Date(progress.due || 0) <= new Date(); }).length;
  const job = state.jobs.get(player.id);
  return `${playerBanner(player)}
    ${job ? renderJobCard(job) : ''}
    ${renderAnalysisJobs(player.id)}
    <div class="grid grid-4" style="margin-bottom:18px"><div class="card stat-card"><div class="stat-label">Games imported <span class="pill">${player.source === 'lichess' ? 'Lichess' : player.source === 'chesscom' ? 'Chess.com' : 'PGN'}</span></div><div class="stat-value">${games.length}</div><div class="stat-foot">${analyzed.length} analyzed with a real engine</div></div><div class="card stat-card"><div class="stat-label">Average ACPL</div><div class="stat-value">${acpl ?? '—'}<small>${acpl != null ? 'cp' : ''}</small></div><div class="stat-foot">${acplValues.length ? 'Across analyzed player moves' : 'Analyze a game to calculate'}</div></div><div class="card stat-card"><div class="stat-label">Mistakes + blunders</div><div class="stat-value">${blunders}</div><div class="stat-foot">${analyzed.length ? `${(blunders / analyzed.length).toFixed(1)} per analyzed game` : 'No engine classifications yet'}</div></div><div class="card stat-card"><div class="stat-label">Win rate</div><div class="stat-value">${ratedGames ? Math.round((wins / ratedGames) * 100) : '—'}<small>${ratedGames ? '%' : ''}</small></div><div class="stat-foot">${wins}W · ${games.filter((game) => game.resultForPlayer === 'draw').length}D · ${games.filter((game) => game.resultForPlayer === 'loss').length}L</div></div></div>
    <div class="grid grid-3" style="margin-bottom:18px"><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Top signals</h2><p class="card-subtitle">Ranked from your analyzed moves</p></div><button class="btn btn-ghost btn-small" data-tab="report">Full report →</button></div>${weaknesses.length ? `<div class="weakness-list">${weaknesses.map((weakness, index) => `<div class="weakness-item"><span class="weakness-rank">0${index + 1}</span><div><h4>${escapeHtml(weakness.title)}</h4><p>${weakness.confidence === 'early signal' ? 'Early signal · ' : ''}Avg. loss ${weakness.averageLoss} cp · ${weakness.gameCount} games</p>${weakness.evidence[0] ? `<button class="btn btn-ghost btn-small evidence-link" data-action="jump-evidence" data-game-id="${attr(weakness.evidence[0].gameId)}" data-move-index="${weakness.evidence[0].moveIndex}">Open first evidence →</button>` : ''}</div></div>`).join('')}</div>` : emptyState('target', analyzed.length ? 'Not enough repeated evidence yet' : 'Analyze games to find your signals', analyzed.length ? 'A weakness appears after the same pattern occurs in several games. Your report will keep the evidence attached.' : 'Open a game in Review and run Stockfish. No stats are estimated or precomputed.', `<button class="btn btn-secondary btn-small" data-tab="games">Choose a game</button>`)}</div></div>
    <div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Ratings</h2><p class="card-subtitle">Current public profile ratings</p></div></div>${ratingEntries(player).length ? `<div class="rating-list">${ratingEntries(player).map((entry) => `<div class="rating-row"><span class="rating-name">${escapeHtml(entry.name)}</span><span class="rating-number">${entry.rating}</span></div>`).join('')}</div>` : emptyState('progress', 'No public ratings available', 'This profile did not expose ratings through its public API. The imported game records still contain any ratings present in their PGNs.')}</div>
    <div class="card card-pad daily-card"><div class="card-head"><div><h2 class="card-title">Today’s training</h2><p class="card-subtitle">Real puzzles, scheduled on this device</p></div><span class="pill pill-accent">${due} due</span></div><div class="daily-puzzle-number">${availablePuzzles.length ? availablePuzzles.length : '—'}</div><p>${availablePuzzles.length ? `${availablePuzzles.length} personalized or daily puzzles are ready in your queue.` : 'Generate puzzles from engine-classified mistakes, or load today’s public Lichess puzzle.'}</p><button class="btn btn-primary btn-small" data-tab="puzzles">Open puzzle queue ${icon('arrow')}</button></div></div>
    <div class="card"><div class="card-head card-pad" style="margin-bottom:0"><div><h2 class="card-title">Recent games</h2><p class="card-subtitle">Your latest imported records</p></div><div class="row"><button class="btn btn-secondary btn-small" data-action="generate-report">New report</button><button class="btn btn-secondary btn-small" data-tab="games">View all</button></div></div>${recent.length ? `<div class="table-wrap"><table><thead><tr><th>Opponent</th><th>Result</th><th>Time control</th><th>Date</th><th>Analysis</th><th></th></tr></thead><tbody>${recent.map((game) => renderGameRow(game)).join('')}</tbody></table></div>` : emptyState('games', 'No games imported yet', 'Use Sync now to fetch your public games, or import a PGN from the Games tab.', `<button class="btn btn-primary btn-small" data-action="sync">Fetch my games</button>`)}</div>`;
}

function renderJobCard(job) {
  const percent = job.total ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
  const analysis = job.type === 'analysis';
  const prefix = analysis ? 'analysis' : 'sync';
  const action = analysis ? 'pause-analysis' : 'cancel-job';
  const data = analysis ? `data-game-id="${attr(job.gameId)}"` : `data-player-id="${attr(job.playerId)}"`;
  return `<div class="job-card" style="margin-bottom:18px" id="${prefix}-job"><div class="row-between"><div><h3>${analysis ? 'Analyzing game' : 'Fetching games'}</h3><p id="${prefix}-description">${escapeHtml(job.description || 'Working…')}</p></div><button class="btn btn-ghost btn-small" data-action="${action}" ${data}>${analysis ? 'Stop & save' : 'Cancel'}</button></div><div class="progress-track"><div class="progress-fill" id="${prefix}-progress-fill" style="width:${percent}%"></div></div><div class="progress-meta"><span id="${prefix}-progress-text">${job.done || 0}${job.total ? ` / ${job.total}` : ''} ${job.unit || ''}</span><span id="${prefix}-eta">${job.eta || ''}</span></div></div>`;
}

function renderAnalysisJobs(playerId) {
  const job = [...state.analysisJobs.values()].find((item) => item.playerId === playerId && !item.cancelled);
  return job ? renderJobCard(job) : '';
}

function renderGameRow(game) {
  const analysis = analysisFor(game.id);
  const interrupted = analysis?.status === 'analyzing' && !state.analysisJobs.has(game.id);
  const status = analysis?.status === 'complete' || (!analysis?.status && analysis?.moves?.length) ? 'analyzed' : interrupted ? 'paused' : analysis?.status === 'analyzing' ? 'analyzing' : analysis?.status === 'error' ? 'error' : analysis?.status === 'paused' ? 'paused' : analysis?.moves?.length ? 'partial' : '';
  const statusText = status === 'analyzed' ? 'Analyzed' : status === 'analyzing' ? 'Analyzing' : status === 'error' ? 'Analysis failed' : status === 'paused' ? 'Paused · resumable' : status === 'partial' ? 'Partial analysis' : 'Not analyzed';
  return `<tr><td><div class="game-opponent"><span class="mini-avatar">${escapeHtml(initials(game.opponent))}</span><div><strong>${escapeHtml(game.opponent || 'Unknown opponent')}</strong><small>${escapeHtml(colorName(game.playerColor))} · ${escapeHtml(game.opening || game.eco || 'Opening unknown')}</small></div></div></td><td><span class="result-${escapeHtml(game.resultForPlayer)}">${escapeHtml(resultLabel(game.resultForPlayer))}</span></td><td>${escapeHtml(game.timeControlLabel || '—')}</td><td class="muted">${escapeHtml(formatDate(game.date))}</td><td><span class="status-badge ${status}">${statusText}</span></td><td><button class="btn btn-ghost btn-small" data-action="open-review" data-game-id="${attr(game.id)}">Review →</button></td></tr>`;
}

function renderGames() {
  const player = activePlayer();
  if (!player) return renderWelcome();
  const all = playerGames(player);
  const filters = state.gamesFilters;
  const games = sortedGames(filterGames(all, { search: filters.search, color: filters.color === 'w' || filters.color === 'b' ? filters.color : '', timeControl: filters.timeControl }))
    .filter((game) => !filters.result || game.resultForPlayer === filters.result);
  const analyzed = completeAnalyses(all);
  return `${pageHead('Game library', 'Your games', `${all.length} real imported records · ${analyzed.length} analyzed`, `<button class="btn btn-secondary" data-action="import-pgn">${icon('upload')} Import PGN</button><button class="btn btn-ghost" data-action="fetch-more">Fetch more</button><button class="btn btn-primary" data-action="sync">${icon('sync')} Sync now</button>`)}${playerBanner(player)}
    <div class="card card-pad" style="margin-bottom:17px"><div class="filters"><div class="field field-search"><label for="game-search">Search</label><input class="input" id="game-search" data-filter="games-search" placeholder="Opponent, opening, ECO…" value="${attr(filters.search)}"></div><div class="field"><label for="game-color">Color</label><select class="select" id="game-color" data-filter="games-color"><option value="">Both colors</option><option value="w" ${filters.color === 'w' ? 'selected' : ''}>White</option><option value="b" ${filters.color === 'b' ? 'selected' : ''}>Black</option></select></div><div class="field"><label for="game-speed">Time control</label><select class="select" id="game-speed" data-filter="games-timeControl"><option value="">All speeds</option>${['bullet', 'blitz', 'rapid', 'classical', 'correspondence'].map((speed) => `<option value="${speed}" ${filters.timeControl === speed ? 'selected' : ''}>${speed[0].toUpperCase() + speed.slice(1)}</option>`).join('')}</select></div><div class="field"><label for="game-result">Result</label><select class="select" id="game-result" data-filter="games-result"><option value="">All results</option><option value="win" ${filters.result === 'win' ? 'selected' : ''}>Wins</option><option value="loss" ${filters.result === 'loss' ? 'selected' : ''}>Losses</option><option value="draw" ${filters.result === 'draw' ? 'selected' : ''}>Draws</option></select></div><div class="filter-actions"><button class="btn btn-ghost" data-action="clear-game-filters">Clear</button></div></div>${games.length ? `<div class="table-wrap"><table><thead><tr><th>Opponent / opening</th><th>Result</th><th>Speed</th><th>Date</th><th>Engine status</th><th></th></tr></thead><tbody>${games.map((game) => renderGameRow(game)).join('')}</tbody></table></div>` : emptyState('search', all.length ? 'No games match these filters' : 'Your game library is empty', all.length ? 'Try clearing the search or choosing a different color, speed, or result.' : 'Fetch your public games or import a PGN. Nothing is sampled or simulated.', all.length ? `<button class="btn btn-secondary btn-small" data-action="clear-game-filters">Clear filters</button>` : `<button class="btn btn-primary btn-small" data-action="sync">Fetch my games</button>`)}</div>`;
}

/* -------------------------------------------------------------------------- */
/* Real API imports                                                           */
/* -------------------------------------------------------------------------- */

let apiRequestChain = Promise.resolve();
function apiRequest(url, options = {}) {
  const run = () => apiRequestDirect(url, options);
  const result = apiRequestChain.then(run, run);
  apiRequestChain = result.then(() => undefined, () => undefined);
  return result;
}

async function apiRequestDirect(url, options = {}) {
  const maxRetries = 2;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let response;
    try {
      response = await fetch(url, { ...options, headers: { Accept: 'application/json', ...(options.headers || {}) } });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error(`Could not reach ${new URL(url).hostname}. Check your connection or the site's CORS policy. ${error.message || ''}`.trim());
    }
    if (response.ok) return response;
    if (response.status === 429 && attempt < maxRetries) {
      const retryAfter = response.headers.get('Retry-After')?.trim();
      let seconds = null;
      if (retryAfter && /^\d+$/.test(retryAfter)) seconds = Number(retryAfter);
      else if (retryAfter) { const date = Date.parse(retryAfter); if (Number.isFinite(date)) seconds = Math.max(0, (date - Date.now()) / 1000); }
      const wait = seconds != null ? seconds * 1000 : 1000 * (2 ** attempt);
      if (options.signal?.aborted) throw new DOMException('Sync cancelled', 'AbortError');
      await delay(wait, options.signal);
      if (options.signal?.aborted) throw new DOMException('Sync cancelled', 'AbortError');
      continue;
    }
    if (response.status === 404) throw new Error(`No public player or resource was found at this address (404). Check the username and try again.`);
    if (response.status === 429) {
      const retry = response.headers.get('Retry-After');
      throw new Error(`The API rate limit was reached (429) after retrying. ${retry ? `Retry after ${retry}.` : 'Wait a moment and retry.'}`);
    }
    if (response.status === 403) throw new Error(`The API refused this request (403). The profile may be private, or the token may not have permission.`);
    throw new Error(`The API request failed (${response.status} ${response.statusText || ''}). No games were invented; please retry.`);
  }
  throw new Error('The API request could not be completed. Please retry.');
}

async function fetchJson(url, options) {
  const response = await apiRequest(url, options);
  try { return await response.json(); } catch (error) { throw new Error(`The API returned invalid JSON: ${error.message}`); }
}

function delay(ms, signal) {
  if (!signal) return sleep(ms);
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('Sync cancelled', 'AbortError')); return; }
    let timer;
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
    const finish = () => { cleanup(); resolve(); };
    const abort = () => { cleanup(); reject(new DOMException('Sync cancelled', 'AbortError')); };
    timer = setTimeout(finish, Math.max(0, ms));
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function fetchPlayerProfile(source, username, token = '') {
  const clean = normalizeUsername(username);
  if (!clean) throw new Error('Enter a username first.');
  if (source === 'lichess') {
    const profile = await fetchJson(`https://lichess.org/api/user/${encodeURIComponent(clean)}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!profile?.username) throw new Error('Lichess returned a profile without a username.');
    return profile;
  }
  const profile = await fetchJson(`https://api.chess.com/pub/player/${encodeURIComponent(clean)}`);
  if (!profile?.username) throw new Error('Chess.com returned a profile without a username.');
  try {
    profile.stats = await fetchJson(`https://api.chess.com/pub/player/${encodeURIComponent(clean)}/stats`);
  } catch (error) {
    profile.statsWarning = error.message;
  }
  await delay(1100);
  return profile;
}

function makePlayer(source, profile) {
  const username = normalizeUsername(profile.username);
  const id = playerId(source, username);
  const ratings = {};
  if (source === 'lichess') {
    for (const [name, value] of Object.entries(profile.perfs || {})) if (Number.isFinite(value?.rating)) ratings[name] = value.rating;
  } else {
    for (const name of ['bullet', 'blitz', 'rapid', 'daily']) ratings[name] = profile.stats?.[`chess_${name}`]?.last?.rating || null;
  }
  return {
    id, source, username, profile, ratings,
    gameCount: source === 'lichess' ? profile.count?.game || 0 : null,
    createdAt: new Date().toISOString(), lastSync: null,
  };
}

async function connectPlayer(form) {
  const source = state.connect.source;
  const data = new FormData(form);
  const username = normalizeUsername(data.get('username'));
  const token = String(data.get('token') || '').trim();
  state.connect.error = '';
  if (!username) { state.connect.error = 'Enter a username first.'; render(); return; }
  state.connect.busy = true;
  const submit = form.querySelector('button[type="submit"]');
  if (submit) { submit.disabled = true; submit.innerHTML = '<span class="spinner"></span> Validating & fetching…'; }
  try {
    const profile = await fetchPlayerProfile(source, username, source === 'lichess' ? token : '');
    if (source === 'lichess' && token && !storageSet(tokenKey(playerId(source, username)), token)) throw new Error('The Lichess token could not be saved because browser storage is unavailable or full.');
    const player = makePlayer(source, profile);
    const existing = state.players.findIndex((item) => item.id === player.id);
    if (existing >= 0) player.lastSync = state.players[existing].lastSync;
    await dbPut('players', player);
    state.players = [...state.players.filter((item) => item.id !== player.id), player];
    savePlayerMetadata(state.players);
    state.activePlayerId = player.id;
    storageSet('postmortem.activePlayer', player.id);
    state.currentReport = null; state.review = null; state.puzzle = null; state.dailyPuzzle = null; state.themedPuzzle = null;
    state.connect.busy = false;
    state.connect.chesscom = source === 'chesscom' ? player.username : state.connect.chesscom;
    state.connect.lichess = source === 'lichess' ? player.username : state.connect.lichess;
    state.connect.token = '';
    closeModal();
    toast(`${player.username} validated on ${source === 'lichess' ? 'Lichess' : 'Chess.com'}. Fetching real games…`, 'success');
    render();
    await syncPlayer(player, { initial: true });
  } catch (error) {
    state.connect.busy = false;
    state.connect.error = error.message;
    const modalError = $('#modal-root [data-connect-error]');
    if (modalError) { modalError.textContent = error.message; modalError.hidden = false; }
    const submit = $('[data-form="connect"] button[type="submit"]');
    if (submit) { submit.disabled = false; submit.textContent = 'Validate & fetch'; }
    toast(error.message, 'error', 10000);
    render();
  }
}

function updateJobUI(job) {
  const analysis = job.type === 'analysis';
  const prefix = analysis ? 'analysis' : 'sync';
  const card = document.getElementById(`${prefix}-job`);
  const active = analysis ? [...state.analysisJobs.values()].includes(job) : state.jobs.get(job.playerId) === job;
  if (!card || !active) return;
  const percent = job.total ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
  const fill = document.getElementById(`${prefix}-progress-fill`); if (fill) fill.style.width = `${percent}%`;
  const description = document.getElementById(`${prefix}-description`); if (description) description.textContent = job.description || 'Working…';
  const text = document.getElementById(`${prefix}-progress-text`); if (text) text.textContent = `${job.done || 0}${job.total ? ` / ${job.total}` : ''} ${job.unit || ''}`;
  const eta = document.getElementById(`${prefix}-eta`); if (eta) eta.textContent = job.eta || '';
  if (!analysis) { const top = $('#top-sync span'); if (top && activePlayer()?.id === job.playerId) top.textContent = 'Syncing…'; }
}

function makeSyncJob(player) {
  return { type: 'sync', playerId: player.id, cancelled: false, controller: new AbortController(), done: 0, total: 0, unit: 'pages', description: 'Contacting the public API…', startedAt: Date.now() };
}

function jobProgress(job, patch) {
  Object.assign(job, patch);
  if (job.startedAt && job.done && job.total) {
    const elapsed = (Date.now() - job.startedAt) / 1000;
    const remaining = elapsed / job.done * (job.total - job.done);
    job.eta = remaining > 0 ? `ETA ${remaining < 60 ? `${Math.ceil(remaining)}s` : `${Math.ceil(remaining / 60)}m`}` : '';
  }
  updateJobUI(job);
}

function gameDedupKey(game) {
  if (game.source === 'lichess' && game.sourceId) return `lichess:${game.sourceId}`;
  if (game.source === 'chesscom') return game.url ? `chesscom:${game.url}` : `chesscom-content:${reviewKeyForGame(game)}`;
  return game.id;
}

/** Keep one library record per player without losing the other player's copy. */
async function prepareGamesForPlayer(games, player) {
  const stored = await dbAll('games');
  const playerKeys = new Set(stored.filter((game) => game.playerId === player.id).map(gameDedupKey));
  const ids = new Set(stored.map((game) => game.id));
  const prepared = [];
  for (const original of games) {
    const game = { ...original, playerId: player.id, username: player.username };
    const dedupKey = gameDedupKey(game);
    if (playerKeys.has(dedupKey)) continue;
    if (ids.has(game.id)) {
      const base = `${game.id}:${player.id}`;
      let suffix = 2;
      game.id = base;
      while (ids.has(game.id)) game.id = `${base}:${suffix++}`;
    }
    prepared.push(game);
    playerKeys.add(dedupKey);
    ids.add(game.id);
  }
  return prepared;
}

async function syncPlayer(player, { initial = false } = {}) {
  if (!player || state.jobs.has(player.id)) return;
  const job = makeSyncJob(player);
  state.jobs.set(player.id, job);
  render();
  let newGames = 0;
  const errors = [];
  try {
    const existing = (await dbAll('games')).filter((game) => game.playerId === player.id);
    const existingIds = new Set(existing.map(gameDedupKey));
    if (player.source === 'chesscom') newGames = await syncChessCom(player, job, existingIds, initial);
    else if (player.source === 'lichess') newGames = await syncLichess(player, job, existing, initial);
    else throw new Error('This player was imported from PGN and does not have an online sync source.');
    const allStored = (await dbAll('games')).filter((game) => game.playerId === player.id);
    player.gameCount = allStored.length;
    player.lastSync = new Date().toISOString();
    await dbPut('players', player);
    state.players = state.players.map((item) => item.id === player.id ? player : item);
    savePlayerMetadata(state.players);
    await refreshGamesFromDb();
    ensureSharedAnalyses(playerGames(player), { notify: false }).catch(() => {});
    if (job.parseErrors?.length) toast(`Sync skipped ${job.parseErrors.length} unreadable game record${job.parseErrors.length === 1 ? '' : 's'}: ${job.parseErrors[0]}`, 'error', 12000);
    if (job.capped) toast('The configured fetch cap was reached. Use “Fetch more” in Games to request older history.', 'info', 10000);
    if (!allStored.length && !newGames) toast('No public games were found for this player. The profile is connected; import a PGN or try again later.', 'info', 10000);
    else toast(`Sync complete: ${newGames} new game${newGames === 1 ? '' : 's'} added. ${allStored.length} stored on this device.`, 'success');
  } catch (error) {
    const cancelled = job.cancelled || error.name === 'AbortError';
    errors.push(error.message);
    if (cancelled) toast('Sync cancelled. Games saved from completed pages were kept.', 'info', 10000);
    else toast(`Sync failed: ${error.message}`, 'error', 12000);
  } finally {
    state.jobs.delete(player.id);
    render();
  }
  return { newGames, errors };
}

async function syncChessCom(player, job, existingIds, initial = false) {
  job.description = 'Reading Chess.com archive index…'; job.unit = 'months'; updateJobUI(job);
  const archiveData = await fetchJson(`https://api.chess.com/pub/player/${encodeURIComponent(player.username)}/games/archives`, { signal: job.controller?.signal });
  const archives = (archiveData.archives || []).map((url) => {
    const match = url.match(/\/games\/(\d{4})\/(\d{2})\/?$/);
    return match ? { url, year: Number(match[1]), month: Number(match[2]) } : null;
  }).filter(Boolean).sort((a, b) => b.year - a.year || b.month - a.month);
  if (!archives.length) { job.description = 'No public game archives were returned.'; return 0; }
  const selected = archives.slice(0, Math.max(1, Number(state.settings.maxMonths) || 12));
  job.total = selected.length; job.done = 0;
  job.capped = selected.length < archives.length;
  let newGames = 0;
  const parseErrors = [];
  if (selected.length) await delay(1100); // archive index -> first monthly request
  for (let index = 0; index < selected.length; index++) {
    if (job.cancelled) throw new Error('Sync cancelled by you. Stored games were kept.');
    const archive = selected[index];
    job.description = `Chess.com ${archive.year}-${String(archive.month).padStart(2, '0')} · page ${index + 1} of ${selected.length}`;
    updateJobUI(job);
    let data;
    try { data = await fetchJson(archive.url, { signal: job.controller?.signal }); }
    catch (error) { throw new Error(`Chess.com archive ${archive.year}-${archive.month} failed: ${error.message}`); }
    const normalized = [];
    const monthIds = [];
    for (const raw of data.games || []) {
      try {
        const game = normalizeChessComGame(raw, player.username);
        const dedupKey = gameDedupKey(game);
        monthIds.push(dedupKey);
        if (!existingIds.has(dedupKey)) normalized.push(game);
      } catch (error) { parseErrors.push(error.message); }
    }
    const monthWasAlreadyStored = monthIds.length > 0 && monthIds.every((id) => existingIds.has(id));
    if (normalized.length) {
      const prepared = await prepareGamesForPlayer(normalized, player);
      if (prepared.length) {
        await dbPutMany('games', prepared);
        prepared.forEach((game) => existingIds.add(gameDedupKey(game)));
        newGames += prepared.length;
      }
    }
    job.done = index + 1; job.unit = 'months';
    job.description = `${newGames} new games so far · ${archive.year}-${String(archive.month).padStart(2, '0')}`;
    jobProgress(job, {});
    await refreshGamesFromDb();
    // If a whole newest-first month was already stored, older months are likely stored too.
    if (!initial && monthWasAlreadyStored) break;
    if (index < selected.length - 1) await delay(1100);
  }
  job.parseErrors = parseErrors;
  return newGames;
}

function parseLichessGamesText(text, contentType = '') {
  if (!text.trim()) return [];
  if (contentType.includes('json') || text.trim().startsWith('[')) {
    try { const parsed = JSON.parse(text); return Array.isArray(parsed) ? parsed : [parsed]; } catch { /* fall through to NDJSON */ }
  }
  const parseErrors = [];
  const games = text.split(/\r?\n/).filter((line) => line.trim()).map((line, index) => {
    try { return JSON.parse(line); }
    catch (error) { parseErrors.push(`NDJSON line ${index + 1}: ${error.message}`); return null; }
  }).filter(Boolean);
  games.parseErrors = parseErrors;
  return games;
}

async function syncLichess(player, job, existing, initial) {
  const token = tokenFor(player);
  const headers = { Accept: 'application/x-ndjson', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const maxGames = Math.max(1, Number(state.settings.maxGames) || 500);
  const pageSize = 200;
  const since = !initial && player.lastSync ? new Date(player.lastSync).getTime() - 60000 : null;
  let until = null;
  let newGames = 0;
  let pages = 0;
  const maxPages = since ? Math.ceil(maxGames / pageSize) : Math.ceil((maxGames + (initial ? existing.length : 0)) / pageSize);
  const knownIds = new Set(existing.map(gameDedupKey));
  const parseErrors = [];
  while (pages < maxPages && newGames < maxGames) {
    if (job.cancelled) throw new Error('Sync cancelled by you. Stored games were kept.');
    const params = new URLSearchParams({ max: String(Math.min(pageSize, maxGames - newGames)), moves: 'true', clocks: 'true', evals: 'true', opening: 'true', tags: 'true' });
    if (since) params.set('since', String(since));
    if (until) params.set('until', String(until));
    const url = `https://lichess.org/api/games/user/${encodeURIComponent(player.username)}?${params}`;
    job.description = since ? 'Checking for games since your last sync…' : `Lichess page ${pages + 1} · newest games first`;
    job.unit = 'pages'; job.total = maxPages; job.done = pages; updateJobUI(job);
    const response = await apiRequest(url, { headers, signal: job.controller?.signal });
    const rawGames = parseLichessGamesText(await response.text(), response.headers.get('content-type') || '');
    parseErrors.push(...(rawGames.parseErrors || []));
    const normalized = [];
    for (const raw of rawGames) {
      try {
        const game = normalizeLichessGame(raw, player.username);
        if (!knownIds.has(gameDedupKey(game))) normalized.push(game);
      } catch (error) { parseErrors.push(error.message); }
    }
    if (normalized.length) {
      const prepared = await prepareGamesForPlayer(normalized, player);
      if (prepared.length) {
        await dbPutMany('games', prepared);
        prepared.forEach((game) => knownIds.add(gameDedupKey(game)));
        newGames += prepared.length;
      }
    }
    pages++; job.done = pages; jobProgress(job, { description: `${newGames} new games so far · page ${pages}` });
    await refreshGamesFromDb();
    if (!rawGames.length || rawGames.length < pageSize || since) break;
    const dates = rawGames.map((game) => new Date(game.createdAt || game.lastMoveAt || 0).getTime()).filter(Boolean);
    if (!dates.length) break;
    const oldest = Math.min(...dates);
    if (oldest >= (until || Infinity)) break;
    until = oldest - 1;
    await delay(220);
  }
  job.parseErrors = parseErrors;
  job.capped = pages >= maxPages || newGames >= maxGames;
  return newGames;
}

async function refreshGamesFromDb() {
  state.games = await dbAll('games');
  await linkLocalReviews();
}

/* -------------------------------------------------------------------------- */
/* Shared completed reviews (optional Render service)                         */
/* -------------------------------------------------------------------------- */

let reviewRequestChain = Promise.resolve();
let localReviewLinkPromise = null;

function reviewServiceTarget(path) {
  const configured = String(state.settings.reviewServiceUrl || '').trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol !== 'https:') throw new Error('Use an https:// Render service URL.');
      return `${url.href.replace(/\/+$/, '')}${path}`;
    } catch (error) {
      throw new Error(`The shared review service URL is invalid: ${error.message}`);
    }
  }
  if (location.protocol === 'file:') {
    throw new Error('Standalone file mode cannot use a relative API. Host the app on Render or enter its https:// service URL in Settings.');
  }
  // The Render web service serves both this app and /api on one origin.
  return path;
}

function reviewErrorMessage(error) {
  if (error?.status === 404) return 'The shared review service was not found. Check the Render URL in Settings.';
  if (error?.status === 429) return 'The shared review service is rate-limited. Wait a moment and retry.';
  if (error?.status >= 500) return `The shared review service failed (${error.status}). Your local analysis is still saved.`;
  if (error?.name === 'AbortError') return 'The shared review request was cancelled or timed out. Your local analysis is still saved.';
  return error?.message || 'The shared review service could not be reached.';
}

function reviewRequest(path, { method = 'POST', body, signal } = {}) {
  if (state.settings.shareReviews === false) return Promise.reject(new Error('Shared reviews are turned off in Settings.'));
  let url;
  let encodedBody;
  try {
    url = reviewServiceTarget(path);
    encodedBody = body === undefined ? undefined : JSON.stringify(body);
  } catch (error) { return Promise.reject(error); }
  const run = async () => {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        if (navigator.onLine === false) throw new Error('You are offline. Saved reviews remain available on this device.');
        // A small gap plus a serialized queue keeps review traffic polite.
        await delay(120, signal);
        const response = await fetch(url, {
          method,
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: encodedBody,
          cache: 'no-store',
          signal: controller.signal,
        });
        let data = null;
        try { data = await response.json(); } catch { /* handled below */ }
        if (!response.ok) {
          const error = new Error(data?.error?.message || `The shared review service returned ${response.status}.`);
          error.status = response.status;
          error.retryAfter = response.headers.get('Retry-After');
          throw error;
        }
        if (!data || typeof data !== 'object') throw new Error('The shared review service returned invalid JSON.');
        return data;
      } catch (error) {
        lastError = error;
        const retryable = error?.status === 429 || [502, 503, 504].includes(error?.status) || (!error?.status && error?.name !== 'AbortError');
        if (retryable && attempt < 2) {
          const retryAfter = Number(error?.retryAfter);
          const wait = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : 500 * (2 ** attempt);
          await delay(wait, signal);
          continue;
        }
        if (signal?.aborted || error?.name === 'AbortError') throw new DOMException('Shared review request cancelled or timed out', 'AbortError');
        if (!error?.status) throw new Error(`Could not reach the shared review service. ${error?.message || ''}`.trim());
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    throw lastError || new Error('The shared review request failed.');
  };
  const result = reviewRequestChain.then(run, run);
  reviewRequestChain = result.then(() => undefined, () => undefined);
  return result;
}

/** Migrate old analyses and create local aliases for the same chess main line. */
function linkLocalReviews() {
  if (localReviewLinkPromise) return localReviewLinkPromise;
  localReviewLinkPromise = (async () => {
    const gamesById = new Map(state.games.map((game) => [game.id, game]));
    for (const analysis of Object.values(state.analyses)) {
      const game = gamesById.get(analysis.gameId);
      if (!game || analysis.reviewKey) continue;
      analysis.reviewKey = reviewKeyForGame(game);
      try { await dbPut('analyses', analysis); }
      catch (error) { toast(`Could not save review identity: ${error.message}`, 'error', 10000); }
    }
    const sources = new Map();
    for (const analysis of Object.values(state.analyses)) {
      if (!isCompleteAnalysis(analysis) || !analysis.reviewKey || sources.has(analysis.reviewKey)) continue;
      sources.set(analysis.reviewKey, analysis);
    }
    for (const game of state.games) {
      const key = reviewKeyForGame(game);
      const current = state.analyses[game.id];
      if (isCompleteAnalysis(current) && current.reviewKey === key) continue;
      const source = sources.get(key);
      if (!source) continue;
      const adapted = adaptReviewForGame({ key, review: source }, game, { reuseSource: 'local' });
      if (!adapted) continue;
      state.analyses[game.id] = adapted;
      try { await dbPut('analyses', adapted); }
      catch (error) { toast(`Could not save the reused review: ${error.message}`, 'error', 10000); }
    }
  })().finally(() => { localReviewLinkPromise = null; });
  return localReviewLinkPromise;
}

/**
 * Fetch missing completed reviews in bounded batches. The per-game promises
 * prevent Analyze from starting Stockfish while another caller is still looking
 * up the same game's shared copy.
 */
/** The public API accepts bounded batches; split large library imports honestly. */
async function lookupSharedReviews(items, signal) {
  const found = [];
  for (let start = 0; start < items.length; start += 500) {
    const chunk = items.slice(start, start + 500);
    const data = await reviewRequest('/api/reviews/lookup', { body: { keys: chunk.map((item) => item.key) }, signal });
    if (!Array.isArray(data.reviews)) throw new Error('The shared review service returned an invalid lookup response.');
    found.push(...data.reviews);
  }
  return found;
}

async function ensureSharedAnalyses(games, { notify = false } = {}) {
  if (state.settings.shareReviews === false || navigator.onLine === false) return [];
  await linkLocalReviews();
  const unique = [...new Map((Array.isArray(games) ? games : []).filter(Boolean).map((game) => [game.id, game])).values()];
  const candidates = unique.filter((game) => !isCompleteAnalysis(analysisFor(game.id)));
  if (!candidates.length) return [];
  const pending = candidates.filter((game) => !state.sharedReviewLoads.has(game.id));
  let batch = null;
  if (pending.length) {
    const items = pending.map((game) => ({ game, key: reviewKeyForGame(game) }));
    batch = (async () => {
      try {
        const reviews = await lookupSharedReviews(items);
        const byKey = new Map(reviews.filter((record) => record && typeof record.key === 'string').map((record) => [record.key, record]));
        const saved = [];
        for (const item of items) {
          const record = byKey.get(item.key);
          if (!record) continue;
          const adapted = adaptReviewForGame(record, item.game);
          if (!adapted) continue;
          adapted.reuseSource = 'shared';
          state.analyses[item.game.id] = adapted;
          await dbPut('analyses', adapted);
          saved.push(item.game.id);
        }
        state.sharedReviewStatus = saved.length
          ? { state: 'success', message: `${saved.length} shared review${saved.length === 1 ? '' : 's'} loaded from the Render service.` }
          : { state: 'idle', message: 'No saved shared copy was found for the requested games.' };
        if (saved.length) render();
        return { saved, error: null };
      } catch (error) {
        const message = reviewErrorMessage(error);
        state.sharedReviewStatus = { state: 'error', message };
        return { saved: [], error: new Error(message) };
      }
    })().finally(() => {
      for (const game of pending) if (state.sharedReviewLoads.get(game.id) === batch) state.sharedReviewLoads.delete(game.id);
    });
    for (const game of pending) state.sharedReviewLoads.set(game.id, batch);
  }
  const results = await Promise.all(candidates.map((game) => state.sharedReviewLoads.get(game.id) || Promise.resolve({ saved: [], error: null })));
  const saved = results.flatMap((result) => result.saved || []);
  const firstError = results.find((result) => result.error)?.error;
  if (notify) {
    const current = state.review && candidates.find((game) => game.id === state.review.gameId);
    if (current) {
      if (isCompleteAnalysis(analysisFor(current.id))) state.review.message = 'Saved review loaded; Stockfish was not run for this import.';
      else if (firstError) state.review.message = firstError.message;
      else state.review.message = 'No saved shared review was found. You can run Stockfish on this game.';
    }
    if (firstError) toast(firstError.message, 'error', 10000);
    render();
  }
  return saved;
}

async function publishSharedReview(game, analysis) {
  if (state.settings.shareReviews === false) return { ok: false, reason: 'disabled' };
  const payload = reviewRecordForAnalysis(game, analysis);
  if (!payload) return { ok: false, reason: 'incomplete' };
  try {
    await reviewRequest('/api/reviews', { method: 'PUT', body: payload });
    state.sharedReviewStatus = { state: 'success', message: 'Completed review published to the Render service.' };
    return { ok: true };
  } catch (error) {
    const message = reviewErrorMessage(error);
    state.sharedReviewStatus = { state: 'error', message };
    return { ok: false, error: new Error(message) };
  }
}

async function publishSavedReviews({ notify = true } = {}) {
  const unique = new Map();
  for (const game of state.games) {
    const analysis = analysisFor(game.id);
    if (!isCompleteAnalysis(analysis)) continue;
    const key = reviewKeyForGame(game);
    if (!unique.has(key)) unique.set(key, { game, analysis });
  }
  let published = 0; let failed = 0;
  for (const { game, analysis } of unique.values()) {
    const result = await publishSharedReview(game, analysis);
    if (result.ok) published++; else failed++;
  }
  if (notify) {
    if (!unique.size) toast('There are no complete saved reviews to publish yet.', 'info');
    else if (failed) toast(`${published} review${published === 1 ? '' : 's'} published; ${failed} could not be shared. Local copies are unchanged.`, 'error', 12000);
    else toast(`${published} completed review${published === 1 ? '' : 's'} published to the shared service.`, 'success');
  }
  render();
  return { published, failed, total: unique.size };
}

/* -------------------------------------------------------------------------- */
/* Stockfish Web Worker                                                       */
/* -------------------------------------------------------------------------- */

class StockfishEngine {
  constructor() {
    this.worker = null; this.waiters = []; this.current = null; this.chain = Promise.resolve(); this.initPromise = null;
    this.uciName = ''; this.cancelled = false; this.onDownload = null;
  }

  async init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.initialize().catch((error) => { this.initPromise = null; throw error; });
    return this.initPromise;
  }

  async initialize() {
    if (this.worker) return this;
    this.worker = new Worker(new URL('./vendor/stockfish-19-lite-single.js', import.meta.url));
    this.worker.onmessage = (event) => this.onMessage(event.data);
    this.worker.onerror = (event) => {
      const error = new Error(event.message || 'The Stockfish worker could not start. Serve the app over HTTP and check that the WASM file is present.');
      this.waiters.splice(0).forEach((waiter) => waiter.reject(error));
      if (this.current) { this.current.reject(error); this.current = null; }
    };
    this.worker.postMessage('uci');
    await this.waitFor((line) => line === 'uciok', 45000, 'Stockfish did not answer UCI initialization');
    this.worker.postMessage('isready');
    await this.waitFor((line) => line === 'readyok', 45000, 'Stockfish did not become ready');
    return this;
  }

  waitFor(predicate, timeout, label) {
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => { this.waiters = this.waiters.filter((item) => item !== waiter); reject(new Error(label || 'Engine request timed out')); }, timeout);
      this.waiters.push(waiter);
    });
  }

  onMessage(data) {
    if (typeof data !== 'string') { if (this.onDownload) this.onDownload(data); return; }
    const line = data.trim();
    if (line.startsWith('id name ')) this.uciName = line.slice(8);
    if (this.current && line.startsWith('info ')) this.parseInfo(line);
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(line)) {
        clearTimeout(waiter.timer); this.waiters = this.waiters.filter((item) => item !== waiter); waiter.resolve(line);
      }
    }
    if (this.current && line.startsWith('bestmove ')) {
      const current = this.current; this.current = null;
      const bestMove = line.split(/\s+/)[1] || '';
      clearTimeout(current.timer);
      current.resolve({ bestMove, ...(current.info || { cp: 0, mate: null, pv: [] }), depth: current.info?.depth || 0, nodes: current.info?.nodes || 0, time: current.info?.time || 0 });
    }
  }

  parseInfo(line) {
    const depth = line.match(/\bdepth (\d+)/);
    const score = line.match(/\bscore (cp|mate) (-?\d+)/);
    const pv = line.match(/\bpv (.*)$/);
    const nodes = line.match(/\bnodes (\d+)/);
    const time = line.match(/\btime (\d+)/);
    if (!score) return;
    this.current.info = {
      cp: score[1] === 'cp' ? Number(score[2]) : null,
      mate: score[1] === 'mate' ? Number(score[2]) : null,
      pv: pv ? pv[1].trim().split(/\s+/) : [],
      depth: depth ? Number(depth[1]) : 0,
      nodes: nodes ? Number(nodes[1]) : 0,
      time: time ? Number(time[1]) : 0,
    };
  }

  search(fen, depth = 10) {
    const run = async () => {
      if (this.cancelled) throw new DOMException('Analysis cancelled', 'AbortError');
      await this.init();
      if (this.cancelled) throw new DOMException('Analysis cancelled', 'AbortError');
      this.current = { info: null, resolve: null, reject: null, timer: null };
      const promise = new Promise((resolve, reject) => {
        this.current.resolve = resolve; this.current.reject = reject;
        this.current.timer = setTimeout(() => {
          const current = this.current; this.current = null;
          if (current) current.reject(new Error('Stockfish search timed out. Try the quick depth or re-analyze.'));
        }, 180000);
      });
      this.worker.postMessage(`position fen ${fen}`);
      this.worker.postMessage(`go depth ${depth}`);
      return promise;
    };
    this.chain = this.chain.then(run, run);
    return this.chain;
  }

  stop() {
    this.cancelled = true;
    try { this.worker?.postMessage('stop'); } catch { /* worker may already be gone */ }
  }

  reset() { this.cancelled = false; }

  async terminate() { try { this.worker?.postMessage('quit'); } catch {} this.worker = null; this.chain = Promise.resolve(); }
}

function engineInstance() {
  if (!state.engine) state.engine = new StockfishEngine();
  return state.engine;
}

function terminalEvaluation(fen) {
  const chess = new Chess(fen);
  if (chess.isCheckmate()) return { cp: -100000, mate: 0, pv: [], bestMove: '', depth: 0, nodes: 0, time: 0, terminal: 'checkmate' };
  if (chess.isDraw()) return { cp: 0, mate: null, pv: [], bestMove: '', depth: 0, nodes: 0, time: 0, terminal: 'draw' };
  return null;
}

function pvToSan(fen, pv) {
  if (!pv?.length) return { san: [], uci: [] };
  const chess = new Chess(fen);
  const san = []; const uci = [];
  for (const moveUci of pv.slice(0, 4)) {
    try {
      const move = chess.move({ from: moveUci.slice(0, 2), to: moveUci.slice(2, 4), promotion: moveUci[4] || undefined });
      san.push(move.san); uci.push(`${move.from}${move.to}${move.promotion || ''}`);
    } catch { break; }
  }
  return { san, uci };
}

function clockFromMove(move) {
  if (!move) return null;
  if (move.clockRemaining != null) return Number(move.clockRemaining);
  if (typeof move.clock === 'string') {
    const parts = move.clock.split(':').map(Number);
    if (parts.length === 3 && parts.every(Number.isFinite)) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2 && parts.every(Number.isFinite)) return parts[0] * 60 + parts[1];
  }
  return null;
}

async function analyzeGame(game, { resume = false, quiet = false, force = false } = {}) {
  if (!game || state.analysisJobs.has(game.id)) return;
  const running = [...state.analysisJobs.values()].find((job) => !job.cancelled);
  if (running) { toast('Another game is already being analyzed. Stop and save it first, or wait for it to finish.', 'info'); return; }
  const existing = state.analyses[game.id] || await dbGet('analyses', game.id);
  const reviewKey = reviewKeyForGame(game);
  if (!force && isCompleteAnalysis(existing) && (!existing.reviewKey || existing.reviewKey === reviewKey)) {
    if (!existing.reviewKey) {
      existing.reviewKey = reviewKey;
      state.analyses[game.id] = existing;
      await dbPut('analyses', existing).catch((error) => toast(`Could not save review identity: ${error.message}`, 'error'));
    }
    if (!quiet) toast('Saved review opened; Stockfish was not run.', 'success');
    render();
    return;
  }
  if (!force) {
    await ensureSharedAnalyses([game], { notify: !quiet });
    const reused = state.analyses[game.id];
    if (isCompleteAnalysis(reused) && reused.reviewKey === reviewKey) {
      if (!quiet) toast('Saved review opened; Stockfish was not run.', 'success');
      render();
      return;
    }
  }
  const engine = engineInstance();
  const canResume = resume && existing && ['paused', 'analyzing'].includes(existing.status) && [ENGINE_NAME, 'Stockfish 19 · lite WASM'].includes(existing.engine) && existing.depth === Number(state.settings.depth);
  const analysis = canResume ? existing : {
    gameId: game.id, playerId: game.playerId, reviewKey, engine: ENGINE_NAME, depth: Number(state.settings.depth),
    status: 'analyzing', startedAt: new Date().toISOString(), moves: [], evals: [], error: null,
  };
  analysis.reviewKey ||= reviewKey;
  if (!canResume) engine.reset();
  else engine.reset();
  const job = { type: 'analysis', gameId: game.id, playerId: game.playerId, cancelled: false, done: 0, total: (game.moves?.length || 0) + 1, unit: 'positions', description: 'Loading Stockfish…', startedAt: Date.now() };
  state.analysisJobs.set(game.id, job);
  analysis.status = 'analyzing'; analysis.error = null;
  state.analyses[game.id] = analysis;
  await dbPut('analyses', analysis);
  render();
  try {
    await engine.init();
    job.description = `Stockfish ready · ${game.moves?.length || 0} plies`;
    const moves = game.moves?.length ? game.moves : parsePgn(game.pgn).moves;
    job.total = moves.length + 1;
    const evals = Array.isArray(analysis.evals) ? analysis.evals : [];
    const records = Array.isArray(analysis.moves) ? analysis.moves : [];
    analysis.evals = evals; analysis.moves = records;
    for (let position = 0; position <= moves.length; position++) {
      if (job.cancelled) throw new DOMException('Analysis paused by you', 'AbortError');
      const fen = position < moves.length ? moves[position].before : (moves[position - 1]?.after || game.finalFen || DEFAULT_POSITION);
      if (!evals[position]) {
        job.description = `Position ${position + 1} of ${moves.length + 1} · depth ${analysis.depth}`;
        jobProgress(job, {});
        const terminal = terminalEvaluation(fen);
        const result = terminal || await engine.search(fen, analysis.depth);
        evals[position] = {
          fen, cp: result.cp == null ? scoreToCp(result) : result.cp, mate: result.mate ?? null,
          bestMove: result.bestMove || '', pv: result.pv || [], depth: result.depth || analysis.depth,
          nodes: result.nodes || 0, time: result.time || 0, terminal: result.terminal || null,
        };
        if (position % 2 === 0 || position === moves.length) await dbPut('analyses', analysis);
      }
      if (position > 0 && !records[position - 1]) {
        const played = moves[position - 1];
        const beforeEval = evals[position - 1]; const afterEval = evals[position];
        const beforeCp = scoreToCp(beforeEval); const afterCp = scoreToCp(afterEval);
        const afterForPlayer = -afterCp;
        const rawCpLoss = Math.max(0, beforeCp + afterCp);
        // Mate scores are retained in beforeCp/afterCp, but cap their aggregate
        // centipawn-loss contribution so one forced mate does not dwarf ACPL.
        const cpLoss = Math.min(1000, rawCpLoss);
        const bestLine = pvToSan(played.before, beforeEval.pv?.length ? beforeEval.pv : (beforeEval.bestMove ? [beforeEval.bestMove] : []));
        const bestUci = bestLine.uci[0] || beforeEval.bestMove || '';
        const bestSan = bestLine.san[0] || '';
        const themes = detectTacticalThemes({ beforeFen: played.before, afterFen: played.after, playedMove: played, bestMove: bestUci ? { uci: bestUci, from: bestUci.slice(0, 2), to: bestUci.slice(2, 4), promotion: bestUci[4] } : null, bestSan, playedSan: played.san, beforeEval, afterEval });
        const classified = classifyMove({ cpLoss, playedUci: played.uci, bestUci, ply: position, beforeCp, afterForPlayer, beforeMate: beforeEval.mate, afterMate: afterEval.mate, themes });
        records[position - 1] = {
          ...played, phase: phaseForMove(played.before, position), beforeCp, afterCp, afterForPlayer, rawCpLoss,
          cpLoss: classified.cpLoss, classification: classified.classification, missedWin: classified.missedWin,
          themes: classified.themes, bestMove: bestUci, bestUci, bestSan, bestLine: bestLine.san, bestLineUci: bestLine.uci,
          winBefore: cpToWinPercent(beforeCp), winAfter: cpToWinPercent(afterForPlayer),
          clockRemaining: clockFromMove(played), engine: ENGINE_NAME, depth: analysis.depth,
        };
        job.done = position; jobProgress(job, { description: `${records.length} of ${moves.length} moves classified` });
        if (position % 2 === 0 || position === moves.length) await dbPut('analyses', analysis);
      }
      job.done = Math.max(job.done, position); jobProgress(job, {});
    }
    analysis.status = 'complete'; analysis.completedAt = new Date().toISOString(); analysis.error = null;
    analysis.moves = records; analysis.evals = evals;
    await dbPut('analyses', analysis);
    if (!quiet) toast(`Analysis complete: ${game.opponent} · ${records.length} plies analyzed by ${ENGINE_NAME}.`, 'success');
    render();
    const publishResult = await publishSharedReview(game, analysis);
    if (!quiet && publishResult.error) toast(`Analysis is saved on this device, but sharing failed: ${publishResult.error.message}`, 'error', 12000);
  } catch (error) {
    const cancelled = error.name === 'AbortError' || job.cancelled;
    analysis.status = cancelled ? 'paused' : 'error'; analysis.error = cancelled ? 'Analysis paused. Resume when you are ready.' : error.message;
    await dbPut('analyses', analysis).catch(() => {});
    if (!quiet) toast(cancelled ? 'Analysis paused. Your partial results are saved.' : `Analysis failed: ${error.message}`, cancelled ? 'info' : 'error', 10000);
    render();
  } finally {
    state.analysisJobs.delete(game.id);
    if (!quiet) updateJobUI(job);
    render();
  }
}

async function analyzeRecent() {
  const player = activePlayer(); if (!player) return;
  await ensureSharedAnalyses(playerGames(player), { notify: false });
  const candidates = sortedGames(playerGames(player)).filter((game) => { const analysis = analysisFor(game.id); return !analysis?.moves?.length || ['error', 'paused', 'analyzing'].includes(analysis.status); });
  if (!candidates.length) { toast('Every imported game already has an analysis. Re-analyze from Review if you want a deeper search.', 'info'); return; }
  const selected = candidates.slice(0, 5);
  toast(`Analyzing ${selected.length} recent game${selected.length === 1 ? '' : 's'} with ${ENGINE_NAME}. You can leave this tab; progress is saved.`, 'info');
  for (const game of selected) {
    if ([...state.analysisJobs.values()].some((job) => job.cancelled)) break;
    await analyzeGame(game, { quiet: true, resume: ['paused', 'analyzing'].includes(analysisFor(game.id)?.status) });
  }
  toast('Recent-game analysis pass finished. Open Games to inspect the saved results.', 'success');
  render();
}

/* -------------------------------------------------------------------------- */
/* Boards and interactive review                                              */
/* -------------------------------------------------------------------------- */

const GLYPHS = {
  w: { k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' },
  b: { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' },
};

function chessFromFen(fen) { return new Chess(fen || DEFAULT_POSITION); }
function moveFromUci(chess, uci) { return chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined }); }

function reviewChess() {
  if (!state.review) return null;
  const game = state.games.find((item) => item.id === state.review.gameId);
  if (!game) return null;
  try {
    if (state.review.tryFen) return chessFromFen(state.review.tryFen);
    const chess = chessFromFen(game.initialFen);
    const count = clamp(state.review.ply || 0, 0, game.moves?.length || 0);
    for (let index = 0; index < count; index++) moveFromUci(chess, game.moves[index].uci);
    return chess;
  } catch {
    return null;
  }
}

function arrowPositionFor(review, chess) {
  const fen = review?.tryMode && review?.tryFen && chess ? chess.fen() : null;
  return { fen, key: fen ? `try:${fen}` : String(review?.ply || 0) };
}

function customArrowsFor(game, ply, fen = null) {
  const key = fen ? `try:${fen}` : String(ply);
  return normalizeReviewArrows(game?.customArrows?.[key]);
}

function boardHtml(chess, options = {}) {
  const orientation = options.orientation === 'black' ? 'black' : 'white';
  const rows = orientation === 'white' ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const cols = orientation === 'white' ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const board = chess.board();
  const selected = options.selected || null;
  let legal = [];
  if (selected && options.interactive) {
    try { legal = chess.moves({ square: selected, verbose: true }); } catch { legal = []; }
  }
  const legalTargets = new Set(legal.map((move) => move.to));
  const captureTargets = new Set(legal.filter((move) => move.captured).map((move) => move.to));
  const lastMove = options.lastMove || null;
  const checkSquare = chess.isCheck() ? (() => { const king = board.flat().find((piece) => piece?.type === 'k' && piece.color === chess.turn()); return king?.square; })() : null;
  const squareName = (row, col) => `${'abcdefgh'[col]}${8 - row}`;
  const boardType = options.boardType || 'review';
  let html = `<div class="board" data-board="${attr(boardType)}" role="group" aria-label="Chess board, ${orientation} orientation">`;
  const displayPositions = new Map();
  rows.forEach((row, displayRow) => cols.forEach((col, displayCol) => {
    const square = squareName(row, col); displayPositions.set(square, { x: displayCol, y: displayRow });
    const piece = board[row][col];
    const squareType = (row + col) % 2 === 0 ? 'light' : 'dark';
    const classes = ['square', squareType];
    if (selected === square) classes.push('selected');
    if (legalTargets.has(square)) classes.push('legal');
    if (captureTargets.has(square)) classes.push('capture');
    if (lastMove && (lastMove.from === square || lastMove.to === square)) classes.push('last-move');
    if (checkSquare === square) classes.push('check');
    const label = `${square}${piece ? `, ${piece.color === 'w' ? 'white' : 'black'} ${piece.type}` : ', empty'}`;
    const wood = WOOD_URLS[squareType];
    html += `<div class="${classes.join(' ')}" style="background-image:url('${wood}')" data-action="square" data-square="${square}" role="button" tabindex="0" aria-label="${attr(label)}">`;
    if (piece) {
      const pieceUrl = PIECE_URLS[`${piece.color}${piece.type.toUpperCase()}`];
      html += pieceUrl
        ? `<img class="piece ${piece.color === 'w' ? 'white' : 'black'}" src="${pieceUrl}" alt="" aria-hidden="true" draggable="false">`
        : `<span class="piece ${piece.color === 'w' ? 'white' : 'black'}" aria-hidden="true">${GLYPHS[piece.color][piece.type]}</span>`;
    }
    if (displayRow === 7) html += `<span class="coord file">${'abcdefgh'[col]}</span>`;
    if (displayCol === 0) html += `<span class="coord rank">${8 - row}</span>`;
    html += '</div>';
  }));
  const arrows = [];
  if (options.arrow?.from && options.arrow?.to) arrows.push({ from: options.arrow.from, to: options.arrow.to, kind: 'engine' });
  for (const arrow of normalizeReviewArrows(options.customArrows)) arrows.push({ ...arrow, kind: 'custom' });
  if (arrows.length) {
    const markerPrefix = `postmortem-${boardType}-arrow`;
    html += `<svg class="board-arrows" viewBox="0 0 800 800" preserveAspectRatio="none" aria-hidden="true"><defs>`;
    for (const [kind, color] of [['engine', '#83b9ff'], ['custom', '#ffd84d']]) {
      html += `<marker id="${markerPrefix}-${kind}" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0,0 L0,7 L7,3.5 z" fill="${color}"/></marker>`;
    }
    html += '</defs>';
    for (const arrow of arrows) {
      const from = displayPositions.get(arrow.from); const to = displayPositions.get(arrow.to);
      if (!from || !to || (from.x === to.x && from.y === to.y)) continue;
      const dx = (to.x - from.x) * 100; const dy = (to.y - from.y) * 100;
      const length = Math.hypot(dx, dy); const trim = 12;
      const x1 = from.x * 100 + 50 + dx / length * trim; const y1 = from.y * 100 + 50 + dy / length * trim;
      const x2 = to.x * 100 + 50 - dx / length * trim; const y2 = to.y * 100 + 50 - dy / length * trim;
      html += `<line class="arrow-${arrow.kind}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" marker-end="url(#${markerPrefix}-${arrow.kind})"/>`;
    }
    html += '</svg>';
  }
  html += '</div>';
  return html;
}

let reviewAudioContext = null;
function playReviewSound(kind = 'move') {
  if (state.settings.sounds === false) return;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return;
  try {
    reviewAudioContext ||= new AudioContextClass();
    if (reviewAudioContext.state === 'suspended') reviewAudioContext.resume().catch(() => {});
    const notes = kind === 'check' ? [[440, 0], [660, 0.075]] : [[
      kind === 'capture' ? 120 : kind === 'arrow' ? 440 : kind === 'error' ? 150 : 210,
      0,
    ]];
    const now = reviewAudioContext.currentTime;
    for (const [frequency, offset] of notes) {
      const oscillator = reviewAudioContext.createOscillator();
      const gain = reviewAudioContext.createGain();
      const start = now + offset;
      const duration = kind === 'arrow' ? 0.07 : 0.055;
      oscillator.type = kind === 'capture' ? 'triangle' : 'sine';
      oscillator.frequency.setValueAtTime(frequency, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(kind === 'arrow' ? 0.018 : 0.025, start + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      oscillator.connect(gain); gain.connect(reviewAudioContext.destination);
      oscillator.start(start); oscillator.stop(start + duration + 0.01);
    }
  } catch { /* Audio is optional; a browser policy must not break review. */ }
}

function setReviewPly(nextPly, { sound = true } = {}) {
  const review = state.review;
  if (!review || review.tryBusy) return;
  const game = state.games.find((item) => item.id === review.gameId);
  if (!game) return;
  const next = clamp(Number(nextPly) || 0, 0, game.moves?.length || 0);
  if (next === (review.ply || 0)) return;
  review.ply = next;
  review.tryMode = false;
  clearTryState(review);
  review.selected = null; review.message = '';
  if (sound) playReviewSound('move');
  render();
}

function stepReviewPly(delta) {
  if (state.review) setReviewPly((state.review.ply || 0) + delta);
}

async function addCustomArrow(from, to) {
  const review = state.review;
  const game = state.games.find((item) => item.id === review?.gameId);
  const chess = reviewChess();
  if (!review || !game || !chess || review.tryBusy) return;
  const { key, fen } = arrowPositionFor(review, chess);
  if (!/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to) || from === to) {
    review.message = 'Choose two different squares for the yellow arrow.'; render(); return;
  }
  const existing = customArrowsFor(game, review.ply, fen);
  if (existing.some((arrow) => arrow.from === from && arrow.to === to)) {
    review.message = 'That yellow arrow is already on this position.'; render(); return;
  }
  if (existing.length >= 12) {
    review.message = 'A position can have up to 12 yellow arrows. Clear some before adding more.'; render(); return;
  }
  const updatedGame = {
    ...game,
    customArrows: { ...(game.customArrows || {}), [key]: [...existing, { from, to }] },
  };
  try {
    await dbPut('games', updatedGame);
    state.games = state.games.map((item) => item.id === game.id ? updatedGame : item);
    review.message = `Yellow arrow ${from} → ${to} saved for this ${fen ? 'Try-it' : 'game'} position.`;
    playReviewSound('arrow');
  } catch (error) {
    review.message = `Could not save the yellow arrow: ${error.message}`;
    toast(`Could not save the arrow: ${error.message}`, 'error', 10000);
  }
  render();
}

function hasReviewCustomArrows() {
  const review = state.review;
  const game = state.games.find((item) => item.id === review?.gameId);
  const chess = reviewChess();
  if (!review || !game || !chess) return false;
  const { fen } = arrowPositionFor(review, chess);
  return customArrowsFor(game, review.ply, fen).length > 0;
}

async function clearCustomArrows() {
  const review = state.review;
  const game = state.games.find((item) => item.id === review?.gameId);
  const chess = reviewChess();
  if (!review || !game || !chess || review.tryBusy) return;
  const { key } = arrowPositionFor(review, chess);
  const customArrows = { ...(game.customArrows || {}) };
  delete customArrows[key];
  const updatedGame = { ...game, customArrows };
  try {
    await dbPut('games', updatedGame);
    state.games = state.games.map((item) => item.id === game.id ? updatedGame : item);
    review.message = 'Yellow arrows cleared for this position.';
    playReviewSound('move');
  } catch (error) { toast(`Could not clear arrows: ${error.message}`, 'error', 10000); }
  render();
}

function clearTryState(review) {
  if (!review) return;
  Object.assign(review, { tryFen: null, tryBasePly: review.ply || 0, tryMoveCount: 0, tryLastMove: null, tryResponseSan: '', tryEval: null, tryBeforeCp: null, tryAfterCp: null, tryBusy: false });
}

function createReviewState(game, moveIndex = null) {
  return {
    gameId: game.id, ply: moveIndex == null ? 0 : clamp(Number(moveIndex), 0, game.moves?.length || 0),
    orientation: game.playerColor === 'b' ? 'black' : 'white', selected: null, tryMode: false,
    tryFen: null, tryBasePly: 0, tryMoveCount: 0, tryLastMove: null, tryResponseSan: '', tryEval: null,
    tryBeforeCp: null, tryAfterCp: null, tryBusy: false,
    showArrows: true, message: '',
  };
}

function ensureReviewSelection() {
  if (state.tab !== 'review') return;
  const current = state.review && state.games.find((item) => item.id === state.review.gameId && item.playerId === activePlayer()?.id);
  if (current) return;
  const game = sortedGames(playerGames())[0] || null;
  if (game) state.reviewPanel = 'report';
  state.review = game ? createReviewState(game) : null;
}

function openReview(gameId, moveIndex = null) {
  const game = state.games.find((item) => item.id === gameId);
  if (!game || game.playerId !== activePlayer()?.id) { toast('That game is not in the active player’s library. Switch players or sync it first.', 'error'); return; }
  state.reviewPanel = 'report';
  state.review = createReviewState(game, moveIndex);
  state.tab = 'review'; history.replaceState(null, '', '#review'); render();
  ensureSharedAnalyses([game], { notify: true }).catch((error) => {
    const message = reviewErrorMessage(error);
    state.sharedReviewStatus = { state: 'error', message };
    if (state.review?.gameId === game.id) state.review.message = message;
    render();
  });
}

function moveCommentary(move) {
  const themes = (move.themes || []).join(', ');
  return `${move.classification}${themes ? ` · ${themes}` : ''}: ${move.san}${move.bestSan ? ` — best ${move.bestSan}` : ''}.`;
}

function verticalEvalBar(whiteCp, whiteWin) {
  const available = Number.isFinite(whiteCp) && Number.isFinite(whiteWin);
  const percentage = available ? clamp(whiteWin, 0, 100) : 0;
  const label = available ? `White evaluation ${formatCp(whiteCp)}` : 'Evaluation unavailable';
  return `<div class="eval-bar-vertical" role="img" aria-label="${attr(label)}" title="${attr(label)}"><span class="eval-vertical-label">Black</span><div class="eval-vertical-track ${available ? '' : 'unavailable'}"><div class="eval-vertical-white" style="height:${percentage}%"></div></div><span class="eval-vertical-label">White</span><span class="eval-number">${available ? formatCp(whiteCp) : '—'}</span></div>`;
}

function tacticalLineHtml(line) {
  if (!line?.length) return '';
  return `<div class="tactical-line">${line.map((move) => `<span class="tactical-move ${move.captured ? 'capture' : ''}" title="${attr(move.captured ? `${move.san} captures on ${move.targetSquare || move.to}` : move.san)}"><small>${escapeHtml(move.label)}</small> ${escapeHtml(move.san)}</span>`).join('')}</div>`;
}

function similarPuzzlesForReview(game, tactical, currentTactical, currentMove) {
  const player = activePlayer();
  if (!player) return [];
  const games = playerGames(player);
  const analyses = Object.fromEntries(games.map((item) => [item.id, state.analyses[item.id]]).filter(([, value]) => value));
  const themes = new Set([...(tactical?.themes || []), ...(currentTactical?.themes || [])]);
  if (!themes.size) return [];
  const matches = generatePuzzles(games, analyses).filter((puzzle) => (
    [...themes].some((theme) => puzzle.theme === theme || puzzle.themes?.includes(theme))
  ));
  const different = matches.filter((puzzle) => puzzle.fen !== currentMove?.before);
  // A single analyzed game often has only the current position. Offer that
  // validated practice position rather than hiding the only useful match;
  // when other matches exist, keep the tile strictly about similar positions.
  return (different.length ? different : matches).slice(0, 3);
}

function renderReview() {
  const game = state.games.find((item) => item.id === state.review?.gameId);
  if (!game || game.playerId !== activePlayer()?.id) return pageHead('Postmortem mode', 'Review a game', 'Review opens your most recent imported game automatically. Import or sync a game to begin.') + `<div class="card">${emptyState('review', 'No game selected', 'Import a game or sync an account. Your board and move list will appear here automatically.', `<button class="btn btn-primary btn-small" data-tab="games">Browse games</button>`)}</div>`;
  const analysis = analysisFor(game.id);
  const chess = reviewChess();
  if (!chess) return pageHead('Postmortem mode', 'Review unavailable', 'This game has no readable position.') + `<div class="card">${emptyState('review', 'Position unavailable', game.parseError || 'The imported record could not be replayed.')}</div>`;
  const reviewPanel = state.reviewPanel === 'practice' ? 'insights' : ['report', 'moves', 'analysis', 'insights'].includes(state.reviewPanel) ? state.reviewPanel : 'report';
  state.reviewPanel = reviewPanel;
  const ply = state.review.ply || 0;
  const tryMode = state.review.tryMode;
  const currentMove = !tryMode && ply > 0 ? game.moves?.[ply - 1] : null;
  const currentAnalysis = !tryMode && ply > 0 ? analysis?.moves?.[ply - 1] : null;
  const currentEval = reviewEvalAtPly(analysis, ply) || currentAnalysis;
  let whiteCp = null;
  if (state.review.tryEval) {
    const cp = scoreToCp(state.review.tryEval);
    whiteCp = chess.turn() === 'w' ? cp : -cp;
  } else if (currentEval) {
    const cp = currentEval.cp != null ? currentEval.cp : currentEval.afterCp;
    whiteCp = chess.turn() === 'w' ? cp : -cp;
  }
  const whiteWin = whiteCp == null ? 50 : cpToWinPercent(whiteCp);
  const keyMoments = (analysis?.moves || []).filter((move) => ['Mistake', 'Blunder'].includes(move.classification) || move.missedWin);
  const positionEval = tryMode ? null : reviewEvalAtPly(analysis, ply);
  const beforeEval = ply > 0 ? (analysis?.evals?.[ply - 1] || analysis?.moves?.[ply - 1] || null) : positionEval;
  const tactical = buildTacticalReview({ fen: chess.fen(), playedMove: currentMove, playedAnalysis: currentAnalysis, positionEval, beforeEval });
  const currentTactical = buildTacticalReview({ fen: chess.fen(), positionEval, beforeEval: positionEval });
  const canReviewMove = Boolean(currentMove && currentAnalysis);
  const captureLabel = tactical.captureTarget === 'played-piece'
    ? tactical.captureSource === 'legal'
      ? 'Moved piece can be captured now · legal move, not engine-backed'
      : `Moved piece capture · ${tactical.afterLineVerified ? 'verified engine move order' : 'partial engine replay'}`
    : tactical.captureSource === 'legal'
      ? 'Legal capture available · not engine-backed'
      : tactical.afterLineVerified ? 'Engine continuation · verified move order' : 'Saved engine response · partial replay';
  const similarPuzzles = canReviewMove ? similarPuzzlesForReview(game, tactical, currentTactical, currentMove) : [];
  state.similarPuzzles = similarPuzzles;
  const onlyCurrentMatch = similarPuzzles.length > 0 && similarPuzzles.every((puzzle) => puzzle.fen === currentMove?.before);
  const practiceThemes = canReviewMove ? [...new Set([...(tactical.themes || []), ...(currentTactical.themes || [])])] : [];
  const enginePv = Array.isArray(positionEval?.pv) && positionEval.pv.length
    ? positionEval.pv
    : Array.isArray(positionEval?.bestLineUci) && positionEval.bestLineUci.length
      ? positionEval.bestLineUci
      : positionEval?.bestMove ? [positionEval.bestMove] : [];
  const engineBestUci = positionEval?.bestMove || positionEval?.bestUci || enginePv[0] || currentTactical.bestMove?.uci || '';
  const lastMove = tryMode && state.review.tryLastMove ? state.review.tryLastMove : currentMove ? { from: currentMove.from, to: currentMove.to } : null;
  const arrow = !tryMode && state.review.showArrows && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(engineBestUci) ? { from: engineBestUci.slice(0, 2), to: engineBestUci.slice(2, 4) } : null;
  const { fen: arrowFen } = arrowPositionFor(state.review, chess);
  const customArrows = customArrowsFor(game, ply, arrowFen);
  const analysisRunning = state.analysisJobs.has(game.id);
  const actions = `<button class="btn btn-primary" data-action="analyze-game" data-game-id="${attr(game.id)}" ${analysisRunning ? 'disabled' : ''}>${analysisRunning ? 'Analysis running…' : analysis?.status === 'complete' ? 'Re-analyze' : ['paused', 'analyzing'].includes(analysis?.status) ? 'Resume analysis' : 'Analyze with Stockfish'}</button>`;
  const engineDepth = analysis?.depth ? `<span class="pill pill-green">depth ${escapeHtml(analysis.depth)}</span>` : '';
  const classificationPill = currentAnalysis?.classification ? `<span class="pill ${['Blunder'].includes(currentAnalysis.classification) ? 'pill-red' : ['Mistake', 'Inaccuracy'].includes(currentAnalysis.classification) ? 'pill-orange' : 'pill-green'}">${escapeHtml(currentAnalysis.classification)}</span>` : '';
  const keyMomentsHtml = keyMoments.length
    ? `<div class="key-moments">${keyMoments.slice(0, 30).map((move) => `<button class="key-moment" data-action="jump-ply" data-ply="${move.ply}"><span class="pill ${move.classification === 'Blunder' ? 'pill-red' : 'pill-orange'}">${escapeHtml(move.classification)}</span><div><span class="moment-san">${move.moveNumber}${move.color === 'b' ? '…' : '.'} ${escapeHtml(move.san)}</span><small>${move.cpLoss} cp loss${move.bestSan ? ` · best ${escapeHtml(move.bestSan)}` : ''}</small><div class="tiny muted">${escapeHtml(moveCommentary(move))}</div></div></button>`).join('')}</div>`
    : emptyState('target', analysis ? 'No major mistakes classified' : 'Analyze to reveal key moments', analysis ? 'This game has no mistake or blunder classifications at the current thresholds.' : 'Run Stockfish to classify the game’s critical moments.');
  const metrics = gameReviewMetrics(analysis, game);
  const classificationOrder = ['Brilliant', 'Best', 'Excellent', 'Good', 'Book', 'Inaccuracy', 'Mistake', 'Blunder', 'Unclassified'];
  const classificationRows = classificationOrder.filter((label) => metrics.classificationCounts[label]).map((label) => {
    const tone = ['Blunder', 'Mistake'].includes(label) ? 'red' : ['Inaccuracy', 'Good'].includes(label) ? 'orange' : 'green';
    return `<div class="review-classification-row"><span class="classification-dot ${tone}"></span><span>${escapeHtml(label)}</span><strong>${metrics.classificationCounts[label]}</strong></div>`;
  }).join('');
  const accuracyValue = metrics.accuracy == null ? '—' : `${metrics.accuracy.toFixed(1)}%`;
  const eloValue = metrics.estimatedElo == null ? '—' : `~${metrics.estimatedElo}`;
  const reportTile = `<section class="card review-tile report-tile report-panel">
    <div class="tile-heading"><div><div class="eyebrow">Game report</div><h2 class="card-title">How accurate was this game?</h2></div><span class="pill ${isCompleteAnalysis(analysis) ? 'pill-green' : 'pill-orange'}">${isCompleteAnalysis(analysis) ? 'Analyzed' : analysis?.moves?.length ? 'Partial' : 'Not analyzed'}</span></div>
    <div class="review-rating-baseline"><span>${escapeHtml(activePlayer()?.username || 'You')} · ${escapeHtml(game.playerRating || '—')}</span><span>${escapeHtml(game.opponent || 'Opponent')} · ${escapeHtml(game.opponentRating || '—')}</span></div>
    <div class="review-metric-grid">
      <div class="review-metric accuracy-metric"><span>Accuracy estimate</span><strong>${accuracyValue}</strong><small>${metrics.acpl == null ? 'Run Stockfish to calculate' : `ACPL ${Math.round(metrics.acpl)} cp`}</small></div>
      <div class="review-metric rating-metric"><span>Estimated Elo</span><strong>${eloValue}</strong><small>${game.playerRating ? `anchored to ${escapeHtml(game.playerRating)}` : 'saved player rating needed'}</small></div>
    </div>
    <div class="review-classification-list">${classificationRows || '<p class="tile-empty">Analyze your moves to see Best, Inaccuracy, Mistake, and Blunder counts.</p>'}</div>
    <p class="tile-hint">Accuracy is a rough ACPL-based estimate, not an official score. Elo is a rough estimate anchored to the saved player rating, not a rating history.</p>
  </section>`;
  const reviewHeader = pageHead('Postmortem mode', `${game.opponent || 'Imported game'}`, `${colorName(game.playerColor)} · ${resultLabel(game.resultForPlayer)} · ${formatDate(game.date)} · ${game.timeControlLabel || 'Time control unknown'}`, actions);
  const reviewNotices = `${renderAnalysisJobs(game.playerId)}${analysis?.reuseSource ? `<div class="form-success">Saved review reused from ${analysis.reuseSource === 'shared' ? 'the shared Render service' : 'this device'}; no new Stockfish analysis was run for this import.</div>` : ''}${state.review.tryBusy ? '<div class="form-note review-inline-note">Stockfish is choosing a response in the Web Worker…</div>' : ''}${state.review.message ? `<div class="form-note review-inline-note" style="color:var(--accent)">${escapeHtml(state.review.message)}</div>` : ''}`;
  return `<div class="review-layout">
      <section class="card review-board-card">
        <div class="review-board-top"><div><h2>${escapeHtml(game.opening || game.eco || 'Game review')}</h2><div class="small muted" style="margin-top:5px">${tryMode ? `Try line · ${state.review.tryMoveCount || 0} move${state.review.tryMoveCount === 1 ? '' : 's'}` : `Ply ${ply} / ${game.moves?.length || 0}`} · ${escapeHtml(colorName(chess.turn()))} to move</div></div><button class="icon-button" data-action="flip-board" aria-label="Flip board">⇄</button></div>
        <div class="board-with-eval"><div class="board-shell">${boardHtml(chess, { orientation: state.review.orientation, selected: state.review.selected, interactive: !state.review.tryBusy, lastMove, arrow, customArrows })}</div>${verticalEvalBar(whiteCp, whiteWin)}</div>
        ${renderReviewMoveStrip(game, analysis, ply)}
        <div class="board-caption"><span>${tryMode ? 'Try-it: click to play · right-drag to annotate · left-click to clear' : 'Right-drag to draw a yellow arrow · left-click to clear'}</span><span>${tryMode ? 'Try-it mode is on' : '← previous · next →'}</span></div>
      </section>
      <aside class="review-side panel-${reviewPanel}">
        <div class="review-side-header">${reviewHeader}</div>
        <div class="review-panel-tabs" role="tablist" aria-label="Review panel">
          ${[['report', 'Report'], ['moves', 'Moves'], ['analysis', 'Analysis'], ['insights', 'Insights']].map(([panel, label]) => `<button type="button" role="tab" aria-selected="${reviewPanel === panel}" data-action="review-panel" data-panel="${panel}">${label}</button>`).join('')}
        </div>
        <div class="review-panel-body">
        <div class="review-notices">${reviewNotices}</div>
        ${reportTile}
        <section class="card review-tile engine-tile">
          <div class="tile-heading"><div><div class="eyebrow">Engine</div><h2 class="card-title">Best move now</h2></div>${engineDepth}</div>
          ${currentTactical.bestMove?.san ? `<div class="best-move-san">${escapeHtml(currentTactical.bestMove.san)}</div>` : '<p class="tile-empty">No engine best move is saved for this position.</p>'}
          ${currentTactical.bestLineText ? `<div class="engine-line"><span>Line:</span> ${escapeHtml(currentTactical.bestLineText)}</div>${!currentTactical.bestLineVerified ? `<p class="tile-hint">${currentTactical.bestLineTruncated ? 'Saved line is truncated to the first 8 plies and may be incomplete.' : 'Saved line shown; its UCI moves could not be fully replayed.'}</p>` : ''}` : '<p class="tile-hint">Analyze this position to populate a principal variation.</p>'}
          <p class="tile-explanation">${escapeHtml(currentTactical.bestIdea)}</p>
          ${currentTactical.captureLine.length ? `<div class="capture-preview"><span class="tile-label">Capture in the engine line</span>${tacticalLineHtml(currentTactical.captureLine)}</div>` : ''}
        </section>
        <section class="card review-tile tactic-tile">
          <div class="tile-heading"><div><div class="eyebrow">Move review</div><h2 class="card-title">${currentMove ? `Why ${escapeHtml(currentMove.san)}?` : 'Why this move?'}</h2></div>${classificationPill}</div>
          ${currentMove && currentAnalysis ? `<p class="tile-explanation">${escapeHtml(tactical.explanation)}</p>` : '<p class="tile-empty">Select a played move with saved analysis to see its tactical explanation.</p>'}
          ${canReviewMove && tactical.playedCaptureLine.length ? `<div class="capture-box played-capture"><span class="tile-label">Played capture · verified legal move</span>${tacticalLineHtml(tactical.playedCaptureLine)}</div>` : ''}
          ${canReviewMove && tactical.opponentMate ? `<div class="capture-box loss-line"><span class="tile-label">${tactical.lossLineVerified ? tactical.forcedMate ? 'Opponent forced mate · verified move order' : 'Opponent mate in saved line · verified move order' : 'Opponent mate indicated · partial or unavailable line'}</span>${tactical.lossLine.length ? tacticalLineHtml(tactical.lossLine) : '<p class="tile-hint">The saved evaluation indicates a forced mate, but no complete move order is saved.</p>'}${tactical.lossLine.length && !tactical.lossLineVerified ? '<p class="tile-hint">The displayed mate line is only a partial replay.</p>' : ''}</div>` : ''}
          ${canReviewMove && tactical.captureLine.length ? `<div class="capture-box"><span class="tile-label">${captureLabel}</span>${tacticalLineHtml(tactical.captureLine)}</div>` : ''}
          ${canReviewMove && tactical.captureSource === 'engine' && tactical.afterLine.length && !tactical.afterLineVerified ? '<p class="tile-hint">The saved response line is incomplete after the displayed capture.</p>' : ''}
          ${canReviewMove && tactical.afterLine.length ? `<details class="reply-details"><summary>Full saved engine reply · ${tactical.afterLine.length} plies · ${tactical.afterLineVerified ? 'verified move order' : 'partial replay'}</summary>${tacticalLineHtml(tactical.afterLine)}</details>` : ''}
        </section>
        <section class="card review-tile practice-tile">
          <div class="tile-heading"><div><div class="eyebrow">Train the pattern</div><h2 class="card-title">Practice similar</h2></div><span class="pill">${similarPuzzles.length}</span></div>
          <p class="tile-hint">${practiceThemes.length ? `Validated positions from your analyzed games matching ${escapeHtml(practiceThemes.slice(0, 3).join(', '))}.${onlyCurrentMatch ? ' The current position is shown because no different match is saved yet.' : ''}` : currentMove ? 'Select a tactical move with saved analysis to find matching validated positions.' : 'Select a played move with saved analysis to find matching validated positions.'}</p>
          ${similarPuzzles.length ? `<div class="similar-puzzle-list">${similarPuzzles.map((puzzle) => `<button class="similar-puzzle" data-action="open-similar-puzzle" data-puzzle-id="${attr(puzzle.id)}"><span>${escapeHtml(puzzle.theme)}</span><small>${puzzle.fen === currentMove?.before ? 'This position · ' : ''}Move ${escapeHtml(puzzle.moveNumber || '—')}${puzzle.rating ? ` · game rating ${escapeHtml(puzzle.rating)}` : ''}</small></button>`).join('')}</div>` : '<p class="tile-empty">No matching validated puzzle yet. Analyze more real games with this pattern.</p>'}
        </section>
        <section class="card review-tile tools-tile">
          <div class="tile-heading"><div><div class="eyebrow">Board tools</div><h2 class="card-title">Review tools</h2></div></div>
          <div class="review-tool-grid">
            <button class="btn btn-secondary btn-small" data-action="toggle-try" ${state.review.tryBusy ? 'disabled' : ''}>${icon('play')} ${tryMode ? 'Exit try-it' : 'Try a move'}</button>
            <button class="btn btn-secondary btn-small" data-action="toggle-arrows" aria-pressed="${state.review.showArrows}">${state.review.showArrows ? 'Hide' : 'Show'} best arrow</button>
            <button class="btn btn-ghost btn-small" data-action="clear-custom-arrows" ${customArrows.length ? '' : 'disabled'}>Clear yellow</button>
            <button class="btn btn-ghost btn-small" data-action="reset-review">Reset position</button>
            <button class="btn btn-ghost btn-small" data-action="export-pgn" data-game-id="${attr(game.id)}">${icon('download')} Annotated PGN</button>
            ${game.url ? `<a class="btn btn-ghost btn-small" href="${attr(safeUrl(game.url))}" target="_blank" rel="noreferrer">Original game ${icon('external')}</a>` : ''}
          </div>
          <p class="tile-hint">Right-drag between squares to draw yellow arrows. Left-click the board to clear them; no draw-mode toggle is needed.</p>
        </section>
        <details class="card review-tile collapsible moves-panel" open><summary><span>Moves</span><span class="pill">${game.moves?.length || 0} plies</span></summary><div class="review-tile-body">${game.moves?.length ? renderMoveList(game, analysis, ply) : emptyState('info', 'Moves unavailable', game.parseError || 'This record does not contain a readable main line.')}</div></details>
        <details class="card review-tile collapsible analysis-panel" open><summary><span>Key moments</span><span class="pill">${keyMoments.length}</span></summary><div class="review-tile-body">${keyMomentsHtml}</div></details>
        ${analysis?.moves?.length ? `<details class="card review-tile collapsible analysis-panel" open><summary><span>Evaluation graph</span><span class="pill">${escapeHtml(analysis.engine)}</span></summary><div class="review-tile-body">${evalGraph(analysis, game)}</div></details>` : ''}
        </div>
        <div class="review-navigation review-playback" aria-label="Review position navigation"><button class="btn btn-ghost btn-small review-playback-button" data-action="jump-ply" data-ply="0" aria-label="First position" title="First position" ${ply === 0 || state.review.tryBusy ? 'disabled' : ''}>⏮</button><button class="btn btn-secondary btn-small review-playback-button" data-action="previous-ply" aria-label="Previous move" title="Previous move" ${ply === 0 || state.review.tryBusy ? 'disabled' : ''}>←</button><span class="pill">Ply ${ply} / ${game.moves?.length || 0}</span><button class="btn btn-secondary btn-small review-playback-button" data-action="next-ply" aria-label="Next move" title="Next move" ${ply >= (game.moves?.length || 0) || state.review.tryBusy ? 'disabled' : ''}>→</button><button class="btn btn-ghost btn-small review-playback-button" data-action="jump-ply" data-ply="${game.moves?.length || 0}" aria-label="Last position" title="Last position" ${ply >= (game.moves?.length || 0) || state.review.tryBusy ? 'disabled' : ''}>⏭</button></div>
      </aside>
    </div>`;
}

function renderReviewMoveStrip(game, analysis, currentPly) {
  const moves = game.moves || [];
  if (!moves.length) return '<div class="review-move-strip empty">No readable moves</div>';
  return `<div class="review-move-strip" aria-label="Game moves">${moves.map((move, index) => {
    const ply = move.ply ?? index + 1;
    const analyzed = analysis?.moves?.[move.index ?? index];
    const classification = analyzed?.classification || '';
    const tone = ['Blunder'].includes(classification) ? 'blunder' : ['Mistake'].includes(classification) ? 'mistake' : ['Inaccuracy'].includes(classification) ? 'inaccuracy' : '';
    const title = `${move.moveNumber || Math.floor(index / 2) + 1}${move.color === 'b' ? '…' : '.'} ${move.san}${classification ? ` · ${classification}` : ''}${analyzed?.cpLoss != null ? ` · ${analyzed.cpLoss} cp loss` : ''}`;
    return `<button type="button" class="review-strip-move ${ply === currentPly ? 'current' : ''} ${tone}" data-action="jump-ply" data-ply="${ply}" title="${attr(title)}" aria-current="${ply === currentPly ? 'step' : 'false'}"><span class="strip-move-number">${move.moveNumber || Math.floor(index / 2) + 1}${move.color === 'b' ? '…' : '.'}</span><span class="strip-move-san">${escapeHtml(move.san)}</span>${tone ? `<small class="strip-class-dot ${tone}"></small>` : ''}</button>`;
  }).join('')}</div>`;
}

function renderMoveList(game, analysis, currentPly) {
  const moves = game.moves || [];
  const rounds = new Map();
  for (const move of moves) {
    const number = move.moveNumber || Math.floor(move.index / 2) + 1;
    if (!rounds.has(number)) rounds.set(number, { number, w: null, b: null });
    const round = rounds.get(number);
    // FEN imports can begin with Black. Never assume the first ply is White.
    const color = move.color === 'b' ? 'b' : 'w';
    if (!round[color]) round[color] = move;
  }
  const button = (move) => {
    if (!move) return '<span></span>';
    const analyzed = analysis?.moves?.[move.index];
    const className = analyzed ? analyzed.classification.toLowerCase() : '';
    return `<button class="move-button ${className} ${currentPly === move.ply ? 'current' : ''}" data-action="jump-ply" data-ply="${move.ply}" title="${escapeHtml(analyzed ? `${analyzed.classification}, ${analyzed.cpLoss} cp loss` : 'No engine classification')}">${escapeHtml(move.san)}</button>`;
  };
  const rows = [...rounds.values()].sort((a, b) => a.number - b.number).map((round) => `<div class="move-row"><span class="move-number">${round.number}${round.w ? '.' : '…'}</span>${button(round.w)}${button(round.b)}</div>`);
  return `<div class="move-list">${rows.join('')}</div>`;
}

function evalGraph(analysis, game) {
  const moves = (analysis.moves || []).filter((move) => game.playerColor && move.color === game.playerColor);
  if (!moves.length) return emptyState('progress', 'No player evaluations yet', 'The graph uses analyzed moves made by the imported player.');
  const width = 680; const height = 190; const pad = { left: 35, right: 15, top: 15, bottom: 28 };
  const values = moves.map((move) => clamp(move.winAfter ?? move.winBefore ?? 50, 0, 100));
  const x = (index) => pad.left + (moves.length === 1 ? (width - pad.left - pad.right) / 2 : index / (moves.length - 1) * (width - pad.left - pad.right));
  const y = (value) => pad.top + (100 - value) / 100 * (height - pad.top - pad.bottom);
  const points = values.map((value, index) => `${x(index)},${y(value)}`).join(' ');
  const area = `${pad.left},${height - pad.bottom} ${points} ${x(values.length - 1)},${height - pad.bottom}`;
  return `<div class="chart"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Evaluation trend"><line class="chart-grid" x1="${pad.left}" y1="${y(100)}" x2="${width - pad.right}" y2="${y(100)}"/><line class="chart-grid" x1="${pad.left}" y1="${y(50)}" x2="${width - pad.right}" y2="${y(50)}"/><line class="chart-grid" x1="${pad.left}" y1="${y(0)}" x2="${width - pad.right}" y2="${y(0)}"/><text class="chart-label" x="3" y="${y(100) + 3}">100%</text><text class="chart-label" x="18" y="${y(50) + 3}">50%</text><text class="chart-label" x="22" y="${y(0) + 3}">0%</text><polygon class="chart-area" points="${area}"/><polyline class="chart-line" points="${points}"/>${values.map((value, index) => `<circle class="chart-dot" data-action="jump-ply" data-ply="${moves[index].index + 1}" cx="${x(index)}" cy="${y(value)}" r="4"><title>Move ${moves[index].moveNumber} ${escapeHtml(moves[index].san)}: ${Math.round(value)}%</title></circle>`).join('')}<text class="chart-label" x="${pad.left}" y="${height - 7}">${escapeHtml(formatDate(moves[0] ? game.date : ''))}</text><text class="chart-label" x="${width - 75}" y="${height - 7}">${moves.length} player moves</text></svg></div>`;
}

async function handleReviewSquare(square) {
  if (!state.review || state.review.tryBusy) return;
  const chess = reviewChess(); if (!chess) return;
  const previous = state.review.selected;
  if (!previous) { state.review.selected = square; state.review.message = ''; render(); return; }
  if (previous === square) { state.review.selected = null; render(); return; }
  let legal = false;
  try { legal = chess.moves({ square: previous, verbose: true }).some((move) => move.to === square); } catch {}
  if (!legal) { state.review.selected = square; state.review.message = ''; render(); return; }
  if (!state.review.tryMode) { state.review.message = 'Legal move highlighted. Enable “Try a move” to test it against the engine line.'; state.review.selected = null; render(); return; }
  await attemptReviewMove(previous, square);
}

async function attemptReviewMove(from, to) {
  const game = state.games.find((item) => item.id === state.review.gameId);
  const chess = reviewChess(); if (!game || !chess || !state.review.tryMode || state.review.tryBusy) return;
  const review = state.review;
  const firstTry = !review.tryFen;
  const basePly = firstTry ? review.ply || 0 : review.tryBasePly || 0;
  const analysis = analysisFor(game.id);
  const beforeEval = firstTry ? analysis?.evals?.[basePly] : null;
  const beforeCp = beforeEval ? scoreToCp(beforeEval) : null;
  let played;
  try { played = chess.move({ from, to, promotion: 'q' }); }
  catch { review.message = 'That move is not legal in the current position.'; review.selected = null; render(); return; }
  playReviewSound(played.captured ? 'capture' : chess.isCheck() ? 'check' : 'move');
  const playedUci = `${played.from}${played.to}${played.promotion || ''}`;
  const actual = firstTry ? game.moves?.[basePly] : null;
  const analyzed = firstTry ? analysis?.moves?.[basePly] : null;
  let comparison;
  if (actual && playedUci === actual.uci) comparison = `That is the move played in the game: ${actual.san}.`;
  else if (analyzed?.bestMove && playedUci === analyzed.bestMove) comparison = `Best move found: ${played.san}.`;
  else comparison = `Not the engine’s choice. Best was ${analyzed?.bestSan || 'not available'}; the game played ${actual?.san || 'a different line'}.`;
  review.tryBasePly = basePly;
  review.tryMoveCount = (review.tryMoveCount || 0) + 1;
  review.tryFen = chess.fen();
  review.tryLastMove = { from: played.from, to: played.to };
  review.tryResponseSan = '';
  review.tryEval = null;
  review.tryBeforeCp = beforeCp;
  review.tryAfterCp = null;
  review.tryBusy = true;
  review.selected = null;
  review.message = `${comparison} Stockfish is choosing a response…`;
  render();
  try {
    if ([...state.analysisJobs.values()].some((job) => !job.cancelled)) throw new Error('Wait for the current game analysis to finish before using try mode.');
    const engine = engineInstance(); engine.reset();
    const depth = analysis?.depth || Number(state.settings.depth) || 10;
    const responseResult = await engine.search(chess.fen(), depth);
    let finalFen = chess.fen();
    let responseSan = '';
    if (responseResult.bestMove) {
      const responseChess = chessFromFen(chess.fen());
      const responseMove = moveFromUci(responseChess, responseResult.bestMove);
      responseSan = responseMove.san;
      finalFen = responseChess.fen();
      review.tryEval = await engine.search(finalFen, depth);
      review.tryAfterCp = scoreToCp(review.tryEval);
      review.tryLastMove = { from: responseResult.bestMove.slice(0, 2), to: responseResult.bestMove.slice(2, 4) };
    } else {
      review.tryEval = responseResult;
      review.tryAfterCp = scoreToCp(responseResult);
    }
    review.tryFen = finalFen;
    review.tryResponseSan = responseSan;
    const swing = beforeCp != null && review.tryAfterCp != null ? review.tryAfterCp - beforeCp : null;
    review.message = `${comparison}${responseSan ? ` Stockfish responded ${responseSan}.` : ' Stockfish returned no response move.'}${swing != null ? ` Eval swing for the side to move: ${swing >= 0 ? '+' : ''}${(swing / 100).toFixed(2)} pawns.` : ''}`;
  } catch (error) {
    review.message = `${comparison} Try-mode engine failed: ${error.message}`;
  } finally {
    review.tryBusy = false;
    render();
  }
}

/* -------------------------------------------------------------------------- */
/* Reports                                                                    */
/* -------------------------------------------------------------------------- */

function lineChart(trend, valueKey = 'acpl', label = 'ACPL') {
  const values = (trend || []).filter((point) => point[valueKey] != null && Number.isFinite(Number(point[valueKey])));
  if (!values.length) return emptyState('progress', `No ${label} trend yet`, 'Analyze at least one dated game to draw this chart from real results.');
  const width = 680; const height = 210; const pad = { left: 42, right: 18, top: 18, bottom: 32 };
  const nums = values.map((point) => Number(point[valueKey]));
  const min = Math.max(0, Math.min(...nums) - 20); const max = Math.max(...nums) + 20;
  const range = max - min || 1;
  const x = (index) => pad.left + (values.length === 1 ? (width - pad.left - pad.right) / 2 : index / (values.length - 1) * (width - pad.left - pad.right));
  const y = (value) => pad.top + (max - value) / range * (height - pad.top - pad.bottom);
  const points = values.map((point, index) => `${x(index)},${y(Number(point[valueKey]))}`).join(' ');
  return `<div class="chart"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(label)} trend"><line class="chart-grid" x1="${pad.left}" y1="${y(max)}" x2="${width - pad.right}" y2="${y(max)}"/><line class="chart-grid" x1="${pad.left}" y1="${y((max + min) / 2)}" x2="${width - pad.right}" y2="${y((max + min) / 2)}"/><line class="chart-grid" x1="${pad.left}" y1="${y(min)}" x2="${width - pad.right}" y2="${y(min)}"/><text class="chart-label" x="3" y="${y(max) + 3}">${Math.round(max)}</text><text class="chart-label" x="3" y="${y((max + min) / 2) + 3}">${Math.round((max + min) / 2)}</text><text class="chart-label" x="3" y="${y(min) + 3}">${Math.round(min)}</text><polyline class="chart-line" points="${points}"/>${values.map((point, index) => `<circle class="chart-dot" data-action="open-report-game" data-game-id="${attr(point.gameId)}" cx="${x(index)}" cy="${y(Number(point[valueKey]))}" r="4"><title>${escapeHtml(formatDate(point.date))}: ${point[valueKey]} ${escapeHtml(label)}</title></circle>`).join('')}<text class="chart-label" x="${pad.left}" y="${height - 8}">${escapeHtml(formatDate(values[0].date))}</text><text class="chart-label" x="${width - 85}" y="${height - 8}">${escapeHtml(formatDate(values[values.length - 1].date))}</text></svg></div>`;
}

function barChart(counts, label = 'Count') {
  const entries = Object.entries(counts || {}).filter(([, value]) => Number(value) > 0);
  if (!entries.length) return emptyState('report', `No ${label.toLowerCase()} data`, 'Classified moves will appear here after engine analysis.');
  const max = Math.max(...entries.map(([, value]) => Number(value)), 1);
  return `<div>${entries.map(([name, value]) => `<div class="bar-row"><span class="bar-label" title="${attr(name)}">${escapeHtml(name.replaceAll('_', ' '))}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.max(4, Number(value) / max * 100)}%"></div></div><span class="bar-value">${value}</span></div>`).join('')}</div>`;
}

function resultDonut(split) {
  const total = Object.values(split || {}).reduce((sum, value) => sum + Number(value || 0), 0);
  if (!total) return emptyState('report', 'No results in this report', 'Analyzed game results will be shown here.');
  const win = Number(split.win || 0) / total * 100; const draw = Number(split.draw || 0) / total * 100;
  return `<div class="row" style="align-items:flex-start;gap:22px;flex-wrap:wrap"><div style="width:130px;height:130px;border-radius:50%;background:conic-gradient(var(--green) 0 ${win}%,var(--orange) ${win}% ${win + draw}%,var(--red) ${win + draw}% 100%);display:grid;place-items:center;flex:0 0 auto"><div style="width:82px;height:82px;border-radius:50%;background:var(--panel);display:grid;place-items:center;text-align:center"><strong style="font-size:22px">${total}</strong><span class="tiny muted">games</span></div></div><div class="stack" style="gap:9px;min-width:130px"><span class="small"><span class="green">●</span> Wins <strong style="float:right;margin-left:20px">${split.win || 0}</strong></span><span class="small"><span class="orange">●</span> Draws <strong style="float:right;margin-left:20px">${split.draw || 0}</strong></span><span class="small"><span class="red">●</span> Losses <strong style="float:right;margin-left:20px">${split.loss || 0}</strong></span></div></div>`;
}

function colorWinRateHtml(overview) {
  return `<div class="rating-list" style="margin-top:16px">${['w', 'b'].map((color) => {
    const split = overview.resultSplitByColor?.[color] || { win: 0, draw: 0, loss: 0 };
    const rate = overview.winRateByColor?.[color];
    return `<div class="rating-row"><span class="rating-name">${colorName(color)} · ${split.win}W/${split.draw}D/${split.loss}L</span><span class="rating-number">${rate == null ? '—' : `${rate}%`}</span></div>`;
  }).join('')}</div>`;
}

function reportFiltersHtml() {
  const f = state.reportFilters;
  return `<div class="card card-pad" style="margin-bottom:18px"><div class="filters"><div class="field"><label for="report-from">From</label><input class="input" type="date" id="report-from" data-filter="report-from" value="${attr(f.from)}"></div><div class="field"><label for="report-to">To</label><input class="input" type="date" id="report-to" data-filter="report-to" value="${attr(f.to)}"></div><div class="field"><label for="report-color">Color</label><select class="select" id="report-color" data-filter="report-color"><option value="">Both colors</option><option value="w" ${f.color === 'w' ? 'selected' : ''}>White</option><option value="b" ${f.color === 'b' ? 'selected' : ''}>Black</option></select></div><div class="field"><label for="report-speed">Time control</label><select class="select" id="report-speed" data-filter="report-timeControl"><option value="">All speeds</option>${['bullet', 'blitz', 'rapid', 'classical', 'correspondence'].map((speed) => `<option value="${speed}" ${f.timeControl === speed ? 'selected' : ''}>${speed[0].toUpperCase() + speed.slice(1)}</option>`).join('')}</select></div><div class="filter-actions"><button class="btn btn-primary" data-action="generate-report">${icon('report')} Generate report</button></div></div><p class="form-note">Reports use only games with saved engine analysis. Filters apply when you generate a new report.</p></div>`;
}

function renderReport() {
  const player = activePlayer(); if (!player) return renderWelcome();
  const report = state.currentReport?.playerId === player.id ? state.currentReport : state.reports.filter((item) => item.playerId === player.id).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0] || null;
  const analyzed = completeAnalyses(playerGames(player));
  const actions = `<button class="btn btn-secondary" data-action="export-report-json">${icon('download')} JSON</button><button class="btn btn-secondary" data-action="export-report-md">${icon('download')} Markdown</button><button class="btn btn-primary" data-action="export-report-pdf">Save as PDF</button>`;
  return `${pageHead('Evidence, not guesswork', 'Postmortem report', 'Ranked patterns from your own analyzed games, with a direct route back to every position.', report ? actions : `<button class="btn btn-primary" data-action="generate-report">${icon('report')} New report</button>`)}${playerBanner(player)}${reportFiltersHtml()}${report ? renderReportBody(report) : `<div class="card">${emptyState('report', analyzed.length ? 'Ready to build your report' : 'Analyze games before generating a report', analyzed.length ? `${analyzed.length} analyzed game${analyzed.length === 1 ? ' is' : 's are'} available. Choose filters above and generate a real report; it will be saved on this device.` : 'Open Games → Review and run Stockfish on your imported games. Reports never use sample games or hardcoded statistics.', analyzed.length ? `<button class="btn btn-primary btn-small" data-action="generate-report">Generate from ${analyzed.length} games</button>` : `<button class="btn btn-secondary btn-small" data-tab="games">Choose games to analyze</button>`)}</div>`}`;
}

function renderReportBody(report) {
  const o = report.overview;
  return `<section class="card report-header"><div class="row-between" style="align-items:flex-start;flex-wrap:wrap"><div><div class="eyebrow">Saved report · ${escapeHtml(formatDate(report.createdAt, true))}</div><h2>${escapeHtml(activePlayer()?.username || 'Player')} / Postmortem</h2><p>${o.gamesAnalyzed} analyzed games · ${o.dateFrom ? `${escapeHtml(formatDate(o.dateFrom))} – ${escapeHtml(formatDate(o.dateTo))}` : 'No dated games'} · ${o.engines.length ? escapeHtml(o.engines.join(', ')) : 'Engine not recorded'}</p></div><span class="pill ${report.insufficientEvidence ? 'pill-orange' : 'pill-green'}">${report.insufficientEvidence ? 'Early report' : 'Evidence report'}</span></div><div class="report-actions no-print"><button class="btn btn-secondary btn-small" data-action="export-report-json">${icon('download')} Export JSON</button><button class="btn btn-secondary btn-small" data-action="export-report-md">${icon('download')} Export Markdown</button><button class="btn btn-primary btn-small" data-action="export-report-pdf">Save as PDF</button></div></section>
    <div class="grid grid-4" style="margin-bottom:18px"><div class="card stat-card"><div class="stat-label">Games analyzed</div><div class="stat-value">${o.gamesAnalyzed}</div><div class="stat-foot">${o.gamesInFilter} matched the filters</div></div><div class="card stat-card"><div class="stat-label">Overall ACPL</div><div class="stat-value">${o.acpl ?? '—'}<small>${o.acpl != null ? 'cp' : ''}</small></div><div class="stat-foot">White ${o.acplByColor.w ?? '—'} · Black ${o.acplByColor.b ?? '—'}</div></div><div class="card stat-card"><div class="stat-label">Win rate</div><div class="stat-value">${o.winRate ?? '—'}<small>${o.winRate != null ? '%' : ''}</small></div><div class="stat-foot">${o.resultSplit.win || 0}W · ${o.resultSplit.draw || 0}D · ${o.resultSplit.loss || 0}L</div></div><div class="card stat-card"><div class="stat-label">Mistakes / game</div><div class="stat-value">${o.blundersPerGame ?? '—'}</div><div class="stat-foot">Mistakes + blunders, player moves</div></div></div>
    <div class="grid grid-2" style="margin-bottom:18px"><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">ACPL trend</h2><p class="card-subtitle">Average centipawn loss per analyzed game</p></div></div>${lineChart(report.trend)}</div><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Results by color</h2><p class="card-subtitle">Observed result split</p></div></div>${resultDonut(o.resultSplit)}${colorWinRateHtml(o)}</div></div>
    <div class="grid grid-2" style="margin-bottom:18px"><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Mistakes by phase</h2><p class="card-subtitle">Opening / middlegame / endgame</p></div></div>${barChart(report.phaseCounts, 'phase')}</div><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Tactic themes</h2><p class="card-subtitle">Heuristic tags attached to engine evidence</p></div></div>${barChart(report.themeCounts, 'theme')}</div></div>
    <div class="card card-pad" style="margin-bottom:18px"><div class="card-head"><div><h2 class="card-title">Ranked weaknesses</h2><p class="card-subtitle">Early signals are labelled; every row links to its source position</p></div><span class="pill">threshold ${state.settings.weaknessThreshold}+ occurrences</span></div>${report.weaknesses.length ? `<div class="grid grid-2">${report.weaknesses.map((weakness) => `<div class="weakness-item" style="display:block"><div class="row-between"><span class="pill ${weakness.confidence === 'early signal' ? 'pill-orange' : 'pill-green'}">${escapeHtml(weakness.confidence)}</span><span class="small muted">${weakness.count} moments · ${weakness.averageLoss} cp avg.</span></div><h3 style="font-size:14px;margin:13px 0 7px">${escapeHtml(weakness.title)}</h3><p class="card-subtitle">${escapeHtml(weakness.action)}</p><div class="evidence-list">${weakness.evidence.slice(0, 4).map((evidence) => `<div class="evidence-item"><button data-action="jump-evidence" data-game-id="${attr(evidence.gameId)}" data-move-index="${evidence.moveIndex}">${escapeHtml(evidence.san)} · move ${evidence.moveNumber}</button><span>${escapeHtml(evidence.opponent || '')}</span></div>`).join('')}</div><button class="btn btn-ghost btn-small" data-action="practice-weakness" data-theme="${attr(weakness.group)}">Practice this pattern</button></div>`).join('')}</div>` : emptyState('target', 'No group has enough evidence yet', report.insufficientEvidence ? 'Analyze more games. A single game cannot establish a repeatable weakness.' : 'Try a broader date range or lower the evidence threshold in Settings. No pattern has been invented to fill this section.')}</div></div>
    <div class="grid grid-2" style="margin-bottom:18px"><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Opening repertoire</h2><p class="card-subtitle">Top openings in the analyzed set</p></div></div>${report.openingRepertoire.length ? `<div class="table-wrap"><table><thead><tr><th>Opening</th><th>Color</th><th>Games</th><th>W/D/L</th><th>ACPL</th></tr></thead><tbody>${report.openingRepertoire.map((opening) => `<tr><td><strong>${escapeHtml(opening.name)}</strong>${opening.eco ? `<div class="tiny faint">${escapeHtml(opening.eco)}</div>` : ''}${opening.observedLosingRecord ? '<div class="tiny red">Observed losing record</div>' : ''}</td><td>${escapeHtml(colorName(opening.color))}</td><td>${opening.games}</td><td>${opening.wins}/${opening.draws}/${opening.losses}</td><td>${opening.acpl ?? '—'}</td></tr>`).join('')}</tbody></table></div>` : emptyState('games', 'No opening data', 'Openings come from the imported PGN or Lichess metadata.')}</div><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Training plan</h2><p class="card-subtitle">Concrete next actions from this report</p></div></div><div class="training-list">${report.trainingPlan.map((action) => `<div class="training-item"><p>${escapeHtml(action)}</p></div>`).join('')}</div><button class="btn btn-primary btn-small" data-tab="puzzles" style="margin-top:16px">Practice now ${icon('arrow')}</button></div></div>
    <div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Per-game summary</h2><p class="card-subtitle">Open the exact key moment in Review</p></div></div>${report.perGame.length ? `<div class="table-wrap"><table><thead><tr><th>Game</th><th>Result</th><th>ACPL</th><th>Key moment</th><th></th></tr></thead><tbody>${report.perGame.map((game) => `<tr><td><strong>${escapeHtml(game.opponent)}</strong><div class="tiny faint">${escapeHtml(formatDate(game.date))}</div></td><td><span class="result-${escapeHtml(game.result)}">${escapeHtml(resultLabel(game.result))}</span></td><td>${game.acpl ?? '—'}</td><td>${game.keyMoment ? `${escapeHtml(game.keyMoment.san)} · move ${game.keyMoment.moveNumber}` : '—'}</td><td><button class="btn btn-ghost btn-small" data-action="${game.keyMoment ? 'jump-evidence' : 'open-review'}" data-game-id="${attr(game.gameId)}" ${game.keyMoment ? `data-move-index="${game.keyMoment.moveIndex}"` : ''}>Open →</button></td></tr>`).join('')}</tbody></table></div>` : emptyState('games', 'No analyzed games in this report', 'Generate a report after analyzing at least one game.')}</div>`;
}

async function generateReport() {
  const player = activePlayer(); if (!player) return;
  const games = playerGames(player);
  const analyses = Object.fromEntries(games.map((game) => [game.id, state.analyses[game.id]]).filter(([, analysis]) => analysis));
  const report = buildReport(games, analyses, { ...state.reportFilters, playerId: player.id, weaknessThreshold: Number(state.settings.weaknessThreshold) });
  if (!report.overview.gamesAnalyzed) { toast('No analyzed games match these filters. Analyze a game first or broaden the date/color/speed filters.', 'error', 10000); return; }
  report.playerId = player.id;
  state.reports = [report, ...state.reports.filter((item) => item.id !== report.id)];
  state.currentReport = report;
  await dbPut('reports', report);
  const weaknessRecords = report.weaknesses.map((weakness) => ({
    ...weakness, id: `${report.id}:${weakness.id}`, groupId: weakness.id, reportId: report.id, playerId: player.id,
  }));
  state.weaknesses = [...state.weaknesses.filter((item) => item.reportId !== report.id), ...weaknessRecords];
  await dbPutMany('weaknesses', weaknessRecords);
  state.tab = 'report'; history.replaceState(null, '', '#report');
  toast(`Report generated from ${report.overview.gamesAnalyzed} analyzed game${report.overview.gamesAnalyzed === 1 ? '' : 's'}.`, 'success');
  render();
}

function currentReport() {
  const player = activePlayer();
  if (state.currentReport?.playerId === player?.id) return state.currentReport;
  return state.reports.filter((report) => report.playerId === player?.id).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0] || null;
}

/* -------------------------------------------------------------------------- */
/* Puzzles and spaced repetition                                              */
/* -------------------------------------------------------------------------- */

async function ensureGeneratedPuzzles() {
  const player = activePlayer();
  if (!player || state.generatedPuzzlesLoading) return;
  const games = playerGames(player);
  if (!completeAnalyses(games).length) return;
  state.generatedPuzzlesLoading = true;
  try {
    const analyses = Object.fromEntries(games.map((game) => [game.id, state.analyses[game.id]]).filter(([, analysis]) => analysis));
    const generated = generatePuzzles(games, analyses);
    let changed = false;
    for (const puzzle of generated) {
      const existing = state.puzzles.find((item) => item.id === puzzle.id);
      if (!existing) { state.puzzles.push(puzzle); changed = true; }
      else if (existing.fen !== puzzle.fen || (existing.solution || []).join('|') !== puzzle.solution.join('|') || existing.theme !== puzzle.theme || existing.playerId !== puzzle.playerId) {
        Object.assign(existing, puzzle); changed = true;
      }
    }
    if (changed) { await dbPutMany('puzzles', generated); render(); }
  } catch (error) { console.warn('Could not generate personalized puzzles:', error); }
  finally { state.generatedPuzzlesLoading = false; }
}

function puzzleChess() {
  if (!state.puzzle?.puzzle) return null;
  const chess = chessFromFen(state.puzzle.puzzle.fen);
  for (const uci of state.puzzle.entered || []) { try { moveFromUci(chess, uci); } catch { break; } }
  return chess;
}

function startPuzzle(puzzle) {
  if (!puzzle?.fen || !Array.isArray(puzzle.solution)) { toast('This puzzle has no readable FEN or solution.', 'error'); return; }
  const chess = chessFromFen(puzzle.fen);
  state.puzzle = { puzzle, entered: [], status: 'playing', hint: false, message: '', orientation: chess.turn() === 'b' ? 'black' : 'white' };
  state.tab = 'puzzles'; history.replaceState(null, '', '#puzzles'); render();
}

function renderPuzzles() {
  const player = activePlayer(); if (!player) return renderWelcome();
  const current = state.puzzle;
  const availablePuzzles = puzzlesForPlayer(player);
  const due = availablePuzzles.filter((puzzle) => {
    const progress = state.progress[puzzle.id]; return !progress || new Date(progress.due || 0) <= new Date();
  });
  const daily = state.dailyPuzzle;
  const queue = sortedGames(availablePuzzles).sort((a, b) => {
    const ad = state.progress[a.id]?.due || 0; const bd = state.progress[b.id]?.due || 0; return ad - bd;
  });
  const suggestedTheme = availablePuzzles[0]?.theme || 'fork';
  return `${pageHead('Deliberate practice', 'Puzzle lab', 'Solve positions from your own engine-classified mistakes, plus real themed and daily Lichess puzzles.', `<button class="btn btn-secondary" data-action="themed-puzzle" data-theme="${attr(suggestedTheme)}" ${state.themedLoading ? 'disabled' : ''}>${state.themedLoading ? 'Loading…' : 'Themed practice'}</button><button class="btn btn-secondary" data-action="load-daily" ${state.dailyLoading ? 'disabled' : ''}>${state.dailyLoading ? '<span class="spinner"></span> Loading…' : 'Load today’s Lichess puzzle'}</button>`)}${playerBanner(player)}
    ${current ? renderPuzzlePlayer(current) : `<div class="puzzle-layout"><div class="stack"><div class="card card-pad daily-card"><div class="card-head"><div><div class="eyebrow">Online · public API</div><h2 class="card-title">Today on Lichess</h2><p class="card-subtitle">A real daily puzzle, fetched only when you ask</p></div><span class="pill pill-accent">Daily</span></div><p>${daily ? `Loaded ${escapeHtml(daily.theme || 'daily')} puzzle${daily.rating ? ` · rating ${daily.rating}` : ''}.` : 'Fetch the current daily puzzle from Lichess. If you are offline, your saved puzzles still work.'}</p><button class="btn btn-primary btn-small" data-action="${daily ? 'start-daily' : 'load-daily'}">${daily ? 'Open daily puzzle' : 'Fetch daily puzzle'} ${icon('arrow')}</button></div><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">From your mistakes</h2><p class="card-subtitle">Generated only after a legal engine line is validated</p></div><span class="pill">${availablePuzzles.filter((puzzle) => puzzle.source === 'postmortem').length} ready</span></div><p class="card-subtitle">A significant mistake needs a different engine best move, a replayable line, and a tactical signal such as a capture, check, fork, pin, or hanging piece.</p><button class="btn btn-secondary btn-small" data-tab="report" style="margin-top:15px">Inspect weakness evidence</button></div></div><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Your queue</h2><p class="card-subtitle">${due.length} due now · SM-2-lite scheduling</p></div></div>${queue.length ? `<div class="puzzle-queue">${queue.slice(0, 12).map((puzzle) => { const progress = state.progress[puzzle.id]; return `<div class="queue-item"><span class="queue-icon">${icon('puzzle')}</span><div><strong>${escapeHtml(puzzle.theme || 'mixed tactics')}</strong><small>${puzzle.source === 'postmortem' ? `From your game · move ${puzzle.moveNumber || '—'}` : puzzle.source === 'lichess-themed' ? 'Lichess themed practice' : 'Lichess daily'} · ${progress ? `${progress.correct || 0}/${progress.reviews || 0} correct` : 'new'}</small></div><button class="btn btn-secondary btn-small" data-action="open-puzzle" data-puzzle-id="${attr(puzzle.id)}">Solve</button></div>`; }).join('')}</div>` : emptyState('puzzle', due.length ? 'Your queue is clear' : 'No puzzles yet', due.length ? 'No puzzles are due right now. Check the schedule in Progress or load the daily puzzle.' : 'Analyze a game with Stockfish to create personalized puzzles, or fetch today’s Lichess puzzle.')}</div></div>`}`;
}

function renderPuzzlePlayer(current) {
  const puzzle = current.puzzle; const chess = puzzleChess();
  const solutionText = puzzle.solutionSan?.length ? puzzle.solutionSan.join(' ') : puzzle.solution.map((uci) => `${uci.slice(0, 2)}–${uci.slice(2, 4)}`).join(' ');
  const lastUci = current.entered.at(-1); const lastMove = lastUci ? { from: lastUci.slice(0, 2), to: lastUci.slice(2, 4) } : null;
  return `<div class="puzzle-layout"><section class="card puzzle-card"><div class="row-between" style="margin-bottom:13px"><span class="pill ${current.status === 'solved' ? 'pill-green' : current.status === 'failed' ? 'pill-red' : 'pill-accent'}">${current.status === 'solved' ? 'Solved' : current.status === 'failed' ? 'Not quite' : current.status === 'revealed' ? 'Solution revealed' : 'Your move'}</span><button class="btn btn-ghost btn-small" data-action="close-puzzle">← Back to queue</button></div><div class="board-shell">${boardHtml(chess, { boardType: 'puzzle', orientation: current.orientation, interactive: current.status === 'playing', selected: current.selected, lastMove })}</div><div class="board-caption"><span>${escapeHtml(puzzle.theme || 'tactics')} · ${puzzle.rating ? `${puzzle.source === 'postmortem' ? 'game rating' : 'rating'} ${escapeHtml(puzzle.rating)}` : 'rating unavailable'}</span><span>${current.entered.length} move${current.entered.length === 1 ? '' : 's'} entered</span></div></section><section class="card card-pad puzzle-info"><div class="eyebrow">${puzzle.source === 'postmortem' ? 'Personalized from your game' : puzzle.source === 'lichess-themed' ? 'Lichess themed practice' : 'Lichess daily'}</div><h2>${escapeHtml(puzzle.theme || 'Find the best move')}</h2><p>${puzzle.source === 'postmortem' ? `This position comes from move ${puzzle.moveNumber || '—'} of your imported game. Find the engine’s best first move.` : 'Find the solution line supplied by Lichess. Opponent replies are played automatically.'}</p>${puzzle.gameUrl ? `<a class="small" href="${attr(safeUrl(puzzle.gameUrl))}" target="_blank" rel="noreferrer">Related game ${icon('external')}</a>` : ''}<div class="divider"></div>${current.message ? `<div class="${current.status === 'failed' ? 'form-error' : 'form-success'}" style="margin-bottom:13px">${escapeHtml(current.message)}</div>` : ''}${current.hint || current.status !== 'playing' ? `<div class="puzzle-solution"><span>Solution:</span> ${escapeHtml(solutionText)}</div>` : `<button class="btn btn-secondary btn-small" data-action="puzzle-hint">Reveal first move</button>`}<div class="puzzle-actions"><button class="btn btn-secondary btn-small" data-action="puzzle-reset">Reset</button><button class="btn btn-ghost btn-small" data-action="puzzle-solution">Show solution</button>${puzzle.source === 'postmortem' ? `<button class="btn btn-ghost btn-small" data-action="more-like-this" data-theme="${attr(puzzle.theme)}">More like this</button>` : ''}</div>${current.status === 'solved' ? `<div class="form-success" style="margin-top:16px">Nice solve. Your next review is scheduled using SM-2-lite on this device.</div>` : ''}<div class="divider"></div><p class="form-note">${escapeHtml(puzzle.explanation || 'Solve the position and compare your line with the supplied solution.')}</p></section></div>`;
}

async function loadDailyPuzzle() {
  const player = activePlayer();
  if (state.dailyLoading) return;
  if (!navigator.onLine) { toast('You are offline. Load the daily puzzle when your connection returns; saved puzzles remain available.', 'error'); return; }
  state.dailyLoading = true; render();
  try {
    const response = await apiRequest('https://lichess.org/api/puzzle/daily', { headers: { Accept: 'application/json' } });
    const payload = await response.json();
    const puzzle = parseLichessPuzzlePayload(payload);
    puzzle.playerId = player?.id || null;
    if (player) puzzle.id = `${puzzle.id}:${player.id}`;
    state.dailyPuzzle = puzzle;
    await dbPut('puzzles', puzzle);
    if (!state.puzzles.some((item) => item.id === puzzle.id)) state.puzzles.push(puzzle);
    toast('Today’s Lichess puzzle loaded from the public API.', 'success');
  } catch (error) { toast(`Could not load the daily puzzle: ${error.message}`, 'error', 10000); }
  finally { state.dailyLoading = false; render(); }
}

async function loadThemedPuzzle(theme) {
  const player = activePlayer();
  if (state.themedLoading) return;
  if (!navigator.onLine) { toast('Themed practice needs the public Lichess API while online. Saved puzzles still work offline.', 'error'); return; }
  if (!theme) { toast('Open a weakness or puzzle theme first, then choose themed practice.', 'info'); return; }
  state.themedLoading = true; render();
  try {
    const response = await apiRequest(`https://lichess.org/api/puzzle/next?theme=${encodeURIComponent(theme)}&difficulty=normal`, { headers: { Accept: 'application/json' } });
    const text = await response.text();
    let payload;
    try { payload = JSON.parse(text); } catch { payload = text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)); }
    if (Array.isArray(payload)) payload = payload[0];
    const puzzle = parseLichessPuzzlePayload(payload);
    puzzle.source = 'lichess-themed';
    puzzle.id = `lichess:themed:${puzzle.id.replace(/^lichess:daily:/, '')}`;
    puzzle.explanation = `Themed practice supplied by Lichess for “${theme}”.`;
    puzzle.playerId = player?.id || null;
    if (player) puzzle.id = `${puzzle.id}:${player.id}`;
    state.themedPuzzle = puzzle;
    if (!state.puzzles.some((item) => item.id === puzzle.id)) state.puzzles.push(puzzle);
    await dbPut('puzzles', puzzle);
    startPuzzle(puzzle);
    toast(`Loaded a real Lichess ${theme} puzzle.`, 'success');
  } catch (error) { toast(`Could not load a themed puzzle: ${error.message}. The public endpoint may require authentication for this request.`, 'error', 10000); }
  finally { state.themedLoading = false; render(); }
}

function sanForPuzzleMove(puzzle, index) {
  if (puzzle.solutionSan?.[index]) return puzzle.solutionSan[index];
  try { const chess = chessFromFen(puzzle.fen); for (let i = 0; i <= index; i++) { const move = moveFromUci(chess, puzzle.solution[i]); if (i === index) return move.san; } } catch {}
  return puzzle.solution[index] || '—';
}

function attemptPuzzleMove(from, to) {
  const current = state.puzzle; if (!current || current.status !== 'playing') return;
  const puzzle = current.puzzle; const chess = puzzleChess(); if (!chess) return;
  let played;
  try { played = chess.move({ from, to, promotion: 'q' }); } catch { current.message = 'That move is not legal in this position.'; current.selected = null; render(); return; }
  const uci = `${played.from}${played.to}${played.promotion || ''}`;
  const expected = puzzle.solution[current.entered.length];
  if (uci !== expected) {
    current.status = 'failed'; current.message = `That move does not match the solution. The first best move was ${sanForPuzzleMove(puzzle, current.entered.length)}.`; current.selected = null;
    recordPuzzleProgress(puzzle, false); render(); return;
  }
  current.entered.push(uci);
  // For multi-move daily puzzles, play the opponent's supplied reply automatically.
  const userColor = chessFromFen(puzzle.fen).turn();
  const required = puzzle.requiredMoves || 1;
  while (current.entered.length < puzzle.solution.length && required !== 1) {
    const nextIndex = current.entered.length;
    const nextChess = puzzleChess();
    if (nextChess.turn() === userColor) break;
    try { moveFromUci(nextChess, puzzle.solution[nextIndex]); current.entered.push(puzzle.solution[nextIndex]); }
    catch { break; }
  }
  if (current.entered.length >= required || current.entered.length >= puzzle.solution.length) {
    current.status = 'solved'; current.message = 'Correct. The solution line is shown below.';
    recordPuzzleProgress(puzzle, true);
  } else current.message = 'Correct so far. Find the next move.';
  current.selected = null; render();
}

function handlePuzzleSquare(square) {
  const current = state.puzzle; if (!current || current.status !== 'playing') return;
  const chess = puzzleChess(); if (!chess) return;
  const previous = current.selected;
  if (!previous) { current.selected = square; render(); return; }
  if (previous === square) { current.selected = null; render(); return; }
  let legal = false;
  try { legal = chess.moves({ square: previous, verbose: true }).some((move) => move.to === square); } catch {}
  if (!legal) { current.selected = square; render(); return; }
  attemptPuzzleMove(previous, square);
}

async function recordPuzzleProgress(puzzle, solved) {
  const previous = state.progress[puzzle.id] || { id: puzzle.id };
  const next = schedulePuzzle(previous, solved);
  next.id = puzzle.id; next.puzzleId = puzzle.id;
  state.progress[puzzle.id] = next;
  try { await dbPut('puzzle_progress', next); } catch (error) { toast(`Puzzle progress could not be saved: ${error.message}`, 'error'); }
}

/* -------------------------------------------------------------------------- */
/* Progress                                                                   */
/* -------------------------------------------------------------------------- */

function renderProgress() {
  const player = activePlayer(); if (!player) return renderWelcome();
  const games = playerGames(player); const analyzed = completeAnalyses(games);
  const trend = analyzed.map((game) => { const analysis = state.analyses[game.id]; return { date: game.date, gameId: game.id, acpl: analysisAcpl(analysis, game.playerColor), blunders: analysisBlunders(analysis, game.playerColor) }; }).filter((point) => point.acpl != null).sort((a, b) => new Date(a.date) - new Date(b.date));
  const reports = state.reports.filter((report) => report.playerId === player.id).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const latest = reports[0]; const previous = reports[1];
  const improvement = latest && previous && latest.overview.acpl != null && previous.overview.acpl != null ? previous.overview.acpl - latest.overview.acpl : null;
  const availablePuzzles = puzzlesForPlayer(player);
  const availablePuzzleIds = new Set(availablePuzzles.map((puzzle) => puzzle.id));
  const solved = Object.entries(state.progress).filter(([id, progress]) => availablePuzzleIds.has(id) && progress.correct > 0).length;
  const schedulingRecords = Object.keys(state.progress).filter((id) => availablePuzzleIds.has(id)).length;
  const puzzleById = new Map(availablePuzzles.map((puzzle) => [puzzle.id, puzzle]));
  const themeStats = new Map();
  for (const [id, progress] of Object.entries(state.progress)) {
    const puzzle = puzzleById.get(id || progress.puzzleId);
    if (!puzzle || !progress.reviews) continue;
    const theme = puzzle.theme || 'mixed tactics';
    if (!themeStats.has(theme)) themeStats.set(theme, { theme, reviews: 0, correct: 0 });
    const entry = themeStats.get(theme); entry.reviews += Number(progress.reviews) || 0; entry.correct += Number(progress.correct) || 0;
  }
  const themeRows = [...themeStats.values()].sort((a, b) => b.reviews - a.reviews);
  return `${pageHead('Longitudinal view', 'Your progress', 'Trends are calculated from saved analyses and reports. Public APIs do not provide a complete rating history.')}${playerBanner(player)}
    <div class="grid grid-3" style="margin-bottom:18px"><div class="card stat-card"><div class="stat-label">Analyzed games</div><div class="stat-value">${analyzed.length}</div><div class="stat-foot">${games.length} total imported</div></div><div class="card stat-card"><div class="stat-label">Saved reports</div><div class="stat-value">${reports.length}</div><div class="stat-foot">${latest ? `Latest ${formatDate(latest.createdAt)}` : 'Generate your first report'}</div></div><div class="card stat-card"><div class="stat-label">Puzzles solved</div><div class="stat-value">${solved}</div><div class="stat-foot">${schedulingRecords} scheduling records</div></div></div>
    <div class="grid grid-2" style="margin-bottom:18px"><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">ACPL over time</h2><p class="card-subtitle">Lower is better · one point per analyzed game</p></div></div>${lineChart(trend)}</div><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Report comparison</h2><p class="card-subtitle">Only reports saved on this device</p></div></div>${improvement != null ? `<div class="daily-puzzle-number ${improvement >= 0 ? 'green' : 'red'}">${improvement >= 0 ? '↓' : '↑'} ${Math.abs(improvement)}</div><p class="card-subtitle">ACPL ${improvement >= 0 ? 'improved' : 'increased'} by ${Math.abs(improvement)} cp between your latest two reports.</p>` : emptyState('progress', 'Not enough reports to compare', 'Save two reports at different times to see a measured change. Rating history is not publicly available from Lichess.')}</div></div>
    <div class="grid grid-2" style="margin-bottom:18px"><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Mistake trend</h2><p class="card-subtitle">Mistakes + blunders per analyzed game</p></div></div>${lineChart(trend, 'blunders', 'Mistakes')}</div><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Puzzle solve rate by theme</h2><p class="card-subtitle">Only saved attempts on this device</p></div></div>${themeRows.length ? `<div class="table-wrap"><table><thead><tr><th>Theme</th><th>Attempts</th><th>Solve rate</th></tr></thead><tbody>${themeRows.map((entry) => `<tr><td>${escapeHtml(entry.theme)}</td><td>${entry.reviews}</td><td>${entry.reviews ? Math.round((entry.correct / entry.reviews) * 100) : 0}%</td></tr>`).join('')}</tbody></table></div>` : emptyState('puzzle', 'No puzzle attempts yet', 'Solve or miss a puzzle to build a real per-theme solve rate.')}</div></div>
    <div class="grid grid-2"><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Report history</h2><p class="card-subtitle">Reopen any saved report offline</p></div></div>${reports.length ? `<div class="stack" style="gap:9px">${reports.map((report) => `<div class="queue-item"><span class="queue-icon">${icon('report')}</span><div><strong>${report.overview.gamesAnalyzed} games · ACPL ${report.overview.acpl ?? '—'}</strong><small>${escapeHtml(formatDate(report.createdAt, true))}</small></div><button class="btn btn-secondary btn-small" data-action="open-report" data-report-id="${attr(report.id)}">Open</button></div>`).join('')}</div>` : emptyState('report', 'No saved reports', 'Generate a report from analyzed games and it will appear here.')}</div><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Rating trend</h2><p class="card-subtitle">Honest API limitation</p></div></div>${emptyState('progress', 'History not publicly exposed', 'Lichess does not expose a complete public rating-history endpoint for this app, and Chess.com profile stats provide current ratings rather than a full history. Current ratings are shown on the Dashboard; no trend is fabricated.')}</div></div>`;
}

/* -------------------------------------------------------------------------- */
/* Settings, portability, and data management                                 */
/* -------------------------------------------------------------------------- */

function renderSettings() {
  const player = activePlayer();
  const token = player ? tokenFor(player) : '';
  return `${pageHead('Local workspace', 'Settings', 'Tune fetching and analysis, manage private tokens, and take your data with you.')}${playerBanner(player)}<div class="settings-layout"><div class="stack"><section class="card settings-section"><h2>Engine & analysis</h2><p>Stockfish runs locally in a Web Worker. Deeper searches take longer but can change classifications.</p><div class="setting-row"><div><label for="setting-depth">Search depth</label><p>Quick ≈ 8, standard ≈ 12, deep ≈ 18. The selected depth is recorded with every analysis.</p></div><div class="setting-control"><select class="select" id="setting-depth" data-setting="depth"><option value="8" ${Number(state.settings.depth) === 8 ? 'selected' : ''}>Quick · depth 8</option><option value="10" ${Number(state.settings.depth) === 10 ? 'selected' : ''}>Standard · depth 10</option><option value="12" ${Number(state.settings.depth) === 12 ? 'selected' : ''}>Standard · depth 12</option><option value="18" ${Number(state.settings.depth) === 18 ? 'selected' : ''}>Deep · depth 18</option><option value="25" ${Number(state.settings.depth) === 25 ? 'selected' : ''}>Very deep · depth 25</option></select></div></div><div class="setting-row"><div><label>Engine provider</label><p>${escapeHtml(ENGINE_NAME)} · single-threaded WASM, no backend required. Leela is not claimed or simulated.</p></div><button class="btn btn-secondary btn-small" data-action="test-engine">Test engine</button></div>${state.engineTest ? `<div class="${state.engineTest.error ? 'form-error' : 'form-success'}">${escapeHtml(state.engineTest.message)}</div>` : ''}</section>
    <section class="card settings-section"><h2>Fetching & evidence</h2><p>Limits protect the public APIs and your device. “Fetch more” raises the cap for the next sync.</p><div class="setting-row"><div><label for="setting-max-games">Maximum games per Lichess sync</label><p>Default 500. Chess.com uses the separate month cap below.</p></div><div class="setting-control"><input class="input" id="setting-max-games" type="number" min="1" max="5000" data-setting="maxGames" value="${state.settings.maxGames}"></div></div><div class="setting-row"><div><label for="setting-max-months">Chess.com months per sync</label><p>Newest archives are fetched first and requests are throttled to about one per second.</p></div><div class="setting-control"><input class="input" id="setting-max-months" type="number" min="1" max="120" data-setting="maxMonths" value="${state.settings.maxMonths}"></div></div><div class="setting-row"><div><label for="setting-threshold">Weakness evidence threshold</label><p>Minimum occurrences in a group. Lower values produce early signals, not statistical proof.</p></div><div class="setting-control"><select class="select" id="setting-threshold" data-setting="weaknessThreshold"><option value="1" ${Number(state.settings.weaknessThreshold) === 1 ? 'selected' : ''}>1 · exploratory</option><option value="3" ${Number(state.settings.weaknessThreshold) === 3 ? 'selected' : ''}>3 · early signal</option><option value="5" ${Number(state.settings.weaknessThreshold) === 5 ? 'selected' : ''}>5 · stronger</option><option value="10" ${Number(state.settings.weaknessThreshold) === 10 ? 'selected' : ''}>10 · conservative</option></select></div></div></section>
    <section class="card settings-section"><h2>Shared completed reviews</h2><p>Completed engine reviews can be reused by another person or device when they import the same position and moves. Only engine evaluations and move classifications are sent; PGNs, usernames, ratings, clocks, reports, puzzles, and tokens are not sent. Shared reviews are publicly queryable by their game key.</p><div class="setting-row"><div><label for="setting-share-reviews">Share completed reviews</label><p>New completed analyses are published automatically. Turn this off to keep review sharing entirely on this device.</p></div><div class="setting-control"><select class="select" id="setting-share-reviews" data-setting="shareReviews"><option value="true" ${state.settings.shareReviews !== false ? 'selected' : ''}>On</option><option value="false" ${state.settings.shareReviews === false ? 'selected' : ''}>Off</option></select></div></div><div class="setting-row"><div><label for="setting-review-service-url">Render service URL</label><p>Leave blank when this app and the API are hosted together on Render. For GitHub Pages or standalone HTML, enter the service’s https:// URL.</p></div><div class="setting-control"><input class="input" id="setting-review-service-url" type="url" data-setting="reviewServiceUrl" value="${attr(state.settings.reviewServiceUrl || '')}" placeholder="https://your-app.onrender.com"></div></div><div class="${state.sharedReviewStatus.state === 'error' ? 'form-error' : 'form-note'}" data-review-service-status>${escapeHtml(state.sharedReviewStatus.message)}</div><button class="btn btn-secondary btn-small" data-action="publish-reviews">Publish saved reviews</button></section>
    <section class="card settings-section"><h2>Appearance & privacy</h2><p>No accounts, analytics, advertising, or server-side game/PGN database. Completed engine reviews may be shared publicly as described above.</p><div class="setting-row"><div><label>Color theme</label><p>Dark is the default chess-terminal view; light is available for daytime review.</p></div><div class="setting-control"><select class="select" data-setting="theme"><option value="dark" ${state.settings.theme === 'dark' ? 'selected' : ''}>Dark</option><option value="light" ${state.settings.theme === 'light' ? 'selected' : ''}>Light</option></select></div></div><div class="setting-row"><div><label for="setting-sounds">Review sounds</label><p>Optional generated move, capture, check, and yellow-arrow sounds. No audio files or network requests are used.</p></div><div class="setting-control"><select class="select" id="setting-sounds" data-setting="sounds"><option value="true" ${state.settings.sounds !== false ? 'selected' : ''}>On</option><option value="false" ${state.settings.sounds === false ? 'selected' : ''}>Off</option></select></div></div><div class="setting-row"><div><label>Lichess personal access token</label><p>${player?.source === 'lichess' ? token ? 'A token is saved in localStorage for this player only. It is never included in data exports.' : 'No token saved. Public games do not require one.' : 'Connect a Lichess player to add an optional token.'}</p></div>${player?.source === 'lichess' ? `<div class="row"><button class="btn btn-secondary btn-small" data-action="edit-token">${token ? 'Replace' : 'Add'} token</button>${token ? `<button class="btn btn-ghost btn-small" data-action="clear-token">Clear</button>` : ''}</div>` : '<span class="pill">Not applicable</span>'}</div></section>
    <section class="card settings-section"><h2>Your data</h2><p>IndexedDB stores players, games, analyses, reports, weakness evidence, puzzles, and scheduling. Export includes all of them except access tokens.</p><div class="setting-row"><div><label>Storage estimate</label><p data-storage-estimate>${state.storageEstimate ? `${(state.storageEstimate.usage / 1024 / 1024).toFixed(1)} MB used · ${(state.storageEstimate.quota / 1024 / 1024 / 1024).toFixed(1)} GB quota` : 'Requesting the browser’s storage estimate…'}</p></div><button class="btn btn-secondary btn-small" data-action="export-data">${icon('download')} Download my data</button></div><div class="setting-row"><div><label>Import a Postmortem backup</label><p>Import merges records by ID and preserves your current token settings.</p></div><label class="btn btn-secondary btn-small" for="import-file">${icon('upload')} Choose JSON</label><input class="sr-only" id="import-file" type="file" accept="application/json,.json" data-action="import-file"></div></section>
    <section class="card settings-section danger-zone"><h2>Clear local workspace</h2><p>Delete imported games, analyses, reports, puzzles, and settings from this browser. Published completed reviews remain on the Render service. Download a backup first if you may want the local data later.</p><button class="btn btn-danger" data-action="confirm-clear">${icon('trash')} Clear all local data</button></section></div>
    <aside class="stack"><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Privacy, in plain language</h2></div>${icon('shield')}</div><p class="card-subtitle">The app calls Chess.com and Lichess APIs directly from your browser. Game records, PGNs, reports, and tokens stay on this device. If sharing is enabled, only completed engine review data is sent to the configured Render service. Stockfish and chess.js are pinned local assets.</p><div class="divider"></div><p class="form-note">A Lichess token, if you choose to add one, is stored only in this browser’s localStorage. It is excluded from backups. Exporting games does not make them public.</p></div><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Hosting notes</h2></div>${icon('info')}</div><p class="card-subtitle">The modular app needs HTTP. <strong>npm start</strong> or the Render service serves the app and review API together; static hosts remain supported with a configured service URL. <strong>postmortem.html</strong> is the standalone raw HTML file: it embeds the app, artwork, Stockfish worker, and WASM and can be opened directly in Chromium. A raw static file is just downloaded bytes; the browser parses and runs it.</p><div class="divider"></div><button class="btn btn-secondary btn-small" data-action="download-raw-html">${icon('download')} Download raw HTML</button><button class="btn btn-ghost btn-small" data-action="show-architecture">Architecture & API notes</button></div><div class="card card-pad"><div class="card-head"><div><h2 class="card-title">Engine status</h2></div><span class="status-dot ${state.engine ? 'green' : ''}"></span></div><p class="card-subtitle">${state.engine?.uciName ? escapeHtml(state.engine.uciName) : 'Not started yet. Test the engine or analyze a game to load it.'}</p></div></aside></div>`;
}

async function refreshStorageEstimate() {
  if (!navigator.storage?.estimate) return;
  try { state.storageEstimate = await navigator.storage.estimate(); const elements = $$('[data-storage-estimate]'); elements.forEach((element) => { element.textContent = `${(state.storageEstimate.usage / 1024 / 1024).toFixed(1)} MB used · ${(state.storageEstimate.quota / 1024 / 1024 / 1024).toFixed(1)} GB quota`; }); } catch { /* Storage estimates are optional. */ }
}

const BACKUP_SECRET_KEYS = new Set(['token', 'accesstoken', 'authorization', 'auth', 'password', 'secret', 'apikey']);
function stripBackupSecrets(value) {
  if (Array.isArray(value)) return value.map(stripBackupSecrets);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => {
    const normalized = key.toLowerCase();
    return !BACKUP_SECRET_KEYS.has(normalized) && !/(token|secret|password|credential|authorization)/.test(normalized);
  }).map(([key, item]) => [key, stripBackupSecrets(item)]));
}
function validBackupRecord(store, value) {
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' && typeof value.gameId !== 'string') return false;
  if (store === 'players') return typeof value.username === 'string' && ['lichess', 'chesscom', 'pgn'].includes(value.source);
  if (store === 'games') return typeof value.playerId === 'string' && typeof value.pgn === 'string' && Array.isArray(value.moves);
  if (store === 'analyses') return typeof value.gameId === 'string' && Array.isArray(value.moves) && Array.isArray(value.evals);
  if (store === 'reports') return typeof value.playerId === 'string' && value.overview && typeof value.overview === 'object';
  if (store === 'puzzles') return Array.isArray(value.solution) && typeof value.fen === 'string';
  if (store === 'puzzle_progress') return typeof (value.id || value.puzzleId) === 'string';
  if (store === 'weaknesses') return typeof value.reportId === 'string' && typeof value.playerId === 'string' && Array.isArray(value.evidence);
  return false;
}

async function downloadRawHtml() {
  try {
    if (location.protocol === 'file:') {
      // file:// cannot fetch a sibling file. Clone only the clean application
      // shell; never serialize the currently open player/game panels into a
      // file that the user may share.
      const clone = document.documentElement.cloneNode(true);
      const view = clone.querySelector('#view');
      if (view) view.innerHTML = '<div class="loading"><span><span class="spinner"></span>Opening your local workspace…</span></div>';
      for (const selector of ['#nav', '#toast-region', '#modal-root']) {
        const element = clone.querySelector(selector); if (element) element.innerHTML = '';
      }
      const crumb = clone.querySelector('#crumb'); if (crumb) crumb.innerHTML = 'Workspace <strong>/ Dashboard</strong>';
      clone.querySelector('#offline-banner')?.classList.remove('visible');
      clone.querySelector('#sidebar')?.classList.remove('open');
      clone.querySelector('#mobile-overlay')?.classList.remove('visible');
      clone.querySelector('body')?.classList.remove('light');
      const title = clone.querySelector('title'); if (title) title.textContent = 'Postmortem — Know your game';
      const html = `<!doctype html>\n${clone.outerHTML}`;
      downloadText('postmortem.html', html, 'text/html;charset=utf-8');
      toast('Clean standalone HTML copy downloaded. Dynamic game panels were not included.', 'success', 10000);
      return;
    }
    const response = await fetch(new URL('./postmortem.html', location.href), { cache: 'no-store' });
    if (!response.ok) throw new Error(`The server returned ${response.status} ${response.statusText || ''}. Regenerate postmortem.html and retry.`);
    const html = await response.text();
    if (!html.includes('__POSTMORTEM_STANDALONE__')) throw new Error('The downloaded file is not the standalone Postmortem build.');
    downloadText('postmortem.html', html, 'text/html;charset=utf-8');
    toast('Raw standalone HTML downloaded. Open the downloaded file in Chromium.', 'success', 10000);
  } catch (error) {
    toast(`Raw HTML download failed: ${error.message}`, 'error', 12000);
  }
}

async function exportAllData() {
  try {
    const stores = Object.fromEntries(await Promise.all(STORES.map(async (store) => [store, await dbAll(store)])));
    const payload = { app: 'postmortem', version: 1, exportedAt: new Date().toISOString(), settings: stripBackupSecrets(state.settings), stores: stripBackupSecrets(stores) };
    downloadText(`postmortem-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(payload, null, 2), 'application/json');
    toast('Backup downloaded. Lichess access tokens are deliberately excluded.', 'success');
  } catch (error) { toast(`Export failed: ${error.message}. Your browser may be out of storage; try again after clearing old analyses.`, 'error', 10000); }
}

async function importBackup(file) {
  if (!file || state.importBusy) return;
  if (state.jobs.size || state.analysisJobs.size) { toast('Stop the active sync or analysis before importing a backup.', 'info', 10000); return; }
  state.importBusy = true;
  try {
    const text = await file.text(); const payload = JSON.parse(text);
    if (payload.app !== 'postmortem' || !payload.stores || typeof payload.stores !== 'object' || Array.isArray(payload.stores)) throw new Error('This is not a Postmortem backup JSON file.');
    const clean = stripBackupSecrets(payload);
    const prepared = [];
    let count = 0;
    for (const store of STORES) {
      const values = clean.stores[store] == null ? [] : clean.stores[store];
      if (!Array.isArray(values)) throw new Error(`Backup store “${store}” is not a list.`);
      const valid = values.map((value) => {
        if (!validBackupRecord(store, value)) throw new Error(`Backup store “${store}” contains an invalid record.`);
        return store === 'puzzle_progress' ? { ...value, id: value.id || value.puzzleId } : value;
      });
      prepared.push([store, valid]); count += valid.length;
    }
    // Validate everything before the first write, so a bad file cannot be half-imported.
    for (const [store, values] of prepared) await dbPutMany(store, values);
    const incomingSettings = clean.settings && typeof clean.settings === 'object' ? clean.settings : {};
    const allowedSettings = ['depth', 'maxGames', 'maxMonths', 'theme', 'analyzeEveryMove', 'weaknessThreshold', 'sounds', 'shareReviews', 'reviewServiceUrl'];
    for (const key of allowedSettings) if (Object.hasOwn(incomingSettings, key)) state.settings[key] = incomingSettings[key];
    state.settings.shareReviews = state.settings.shareReviews !== false;
    state.settings.reviewServiceUrl = String(state.settings.reviewServiceUrl || '').trim();
    state.settings = { ...DEFAULT_SETTINGS, ...state.settings };
    saveSettings();
    state.currentReport = null; state.review = null; state.puzzle = null; state.dailyPuzzle = null; state.themedPuzzle = null;
    await reloadData();
    toast(`Import complete: ${count} records merged into this device. Access-token fields were not imported.`, 'success');
  } catch (error) { toast(`Import failed: ${error.message}`, 'error', 10000); }
  finally { state.importBusy = false; render(); }
}

async function reloadData() {
  const [players, games, analyses, reports, puzzles, progress, weaknesses] = await Promise.all(STORES.map((store) => dbAll(store)));
  const restored = restoreLocalPlayers(players);
  if (restored.changed) await Promise.all(players.map((player) => dbPut('players', player).catch((error) => {
    toast(`Could not save restored player metadata: ${error.message}. Export your data and retry.`, 'error', 10000);
  })));
  if (JSON.stringify(localPlayerMetadata(players)) !== JSON.stringify(restored.local)) savePlayerMetadata(players);
  state.players = players; state.games = games;
  state.analyses = Object.fromEntries(analyses.map((analysis) => [analysis.gameId, analysis]));
  state.reports = reports; state.puzzles = puzzles; state.weaknesses = weaknesses;
  state.progress = Object.fromEntries(progress.map((item) => [item.id || item.puzzleId, item]));
  await linkLocalReviews();
  if (!state.players.some((player) => player.id === state.activePlayerId)) state.activePlayerId = state.players[0]?.id || null;
}

async function clearAllData() {
  try {
    for (const store of STORES) await dbClear(store);
    storageKeys().filter((key) => key.startsWith('postmortem.')).forEach((key) => storageRemove(key));
    state.players = []; state.games = []; state.analyses = {}; state.reports = []; state.puzzles = []; state.progress = {}; state.weaknesses = [];
    state.activePlayerId = null; state.currentReport = null; state.review = null; state.puzzle = null; state.dailyPuzzle = null; state.themedPuzzle = null;
    state.settings = { ...DEFAULT_SETTINGS }; state.sharedReviewStatus = { state: 'idle', message: 'Local data cleared. Published shared reviews remain on the Render service.' }; state.tab = 'dashboard'; history.replaceState(null, '', '#dashboard'); closeModal(); render(); toast('Local Postmortem data cleared. Published shared reviews were not deleted.', 'success');
  } catch (error) { toast(`Could not clear all data: ${error.message}`, 'error'); }
}

function showConnectModal() {
  showModal(`<h2>Add another player</h2><p>Connect a Chess.com or Lichess username. Existing games and analyses remain untouched.</p><form data-form="connect"><div class="form-grid"><div class="field"><label for="modal-source">Service</label><select class="select" id="modal-source" name="source"><option value="lichess">Lichess</option><option value="chesscom">Chess.com</option></select></div><div class="field"><label for="modal-username">Username</label><input class="input" id="modal-username" name="username" autocomplete="off" required placeholder="Your public username"></div><div class="field"><label for="modal-token">Lichess token (optional, device-only)</label><input class="input" id="modal-token" name="token" type="password" autocomplete="off" placeholder="Private/unlisted games only"></div></div><div class="form-error" data-connect-error hidden></div><div class="modal-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="submit" class="btn btn-primary">Validate & fetch</button></div></form>`);
}

function showPgnImport() {
  showModal(`<h2>Import a PGN</h2><p>Paste a standard PGN from your own game collection. It will be parsed locally and added to ${escapeHtml(activePlayer()?.username || 'the active player')}’s library. No game is generated for you.</p><form data-form="pgn"><div class="field"><label for="pgn-input">PGN text</label><textarea class="textarea mono" id="pgn-input" name="pgn" placeholder="[Event \"Casual game\"]\n[White \"You\"]\n[Black \"Opponent\"]\n\n1. e4 e5 2. Nf3 Nc6 …"></textarea></div><div class="modal-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="submit" class="btn btn-primary">Parse & import</button></div></form>`);
}

function importPgn(form) {
  const player = activePlayer(); if (!player) return;
  const pgn = String(new FormData(form).get('pgn') || '').trim();
  try {
    const game = gameFromPgn(pgn, player.username, player.source === 'lichess' ? 'lichess' : player.source === 'chesscom' ? 'chesscom' : 'pgn');
    game.playerId = player.id; game.username = player.username;
    // Imported PGNs need a stable ID across repeated backups, not a random collision.
    if (!game.url) game.url = null;
    state.games = [...state.games.filter((item) => item.id !== game.id), game];
    dbPut('games', game).then(async () => {
      await linkLocalReviews();
      closeModal(); render();
      toast(`PGN imported: ${game.moves.length} plies from ${game.opponent}.`, 'success');
      ensureSharedAnalyses([game], { notify: false }).catch(() => {});
    }).catch((error) => toast(`Could not save PGN: ${error.message}`, 'error'));
  } catch (error) { toast(`PGN import failed: ${error.message}`, 'error', 10000); }
}

function showTokenEditor() {
  const player = activePlayer(); if (!player || player.source !== 'lichess') return;
  showModal(`<h2>Lichess access token</h2><p>Optional. Use a token with only the permissions you need to read private/unlisted games. It is stored in this browser’s localStorage and is never included in exports.</p><form data-form="token"><div class="field"><label for="token-input">Personal access token</label><input class="input" id="token-input" name="token" type="password" autocomplete="off" value="${attr(tokenFor(player))}" placeholder="lip_…"></div><div class="form-note" style="margin-top:10px">Creating or revoking tokens happens on Lichess, not in Postmortem.</div><div class="modal-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="submit" class="btn btn-primary">Save on this device</button></div></form>`);
}

function showArchitecture() {
  showModal(`<h2>How Postmortem works</h2><p>Chess.com and Lichess public APIs → normalized local game records → Stockfish WASM Web Worker → per-move evaluations and classifications → evidence-backed reports and validated puzzles.</p><div class="form-note">The modular app is a static ES-module site. IndexedDB is the primary database; localStorage holds settings, usernames/sync timestamps, active player, and optional tokens. Stockfish still runs locally. The optional Render web service only stores and retrieves completed shared reviews; it does not perform engine analysis.</div><div class="divider"></div><h2>Raw HTML and double-click</h2><p><strong>Download raw HTML</strong> fetches the standalone <code>postmortem.html</code> file and saves it as an attachment. That file contains the app, artwork, worker, and WASM. Opening it with <code>file://</code> lets the browser parse and execute the inline classic script; no server performs the analysis. The modular ES-module version still needs HTTP. Live API imports need internet and may be limited by CORS.</p><div class="modal-actions"><button class="btn btn-secondary" data-action="download-raw-html">${icon('download')} Download raw HTML</button><button class="btn btn-primary" data-action="close-modal">Got it</button></div>`);
}

/* -------------------------------------------------------------------------- */
/* Events and application lifecycle                                           */
/* -------------------------------------------------------------------------- */

async function handleAction(action, element) {
  const gameId = element.dataset.gameId;
  switch (action) {
    case 'dismiss-toast': element.closest('.toast')?.remove(); break;
    case 'modal-backdrop': closeModal(); break;
    case 'close-modal': closeModal(); break;
    case 'focus-connect': $('#connect-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); $('#connect-username')?.focus(); break;
    case 'connect-source': state.connect.source = element.dataset.source; state.connect.error = ''; render(); break;
    case 'sync': await syncPlayer(activePlayer()); break;
    case 'fetch-more': { state.settings.maxGames = Math.min(5000, Number(state.settings.maxGames) + 500); state.settings.maxMonths = Math.min(120, Number(state.settings.maxMonths) + 6); saveSettings(); toast('Fetch caps increased. Syncing more real games…', 'info'); await syncPlayer(activePlayer(), { initial: true }); break; }
    case 'add-player': showConnectModal(); break;
    case 'switch-player': {
      if (state.players.length < 2) { toast('Use “Add player” to connect a second Chess.com or Lichess username.', 'info'); break; }
      const current = activePlayer(); const index = state.players.findIndex((player) => player.id === current?.id); const next = state.players[(index + 1) % state.players.length]; state.activePlayerId = next.id; storageSet('postmortem.activePlayer', next.id); state.currentReport = null; state.review = null; state.puzzle = null; state.dailyPuzzle = null; state.themedPuzzle = null; render();
      ensureSharedAnalyses(playerGames(next), { notify: false }).catch(() => {});
      break;
    }
    case 'open-review': openReview(gameId); break;
    case 'jump-ply': setReviewPly(Number(element.dataset.ply) || 0); break;
    case 'previous-ply': stepReviewPly(-1); break;
    case 'next-ply': stepReviewPly(1); break;
    case 'jump-evidence': { const game = state.games.find((item) => item.id === gameId); if (game) openReview(gameId, Number(element.dataset.moveIndex) || 0); break; }
    case 'open-report-game': { const game = state.games.find((item) => item.id === gameId); if (game) openReview(gameId); break; }
    case 'flip-board': if (state.review) { state.review.orientation = state.review.orientation === 'white' ? 'black' : 'white'; render(); } break;
    case 'toggle-arrows': if (state.review) { state.review.showArrows = !state.review.showArrows; render(); } break;
    case 'review-panel': if (['report', 'moves', 'analysis', 'insights'].includes(element.dataset.panel)) { state.reviewPanel = element.dataset.panel; render(); } break;
    case 'clear-custom-arrows': await clearCustomArrows(); break;
    case 'toggle-try': if (state.review && !state.review.tryBusy) { state.review.tryMode = !state.review.tryMode; clearTryState(state.review); state.review.selected = null; state.review.message = state.review.tryMode ? 'Try-it mode: click a legal move. Stockfish will answer and show the eval swing.' : ''; render(); } break;
    case 'reset-review': {
      const review = state.review;
      if (review && !review.tryBusy) {
        const alreadyAtStart = (review.ply || 0) === 0;
        review.tryMode = false;
        clearTryState(review); review.selected = null; review.message = '';
        if (alreadyAtStart) render(); else setReviewPly(0);
      }
      break;
    }
    case 'analyze-game': { const game = state.games.find((item) => item.id === gameId); if (!game || game.playerId !== activePlayer()?.id) { toast('That game is not in the active player’s library.', 'error'); break; } const currentAnalysis = analysisFor(game.id); await analyzeGame(game, { resume: ['paused', 'analyzing'].includes(currentAnalysis?.status), force: isCompleteAnalysis(currentAnalysis) }); break; }
    case 'analyze-recent': await analyzeRecent(); break;
    case 'pause-analysis': { const job = state.analysisJobs.get(gameId); if (job) { job.cancelled = true; job.description = 'Stopping Stockfish and saving partial results…'; engineInstance().stop(); updateJobUI(job); } break; }
    case 'cancel-job': { const job = state.jobs.get(element.dataset.playerId); if (job) { job.cancelled = true; job.controller?.abort(); job.description = 'Cancelling…'; updateJobUI(job); } const analysis = [...state.analysisJobs.values()].find((item) => item.playerId === element.dataset.playerId); if (analysis) { analysis.cancelled = true; engineInstance().stop(); } break; }
    case 'generate-report': await generateReport(); break;
    case 'open-report': { const report = state.reports.find((item) => item.id === element.dataset.reportId); if (report && report.playerId === activePlayer()?.id) { state.currentReport = report; state.tab = 'report'; history.replaceState(null, '', '#report'); render(); } else toast('That report belongs to another player or is no longer available.', 'error'); break; }
    case 'export-report-md': { const report = currentReport(); if (!report) { toast('Generate or open a report first.', 'error'); break; } downloadText(`postmortem-report-${new Date().toISOString().slice(0, 10)}.md`, reportMarkdown(report, activePlayer()), 'text/markdown;charset=utf-8'); break; }
    case 'export-report-json': { const report = currentReport(); if (!report) { toast('Generate or open a report first.', 'error'); break; } downloadText(`postmortem-report-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(report, null, 2), 'application/json'); break; }
    case 'export-report-pdf': if (!currentReport()) toast('Generate or open a report first.', 'error'); else window.print(); break;
    case 'export-pgn': { const game = state.games.find((item) => item.id === gameId); if (!game) break; downloadText(`postmortem-${game.sourceId || 'game'}.pgn`, annotatePgn(game, analysisFor(game.id)), 'application/x-chess-pgn'); break; }
    case 'clear-game-filters': state.gamesFilters = { search: '', color: '', timeControl: '', result: '' }; render(); break;
    case 'import-pgn': showPgnImport(); break;
    case 'load-daily': await loadDailyPuzzle(); break;
    case 'themed-puzzle': await loadThemedPuzzle(element.dataset.theme); break;
    case 'practice-weakness': {
      const group = element.dataset.theme || '';
      const themes = { 'hanging piece': 'hangingPiece', fork: 'fork', pin: 'pin', promotion: 'promotion', 'wrong recapture': 'wrongRecapture', 'missed mate': 'mateIn2' };
      if (themes[group]) await loadThemedPuzzle(themes[group]);
      else { navigate('puzzles'); toast('This is a heuristic report pattern, not a Lichess theme. Choose a saved puzzle or a supported tactic theme.', 'info', 10000); }
      break;
    }
    case 'start-daily': if (state.dailyPuzzle) startPuzzle(state.dailyPuzzle); break;
    case 'open-similar-puzzle': {
      const candidate = state.similarPuzzles.find((item) => item.id === element.dataset.puzzleId);
      const saved = puzzlesForPlayer().find((item) => item.id === element.dataset.puzzleId);
      const puzzle = saved || candidate;
      if (!puzzle) { toast('That similar puzzle is no longer available.', 'error'); break; }
      if (puzzle.source === 'postmortem' && !saved) {
        state.puzzles.push(puzzle);
        try { await dbPut('puzzles', puzzle); }
        catch (error) { toast(`Puzzle opened, but it could not be saved: ${error.message}`, 'error', 10000); }
      }
      startPuzzle(puzzle);
      break;
    }
    case 'open-puzzle': { const puzzle = puzzlesForPlayer().find((item) => item.id === element.dataset.puzzleId) || (state.dailyPuzzle?.id === element.dataset.puzzleId ? state.dailyPuzzle : null) || (state.themedPuzzle?.id === element.dataset.puzzleId ? state.themedPuzzle : null); if (puzzle) startPuzzle(puzzle); break; }
    case 'close-puzzle': state.puzzle = null; render(); break;
    case 'puzzle-reset': if (state.puzzle) { state.puzzle.entered = []; state.puzzle.status = 'playing'; state.puzzle.message = ''; state.puzzle.hint = false; state.puzzle.selected = null; render(); } break;
    case 'puzzle-hint': if (state.puzzle) { state.puzzle.hint = true; state.puzzle.message = `First move: ${sanForPuzzleMove(state.puzzle.puzzle, 0)}`; render(); } break;
    case 'puzzle-solution': if (state.puzzle) { state.puzzle.entered = [...state.puzzle.puzzle.solution]; state.puzzle.status = 'revealed'; state.puzzle.message = 'Solution revealed. Reset to try it yourself; this was not counted as a solve.'; render(); } break;
    case 'more-like-this': { const puzzle = puzzlesForPlayer().find((item) => item.theme === element.dataset.theme && item.id !== state.puzzle?.puzzle.id); if (puzzle) startPuzzle(puzzle); else toast('No other saved puzzle with this exact theme yet.', 'info'); break; }
    case 'test-engine': { state.engineTest = { error: false, message: 'Loading Stockfish WASM…' }; render(); try { const engine = engineInstance(); await engine.init(); state.engineTest = { error: false, message: `Engine ready: ${engine.uciName || ENGINE_NAME}. Web Worker initialized successfully.` }; } catch (error) { state.engineTest = { error: true, message: error.message }; } render(); break; }
    case 'edit-token': showTokenEditor(); break;
    case 'clear-token': { const player = activePlayer(); if (player) { storageRemove(tokenKey(player)); toast('Lichess token removed from this browser.', 'success'); render(); } break; }
    case 'export-data': await exportAllData(); break;
    case 'publish-reviews': await publishSavedReviews(); break;
    case 'download-raw-html': await downloadRawHtml(); break;
    case 'confirm-clear': if (state.jobs.size || state.analysisJobs.size) { toast('Stop the active sync or analysis before clearing local data.', 'info', 10000); break; } showModal(`<h2>Clear everything?</h2><p>This permanently removes imported games, analyses, reports, puzzles, and local settings from this browser. Published completed reviews remain on the Render service. Download a backup first if you may want the local data later.</p><div class="modal-actions"><button class="btn btn-ghost" data-action="close-modal">Keep my data</button><button class="btn btn-danger" data-action="clear-all">Yes, clear local data</button></div>`); break;
    case 'clear-all': if (state.jobs.size || state.analysisJobs.size) { toast('Stop the active sync or analysis before clearing local data.', 'info', 10000); break; } await clearAllData(); break;
    case 'show-architecture': showArchitecture(); break;
    default: break;
  }
}

let arrowPointer = null;
let suppressArrowClick = null;

document.addEventListener('pointerdown', (event) => {
  if (!state.review || state.tab !== 'review' || state.review.tryBusy) return;
  const square = event.target.closest?.('[data-action="square"]');
  if (!square || !square.closest('[data-board="review"]') || ![0, 2].includes(event.button)) return;
  if (event.button === 2) event.preventDefault();
  arrowPointer = { from: square.dataset.square, x: event.clientX, y: event.clientY, pointerId: event.pointerId, button: event.button };
});

document.addEventListener('pointerup', (event) => {
  const start = arrowPointer;
  if (!start || start.pointerId !== event.pointerId) return;
  arrowPointer = null;
  if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8 || state.review?.tryBusy) return;
  // A drag is not a square selection or a played move. Suppress only the
  // click belonging to this button, so a following left-click can clear it.
  suppressArrowClick = start.button;
  setTimeout(() => { suppressArrowClick = null; }, 100);
  if (start.button !== 2) return;
  const pointedSquare = event.target.closest?.('[data-action="square"]')
    || document.elementFromPoint(event.clientX, event.clientY)?.closest?.('[data-action="square"]');
  const to = pointedSquare?.dataset.square;
  if (!to || to === start.from || !pointedSquare.closest('[data-board="review"]')) return;
  event.preventDefault();
  addCustomArrow(start.from, to).catch((error) => toast(error.message || 'Could not save the arrow.', 'error'));
});

document.addEventListener('pointercancel', () => { arrowPointer = null; });

document.addEventListener('contextmenu', (event) => {
  if (!state.review || state.tab !== 'review' || !event.target.closest?.('[data-board="review"]')) return;
  event.preventDefault();
});

document.addEventListener('click', (event) => {
  const reviewBoard = event.target.closest?.('[data-board="review"]');
  if (reviewBoard && suppressArrowClick !== null) {
    const suppressedButton = suppressArrowClick;
    suppressArrowClick = null;
    if (event.button === suppressedButton) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
  }
  if (reviewBoard && event.button !== 0) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (reviewBoard && event.button === 0 && state.review && !state.review.tryBusy && hasReviewCustomArrows()) {
    event.preventDefault();
    event.stopPropagation();
    clearCustomArrows().catch((error) => toast(error.message || 'Could not clear arrows.', 'error'));
    return;
  }
  const tab = event.target.closest('[data-tab]');
  if (tab) { event.preventDefault(); navigate(tab.dataset.tab); return; }
  const square = event.target.closest('[data-action="square"]');
  if (square) {
    const board = square.closest('[data-board]')?.dataset.board;
    Promise.resolve(board === 'puzzle' ? handlePuzzleSquare(square.dataset.square) : handleReviewSquare(square.dataset.square))
      .catch((error) => { console.error(error); toast(error.message || 'The board action failed.', 'error'); });
    return;
  }
  const action = event.target.closest('[data-action]');
  if (action) {
    if (action.dataset.action === 'modal-backdrop' && event.target !== action) return;
    handleAction(action.dataset.action, action).catch((error) => { console.error(error); toast(error.message || 'Something went wrong.', 'error'); });
  }
});

document.addEventListener('keydown', (event) => {
  const target = event.target;
  const typing = target instanceof Element && target.matches('input, textarea, select, [contenteditable="true"]');
  if (event.key === 'Escape') {
    closeModal(); $('#sidebar')?.classList.remove('open'); $('#mobile-overlay')?.classList.remove('visible');
    return;
  }
  if (state.tab === 'review' && state.review && !state.review.tryBusy && !typing && !$('#modal-root').children.length && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
    event.preventDefault();
    stepReviewPly(event.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if ((event.key === 'Enter' || event.key === ' ') && target instanceof Element && target.matches('[data-action="square"]')) { event.preventDefault(); target.click(); }
});

document.addEventListener('submit', (event) => {
  const form = event.target.closest('form[data-form]'); if (!form) return;
  event.preventDefault();
  if (form.dataset.form === 'connect') {
    const source = form.querySelector('[name="source"]')?.value;
    if (source) state.connect.source = source;
    connectPlayer(form);
  }
  if (form.dataset.form === 'pgn') importPgn(form);
  if (form.dataset.form === 'token') {
    const player = activePlayer(); const token = String(new FormData(form).get('token') || '').trim();
    if (player && token) {
      if (storageSet(tokenKey(player), token)) { closeModal(); toast('Token saved only in this browser.', 'success'); }
      render();
    } else if (player) { if (storageRemove(tokenKey(player))) { closeModal(); toast('Token cleared.', 'success'); } render(); }
  }
});

document.addEventListener('input', (event) => {
  const filter = event.target.dataset.filter;
  if (!filter) return;
  if (filter === 'games-search') state.gamesFilters.search = event.target.value;
  if (filter === 'games-color') state.gamesFilters.color = event.target.value;
  if (filter === 'games-timeControl') state.gamesFilters.timeControl = event.target.value;
  if (filter === 'games-result') state.gamesFilters.result = event.target.value;
  if (filter === 'report-from') state.reportFilters.from = event.target.value;
  if (filter === 'report-to') state.reportFilters.to = event.target.value;
  if (filter === 'report-color') state.reportFilters.color = event.target.value;
  if (filter === 'report-timeControl') state.reportFilters.timeControl = event.target.value;
  if (filter === 'games-search') {
    if (searchRenderTimer) clearTimeout(searchRenderTimer);
    const cursor = event.target.selectionStart;
    searchRenderTimer = setTimeout(() => {
      searchRenderTimer = null;
      render();
      const input = $('#game-search');
      if (input) { input.focus(); input.setSelectionRange(cursor, cursor); }
    }, 180);
  }
});

document.addEventListener('change', (event) => {
  const filter = event.target.dataset.filter;
  if (filter) {
    if (searchRenderTimer) { clearTimeout(searchRenderTimer); searchRenderTimer = null; }
    if (filter.startsWith('games-')) { state.gamesFilters[filter.replace('games-', '')] = event.target.value; render(); }
    else { state.reportFilters[filter.replace('report-', '')] = event.target.value; /* report filters are applied on generate */ }
    return;
  }
  const setting = event.target.dataset.setting;
  if (setting) {
    const value = ['sounds', 'shareReviews'].includes(setting) ? event.target.value === 'true'
      : ['depth', 'maxGames', 'maxMonths', 'weaknessThreshold'].includes(setting) ? Number(event.target.value)
        : setting === 'reviewServiceUrl' ? event.target.value.trim() : event.target.value;
    state.settings[setting] = value; saveSettings();
    if (setting === 'sounds' && value) playReviewSound('arrow');
    if (setting === 'shareReviews' || setting === 'reviewServiceUrl') state.sharedReviewStatus = { state: 'idle', message: 'Shared review settings saved. Open a game or publish saved reviews to retry.' };
    render();
    if (setting === 'maxGames' || setting === 'maxMonths') toast('Fetch cap saved. Sync again to apply it.', 'info');
  }
  if (event.target.id === 'import-file' && event.target.files?.[0]) importBackup(event.target.files[0]);
});

// Keep connect form values in state without re-rendering on each keystroke.
document.addEventListener('input', (event) => {
  if (event.target.id === 'connect-username') state.connect[state.connect.source === 'lichess' ? 'lichess' : 'chesscom'] = event.target.value;
  if (event.target.id === 'connect-token') state.connect.token = event.target.value;
});

$('#menu-button').addEventListener('click', () => { $('#sidebar').classList.add('open'); $('#mobile-overlay').classList.add('visible'); });
$('#mobile-overlay').addEventListener('click', () => { $('#sidebar').classList.remove('open'); $('#mobile-overlay').classList.remove('visible'); });
window.addEventListener('online', () => { $('#offline-banner').classList.remove('visible'); toast('Back online. Sync whenever you are ready.', 'success'); });
window.addEventListener('offline', () => { $('#offline-banner').classList.add('visible'); toast('Offline mode: saved games and analyses remain available.', 'info'); });
window.addEventListener('hashchange', () => { const tab = location.hash.slice(1); if (TABS.some(([name]) => name === tab) && tab !== state.tab) navigate(tab); });

async function maybeAutoSync() {
  const player = activePlayer();
  if (!player || !navigator.onLine || state.jobs.has(player.id) || !['lichess', 'chesscom'].includes(player.source)) return;
  const last = player.lastSync ? new Date(player.lastSync).getTime() : 0;
  if (Date.now() - last > 5 * 60 * 1000) await syncPlayer(player);
}

async function init() {
  try { state.settings = { ...DEFAULT_SETTINGS, ...JSON.parse(storageGet('postmortem.settings') || '{}') }; } catch { state.settings = { ...DEFAULT_SETTINGS }; }
  state.activePlayerId = storageGet('postmortem.activePlayer') || null;
  try { await reloadData(); } catch (error) { memoryFallback = true; memoryWarningShown = true; toast(`IndexedDB is unavailable; using temporary in-memory storage for this tab. Export before closing. ${error.message}`, 'error', 12000); }
  const hash = location.hash.slice(1); if (TABS.some(([name]) => name === hash)) state.tab = hash;
  render();
  if (!window.__POSTMORTEM_STANDALONE__ && 'serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('./sw.js').catch(() => {});
  setTimeout(() => {
    maybeAutoSync().catch((error) => console.warn('Automatic sync failed:', error));
    ensureSharedAnalyses(playerGames(activePlayer()), { notify: false }).catch(() => {});
  }, 1200);
}

init();
