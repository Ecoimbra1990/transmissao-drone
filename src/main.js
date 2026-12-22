import Hls from 'hls.js/dist/hls.light.mjs';
import QRCode from 'qrcode';
import {
  localPanel,
  mediaGatewayUrl,
  supabase,
  supabaseEnabled,
  supabasePublishableKey,
  supabaseUrl,
  whatsappPhone,
} from './supabase.js';
import './style.css';

const app = document.querySelector('#app');
const viewerSessionKey = 'vigia-viewer-session';
const dronesStorageKey = 'vigia-drone-list';
const screenCountStorageKey = 'vigia-screen-count';
const fullscreenAllStorageKey = 'vigia-fullscreen-all';
const defaultDrones = [{ path: 'mavic3t', name: 'DJI Mavic 3T' }];
let droneList = loadDrones();
let activeViewerDrone = null;
let dashboardRole = null;
const hlsPlayers = new Map();
let screenCount = loadScreenCount();
let fullscreenAll = loadFullscreenAll();
let fullscreenAllActive = false;
let liveStreams = [];
let liveStreamKeys = '';
let liveStreamTimer;
let mediaTimer;
let recordingTimer;
let clockTimer;
let authTimer;
let viewerStatsTimer;
let viewerTotal = 0;
const supportsNativeHls = (() => {
  const video = document.createElement('video');
  return Boolean(video.canPlayType('application/vnd.apple.mpegurl') || video.canPlayType('audio/mpegurl'));
})();

app.innerHTML = `
  <main class="viewer-entry hidden" id="viewer-entry" aria-live="polite">
    <section class="viewer-entry-card">
      <span class="live-dot"></span>
      <div class="brand brand-entry"><span class="brand-mark">CR</span><span>COPPM RPAS<span class="brand-dot">.</span></span></div>
      <h1 id="viewer-entry-title">Abrindo transmissão</h1>
      <p id="viewer-entry-message">Validando o acesso...</p>
    </section>
  </main>

  <main class="login-screen" id="login-screen">
    <section class="login-card">
      <a class="brand brand-login" href="#" aria-label="COPPM RPAS">
        <span class="brand-mark">CR</span><span>COPPM RPAS<span class="brand-dot">.</span></span>
      </a>
      <p class="eyebrow">CENTRO DE INTELIGÊNCIA - COPPM</p>
      <p class="sub-identity">Comando de Operações Policiais Militares</p>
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
        <p>Transmissões ao vivo de múltiplos drones em um único painel.</p>
      </div>
      <span class="aside-coordinate">CENTRO DE INTELIGÊNCIA&nbsp; / &nbsp;COPPM</span>
    </aside>
  </main>

  <div class="dashboard hidden" id="dashboard">
    <aside class="sidebar">
      <a class="brand" href="#" aria-label="COPPM RPAS">
        <span class="brand-mark">CR</span><span>COPPM RPAS<span class="brand-dot">.</span></span>
      </a>
      <div class="unit-label">CENTRO DE INTELIGÊNCIA - COPPM</div>
      <div class="unit-card"><span class="unit-icon">◆</span><div><strong>Comando de Operações Policiais Militares</strong><small>Operador autorizado</small></div></div>
      <nav class="navigation" aria-label="Navegação principal">
        <a class="nav-link active" href="#visao"><span>▣</span> Visão geral</a>
        <a class="nav-link" href="#gravacoes"><span>▤</span> Gravações <span class="nav-count" id="recording-count">0</span></a>
        <a class="nav-link" href="#usuarios"><span>♙</span> Usuários</a>
      </nav>
      <div class="sidebar-bottom">
        <div class="drone-card"><div class="drone-top"><span class="live-dot" id="connection-dot"></span><span id="connection-label">AGUARDANDO SINAL</span></div>
          <strong>Operação multitela</strong><small>Transmissões RTMP</small></div>
        <button class="logout-button" id="logout-button"><span>←</span> Encerrar sessão</button>
      </div>
    </aside>

    <main class="main-content" id="visao">
      <header class="viewer-toolbar hidden" id="viewer-toolbar">
        <a class="brand" href="#" aria-label="COPPM RPAS"><span class="brand-mark">CR</span><span>COPPM RPAS<span class="brand-dot">.</span></span></a>
        <span class="viewer-access-label">CONVIDADO → SOMENTE AO VIVO</span>
        <button class="logout-button" id="viewer-logout-button">Encerrar sessão</button>
      </header>
      <header class="topbar">
        <div><p class="eyebrow">CENTRO DE INTELIGÊNCIA - COPPM</p><h1>Painel de operações</h1></div>
        <div class="topbar-meta"><span class="secure-label"><span>◆</span> SESSÃO SEGURA</span><span class="current-time" id="current-time"></span></div>
      </header>

      <section class="status-strip">
        <div class="status-item"><span class="status-icon">▣</span><div><small>TRANSMISSÕES ATIVAS</small><strong id="drone-count">0</strong></div></div>
        <div class="status-item"><span class="status-icon">♙</span><div><small>ESPECTADORES ASSISTINDO</small><strong id="viewer-count">0</strong></div></div>
        <div class="status-item"><span class="status-icon">▤</span><div><small>PROTOCOLO</small><strong>RTMP / HLS</strong></div></div>
        <div class="status-item"><span class="status-icon">◫</span><div><small>VISUALIZAÇÃO</small><strong>Multitela</strong></div></div>
        <div class="status-live"><span class="live-dot" id="live-dot"></span><span id="live-label">AGUARDANDO TRANSMISSÃO</span></div>
      </section>

      <section class="panel media-control-panel hidden" id="media-control" data-section="visao">
        <div>
          <span class="eyebrow">SERVIDOR LOCAL</span>
          <h2>MediaMTX</h2>
          <p id="media-status">Verificando portas...</p>
        </div>
        <div class="media-control-actions">
          <button class="button button-primary" id="start-media-button" type="button">Testar portas e iniciar</button>
          <button class="button button-secondary" id="stop-media-button" type="button">Parar servidor</button>
        </div>
        <p class="media-feedback" id="media-feedback" role="status"></p>
      </section>

      <section class="panel share-link-panel hidden" id="admin-access" data-section="visao">
        <div class="share-link-copy">
          <span class="eyebrow">ACESSO DE CONVIDADOS</span>
          <h2>QR code por drone</h2>
          <p>O convidado recebe acesso somente ao drone selecionado. O envio pelo WhatsApp exige confirmação do operador.</p>
        </div>
        <div class="share-controls">
          <div class="qr-frame">
            <canvas class="hidden" id="share-qr" width="240" height="240" aria-label="QR code de acesso à transmissão"></canvas>
            <span class="qr-empty" id="qr-empty">Nenhum link liberado</span>
          </div>
          <div class="share-details">
            <label class="share-drone-label" for="share-drone-select">Transmissão</label>
            <select id="share-drone-select" class="share-drone-select"></select>
            <span class="share-state" id="share-state">Crie um QR code para esta transmissão.</span>
            <code class="share-link hidden" id="share-link"></code>
            <div class="share-actions">
              <button class="button button-primary" id="generate-link-button" type="button">Gerar QR code</button>
              <button class="button button-secondary hidden" id="copy-link-button" type="button">Copiar link</button>
              <button class="button button-secondary hidden" id="download-qr-button" type="button">Baixar QR</button>
              <button class="button button-secondary hidden" id="whatsapp-link-button" type="button">WhatsApp</button>
              <button class="button button-secondary hidden" id="revoke-link-button" type="button">Revogar</button>
            </div>
            <p class="share-feedback" id="share-feedback" role="status"></p>
          </div>
        </div>
      </section>

      <section class="panel multitela-panel" data-section="visao">
        <div class="panel-heading">
          <div><span class="eyebrow">MONITORAMENTO</span><h2>Multitela de drones</h2></div>
          <div class="multitela-controls">
            <label for="screen-count-select">Telas simultâneas</label>
            <select id="screen-count-select" aria-label="Quantidade de telas simultâneas"></select>
            <label class="fullscreen-all-option" for="fullscreen-all-toggle">
              <input type="checkbox" id="fullscreen-all-toggle" /> Todas na tela cheia
            </label>
            <button class="button button-secondary" id="fullscreen-button" type="button">Tela cheia</button>
            <button class="button button-secondary hidden" id="add-drone-button" type="button">Adicionar drone</button>
          </div>
        </div>
        <div class="drone-grid" id="drone-grid"></div>
        <p class="split-summary" id="split-summary" aria-live="polite"></p>
        <p class="remote-media-notice hidden" id="remote-media-notice">O MediaMTX é iniciado no notebook; esta página recebe o vídeo pelo gateway HTTPS.</p>
      </section>

      <section class="panel recordings-panel" id="gravacoes" data-section="gravacoes">
        <div class="panel-heading recordings-heading"><div><span class="eyebrow">ARQUIVO DA MISSÃO</span><h2>Gravações recentes</h2></div><span class="recording-note"><span class="record-icon">●</span> Sob controle do administrador</span></div>
        <div class="recordings-list" id="recordings-list"><div class="empty-recordings">As gravações serão listadas aqui quando houver transmissões.</div></div>
      </section>

      <section class="panel users-panel hidden" id="usuarios" data-section="usuarios">
        <div class="panel-heading"><div><span class="eyebrow">GESTÃO DE ACESSO</span><h2>Usuários do painel</h2></div></div>
        <div class="users-layout">
          <div class="users-column">
            <h3>Alterar minha senha</h3>
            <form id="change-password-form" class="users-form">
              <label for="current-password">Senha atual</label>
              <input id="current-password" type="password" autocomplete="current-password" required />
              <label for="new-password">Nova senha (mínimo de 12 caracteres)</label>
              <input id="new-password" type="password" autocomplete="new-password" minlength="12" required />
              <label for="confirm-password">Confirmar nova senha</label>
              <input id="confirm-password" type="password" autocomplete="new-password" minlength="12" required />
              <button class="button button-primary" type="submit">Atualizar senha</button>
              <p class="users-feedback" id="password-feedback" role="status"></p>
            </form>
          </div>
          <div class="users-column" id="users-management-column">
            <h3>Administradores cadastrados</h3>
            <form id="create-user-form" class="users-form">
              <label for="create-user-username">Usuário ou e-mail do novo administrador</label>
              <input id="create-user-username" type="text" autocomplete="off" required />
              <label for="create-user-password">Senha inicial (mínimo de 12 caracteres)</label>
              <input id="create-user-password" type="password" autocomplete="new-password" minlength="12" required />
              <button class="button button-primary" type="submit">Adicionar usuário</button>
              <p class="users-feedback" id="create-user-feedback" role="status"></p>
            </form>
            <div class="users-list" id="users-list"></div>
          </div>
        </div>
      </section>
      <footer class="page-footer"><span>COPPM RPAS <span class="brand-dot">.</span> &nbsp;CENTRO DE INTELIGÊNCIA - COPPM</span><span>Comando de Operações Policiais Militares</span></footer>
    </main>
  </div>
`;

