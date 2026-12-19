alter table public.vigia_viewer_links
  add column if not exists drone_path text not null default 'mavic3t',
  add column if not exists drone_name text not null default 'DJI Mavic 3T';

drop index if exists public.vigia_viewer_links_one_active;
create unique index if not exists vigia_viewer_links_one_active_per_drone
  on public.vigia_viewer_links (drone_path)
  where revoked_at is null;

create table if not exists public.vigia_streams (
  path text primary key check (path ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
  name text not null check (length(trim(name)) between 1 and 60),
  created_at timestamptz not null default now()
);

insert into public.vigia_streams (path, name)
values ('mavic3t', 'DJI Mavic 3T')
on conflict (path) do nothing;

alter table public.vigia_streams enable row level security;
revoke all on public.vigia_streams from anon, authenticated;
grant all on public.vigia_streams to service_role;

create or replace function public.vigia_replace_viewer_link_for_drone(
  p_admin_user_id uuid,
  p_drone_path text,
  p_drone_name text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  new_link_id uuid;
begin
  if p_drone_path !~ '^[a-z0-9][a-z0-9_-]{0,31}$'
    or length(trim(p_drone_name)) not between 1 and 60 then
    raise exception 'Invalid drone identity.';
  end if;

  update public.vigia_viewer_links
  set revoked_at = now()
  where drone_path = p_drone_path and revoked_at is null;

  insert into public.vigia_viewer_links (created_by, drone_path, drone_name)
  values (p_admin_user_id, p_drone_path, trim(p_drone_name))
  returning id into new_link_id;

  return new_link_id;
end;
$$;

create or replace function public.vigia_revoke_viewer_link_for_drone(p_drone_path text)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.vigia_viewer_links
  set revoked_at = now()
  where drone_path = p_drone_path and revoked_at is null;
$$;

revoke all on function public.vigia_replace_viewer_link_for_drone(uuid, text, text) from public, anon, authenticated;
revoke all on function public.vigia_revoke_viewer_link_for_drone(text) from public, anon, authenticated;
grant execute on function public.vigia_replace_viewer_link_for_drone(uuid, text, text) to service_role;
grant execute on function public.vigia_revoke_viewer_link_for_drone(text) to service_role;
