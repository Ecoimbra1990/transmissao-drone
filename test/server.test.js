import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { after, before, test } from 'node:test';

let serverProcess;
let origin;
let cookie;
let hlsServer;
let hlsOrigin;
let mediaApiServer;
let mediaApiOrigin;
const mediaPathConfigs = new Map();
const streamTicketSecret = 'test-stream-ticket-secret-with-at-least-32-characters';
const dbFile = join(tmpdir(), 'vigia-test.db');

async function getFreePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function api(path, options = {}) {
  return fetch(`${origin}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(cookie && options.authenticated ? { Cookie: cookie } : {}),
      ...options.headers,
    },
  });
}

function apiWithForwardedHost(path, host, forwardedProto) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${origin}${path}`, {
      headers: { Host: host, 'X-Forwarded-Proto': forwardedProto },
    }, (response) => {
      response.resume();
      response.once('end', () => resolve(response));
    });
    request.once('error', reject);
    request.end();
  });
}

async function signIn() {
  const response = await api('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'unit-test', password: 'a-test-password-long-enough' }),
  });
  assert.equal(response.status, 200);
  cookie = response.headers.get('set-cookie').split(';')[0];
}

function makeStreamTicket(dronePath, lifetimeSeconds = 600) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    iss: 'vigia-api',
    aud: 'vigia-media',
    sub: 'test-user',
    role: 'viewer',
    dronePath,
    iat: now,
    exp: now + lifetimeSeconds,
  })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = createHmac('sha256', streamTicketSecret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

async function startServer(port, databaseFile = dbFile) {
  const listenPort = port ?? await getFreePort();
  const serverOrigin = `http://127.0.0.1:${listenPort}`;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      PORT: String(listenPort),
      DASHBOARD_USER: 'unit-test',
      DASHBOARD_PASSWORD: 'a-test-password-long-enough',
      DJI_RTMP_TOKEN: 'test-rtmp-token',
      MTX_VIEWER_USER: 'test-viewer',
      MTX_VIEWER_PASSWORD: 'test-viewer-password',
      MTX_HLS_ORIGIN: hlsOrigin,
      MTX_API_URL: mediaApiOrigin,
      STREAM_TICKET_SECRET: streamTicketSecret,
      MEDIA_CONTROL_ENABLED: 'true',
      MEDIAMTX_EXECUTABLE: `${process.cwd()}\\missing-mediamtx.exe`,
      PUBLIC_BASE_URL: 'https://public.example.test',
      RECORDINGS_DIR: `${process.cwd()}\\test-recordings`,
      VIGIA_DB_FILE: databaseFile,
    },
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await fetch(`${serverOrigin}/api/session`);
      origin = serverOrigin;
      serverProcess = child;
      return child;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  child.kill('SIGKILL');
  throw new Error('Servidor de teste não iniciou.');
}

async function stopServer() {
  if (serverProcess && serverProcess.exitCode === null) {
    const exited = once(serverProcess, 'exit');
    serverProcess.kill('SIGTERM');
    await exited;
  }
  serverProcess = null;
}