const loginScreen = document.querySelector('#login-screen');
const dashboard = document.querySelector('#dashboard');
const loginForm = document.querySelector('#login-form');
const loginError = document.querySelector('#login-error');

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

function loadDrones() {
  try {
    const stored = JSON.parse(localStorage.getItem(dronesStorageKey) || 'null');
    if (Array.isArray(stored)) {
      const valid = stored.filter((drone) => drone
        && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(drone.path)
        && typeof drone.name === 'string'
        && drone.name.trim().length > 0)
        .map((drone) => ({ path: drone.path, name: drone.name.trim().slice(0, 60) }));
      if (valid.length) return valid;
    }
  } catch {
    return defaultDrones.map((drone) => ({ ...drone }));
  }
  return defaultDrones.map((drone) => ({ ...drone }));
}

function loadScreenCount() {
  try {
    const stored = Number.parseInt(localStorage.getItem(screenCountStorageKey) || '1', 10);
    return Number.isInteger(stored) && stored > 0 ? Math.min(stored, 9) : 1;
  } catch {
    return 1;
  }
}

function loadFullscreenAll() {
  try {
    return localStorage.getItem(fullscreenAllStorageKey) === 'true';
  } catch {
    return false;
  }
}

function saveFullscreenAll() {
  try {
    localStorage.setItem(fullscreenAllStorageKey, String(fullscreenAll));
  } catch {
    return;
  }
}

function saveDrones() {
  try {
    localStorage.setItem(dronesStorageKey, JSON.stringify(droneList));
    return true;
  } catch {
    document.querySelector('#media-feedback').textContent = 'Não foi possível salvar a lista de drones neste navegador.';
    return false;
  }
}

async function saveDrone(drone) {
  await request('/api/streams', {
    method: 'POST',
    body: JSON.stringify(drone),
  });
  if (!supabaseEnabled) saveDrones();
}

async function loadLocalDrones() {
  const { streams } = await request('/api/streams');
  droneList = Array.isArray(streams) && streams.length ? streams : defaultDrones.map((drone) => ({ ...drone }));
  saveDrones();
  renderDroneTiles('admin');
  await loadAccessLink();
}

async function loadCloudDrones() {
  const { streams, viewerTotal: total, viewerByDrone } = await request('/api/streams');
  droneList = streams;
  applyViewerCounts(total || 0, viewerByDrone || {});
  renderDroneTiles('admin');
  await loadAccessLink();
}

function currentShareDrone() {
  const selectedPath = document.querySelector('#share-drone-select').value;
  return droneList.find((drone) => drone.path === selectedPath)
    || liveStreams.find((stream) => stream.path === selectedPath)
    || droneList[0]
    || defaultDrones[0];
}

