import Hls from 'hls.js/dist/hls.light.mjs';
import L from 'leaflet';
import QRCode from 'qrcode';
import { supabase, supabaseEnabled, supabasePublishableKey, supabaseUrl } from './supabase.js';
import 'leaflet/dist/leaflet.css';
import './style.css';

const app = document.querySelector('#app');
const viewerSessionKey = 'vigia-viewer-session';
let map;
let marker;
let hls;
let telemetryTimer;
let recordingTimer;
let videoRetryTimer;
let clockTimer;
let authTimer;

app.innerHTML = `
  <main class="login-screen" id="login-screen">
    <section class="login-card">
      <a class="brand brand-login" href="#" aria-label="Vigia">
        <span class="brand-mark">V</span><span>VIGIA<span class="brand-dot">.</span></span>
      </a>
      <p class="eyebrow">CENTRO DE OPERAÇÕES</p>
      <h1>Acesso da unidade</h1>
      <p class="muted">Entre como administrador. Convidados acessam diretamente pelo QR code da transmissão.</p>
      <p class="form-error" id="share-error" role="alert"></p>
      <form id="login-form">
        <label for="username">E-mail / usuário</label>
        <input id="username" name="username" autocomplete="username" required />
        <label for="password">Senha</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required />
        <p class="form-error" id="login-error" role="alert"></p>
        <button class="button button-primary login-button" type="submit">Entrar no painel <span>→</span></button>
      </form>
      <p class="login-foot">Acesso de convidados limitado ao vídeo ao vivo.</p>
    </section>
    <aside class="login-aside">
      <div class="radar radar-one"></div><div class="radar radar-two"></div>
      <div class="aside-copy"><span class="live-dot"></span> CONEXÃO OPERACIONAL
        <h2>Visão aérea.<br />Decisão em tempo real.</h2>
        <p>Vídeo ao vivo, mapa e gravações da missão em um único painel.</p>
      </div>
      <span class="aside-coordinate">MAVIC 3T&nbsp; / &nbsp;RTMP</span>
    </aside>
  </main>

  <div class="dashboard hidden" id="dashboard">
    <aside class="sidebar">
      <a class="brand" href="#" aria-label="Vigia">
        <span class="brand-mark">V</span><span>VIGIA<span class="brand-dot">.</span></span>
      </a>
      <div class="unit-label">UNIDADE OPERACIONAL</div>
      <div class="unit-card"><span class="unit-icon">⌖</span><div><strong>Comando da unidade</strong><small>Operador autorizado</small></div></div>
      <nav class="navigation" aria-label="Navegação principal">
        <a class="nav-link active" href="#visao"><span>◫</span> Visão geral</a>
        <a class="nav-link" href="#gravacoes"><span>▣</span> Gravações <span class="nav-count" id="recording-count">0</span></a>
      </nav>
      <div class="sidebar-bottom">
        <div class="drone-card"><div class="drone-top"><span class="live-dot" id="connection-dot"></span><span id="connection-label">AGUARDANDO SINAL</span></div>
          <strong>DJI Mavic 3T</strong><small>Transmissão RTMP</small></div>
        <button class="logout-button" id="logout-button"><span>↪</span> Encerrar sessão</button>
      </div>
    </aside>

    <main class="main-content" id="visao">
      <header class="viewer-toolbar hidden" id="viewer-toolbar">
        <a class="brand" href="#" aria-label="Vigia"><span class="brand-mark">V</span><span>VIGIA<span class="brand-dot">.</span></span></a>
        <span class="viewer-access-label">CONVIDADO · SOMENTE AO VIVO</span>
        <button class="logout-button" id="viewer-logout-button">Encerrar sessão</button>
      </header>
      <header class="topbar">
        <div><p class="eyebrow">MONITORAMENTO DE MISSÃO</p><h1>Painel de operações</h1></div>
        <div class="topbar-meta"><span class="secure-label"><span>◆</span> SESSÃO SEGURA</span><span class="current-time" id="current-time"></span></div>
      </header>

      <section class="status-strip">
        <div class="status-item"><span class="status-icon">◉</span><div><small>DISPOSITIVO</small><strong>DJI Mavic 3T</strong></div></div>
        <div class="status-item"><span class="status-icon">↗</span><div><small>PROTOCOLO</small><strong>RTMP / HLS</strong></div></div>
        <div class="status-item"><span class="status-icon">⌖</span><div><small>POSIÇÃO</small><strong id="position-status">Sem telemetria</strong></div></div>
        <div class="status-live"><span class="live-dot" id="live-dot"></span><span id="live-label">AGUARDANDO TRANSMISSÃO</span></div>
      </section>

      <section class="panel share-link-panel hidden" id="admin-access">
        <div class="share-link-copy">
          <span class="eyebrow">ACESSO DE CONVIDADOS</span>
          <h2>QR code da transmissão</h2>
          <p>Compartilhe o QR code. Ao abrir o link, o convidado entra diretamente no vídeo ao vivo, sem senha.</p>
        </div>
        <div class="share-controls">
          <div class="qr-frame">
            <canvas class="hidden" id="share-qr" width="240" height="240" aria-label="QR code de acesso à transmissão"></canvas>
            <span class="qr-empty" id="qr-empty">Nenhum link liberado</span>
          </div>
          <div class="share-details">
            <span class="share-state" id="share-state">Crie um QR code para esta transmissão.</span>
            <code class="share-link hidden" id="share-link"></code>
            <div class="share-actions">
              <button class="button button-primary" id="generate-link-button" type="button">Gerar QR code</button>
              <button class="button button-secondary hidden" id="copy-link-button" type="button">Copiar link</button>
              <button class="button button-secondary hidden" id="download-qr-button" type="button">Baixar QR</button>
              <button class="button button-secondary hidden" id="revoke-link-button" type="button">Revogar</button>
            </div>
            <p class="share-feedback" id="share-feedback" role="status"></p>
          </div>
        </div>
      </section>

      <section class="workspace-grid">
        <article class="panel video-panel">
          <div class="panel-heading"><div><span class="eyebrow">CÂMERA AÉREA</span><h2>Transmissão ao vivo</h2></div><span class="camera-badge">MAVIC 3T</span></div>
          <div class="video-frame" id="video-frame">
            <video id="live-video" controls autoplay muted playsinline></video>
            <div class="video-placeholder" id="video-placeholder"><div class="signal-icon">◉</div><strong>Aguardando transmissão</strong><span>O vídeo aparecerá aqui quando o DJI Cloud Service conectar.</span></div>
            <span class="video-live-tag" id="video-live-tag"><i></i> AO VIVO</span>
          </div>
          <div class="video-footer"><span><i class="tiny-dot"></i> Origem RTMP</span><span id="stream-info">HLS pronto para reprodução</span></div>
        </article>

        <article class="panel map-panel">
          <div class="panel-heading"><div><span class="eyebrow">LOCALIZAÇÃO</span><h2>Mapa da missão</h2></div><span class="map-icon">⌖</span></div>
          <div class="map-wrap"><div id="mission-map" aria-label="Mapa da posição do drone"></div><div class="map-empty" id="map-empty"><span>⌖</span><strong>Aguardando telemetria</strong><small>A posição aparecerá quando os dados do DJI Cloud Service forem integrados.</small></div></div>
          <div class="map-footer"><span>DJI Mavic 3T</span><span id="coordinates">Coordenadas indisponíveis</span></div>
        </article>
      </section>

      <section class="panel recordings-panel" id="gravacoes">
        <div class="panel-heading recordings-heading"><div><span class="eyebrow">ARQUIVO DA MISSÃO</span><h2>Gravações recentes</h2></div><span class="recording-note"><span class="record-icon">●</span> Gravação automática habilitada</span></div>
        <div class="recordings-list" id="recordings-list"><div class="empty-recordings">As gravações serão listadas aqui quando houver transmissões.</div></div>
      </section>
      <footer class="page-footer"><span>VIGIA <span class="brand-dot">.</span> &nbsp;PAINEL DE OPERAÇÕES</span><span>Transmissão e posição são serviços independentes.</span></footer>
    </main>
  </div>
`;

