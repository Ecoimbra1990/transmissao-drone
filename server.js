import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';

const root = fileURLToPath(new URL('.', import.meta.url));
const publicDir = resolve(root, 'dist');
const recordingsDir = resolve(process.env.RECORDINGS_DIR || join(root, 'recordings'));
const port = Number(process.env.PORT || 3000);
const sessionLifetime = 8 * 60 * 60 * 1000;
const sessions = new Map();
const loginAttempts = new Map();
let activeViewerToken = null;
let previousViewerToken = null;
const viewerUser = process.env.MTX_VIEWER_USER || '';
const viewerPassword = process.env.MTX_VIEWER_PASSWORD || '';
const dashboardUser = process.env.DASHBOARD_USER || '';
const dashboardPassword = process.env.DASHBOARD_PASSWORD || '';
const rtmpToken = process.env.DJI_RTMP_TOKEN || '';
const telemetryToken = process.env.DJI_TELEMETRY_TOKEN || '';
const hlsOrigin = process.env.MTX_HLS_ORIGIN || 'http://127.0.0.1:8888';

if (!dashboardUser || dashboardPassword.length < 12) {
  throw new Error('Configure DASHBOARD_USER e DASHBOARD_PASSWORD (mínimo 12 caracteres) antes de iniciar.');
}
if (!rtmpToken || !viewerUser || !viewerPassword) {
  throw new Error('Configure DJI_RTMP_TOKEN, MTX_VIEWER_USER e MTX_VIEWER_PASSWORD antes de iniciar.');
}
if (!telemetryToken) {
  throw new Error('Configure DJI_TELEMETRY_TOKEN antes de iniciar.');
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

const dashboardSalt = randomBytes(16);
const dashboardHash = scryptSync(dashboardPassword, dashboardSalt, 64);
const secureCookie = process.env.NODE_ENV === 'production' ? '; Secure' : '';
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
    sessions.delete(token);
    return null;
  }
  session.expiresAt = Date.now() + sessionLifetime;
  return token;
}

function createSession(role) {
  const token = randomBytes(32).toString('base64url');
  sessions.set(token, { role, expiresAt: Date.now() + sessionLifetime });
  return token;
}