function configuredDrone(path) {
  return droneList.find((drone) => drone.path === path) || { path, name: path };
}

function activeDrones(role) {
  if (supabaseEnabled) {
    return role === 'viewer' && activeViewerDrone ? [activeViewerDrone] : droneList;
  }
  if (role === 'viewer' && activeViewerDrone) {
    return liveStreams.some((stream) => stream.path === activeViewerDrone.path) ? [activeViewerDrone] : [];
  }
  return liveStreams.map((stream) => ({ ...configuredDrone(stream.path), live: true }));
}

function renderDroneTiles(role) {
  const availableDrones = activeDrones(role);
  const screenSelect = document.querySelector('#screen-count-select');
  const fullscreenToggle = document.querySelector('#fullscreen-all-toggle');
  const screenCountLimit = Math.max(1, Math.min(availableDrones.length, 9));
  screenSelect.innerHTML = Array.from({ length: screenCountLimit }, (_, index) => {
    const count = index + 1;
    return `<option value="${count}">${count} ${count === 1 ? 'tela' : 'telas'}</option>`;
  }).join('');
  screenCount = Math.max(1, Math.min(screenCount, screenCountLimit));
  screenSelect.value = String(screenCount);
  screenSelect.disabled = availableDrones.length < 2 || (fullscreenAllActive && fullscreenAll);
  fullscreenToggle.checked = fullscreenAll;
  fullscreenToggle.disabled = availableDrones.length < 2;
  fullscreenToggle.closest('.fullscreen-all-option').classList.toggle('hidden', availableDrones.length < 2);
  const visibleDrones = fullscreenAllActive && fullscreenAll
    ? availableDrones
    : availableDrones.slice(0, screenCount);
  const grid = document.querySelector('#drone-grid');
  document.querySelector('#drone-count').textContent = String(visibleDrones.length);
  document.querySelector('#add-drone-button').classList.toggle('hidden', role !== 'admin');
  document.querySelector('#remote-media-notice').classList.toggle('hidden', localPanel);
  grid.style.setProperty('--split-columns', String(Math.ceil(Math.sqrt(visibleDrones.length)) || 1));
  const summary = document.querySelector('#split-summary');
  if (!visibleDrones.length) {
    summary.textContent = role === 'viewer'
      ? 'Aguardando o operador iniciar esta transmissão.'
      : 'Nenhuma transmissão ativa. Os players aparecem automaticamente quando um drone conectar.';
  } else if (fullscreenAllActive && fullscreenAll) {
    summary.textContent = `Tela cheia com todas as ${visibleDrones.length} transmissões ativas.`;
  } else if (availableDrones.length > visibleDrones.length) {
    summary.textContent = `Exibindo ${visibleDrones.length} de ${availableDrones.length} transmissões ativas.`;
  } else {
    summary.textContent = `${visibleDrones.length} ${visibleDrones.length === 1 ? 'transmissão ativa' : 'transmissões ativas'} na multitela.`;
  }

  grid.innerHTML = visibleDrones.length ? visibleDrones.map((drone) => `
    <article class="drone-tile" data-drone-path="${escapeHtml(drone.path)}">
      <div class="drone-tile-heading">
        <div>
          <span class="eyebrow">RTMP / HLS</span>
          ${role === 'admin'
            ? `<input class="drone-name-input" data-drone-name="${escapeHtml(drone.path)}" value="${escapeHtml(drone.name)}" aria-label="Nome do drone">`
            : `<h3>${escapeHtml(drone.name)}</h3>`}
          <code>/${escapeHtml(drone.path)}</code>
        </div>
        <div class="drone-heading-meta">
          <span class="drone-viewer-count" data-viewer-count title="Espectadores assistindo">♙ 0</span>
          <span class="drone-feed-state" data-feed-state>Aguardando sinal</span>
        </div>
      </div>
      <div class="video-frame drone-video-frame">
        <video class="drone-video" controls autoplay muted playsinline webkit-playsinline preload="metadata" x-webkit-airplay="allow"></video>
        <div class="video-placeholder">
          <div class="signal-icon">?</div><strong>Conectando...</strong>
          <span>Transmissão detectada. Iniciando o player automaticamente.</span>
        </div>
        <span class="video-live-tag"><i></i> AO VIVO</span>
      </div>
      <div class="video-settings">
        <label>Qualidade
          <select data-video-quality="${escapeHtml(drone.path)}" aria-label="Qualidade do vídeo de ${escapeHtml(drone.name)}" disabled>
            <option value="-1">Automática</option>
          </select>
        </label>
        <span class="network-status" data-network-status aria-live="polite">Avaliando rede...</span>
      </div>
      ${role === 'admin' ? `
        <div class="drone-tile-actions">
          <button class="button button-secondary" data-copy-rtmp="${escapeHtml(drone.path)}" type="button">Copiar destino RTMP</button>
          <button class="button button-secondary" data-remove-drone="${escapeHtml(drone.path)}" type="button">Remover</button>
        </div>
        ${!supabaseEnabled ? `
          <div class="drone-recording-control">
            <label><input type="checkbox" data-recording-toggle="${escapeHtml(drone.path)}" disabled><span>Gravar esta transmissão</span></label>
            <small data-recording-state>Verificando configuração...</small>
          </div>` : ''}` : ''}
    </article>`).join('') : `
    <div class="empty-monitor">
      <div class="signal-icon">?</div>
      <strong>${role === 'viewer' ? 'Aguardando transmissão' : 'Nenhuma transmissão ativa'}</strong>
      <span>${role === 'viewer'
        ? 'O vídeo aparecerá automaticamente quando o operador iniciar.'
        : 'Quando o operador conectar o link no controle e publicar no RTMP, o player aparece aqui automaticamente.'}</span>
    </div>`;

  const select = document.querySelector('#share-drone-select');
  const selectedPath = select.value;
  const shareOptions = droneList.map((drone) => ({ path: drone.path, name: drone.name }));
  for (const stream of liveStreams) {
    if (!shareOptions.some((drone) => drone.path === stream.path)) {
      shareOptions.push({ path: stream.path, name: `${configuredDrone(stream.path).name} (stream ativo)` });
    }
  }
  select.innerHTML = shareOptions.map((drone) =>
    `<option value="${escapeHtml(drone.path)}">${escapeHtml(drone.name)}</option>`).join('');
  if (shareOptions.some((drone) => drone.path === selectedPath)) select.value = selectedPath;

  stopVideoPlayers();
  for (const drone of visibleDrones) startDroneVideo(drone);
}