const loginScreen = document.querySelector('#login-screen');
const dashboard = document.querySelector('#dashboard');
const loginForm = document.querySelector('#login-form');
const loginError = document.querySelector('#login-error');
const video = document.querySelector('#live-video');
const placeholder = document.querySelector('#video-placeholder');
const mapEmpty = document.querySelector('#map-empty');

async function request(path, options = {}) {
  if (supabaseEnabled) return requestSupabase(path, options);
  const response = await fetch(path, {
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Não foi possível concluir a solicitação.');
  return response.status === 204 ? null : response.json();
}

async function requestSupabase(path, options = {}) {
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : undefined;

  if (path === '/api/login' && method === 'POST') {
    const { error } = await supabase.auth.signInWithPassword({
      email: body.username,
      password: body.password,
    });
    if (error) throw new Error('E-mail ou senha incorretos.');
    try {
      return await requestSupabase('/api/session');
    } catch (error) {
      await supabase.auth.signOut();
      throw error;
    }
  }

  if (path === '/api/logout' && method === 'POST') {
    const viewerSession = sessionStorage.getItem(viewerSessionKey);
    if (viewerSession) {
      await fetch(`${supabaseUrl}/functions/v1/vigia-api${path}`, {
        method,
        headers: { apikey: supabasePublishableKey, 'x-viewer-session': viewerSession },
      });
    }
    sessionStorage.removeItem(viewerSessionKey);
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
    return null;
  }

  const headers = {
    apikey: supabasePublishableKey,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(options.headers || {}),
  };
  const { data: { session } } = await supabase.auth.getSession();
  if (session?.access_token) headers.Authorization = `Bearer ${session.access_token}`;
  const viewerSession = sessionStorage.getItem(viewerSessionKey);
  if (viewerSession) headers['x-viewer-session'] = viewerSession;

  const response = await fetch(`${supabaseUrl}/functions/v1/vigia-api${path}`, {
    ...options,
    headers,
  });
  const result = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result?.error || 'Não foi possível concluir a solicitação.');

  if (path === '/api/viewer-link-login' && result?.viewerSession) {
    sessionStorage.setItem(viewerSessionKey, result.viewerSession);
  }
  return result;
}

function showDashboard(role) {
  if (role !== 'admin' && role !== 'viewer') {
    showLogin();
    return;
  }
  loginScreen.classList.add('hidden');
  dashboard.classList.remove('hidden');
  dashboard.classList.toggle('viewer-mode', role === 'viewer');
  document.querySelector('#viewer-toolbar').classList.toggle('hidden', role !== 'viewer');
  document.querySelector('#admin-access').classList.toggle('hidden', role !== 'admin');
  setTime();
  if (clockTimer) clearInterval(clockTimer);
  clockTimer = setInterval(setTime, 30_000);
  if (telemetryTimer) clearInterval(telemetryTimer);
  if (recordingTimer) clearInterval(recordingTimer);
  if (authTimer) clearInterval(authTimer);
  if (role === 'admin') {
    initializeMap();
    loadStatus();
    telemetryTimer = setInterval(loadStatus, 5000);
    loadRecordings();
    recordingTimer = setInterval(loadRecordings, 30_000);
    loadAccessLink();
  }
  authTimer = setInterval(checkSession, 30_000);
  startVideo();
}

function showLogin() {
  if (telemetryTimer) clearInterval(telemetryTimer);
  if (recordingTimer) clearInterval(recordingTimer);
  if (videoRetryTimer) clearTimeout(videoRetryTimer);
  if (clockTimer) clearInterval(clockTimer);
  if (authTimer) clearInterval(authTimer);
  if (hls) hls.destroy();
  hls = null;
  dashboard.classList.add('hidden');
  dashboard.classList.remove('viewer-mode');
  loginScreen.classList.remove('hidden');
}

async function checkSession() {
  try {
    await request('/api/session');
  } catch {
    showLogin();
  }
}

function setTime() {
  document.querySelector('#current-time').textContent = new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date());
}