before(async () => {
  await rm(dbFile, { force: true });
  await rm(`${dbFile}-wal`, { force: true });
  await rm(`${dbFile}-shm`, { force: true });
  hlsServer = createHttpServer((request, response) => {
    const requestUrl = new URL(request.url, 'http://localhost');
    if (requestUrl.pathname === '/drone-2/index.m3u8' && !requestUrl.searchParams.has('ticket')) {
      const session = requestUrl.searchParams.get('session');
      response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      response.end(`#EXTM3U\n#EXTINF:4,\nchunk-1.m4s${session ? `?session=${session}` : ''}\n`);
      return;
    }
    if (requestUrl.pathname === '/drone-2/chunk-1.m4s' && !requestUrl.searchParams.has('ticket')) {
      response.writeHead(200, { 'Content-Type': 'video/mp4' });
      response.end('segment');
      return;
    }
    if (requestUrl.pathname === '/drone-ll/index.m3u8' && !requestUrl.searchParams.has('ticket')
      && requestUrl.searchParams.get('_hls_msn') === '1') {
      response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      response.end([
        '#EXTM3U',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXT-X-PART:DURATION=0.200,URI="part-1.m4s"',
        '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part-2.m4s"',
        '#EXTINF:1.0,',
        'seg-1.m4s',
        '',
      ].join('\n'));
      return;
    }
    if (requestUrl.pathname === '/drone-ll/part-1.m4s' && !requestUrl.searchParams.has('ticket')) {
      response.writeHead(200, { 'Content-Type': 'video/iso.segment' });
      response.end(`part:${requestUrl.searchParams.get('_hls_part') || ''}`);
      return;
    }
    response.writeHead(404).end();
  });
  hlsServer.listen(0, '127.0.0.1');
  await once(hlsServer, 'listening');
  hlsOrigin = `http://127.0.0.1:${hlsServer.address().port}`;

  mediaPathConfigs.clear();
  mediaPathConfigs.set('all_others', { name: 'all_others', record: false });
  mediaApiServer = createHttpServer(async (request, response) => {
    const requestUrl = new URL(request.url, 'http://localhost');
    const writeJson = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (requestUrl.pathname === '/v3/paths/list' && request.method === 'GET') {
      const items = [...mediaPathConfigs.values()]
        .filter((config) => config.ready === true || config.online === true)
        .map((config) => ({ name: config.name, ready: config.ready, online: config.online, tracks: config.tracks || [] }));
      return writeJson(200, {
        items,
        itemCount: items.length,
        pageCount: Math.ceil(items.length / 100),
      });
    }
    if (requestUrl.pathname === '/v3/config/paths/list' && request.method === 'GET') {
      const items = [...mediaPathConfigs.values()];
      return writeJson(200, {
        items,
        itemCount: items.length,
        pageCount: Math.ceil(items.length / 100),
      });
    }

    const match = requestUrl.pathname.match(/^\/v3\/config\/paths\/(get|add|patch)\/(.+)$/);
    if (!match) return writeJson(404, { error: 'API route not found.' });
    const [, action, encodedName] = match;
    const name = decodeURIComponent(encodedName);
    if (action === 'get' && request.method === 'GET') {
      const config = mediaPathConfigs.get(name);
      return config ? writeJson(200, config) : writeJson(404, { error: 'Path not found.' });
    }

    let payload = '';
    for await (const chunk of request) payload += chunk;
    const configPatch = payload ? JSON.parse(payload) : {};
    if (action === 'add' && request.method === 'POST') {
      if (mediaPathConfigs.has(name)) return writeJson(400, { error: 'Path already exists.' });
      mediaPathConfigs.set(name, { ...configPatch, name });
      return writeJson(200, { status: 'ok' });
    }
    if (action === 'patch' && request.method === 'PATCH') {
      const config = mediaPathConfigs.get(name);
      if (!config) return writeJson(404, { error: 'Path not found.' });
      mediaPathConfigs.set(name, { ...config, ...configPatch, name });
      return writeJson(200, { status: 'ok' });
    }
    return writeJson(405, { error: 'Method not allowed.' });
  });
  mediaApiServer.listen(0, '127.0.0.1');
  await once(mediaApiServer, 'listening');
  mediaApiOrigin = `http://127.0.0.1:${mediaApiServer.address().port}`;

await startServer();
});

test('rota de QR /watch entrega o app e arquivos ausentes continuam 404', async () => {
  const watchPage = await api('/watch');
  assert.equal(watchPage.status, 200);
  assert.match(watchPage.headers.get('content-type'), /text\/html/);
  assert.match(await watchPage.text(), /id="app"/);

  const favicon = await api('/favicon.ico');
  assert.equal(favicon.status, 200);
  assert.match(favicon.headers.get('content-type'), /image\/svg\+xml/);

  const missingAsset = await api('/assets/missing-file.js');
  assert.equal(missingAsset.status, 404);
});