async function loadRecordingSettings() {
  const toggles = [...document.querySelectorAll('[data-recording-toggle]')];
  if (!toggles.length) return;
  try {
    const { settings } = await request('/api/recording-settings');
    for (const toggle of toggles) {
      const enabled = settings[toggle.dataset.recordingToggle] === true;
      toggle.checked = enabled;
      toggle.disabled = false;
      toggle.closest('.drone-recording-control').querySelector('[data-recording-state]').textContent = enabled
        ? 'Ligada — desligar encerra a gravação atual.'
        : 'Desligada — nenhum arquivo novo será criado.';
    }
  } catch (error) {
    for (const toggle of toggles) {
      toggle.disabled = true;
      toggle.closest('.drone-recording-control').querySelector('[data-recording-state]').textContent = error.message;
    }
  }
}

const sectionPanels = Array.from(document.querySelectorAll('[data-section]'));
const navSections = ['visao', 'gravacoes', 'usuarios'];

function panelBaseVisible(panel) {
  if (panel.id === 'media-control') return dashboardRole === 'admin' && localPanel;
  if (panel.id === 'admin-access') return dashboardRole === 'admin';
  return true;
}

function applyHashNavigation() {
  if (dashboardRole !== 'admin') return;
  const requested = decodeURIComponent(window.location.hash.slice(1).split('?')[0]);
  const section = navSections.includes(requested) ? requested : 'visao';
  for (const panel of sectionPanels) {
    panel.classList.toggle('hidden', !panelBaseVisible(panel) || panel.dataset.section !== section);
  }
  document.querySelectorAll('.nav-link').forEach((link) => {
    link.classList.toggle('active', link.getAttribute('href') === `#${section}`);
  });
}

function showDashboard(role, session = {}) {
  if (role !== 'admin' && role !== 'viewer') {
    showLogin();
    return;
  }
  activeViewerDrone = role === 'viewer'
    ? { path: session.dronePath || 'mavic3t', name: session.droneName || 'DJI Mavic 3T' }
    : null;
  dashboardRole = role;
  loginScreen.classList.add('hidden');
  dashboard.classList.remove('hidden');
  dashboard.classList.toggle('viewer-mode', role === 'viewer');
  document.querySelector('#viewer-toolbar').classList.toggle('hidden', role !== 'viewer');
  document.querySelector('#admin-access').classList.toggle('hidden', role !== 'admin');
  document.querySelector('#media-control').classList.toggle('hidden', role !== 'admin' || !localPanel);
  setTime();
  if (clockTimer) clearInterval(clockTimer);
  clockTimer = setInterval(setTime, 30_000);
  if (recordingTimer) clearInterval(recordingTimer);
  if (mediaTimer) clearInterval(mediaTimer);
  if (liveStreamTimer) clearInterval(liveStreamTimer);
  if (authTimer) clearInterval(authTimer);
  if (viewerStatsTimer) clearInterval(viewerStatsTimer);
  renderDroneTiles(role);
  applyHashNavigation();
  if (role === 'admin') {
    if (!supabaseEnabled) loadRecordingSettings();
    loadRecordings();
    recordingTimer = setInterval(loadRecordings, 30_000);
    loadUsers();
    viewerStatsTimer = setInterval(loadViewerStats, 10_000);
    loadViewerStats();
    if (supabaseEnabled) {
      loadCloudDrones().catch((error) => {
        document.querySelector('#share-feedback').textContent = error.message;
      });
    } else {
      loadLocalDrones().catch((error) => {
        document.querySelector('#share-feedback').textContent = error.message;
      });
    }
    if (localPanel) {
      loadMediaStatus();
      loadLiveStreams();
      mediaTimer = setInterval(loadMediaStatus, 5000);
      liveStreamTimer = setInterval(loadLiveStreams, 2000);
    }
  }
  if (role === 'viewer') {
    if (supabaseEnabled) {
      liveStreams = [activeViewerDrone];
      renderDroneTiles(role);
    } else {
      loadLiveStreams();
      liveStreamTimer = setInterval(loadLiveStreams, 2000);
    }
  }
  authTimer = setInterval(checkSession, 30_000);
}

function showLogin() {
  if (mediaTimer) clearInterval(mediaTimer);
  if (recordingTimer) clearInterval(recordingTimer);
  if (clockTimer) clearInterval(clockTimer);
  if (liveStreamTimer) clearInterval(liveStreamTimer);
  if (authTimer) clearInterval(authTimer);
  if (viewerStatsTimer) clearInterval(viewerStatsTimer);
  stopVideoPlayers();
  liveStreams = [];
  liveStreamKeys = '';
  dashboard.classList.add('hidden');
  dashboard.classList.remove('viewer-mode');
  loginScreen.classList.remove('hidden');
}

async function checkSession() {
  try {
    const session = await request('/api/session');
    if (!session.authenticated) showLogin();
  } catch (error) {
    showLogin();
    loginError.textContent = error.message;
  }
}

function setTime() {
  document.querySelector('#current-time').textContent = new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date());
}

function stopVideoPlayers() {
  for (const player of hlsPlayers.values()) {
    clearTimeout(player.retryTimer);
    clearTimeout(player.ticketTimer);
    player.hls?.destroy();
    player.video.pause();
    player.video.removeAttribute('src');
    player.video.load();
  }
  hlsPlayers.clear();
}

async function getCloudStreamUrl(dronePath) {
  if (!mediaGatewayUrl) throw new Error('Configure VITE_MEDIA_GATEWAY_URL no Cloudflare Pages.');
  const { ticket, gatewayUrl } = await request('/api/stream-ticket', {
    method: 'POST',
    body: JSON.stringify({ dronePath }),
  });
  const url = new URL(`/live/${encodeURIComponent(dronePath)}/index.m3u8`, gatewayUrl || mediaGatewayUrl);
  url.searchParams.set('ticket', ticket);
  return url.toString();
}

async function refreshCloudPlayer(drone, player, tile, placeholder) {
  if (player.refreshing) return;
  player.refreshing = true;
  try {
    const streamUrl = await getCloudStreamUrl(drone.path);
    if (!hlsPlayers.has(drone.path)) return;
    if (player.hls) player.hls.loadSource(streamUrl);
    else player.video.src = streamUrl;
    clearTimeout(player.ticketTimer);
    player.ticketTimer = setTimeout(
      () => refreshCloudPlayer(drone, player, tile, placeholder),
      20 * 60_000,
    );
  } catch (error) {
    placeholder.classList.remove('hidden');
    tile.querySelector('[data-feed-state]').textContent = error.message;
    clearTimeout(player.retryTimer);
    player.retryTimer = setTimeout(
      () => refreshCloudPlayer(drone, player, tile, placeholder),
      10_000,
    );
  } finally {
    player.refreshing = false;
  }
}

