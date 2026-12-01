# Development and database notes

## Automated checks

The calculation checks use Node.js built-in test tools and have no package dependencies. From this folder, run `node --test` to check shift schedules, targets, totals, performance colors, and shift finalization.

## Supabase SQL history

Database setup instructions are stored in `supabase/migrations/` and numbered in the order they were introduced. For a new Supabase project, run `001_shared_board.sql` and then `002_activity_log.sql` once each in the Supabase SQL Editor.

For an existing project where shared counts already work, do not rerun the setup just to publish website changes. If the activity-history table is missing, run only `002_activity_log.sql`. A future database change should be saved as the next numbered SQL file; leave earlier migration files in place.