after(async () => {
  await stopServer();
  if (hlsServer) {
    const closed = once(hlsServer, 'close');
    hlsServer.close();
    await closed;
  }
  if (mediaApiServer) {
    const closed = once(mediaApiServer, 'close');
    mediaApiServer.close();
    await closed;
  }
  await rm(dbFile, { force: true });
  await rm(`${dbFile}-wal`, { force: true });
  await rm(`${dbFile}-shm`, { force: true });
});

test('protege o painel, autentica e encerra a sessão', async () => {
  const homepage = await api('/');
  assert.equal(homepage.status, 200);
  assert.match(await homepage.text(), /COPPM RPAS/);
  assert.match(homepage.headers.get('content-security-policy'), /script-src 'self' https:\/\/static\.cloudflareinsights\.com/);
  const anonymousSession = await api('/api/session');
  assert.equal(anonymousSession.status, 200);
  assert.deepEqual(await anonymousSession.json(), { authenticated: false });
  assert.equal((await api('/api/media/status')).status, 401);
  const badLogin = await api('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'unit-test', password: 'wrong-password' }),
  });
  assert.equal(badLogin.status, 401);

  const login = await api('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'unit-test', password: 'a-test-password-long-enough' }),
  });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];

  const authenticatedSession = await api('/api/session', { authenticated: true });
  assert.equal(authenticatedSession.status, 200);
  assert.equal((await authenticatedSession.json()).authenticated, true);
  assert.equal((await api('/api/media/status', { authenticated: true })).status, 200);
  assert.equal((await api('/api/media/start', { method: 'POST' })).status, 401);
  const logout = await api('/api/logout', { method: 'POST', authenticated: true });
  assert.equal(logout.status, 204);
  cookie = '';
  assert.deepEqual(await (await api('/api/session')).json(), { authenticated: false });
  assert.equal((await api('/api/media/status')).status, 401);
});

test('redireciona o domínio público HTTP para HTTPS preservando rota e query', async () => {
  const response = await apiWithForwardedHost('/watch?origem=qr', 'public.example.test', 'http');
  assert.equal(response.statusCode, 308);
  assert.equal(response.headers.location, 'https://public.example.test/watch?origem=qr');
});

test('protege cookies HTTPS e limita tentativas por IP encaminhado pelo proxy', async () => {
  const secureLogin = await api('/api/login', {
    method: 'POST',
    headers: {
      'X-Forwarded-For': '198.51.100.10',
      'X-Forwarded-Proto': 'https',
    },
    body: JSON.stringify({ username: 'unit-test', password: 'a-test-password-long-enough' }),
  });
  assert.equal(secureLogin.status, 200);
  assert.match(secureLogin.headers.get('set-cookie'), /;\s*Secure(?:;|$)/i);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await api('/api/login', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '198.51.100.20' },
      body: JSON.stringify({ username: 'unit-test', password: 'wrong-password' }),
    });
    assert.equal(response.status, 401);
  }

  const blockedClient = await api('/api/login', {
    method: 'POST',
    headers: { 'X-Forwarded-For': '198.51.100.20' },
    body: JSON.stringify({ username: 'unit-test', password: 'wrong-password' }),
  });
  assert.equal(blockedClient.status, 429);

  const separateClient = await api('/api/login', {
    method: 'POST',
    headers: { 'X-Forwarded-For': '198.51.100.21' },
    body: JSON.stringify({ username: 'unit-test', password: 'wrong-password' }),
  });
  assert.equal(separateClient.status, 401);
});

