import { createClient } from 'npm:@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL');
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const telemetryToken = Deno.env.get('DJI_TELEMETRY_TOKEN') ?? '';
const publicBaseUrl = Deno.env.get('PUBLIC_BASE_URL') ?? '';
const sessionLifetimeMs = 8 * 60 * 60 * 1000;

if (!supabaseUrl || !serviceRoleKey) {
  throw new Error('Supabase service environment is not configured.');
}

const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-viewer-session, x-telemetry-token',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Cache-Control': 'no-store',
};

function respond(status: number, body?: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function baseUrl(): string | null {
  if (!publicBaseUrl) return null;
  const parsed = new URL(publicBaseUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)
    || parsed.username || parsed.password
    || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('PUBLIC_BASE_URL must contain only an origin.');
  }
  return parsed.origin;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function signLinkId(linkId: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(serviceRoleKey!),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(linkId));
  return `${linkId}.${encodeBase64Url(new Uint8Array(signature))}`;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

async function validLinkToken(token: unknown): Promise<string | null> {
  if (typeof token !== 'string' || token.length > 128) return null;
  const [linkId, signature, extra] = token.split('.');
  if (extra !== undefined || !/^[0-9a-f-]{36}$/i.test(linkId) || !signature) return null;
  try {
    const expected = await signLinkId(linkId);
    const expectedSignature = decodeBase64Url(expected.split('.')[1]);
    const suppliedSignature = decodeBase64Url(signature);
    return equalBytes(expectedSignature, suppliedSignature) ? linkId : null;
  } catch {
    return null;
  }
}

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomToken(): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function adminFromRequest(request: Request) {
  const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
  if (!bearer) return null;
  const { data: { user }, error: authError } = await supabase.auth.getUser(bearer);
  if (authError || !user) return null;
  const { data, error } = await supabase
    .from('vigia_admins')
    .select('user_id')
    .eq('user_id', user.id)
    .maybeSingle();
  if (error) throw error;
  return data ? user : null;
}

async function viewerSessionFromRequest(request: Request) {
  const token = request.headers.get('x-viewer-session');
  if (!token || token.length > 512) return null;
  const { data: session, error } = await supabase
    .from('vigia_viewer_sessions')
    .select('token_hash, link_id, expires_at')
    .eq('token_hash', await hashToken(token))
    .maybeSingle();
  if (error) throw error;
  if (!session || Date.parse(session.expires_at) <= Date.now()) return null;
  const { data: link, error: linkError } = await supabase
    .from('vigia_viewer_links')
    .select('id')
    .eq('id', session.link_id)
    .is('revoked_at', null)
    .maybeSingle();
  if (linkError) throw linkError;
  return link ? { tokenHash: session.token_hash, linkId: session.link_id } : null;
}

function routePath(request: Request): string {
  const path = new URL(request.url).pathname;
  const apiIndex = path.indexOf('/api/');
  return apiIndex >= 0 ? path.slice(apiIndex) : '/';
}

async function handle(request: Request): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
  const path = routePath(request);

  if (path === '/api/viewer-link-login' && request.method === 'POST') {
    let payload: { token?: unknown };
    try {
      payload = await request.json();
    } catch {
      return respond(400, { error: 'Link inválido.' });
    }
    const linkId = await validLinkToken(payload?.token);
    if (!linkId) return respond(401, { error: 'Link inválido, revogado ou transmissão sem acesso liberado.' });
    const { data: link, error } = await supabase
      .from('vigia_viewer_links')
      .select('id')
      .eq('id', linkId)
      .is('revoked_at', null)
      .maybeSingle();
    if (error) throw error;
    if (!link) return respond(401, { error: 'Link inválido, revogado ou transmissão sem acesso liberado.' });

    const viewerSession = randomToken();
    const { error: insertError } = await supabase.from('vigia_viewer_sessions').insert({
      token_hash: await hashToken(viewerSession),
      link_id: link.id,
      expires_at: new Date(Date.now() + sessionLifetimeMs).toISOString(),
    });
    if (insertError) throw insertError;
    return respond(200, { authenticated: true, role: 'viewer', viewerSession });
  }

  if (path === '/api/session' && request.method === 'GET') {
    const admin = await adminFromRequest(request);
    if (admin) return respond(200, { authenticated: true, role: 'admin' });
    const viewer = await viewerSessionFromRequest(request);
    return viewer
      ? respond(200, { authenticated: true, role: 'viewer' })
      : respond(401, { error: 'Sessão encerrada.' });
  }

  if (path === '/api/logout' && request.method === 'POST') {
    const token = request.headers.get('x-viewer-session');
    if (token) {
      const { error } = await supabase.from('vigia_viewer_sessions')
        .delete().eq('token_hash', await hashToken(token));
      if (error) throw error;
    }
    return respond(204);
  }

  if (path === '/api/access-link') {
    const admin = await adminFromRequest(request);
    if (!admin) return respond(401, { error: 'Apenas o administrador pode gerenciar o link.' });
    if (request.method === 'GET') {
      const { data: link, error } = await supabase.from('vigia_viewer_links')
        .select('id').is('revoked_at', null).maybeSingle();
      if (error) throw error;
      return respond(200, { token: link ? await signLinkId(link.id) : null, baseUrl: baseUrl() });
    }
    if (request.method === 'POST') {
      const { data: linkId, error } = await supabase.rpc('vigia_replace_viewer_link', {
        p_admin_user_id: admin.id,
      });
      if (error) throw error;
      return respond(200, { token: await signLinkId(linkId), baseUrl: baseUrl() });
    }
    if (request.method === 'DELETE') {
      const { error } = await supabase.rpc('vigia_revoke_viewer_links');
      if (error) throw error;
      return respond(204);
    }
    return respond(405, { error: 'Método não permitido.' });
  }

  if (path === '/api/status' && request.method === 'GET') {
    if (!await adminFromRequest(request)) return respond(403, { error: 'Acesso restrito ao administrador.' });
    const { data, error } = await supabase.from('vigia_telemetry')
      .select('latitude, longitude, altitude, heading, recorded_at')
      .order('received_at', { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    const fresh = data && Date.now() - Date.parse(data.recorded_at) <= 60_000 ? data : null;
    return respond(200, {
      position: fresh && {
        latitude: fresh.latitude,
        longitude: fresh.longitude,
        ...(fresh.altitude === null ? {} : { altitude: fresh.altitude }),
        ...(fresh.heading === null ? {} : { heading: fresh.heading }),
        timestamp: fresh.recorded_at,
      },
    });
  }

  if (path === '/api/telemetry' && request.method === 'POST') {
    const suppliedToken = request.headers.get('x-telemetry-token') ?? '';
    if (!telemetryToken || suppliedToken !== telemetryToken) {
      return respond(401, { error: 'Token de telemetria inválido.' });
    }
    let position: Record<string, unknown>;
    try {
      position = await request.json();
    } catch {
      return respond(400, { error: 'Payload de telemetria inválido.' });
    }
    const { latitude, longitude, altitude, heading, timestamp } = position;
    if (typeof latitude !== 'number' || latitude < -90 || latitude > 90
      || typeof longitude !== 'number' || longitude < -180 || longitude > 180
      || (altitude !== undefined && typeof altitude !== 'number')
      || (heading !== undefined && (typeof heading !== 'number' || heading < 0 || heading >= 360))
      || (timestamp !== undefined && (typeof timestamp !== 'string'
        || !Number.isFinite(Date.parse(timestamp))
        || Math.abs(Date.now() - Date.parse(timestamp)) > 60_000))) {
      return respond(400, { error: 'Coordenadas ou horário de telemetria inválidos.' });
    }
    const { error } = await supabase.from('vigia_telemetry').insert({
      latitude,
      longitude,
      ...(altitude === undefined ? {} : { altitude }),
      ...(heading === undefined ? {} : { heading }),
      recorded_at: timestamp ?? new Date().toISOString(),
    });
    if (error) throw error;
    return respond(200, { received: true });
  }

  if (path === '/api/recordings') {
    return respond(503, { error: 'As gravações dependem do servidor MediaMTX, ainda não conectado ao Pages.' });
  }

  return respond(404, { error: 'Rota não encontrada.' });
}

Deno.serve((request) => handle(request).catch((error) => {
  console.error('Vigia API error:', error);
  return respond(500, { error: 'Erro interno do backend.' });
}));
