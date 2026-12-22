import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat, access } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createServer as createTcpServer, createConnection, isIP } from 'node:net';
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { createHlsTranscoder } from './hls-transcoder.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const publicDir = resolve(root, 'dist');
const recordingsDir = resolve(process.env.RECORDINGS_DIR || join(root, 'recordings'));
const dbFile = resolve(process.env.VIGIA_DB_FILE || join(root, 'vigia.db'));
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
const mediaExecutable = resolve(process.env.MEDIAMTX_EXECUTABLE || join(root, 'tools', 'mediamtx', 'mediamtx.exe'));
const mediaConfig = resolve(process.env.MEDIAMTX_CONFIG || join(root, 'mediamtx.yml'));
const mediaPorts = [1935, 8888, 9997];
const mediaControlEnabled = process.env.MEDIA_CONTROL_ENABLED === 'true';
const hlsTranscodeEnabled = process.env.HLS_TRANSCODE === 'true';
const sessionLifetime = 8 * 60 * 60 * 1000;
const sessions = new Map();
const loginAttempts = new Map();
const activeViewerTokens = new Map();
const viewerTokens = new Map();
let recordingSettingsInitialized = false;
let recordingSettingsInitialization = null;
let mediaProcess = null;
let mediaStartError = '';
let hlsTranscodeTimer = null;
let hlsTranscodeApiError = '';
let hlsTranscodeSyncing = false;
const viewerUser = process.env.MTX_VIEWER_USER || '';
const viewerPassword = process.env.MTX_VIEWER_PASSWORD || '';
const dashboardUser = process.env.DASHBOARD_USER || '';
const dashboardPassword = process.env.DASHBOARD_PASSWORD || '';
const rtmpToken = process.env.DJI_RTMP_TOKEN || '';
const streamTicketSecret = process.env.STREAM_TICKET_SECRET || '';
const hlsOrigin = process.env.MTX_HLS_ORIGIN || 'http://127.0.0.1:8888';
const hlsTranscodeMaxStreams = Number.parseInt(process.env.HLS_TRANSCODE_MAX_STREAMS || '2', 10);
if (!Number.isInteger(hlsTranscodeMaxStreams) || hlsTranscodeMaxStreams < 0) {
  throw new Error('HLS_TRANSCODE_MAX_STREAMS deve ser zero (sem limite) ou um inteiro positivo.');
}
const hlsTranscoder = hlsTranscodeEnabled ? createHlsTranscoder({
  executable: process.env.FFMPEG_EXECUTABLE || 'ffmpeg',
  rtmpOrigin: process.env.MTX_RTMP_ORIGIN || 'rtmp://127.0.0.1:1935',
  username: viewerUser,
  password: viewerPassword,
  outputDirectory: process.env.HLS_CACHE_DIR || join(root, 'hls-cache'),
  maxStreams: hlsTranscodeMaxStreams,
}) : null;
let mediaApiUrl;
try {
  const configuredMediaApi = new URL(process.env.MTX_API_URL || 'http://127.0.0.1:9997');
  if (!['http:', 'https:'].includes(configuredMediaApi.protocol)
    || configuredMediaApi.username || configuredMediaApi.password
    || configuredMediaApi.pathname !== '/' || configuredMediaApi.search || configuredMediaApi.hash) {
    throw new Error();
  }
  mediaApiUrl = configuredMediaApi.origin;
} catch {
  throw new Error('MTX_API_URL deve conter somente a origem da API do MediaMTX.');
}

if (!dashboardUser || dashboardPassword.length < 12) {
  throw new Error('Configure DASHBOARD_USER e DASHBOARD_PASSWORD (mínimo 12 caracteres) antes de iniciar.');
}
if (!rtmpToken || !viewerUser || !viewerPassword) {
  throw new Error('Configure DJI_RTMP_TOKEN, MTX_VIEWER_USER e MTX_VIEWER_PASSWORD antes de iniciar.');
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT deve ser uma porta válida.');
}
let shareBaseUrl = null;
if (process.env.PUBLIC_BASE_URL) {
  let configuredBase;
  try {
    configuredBase = new URL(process.env.PUBLIC_BASE_URL);
  } catch {
    throw new Error('PUBLIC_BASE_URL deve ser uma URL válida, como https://transmissao.exemplo.com.');
  }
  if (!['http:', 'https:'].includes(configuredBase.protocol)
    || configuredBase.username || configuredBase.password
    || configuredBase.pathname !== '/' || configuredBase.search || configuredBase.hash) {
    throw new Error('PUBLIC_BASE_URL deve conter somente a origem, sem caminho, credenciais, query ou fragmento.');
  }
  shareBaseUrl = configuredBase.origin;
}
const publicBaseUrl = shareBaseUrl ? new URL(shareBaseUrl) : null;

