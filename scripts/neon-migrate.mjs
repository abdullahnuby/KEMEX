#!/usr/bin/env node
/**
 * KEMEX — apply supabase/migrations/*.sql to a fresh Neon Postgres database.
 *
 * What this does
 * --------------
 * 1. Installs a small Supabase-compatibility shim FIRST:
 *      - schemas: auth, storage, private, extensions
 *      - roles:   anon, authenticated, service_role (NOLOGIN, like Supabase;
 *                 service_role gets BYPASSRLS when Neon permits it)
 *      - tables:  auth.users, storage.buckets, storage.objects
 *      - auth.uid()  -> GUC app.user_id (fallback request.jwt.claim.sub)
 *        auth.role() -> GUC app.role, else current_user if it is one of the
 *                       Supabase roles, else 'authenticated'/'anon' by uid
 *        auth.jwt()  -> GUC app.jwt.claims (jsonb), else {sub, role, aud}
 * 2. Applies every migration in supabase/migrations in a corrected order
 *    (see ORDERING below), one transaction per file, recording each file in
 *    private.neon_migrations (filename + sha256). Re-runs skip applied files
 *    and abort if an already-applied file changed on disk (hash drift).
 * 3. Skips — and logs every skip — statements that cannot work on Neon:
 *    unavailable extensions (pg_cron, pg_net, pgsodium, pgjwt, vault, ...),
 *    cron.* calls, Supabase Realtime publications, storage.objects RLS
 *    policies (there is no Supabase Storage API on Neon; the shim tables
 *    exist so FKs/bucket rows work, binaries need an object store),
 *    vault./net./graphql. calls, OWNER TO reassignments, CREATE/ALTER ROLE.
 *    Allow-listed extensions (pgcrypto, pg_trgm, citext, ...) are attempted
 *    inside a savepoint and skipped+logged if Neon refuses them.
 * 4. Ensures a test admin: auth.users row (bcrypt via pgcrypto crypt() when
 *    available, else Node scrypt) + public.profiles role='admin' in the
 *    'default' tenant + public.platform_operators row. Idempotent: re-running
 *    resets that admin's password to KEMEX_ADMIN_PASSWORD.
 *
 * ORDERING / DUPLICATES (found in this repo: 39 files, numbers 001–035)
 * --------------------------------------------------------------------
 * Plain filename order is WRONG here:
 *   - 032_multi_tenant_foundation drops organization_settings.id, but
 *     032_print_settings_hardening still does `WHERE id = true`; alphabetically
 *     "multi" < "print", so the print file must be forced first.
 *   - 031_print_settings_hardening must run after 031_print_settings_layout
 *     (alphabetically "hardening" < "layout").
 * So files sort by numeric prefix, then by a rank for the known suffixes
 * (live_gps < print_settings < print_settings_layout <
 *  print_settings_hardening < multi_tenant_foundation), then by name.
 * Four files are exact duplicates of an earlier file once comment lines are
 * stripped (029_live_gps_tracking = 028, 030_print_settings =
 * 029_print_settings, 031_print_settings_layout = 030_..._layout,
 * 032_print_settings_hardening = 031_..._hardening). The later copy is
 * recorded as skipped_duplicate instead of being re-applied.
 *
 * Usage
 * -----
 *   npm i -D pg            # or @neondatabase/serverless (auto-detected)
 *   DATABASE_URL='postgresql://…neon.tech/…?sslmode=require' \
 *   KEMEX_ADMIN_EMAIL='admin@example.com' \
 *   KEMEX_ADMIN_PASSWORD='…' \
 *   node scripts/neon-migrate.mjs [--dry-run] [--force-existing] [--skip-admin]
 *
 * --dry-run prints the ordered plan + planned skips and never connects.
 * --force-existing allows running when public already has tables but no
 *   migration ledger (default: abort, this script targets a fresh database).
 * --skip-admin skips step 4 (then KEMEX_ADMIN_* are not required).
 *
 * Secrets: DATABASE_URL / passwords are read from env only and are never
 * printed; error messages are scrubbed of connection strings and passwords.
 *
 * RUNTIME CONTRACT for the app server (not done by this script): connect as
 * the Neon owner (or a login role granted membership in `authenticated`),
 * and per request/transaction run:
 *   SET LOCAL ROLE authenticated;
 *   SELECT set_config('app.user_id', '<auth.users.id>', true);
 * Without SET ROLE the table owner bypasses RLS and policies do nothing.
 * Use SET LOCAL ROLE service_role only for trusted backend jobs.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = path.join(ROOT, 'supabase', 'migrations');

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');
const FORCE_EXISTING = args.has('--force-existing');
const SKIP_ADMIN = args.has('--skip-admin');
if (args.has('--help') || args.has('-h')) {
  console.log('Usage: DATABASE_URL=… KEMEX_ADMIN_EMAIL=… KEMEX_ADMIN_PASSWORD=… node scripts/neon-migrate.mjs [--dry-run] [--force-existing] [--skip-admin]');
  process.exit(0);
}
for (const a of args) {
  if (!['--dry-run', '--force-existing', '--skip-admin'].includes(a)) {
    console.error(`Unknown argument: ${a} (see --help)`);
    process.exit(2);
  }
}

// ---------------------------------------------------------------------------
// Logging with secret scrubbing
// ---------------------------------------------------------------------------
const SECRETS = [process.env.DATABASE_URL, process.env.KEMEX_ADMIN_PASSWORD]
  .filter((s) => typeof s === 'string' && s.length >= 4);

function scrub(text) {
  let out = String(text ?? '');
  for (const s of SECRETS) out = out.split(s).join('[redacted]');
  out = out.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[redacted]');
  out = out.replace(/(password\s*=\s*)[^\s'"]+/gi, '$1[redacted]');
  return out;
}
const log = (msg) => console.log(scrub(msg));
const warn = (msg) => console.warn(scrub(`WARN  ${msg}`));

const skipLog = []; // { file, detail } — every skip, printed again at the end
function recordSkip(file, detail) {
  skipLog.push({ file, detail });
  log(`SKIP  ${file}: ${detail}`);
}

// ---------------------------------------------------------------------------
// Discover, order and de-duplicate migration files
// ---------------------------------------------------------------------------
function suffixRank(name) {
  if (name.includes('live_gps_tracking')) return 10;
  if (/_print_settings\.sql$/.test(name)) return 20;
  if (name.includes('print_settings_layout')) return 30;
  if (name.includes('print_settings_hardening')) return 40;
  if (name.includes('multi_tenant_foundation')) return 50;
  return 35;
}

function stripCommentLines(sql) {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
}

function loadMigrations() {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error(`Migrations directory not found: ${MIGRATIONS_DIR}`);
  }
  const names = fs.readdirSync(MIGRATIONS_DIR)
    .filter((n) => /^\d+_.+\.sql$/.test(n))
    .sort((a, b) => {
      const na = Number(a.match(/^(\d+)/)[1]);
      const nb = Number(b.match(/^(\d+)/)[1]);
      if (na !== nb) return na - nb;
      const ra = suffixRank(a);
      const rb = suffixRank(b);
      if (ra !== rb) return ra - rb;
      return a.localeCompare(b);
    });

  const seenNormalized = new Map(); // normalized sha -> first filename
  return names.map((name) => {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8');
    const sha256 = crypto.createHash('sha256').update(sql).digest('hex');
    const normalizedSha = crypto.createHash('sha256')
      .update(stripCommentLines(sql)).digest('hex');
    const duplicateOf = seenNormalized.get(normalizedSha) ?? null;
    if (!duplicateOf) seenNormalized.set(normalizedSha, name);
    return { name, sql, sha256, duplicateOf };
  });
}

// ---------------------------------------------------------------------------
// SQL statement splitter (dollar quotes, '' strings, E'' strings, "" idents,
// -- and /* */ comments). Returns statements without the trailing semicolon.
// ---------------------------------------------------------------------------
function splitStatements(sql) {
  const statements = [];
  let start = 0;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1] ?? '';
    if (ch === '-' && next === '-') { // line comment
      const eol = sql.indexOf('\n', i);
      i = eol === -1 ? n : eol + 1;
    } else if (ch === '/' && next === '*') { // block comment (nests in PG)
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; }
        else i++;
      }
    } else if (ch === "'") { // string literal ('' is an escaped quote)
      const isEscapeString = i > 0 && (sql[i - 1] === 'E' || sql[i - 1] === 'e')
        && !/[A-Za-z0-9_$]/.test(sql[i - 2] ?? ' ');
      i++;
      while (i < n) {
        if (isEscapeString && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
    } else if (ch === '"') { // quoted identifier
      i++;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
    } else if (ch === '$') { // dollar quote $tag$ … $tag$
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i, i + 64));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
      } else {
        i++; // positional parameter $1 etc.
      }
    } else if (ch === ';') {
      const stmt = sql.slice(start, i).trim();
      if (stripCommentLines(stmt)) statements.push(stmt);
      i++;
      start = i;
    } else {
      i++;
    }
  }
  const tail = sql.slice(start).trim();
  if (stripCommentLines(tail)) statements.push(tail);
  return statements;
}

