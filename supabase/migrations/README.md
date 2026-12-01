# Supabase migrations

These files are database instructions, not production-count data. Run each migration only when its change is needed.

- `001_shared_board.sql` creates the shared count table and access rules.
- `002_activity_log.sql` adds the shared activity history table and realtime entry.

For a new project, apply them in numeric order. For an existing project, do not rerun a migration that is already installed.