function initializeMap() {
  if (map) {
    map.invalidateSize();
    return;
  }
  map = L.map('mission-map', { zoomControl: true }).setView([0, 0], 2);
  const coordinateGrid = L.GridLayer.extend({
    createTile() {
      const tile = document.createElement('div');
      tile.className = 'coordinate-grid-tile';
      return tile;
    },
  });
  new coordinateGrid({ tileSize: 256 }).addTo(map);
}

function startVideo() {
  if (supabaseEnabled) {
    placeholder.querySelector('span').textContent = 'O servidor MediaMTX ainda precisa ser conectado ao painel.';
    document.querySelector('#stream-info').textContent = 'Servidor de mídia não configurado';
    return;
  }
  const streamUrl = '/live/mavic3t/index.m3u8';
  if (Hls.isSupported()) {
    hls = new Hls({ lowLatencyMode: true });
    hls.loadSource(streamUrl);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      placeholder.classList.add('hidden');
      document.querySelector('#video-live-tag').classList.add('visible');
      document.querySelector('#live-label').textContent = 'TRANSMISSÃO DISPONÍVEL';
      document.querySelector('#connection-label').textContent = 'SINAL DISPONÍVEL';
      document.querySelector('#connection-dot').classList.add('connected');
      document.querySelector('#live-dot').classList.add('connected');
    });
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (data.fatal) {
        placeholder.classList.remove('hidden');
        document.querySelector('#video-live-tag').classList.remove('visible');
        document.querySelector('#live-label').textContent = 'AGUARDANDO TRANSMISSÃO';
        document.querySelector('#connection-label').textContent = 'AGUARDANDO SINAL';
        document.querySelector('#connection-dot').classList.remove('connected');
        document.querySelector('#live-dot').classList.remove('connected');
        hls.stopLoad();
        if (videoRetryTimer) clearTimeout(videoRetryTimer);
        videoRetryTimer = setTimeout(() => hls?.startLoad(), 5000);
      }
    });
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = streamUrl;
    video.addEventListener('loadedmetadata', () => placeholder.classList.add('hidden'), { once: true });
  }
}