function startDroneVideo(drone) {
  const tile = [...document.querySelectorAll('.drone-tile')]
    .find((item) => item.dataset.dronePath === drone.path);
  const video = tile?.querySelector('video');
  const placeholder = tile?.querySelector('.video-placeholder');
  if (!tile || !video || !placeholder) return;
  const streamUrl = `/live/${encodeURIComponent(drone.path)}/index.m3u8`;
  const player = { hls: null, video, retryTimer: null, ticketTimer: null, bufferingTimer: null, refreshing: false };
  hlsPlayers.set(drone.path, player);
  const feedState = tile.querySelector('[data-feed-state]');
  const liveTag = tile.querySelector('.video-live-tag');
  const placeholderMessage = placeholder.querySelector('span');
  const qualitySelect = tile.querySelector('[data-video-quality]');
  const networkStatus = tile.querySelector('[data-network-status]');
  const updateNetworkStatus = () => {
    const estimate = player.hls?.bandwidthEstimate;
    if (Number.isFinite(estimate) && estimate > 0) {
      const megabits = estimate / 1_000_000;
      const rating = megabits >= 4 ? 'Boa' : megabits >= 1.5 ? 'Moderada' : 'Limitada';
      networkStatus.textContent = `Rede ${rating} · ${megabits.toFixed(1)} Mbps`;
      networkStatus.dataset.quality = rating.toLowerCase();
      return;
    }
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (connection?.effectiveType || Number.isFinite(connection?.downlink)) {
      const type = connection.effectiveType;
      const rating = Number.isFinite(connection.downlink)
        ? (connection.downlink >= 4 ? 'Boa' : connection.downlink >= 1.5 ? 'Moderada' : 'Limitada')
        : (type === '4g' ? 'Boa' : type === '3g' ? 'Moderada' : 'Limitada');
      const speed = Number.isFinite(connection.downlink) ? ` · ${connection.downlink.toFixed(1)} Mbps` : '';
      networkStatus.textContent = `Rede ${rating}${speed}`;
      networkStatus.dataset.quality = rating.toLowerCase();
      return;
    }
    networkStatus.textContent = navigator.onLine ? 'Rede conectada · sem medição' : 'Sem conexão de rede';
    networkStatus.dataset.quality = navigator.onLine ? 'unknown' : 'poor';
  };
  const populateQualities = (hls) => {
    const levels = hls.levels
      .map((level, index) => ({ index, height: level.height, bitrate: level.bitrate }))
      .filter((level) => level.height > 0)
      .sort((first, second) => second.height - first.height || second.bitrate - first.bitrate);
    qualitySelect.innerHTML = '<option value="-1">Automática</option>';
    for (const level of levels) {
      const option = document.createElement('option');
      option.value = String(level.index);
      option.textContent = `${level.height}p${level.bitrate ? ` · ${Math.round(level.bitrate / 1000)} kbps` : ''}`;
      qualitySelect.append(option);
    }
    qualitySelect.disabled = levels.length < 2;
    if (levels.length < 2) {
      qualitySelect.options[0].textContent = 'Automática · qualidade única';
    }
  };
  qualitySelect.addEventListener('change', () => {
    if (player.hls) player.hls.currentLevel = Number.parseInt(qualitySelect.value, 10);
  });
  updateNetworkStatus();
  const markLive = () => {
    clearTimeout(player.bufferingTimer);
    placeholder.classList.add('hidden');
    liveTag.classList.add('visible');
    feedState.textContent = 'AO VIVO';
    updateLiveSummary();
  };
  const showWaiting = (message) => {
    placeholderMessage.textContent = message;
    placeholder.classList.remove('hidden');
    liveTag.classList.remove('visible');
    feedState.textContent = message;
    updateLiveSummary();
  };
  const scheduleWaiting = (message) => {
    clearTimeout(player.bufferingTimer);
    player.bufferingTimer = setTimeout(() => showWaiting(message), 2500);
  };
  const retryStream = () => {
    if (!hlsPlayers.has(drone.path)) return;
    if (supabaseEnabled) {
      refreshCloudPlayer(drone, player, tile, placeholder);
    } else if (player.hls) {
      player.hls.loadSource(streamUrl);
      player.hls.startLoad();
    } else {
      video.src = streamUrl;
      video.load();
    }
  };
  const scheduleRetry = () => {
    clearTimeout(player.retryTimer);
    player.retryTimer = setTimeout(retryStream, 5000);
  };
  const requestPlayback = () => {
    const playback = video.play();
    playback?.catch((error) => {
      if (error.name === 'NotAllowedError') {
        placeholder.classList.add('hidden');
        liveTag.classList.remove('visible');
        feedState.textContent = 'Pressione reproduzir para iniciar.';
        updateLiveSummary();
        return;
      }
      showWaiting('Não foi possível iniciar o vídeo neste navegador.');
    });
  };
  video.addEventListener('playing', markLive);
  video.addEventListener('playing', updateNetworkStatus);
  video.addEventListener('waiting', () => {
    if (!video.paused && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      networkStatus.textContent = 'Rede oscilando · reconectando';
      networkStatus.dataset.quality = 'poor';
      scheduleWaiting('Reconectando ao fluxo de vídeo...');
    }
  });
  video.addEventListener('loadedmetadata', () => {
    if (!player.hls) requestPlayback();
  });
  video.addEventListener('error', () => {
    if (player.hls) return;
    scheduleWaiting('Aguardando sinal; tentando reconectar...');
    scheduleRetry();
  });
  video.addEventListener('ended', () => {
    if (player.hls) return;
    scheduleWaiting('Transmissão interrompida; tentando reconectar...');
    scheduleRetry();
  });
  if (supportsNativeHls && /iPad|iPhone|iPod|Macintosh/i.test(navigator.platform || navigator.userAgent)) {
    qualitySelect.options[0].textContent = 'Automática — navegador';
    updateNetworkStatus();
    video.setAttribute('playsinline', '');
    if (supabaseEnabled) refreshCloudPlayer(drone, player, tile, placeholder);
    else {
      video.src = streamUrl;
      video.load();
    }
  } else if (Hls.isSupported()) {
    const hls = new Hls({
      lowLatencyMode: true,
      liveSyncDurationCount: 1,
      liveMaxLatencyDurationCount: 3,
      liveDurationInfinity: true,
      backBufferLength: 15,
      maxBufferLength: 6,
      maxLiveSyncPlaybackRate: 1.5,
      manifestLoadingMaxRetry: 20,
      manifestLoadingRetryDelay: 1000,
      levelLoadingRetryDelay: 1000,
      fragLoadingRetryDelay: 1000,
    });
    player.hls = hls;
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      populateQualities(hls);
      requestPlayback();
    });
    hls.on(Hls.Events.FRAG_LOADED, updateNetworkStatus);
    hls.on(Hls.Events.LEVELS_UPDATED, () => populateQualities(hls));
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        hls.recoverMediaError();
        return;
      }
      scheduleWaiting('Reconectando ao fluxo de vídeo...');
      hls.stopLoad();
      scheduleRetry();
    });
    if (supabaseEnabled) refreshCloudPlayer(drone, player, tile, placeholder);
    else hls.loadSource(streamUrl);
  } else if (supportsNativeHls) {
    qualitySelect.options[0].textContent = 'Automática · navegador';
    updateNetworkStatus();
    if (supabaseEnabled) refreshCloudPlayer(drone, player, tile, placeholder);
    else {
      video.src = streamUrl;
      video.load();
    }
  } else {
    qualitySelect.options[0].textContent = 'Indisponível neste navegador';
    showWaiting('Este navegador não oferece suporte à reprodução HLS.');
  }
}