const usersDb = new DatabaseSync(dbFile);
usersDb.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS vigia_admins (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    salt TEXT NOT NULL,
    hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS vigia_viewer_links (
    token TEXT PRIMARY KEY,
    drone_path TEXT NOT NULL UNIQUE,
    drone_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS vigia_streams (
    path TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS vigia_sessions (
    token TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    user_id TEXT,
    drone_path TEXT,
    drone_name TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS vigia_sessions_expires ON vigia_sessions(expires_at);
  CREATE TABLE IF NOT EXISTS vigia_viewer_sessions (
    token TEXT PRIMARY KEY,
    link_token TEXT NOT NULL REFERENCES vigia_viewer_links(token) ON DELETE CASCADE,
    drone_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS vigia_viewer_sessions_expires ON vigia_viewer_sessions(expires_at);
`);
let adminUsers = [];

function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function hashPassword(password, salt = randomBytes(16)) {
  return { salt: salt.toString('hex'), hash: scryptSync(password, salt, 64).toString('hex') };
}

function verifyPassword(password, user) {
  if (typeof password !== 'string' || password.length > 512) return false;
  const salt = Buffer.from(user.salt, 'hex');
  const expected = Buffer.from(user.hash, 'hex');
  const actual = scryptSync(password, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function publicAdminUser(user, currentUserId) {
  return {
    id: user.id,
    username: user.username,
    email: user.username,
    createdAt: user.createdAt,
    isSelf: user.id === currentUserId,
  };
}

function readAdminUsers() {
  return usersDb.prepare('SELECT id, username, salt, hash, created_at FROM vigia_admins ORDER BY created_at, id').all()
    .map((row) => ({
      id: row.id,
      username: row.username,
      salt: row.salt,
      hash: row.hash,
      createdAt: row.created_at,
    }));
}

function loadAdminUsers() {
  adminUsers = readAdminUsers();
  if (adminUsers.length) return;
  const seedId = normalizeUsername(dashboardUser);
  const credentials = hashPassword(dashboardPassword);
  usersDb.prepare('INSERT INTO vigia_admins (id, username, salt, hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(seedId, seedId, credentials.salt, credentials.hash, new Date().toISOString());
  adminUsers = readAdminUsers();
}

function insertAdminUser(username, password) {
  const credentials = hashPassword(password);
  const createdAt = new Date().toISOString();
  usersDb.prepare('INSERT INTO vigia_admins (id, username, salt, hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(username, username, credentials.salt, credentials.hash, createdAt);
  const user = { id: username, username, ...credentials, createdAt };
  adminUsers.push(user);
  return user;
}

function removeAdminUser(userId) {
  const result = usersDb.prepare('DELETE FROM vigia_admins WHERE id = ?').run(userId);
  if (result.changes) adminUsers = adminUsers.filter((user) => user.id !== userId);
  return result.changes > 0;
}

function updateAdminPassword(userId, password) {
  const credentials = hashPassword(password);
  usersDb.prepare('UPDATE vigia_admins SET salt = ?, hash = ? WHERE id = ?')
    .run(credentials.salt, credentials.hash, userId);
  const user = adminUsers.find((item) => item.id === userId);
  if (user) Object.assign(user, credentials);
}

const insertSessionStmt = usersDb.prepare('INSERT INTO vigia_sessions (token, role, user_id, drone_path, drone_name, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
const deleteSessionStmt = usersDb.prepare('DELETE FROM vigia_sessions WHERE token = ?');
const refreshSessionStmt = usersDb.prepare('UPDATE vigia_sessions SET expires_at = ? WHERE token = ?');
const insertViewerSessionStmt = usersDb.prepare('INSERT INTO vigia_viewer_sessions (token, link_token, drone_path, created_at, expires_at) VALUES (?, ?, ?, ?, ?)');
const deleteViewerSessionStmt = usersDb.prepare('DELETE FROM vigia_viewer_sessions WHERE token = ?');
const refreshViewerSessionStmt = usersDb.prepare('UPDATE vigia_viewer_sessions SET expires_at = ? WHERE token = ?');
const insertViewerLinkStmt = usersDb.prepare('INSERT INTO vigia_viewer_links (token, drone_path, drone_name, created_at) VALUES (?, ?, ?, ?)');
const deleteViewerLinkStmt = usersDb.prepare('DELETE FROM vigia_viewer_links WHERE drone_path = ?');

function loadPersistedState() {
  const nowIso = new Date().toISOString();
  usersDb.prepare('DELETE FROM vigia_sessions WHERE expires_at <= ?').run(nowIso);
  usersDb.prepare('DELETE FROM vigia_viewer_sessions WHERE expires_at <= ?').run(nowIso);
  for (const row of usersDb.prepare('SELECT token, role, user_id, drone_path, drone_name, expires_at FROM vigia_sessions').all()) {
    sessions.set(row.token, {
      role: row.role,
      ...(row.user_id ? { userId: row.user_id } : {}),
      ...(row.drone_path ? { dronePath: row.drone_path, droneName: row.drone_name } : {}),
      expiresAt: Date.parse(row.expires_at),
    });
  }
  for (const row of usersDb.prepare('SELECT token, drone_path, drone_name FROM vigia_viewer_links').all()) {
    activeViewerTokens.set(row.drone_path, row.token);
    viewerTokens.set(row.token, { path: row.drone_path, name: row.drone_name });
  }
}

let configuredStreams = [];

function readStreams() {
  return usersDb.prepare('SELECT path, name FROM vigia_streams ORDER BY created_at, path').all();
}

function loadStreams() {
  if (usersDb.prepare('SELECT COUNT(*) AS total FROM vigia_streams').get().total === 0) {
    usersDb.prepare('INSERT INTO vigia_streams (path, name, created_at) VALUES (?, ?, ?)')
      .run('mavic3t', 'DJI Mavic 3T', new Date().toISOString());
  }
  return readStreams();
}

function upsertStream(path, name) {
  usersDb.prepare('INSERT INTO vigia_streams (path, name, created_at) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET name = excluded.name')
    .run(path, name, new Date().toISOString());
  configuredStreams = readStreams();
}

function removeStream(path) {
  usersDb.prepare('DELETE FROM vigia_streams WHERE path = ?').run(path);
  configuredStreams = readStreams();
}

function persistSession(token, session) {
  insertSessionStmt.run(
    token, session.role, session.userId || null, session.dronePath || null, session.droneName || null,
    new Date().toISOString(), new Date(session.expiresAt).toISOString(),
  );
  if (session.role === 'viewer') {
    const linkToken = activeViewerTokens.get(session.dronePath);
    if (linkToken) {
      insertViewerSessionStmt.run(token, linkToken, session.dronePath,
        new Date().toISOString(), new Date(session.expiresAt).toISOString());
    }
  }
}

function deleteSession(token) {
  sessions.delete(token);
  deleteSessionStmt.run(token);
  deleteViewerSessionStmt.run(token);
}

function refreshSession(token, session) {
  const expiresIso = new Date(session.expiresAt).toISOString();
  refreshSessionStmt.run(expiresIso, token);
  if (session.role === 'viewer') refreshViewerSessionStmt.run(expiresIso, token);
}

function revokeSessionsWhere(predicate) {
  for (const [token, session] of sessions) {
    if (predicate(token, session)) deleteSession(token);
  }
  const nowIso = new Date().toISOString();
  usersDb.prepare('DELETE FROM vigia_sessions WHERE expires_at <= ?').run(nowIso);
}

const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function sessionFrom(request) {
  const cookie = request.headers.cookie || '';
  const token = cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith('session='))
    ?.slice('session='.length);
  const session = token && sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    deleteSession(token);
    return null;
  }
  session.expiresAt = Date.now() + sessionLifetime;
  refreshSession(token, session);
  return token;
}

function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function clientAddress(request) {
  const remoteAddress = request.socket.remoteAddress || 'unknown';
  if (!isLoopbackAddress(remoteAddress)) return remoteAddress;

  const forwardedFor = request.headers['x-forwarded-for'];
  if (typeof forwardedFor !== 'string') return remoteAddress;
  const forwardedAddress = forwardedFor.split(',').at(-1).trim();
  return isIP(forwardedAddress) ? forwardedAddress : remoteAddress;
}

function isSecureRequest(request) {
  if (request.socket.encrypted) return true;
  if (!isLoopbackAddress(request.socket.remoteAddress)) return false;

  const forwardedProto = request.headers['x-forwarded-proto'];
  return typeof forwardedProto === 'string'
    && forwardedProto.split(',').at(-1).trim().toLowerCase() === 'https';
}

function sessionCookie(token, request, maxAge = sessionLifetime / 1000) {
  const secure = isSecureRequest(request) ? '; Secure' : '';
  return `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

function createSession(role, drone = null, userId = null) {
  const token = randomBytes(32).toString('base64url');
  const session = {
    role,
    ...(userId ? { userId } : {}),
    ...(drone ? { dronePath: drone.path, droneName: drone.name } : {}),
    expiresAt: Date.now() + sessionLifetime,
  };
  sessions.set(token, session);
  persistSession(token, session);
  return token;
}

function revokeAdminSessions(userId, exceptToken = null) {
  revokeSessionsWhere((token, session) => session.role === 'admin' && session.userId === userId && token !== exceptToken);
}

function revokeViewerSessions(dronePath) {
  revokeSessionsWhere((_token, session) => session.role === 'viewer' && (!dronePath || session.dronePath === dronePath));
  if (dronePath) usersDb.prepare('DELETE FROM vigia_viewer_sessions WHERE drone_path = ?').run(dronePath);
  else usersDb.prepare('DELETE FROM vigia_viewer_sessions').run();
}

function viewerStats() {
  const nowIso = new Date().toISOString();
  const byDrone = {};
  let total = 0;
  const rows = usersDb.prepare('SELECT drone_path, COUNT(*) AS count FROM vigia_viewer_sessions WHERE expires_at > ? GROUP BY drone_path').all(nowIso);
  for (const row of rows) {
    const key = row.drone_path || 'unknown';
    byDrone[key] = row.count;
    total += row.count;
  }
  return { total, byDrone };
}

function clearLoginAttempts(ip) {
  const attempt = loginAttempts.get(ip) || { count: 0, resetAt: Date.now() + 15 * 60_000 };
  if (attempt.resetAt <= Date.now()) {
    attempt.count = 0;
    attempt.resetAt = Date.now() + 15 * 60_000;
  }
  return attempt;
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 16_384) throw new Error('A solicitação excede o limite permitido.');
  }
  return JSON.parse(body);
}

function compareSecret(candidate, expected) {
  return typeof candidate === 'string' && candidate.length <= 512 && safeEqual(candidate, expected);
}

function validDronePath(value) {
  return typeof value === 'string' && value !== 'all_others' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(value);
}

function validStreamTicket(token, dronePath) {
  if (!streamTicketSecret || typeof token !== 'string' || token.length > 2048) return false;
  const [headerPart, payloadPart, signature, extra] = token.split('.');
  if (!headerPart || !payloadPart || !signature || extra !== undefined) return false;
  const expected = createHmac('sha256', streamTicketSecret)
    .update(`${headerPart}.${payloadPart}`)
    .digest('base64url');
  if (!safeEqual(signature, expected)) return false;
  try {
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    return header.alg === 'HS256'
      && header.typ === 'JWT'
      && claims.iss === 'vigia-api'
      && claims.aud === 'vigia-media'
      && claims.dronePath === dronePath
      && ['admin', 'viewer'].includes(claims.role)
      && Number.isInteger(claims.iat)
      && Number.isInteger(claims.exp)
      && claims.iat <= now + 30
      && claims.exp > now
      && claims.exp - claims.iat <= 30 * 60;
  } catch {
    return false;
  }
}

function appendStreamTicket(uri, ticket) {
  const normalizedUri = uri.replace(/\\/g, '/');
  if (!ticket) return normalizedUri;
  const hashIndex = normalizedUri.indexOf('#');
  const resource = hashIndex >= 0 ? normalizedUri.slice(0, hashIndex) : normalizedUri;
  const fragment = hashIndex >= 0 ? normalizedUri.slice(hashIndex) : '';
  const queryIndex = resource.indexOf('?');
  const pathname = queryIndex >= 0 ? resource.slice(0, queryIndex) : resource;
  const query = new URLSearchParams(queryIndex >= 0 ? resource.slice(queryIndex + 1) : '');
  query.set('ticket', ticket);
  return `${pathname}?${query}${fragment}`;
}

function rewriteHlsPlaylist(playlist, ticket) {
  return playlist.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_match, uri) => `URI="${appendStreamTicket(uri, ticket)}"`);
    }
    return appendStreamTicket(trimmed, ticket);
  }).join('\n');
}

function streamCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range',
    'Access-Control-Max-Age': '600',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  };
}

function isMediaRunning() {
  return Boolean(mediaProcess && mediaProcess.exitCode === null && mediaProcess.signalCode === null);
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolveExit();
    }, timeoutMs);
    function onExit() {
      clearTimeout(timer);
      resolveExit();
    }
    child.once('exit', onExit);
  });
}

async function terminateMediaProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await waitForExit(child, 1500);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await waitForExit(child, 1000);
  }
}

function portAvailable(portNumber) {
  return new Promise((resolvePort) => {
    const probe = createTcpServer();
    probe.once('error', () => resolvePort(false));
    probe.listen(portNumber, '127.0.0.1', () => probe.close(() => resolvePort(true)));
  });
}

function portListening(portNumber) {
  return new Promise((resolvePort) => {
    const probe = createConnection({ host: '127.0.0.1', port: portNumber });
    probe.setTimeout(500);
    probe.once('connect', () => {
      probe.destroy();
      resolvePort(true);
    });
    probe.once('error', () => resolvePort(false));
    probe.once('timeout', () => {
      probe.destroy();
      resolvePort(false);
    });
  });
}

async function mediaPortStatus() {
  return Promise.all(mediaPorts.map(async (portNumber) => ({
    port: portNumber,
    available: await portAvailable(portNumber),
  })));
}

