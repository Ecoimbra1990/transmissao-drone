import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { after, before, test } from 'node:test';

let serverProcess;
let origin;
let cookie;
let hlsServer;
let hlsOrigin;
const streamTicketSecret = 'test-stream-ticket-secret-with-at-least-32-characters';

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

before(async () => {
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
    response.writeHead(404).end();
  });
  hlsServer.listen(0, '127.0.0.1');
  await once(hlsServer, 'listening');
  hlsOrigin = `http://127.0.0.1:${hlsServer.address().port}`;

  const port = await getFreePort();
  origin = `http://127.0.0.1:${port}`;
  serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      DASHBOARD_USER: 'unit-test',
      DASHBOARD_PASSWORD: 'a-test-password-long-enough',
      DJI_RTMP_TOKEN: 'test-rtmp-token',
      MTX_VIEWER_USER: 'test-viewer',
      MTX_VIEWER_PASSWORD: 'test-viewer-password',
      MTX_HLS_ORIGIN: hlsOrigin,
      STREAM_TICKET_SECRET: streamTicketSecret,
      MEDIA_CONTROL_ENABLED: 'true',
      MEDIAMTX_EXECUTABLE: `${process.cwd()}\\missing-mediamtx.exe`,
      PUBLIC_BASE_URL: '',
      RECORDINGS_DIR: `${process.cwd()}\\test-recordings`,
    },
    stdio: 'ignore',
  });

  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await fetch(`${origin}/api/session`);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error('Servidor de teste não iniciou.');
});

test('rota de QR /watch entrega o app e arquivos ausentes continuam 404', async () => {
  const watchPage = await api('/watch');
  assert.equal(watchPage.status, 200);
  assert.match(watchPage.headers.get('content-type'), /text\/html/);
  assert.match(await watchPage.text(), /id="app"/);

  const missingAsset = await api('/assets/missing-file.js');
  assert.equal(missingAsset.status, 404);
});

after(async () => {
  if (serverProcess && serverProcess.exitCode === null) {
    const exited = once(serverProcess, 'exit');
    serverProcess.kill('SIGTERM');
    await exited;
  }
  if (hlsServer) {
    const closed = once(hlsServer, 'close');
    hlsServer.close();
    await closed;
  }
});

test('protege o painel, autentica e encerra a sessão', async () => {
  const homepage = await api('/');
  assert.equal(homepage.status, 200);
  assert.match(await homepage.text(), /Vigia/);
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

  assert.equal((await api('/api/media/status', { authenticated: true })).status, 200);
  assert.equal((await api('/api/media/start', { method: 'POST' })).status, 401);
  const logout = await api('/api/logout', { method: 'POST', authenticated: true });
  assert.equal(logout.status, 204);
  cookie = '';
  assert.equal((await api('/api/media/status')).status, 401);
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
  assert.equal(firstLink.baseUrl, null);

  const viewerLogin = await api('/api/viewer-link-login', {
    method: 'POST',
    body: JSON.stringify({ token: firstLink.token }),
  });
  assert.equal(viewerLogin.status, 200);
  const viewerCookie = viewerLogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await api('/api/media/status', { cookie: viewerCookie })).status, 403);
  assert.equal((await api('/api/recordings', { cookie: viewerCookie })).status, 403);
  assert.equal((await api('/live/mavic3t/index.m3u8', { cookie: viewerCookie })).status, 404);
  assert.equal((await api('/api/access-link', { cookie: viewerCookie })).status, 403);

  const replaced = await api('/api/access-link', {
    method: 'POST',
    body: JSON.stringify({}),
    authenticated: true,
  });
  const secondLink = await replaced.json();
  assert.notEqual(secondLink.token, firstLink.token);
  assert.equal((await api('/api/session', { cookie: viewerCookie })).status, 401);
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