// ---------------------------------------------------------------------------
// Statement classification: what cannot run on Neon
// ---------------------------------------------------------------------------
const DENIED_EXTENSIONS = new Set([
  'pg_cron', 'pg_net', 'pgsodium', 'pgjwt', 'supabase_vault', 'vault',
  'http', 'plv8', 'pg_graphql', 'graphql', 'wrappers', 'pgroonga',
]);
const ALLOWED_EXTENSIONS = new Set([
  'pgcrypto', 'pg_trgm', 'citext', 'uuid-ossp', 'btree_gin', 'btree_gist',
  'unaccent', 'pg_stat_statements', 'hstore', 'ltree', 'vector', 'postgis',
]);

/** Returns { action: 'run'|'skip'|'try', reason?: string } */
function classify(statement) {
  const code = stripCommentLines(statement).toLowerCase();

  const ext = code.match(/^create extension (?:if not exists )?["']?([a-z0-9_-]+)["']?/);
  if (ext) {
    const name = ext[1];
    if (DENIED_EXTENSIONS.has(name)) {
      return { action: 'skip', reason: `extension "${name}" is not available on Neon` };
    }
    if (ALLOWED_EXTENSIONS.has(name)) {
      return { action: 'try', reason: `extension "${name}" (attempted; skipped if Neon refuses)` };
    }
    return { action: 'try', reason: `extension "${name}" not in allow-list (attempted; skipped if Neon refuses)` };
  }
  if (/\bcron\s*\./.test(code) || /\bpg_cron\b/.test(code)) {
    return { action: 'skip', reason: 'pg_cron / cron.* is not available on Neon (use an external scheduler)' };
  }
  if (code.includes('supabase_realtime')
      || /^(alter|create) publication\b/.test(code)
      || /\brealtime\s*\./.test(code)) {
    return { action: 'skip', reason: 'Supabase Realtime publication has no Neon equivalent (use polling / LISTEN-NOTIFY / a realtime service)' };
  }
  if ((code.includes('storage.objects') || code.includes('storage.buckets'))
      && /\bpolicy\b/.test(code)) {
    return { action: 'skip', reason: 'storage RLS policy skipped: no Supabase Storage API on Neon (shim tables kept; binaries need an object store)' };
  }
  if (/\bvault\s*\./.test(code) || /\bnet\s*\.\s*http/.test(code)
      || /\bgraphql\s*\./.test(code) || code.includes('supabase_functions')
      || /\bpgsodium\b/.test(code)) {
    return { action: 'skip', reason: 'Supabase-only schema (vault/net/graphql/functions) not available on Neon' };
  }
  if (/^alter\s+.*\bowner\s+to\b/.test(code)) {
    return { action: 'skip', reason: 'OWNER TO reassignment skipped (Supabase owner roles do not exist on Neon)' };
  }
  if (/^(create|alter|drop)\s+role\b/.test(code)) {
    return { action: 'skip', reason: 'role DDL skipped (anon/authenticated/service_role are owned by the shim)' };
  }
  return { action: 'run' };
}

function preview(statement) {
  const flat = stripCommentLines(statement);
  return flat.length > 90 ? `${flat.slice(0, 90)}…` : flat;
}

// ---------------------------------------------------------------------------
// Supabase-compatibility shim (runs before any migration)
// ---------------------------------------------------------------------------
const SHIM_SQL = `
create schema if not exists auth;
create schema if not exists storage;
create schema if not exists private;
create schema if not exists extensions;

-- Roles (NOLOGIN, mirroring Supabase). BYPASSRLS for service_role is
-- best-effort: Neon may refuse it for non-superusers, hence the notice.
do $shim$
declare r text;
begin
  foreach r in array array['anon','authenticated','service_role'] loop
    if not exists (select 1 from pg_catalog.pg_roles where rolname = r) then
      execute format('create role %I nologin noinherit', r);
    end if;
  end loop;
  begin
    alter role service_role bypassrls;
  exception when insufficient_privilege or feature_not_supported then
    raise notice 'KEMEX shim: could not set BYPASSRLS on service_role (%); service_role will still be subject to RLS', sqlerrm;
  end;
  -- Let the connecting (owner) role SET ROLE into the Supabase roles so the
  -- app server can run requests as authenticated/service_role.
  begin
    execute format('grant anon, authenticated, service_role to %I', current_user);
  exception when insufficient_privilege then
    raise notice 'KEMEX shim: could not grant role membership to % (%); SET ROLE may fail for the app server', current_user, sqlerrm;
  end;
end
$shim$;

-- pgcrypto for bcrypt password hashes (gen_random_uuid() is built into PG13+).
do $shim$
begin
  create extension if not exists pgcrypto;
exception when others then
  raise notice 'KEMEX shim: pgcrypto unavailable (%); admin password will use Node scrypt', sqlerrm;
end
$shim$;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  instance_id uuid,
  aud varchar(255) default 'authenticated',
  role varchar(255) default 'authenticated',
  email text,
  encrypted_password text,
  email_confirmed_at timestamptz,
  invited_at timestamptz,
  confirmation_token text default '',
  confirmation_sent_at timestamptz,
  recovery_token text default '',
  recovery_sent_at timestamptz,
  email_change_token_new text default '',
  email_change text default '',
  email_change_sent_at timestamptz,
  last_sign_in_at timestamptz,
  raw_app_meta_data jsonb default '{"provider":"email","providers":["email"]}'::jsonb,
  raw_user_meta_data jsonb default '{}'::jsonb,
  is_super_admin boolean,
  phone text,
  phone_confirmed_at timestamptz,
  banned_until timestamptz,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists users_email_lower_uidx
  on auth.users (lower(email)) where deleted_at is null and email is not null;

create table if not exists storage.buckets (
  id text primary key,
  name text not null,
  owner uuid references auth.users(id) on delete set null,
  public boolean not null default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id) on delete cascade,
  name text,
  owner uuid references auth.users(id) on delete set null,
  owner_id uuid references auth.users(id) on delete set null,
  version text,
  metadata jsonb,
  path_tokens text[] generated always as (string_to_array(name, '/')) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_accessed_at timestamptz not null default now(),
  unique (bucket_id, name)
);
alter table storage.buckets enable row level security;
alter table storage.objects enable row level security;

-- auth.uid()/role()/jwt() from GUCs set by the app server per request:
--   select set_config('app.user_id', '<uuid>', true);
--   select set_config('app.role', 'authenticated', true);      -- optional
--   select set_config('app.jwt.claims', '<json>', true);       -- optional
create or replace function auth.uid()
returns uuid
language plpgsql
stable
set search_path = pg_catalog
as $fn$
declare v text;
begin
  v := nullif(current_setting('app.user_id', true), '');
  if v is null then
    v := nullif(current_setting('request.jwt.claim.sub', true), '');
  end if;
  if v is null then return null; end if;
  return v::uuid;
exception when invalid_text_representation then
  return null;
end
$fn$;

create or replace function auth.role()
returns text
language plpgsql
stable
set search_path = pg_catalog
as $fn$
declare v text;
begin
  v := nullif(current_setting('app.role', true), '');
  if v is not null then return v; end if;
  if current_user in ('anon','authenticated','service_role') then
    return current_user;
  end if;
  return case when auth.uid() is null then 'anon' else 'authenticated' end;
end
$fn$;

create or replace function auth.jwt()
returns jsonb
language plpgsql
stable
set search_path = pg_catalog
as $fn$
declare v text;
begin
  v := nullif(current_setting('app.jwt.claims', true), '');
  if v is not null then return v::jsonb; end if;
  return jsonb_strip_nulls(jsonb_build_object(
    'sub', auth.uid(),
    'role', auth.role(),
    'aud', 'authenticated'
  ));
exception when invalid_text_representation then
  return jsonb_build_object('role', auth.role(), 'aud', 'authenticated');
end
$fn$;

revoke all on function auth.uid(), auth.role(), auth.jwt() from public;
grant execute on function auth.uid(), auth.role(), auth.jwt()
  to anon, authenticated, service_role;

grant usage on schema public, auth, storage, extensions
  to anon, authenticated, service_role;
grant usage on schema private to authenticated, service_role;

-- Shim tables are backend-only (no Data API on Neon).
revoke all on auth.users, storage.buckets, storage.objects
  from public, anon, authenticated;
grant all on auth.users, storage.buckets, storage.objects to service_role;

-- Default privileges for objects the migrations are about to create.
-- service_role: full access (backend). authenticated: DML + sequences +
-- functions, with RLS as the boundary (migrations REVOKE where narrower).
-- anon intentionally gets NO table defaults (deviation from Supabase,
-- where anon relies on RLS alone).
do $shim$
declare s text;
begin
  foreach s in array array['public','private'] loop
    execute format(
      'alter default privileges for role %I in schema %I '
      'grant all on tables to service_role', current_user, s);
    execute format(
      'alter default privileges for role %I in schema %I '
      'grant all on sequences to service_role', current_user, s);
    execute format(
      'alter default privileges for role %I in schema %I '
      'grant all on functions to service_role', current_user, s);
    execute format(
      'alter default privileges for role %I in schema %I '
      'grant select, insert, update, delete on tables to authenticated',
      current_user, s);
    execute format(
      'alter default privileges for role %I in schema %I '
      'grant usage, select on sequences to authenticated', current_user, s);
    execute format(
      'alter default privileges for role %I in schema %I '
      'grant execute on functions to authenticated', current_user, s);
  end loop;
end
$shim$;

create table if not exists private.neon_migrations (
  filename text primary key,
  sha256 text not null,
  status text not null check (status in ('applied','skipped_duplicate')),
  note text,
  applied_at timestamptz not null default now()
);
revoke all on private.neon_migrations from public, anon, authenticated;
grant all on private.neon_migrations to service_role;
`;

const FINAL_GRANTS_SQL = `
grant all on all tables in schema public, private, auth, storage to service_role;
grant all on all sequences in schema public, private, auth, storage to service_role;
grant all on all functions in schema public, private, auth, storage to service_role;
grant usage on schema private to authenticated, service_role;
`;

// ---------------------------------------------------------------------------
// DB driver: pg preferred, @neondatabase/serverless Pool as fallback
// ---------------------------------------------------------------------------
async function connect(databaseUrl) {
  if (process.env.KEMEX_NEON_HTTP === '1') {
    // Neon HTTP SQL endpoint: buffered batch = one transaction per file.
    const u = new URL(databaseUrl);
    const host = u.hostname.replace('-pooler', '');
    let buffer = null;
    const send = async (queries) => {
      const r = await fetch(`https://${host}/sql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': databaseUrl, 'Neon-Batch-Query': 'true' },
        body: JSON.stringify({ queries }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error(body.message || `Neon HTTP ${r.status}`); e.code = body.code; throw e; }
      return body.results;
    };
    const client = {
      release() {},
      async query(text, params = []) {
        const t = String(text).trim().toLowerCase();
        if (t === 'begin') { buffer = []; return { rows: [] }; }
        if (t === 'commit') { const q = buffer; buffer = null; if (q?.length) await send(q); return { rows: [] }; }
        if (t === 'rollback') { buffer = null; return { rows: [] }; }
        if (/^(savepoint|release savepoint|rollback to savepoint)/.test(t)) return { rows: [] };
        if (t.includes('pg_advisory_lock') || t.includes('pg_advisory_unlock')) return { rows: [] };
        const stmts = splitStatements(String(text)).map((s) => ({ query: s, params }));
        if (buffer) {
          buffer.push(...stmts);
          if (/^select\b/.test(t) || /\breturning\b/.test(t)) {
            const q = buffer; buffer = [];
            const results = await send(q);
            return results[results.length - 1];
          }
          return { rows: [] };
        }
        const results = await send(stmts);
        return results[results.length - 1];
      },
    };
    log('Connected via Neon HTTP SQL endpoint (connection string not logged).');
    return { pool: { end: async () => {} }, client };
  }
  let Pool = null;
  let driver = null;
  const preferNeon = /neon\.tech/.test(databaseUrl);
  try {
    ({ Pool } = await import(preferNeon ? '@neondatabase/serverless' : 'pg'));
    driver = preferNeon ? '@neondatabase/serverless' : 'pg';
  } catch {
    try {
      ({ Pool } = await import(preferNeon ? 'pg' : '@neondatabase/serverless'));
      driver = preferNeon ? 'pg' : '@neondatabase/serverless';
    } catch {
      throw new Error(
        'No Postgres driver installed. Run: npm i -D pg   (or: npm i -D @neondatabase/serverless)',
      );
    }
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  if (typeof client.on === 'function') {
    client.on('notice', (notice) => log(`DB    ${notice.message ?? notice}`));
  }
  log(`Connected via ${driver} (connection string not logged).`);
  return { pool, client };
}

async function inTransaction(client, fn) {
  await client.query('begin');
  try {
    const result = await fn();
    await client.query('commit');
    return result;
  } catch (err) {
    try { await client.query('rollback'); } catch { /* already aborted */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Admin bootstrap
// ---------------------------------------------------------------------------
function scryptHash(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return ['scrypt', 16384, 8, 1, salt.toString('base64'), hash.toString('base64')].join('$');
}

async function ensureAdmin(client, email, password) {
  const fullName = process.env.KEMEX_ADMIN_NAME?.trim() || 'KEMEX Admin';
  await inTransaction(client, async () => {
    const tenant = await client.query(
      `select id from public.tenants where slug = 'default'`,
    );
    if (tenant.rows.length === 0) {
      throw new Error("Default tenant not found (migration 032 did not seed it); cannot create admin profile.");
    }
    const tenantId = tenant.rows[0].id;

    const hasCrypt = await client.query(
      `select exists (select 1 from pg_proc where proname = 'crypt') as ok`,
    );
    let passwordHash;
    if (hasCrypt.rows[0].ok) {
      const r = await client.query(
        `select crypt($1, gen_salt('bf', 10)) as hash`, [password],
      );
      passwordHash = r.rows[0].hash; // bcrypt $2a$…, Supabase-compatible
    } else {
      warn('pgcrypto crypt() unavailable; storing Node scrypt hash (auth layer must verify scrypt$… format).');
      passwordHash = scryptHash(password);
    }

    // Inserting into auth.users fires private.handle_new_user() (032 version),
    // which creates the profile as role='eng' in the metadata tenant; the
    // upsert below then promotes it to admin. raw_user_meta_data carries
    // tenant_id explicitly so the trigger never has to guess.
    const user = await client.query(
      `insert into auth.users (
         email, encrypted_password, email_confirmed_at, aud, role,
         raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
       values ($1, $2, now(), 'authenticated', 'authenticated',
         '{"provider":"email","providers":["email"]}'::jsonb,
         jsonb_build_object('full_name', $3::text, 'tenant_id', $4::text),
         now(), now())
       on conflict (lower(email)) where deleted_at is null and email is not null
       do update set encrypted_password = excluded.encrypted_password,
                     email_confirmed_at = coalesce(auth.users.email_confirmed_at, now()),
                     updated_at = now()
       returning id, (xmax = 0) as inserted`,
      [email, passwordHash, fullName, tenantId],
    );
    const userId = user.rows[0].id;

    await client.query(
      `insert into public.profiles (id, email, full_name, role, active, tenant_id, must_change_password)
       values ($1, $2, $3, 'admin', true, $4, false)
       on conflict (id) do update set
         email = excluded.email,
         full_name = case when public.profiles.full_name = '' then excluded.full_name
                          else public.profiles.full_name end,
         role = 'admin', active = true, tenant_id = excluded.tenant_id,
         driver_id = null, updated_at = now()`,
      [userId, email, fullName, tenantId],
    );

    // 034 bootstraps the platform operator from the first admin, but that ran
    // before this admin existed on a fresh database.
    await client.query(
      `insert into public.platform_operators (user_id, active)
       values ($1, true)
       on conflict (user_id) do update set active = true, updated_at = now()`,
      [userId],
    );

    log(`Admin ensured: auth.users id=${userId} (${user.rows[0].inserted ? 'created' : 'password reset from env'}), profiles.role='admin', tenant='default', platform_operator=true.`);
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const migrations = loadMigrations();
  log(`Found ${migrations.length} migration files in supabase/migrations.`);

  if (DRY_RUN) {
    log('DRY RUN — no database connection will be made.');
    for (const m of migrations) {
      if (m.duplicateOf) {
        recordSkip(m.name, `exact duplicate of ${m.duplicateOf} (comment lines stripped); would be recorded as skipped_duplicate`);
        continue;
      }
      const statements = splitStatements(m.sql);
      log(`PLAN  ${m.name} (${statements.length} statements)`);
      statements.forEach((stmt, idx) => {
        const c = classify(stmt);
        if (c.action !== 'run') {
          recordSkip(m.name, `statement #${idx + 1}: ${c.reason} :: ${preview(stmt)}`);
        }
      });
    }
    log(`Dry run complete. ${skipLog.length} planned skip(s). Admin step ${SKIP_ADMIN ? 'disabled' : 'would run after migrations'}.`);
    return;
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error('DATABASE_URL env var is required (Neon connection string, sslmode=require).');

  let adminEmail = null;
  let adminPassword = null;
  if (!SKIP_ADMIN) {
    adminEmail = process.env.KEMEX_ADMIN_EMAIL?.trim().toLowerCase() ?? '';
    adminPassword = process.env.KEMEX_ADMIN_PASSWORD ?? '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
      throw new Error('KEMEX_ADMIN_EMAIL env var must be a valid email (or pass --skip-admin).');
    }
    if (adminPassword.length < 8) {
      throw new Error('KEMEX_ADMIN_PASSWORD env var must be at least 8 characters (or pass --skip-admin).');
    }
  }

  const { pool, client } = await connect(databaseUrl);
  try {
    const version = await client.query(
      `select current_setting('server_version_num')::int as v, current_database() as db, current_user as usr`,
    );
    log(`Postgres ${version.rows[0].v} database="${version.rows[0].db}" user="${version.rows[0].usr}".`);
    if (version.rows[0].v < 150000) {
      throw new Error('Postgres >= 15 required (security_invoker views in migrations). Neon provides 16/17.');
    }

    // Serialize concurrent runs of this script.
    await client.query(`select pg_advisory_lock(hashtext('kemex-neon-migrate'))`);
    try {
      // Fresh-database guard: existing public tables + no ledger = wrong target.
      const existing = await client.query(`
        select
          (select count(*)::int from pg_tables where schemaname = 'public') as public_tables,
          to_regclass('private.neon_migrations') is not null as has_ledger`);
      if (existing.rows[0].public_tables > 0 && !existing.rows[0].has_ledger && !FORCE_EXISTING) {
        throw new Error(
          `public schema already has ${existing.rows[0].public_tables} table(s) and no private.neon_migrations ledger. `
          + 'This script targets a fresh Neon database; re-run with --force-existing only if you are sure.',
        );
      }

      log('Applying Supabase-compatibility shim (schemas, roles, auth/storage tables, auth.uid/role/jwt)…');
      await inTransaction(client, () => client.query(SHIM_SQL));

      const ledgerRows = await client.query(
        `select filename, sha256, status from private.neon_migrations`,
      );
      const ledger = new Map(ledgerRows.rows.map((r) => [r.filename, r]));

      let applied = 0;
      let alreadyApplied = 0;
      for (const m of migrations) {
        const prior = ledger.get(m.name);
        if (prior) {
          if (prior.sha256 !== m.sha256) {
            throw new Error(
              `Hash drift: ${m.name} was already ${prior.status} with a different sha256. `
              + 'Refusing to continue; reconcile the file or the ledger manually.',
            );
          }
          alreadyApplied++;
          log(`OK    ${m.name} (already ${prior.status}, skipped)`);
          continue;
        }

        if (m.duplicateOf) {
          recordSkip(m.name, `exact duplicate of ${m.duplicateOf} (comment lines stripped)`);
          await client.query(
            `insert into private.neon_migrations (filename, sha256, status, note)
             values ($1, $2, 'skipped_duplicate', $3)`,
            [m.name, m.sha256, `duplicate of ${m.duplicateOf}`],
          );
          continue;
        }

        const statements = splitStatements(m.sql);
        await inTransaction(client, async () => {
          for (let idx = 0; idx < statements.length; idx++) {
            const stmt = statements[idx];
            const c = classify(stmt);
            if (c.action === 'skip') {
              recordSkip(m.name, `statement #${idx + 1}: ${c.reason} :: ${preview(stmt)}`);
              continue;
            }
            if (c.action === 'try') {
              await client.query('savepoint kemex_try_stmt');
              try {
                await client.query(stmt);
                await client.query('release savepoint kemex_try_stmt');
                log(`OK    ${m.name} statement #${idx + 1}: ${c.reason} — applied`);
              } catch (err) {
                await client.query('rollback to savepoint kemex_try_stmt');
                await client.query('release savepoint kemex_try_stmt');
                recordSkip(m.name, `statement #${idx + 1}: ${c.reason} — Neon refused (${err.code ?? 'error'}: ${err.message}) :: ${preview(stmt)}`);
              }
              continue;
            }
            try {
              await client.query(stmt);
            } catch (err) {
              throw new Error(
                `${m.name} statement #${idx + 1}/${statements.length} failed `
                + `(${err.code ?? 'error'}: ${err.message}) :: ${preview(stmt)}`,
              );
            }
          }
          await client.query(
            `insert into private.neon_migrations (filename, sha256, status)
             values ($1, $2, 'applied')`,
            [m.name, m.sha256],
          );
        });
        applied++;
        log(`OK    ${m.name} applied (${statements.length} statements)`);
      }

      await inTransaction(client, () => client.query(FINAL_GRANTS_SQL));
      log('Final grants applied (service_role full access; private usage for authenticated).');

      if (SKIP_ADMIN) {
        warn('Admin step skipped (--skip-admin): no auth.users/profiles admin was created.');
      } else {
        await ensureAdmin(client, adminEmail, adminPassword);
      }

      log(`Done. Applied ${applied} file(s), ${alreadyApplied} already recorded, ${skipLog.length} skip(s) total:`);
      for (const s of skipLog) log(`  SKIP  ${s.file}: ${s.detail}`);
      if (skipLog.length === 0) log('  (none)');
    } finally {
      await client.query(`select pg_advisory_unlock(hashtext('kemex-neon-migrate'))`)
        .catch(() => {});
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(scrub(`FAILED: ${err?.message ?? err}`));
  process.exit(1);
});