async function mediaApiRequest(path, options = {}) {
  let response;
  try {
    response = await fetch(new URL(path, `${mediaApiUrl}/`), {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
    });
  } catch (error) {
    const apiError = new Error(`Não foi possível conectar à API do MediaMTX: ${error.message}`);
    apiError.status = 503;
    throw apiError;
  }

  let result;
  try {
    result = await response.json();
  } catch {
    result = null;
  }
  if (!response.ok) {
    const apiError = new Error(result?.error || `A API do MediaMTX respondeu ${response.status}.`);
    apiError.status = response.status;
    throw apiError;
  }
  return result;
}

async function listMediaPathConfigs() {
  const configs = [];
  let pageCount = 1;
  for (let page = 0; page < pageCount; page += 1) {
    const result = await mediaApiRequest(`/v3/config/paths/list?page=${page}&itemsPerPage=100`);
    if (!Array.isArray(result.items) || !Number.isInteger(result.pageCount)) {
      throw new Error('A API do MediaMTX retornou configurações de caminhos inválidas.');
    }
    configs.push(...result.items);
    pageCount = result.pageCount;
  }
  return configs;
}

async function getMediaPathConfig(path) {
  try {
    const config = await mediaApiRequest(`/v3/config/paths/get/${encodeURIComponent(path)}`);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('A API do MediaMTX retornou uma configuração de caminho inválida.');
    }
    return config;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function setMediaPathRecording(path, enabled) {
  const pathConfig = await getMediaPathConfig(path);
  if (pathConfig) {
    await mediaApiRequest(`/v3/config/paths/patch/${encodeURIComponent(path)}`, {
      method: 'PATCH',
      body: JSON.stringify({ record: enabled }),
    });
    return;
  }
  if (!enabled) return;

  await mediaApiRequest(`/v3/config/paths/add/${encodeURIComponent(path)}`, {
    method: 'POST',
    body: JSON.stringify({
      record: true,
      recordPath: process.env.MTX_RECORDPATH || '/recordings/%path/%Y-%m-%d_%H-%M-%S-%f',
      recordFormat: 'fmp4',
      recordSegmentDuration: '5m',
      recordDeleteAfter: '168h',
    }),
  });
}

async function ensureRecordingSettingsInitialized() {
  if (recordingSettingsInitialized) return;
  if (!recordingSettingsInitialization) {
    recordingSettingsInitialization = (async () => {
      const configs = await listMediaPathConfigs();
      for (const config of configs) {
        if (config.name !== 'all_others' && !validDronePath(config.name)) continue;
        if (config.record === true) await setMediaPathRecording(config.name, false);
      }
      recordingSettingsInitialized = true;
    })();
  }

  try {
    await recordingSettingsInitialization;
  } catch (error) {
    recordingSettingsInitialization = null;
    throw error;
  }
}

async function getRecordingSettings() {
  await ensureRecordingSettingsInitialized();
  const configs = await listMediaPathConfigs();
  return Object.fromEntries(configs
    .filter((config) => config.name !== 'all_others' && validDronePath(config.name))
    .map((config) => [config.name, config.record === true]));
}

async function startMediaMtx() {
  if (!mediaControlEnabled) {
    const error = new Error('O MediaMTX é gerenciado fora do painel neste modo de execução.');
    error.status = 503;
    throw error;
  }
  if (isMediaRunning()) return;

  const unavailablePorts = (await mediaPortStatus()).filter(({ available }) => !available);
  if (unavailablePorts.length) {
    const error = new Error(`Portas locais em uso: ${unavailablePorts.map(({ port: portNumber }) => portNumber).join(', ')}.`);
    error.status = 409;
    throw error;
  }

  try {
    await access(mediaExecutable);
    await access(mediaConfig);
  } catch {
    const error = new Error('MediaMTX ou sua configuração não foi encontrado. Execute novamente o inicializador local.');
    error.status = 503;
    throw error;
  }

  mediaStartError = '';
  const child = spawn(mediaExecutable, [mediaConfig], {
    cwd: root,
    windowsHide: true,
    stdio: 'inherit',
    env: process.env,
  });
  mediaProcess = child;
  let spawnFailure = false;
  child.once('error', (error) => {
    spawnFailure = true;
    mediaStartError = error.message;
    if (mediaProcess === child) mediaProcess = null;
  });
  child.once('exit', (code) => {
    if (mediaProcess === child) mediaProcess = null;
    if (code !== 0 && !shuttingDown) mediaStartError = `MediaMTX encerrou com código ${code ?? 'desconhecido'}.`;
  });

  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (spawnFailure || child.exitCode !== null || child.signalCode !== null) break;
    const listening = await Promise.all(mediaPorts.map(portListening));
    if (listening.every(Boolean)) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }

  if (!spawnFailure) await terminateMediaProcess(child);
  if (mediaProcess === child) mediaProcess = null;
  const error = new Error(mediaStartError || 'MediaMTX não abriu todas as portas necessárias (1935, 8888 e 9997).');
  error.status = 503;
  throw error;
}

async function stopMediaMtx() {
  const child = mediaProcess;
  if (!child || child.exitCode !== null) {
    mediaProcess = null;
    await hlsTranscoder?.stopAll();
    return;
  }
  await terminateMediaProcess(child);
  if (mediaProcess === child) mediaProcess = null;
  await hlsTranscoder?.stopAll();
}

async function listActiveMediaPaths() {
  const paths = [];
  let pageCount = 1;
  for (let page = 0; page < pageCount; page += 1) {
    const result = await mediaApiRequest(`/v3/paths/list?page=${page}&itemsPerPage=100`);
    if (!Array.isArray(result.items) || !Number.isInteger(result.pageCount)) {
      throw new Error('A API do MediaMTX retornou uma lista de fluxos inválida.');
    }
    paths.push(...result.items
      .filter((item) => (item.online === true || item.ready === true) && validDronePath(item.name))
      .map((item) => {
        const tracks = item.tracks2 || item.tracks || [];
        return {
          path: item.name,
          hasAudio: tracks.some((track) => /audio|aac|opus|mp3|ac3|g711|lpcm/i
            .test(typeof track === 'string' ? track : track?.codec || '')),
        };
      }));
    pageCount = result.pageCount;
  }
  return paths;
}

