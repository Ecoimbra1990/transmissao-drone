import { createClient } from 'npm:@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL');
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const publicBaseUrl = Deno.env.get('PUBLIC_BASE_URL') ?? '';
const streamTicketSecret = Deno.env.get('STREAM_TICKET_SECRET') ?? '';
const mediaGatewayUrl = Deno.env.get('MEDIA_GATEWAY_URL') ?? '';
const rtmpPublicHost = Deno.env.get('RTMP_PUBLIC_HOST') ?? '';
const rtmpToken = Deno.env.get('DJI_RTMP_TOKEN') ?? '';
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
const streamTicketLifetimeMs = 30 * 60 * 1000;

if (!supabaseUrl || !serviceRoleKey) {
  throw new Error('Supabase service environment is not configured.');
}

const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-viewer-session',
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

function validDronePath(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(value);
}

async function signStreamTicket(dronePath: string, subject: string, role: 'admin' | 'viewer'): Promise<string> {
  if (!streamTicketSecret || streamTicketSecret.length < 32) {
    throw new Error('STREAM_TICKET_SECRET is not configured.');
  }
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url(new TextEncoder().encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = encodeBase64Url(new TextEncoder().encode(JSON.stringify({
    iss: 'vigia-api',
    aud: 'vigia-media',
    sub: subject,
    role,
    dronePath,
    iat: now,
    exp: now + streamTicketLifetimeMs / 1000,
  })));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(streamTicketSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`;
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
    .select('id, drone_path, drone_name')
    .eq('id', session.link_id)
    .is('revoked_at', null)
    .maybeSingle();
  if (linkError) throw linkError;
  return link ? {
    tokenHash: session.token_hash,
    linkId: session.link_id,
    dronePath: link.drone_path,
    droneName: link.drone_name,
  } : null;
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
      .select('id, drone_path, drone_name')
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
    return respond(200, {
      authenticated: true,
      role: 'viewer',
      viewerSession,
      dronePath: link.drone_path,
      droneName: link.drone_name,
    });
  }

  if (path === '/api/session' && request.method === 'GET') {
    const admin = await adminFromRequest(request);
    if (admin) return respond(200, { authenticated: true, role: 'admin' });
    const viewer = await viewerSessionFromRequest(request);
    return viewer
      ? respond(200, {
        authenticated: true,
        role: 'viewer',
        dronePath: viewer.dronePath,
        droneName: viewer.droneName,
      })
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

  if (path === '/api/viewer-stats' && request.method === 'GET') {
    const admin = await adminFromRequest(request);
    if (!admin) return respond(401, { error: 'Acesso restrito ao administrador.' });
    const nowIso = new Date().toISOString();
    const { data: sessions, error } = await supabase
      .from('vigia_viewer_sessions')
      .select('link_id, expires_at, vigia_viewer_links!inner(drone_path)')
      .gt('expires_at', nowIso);
    if (error) throw error;
    const byDrone: Record<string, number> = {};
    for (const row of sessions || []) {
      const dronePath = (row as any).vigia_viewer_links?.drone_path;
      if (typeof dronePath === 'string') byDrone[dronePath] = (byDrone[dronePath] || 0) + 1;
    }
    const total = Object.values(byDrone).reduce((sum, value) => sum + value, 0);
    return respond(200, { total, byDrone });
  }

  if (path === '/api/admin-users') {
    const admin = await adminFromRequest(request);
    if (!admin) return respond(401, { error: 'Acesso restrito ao administrador.' });
    if (request.method === 'GET') {
      const { data: admins, error } = await supabase
        .from('vigia_admins')
        .select('user_id, created_at')
        .order('created_at', { ascending: true });
      if (error) throw error;
      const users = [];
      for (const row of admins || []) {
        const { data: userData, error: userError } = await supabase.auth.admin.getUserById(row.user_id);
        if (userError) throw userError;
        users.push({
          id: row.user_id,
          email: userData.user?.email || '',
          createdAt: row.created_at,
          isSelf: row.user_id === admin.id,
        });
      }
      return respond(200, { users });
    }
    if (request.method === 'POST') {
      let payload: { email?: unknown; username?: unknown; password?: unknown };
      try { payload = await request.json(); } catch { return respond(400, { error: 'Dados inválidos.' }); }
      const email = typeof (payload?.email ?? payload?.username) === 'string' ? String(payload?.email ?? payload?.username).trim().toLowerCase() : '';
      const password = typeof payload?.password === 'string' ? payload.password : '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        return respond(400, { error: 'E-mail inválido.' });
      }
      if (password.length < 12 || password.length > 128) {
        return respond(400, { error: 'A senha deve ter pelo menos 12 caracteres.' });
      }
      const { data: created, error: createError } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
      });
      if (createError) return respond(400, { error: createError.message || 'Não foi possível criar o usuário.' });
      const { error: insertError } = await supabase
        .from('vigia_admins')
        .upsert({ user_id: created.user.id }, { onConflict: 'user_id' });
      if (insertError) throw insertError;
      return respond(200, { user: { id: created.user.id, email, isSelf: false } });
    }
    if (request.method === 'DELETE') {
      const userId = new URL(request.url).searchParams.get('userId');
      if (!userId || !/^[0-9a-f-]{36}$/i.test(userId)) return respond(400, { error: 'Usuário inválido.' });
      if (userId === admin.id) return respond(400, { error: 'Você não pode excluir o próprio acesso.' });
      const { error: deleteAdminError } = await supabase.from('vigia_admins').delete().eq('user_id', userId);
      if (deleteAdminError) throw deleteAdminError;
      const { error: deleteUserError } = await supabase.auth.admin.deleteUser(userId);
      if (deleteUserError) throw deleteUserError;
      return respond(204);
    }
    return respond(405, { error: 'Método não permitido.' });
  }

  if (path === '/api/change-password' && request.method === 'POST') {
    const admin = await adminFromRequest(request);
    if (!admin) return respond(401, { error: 'Acesso restrito ao administrador.' });
    let payload: { currentPassword?: unknown; password?: unknown };
    try { payload = await request.json(); } catch { return respond(400, { error: 'Dados inválidos.' }); }
    const currentPassword = typeof payload?.currentPassword === 'string' ? payload.currentPassword : '';
    const password = typeof payload?.password === 'string' ? payload.password : '';
    if (currentPassword && admin.email) {
      const { error: verifyError } = await supabase.auth.signInWithPassword({ email: admin.email, password: currentPassword });
      if (verifyError) return respond(401, { error: 'Senha atual incorreta.' });
    }
    if (password.length < 12 || password.length > 128) {
      return respond(400, { error: 'A nova senha deve ter entre 12 e 128 caracteres.' });
    }
    const { error } = await supabase.auth.admin.updateUserById(admin.id, { password });
    if (error) throw error;
    return respond(200, { ok: true });
  }

  if (path === '/api/streams') {
    const admin = await adminFromRequest(request);
    if (!admin) return respond(401, { error: 'Apenas o administrador pode gerenciar os drones.' });
    if (request.method === 'GET') {
      const { data: streams, error } = await supabase
        .from('vigia_streams')
        .select('path, name')
        .order('created_at', { ascending: true });
      if (error) throw error;
      const { data: sessions, error: sessionsError } = await supabase
        .from('vigia_viewer_sessions')
        .select('link_id, expires_at, vigia_viewer_links!inner(drone_path)')
        .gt('expires_at', new Date().toISOString());
      if (sessionsError) throw sessionsError;
      const byDrone: Record<string, number> = {};
      for (const row of sessions || []) {
        const dronePath = (row as any).vigia_viewer_links?.drone_path;
        if (typeof dronePath === 'string') byDrone[dronePath] = (byDrone[dronePath] || 0) + 1;
      }
      return respond(200, {
        streams: (streams || []).map((stream: any) => ({ ...stream, viewerCount: byDrone[stream.path] || 0 })),
        viewerTotal: Object.values(byDrone).reduce((sum, value) => sum + value, 0),
      });
    }
    if (request.method === 'POST') {
      let payload: { path?: unknown; name?: unknown };
      try {
        payload = await request.json();
      } catch {
        return respond(400, { error: 'Identificação do drone inválida.' });
      }
      if (!validDronePath(payload?.path) || typeof payload.name !== 'string'
        || !payload.name.trim() || payload.name.trim().length > 60) {
        return respond(400, { error: 'Identificação do drone inválida.' });
      }
      const { data: stream, error } = await supabase
        .from('vigia_streams')
        .upsert({ path: payload.path, name: payload.name.trim() })
        .select('path, name')
        .single();
      if (error) throw error;
      return respond(200, { stream });
    }
    if (request.method === 'DELETE') {
      const dronePath = new URL(request.url).searchParams.get('dronePath');
      if (!validDronePath(dronePath)) return respond(400, { error: 'Identificador de drone inválido.' });
      const { error: revokeError } = await supabase.rpc('vigia_revoke_viewer_link_for_drone', {
        p_drone_path: dronePath,
      });
      if (revokeError) throw revokeError;
      const { error } = await supabase.from('vigia_streams').delete().eq('path', dronePath);
      if (error) throw error;
      return respond(204);
    }
    return respond(405, { error: 'Método não permitido.' });
  }

  if (path === '/api/stream-config' && request.method === 'GET') {
    if (!await adminFromRequest(request)) return respond(401, { error: 'Acesso restrito ao administrador.' });
    if (!/^[a-z0-9.-]+$/i.test(rtmpPublicHost) || !rtmpToken) {
      return respond(503, { error: 'RTMP_PUBLIC_HOST e DJI_RTMP_TOKEN precisam ser configurados no Supabase.' });
    }
    return respond(200, { rtmpHost: rtmpPublicHost, rtmpPort: 1935, rtmpToken });
  }

  if (path === '/api/stream-ticket' && request.method === 'POST') {
    let payload: { dronePath?: unknown };
    try {
      payload = await request.json();
    } catch {
      return respond(400, { error: 'Transmissão inválida.' });
    }
    if (!validDronePath(payload?.dronePath)) return respond(400, { error: 'Identificador de drone inválido.' });
    const { data: stream, error: streamError } = await supabase
      .from('vigia_streams')
      .select('path')
      .eq('path', payload.dronePath)
      .maybeSingle();
    if (streamError) throw streamError;
    if (!stream) return respond(404, { error: 'Transmissão não encontrada.' });

    const admin = await adminFromRequest(request);
    const viewer = admin ? null : await viewerSessionFromRequest(request);
    if (!admin && (!viewer || viewer.dronePath !== payload.dronePath)) {
      return respond(403, { error: 'Esta sessão não tem acesso a essa transmissão.' });
    }
    let gatewayUrl: string;
    try {
      const parsedGatewayUrl = new URL(mediaGatewayUrl);
      if (parsedGatewayUrl.protocol !== 'https:' || parsedGatewayUrl.username || parsedGatewayUrl.password
        || parsedGatewayUrl.pathname !== '/' || parsedGatewayUrl.search || parsedGatewayUrl.hash) {
        return respond(503, { error: 'MEDIA_GATEWAY_URL deve ser uma origem HTTPS válida.' });
      }
      gatewayUrl = parsedGatewayUrl.origin;
    } catch {
      return respond(503, { error: 'MEDIA_GATEWAY_URL deve ser uma origem HTTPS válida.' });
    }
    const ticket = await signStreamTicket(
      payload.dronePath,
      admin?.id || viewer!.linkId,
      admin ? 'admin' : 'viewer',
    );
    return respond(200, {
      ticket,
      expiresAt: new Date(Date.now() + streamTicketLifetimeMs).toISOString(),
      gatewayUrl,
    });
  }

  if (path === '/api/access-link') {
    const admin = await adminFromRequest(request);
    if (!admin) return respond(401, { error: 'Apenas o administrador pode gerenciar o link.' });
    const url = new URL(request.url);
    const dronePath = url.searchParams.get('dronePath') || 'mavic3t';
    if (!validDronePath(dronePath)) return respond(400, { error: 'Identificador de drone inválido.' });
    if (request.method === 'GET') {
      const { data: link, error } = await supabase.from('vigia_viewer_links')
        .select('id, drone_path, drone_name')
        .eq('drone_path', dronePath)
        .is('revoked_at', null)
        .maybeSingle();
      if (error) throw error;
      return respond(200, {
        token: link ? await signLinkId(link.id) : null,
        baseUrl: baseUrl(),
        dronePath,
        droneName: link?.drone_name || dronePath,
      });
    }
    if (request.method === 'POST') {
      let payload: { dronePath?: unknown; droneName?: unknown };
      try {
        payload = await request.json();
      } catch {
        return respond(400, { error: 'Identificação do drone inválida.' });
      }
      const requestedPath = payload?.dronePath || dronePath;
      const requestedName = typeof payload?.droneName === 'string' ? payload.droneName.trim() : requestedPath;
      if (!validDronePath(requestedPath) || typeof requestedName !== 'string'
        || !requestedName || requestedName.length > 60) {
        return respond(400, { error: 'Identificação do drone inválida.' });
      }
      const { data: stream, error: streamError } = await supabase
        .from('vigia_streams')
        .select('path')
        .eq('path', requestedPath)
        .maybeSingle();
      if (streamError) throw streamError;
      if (!stream) return respond(404, { error: 'Drone não cadastrado.' });
      const { data: linkId, error } = await supabase.rpc('vigia_replace_viewer_link_for_drone', {
        p_admin_user_id: admin.id,
        p_drone_path: requestedPath,
        p_drone_name: requestedName,
      });
      if (error) throw error;
      return respond(200, {
        token: await signLinkId(linkId),
        baseUrl: baseUrl(),
        dronePath: requestedPath,
        droneName: requestedName,
      });
    }
    if (request.method === 'DELETE') {
      const { error } = await supabase.rpc(
        url.searchParams.has('dronePath')
          ? 'vigia_revoke_viewer_link_for_drone'
          : 'vigia_revoke_viewer_links',
        url.searchParams.has('dronePath') ? { p_drone_path: dronePath } : {},
      );
      if (error) throw error;
      return respond(204);
    }
    return respond(405, { error: 'Método não permitido.' });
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