function applyViewerCounts(total, byDrone) {
  viewerTotal = Number.isFinite(total) ? total : 0;
  const viewerCountEl = document.querySelector('#viewer-count');
  if (viewerCountEl) viewerCountEl.textContent = String(viewerTotal);
  for (const badge of document.querySelectorAll('.drone-tile [data-viewer-count]')) {
    const tile = badge.closest('.drone-tile');
    const path = tile?.dataset.dronePath;
    const count = byDrone && typeof byDrone[path] === 'number' ? byDrone[path] : 0;
    badge.textContent = `♙ ${count}`;
  }
}

function updateLiveSummary() {
  const liveCount = [...document.querySelectorAll('.drone-tile [data-feed-state]')]
    .filter((state) => state.textContent === 'AO VIVO').length;
  document.querySelector('#live-label').textContent = liveCount
    ? `${liveCount} TRANSMISSÃO${liveCount === 1 ? '' : 'ÕES'} AO VIVO`
    : 'AGUARDANDO TRANSMISSÃO';
  document.querySelector('#live-dot').classList.toggle('connected', liveCount > 0);
  document.querySelector('#connection-label').textContent = liveCount ? `${liveCount} SINAL${liveCount === 1 ? '' : 'IS'} ATIVO${liveCount === 1 ? '' : 'S'}` : 'AGUARDANDO SINAL';
  document.querySelector('#connection-dot').classList.toggle('connected', liveCount > 0);
}

async function loadMediaStatus() {
  const statusText = document.querySelector('#media-status');
  try {
    const { controlEnabled, running, ports } = await request('/api/media/status');
    if (!controlEnabled) {
      statusText.textContent = 'MediaMTX é gerenciado pelo Docker Compose neste modo.';
      document.querySelector('#start-media-button').disabled = true;
      document.querySelector('#stop-media-button').disabled = true;
      return;
    }
    document.querySelector('#start-media-button').disabled = false;
    document.querySelector('#stop-media-button').disabled = false;
    const blockedPorts = ports.filter((item) => !item.available).map((item) => item.port);
    statusText.textContent = running
      ? 'Servidor iniciado. Entrada RTMP TCP 1935 pronta.'
      : blockedPorts.length
        ? `Servidor parado. Portas ocupadas: ${blockedPorts.join(', ')}.`
        : 'Servidor parado. Portas locais 1935, 8888 e 9997 disponíveis.';
  } catch (error) {
    statusText.textContent = error.message;
  }
}

async function loadLiveStreams() {
  if (supabaseEnabled) return;
  try {
    const result = await request('/api/live-streams');
    const streams = Array.isArray(result.streams) ? result.streams : [];
    const nextKeys = JSON.stringify(streams.map((stream) => [stream.path, stream.hasAudio]).sort());
    liveStreams = streams;
    if (nextKeys !== liveStreamKeys) {
      liveStreamKeys = nextKeys;
      renderDroneTiles(dashboardRole);
      if (dashboardRole === 'admin') {
        loadRecordingSettings();
        loadAccessLink().catch(() => {});
      }
    }
    updateLiveSummary();
  } catch {}
}

async function loadViewerStats() {
  if (dashboardRole !== 'admin') return;
  try {
    const stats = await request('/api/viewer-stats');
    applyViewerCounts(stats.total, stats.byDrone);
  } catch {}
}

function renderUsersList(users) {
  const list = document.querySelector('#users-list');
  if (!users.length) {
    list.innerHTML = '<div class="empty-recordings">Nenhum administrador cadastrado.</div>';
    return;
  }
  list.innerHTML = users.map((user) => `
    <div class="user-row">
      <div class="user-details"><strong>${escapeHtml(user.username || user.email || user.id)}</strong><small>${user.isSelf ? 'Sessão atual' : 'Administrador'}</small></div>
      ${user.isSelf ? '' : `<button class="button button-secondary" data-delete-user="${escapeHtml(user.id)}" type="button">Excluir</button>`}
    </div>`).join('');
}

async function loadUsers() {
  if (dashboardRole !== 'admin') return;
  try {
    const { users } = await request('/api/admin-users');
    renderUsersList(users);
  } catch (error) {
    document.querySelector('#create-user-feedback').textContent = error.message;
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
    const drone = currentShareDrone();
    const path = `?dronePath=${encodeURIComponent(drone.path)}`;
    const share = await request(`/api/access-link${path}`);
    await displayAccessLink(share);
  } catch (error) {
    if (error.message.includes('sessão')) showLogin();
    else document.querySelector('#share-feedback').textContent = error.message;
  }
}

let activeShareUrl;

async function displayAccessLink({ token, baseUrl, dronePath, droneName }) {
  const qrCanvas = document.querySelector('#share-qr');
  const hasLink = Boolean(token);
  qrCanvas.classList.toggle('hidden', !hasLink);
  document.querySelector('#qr-empty').classList.toggle('hidden', hasLink);
  document.querySelector('#share-link').classList.toggle('hidden', !hasLink);
  document.querySelector('#copy-link-button').classList.toggle('hidden', !hasLink);
  document.querySelector('#download-qr-button').classList.toggle('hidden', !hasLink);
  document.querySelector('#whatsapp-link-button').classList.toggle('hidden', !hasLink);
  document.querySelector('#revoke-link-button').classList.toggle('hidden', !hasLink);
  document.querySelector('#generate-link-button').textContent = hasLink ? 'Gerar novo QR code' : 'Gerar QR code';
  const selectedDrone = currentShareDrone();
  const identifiedName = droneName || selectedDrone.name;
  const identifiedPath = dronePath || selectedDrone.path;
  document.querySelector('#share-state').textContent = hasLink
    ? `Link de ${identifiedName} (stream ${identifiedPath}) ativo até ser revogado ou substituído.`
    : `Crie um QR code para ${identifiedName} (stream ${identifiedPath}).`;
  activeShareUrl = null;
  if (!hasLink) return;

  const shareUrl = new URL(baseUrl || window.location.origin);
  shareUrl.pathname = '/watch';
  shareUrl.searchParams.set('drone', identifiedPath);
  shareUrl.hash = `watch=${token}`;
  activeShareUrl = shareUrl.toString();
  document.querySelector('#share-link').textContent = activeShareUrl;
  await QRCode.toCanvas(qrCanvas, activeShareUrl, {
    width: 240,
    margin: 2,
    color: { dark: '#101714', light: '#ffffff' },
  });
  if (localPanel && !baseUrl) {
    document.querySelector('#share-feedback').textContent = 'Este QR usa localhost. Configure PUBLIC_BASE_URL com um endereço HTTPS acessível pelos convidados.';
  }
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
    const session = await request('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: formData.get('username'), password: formData.get('password') }),
    });
    loginForm.reset();
    showDashboard(session.role, session);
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
  const drone = currentShareDrone();
  try {
    const path = `/api/access-link?dronePath=${encodeURIComponent(drone.path)}`;
    const share = await request(path, {
      method: 'POST',
      body: JSON.stringify({ dronePath: drone.path, droneName: drone.name }),
    });
    await displayAccessLink(share);
    feedback.textContent = localPanel && !share.baseUrl
      ? 'QR criado, mas usa localhost. Configure PUBLIC_BASE_URL com um endereço HTTPS acessível pelos convidados.'
      : `QR code de ${drone.name} criado.`;
  } catch (error) {
    feedback.textContent = error.message;
  }
});

