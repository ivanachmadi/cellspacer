-- Shared cell spacer production board
-- Anyone with the live board link can read and edit these counts, as requested.
-- The app only needs SELECT, INSERT and UPDATE; it never deletes records.

create table if not exists public.cell_spacer_cells (
  id text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.cell_spacer_cells enable row level security;

drop policy if exists "Cell spacer board is readable by link holders" on public.cell_spacer_cells;
create policy "Cell spacer board is readable by link holders"
  on public.cell_spacer_cells
  for select
  to anon, authenticated
  using (true);

drop policy if exists "Cell spacer board is editable by link holders" on public.cell_spacer_cells;
create policy "Cell spacer board is editable by link holders"
  on public.cell_spacer_cells
  for insert
  to anon, authenticated
  with check (true);

drop policy if exists "Cell spacer board updates are editable by link holders" on public.cell_spacer_cells;
create policy "Cell spacer board updates are editable by link holders"
  on public.cell_spacer_cells
  for update
  to anon, authenticated
  using (true)
  with check (true);

revoke all on public.cell_spacer_cells from anon, authenticated;
grant select, insert, update on public.cell_spacer_cells to anon, authenticated;

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'cell_spacer_cells'
  ) then
    alter publication supabase_realtime add table public.cell_spacer_cells;
  end if;
end
$$;