async function loadStatus() {
  try {
    const { position } = await request('/api/status');
    if (!position) {
      mapEmpty.classList.remove('hidden');
      document.querySelector('#position-status').textContent = 'Sem telemetria';
      document.querySelector('#coordinates').textContent = 'Coordenadas indisponíveis';
      return;
    }
    const point = [position.latitude, position.longitude];
    if (!marker) {
      marker = L.circleMarker(point, { radius: 8, color: '#c4f25c', weight: 3, fillColor: '#c4f25c', fillOpacity: 0.75 }).addTo(map);
      map.setView(point, 15);
    } else {
      marker.setLatLng(point);
    }
    mapEmpty.classList.add('hidden');
    document.querySelector('#position-status').textContent = `${position.latitude.toFixed(5)}, ${position.longitude.toFixed(5)}`;
    document.querySelector('#coordinates').textContent = `${position.latitude.toFixed(5)}° / ${position.longitude.toFixed(5)}°`;
  } catch (error) {
    if (error.message.includes('sessão')) showLogin();
  }
}

async function loadRecordings() {
  if (supabaseEnabled) {
    document.querySelector('#recordings-list').innerHTML = '<div class="empty-recordings">As gravações dependem do servidor MediaMTX, ainda não conectado ao Pages.</div>';
    return;
  }
  try {
    const { recordings } = await request('/api/recordings');
    const list = document.querySelector('#recordings-list');
    document.querySelector('#recording-count').textContent = recordings.length;
    if (!recordings.length) {
      list.innerHTML = '<div class="empty-recordings">As gravações serão listadas aqui quando houver transmissões.</div>';
      return;
    }
    list.innerHTML = recordings.map((item) => `
      <div class="recording-row">
        <span class="recording-file">▣</span>
        <div class="recording-details"><strong>${escapeHtml(item.name)}</strong><small>${formatBytes(item.size)} · ${new Date(item.modifiedAt).toLocaleString('pt-BR')}</small></div>
        <a class="download-link" href="${item.url}" download>Baixar <span>↓</span></a>
      </div>`).join('');
  } catch {
    document.querySelector('#recordings-list').innerHTML = '<div class="empty-recordings">Não foi possível carregar as gravações.</div>';
  }
}

async function loadAccessLink() {
  try {
    const share = await request('/api/access-link');
    await displayAccessLink(share);
  } catch (error) {
    if (error.message.includes('sessão')) showLogin();
    else document.querySelector('#share-feedback').textContent = error.message;
  }
}