document.querySelector('#share-drone-select').addEventListener('change', loadAccessLink);

document.querySelector('#screen-count-select').addEventListener('change', (event) => {
  const selectedCount = Number.parseInt(event.target.value, 10);
  if (!Number.isInteger(selectedCount) || selectedCount < 1) return;
  screenCount = selectedCount;
  try {
    localStorage.setItem(screenCountStorageKey, String(screenCount));
  } catch {
    document.querySelector('#split-summary').textContent = 'A quantidade escolhida será mantida apenas nesta sessão.';
  }
  renderDroneTiles(dashboardRole);
});

const gridElement = document.querySelector('#drone-grid');
const fullscreenButton = document.querySelector('#fullscreen-button');
const fullscreenToggle = document.querySelector('#fullscreen-all-toggle');

function availableDroneCount() {
  return activeDrones(dashboardRole).length;
}

function isGridFullscreen() {
  return Boolean(document.fullscreenElement === gridElement || gridElement.classList.contains('grid-fullscreen-fallback'));
}

function updateFullscreenButton() {
  fullscreenButton.textContent = isGridFullscreen() ? 'Sair da tela cheia' : 'Tela cheia';
}

async function toggleGridFullscreen() {
  if (gridElement.classList.contains('grid-fullscreen-fallback')) {
    gridElement.classList.remove('grid-fullscreen-fallback');
    fullscreenAllActive = false;
    renderDroneTiles(dashboardRole);
    updateFullscreenButton();
    return;
  }
  if (document.fullscreenElement) {
    try {
      await document.exitFullscreen();
    } catch {
      document.querySelector('#split-summary').textContent = 'Não foi possível sair da tela cheia neste navegador.';
    }
    return;
  }
  fullscreenAllActive = fullscreenAll && availableDroneCount() > 1;
  if (fullscreenAllActive) renderDroneTiles(dashboardRole);
  const request = gridElement.requestFullscreen || gridElement.webkitRequestFullscreen;
  if (typeof request === 'function') {
    try {
      await request.call(gridElement);
      return;
    } catch {}
  }
  gridElement.classList.add('grid-fullscreen-fallback');
  updateFullscreenButton();
}

fullscreenButton.addEventListener('click', () => {
  void toggleGridFullscreen();
});

fullscreenToggle.addEventListener('change', () => {
  fullscreenAll = fullscreenToggle.checked;
  saveFullscreenAll();
  if (isGridFullscreen()) {
    fullscreenAllActive = fullscreenAll && availableDroneCount() > 1;
    renderDroneTiles(dashboardRole);
  }
});

document.addEventListener('fullscreenchange', () => {
  if (!isGridFullscreen() && fullscreenAllActive) {
    fullscreenAllActive = false;
    renderDroneTiles(dashboardRole);
  }
  updateFullscreenButton();
});