test('valida a origem RTMP e bloqueia publicação sem token', async () => {
  const authorized = await api('/api/media-auth', {
    method: 'POST',
    body: JSON.stringify({ action: 'publish', protocol: 'rtmp', path: 'drone-2', query: 'token=test-rtmp-token' }),
  });
  assert.equal(authorized.status, 200);

  const unauthorized = await api('/api/media-auth', {
    method: 'POST',
    body: JSON.stringify({ action: 'publish', protocol: 'rtmp', path: 'drone-2', query: 'token=wrong' }),
  });
  assert.equal(unauthorized.status, 401);
  const invalidPath = await api('/api/media-auth', {
    method: 'POST',
    body: JSON.stringify({ action: 'publish', protocol: 'rtmp', path: '../admin', query: 'token=test-rtmp-token' }),
  });
  assert.equal(invalidPath.status, 401);
});

test('exibe o status do MediaMTX apenas para o administrador e remove a API de telemetria', async () => {
  await signIn();
  const status = await api('/api/media/status', { authenticated: true });
  assert.equal(status.status, 200);
  const body = await status.json();
  assert.equal(body.controlEnabled, true);
  assert.equal(body.running, false);
  assert.deepEqual(body.ports.map(({ port }) => port), [1935, 8888, 9997]);
  const start = await api('/api/media/start', { method: 'POST', authenticated: true });
  assert.equal(start.status, body.ports.every(({ available }) => available) ? 503 : 409);
  assert.match((await start.json()).error, /MediaMTX|Portas locais/);
  assert.equal((await api('/api/telemetry', { method: 'POST', authenticated: true })).status, 404);
});

test('autoriza leitura do stream somente com credencial interna', async () => {
  const authorized = await api('/api/media-auth', {
    method: 'POST',
    body: JSON.stringify({
      action: 'read', protocol: 'hls', path: 'mavic3t',
      user: 'test-viewer', password: 'test-viewer-password',
    }),
  });
  assert.equal(authorized.status, 200);

  const unauthorized = await api('/api/media-auth', {
    method: 'POST',
    body: JSON.stringify({ action: 'read', protocol: 'hls', path: 'mavic3t', user: 'test-viewer', password: 'wrong' }),
  });
  assert.equal(unauthorized.status, 401);
});

test('lista gravações somente para uma sessão autenticada', async () => {
  await signIn();
  const unauthorized = await api('/api/recordings');
  assert.equal(unauthorized.status, 401);

  const response = await api('/api/recordings', { authenticated: true });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).recordings, []);
});

test('gravação começa desligada, pode ser controlada por drone e para sem parar o vídeo', async () => {
  assert.equal((await api('/api/recording-settings')).status, 401);
  await signIn();

  mediaPathConfigs.set('all_others', { name: 'all_others', record: true });
  mediaPathConfigs.set('mavic3t', { name: 'mavic3t', record: true });
  const initial = await api('/api/recording-settings', { authenticated: true });
  assert.equal(initial.status, 200);
  assert.deepEqual((await initial.json()).settings, { mavic3t: false });
  assert.equal(mediaPathConfigs.get('all_others').record, false);
  assert.equal(mediaPathConfigs.get('mavic3t').record, false);

  const enabled = await api('/api/recording-settings', {
    method: 'POST',
    body: JSON.stringify({ dronePath: 'drone-2', enabled: true }),
    authenticated: true,
  });
  assert.equal(enabled.status, 200);
  assert.equal(mediaPathConfigs.get('drone-2').record, true);
  assert.equal(mediaPathConfigs.get('drone-2').recordFormat, 'fmp4');

  const disabled = await api('/api/recording-settings', {
    method: 'POST',
    body: JSON.stringify({ dronePath: 'drone-2', enabled: false }),
    authenticated: true,
  });
  assert.equal(disabled.status, 200);
  assert.equal(mediaPathConfigs.get('drone-2').record, false);

  const reservedPath = await api('/api/recording-settings', {
    method: 'POST',
    body: JSON.stringify({ dronePath: 'all_others', enabled: true }),
    authenticated: true,
  });
  assert.equal(reservedPath.status, 400);
});

test('não permite acessar vídeo sem sessão', async () => {
  const response = await api('/live/mavic3t/index.m3u8');
  assert.equal(response.status, 401);
});

