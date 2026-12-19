create table public.vigia_admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

create table public.vigia_viewer_links (
  id uuid primary key default gen_random_uuid(),
  created_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create unique index vigia_viewer_links_one_active
  on public.vigia_viewer_links ((true))
  where revoked_at is null;

create table public.vigia_viewer_sessions (
  token_hash text primary key,
  link_id uuid not null references public.vigia_viewer_links (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index vigia_viewer_sessions_expiry
  on public.vigia_viewer_sessions (expires_at);

create table public.vigia_telemetry (
  id bigint generated always as identity primary key,
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  altitude double precision,
  heading double precision check (heading >= 0 and heading < 360),
  recorded_at timestamptz not null,
  received_at timestamptz not null default now()
);

alter table public.vigia_admins enable row level security;
alter table public.vigia_viewer_links enable row level security;
alter table public.vigia_viewer_sessions enable row level security;
alter table public.vigia_telemetry enable row level security;

revoke all on public.vigia_admins from anon, authenticated;
revoke all on public.vigia_viewer_links from anon, authenticated;
revoke all on public.vigia_viewer_sessions from anon, authenticated;
revoke all on public.vigia_telemetry from anon, authenticated;
grant all on public.vigia_admins to service_role;
grant all on public.vigia_viewer_links to service_role;
grant all on public.vigia_viewer_sessions to service_role;
grant all on public.vigia_telemetry to service_role;
grant usage, select on sequence public.vigia_telemetry_id_seq to service_role;

create or replace function public.vigia_replace_viewer_link(p_admin_user_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  new_link_id uuid;
begin
  update public.vigia_viewer_links
  set revoked_at = now()
  where revoked_at is null;

  insert into public.vigia_viewer_links (created_by)
  values (p_admin_user_id)
  returning id into new_link_id;

  return new_link_id;
end;
$$;

create or replace function public.vigia_revoke_viewer_links()
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.vigia_viewer_links
  set revoked_at = now()
  where revoked_at is null;
$$;

revoke all on function public.vigia_replace_viewer_link(uuid) from public, anon, authenticated;
revoke all on function public.vigia_revoke_viewer_links() from public, anon, authenticated;
grant execute on function public.vigia_replace_viewer_link(uuid) to service_role;
grant execute on function public.vigia_revoke_viewer_links() to service_role;