function revokeViewerSessions() {
  for (const [token, session] of sessions) {
    if (session.role === 'viewer') sessions.delete(token);
  }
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
  const sessionToken = sessionFrom(request);
  const currentSession = sessionToken ? sessions.get(sessionToken) : null;

  if (pathname === '/api/login' && request.method === 'POST') {
    const ip = request.socket.remoteAddress || 'unknown';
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
    const usernameMatches = compareSecret(credentials.username, dashboardUser);
    const passwordMatches = typeof credentials.password === 'string'
      && credentials.password.length <= 512
      && safeEqual(scryptSync(credentials.password, dashboardSalt, 64), dashboardHash);
    if (!usernameMatches || !passwordMatches) {
      attempt.count += 1;
      loginAttempts.set(ip, attempt);
      return sendJson(response, 401, { error: 'Usuário ou senha incorretos.' });
    }
    loginAttempts.delete(ip);
    const token = createSession('admin');
    return sendJson(response, 200, { authenticated: true, role: 'admin' }, {
      'Set-Cookie': `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetime / 1000}${secureCookie}`,
    });
  }

  if (pathname === '/api/viewer-link-login' && request.method === 'POST') {
    const ip = request.socket.remoteAddress || 'unknown';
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
    if (!activeViewerToken || typeof credentials.token !== 'string'
      || credentials.token.length > 512 || !safeEqual(credentials.token, activeViewerToken)) {
      attempt.count += 1;
      loginAttempts.set(ip, attempt);
      return sendJson(response, 401, { error: 'Link inválido, revogado ou transmissão sem acesso liberado.' });
    }
    loginAttempts.delete(ip);
    const token = createSession('viewer');
    return sendJson(response, 200, { authenticated: true, role: 'viewer' }, {
      'Set-Cookie': `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetime / 1000}${secureCookie}`,
    });
  }

  if (pathname === '/api/session' && request.method === 'GET') {
    return sessionToken
      ? sendJson(response, 200, { authenticated: true, role: currentSession.role })
      : sendJson(response, 401, { error: 'Sessão encerrada.' });
  }

  if (pathname === '/api/logout' && request.method === 'POST') {
    if (sessionToken) sessions.delete(sessionToken);
    return sendJson(response, 204, null, {
      'Set-Cookie': `session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie}`,
    });
  }

  if (pathname === '/api/access-link') {
    if (!sessionToken) return sendJson(response, 401, { error: 'Sessão encerrada.' });
    if (currentSession.role !== 'admin') return sendJson(response, 403, { error: 'Apenas o administrador pode gerenciar o link.' });
    if (request.method === 'GET') return sendJson(response, 200, { token: activeViewerToken, baseUrl: shareBaseUrl });
    if (request.method === 'POST') {
      if (request.headers['content-type']?.includes('application/json')) {
        try {
          await readJson(request);
        } catch {
          return sendJson(response, 400, { error: 'Solicitação inválida.' });
        }
      }
      let nextToken;
      do {
        nextToken = randomBytes(32).toString('base64url');
      } while (nextToken === previousViewerToken);
      previousViewerToken = nextToken;
      activeViewerToken = nextToken;
      revokeViewerSessions();
      return sendJson(response, 200, { token: activeViewerToken, baseUrl: shareBaseUrl });
    }
    if (request.method === 'DELETE') {
      activeViewerToken = null;
      revokeViewerSessions();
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
    if (auth.action === 'publish' && auth.protocol === 'rtmp' && auth.path === 'mavic3t') {
      const query = new URLSearchParams(auth.query || '');
      if (compareSecret(query.get('token'), rtmpToken)) {
        response.writeHead(200).end();
        return;
      }
    }
    if (auth.action === 'read' && auth.path === 'mavic3t'
      && compareSecret(auth.user, viewerUser) && compareSecret(auth.password, viewerPassword)) {
      response.writeHead(200).end();
      return;
    }
    response.writeHead(401).end();
    return;
  }

  if (pathname === '/api/telemetry' && request.method === 'POST') {
    if (!compareSecret(request.headers['x-telemetry-token'], telemetryToken)) {
      return sendJson(response, 401, { error: 'Token de telemetria inválido.' });
    }
    let position;
    try {
      position = await readJson(request);
    } catch {
      return sendJson(response, 400, { error: 'Payload de telemetria inválido.' });
    }
    const { latitude, longitude, altitude, heading, timestamp } = position;
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
      || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
      || (altitude !== undefined && !Number.isFinite(altitude))
      || (heading !== undefined && (!Number.isFinite(heading) || heading < 0 || heading >= 360))
      || (timestamp !== undefined && (typeof timestamp !== 'string'
        || !Number.isFinite(Date.parse(timestamp))
        || Math.abs(Date.now() - Date.parse(timestamp)) > 60_000))) {
      return sendJson(response, 400, { error: 'Coordenadas ou horário de telemetria inválidos.' });
    }
    globalThis.latestPosition = {
      latitude, longitude, ...(altitude === undefined ? {} : { altitude }),
      ...(heading === undefined ? {} : { heading }), timestamp: timestamp || new Date().toISOString(),
    };
    return sendJson(response, 200, { received: true });
  }

  if (pathname.startsWith('/api/') || pathname.startsWith('/live/') || pathname.startsWith('/recordings/')) {
    if (!sessionToken) return sendJson(response, 401, { error: 'Sessão encerrada.' });
  }

  if (pathname === '/api/status' && request.method === 'GET') {
    if (currentSession?.role !== 'admin') return sendJson(response, 403, { error: 'Acesso restrito ao administrador.' });
    const position = globalThis.latestPosition;
    const freshPosition = position && Date.now() - Date.parse(position.timestamp) <= 60_000 ? position : null;
    return sendJson(response, 200, { position: freshPosition });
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
    if (!/^mavic3t\/[A-Za-z0-9._/-]+$/.test(streamPath) || streamPath.includes('..')) {
      return sendJson(response, 404, { error: 'Transmissão não encontrada.' });
    }
    try {
      const upstream = await fetch(`${hlsOrigin}/${streamPath}${url.search}`, {
        headers: { Authorization: `Basic ${Buffer.from(`${viewerUser}:${viewerPassword}`).toString('base64')}` },
      });
      response.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (upstream.body) await pipeline(upstream.body, response);
      else response.end();
    } catch {
      if (!response.headersSent) sendJson(response, 502, { error: 'Servidor de vídeo indisponível.' });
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

  const requestedFile = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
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
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
    });
    if (request.method === 'HEAD') return response.end();
    await pipeline(createReadStream(fullPath), response);
  } catch {
    sendJson(response, 404, { error: 'Arquivo não encontrado.' });
  }
}

createServer((request, response) => {
  handle(request, response).catch((error) => {
    console.error('Falha ao processar solicitação:', error);
    if (!response.headersSent) sendJson(response, 500, { error: 'Erro interno do servidor.' });
    else response.destroy();
  });
}).listen(port, '0.0.0.0', () => {
  console.log(`Vigia disponível na porta ${port}.`);
});