document.querySelector('#revoke-link-button').addEventListener('click', async () => {
  const feedback = document.querySelector('#share-feedback');
  feedback.textContent = '';
  const drone = currentShareDrone();
  try {
    const path = `/api/access-link?dronePath=${encodeURIComponent(drone.path)}`;
    await request(path, { method: 'DELETE' });
    await displayAccessLink({ token: null });
    feedback.textContent = `Link de ${drone.name} revogado.`;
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

document.querySelector('#whatsapp-link-button').addEventListener('click', async () => {
  if (!activeShareUrl) return;
  const drone = currentShareDrone();
  const message = `Acesso à transmissão ${drone.name}: ${activeShareUrl}`;
  if (!whatsappPhone && navigator.share && navigator.canShare) {
    try {
      const blob = await new Promise((resolveBlob) => document.querySelector('#share-qr').toBlob(resolveBlob, 'image/png'));
      if (blob) {
        const file = new File([blob], `vigia-${drone.path}.png`, { type: 'image/png' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: `Transmissão ${drone.name}`, text: message });
          document.querySelector('#share-feedback').textContent = 'Escolha o WhatsApp e confirme o envio no aparelho.';
          return;
        }
      }
    } catch (error) {
      document.querySelector('#share-feedback').textContent = error.name === 'AbortError'
        ? 'Compartilhamento cancelado.'
        : 'Não foi possível abrir o compartilhamento do QR.';
      return;
    }
  }
  const recipient = whatsappPhone ? `/${whatsappPhone}` : '/';
  const url = `https://wa.me${recipient}?text=${encodeURIComponent(message)}`;
  window.open(url, '_blank', 'noopener,noreferrer');
  document.querySelector('#share-feedback').textContent = 'Conversa aberta; confirme o envio no WhatsApp.';
});

document.querySelector('#add-drone-button').addEventListener('click', async () => {
  const nextNumber = droneList.length + 1;
  let path = `drone-${nextNumber}`;
  let suffix = nextNumber;
  while (droneList.some((drone) => drone.path === path)) {
    suffix += 1;
    path = `drone-${suffix}`;
  }
  const drone = { path, name: `Drone ${suffix}` };
  droneList.push(drone);
  try {
    await saveDrone(drone);
  } catch (error) {
    droneList.pop();
    document.querySelector('#share-feedback').textContent = error.message;
    return;
  }
  renderDroneTiles('admin');
  document.querySelector('#share-drone-select').value = path;
  loadAccessLink();
});

document.querySelector('#drone-grid').addEventListener('change', async (event) => {
  const recordingToggle = event.target.closest('[data-recording-toggle]');
  if (recordingToggle) {
    const enabled = recordingToggle.checked;
    const state = recordingToggle.closest('.drone-recording-control').querySelector('[data-recording-state]');
    recordingToggle.disabled = true;
    state.textContent = enabled ? 'Ativando gravação...' : 'Encerrando gravação...';
    try {
      const result = await request('/api/recording-settings', {
        method: 'POST',
        body: JSON.stringify({ dronePath: recordingToggle.dataset.recordingToggle, enabled }),
      });
      recordingToggle.checked = result.enabled;
      state.textContent = result.enabled
        ? 'Ligada — desligar encerra a gravação atual.'
        : 'Desligada — nenhum arquivo novo será criado.';
    } catch (error) {
      recordingToggle.checked = !enabled;
      state.textContent = error.message;
    } finally {
      recordingToggle.disabled = false;
    }
    return;
  }

  const input = event.target.closest('[data-drone-name]');
  if (!input) return;
  const drone = droneList.find((item) => item.path === input.dataset.droneName);
  const name = input.value.trim().slice(0, 60);
  if (!drone || !name) {
    input.value = drone?.name || '';
    return;
  }
  const previousName = drone.name;
  drone.name = name;
  try {
    await saveDrone(drone);
  } catch (error) {
    drone.name = previousName;
    input.value = previousName;
    document.querySelector('#share-feedback').textContent = error.message;
    return;
  }
  const option = [...document.querySelector('#share-drone-select').options].find((item) => item.value === drone.path);
  if (option) option.textContent = name;
});

document.querySelector('#drone-grid').addEventListener('click', async (event) => {
  const removeButton = event.target.closest('[data-remove-drone]');
  if (removeButton) {
    if (droneList.length <= 1) {
      document.querySelector('#media-feedback').textContent = 'Mantenha ao menos um drone configurado.';
      return;
    }
    const removedPath = removeButton.dataset.removeDrone;
    const removed = droneList.find((drone) => drone.path === removedPath);
    try {
      if (supabaseEnabled) {
        await request(`/api/streams?dronePath=${encodeURIComponent(removedPath)}`, { method: 'DELETE' });
      } else {
        await request(`/api/streams?dronePath=${encodeURIComponent(removedPath)}`, { method: 'DELETE' });
      }
    } catch (error) {
      document.querySelector('#share-feedback').textContent = error.message;
      return;
    }
    droneList = droneList.filter((drone) => drone.path !== removedPath);
    if (!supabaseEnabled) saveDrones();
    renderDroneTiles('admin');
    if (removed) document.querySelector('#share-feedback').textContent = `Drone ${removed.name} removido da multitela.`;
    loadAccessLink();
    return;
  }

  const copyButton = event.target.closest('[data-copy-rtmp]');
  if (!copyButton) return;
  try {
    const config = await request('/api/stream-config');
    const url = `rtmp://${config.rtmpHost}:${config.rtmpPort}/${copyButton.dataset.copyRtmp}?token=${config.rtmpToken}`;
    await navigator.clipboard.writeText(url);
    const feedback = document.querySelector(localPanel ? '#media-feedback' : '#share-feedback');
    feedback.textContent = `Destino RTMP copiado para ${copyButton.dataset.copyRtmp}.`;
  } catch (error) {
    document.querySelector(localPanel ? '#media-feedback' : '#share-feedback').textContent = error.message;
  }
});

document.querySelector('#start-media-button').addEventListener('click', async () => {
  const button = document.querySelector('#start-media-button');
  const feedback = document.querySelector('#media-feedback');
  feedback.textContent = '';
  button.disabled = true;
  try {
    await request('/api/media/start', { method: 'POST' });
    feedback.textContent = 'Portas locais verificadas e MediaMTX iniciado.';
    await loadMediaStatus();
  } catch (error) {
    feedback.textContent = error.message;
    await loadMediaStatus();
  } finally {
    button.disabled = false;
  }
});

document.querySelector('#stop-media-button').addEventListener('click', async () => {
  if (!window.confirm('Parar o MediaMTX encerra todas as transmissões. Deseja continuar?')) return;
  try {
    await request('/api/media/stop', { method: 'POST' });
    document.querySelector('#media-feedback').textContent = 'MediaMTX parado.';
    await loadMediaStatus();
  } catch (error) {
    document.querySelector('#media-feedback').textContent = error.message;
  }
});

window.addEventListener('hashchange', applyHashNavigation);
document.querySelectorAll('.nav-link').forEach((link) => {
  link.addEventListener('click', () => {
    if (link.getAttribute('href') === window.location.hash) applyHashNavigation();
  });
});

document.querySelector('#change-password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const feedback = document.querySelector('#password-feedback');
  feedback.textContent = '';
  const currentPassword = document.querySelector('#current-password').value;
  const password = document.querySelector('#new-password').value;
  const confirm = document.querySelector('#confirm-password').value;
  if (password.length < 12) {
    feedback.textContent = 'A senha deve ter pelo menos 12 caracteres.';
    return;
  }
  if (password !== confirm) {
    feedback.textContent = 'As senhas não coincidem.';
    return;
  }
  try {
    await request('/api/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, password }) });
    event.target.reset();
    feedback.textContent = 'Senha atualizada com sucesso.';
  } catch (error) {
    feedback.textContent = error.message;
  }
});

document.querySelector('#create-user-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const feedback = document.querySelector('#create-user-feedback');
  feedback.textContent = '';
  const username = document.querySelector('#create-user-username').value.trim();
  const password = document.querySelector('#create-user-password').value;
  try {
    await request('/api/admin-users', { method: 'POST', body: JSON.stringify({ username, email: username, password }) });
    event.target.reset();
    feedback.textContent = 'Administrador criado com sucesso.';
    await loadUsers();
  } catch (error) {
    feedback.textContent = error.message;
  }
});

document.querySelector('#users-list').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-delete-user]');
  if (!button) return;
  if (!window.confirm('Excluir este administrador e encerrar o acesso dele ao painel?')) return;
  try {
    await request(`/api/admin-users?userId=${encodeURIComponent(button.dataset.deleteUser)}`, { method: 'DELETE' });
    await loadUsers();
  } catch (error) {
    document.querySelector('#create-user-feedback').textContent = error.message;
  }
});

async function initializeAccess() {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const shareToken = fragment.get('watch');
  const isViewerRoute = window.location.pathname.replace(/\/+$/, '') === '/watch';
  if (shareToken || isViewerRoute) {
    const viewerEntry = document.querySelector('#viewer-entry');
    const viewerEntryTitle = document.querySelector('#viewer-entry-title');
    const viewerEntryMessage = document.querySelector('#viewer-entry-message');
    loginScreen.classList.add('hidden');
    viewerEntry.classList.remove('hidden');
    if (!shareToken) {
      viewerEntryTitle.textContent = 'Link de transmissão incompleto';
      viewerEntryMessage.textContent = 'Solicite um novo QR code ao operador.';
      return;
    }
    history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    try {
      const session = await request('/api/viewer-link-login', {
        method: 'POST',
        body: JSON.stringify({ token: shareToken }),
      });
      viewerEntry.classList.add('hidden');
      showDashboard(session.role, session);
      return;
    } catch (error) {
      viewerEntryTitle.textContent = 'Não foi possível abrir a transmissão';
      viewerEntryMessage.textContent = error.message;
      return;
    }
  }
  request('/api/session').then((session) => {
    if (session.authenticated) showDashboard(session.role, session);
    else showLogin();
  }).catch((error) => {
    showLogin();
    loginError.textContent = error.message;
  });
}

initializeAccess();