async function syncHlsTranscoders() {
  if (!hlsTranscoder || hlsTranscodeSyncing || (mediaControlEnabled && !isMediaRunning())) return;
  hlsTranscodeSyncing = true;
  try {
    await hlsTranscoder.sync(await listActiveMediaPaths());
    hlsTranscodeApiError = '';
  } catch (error) {
    if (hlsTranscodeApiError !== error.message) {
      console.error('Não foi possível verificar os fluxos para gerar variantes HLS:', error.message);
      hlsTranscodeApiError = error.message;
    }
  } finally {
    hlsTranscodeSyncing = false;
  }
}

async function listRecordings(dir = recordingsDir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listRecordings(fullPath));
    } else if (entry.isFile() && /\.(mp4|m4v)$/i.test(entry.name)) {
      const details = await stat(fullPath);
      const filename = relative(recordingsDir, fullPath).split(sep).join('/');
      files.push({ name: filename, size: details.size, modifiedAt: details.mtime.toISOString(), url: `/recordings/${filename.split('/').map(encodeURIComponent).join('/')}` });
    }
  }
  return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, 50);
}

async function handle(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const requestHost = request.headers.host?.toLowerCase().replace(/:80$/, '');
  const publicHost = publicBaseUrl?.host.toLowerCase().replace(/:443$/, '');
  if (publicBaseUrl?.protocol === 'https:' && requestHost === publicHost && !isSecureRequest(request)) {
    response.writeHead(308, {
      Location: `${publicBaseUrl.origin}${url.pathname}${url.search}`,
      'Cache-Control': 'no-store',
    });
    response.end();
    return;
  }
  const sessionToken = sessionFrom(request);
  const currentSession = sessionToken ? sessions.get(sessionToken) : null;

  if (pathname.startsWith('/live/') && request.method === 'OPTIONS') {
    response.writeHead(204, streamCorsHeaders()).end();
    return;
  }

  if (pathname === '/api/login' && request.method === 'POST') {
    const ip = clientAddress(request);
    const attempt = clearLoginAttempts(ip);
    if (attempt.count >= 5) return sendJson(response, 429, { error: 'Muitas tentativas. Aguarde 15 minutos e tente novamente.' });
    let credentials;
    try {
      credentials = await readJson(request);
    } catch {
      return sendJson(response, 400, { error: 'Dados de acesso inválidos.' });
    }
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
      return sendJson(response, 400, { error: 'Dados de acesso inválidos.' });
    }
    const normalized = normalizeUsername(credentials.username);
    const user = adminUsers.find((item) => item.id === normalized);
    if (!user || !verifyPassword(credentials.password, user)) {
      attempt.count += 1;
      loginAttempts.set(ip, attempt);
      return sendJson(response, 401, { error: 'Usuário ou senha incorretos.' });
    }
    loginAttempts.delete(ip);
    const token = createSession('admin', null, user.id);
    return sendJson(response, 200, { authenticated: true, role: 'admin', userId: user.id }, {
      'Set-Cookie': sessionCookie(token, request),
    });
  }

  if (pathname === '/api/viewer-link-login' && request.method === 'POST') {
    const ip = clientAddress(request);
    const attempt = clearLoginAttempts(ip);
    if (attempt.count >= 5) return sendJson(response, 429, { error: 'Muitas tentativas. Aguarde 15 minutos e tente novamente.' });
    let credentials;
    try {
      credentials = await readJson(request);
    } catch {
      return sendJson(response, 400, { error: 'Link inválido.' });
    }
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
      return sendJson(response, 400, { error: 'Link inválido.' });
    }
    const viewer = typeof credentials.token === 'string' ? viewerTokens.get(credentials.token) : null;
    if (!viewer || activeViewerTokens.get(viewer.path) !== credentials.token) {
      attempt.count += 1;
      loginAttempts.set(ip, attempt);
      return sendJson(response, 401, { error: 'Link inválido, revogado ou transmissão sem acesso liberado.' });
    }
    loginAttempts.delete(ip);
    const token = createSession('viewer', viewer);
    return sendJson(response, 200, {
      authenticated: true, role: 'viewer', dronePath: viewer.path, droneName: viewer.name,
    }, {
      'Set-Cookie': sessionCookie(token, request),
    });
  }

  if (pathname === '/api/session' && request.method === 'GET') {
    return sessionToken
      ? sendJson(response, 200, {
        authenticated: true,
        role: currentSession.role,
        ...(currentSession.dronePath ? { dronePath: currentSession.dronePath, droneName: currentSession.droneName } : {}),
      })
      : sendJson(response, 200, { authenticated: false });
  }

  if (pathname === '/api/logout' && request.method === 'POST') {
    if (sessionToken) deleteSession(sessionToken);
    return sendJson(response, 204, null, {
      'Set-Cookie': sessionCookie('', request, 0),
    });
  }

  if (pathname === '/api/admin-users') {
    if (!sessionToken) return sendJson(response, 401, { error: 'Sessão encerrada.' });
    if (currentSession?.role !== 'admin') return sendJson(response, 403, { error: 'Acesso restrito ao administrador.' });
    const adminId = currentSession.userId;
    if (request.method === 'GET') {
      return sendJson(response, 200, {
        users: adminUsers.map((user) => publicAdminUser(user, adminId)),
      });
    }
    if (request.method === 'POST') {
      let payload;
      try { payload = await readJson(request); } catch { return sendJson(response, 400, { error: 'Dados inválidos.' }); }
      const username = normalizeUsername(payload?.username ?? payload?.email);
      const password = typeof payload?.password === 'string' ? payload.password : '';
      if (!/^[a-z0-9._@-]{3,100}$/.test(username)) {
        return sendJson(response, 400, { error: 'Informe um usuário válido (3 a 100 caracteres: letras, números, ponto, traço, sublinhado ou @).' });
      }
      if (password.length < 12 || password.length > 128) {
        return sendJson(response, 400, { error: 'A senha deve ter entre 12 e 128 caracteres.' });
      }
      if (adminUsers.some((user) => user.id === username)) {
        return sendJson(response, 409, { error: 'Este usuário já está cadastrado.' });
      }
      try {
        const user = insertAdminUser(username, password);
        return sendJson(response, 200, { user: publicAdminUser(user, adminId) });
      } catch (error) {
        if (String(error?.code).startsWith('SQLITE_CONSTRAINT')) return sendJson(response, 409, { error: 'Este usuário já está cadastrado.' });
        return sendJson(response, 500, { error: 'Não foi possível salvar o usuário.' });
      }
    }
    if (request.method === 'DELETE') {
      const userId = new URL(request.url, 'http://localhost').searchParams.get('userId') || '';
      const index = adminUsers.findIndex((user) => user.id === userId);
      if (index < 0) return sendJson(response, 404, { error: 'Usuário não encontrado.' });
      if (userId === adminId) return sendJson(response, 400, { error: 'Você não pode excluir o próprio acesso.' });
      if (adminUsers.length <= 1) return sendJson(response, 400, { error: 'Mantenha pelo menos um administrador.' });
      try {
        if (!removeAdminUser(userId)) return sendJson(response, 404, { error: 'Usuário não encontrado.' });
      } catch {
        return sendJson(response, 500, { error: 'Não foi possível excluir o usuário.' });
      }
      revokeAdminSessions(userId);
      return sendJson(response, 204);
    }
    return sendJson(response, 405, { error: 'Método não permitido.' });
  }

  if (pathname === '/api/change-password' && request.method === 'POST') {
    if (!sessionToken) return sendJson(response, 401, { error: 'Sessão encerrada.' });
    if (currentSession?.role !== 'admin') return sendJson(response, 403, { error: 'Acesso restrito ao administrador.' });
    const user = adminUsers.find((item) => item.id === currentSession.userId);
    if (!user) return sendJson(response, 401, { error: 'Sessão encerrada.' });
    let payload;
    try { payload = await readJson(request); } catch { return sendJson(response, 400, { error: 'Dados inválidos.' }); }
    const currentPassword = typeof payload?.currentPassword === 'string' ? payload.currentPassword : '';
    const password = typeof payload?.password === 'string' ? payload.password : '';
    if (!verifyPassword(currentPassword, user)) {
      return sendJson(response, 401, { error: 'Senha atual incorreta.' });
    }
    if (password.length < 12 || password.length > 128) {
      return sendJson(response, 400, { error: 'A nova senha deve ter entre 12 e 128 caracteres.' });
    }
    try {
      updateAdminPassword(user.id, password);
    } catch {
      return sendJson(response, 500, { error: 'Não foi possível atualizar a senha.' });
    }
    revokeAdminSessions(user.id, sessionToken);
    return sendJson(response, 200, { ok: true });
  }

  if (pathname === '/api/recording-settings') {
    if (!sessionToken) return sendJson(response, 401, { error: 'Sessão encerrada.' });
    if (currentSession?.role !== 'admin') return sendJson(response, 403, { error: 'Apenas o administrador pode controlar gravações.' });
    if (request.method === 'GET') {
      try {
        return sendJson(response, 200, { settings: await getRecordingSettings() });
      } catch (error) {
        return sendJson(response, error.status || 503, { error: error.message });
      }
    }
    if (request.method === 'POST') {
      let payload;
      try {
        payload = await readJson(request);
      } catch {
        return sendJson(response, 400, { error: 'Configuração de gravação inválida.' });
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)
        || !validDronePath(payload.dronePath) || typeof payload.enabled !== 'boolean') {
        return sendJson(response, 400, { error: 'Identificador de drone ou estado de gravação inválido.' });
      }
      try {
        await ensureRecordingSettingsInitialized();
        await setMediaPathRecording(payload.dronePath, payload.enabled);
        return sendJson(response, 200, { dronePath: payload.dronePath, enabled: payload.enabled });
      } catch (error) {
        return sendJson(response, error.status || 503, { error: error.message });
      }
    }
    return sendJson(response, 405, { error: 'Método não permitido.' });
  }

  if (pathname === '/api/media/status' && request.method === 'GET') {
    if (currentSession?.role !== 'admin') return sendJson(response, sessionToken ? 403 : 401, { error: 'Acesso restrito ao administrador.' });
    return sendJson(response, 200, {
      controlEnabled: mediaControlEnabled,
      running: isMediaRunning(),
      ports: await mediaPortStatus(),
    });
  }

  if (pathname === '/api/live-streams' && request.method === 'GET') {
    if (!sessionToken) return sendJson(response, 401, { error: 'Sessão encerrada.' });
    try {
      let streams = await listActiveMediaPaths();
      if (currentSession?.role === 'viewer') {
        streams = streams.filter((stream) => stream.path === currentSession.dronePath);
      }
      return sendJson(response, 200, { streams });
    } catch (error) {
      return sendJson(response, 200, { streams: [], error: error.message });
    }
  }

  if (pathname === '/api/media/start' && request.method === 'POST') {
    if (currentSession?.role !== 'admin') return sendJson(response, sessionToken ? 403 : 401, { error: 'Acesso restrito ao administrador.' });
    try {
      await startMediaMtx();
      return sendJson(response, 200, { running: true, ports: mediaPorts });
    } catch (error) {
      return sendJson(response, error.status || 500, { error: error.message || 'Não foi possível iniciar o MediaMTX.' });
    }
  }

  if (pathname === '/api/media/stop' && request.method === 'POST') {
    if (currentSession?.role !== 'admin') return sendJson(response, sessionToken ? 403 : 401, { error: 'Acesso restrito ao administrador.' });
    await stopMediaMtx();
    return sendJson(response, 200, { running: false });
  }

  if (pathname === '/api/viewer-stats' && request.method === 'GET') {
    if (currentSession?.role !== 'admin') return sendJson(response, sessionToken ? 403 : 401, { error: 'Acesso restrito ao administrador.' });
    return sendJson(response, 200, viewerStats());
  }

  if (pathname === '/api/stream-config' && request.method === 'GET') {
    if (currentSession?.role !== 'admin') return sendJson(response, sessionToken ? 403 : 401, { error: 'Acesso restrito ao administrador.' });
    return sendJson(response, 200, {
      rtmpHost: process.env.RTMP_PUBLIC_HOST || '127.0.0.1',
      rtmpPort: 1935,
      rtmpToken,
    });
  }

  if (pathname === '/api/streams') {
    if (!sessionToken) return sendJson(response, 401, { error: 'Sessão encerrada.' });
    if (currentSession?.role !== 'admin') return sendJson(response, 403, { error: 'Acesso restrito ao administrador.' });
    if (request.method === 'GET') {
      let livePaths = new Set();
      try {
        livePaths = new Set((await listActiveMediaPaths()).map((item) => item.path));
      } catch {}
      const stats = viewerStats();
      return sendJson(response, 200, {
        streams: configuredStreams.map((stream) => ({
          ...stream,
          live: livePaths.has(stream.path),
          viewerCount: stats.byDrone[stream.path] || 0,
        })),
        viewerTotal: stats.total,
        viewerByDrone: stats.byDrone,
      });
    }
    if (request.method === 'POST') {
      let payload;
      try { payload = await readJson(request); } catch { return sendJson(response, 400, { error: 'Identificação do drone inválida.' }); }
      const path = typeof payload?.path === 'string' ? payload.path.trim() : '';
      const name = typeof payload?.name === 'string' ? payload.name.trim() : '';
      if (!validDronePath(path) || !name || name.length > 60) {
        return sendJson(response, 400, { error: 'Identificação do drone inválida.' });
      }
      upsertStream(path, name);
      return sendJson(response, 200, { stream: { path, name, live: false } });
    }
    if (request.method === 'DELETE') {
      const path = url.searchParams.get('dronePath') || '';
      if (!validDronePath(path)) return sendJson(response, 400, { error: 'Identificação do drone inválida.' });
      if (configuredStreams.length <= 1) return sendJson(response, 400, { error: 'Mantenha ao menos um drone configurado.' });
      removeStream(path);
      const token = activeViewerTokens.get(path);
      if (token) viewerTokens.delete(token);
      activeViewerTokens.delete(path);
      deleteViewerLinkStmt.run(path);
      revokeViewerSessions(path);
      return sendJson(response, 204);
    }
    return sendJson(response, 405, { error: 'Método não permitido.' });
  }

  if (pathname === '/api/access-link') {
    if (!sessionToken) return sendJson(response, 401, { error: 'Sessão encerrada.' });
    if (currentSession.role !== 'admin') return sendJson(response, 403, { error: 'Apenas o administrador pode gerenciar o link.' });
    const dronePath = url.searchParams.get('dronePath') || 'mavic3t';
    if (!validDronePath(dronePath)) return sendJson(response, 400, { error: 'Identificador de drone inválido.' });
    if (request.method === 'GET') {
      const token = activeViewerTokens.get(dronePath) || null;
      const drone = token ? viewerTokens.get(token) : null;
      const configured = configuredStreams.find((stream) => stream.path === dronePath);
      return sendJson(response, 200, {
        token, baseUrl: shareBaseUrl, dronePath,
        droneName: drone?.name || configured?.name || dronePath,
      });
    }
    if (request.method === 'POST') {
      let payload = {};
      if (request.headers['content-type']?.includes('application/json')) {
        try {
          payload = await readJson(request);
        } catch {
          return sendJson(response, 400, { error: 'Solicitação inválida.' });
        }
      }
      const requestedPath = payload.dronePath || dronePath;
      const requestedName = typeof payload.droneName === 'string' ? payload.droneName.trim().slice(0, 60) : requestedPath;
      if (!validDronePath(requestedPath) || !requestedName) return sendJson(response, 400, { error: 'Identificação do drone inválida.' });
      let nextToken;
      do {
        nextToken = randomBytes(32).toString('base64url');
      } while (viewerTokens.has(nextToken));
      const drone = { path: requestedPath, name: requestedName };
      if (!configuredStreams.some((stream) => stream.path === requestedPath)) upsertStream(requestedPath, requestedName);
      try {
        usersDb.prepare('DELETE FROM vigia_viewer_links WHERE drone_path = ?').run(requestedPath);
        insertViewerLinkStmt.run(nextToken, requestedPath, requestedName, new Date().toISOString());
      } catch {
        return sendJson(response, 500, { error: 'Não foi possível gerar o link.' });
      }
      activeViewerTokens.set(requestedPath, nextToken);
      viewerTokens.set(nextToken, drone);
      revokeViewerSessions(requestedPath);
      return sendJson(response, 200, {
        token: nextToken, baseUrl: shareBaseUrl, dronePath: requestedPath, droneName: requestedName,
      });
    }
    if (request.method === 'DELETE') {
      const token = activeViewerTokens.get(dronePath);
      if (token) viewerTokens.delete(token);
      activeViewerTokens.delete(dronePath);
      deleteViewerLinkStmt.run(dronePath);
      revokeViewerSessions(dronePath);
      return sendJson(response, 204, null);
    }
    return sendJson(response, 405, { error: 'Método não permitido.' });
  }

  if (pathname === '/api/media-auth' && request.method === 'POST') {
    let auth;
    try {
      auth = await readJson(request);
    } catch {
      response.writeHead(401).end();
      return;
    }
    if (auth.action === 'publish' && auth.protocol === 'rtmp' && validDronePath(auth.path)) {
      const query = new URLSearchParams(auth.query || '');
      if (compareSecret(query.get('token'), rtmpToken)) {
        response.writeHead(200).end();
        return;
      }
    }
    if (auth.action === 'read' && validDronePath(auth.path)
      && compareSecret(auth.user, viewerUser) && compareSecret(auth.password, viewerPassword)) {
      response.writeHead(200).end();
      return;
    }
    response.writeHead(401).end();
    return;
  }

  if (pathname.startsWith('/api/') || pathname.startsWith('/recordings/')) {
    if (!sessionToken) return sendJson(response, 401, { error: 'Sessão encerrada.' });
  }

  if (pathname === '/api/recordings' && request.method === 'GET') {
    if (currentSession?.role !== 'admin') return sendJson(response, 403, { error: 'Acesso restrito ao administrador.' });
    try {
      return sendJson(response, 200, { recordings: await listRecordings() });
    } catch {
      return sendJson(response, 500, { error: 'Não foi possível listar as gravações.' });
    }
  }

  if (pathname.startsWith('/live/') && request.method === 'GET') {
    const streamPath = pathname.slice('/live/'.length);
    const [dronePath, ...segments] = streamPath.split('/');
    if (!validDronePath(dronePath) || segments.length === 0
      || !segments.every((segment) => /^[A-Za-z0-9._-]+$/.test(segment))
      || streamPath.includes('..')) {
      return sendJson(response, 404, { error: 'Transmissão não encontrada.' });
    }
    const ticketValid = validStreamTicket(url.searchParams.get('ticket'), dronePath);
    if (sessionToken && currentSession?.role === 'viewer' && currentSession.dronePath !== dronePath) {
      return sendJson(response, 403, { error: 'Esta sessão não tem acesso a essa transmissão.' }, streamCorsHeaders());
    }
    const localSessionValid = Boolean(sessionToken && currentSession
      && (currentSession.role === 'admin'
        || (currentSession.role === 'viewer' && currentSession.dronePath === dronePath)));
    if (!ticketValid && !localSessionValid) {
      return sendJson(response, 401, { error: 'Ticket de transmissão inválido ou expirado.' }, streamCorsHeaders());
    }
    if (hlsTranscoder?.isRunning(dronePath) && segments[0] !== 'original') {
      const localPath = hlsTranscoder.assetPath(dronePath, segments);
      if (localPath) {
        try {
          const details = await stat(localPath);
          if (details.isFile()) {
            const isPlaylist = extname(localPath) === '.m3u8';
            const content = isPlaylist
              ? rewriteHlsPlaylist(await readFile(localPath, 'utf8'), url.searchParams.get('ticket') || '')
              : null;
            response.writeHead(200, {
              ...streamCorsHeaders(),
              'Content-Type': isPlaylist ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
              ...(content === null ? { 'Content-Length': details.size } : {}),
              'X-Content-Type-Options': 'nosniff',
            });
            if (content !== null) response.end(content);
            else await pipeline(createReadStream(localPath), response);
            return;
          }
        } catch (error) {
          if (error.code !== 'ENOENT') {
            if (!response.headersSent) sendJson(response, 404, { error: 'Arquivo HLS não encontrado.' }, streamCorsHeaders());
            else response.destroy();
            return;
          }
        }
      }
      // Arquivo transcodificado ainda não pronto ou caminho original do MediaMTX: usa proxy original.
    }
    try {
      const upstreamSegments = segments[0] === 'original' ? segments.slice(1) : segments;
      if (!upstreamSegments.length) return sendJson(response, 404, { error: 'Transmiss�o n�o encontrada.' }, streamCorsHeaders());
      const upstreamUrl = new URL(`${hlsOrigin.replace(/\/+$/, '')}/${dronePath}/${upstreamSegments.join('/')}`);
      for (const [name, value] of url.searchParams) {
        if (name === 'ticket') continue;
        upstreamUrl.searchParams.append(name, value);
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.once('aborted', abort);
      response.once('close', abort);
      const upstream = await fetch(upstreamUrl, {
        headers: { Authorization: `Basic ${Buffer.from(`${viewerUser}:${viewerPassword}`).toString('base64')}` },
        signal: controller.signal,
      });
      const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
      if (upstream.ok && contentType.includes('mpegurl')) {
        const playlist = rewriteHlsPlaylist(await upstream.text(), url.searchParams.get('ticket') || '');
        response.writeHead(upstream.status, {
          ...streamCorsHeaders(),
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(playlist);
      } else {
        response.writeHead(upstream.status, {
          ...streamCorsHeaders(),
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
        });
        if (upstream.body) await pipeline(upstream.body, response);
        else response.end();
      }
    } catch (error) {
      if (request.aborted || response.destroyed || error?.name === 'AbortError') return;
      if (!response.headersSent) sendJson(response, 502, { error: 'Servidor de v�deo indispon�vel.' }, streamCorsHeaders());
      else response.destroy();
    }
    return;
  }

  if (pathname.startsWith('/recordings/') && request.method === 'GET') {
    if (currentSession?.role !== 'admin') return sendJson(response, 403, { error: 'Acesso restrito ao administrador.' });
    const filename = decodeURIComponent(pathname.slice('/recordings/'.length));
    const fullPath = resolve(recordingsDir, filename);
    if (!fullPath.startsWith(`${recordingsDir}${sep}`) || !/\.(mp4|m4v)$/i.test(filename)) {
      return sendJson(response, 404, { error: 'Gravação não encontrada.' });
    }
    try {
      const details = await stat(fullPath);
      if (!details.isFile()) return sendJson(response, 404, { error: 'Gravação não encontrada.' });
      response.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': details.size,
        'Content-Disposition': `attachment; filename="${filename.split('/').at(-1).replace(/["\\]/g, '_')}"`,
        'X-Content-Type-Options': 'nosniff',
      });
      await pipeline(createReadStream(fullPath), response);
    } catch (error) {
      if (error.code === 'ENOENT') return sendJson(response, 404, { error: 'Gravação não encontrada.' });
      if (!response.headersSent) sendJson(response, 500, { error: 'Não foi possível acessar a gravação.' });
      else response.destroy();
    }
    return;
  }

  if (pathname.startsWith('/api/')) return sendJson(response, 404, { error: 'Rota não encontrada.' });
  if (request.method !== 'GET' && request.method !== 'HEAD') return sendJson(response, 405, { error: 'Método não permitido.' });

  const requestedFile = pathname === '/favicon.ico'
    ? 'favicon.svg'
    : pathname === '/' || pathname === '/watch' || pathname === '/watch/'
    ? 'index.html'
    : decodeURIComponent(pathname.slice(1));
  const fullPath = resolve(publicDir, requestedFile);
  if (!fullPath.startsWith(`${publicDir}${sep}`) && fullPath !== join(publicDir, 'index.html')) {
    return sendJson(response, 404, { error: 'Arquivo não encontrado.' });
  }
  try {
    const details = await stat(fullPath);
    if (!details.isFile()) throw new Error('Not a file');
    response.writeHead(200, {
      'Content-Type': mimeTypes[extname(fullPath)] || 'application/octet-stream',
      'Content-Length': details.size,
      'Cache-Control': extname(fullPath) === '.html' ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
    });
    if (request.method === 'HEAD') return response.end();
    await pipeline(createReadStream(fullPath), response);
  } catch {
    if (!response.headersSent) sendJson(response, 404, { error: 'Arquivo não encontrado.' });
    else response.destroy();
  }
}

const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    console.error('Falha ao processar solicitação:', error);
    if (!response.headersSent) sendJson(response, 500, { error: 'Erro interno do servidor.' });
    else response.destroy();
  });
});

await loadAdminUsers();
loadPersistedState();
configuredStreams = loadStreams();

server.listen(port, host, () => {
  console.log(`COPPM RPAS disponível na porta ${port}.`);
  if (hlsTranscoder) {
    hlsTranscodeTimer = setInterval(syncHlsTranscoders, 3000);
    hlsTranscodeTimer.unref();
    void syncHlsTranscoders();
  }
});

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (hlsTranscodeTimer) clearInterval(hlsTranscodeTimer);
    await hlsTranscoder?.stopAll();
    await stopMediaMtx();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  });
}