let activeShareUrl;

async function displayAccessLink({ token, baseUrl }) {
  const qrCanvas = document.querySelector('#share-qr');
  const hasLink = Boolean(token);
  qrCanvas.classList.toggle('hidden', !hasLink);
  document.querySelector('#qr-empty').classList.toggle('hidden', hasLink);
  document.querySelector('#share-link').classList.toggle('hidden', !hasLink);
  document.querySelector('#copy-link-button').classList.toggle('hidden', !hasLink);
  document.querySelector('#download-qr-button').classList.toggle('hidden', !hasLink);
  document.querySelector('#revoke-link-button').classList.toggle('hidden', !hasLink);
  document.querySelector('#generate-link-button').textContent = hasLink ? 'Gerar novo QR code' : 'Gerar QR code';
  document.querySelector('#share-state').textContent = hasLink
    ? 'Link ativo até ser revogado ou substituído.'
    : 'Crie um QR code para esta transmissão.';
  activeShareUrl = null;
  if (!hasLink) return;

  const shareUrl = new URL(baseUrl || window.location.origin);
  shareUrl.hash = `watch=${token}`;
  activeShareUrl = shareUrl.toString();
  document.querySelector('#share-link').textContent = activeShareUrl;
  await QRCode.toCanvas(qrCanvas, activeShareUrl, {
    width: 240,
    margin: 2,
    color: { dark: '#101714', light: '#ffffff' },
  });
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  loginError.textContent = '';
  const formData = new FormData(loginForm);
  const button = loginForm.querySelector('button');
  button.disabled = true;
  try {
    const { role } = await request('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: formData.get('username'), password: formData.get('password') }),
    });
    loginForm.reset();
    showDashboard(role);
  } catch (error) {
    loginError.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

async function logout() {
  await request('/api/logout', { method: 'POST' }).catch(() => {});
  showLogin();
}

document.querySelector('#logout-button').addEventListener('click', logout);
document.querySelector('#viewer-logout-button').addEventListener('click', logout);

document.querySelector('#generate-link-button').addEventListener('click', async () => {
  const feedback = document.querySelector('#share-feedback');
  feedback.textContent = '';
  try {
    const share = await request('/api/access-link', { method: 'POST', body: JSON.stringify({}) });
    await displayAccessLink(share);
    feedback.textContent = 'QR code criado. O link anterior, se havia, foi invalidado.';
  } catch (error) {
    feedback.textContent = error.message;
  }
});

document.querySelector('#revoke-link-button').addEventListener('click', async () => {
  const feedback = document.querySelector('#share-feedback');
  feedback.textContent = '';
  try {
    await request('/api/access-link', { method: 'DELETE' });
    await displayAccessLink({ token: null });
    feedback.textContent = 'Link revogado e sessões de convidados encerradas.';
  } catch (error) {
    feedback.textContent = error.message;
  }
});

document.querySelector('#copy-link-button').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(activeShareUrl);
    document.querySelector('#share-feedback').textContent = 'Link copiado.';
  } catch {
    document.querySelector('#share-feedback').textContent = 'Não foi possível copiar. Selecione o link manualmente.';
  }
});

document.querySelector('#download-qr-button').addEventListener('click', () => {
  const link = document.createElement('a');
  link.download = 'vigia-transmissao.png';
  link.href = document.querySelector('#share-qr').toDataURL('image/png');
  link.click();
});

document.querySelectorAll('.nav-link').forEach((link) => {
  link.addEventListener('click', () => {
    document.querySelectorAll('.nav-link').forEach((item) => item.classList.remove('active'));
    link.classList.add('active');
  });
});

async function initializeAccess() {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const shareToken = fragment.get('watch');
  if (shareToken) {
    history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    try {
      const { role } = await request('/api/viewer-link-login', {
        method: 'POST',
        body: JSON.stringify({ token: shareToken }),
      });
      showDashboard(role);
      return;
    } catch (error) {
      document.querySelector('#share-error').textContent = error.message;
      return;
    }
  }
  request('/api/session').then(({ role }) => showDashboard(role)).catch(() => {});
}

initializeAccess();
