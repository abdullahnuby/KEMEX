# KEMEX self-hosted Supabase-compatible API

`api/[...path].mjs` is a Vercel Function that speaks enough of the
Supabase wire protocol for this app's `@supabase/supabase-js` usage, backed
directly by Postgres. It exists so KEMEX can run without a Supabase
project: the frontend keeps using supabase-js unchanged.

## Switching the frontend over

1. Set server env in Vercel (never `VITE_`-prefixed):
   - `DATABASE_URL` — Postgres connection string (use a pooler endpoint,
     e.g. Neon pooled / PgBouncer transaction mode; include `?sslmode=require`).
   - `JWT_SECRET` — at least 32 random chars. Rotating it logs everyone out.
   - Optional: `KEMEX_API_KEY` (then the frontend publishable key must equal
     it), `CORS_ORIGIN` (comma-separated allow-list; default `*`),
     `ACCESS_TOKEN_TTL_SECONDS`, `REFRESH_TOKEN_TTL_SECONDS`,
     `KEMEX_STORAGE_BUCKETS`, `PG_POOL_MAX`, `REQUIRE_EMAIL_CONFIRMED=true`.
2. Set `VITE_SUPABASE_URL` to this deployment's origin
   (e.g. `https://kemex.example.com`). `vercel.json` rewrites
   `/auth/v1/*`, `/rest/v1/*`, `/storage/v1/*`, `/functions/v1/*` into the
   function. `VITE_SUPABASE_PUBLISHABLE_KEY` just needs to be non-empty
   (supabase-js requires a key), unless `KEMEX_API_KEY` is set.

## Database prerequisites

- The app schema (tables, views, RLS policies, RPC functions) already
  migrated. Only the `public` schema is exposed over REST.
- Roles `authenticated` (and ideally `anon`) exist, with the same grants
  and RLS policies as on Supabase, and the `DATABASE_URL` user is a member
  of `authenticated` (`GRANT authenticated TO <db_user>;`) so
  `SET LOCAL ROLE authenticated` works. The DB user itself is the
  service-role equivalent: keep `DATABASE_URL` secret.
- Every REST/RPC request runs in one transaction with
  `SET LOCAL ROLE authenticated`,
  `set_config('app.user_id', <jwt sub>, true)`, and the standard
  `request.jwt.claim.sub` / `request.jwt.claims` settings — so policies
  written against either `current_setting('app.user_id')` or a stock
  `auth.uid()` (reading `request.jwt.claim.sub`) both work.
- Auth users: if a migrated `auth.users` table exists it is used as-is
  (existing bcrypt password hashes keep working; new hashes are bcrypt
  `$2a$`). On a plain Postgres database, users live in `kemex_api.users`
  instead. Note `public.profiles.id` references `auth.users(id)` in the
  current migrations, so the fallback only helps if that FK is adjusted.
- On first use the function creates schema `kemex_api` with `sessions`
  (refresh-token rotation/revocation), `storage_objects` (file bytes) and
  `users` (fallback). If the DB user cannot create it, auth degrades to
  stateless JWTs (logout/refresh-reuse not revocable) and storage
  returns 503. Pre-creating the schema/tables in a migration also works.

## Coverage (what the app uses)

- Auth: `signInWithPassword`, token refresh, `getUser`, `updateUser`
  (password/email/metadata), `signOut` (global/local/others scopes).
  Signup/recovery/OAuth are intentionally not implemented (accounts are
  admin-created).
- REST: `from().select/insert/update/upsert/delete`, filters
  `eq/neq/gt/gte/lt/lte/like/ilike/is/in/cs/cd/ov/fts…`, `not`, `or()/and()`
  logic, `order` (incl. nulls first/last), `limit`, `range` (Range header),
  `single()/maybeSingle()` (406 `PGRST116`), `count:'exact'` + `head:true`,
  `onConflict` upserts (defaults to the primary key), return
  representation/minimal. Identifiers are whitelist-validated against
  `information_schema`; all values are bound parameters.
- RPC: `POST /rest/v1/rpc/:fn` for any `public` function, named arguments
  validated against `pg_catalog`, overloads resolved by argument names,
  scalar/composite/`setof`/void returns shaped like PostgREST.
- Storage: `upload` (incl. `upsert`), `remove` (owner or admin),
  `createSignedUrl` + signed download, authenticated download, for the
  `kemex-attachments` and `trip-permits` buckets. Bytes are stored as
  `bytea` in Postgres.
- Functions: `admin-create-user` and `platform-admin` reimplemented with
  the same validation, Arabic messages, error codes and response shapes,
  transactionally.

## Limitations

- **Realtime**: `channel('kemex-gps-live')` postgres_changes needs a
  websocket server; Vercel Functions cannot hold one. `/realtime/v1/*`
  returns 501. The GPS page must poll `vehicle_latest_gps_positions`
  via REST, or a separate realtime service must be run.
- **Body size**: Vercel caps function request bodies at ~4.5 MB, so
  storage uploads and bulk RPC imports above that fail (413 here).
  Large attachments need direct-to-S3 uploads.
- No embedded selects/filters (`select=*,rel(*)`, `rel.col=eq.x`), no
  schema other than `public`, RPC is POST-only. None are used by the app.
- Unfiltered `PATCH`/`DELETE` are refused (stricter than PostgREST);
  every app call site filters.
- Storage authorization is coarser than the old `storage.objects`
  policies: any authenticated user can upload/sign/download in the two
  buckets; removal is owner-or-admin. Per-object policy parity would
  need checks against `attachment_metadata`/trip permits.
- Login throttling is per-instance in-memory; use a platform rate
  limiter for real protection. Email change applies immediately without
  a confirmation mail (no mailer configured).
- `GET /api/health` reports configuration presence only (no DB probe).
