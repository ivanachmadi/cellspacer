-- Run this once in Supabase SQL Editor to add shared activity history
-- to an existing Cell Spacer board project.

create table if not exists public.cell_spacer_activity (
  id text primary key,
  created_at timestamptz not null default now(),
  shift_id text not null,
  actor_label text not null,
  action text not null,
  summary text not null,
  details jsonb not null default '{}'::jsonb
);
create index if not exists cell_spacer_activity_created_at_idx
  on public.cell_spacer_activity (created_at desc);

alter table public.cell_spacer_activity enable row level security;

drop policy if exists "Cell spacer activity is readable by link holders" on public.cell_spacer_activity;
create policy "Cell spacer activity is readable by link holders"
  on public.cell_spacer_activity
  for select
  to anon, authenticated
  using (true);

drop policy if exists "Cell spacer activity is appendable by link holders" on public.cell_spacer_activity;
create policy "Cell spacer activity is appendable by link holders"
  on public.cell_spacer_activity
  for insert
  to anon, authenticated
  with check (true);

revoke all on public.cell_spacer_activity from anon, authenticated;
grant select, insert on public.cell_spacer_activity to anon, authenticated;

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'cell_spacer_activity'
  ) then
    alter publication supabase_realtime add table public.cell_spacer_activity;
  end if;
end
$$;