test('valida ticket de vídeo, limita caminho e propaga o ticket aos segmentos HLS', async () => {
  const expiredTicket = makeStreamTicket('drone-2', -1);
  assert.equal((await api(`/live/drone-2/index.m3u8?ticket=${expiredTicket}`)).status, 401);

  const ticket = makeStreamTicket('drone-2');
  const wrongPath = await api(`/live/mavic3t/index.m3u8?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(wrongPath.status, 401);

  const manifest = await api(`/live/drone-2/index.m3u8?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(manifest.status, 200);
  assert.match(await manifest.text(), new RegExp(`chunk-1\\.m4s\\?ticket=${ticket.replaceAll('.', '\\.')}`));

  const segment = await api(`/live/drone-2/chunk-1.m4s?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(segment.status, 200);
  assert.equal(await segment.text(), 'segment');

  const sessionManifest = await api(`/live/drone-2/index.m3u8?session=media-session&ticket=${encodeURIComponent(ticket)}`);
  assert.equal(sessionManifest.status, 200);
  assert.match(await sessionManifest.text(), /chunk-1\.m4s\?session=media-session&ticket=/);

  const sessionSegment = await api(`/live/drone-2/chunk-1.m4s?session=media-session&ticket=${encodeURIComponent(ticket)}`);
  assert.equal(sessionSegment.status, 200);
  assert.equal(await sessionSegment.text(), 'segment');

  const preflight = await api('/live/drone-2/index.m3u8', {
    method: 'OPTIONS',
    headers: { Origin: 'https://transmissao.pages.dev', 'Access-Control-Request-Method': 'GET' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
});

test('propaga ticket e parâmetros LL-HLS em parts, init e preload hints', async () => {
  const ticket = makeStreamTicket('drone-ll');
  const encoded = encodeURIComponent(ticket);
  const manifest = await api(`/live/drone-ll/index.m3u8?_hls_msn=1&ticket=${encoded}`);
  assert.equal(manifest.status, 200);
  const body = await manifest.text();
  assert.match(body, /init\.mp4\?ticket=/);
  assert.match(body, /part-1\.m4s\?ticket=/);
  assert.match(body, /part-2\.m4s\?ticket=/);
  assert.match(body, /seg-1\.m4s\?ticket=/);

  const part = await api(`/live/drone-ll/part-1.m4s?_hls_part=1&ticket=${encoded}`);
  assert.equal(part.status, 200);
  assert.equal(await part.text(), 'part:1');
  assert.equal(part.headers.get('cache-control'), 'no-store');
});

test('lista somente streams ativos e restringe a lista do convidado ao seu drone', async () => {
  mediaPathConfigs.set('drone-2', {
    name: 'drone-2', ready: true, online: true, record: false,
    tracks: ['H264/MPEG-4 video'],
  });
  await signIn();
  const adminStreams = await api('/api/live-streams', { authenticated: true });
  assert.equal(adminStreams.status, 200);
  assert.deepEqual((await adminStreams.json()).streams, [{ path: 'drone-2', hasAudio: false }]);

  const generated = await api('/api/access-link', {
    method: 'POST',
    body: JSON.stringify({ dronePath: 'drone-2', droneName: 'Drone 2' }),
    authenticated: true,
  });
  const firstLink = await generated.json();
  const viewerLogin = await api('/api/viewer-link-login', {
    method: 'POST',
    body: JSON.stringify({ token: firstLink.token }),
  });
  const viewerCookie = viewerLogin.headers.get('set-cookie').split(';')[0];
  const viewerStreams = await api('/api/live-streams', { cookie: viewerCookie });
  assert.equal(viewerStreams.status, 200);
  assert.deepEqual((await viewerStreams.json()).streams, [{ path: 'drone-2', hasAudio: false }]);

  mediaPathConfigs.set('mavic3t', {
    name: 'mavic3t', ready: true, online: true, record: false,
    tracks: ['H264/MPEG-4 video', 'AAC audio'],
  });
  const mixed = await api('/api/live-streams', { cookie: viewerCookie });
  assert.deepEqual((await mixed.json()).streams, [{ path: 'drone-2', hasAudio: false }]);
  const all = await api('/api/live-streams', { authenticated: true });
  assert.deepEqual((await all.json()).streams, [
    { path: 'mavic3t', hasAudio: true },
    { path: 'drone-2', hasAudio: false },
  ]);
});

test('QR link libera somente o vídeo e pode ser revogado', async () => {
  await signIn();
  const generated = await api('/api/access-link', {
    method: 'POST',
    body: JSON.stringify({}),
    authenticated: true,
  });
  assert.equal(generated.status, 200);
  const firstLink = await generated.json();
  assert.match(firstLink.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(firstLink.baseUrl, 'https://public.example.test');

  const viewerLogin = await api('/api/viewer-link-login', {
    method: 'POST',
    body: JSON.stringify({ token: firstLink.token }),
  });
  assert.equal(viewerLogin.status, 200);
  const viewerCookie = viewerLogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await api('/api/media/status', { cookie: viewerCookie })).status, 403);
  assert.equal((await api('/api/recordings', { cookie: viewerCookie })).status, 403);
  assert.equal((await api('/api/recording-settings', { cookie: viewerCookie })).status, 403);
  assert.equal((await api('/live/mavic3t/index.m3u8', { cookie: viewerCookie })).status, 404);
  assert.equal((await api('/api/access-link', { cookie: viewerCookie })).status, 403);

  const replaced = await api('/api/access-link', {
    method: 'POST',
    body: JSON.stringify({}),
    authenticated: true,
  });
  const secondLink = await replaced.json();
  assert.notEqual(secondLink.token, firstLink.token);
  const revokedSession = await api('/api/session', { cookie: viewerCookie });
  assert.equal(revokedSession.status, 200);
  assert.deepEqual(await revokedSession.json(), { authenticated: false });
  assert.equal((await api('/api/viewer-link-login', {
    method: 'POST',
    body: JSON.stringify({ token: firstLink.token }),
  })).status, 401);

  const revoked = await api('/api/access-link', { method: 'DELETE', authenticated: true });
  assert.equal(revoked.status, 204);
  assert.equal((await api('/api/viewer-link-login', {
    method: 'POST',
    body: JSON.stringify({ token: secondLink.token }),
  })).status, 401);
});

test('QR por drone restringe o convidado à transmissão selecionada', async () => {
  await signIn();
  const generated = await api('/api/access-link?dronePath=drone-2', {
    method: 'POST',
    body: JSON.stringify({ dronePath: 'drone-2', droneName: 'Drone 2' }),
    authenticated: true,
  });
  assert.equal(generated.status, 200);
  const share = await generated.json();
  assert.equal(share.dronePath, 'drone-2');

  const login = await api('/api/viewer-link-login', {
    method: 'POST',
    body: JSON.stringify({ token: share.token }),
  });
  assert.equal(login.status, 200);
  const viewerCookie = login.headers.get('set-cookie').split(';')[0];
  const session = await api('/api/session', { cookie: viewerCookie });
  assert.equal((await session.json()).dronePath, 'drone-2');
  assert.equal((await api('/live/mavic3t/index.m3u8', { cookie: viewerCookie })).status, 403);
  assert.equal((await api('/live/drone-2/index.m3u8', { cookie: viewerCookie })).status, 200);
});

test('contabiliza espectadores assistindo por drone somente para administrador', async () => {
  await signIn();
  assert.equal((await api('/api/viewer-stats')).status, 401);
  assert.equal((await api('/api/viewer-stats', { authenticated: true })).status, 200);
  const initial = await (await api('/api/viewer-stats', { authenticated: true })).json();
  assert.equal(typeof initial.total, 'number');
  assert.equal(typeof initial.byDrone, 'object');

  const generated = await api('/api/access-link?dronePath=drone-2', {
    method: 'POST',
    body: JSON.stringify({ dronePath: 'drone-2', droneName: 'Drone 2' }),
    authenticated: true,
  });
  const share = await generated.json();
  const first = await api('/api/viewer-link-login', {
    method: 'POST',
    body: JSON.stringify({ token: share.token }),
  });
  const firstCookie = first.headers.get('set-cookie').split(';')[0];
  const second = await api('/api/viewer-link-login', {
    method: 'POST',
    body: JSON.stringify({ token: share.token }),
  });
  assert.equal(second.status, 200);

  const stats = await (await api('/api/viewer-stats', { authenticated: true })).json();
  assert.equal(stats.byDrone['drone-2'], 2);
  assert.ok(stats.total >= 2);

  await api('/api/logout', { method: 'POST', cookie: firstCookie });
  const afterLogout = await (await api('/api/viewer-stats', { authenticated: true })).json();
  assert.equal(afterLogout.byDrone['drone-2'], 1);
});

test('gerencia usuários locais, altera senha e revoga acesso ao excluir', async () => {
  const list = await api('/api/admin-users', { authenticated: true });
  assert.equal(list.status, 200);
  const initial = await list.json();
  assert.equal(initial.users.length, 1);
  assert.equal(initial.users[0].username, 'unit-test');
  assert.equal(initial.users[0].isSelf, true);

  const created = await api('/api/admin-users', {
    method: 'POST',
    authenticated: true,
    body: JSON.stringify({ username: 'analista-1', password: 'first-password-valid' }),
  });
  assert.equal(created.status, 200);
  const duplicate = await api('/api/admin-users', {
    method: 'POST',
    authenticated: true,
    body: JSON.stringify({ username: 'analista-1', password: 'first-password-valid' }),
  });
  assert.equal(duplicate.status, 409);
  const db = new DatabaseSync(dbFile, { readOnly: true });
  assert.equal(db.prepare('SELECT username FROM vigia_admins ORDER BY id').all().map((row) => row.username).join(','), 'analista-1,unit-test');
  db.close();

  const login = await api('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'analista-1', password: 'first-password-valid' }),
  });
  assert.equal(login.status, 200);
  const analystCookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await api('/api/admin-users', { cookie: analystCookie })).status, 200);

  const wrongCurrent = await api('/api/change-password', {
    method: 'POST',
    cookie: analystCookie,
    body: JSON.stringify({ currentPassword: 'wrong', password: 'second-password-valid' }),
  });
  assert.equal(wrongCurrent.status, 401);

  const changed = await api('/api/change-password', {
    method: 'POST',
    cookie: analystCookie,
    body: JSON.stringify({ currentPassword: 'first-password-valid', password: 'second-password-valid' }),
  });
  assert.equal(changed.status, 200);
  assert.equal((await api('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'analista-1', password: 'first-password-valid' }),
  })).status, 401);
  const relogin = await api('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'analista-1', password: 'second-password-valid' }),
  });
  assert.equal(relogin.status, 200);
  const reloginCookie = relogin.headers.get('set-cookie').split(';')[0];

  const selfDelete = await api('/api/admin-users?userId=unit-test', {
    method: 'DELETE',
    authenticated: true,
  });
  assert.equal(selfDelete.status, 400);

  const deleted = await api('/api/admin-users?userId=analista-1', {
    method: 'DELETE',
    authenticated: true,
  });
  assert.equal(deleted.status, 204);
  assert.equal((await api('/api/admin-users', { cookie: reloginCookie })).status, 401);
  assert.deepEqual((await (await api('/api/admin-users', { authenticated: true })).json()).users.map((u) => u.username), ['unit-test']);
});

test('persiste usuários, links, sessões e espectadores no SQLite após reiniciar', async () => {
  const created = await api('/api/admin-users', {
    method: 'POST',
    authenticated: true,
    body: JSON.stringify({ username: 'persist-1', password: 'persist-password-1' }),
  });
  assert.equal(created.status, 200);

  const link = await api('/api/access-link?dronePath=drone-2', { authenticated: true });
  assert.equal(link.status, 200);
  const { token } = await link.json();
  assert.ok(token);

  const viewerLogin = await api('/api/viewer-link-login', {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
  assert.equal(viewerLogin.status, 200);
  const viewerCookie = viewerLogin.headers.get('set-cookie').split(';')[0];

  const adminCookie = cookie;
  await stopServer();
  await startServer();

  assert.equal((await api('/api/session', { cookie: adminCookie })).status, 200);
  assert.equal((await api('/api/session', { cookie: viewerCookie })).status, 200);
  const stats = await (await api('/api/viewer-stats', { authenticated: true })).json();
  assert.ok((stats.byDrone['drone-2'] || 0) >= 1);
  const persistedLink = await (await api('/api/access-link?dronePath=drone-2', { authenticated: true })).json();
  assert.equal(persistedLink.token, token);
  const persistedUsers = await (await api('/api/admin-users', { authenticated: true })).json();
  assert.ok(persistedUsers.users.some((user) => user.username === 'persist-1'));
  assert.equal((await api('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'persist-1', password: 'persist-password-1' }),
  })).status, 200);
});

test('identifica streams e drones para gerar QR por drone e persiste no SQLite', async () => {
  const initial = await (await api('/api/streams', { authenticated: true })).json();
  assert.ok(Array.isArray(initial.streams));

  const created = await api('/api/streams', {
    method: 'POST',
    authenticated: true,
    body: JSON.stringify({ path: 'drone-7', name: 'Drone 7' }),
  });
  assert.equal(created.status, 200);

  const link = await api('/api/access-link?dronePath=drone-7', {
    method: 'POST',
    authenticated: true,
    body: JSON.stringify({ dronePath: 'drone-7', droneName: 'Drone 7' }),
  });
  assert.equal(link.status, 200);
  const share = await link.json();
  assert.equal(share.dronePath, 'drone-7');
  assert.equal(share.droneName, 'Drone 7');
  assert.ok(share.token);

  const autoStream = await api('/api/access-link?dronePath=drone-8', {
    method: 'POST',
    authenticated: true,
    body: JSON.stringify({ dronePath: 'drone-8', droneName: 'Drone 8' }),
  });
  assert.equal(autoStream.status, 200);

  await stopServer();
  await startServer();

  const streams = await (await api('/api/streams', { authenticated: true })).json();
  assert.ok(streams.streams.some((stream) => stream.path === 'drone-7' && stream.name === 'Drone 7'));
  assert.ok(streams.streams.some((stream) => stream.path === 'drone-8' && stream.name === 'Drone 8'));
  const persistedShare = await (await api('/api/access-link?dronePath=drone-7', { authenticated: true })).json();
  assert.equal(persistedShare.token, share.token);
  assert.equal(persistedShare.droneName, 'Drone 7');

  const removed = await api('/api/streams?dronePath=drone-8', { method: 'DELETE', authenticated: true });
  assert.equal(removed.status, 204);
  const afterDelete = await (await api('/api/streams', { authenticated: true })).json();
  assert.equal(afterDelete.streams.some((stream) => stream.path === 'drone-8'), false);
});

test('não cria drone padrão no QR quando nenhuma transmissão está ativa', async () => {
  const freshDb = join(tmpdir(), 'vigia-empty-test.db');
  await rm(freshDb, { force: true });
  await rm(`${freshDb}-wal`, { force: true });
  await rm(`${freshDb}-shm`, { force: true });
  const savedOrigin = origin;
  const savedCookie = cookie;
  try {
    await startServer(undefined, freshDb);
    await signIn();
    const streams = await (await api('/api/streams', { authenticated: true })).json();
    assert.deepEqual(streams.streams, []);
  } finally {
    await stopServer();
    origin = savedOrigin;
    cookie = savedCookie;
    await rm(freshDb, { force: true });
    await rm(`${freshDb}-wal`, { force: true });
    await rm(`${freshDb}-shm`, { force: true });
  }
});
