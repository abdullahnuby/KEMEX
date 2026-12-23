// KEMEX self-hosted Supabase-compatible API layer (Vercel Function).
//
// Drop-in replacement for the Supabase endpoints @supabase/supabase-js uses
// in this app, backed directly by Postgres (DATABASE_URL) instead of a
// Supabase project:
//
//   POST /auth/v1/token?grant_type=password|refresh_token
//   GET|PUT /auth/v1/user            POST /auth/v1/logout
//   GET|HEAD|POST|PATCH|DELETE /rest/v1/:table
//   POST /rest/v1/rpc/:fn
//   POST|GET|DELETE /storage/v1/object/*   (incl. /sign/* signed URLs)
//   POST /functions/v1/admin-create-user | /functions/v1/platform-admin
//
// Point the frontend at this deployment's origin
// (VITE_SUPABASE_URL=https://<deployment>) and vercel.json rewrites the
// paths above into this function. See api/README.md for required env,
// database prerequisites and known limitations (notably: Realtime
// websockets cannot run on Vercel Functions).
//
// Security model:
//   * Access/refresh/storage tokens are HS256 JWTs signed with JWT_SECRET.
//   * Every REST/RPC request runs in ONE transaction that does
//     SET LOCAL ROLE authenticated and
//     set_config('app.user_id', <sub>, true) (plus the standard
//     request.jwt.claim.* settings so a stock auth.uid() also works),
//     so existing RLS policies remain the authorization boundary.
//   * Table/column/function/argument identifiers are validated against a
//     whitelist built from information_schema / pg_catalog; every value is
//     sent as a bound parameter. Identifiers are never interpolated raw.
//   * Auth, storage bookkeeping and the two admin functions use the pool
//     connection directly (the service-role equivalent) only after the
//     caller's JWT and profile/operator status have been verified in JS.

import { createHmac, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'

export const config = { api: { bodyParser: false } }

// ---------------------------------------------------------------------------
// Config / env
// ---------------------------------------------------------------------------

const env = (name) => (process.env[name] ?? '').trim()
const DATABASE_URL = env('DATABASE_URL')
const JWT_SECRET = env('JWT_SECRET') || env('SUPABASE_JWT_SECRET') || env('KEMEX_JWT_SECRET')
const API_KEY = env('KEMEX_API_KEY') // optional: if set, `apikey` header must match
const ACCESS_TTL = Number(env('ACCESS_TOKEN_TTL_SECONDS')) || 3600
const REFRESH_TTL = Number(env('REFRESH_TOKEN_TTL_SECONDS')) || 30 * 24 * 3600
const MAX_BODY_BYTES = Number(env('KEMEX_API_MAX_BODY_BYTES')) || 4_400_000 // Vercel caps bodies ~4.5MB
const STORAGE_BUCKETS = new Set(
  (env('KEMEX_STORAGE_BUCKETS') || 'kemex-attachments,trip-permits')
    .split(',').map((s) => s.trim()).filter(Boolean),
)
const CORS_ORIGINS = env('CORS_ORIGIN').split(',').map((s) => s.trim()).filter(Boolean)

class HttpError extends Error {
  constructor(status, body) {
    super(body?.message || body?.msg || body?.error || `HTTP ${status}`)
    this.status = status
    this.body = body
  }
}
const restError = (status, code, message, details = null, hint = null) =>
  new HttpError(status, { code, details, hint, message })
const authError = (status, errorCode, msg) =>
  new HttpError(status, { code: status, error_code: errorCode, msg, message: msg })

function requireJwtSecret() {
  if (!JWT_SECRET || JWT_SECRET.length < 32) {
    throw restError(500, 'KEMEX_CONFIG', 'JWT_SECRET is not configured (min 32 chars)')
  }
}
function requireConfig() {
  if (!DATABASE_URL) throw restError(500, 'KEMEX_CONFIG', 'DATABASE_URL is not configured')
  requireJwtSecret()
}

// ---------------------------------------------------------------------------
// Postgres pool (lazy: module must load for syntax/health checks w/o deps)
// ---------------------------------------------------------------------------

let poolPromise = null
async function getPool() {
  requireConfig()
  if (!poolPromise) {
    poolPromise = (async () => {
      const pg = await import('pg')
      const Pool = pg.Pool || pg.default?.Pool
      // Return numeric/int8 as JS numbers (PostgREST emits JSON numbers);
      // node-pg otherwise returns them as strings, breaking Number math
      // assumptions less but changing types vs. Supabase responses.
      pg.types?.setTypeParser?.(1700, (v) => (v === null ? null : Number(v))) // numeric
      pg.types?.setTypeParser?.(20, (v) => (v === null ? null : Number(v))) // int8
      pg.types?.setTypeParser?.(1082, (v) => v) // date: keep 'YYYY-MM-DD' like PostgREST
      pg.types?.setTypeParser?.(1114, (v) => v) // timestamp w/o tz: keep text
      let ssl = false
      try {
        const u = new URL(DATABASE_URL)
        const mode = u.searchParams.get('sslmode')
        const local = ['localhost', '127.0.0.1', '::1'].includes(u.hostname)
        if (mode === 'disable') ssl = false
        else if (mode) ssl = { rejectUnauthorized: mode === 'verify-full' }
        else if (!local) ssl = { rejectUnauthorized: false }
      } catch { /* let pg surface the connection-string error */ }
      const pool = new Pool({
        connectionString: DATABASE_URL,
        ssl,
        max: Number(env('PG_POOL_MAX')) || 5,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
      })
      pool.on('error', (err) => console.error('kemex-api pool error', err.message))
      return pool
    })()
    poolPromise.catch(() => { poolPromise = null })
  }
  return poolPromise
}

async function query(text, params) {
  const pool = await getPool()
  return pool.query(text, params)
}

// Run fn(client) in a transaction. When claims are given, drop to the
// `authenticated` role and publish the user id for RLS before fn runs.
async function withTx(claims, fn) {
  const pool = await getPool()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("SELECT set_config('statement_timeout', '30000', true)")
    if (claims) {
      await assertSessionLive(client, claims)
      await client.query('SET LOCAL ROLE authenticated')
      await client.query(
        `SELECT set_config('app.user_id', $1, true),
                set_config('request.jwt.claim.sub', $1, true),
                set_config('request.jwt.claim.role', 'authenticated', true),
                set_config('request.jwt.claims', $2, true)`,
        [String(claims.sub), JSON.stringify(claims)],
      )
    }
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    try { await client.query('ROLLBACK') } catch { /* connection already gone */ }
    throw err
  } finally {
    client.release()
  }
}

// ---------------------------------------------------------------------------
// Internal bookkeeping schema (sessions + storage objects + fallback users).
// Created lazily; if the DB user cannot create it, auth degrades to
// stateless JWTs and storage reports 503 instead of failing every request.
// ---------------------------------------------------------------------------

const store = { sessions: false, storage: false, retryAt: 0, promise: null }
async function ensureStore() {
  if (store.sessions && store.storage) return store
  if (Date.now() < store.retryAt) return store
  if (!store.promise) {
    store.promise = (async () => {
      try {
        await query(`
          CREATE SCHEMA IF NOT EXISTS kemex_api;
          CREATE TABLE IF NOT EXISTS kemex_api.sessions (
            session_id uuid PRIMARY KEY,
            user_id uuid NOT NULL,
            refresh_jti text,
            revoked_at timestamptz,
            expires_at timestamptz NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE TABLE IF NOT EXISTS kemex_api.storage_objects (
            bucket text NOT NULL,
            path text NOT NULL,
            id uuid NOT NULL,
            content_type text,
            data bytea NOT NULL,
            owner_id uuid,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (bucket, path)
          );
          CREATE TABLE IF NOT EXISTS kemex_api.users (
            id uuid PRIMARY KEY,
            email text NOT NULL,
            password_hash text NOT NULL,
            user_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
            app_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
            email_confirmed_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS kemex_api_users_email_idx
            ON kemex_api.users (lower(email));
        `)
        // Best effort: keep the internal schema unreachable for app roles.
        for (const stmt of [
          'REVOKE ALL ON SCHEMA kemex_api FROM PUBLIC',
          'REVOKE ALL ON ALL TABLES IN SCHEMA kemex_api FROM PUBLIC',
          'REVOKE ALL ON SCHEMA kemex_api FROM anon, authenticated',
          'REVOKE ALL ON ALL TABLES IN SCHEMA kemex_api FROM anon, authenticated',
        ]) {
          try { await query(stmt) } catch { /* role may not exist */ }
        }
        store.sessions = true
        store.storage = true
      } catch (err) {
        console.error('kemex-api store init failed', err.message)
        store.retryAt = Date.now() + 60_000
      } finally {
        store.promise = null
      }
      return store
    })()
  }
  return store.promise
}

async function assertSessionLive(client, claims) {
  if (!claims.session_id) return
  const { sessions } = await ensureStore()
  if (!sessions) return // stateless fallback; JWT exp still enforced
  const { rows } = await client.query(
    'SELECT revoked_at, expires_at FROM kemex_api.sessions WHERE session_id = $1',
    [claims.session_id],
  )
  const row = rows[0]
  if (!row || row.revoked_at || new Date(row.expires_at).getTime() < Date.now()) {
    throw authError(401, 'session_not_found', 'Session not found or revoked')
  }
}

// ---------------------------------------------------------------------------
// JWT (HS256) + password hashing
// ---------------------------------------------------------------------------

const b64url = (buf) => Buffer.from(buf).toString('base64url')
function signJwt(payload) {
  requireJwtSecret()
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = b64url(JSON.stringify(payload))
  const sig = createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url')
  return `${header}.${body}.${sig}`
}
function verifyJwt(token) {
  requireJwtSecret()
  if (typeof token !== 'string') throw authError(401, 'invalid_token', 'Invalid token')
  const parts = token.split('.')
  if (parts.length !== 3) throw authError(401, 'invalid_token', 'Invalid token')
  const [header, body, sig] = parts
  let head
  try { head = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) } catch {
    throw authError(401, 'invalid_token', 'Invalid token')
  }
  if (head.alg !== 'HS256') throw authError(401, 'invalid_token', 'Invalid token')
  const expected = createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest()
  const given = Buffer.from(sig, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw authError(401, 'invalid_token', 'Invalid token signature')
  }
  let claims
  try { claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) } catch {
    throw authError(401, 'invalid_token', 'Invalid token')
  }
  if (!claims.exp || claims.exp * 1000 < Date.now()) {
    throw authError(401, 'token_expired', 'Token has expired')
  }
  return claims
}

let bcryptPromise = null
async function bcrypt() {
  if (!bcryptPromise) {
    bcryptPromise = import('bcryptjs').then((m) => m.default || m)
    bcryptPromise.catch(() => { bcryptPromise = null })
  }
  return bcryptPromise
}
async function hashPassword(password) {
  const b = await bcrypt()
  return b.hash(password, 10) // $2a$ — readable again by Supabase Auth if migrated back
}
const DUMMY_HASH = '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy'
async function verifyPassword(password, stored) {
  if (!stored) return false
  if (stored.startsWith('scrypt$')) {
    const [, salt, hash] = stored.split('$')
    if (!salt || !hash) return false
    const derived = scryptSync(password, salt, 64)
    const expected = Buffer.from(hash, 'base64url')
    return derived.length === expected.length && timingSafeEqual(derived, expected)
  }
  const b = await bcrypt()
  // Supabase/GoTrue hashes are bcrypt $2a$; tolerate $2y$/$2b$ spellings.
  return b.compare(password, stored.replace(/^\$2y\$/, '$2a$'))
}

// ---------------------------------------------------------------------------
// Schema whitelist cache (public tables/columns/PKs/functions, auth shape)
// ---------------------------------------------------------------------------

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const qi = (ident) => `"${String(ident).replace(/"/g, '""')}"`

let schemaCache = null
async function loadSchema(force = false) {
  if (schemaCache && Date.now() - schemaCache.at < (force ? 5_000 : 60_000)) return schemaCache
  const [cols, pks, fns, authCols] = await Promise.all([
    query(`SELECT table_name, column_name, data_type, udt_name
             FROM information_schema.columns WHERE table_schema = 'public'`),
    query(`SELECT c.relname AS table_name, a.attname AS column_name
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
             WHERE n.nspname = 'public' AND i.indisprimary
             ORDER BY c.relname, k.ord`),
    query(`SELECT p.proname AS name, p.proretset, t.typname AS ret_typname,
                  t.typtype AS ret_typtype, p.proargnames, p.proargmodes,
                  CASE WHEN p.pronargs = 0 THEN '{}'::text[]
                       ELSE ARRAY(SELECT format_type(x, NULL)
                                    FROM unnest(string_to_array(p.proargtypes::text, ' ')::oid[]) AS x)
                  END AS arg_types
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
             JOIN pg_type t ON t.oid = p.prorettype
             WHERE n.nspname = 'public' AND p.prokind = 'f' AND t.typname <> 'trigger'`),
    query(`SELECT table_name, column_name FROM information_schema.columns
             WHERE table_schema = 'auth' AND table_name IN ('users', 'identities')`),
  ])
  const tables = new Map()
  for (const r of cols.rows) {
    if (!tables.has(r.table_name)) tables.set(r.table_name, new Map())
    tables.get(r.table_name).set(r.column_name, { dataType: r.data_type, udtName: r.udt_name })
  }
  const pkMap = new Map()
  for (const r of pks.rows) {
    if (!pkMap.has(r.table_name)) pkMap.set(r.table_name, [])
    pkMap.get(r.table_name).push(r.column_name)
  }
  const functions = new Map()
  for (const r of fns.rows) {
    const names = r.proargnames || []
    const modes = r.proargmodes || []
    const args = []
    let typeIdx = 0
    names.forEach((name, i) => {
      const mode = modes[i] || 'i'
      if (mode === 'i' || mode === 'b' || mode === 'v') {
        args.push({ name, type: (r.arg_types || [])[typeIdx++] || 'text' })
      }
    })
    if (!names.length && (r.arg_types || []).length) {
      r.arg_types.forEach((type, i) => args.push({ name: null, type, position: i }))
    }
    const candidate = {
      name: r.name, retSet: r.proretset, retTypname: r.ret_typname,
      retTyptype: r.ret_typtype, args,
    }
    if (!functions.has(r.name)) functions.set(r.name, [])
    functions.get(r.name).push(candidate)
  }
  const authUsersCols = new Set()
  const identitiesCols = new Set()
  for (const r of authCols.rows) {
    (r.table_name === 'users' ? authUsersCols : identitiesCols).add(r.column_name)
  }
  schemaCache = {
    at: Date.now(), tables, pks: pkMap, functions,
    hasAuthUsers: authUsersCols.size > 0, authUsersCols,
    hasIdentities: identitiesCols.size > 0, identitiesCols,
  }
  return schemaCache
}

async function requireTable(name) {
  if (!IDENT_RE.test(name)) throw restError(404, 'PGRST205', `Table '${name}' not found`)
  let schema = await loadSchema()
  if (!schema.tables.has(name)) schema = await loadSchema(true)
  const columns = schema.tables.get(name)
  if (!columns) {
    throw restError(404, 'PGRST205',
      `Could not find the table 'public.${name}' in the schema cache`)
  }
  return { schema, columns }
}
function requireColumn(columns, table, column) {
  if (!IDENT_RE.test(column) || !columns.has(column)) {
    throw restError(400, 'PGRST204', `Column '${table}.${column}' does not exist`)
  }
  return columns.get(column)
}

// Convert a JSON value into a bound parameter suitable for the column type.
function paramFor(value, colInfo) {
  if (value === undefined) return undefined
  if (value === null) return null
  const type = colInfo?.udtName || colInfo?.dataType || ''
  if ((type === 'json' || type === 'jsonb') && typeof value === 'object') {
    return JSON.stringify(value)
  }
  return value // arrays pass through for ARRAY columns; pg handles scalars
}
function paramForType(value, pgType) {
  if (value === null || value === undefined) return null
  if ((pgType === 'json' || pgType === 'jsonb') && typeof value === 'object') {
    return JSON.stringify(value)
  }
  return value
}

class Params {
  constructor() { this.values = [] }
  add(value) { this.values.push(value); return `$${this.values.length}` }
}

// ---------------------------------------------------------------------------
// PostgREST filter / select / order parsing
// ---------------------------------------------------------------------------

const OPERATORS = {
  eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=',
  like: 'LIKE', ilike: 'ILIKE', match: '~', imatch: '~*',
  cs: '@>', cd: '<@', ov: '&&', sl: '<<', sr: '>>', nxr: '&<', nxl: '&>', adj: '-|-',
}

// Split on commas that are not inside parentheses or double quotes.
function splitTopLevel(str) {
  const out = []
  let depth = 0, quoted = false, cur = ''
  for (const ch of str) {
    if (quoted) { cur += ch; if (ch === '"') quoted = false; continue }
    if (ch === '"') { quoted = true; cur += ch; continue }
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue }
    cur += ch
  }
  if (cur !== '') out.push(cur)
  return out
}
const unquote = (v) => (v.length >= 2 && v.startsWith('"') && v.endsWith('"')
  ? v.slice(1, -1).replace(/\\"/g, '"') : v)

function filterCondition(table, columns, column, op, rawValue, params) {
  const info = requireColumn(columns, table, column)
  const col = qi(column)
  if (op === 'is') {
    const v = rawValue.toLowerCase()
    if (v === 'null') return `${col} IS NULL`
    if (v === 'true') return `${col} IS TRUE`
    if (v === 'false') return `${col} IS FALSE`
    if (v === 'unknown') return `${col} IS UNKNOWN`
    throw restError(400, 'PGRST100', `Invalid is value '${rawValue}'`)
  }
  if (op === 'isdistinct') {
    return rawValue.toLowerCase() === 'null'
      ? `${col} IS DISTINCT FROM NULL`
      : `${col} IS DISTINCT FROM ${params.add(rawValue)}`
  }
  if (op === 'in') {
    if (!rawValue.startsWith('(') || !rawValue.endsWith(')')) {
      throw restError(400, 'PGRST100', 'in filter must be a parenthesised list')
    }
    const items = splitTopLevel(rawValue.slice(1, -1)).map((s) => unquote(s.trim()))
    if (!items.length) return 'FALSE'
    return `${col} = ANY(${params.add(items)})`
  }
  if (['fts', 'plfts', 'phfts', 'wfts'].includes(op)) {
    const fn = { fts: 'to_tsquery', plfts: 'plainto_tsquery', phfts: 'phraseto_tsquery', wfts: 'websearch_to_tsquery' }[op]
    return `${col} @@ ${fn}(${params.add(rawValue)})`
  }
  const sqlOp = OPERATORS[op]
  if (!sqlOp) throw restError(400, 'PGRST100', `Unsupported operator '${op}'`)
  if (['cs', 'cd', 'ov'].includes(op)) {
    const type = info.udtName || info.dataType
    if (type === 'json' || type === 'jsonb') {
      return `${col} ${sqlOp} ${params.add(rawValue)}::jsonb`
    }
    // Array literal form: {a,b,c}
    const inner = rawValue.startsWith('{') && rawValue.endsWith('}')
      ? splitTopLevel(rawValue.slice(1, -1)).map((s) => unquote(s.trim()))
      : [rawValue]
    return `${col} ${sqlOp} ${params.add(inner)}`
  }
  return `${col} ${sqlOp} ${params.add(rawValue)}`
}

// Parse one logic term: [not.]col.op.value | [not.]and(...) | [not.]or(...)
function logicTerm(table, columns, term, params) {
  term = term.trim()
  let negate = false
  if (term.startsWith('not.')) { negate = true; term = term.slice(4) }
  const group = term.match(/^(and|or)\((.*)\)$/s)
  if (group) {
    const inner = splitTopLevel(group[2])
      .map((t) => logicTerm(table, columns, t, params))
      .join(group[1] === 'and' ? ' AND ' : ' OR ')
    const sql = `(${inner})`
    return negate ? `NOT ${sql}` : sql
  }
  const m = term.match(/^([A-Za-z_][A-Za-z0-9_]*)\.([a-z]+)\.(.*)$/s)
  if (!m) throw restError(400, 'PGRST100', `Invalid filter '${term}'`)
  const [, column, op, value] = m
  const sql = filterCondition(table, columns, column, op, unquote(value), params)
  return negate ? `NOT (${sql})` : sql
}

const RESERVED_PARAMS = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'])
function buildWhere(table, columns, searchParams, params) {
  const clauses = []
  for (const [key, value] of searchParams.entries()) {
    if (RESERVED_PARAMS.has(key)) continue
    if (key === 'or' || key === 'and') {
      const inner = value.startsWith('(') && value.endsWith(')') ? value.slice(1, -1) : value
      const joined = splitTopLevel(inner)
        .map((t) => logicTerm(table, columns, t, params))
        .join(key === 'and' ? ' AND ' : ' OR ')
      clauses.push(`(${joined})`)
      continue
    }
    if (key.includes('.')) {
      throw restError(400, 'PGRST100', `Embedded-table filters are not supported ('${key}')`)
    }
    // value form: [not.]op.rest
    let negate = false
    let rest = value
    if (rest.startsWith('not.')) { negate = true; rest = rest.slice(4) }
    const dot = rest.indexOf('.')
    if (dot < 1) throw restError(400, 'PGRST100', `Invalid filter '${key}=${value}'`)
    const op = rest.slice(0, dot)
    const raw = rest.slice(dot + 1)
    const sql = filterCondition(table, columns, key, op, raw, params)
    clauses.push(negate ? `NOT (${sql})` : sql)
  }
  return clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
}

const CAST_TYPES = new Set(['text', 'int', 'integer', 'bigint', 'numeric', 'boolean', 'date', 'timestamptz', 'uuid', 'json', 'jsonb'])
function parseSelect(table, columns, selectParam) {
  if (!selectParam || selectParam === '*') return '*'
  const parts = splitTopLevel(selectParam).map((s) => s.trim()).filter(Boolean)
  if (!parts.length) return '*'
  return parts.map((part) => {
    if (part === '*') return '*'
    if (part === 'count') return 'count(*)::bigint AS count'
    if (part.includes('(')) {
      throw restError(400, 'PGRST100', `Embedded selects are not supported ('${part}')`)
    }
    let alias = null
    let expr = part
    const colon = part.indexOf(':')
    if (colon > 0 && !part.slice(colon).startsWith('::')) {
      alias = part.slice(0, colon)
      expr = part.slice(colon + 1)
      if (!IDENT_RE.test(alias)) throw restError(400, 'PGRST100', `Invalid alias '${alias}'`)
    }
    let cast = null
    const castAt = expr.indexOf('::')
    if (castAt > 0) {
      cast = expr.slice(castAt + 2)
      expr = expr.slice(0, castAt)
      if (!CAST_TYPES.has(cast)) throw restError(400, 'PGRST100', `Unsupported cast '${cast}'`)
    }
    requireColumn(columns, table, expr)
    return `${qi(expr)}${cast ? `::${cast}` : ''}${alias ? ` AS ${qi(alias)}` : ''}`
  }).join(', ')
}

function parseOrder(table, columns, orderParam) {
  if (!orderParam) return ''
  const parts = splitTopLevel(orderParam).map((s) => s.trim()).filter(Boolean)
  const rendered = parts.map((part) => {
    const segs = part.split('.')
    const column = segs[0]
    requireColumn(columns, table, column)
    let dir = 'ASC'
    let nulls = ''
    for (const seg of segs.slice(1)) {
      if (seg === 'asc') dir = 'ASC'
      else if (seg === 'desc') dir = 'DESC'
      else if (seg === 'nullsfirst') nulls = ' NULLS FIRST'
      else if (seg === 'nullslast') nulls = ' NULLS LAST'
      else throw restError(400, 'PGRST100', `Invalid order term '${part}'`)
    }
    return `${qi(column)} ${dir}${nulls}`
  })
  return rendered.length ? ` ORDER BY ${rendered.join(', ')}` : ''
}

function parsePrefer(req) {
  const raw = req.headers?.prefer || ''
  const out = {}
  for (const piece of String(raw).split(',')) {
    const [k, v] = piece.trim().split('=')
    if (k && v) out[k.trim()] = v.trim()
  }
  return out
}

function pgErrorToHttp(err) {
  if (err instanceof HttpError) return err
  const code = err?.code || 'XX000'
  const statusByCode = {
    '23505': 409, '23503': 409, '23502': 400, '23514': 400, '22P02': 400,
    '22007': 400, '22008': 400, '22003': 400, '42501': 403, '42P01': 404,
    '42703': 400, '42883': 404, '42P17': 400, 'P0001': 400, 'P0002': 404,
  }
  const status = statusByCode[code] || (String(code).startsWith('22') ? 400 : 500)
  // Never leak constraint internals beyond what PostgREST would return.
  return restError(status, code, err?.message || 'Database error',
    err?.detail || null, err?.hint || null)
}

// ---------------------------------------------------------------------------
// REST (/rest/v1/:table) and RPC (/rest/v1/rpc/:fn)
// ---------------------------------------------------------------------------

const jsonResult = (status, obj, headers = {}) => ({
  status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  body: obj === undefined ? null : JSON.stringify(obj),
})
const emptyResult = (status, headers = {}) => ({ status, headers, body: null })

function singleRowResult(rows, headers) {
  if (rows.length !== 1) {
    throw restError(406, 'PGRST116',
      'JSON object requested, multiple (or no) rows returned',
      `The result contains ${rows.length === 0 ? 0 : 'multiple'} rows`)
  }
  return jsonResult(200, rows[0], headers)
}

async function handleRest(req, claims, table, url, body) {
  const { schema, columns } = await requireTable(table)
  const method = req.method
  const prefer = parsePrefer(req)
  const wantsObject = String(req.headers?.accept || '').includes('application/vnd.pgrst.object+json')
  const selectParam = url.searchParams.get('select')
  const returning = prefer.return === 'representation' || selectParam !== null
  const returnCols = returning ? parseSelect(table, columns, selectParam || '*') : null

  return withTx(claims, async (client) => {
    if (method === 'GET' || method === 'HEAD') {
      const params = new Params()
      const where = buildWhere(table, columns, url.searchParams, params)
      let total = null
      if (prefer.count === 'exact' || prefer.count === 'planned' || prefer.count === 'estimated') {
        const { rows } = await client.query(
          `SELECT count(*)::bigint AS n FROM ${qi(table)}${where}`, params.values)
        total = Number(rows[0].n)
      }
      // Range header (supabase-js .range()) wins over limit/offset params.
      let limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : null
      let offset = url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : 0
      const range = String(req.headers?.range || '').match(/^(\d+)-(\d*)$/)
      if (range) {
        offset = Number(range[1])
        if (range[2] !== '') limit = Number(range[2]) - offset + 1
      }
      if (limit !== null && (!Number.isFinite(limit) || limit < 0)) {
        throw restError(400, 'PGRST100', 'Invalid limit')
      }
      if (!Number.isFinite(offset) || offset < 0) throw restError(400, 'PGRST100', 'Invalid offset')
      limit = Math.min(limit ?? 10_000, 10_000)
      const fetchLimit = wantsObject && !url.searchParams.has('limit') && !range
        ? Math.min(limit, 2) : limit

      const order = parseOrder(table, columns, url.searchParams.get('order'))
      const cols = parseSelect(table, columns, selectParam || '*')
      const sql = `SELECT ${cols} FROM ${qi(table)}${where}${order} LIMIT ${params.add(fetchLimit)} OFFSET ${params.add(offset)}`
      const { rows } = method === 'HEAD' ? { rows: [] } : await client.query(sql, params.values)

      const headers = {}
      if (total !== null || range) {
        const last = rows.length ? offset + rows.length - 1 : offset
        headers['content-range'] = method === 'HEAD' || !rows.length
          ? `*/${total ?? '*'}`
          : `${offset}-${last}/${total ?? '*'}`
      }
      if (method === 'HEAD') return emptyResult(200, headers)
      if (wantsObject) return singleRowResult(rows, headers)
      return jsonResult(200, rows, headers)
    }

    if (method === 'POST') {
      const inputRows = Array.isArray(body) ? body : [body]
      if (!inputRows.length || inputRows.some((r) => !r || typeof r !== 'object' || Array.isArray(r))) {
        throw restError(400, 'PGRST100', 'Insert body must be an object or array of objects')
      }
      let keys = [...new Set(inputRows.flatMap((r) => Object.keys(r).filter((k) => r[k] !== undefined)))]
      const columnsParam = url.searchParams.get('columns')
      if (columnsParam) {
        const allowed = new Set(columnsParam.split(',').map((s) => s.trim().replace(/^"|"$/g, '')))
        keys = keys.filter((k) => allowed.has(k))
      }
      for (const k of keys) requireColumn(columns, table, k)

      const params = new Params()
      const tuples = inputRows.map((row) => {
        if (!keys.length) return '(DEFAULT)'
        return `(${keys.map((k) => (row[k] === undefined
          ? 'DEFAULT'
          : params.add(paramFor(row[k], columns.get(k))))).join(', ')})`
      })
      let sql = keys.length
        ? `INSERT INTO ${qi(table)} (${keys.map(qi).join(', ')}) VALUES ${tuples.join(', ')}`
        : `INSERT INTO ${qi(table)} DEFAULT VALUES`

      const resolution = prefer.resolution
      if (resolution === 'merge-duplicates' || resolution === 'ignore-duplicates') {
        const onConflict = url.searchParams.get('on_conflict')
        const target = onConflict
          ? onConflict.split(',').map((s) => s.trim()).filter(Boolean)
          : (schema.pks.get(table) || [])
        if (!target.length) {
          throw restError(400, 'PGRST100',
            `Upsert on '${table}' needs on_conflict or a primary key`)
        }
        for (const c of target) requireColumn(columns, table, c)
        const updateCols = keys.filter((k) => !target.includes(k))
        sql += ` ON CONFLICT (${target.map(qi).join(', ')})`
        sql += resolution === 'ignore-duplicates' || !updateCols.length
          ? ' DO NOTHING'
          : ` DO UPDATE SET ${updateCols.map((c) => `${qi(c)} = EXCLUDED.${qi(c)}`).join(', ')}`
      }
      if (returning) sql += ` RETURNING ${returnCols}`
      const { rows } = await client.query(sql, params.values)
      if (!returning) return emptyResult(201)
      if (wantsObject) return singleRowResult(rows, {})
      return jsonResult(201, rows)
    }

    if (method === 'PATCH' || method === 'DELETE') {
      const params = new Params()
      const where = buildWhere(table, columns, url.searchParams, params)
      if (!where) {
        // Safety rail (stricter than PostgREST): refuse unfiltered mass writes.
        throw restError(400, 'PGRST100', `${method} requires at least one filter`)
      }
      let sql
      if (method === 'PATCH') {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw restError(400, 'PGRST100', 'Update body must be an object')
        }
        const keys = Object.keys(body).filter((k) => body[k] !== undefined)
        if (!keys.length) throw restError(400, 'PGRST100', 'Update body is empty')
        for (const k of keys) requireColumn(columns, table, k)
        const sets = keys.map((k) => `${qi(k)} = ${params.add(paramFor(body[k], columns.get(k)))}`)
        sql = `UPDATE ${qi(table)} SET ${sets.join(', ')}${where}`
      } else {
        sql = `DELETE FROM ${qi(table)}${where}`
      }
      if (returning) sql += ` RETURNING ${returnCols}`
      const { rows } = await client.query(sql, params.values)
      if (!returning) return emptyResult(204)
      if (wantsObject) return singleRowResult(rows, {})
      return jsonResult(200, rows)
    }

    throw restError(405, 'PGRST100', `Method ${method} not allowed`)
  })
}

async function handleRpc(req, claims, fnName, body) {
  if (!IDENT_RE.test(fnName)) throw restError(404, 'PGRST202', `Function '${fnName}' not found`)
  let schema = await loadSchema()
  if (!schema.functions.has(fnName)) schema = await loadSchema(true)
  const candidates = schema.functions.get(fnName)
  if (!candidates?.length) {
    throw restError(404, 'PGRST202',
      `Could not find the function public.${fnName} in the schema cache`)
  }
  const args = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
  const provided = Object.keys(args).filter((k) => args[k] !== undefined)
  // Pick the overload whose named IN args cover everything provided,
  // preferring the closest match (fewest unprovided args).
  const viable = candidates
    .filter((c) => provided.every((k) => c.args.some((a) => a.name === k)))
    .sort((a, b) => a.args.length - b.args.length)
  if (!viable.length) {
    throw restError(404, 'PGRST202',
      `Could not find the function public.${fnName}(${provided.join(', ')}) in the schema cache`)
  }
  const fn = viable[0]
  const params = new Params()
  const callArgs = provided.map((k) => {
    const arg = fn.args.find((a) => a.name === k)
    return `${qi(k)} => ${params.add(paramForType(args[k], arg.type))}`
  }).join(', ')
  const call = `${qi(fnName)}(${callArgs})`
  const wantsObject = String(req.headers?.accept || '').includes('application/vnd.pgrst.object+json')

  return withTx(claims, async (client) => {
    let result
    if (fn.retSet) {
      const inner = (fn.retTyptype === 'c' || fn.retTypname === 'record')
        ? 'to_jsonb(t)'
        : `to_jsonb(t.${qi(fnName)})`
      const { rows } = await client.query(
        `SELECT coalesce(jsonb_agg(${inner}), '[]'::jsonb) AS result FROM ${call} AS t`,
        params.values)
      result = rows[0].result
    } else if (fn.retTypname === 'void') {
      await client.query(`SELECT ${call}`, params.values)
      result = null
    } else {
      const { rows } = await client.query(`SELECT to_jsonb(${call}) AS result`, params.values)
      result = rows[0].result
    }
    if (wantsObject && Array.isArray(result)) return singleRowResult(result, {})
    return jsonResult(200, result ?? null)
  })
}

// ---------------------------------------------------------------------------
// Auth users: prefer a migrated auth.users table (bcrypt hashes keep
// working); fall back to kemex_api.users on a plain Postgres database.
// ---------------------------------------------------------------------------

function normalizeUser(raw, fromAuthSchema) {
  if (!raw) return null
  return {
    id: raw.id,
    email: raw.email,
    passwordHash: fromAuthSchema ? raw.encrypted_password : raw.password_hash,
    userMetadata: (fromAuthSchema ? raw.raw_user_meta_data : raw.user_metadata) || {},
    appMetadata: (fromAuthSchema ? raw.raw_app_meta_data : raw.app_metadata) || {},
    emailConfirmedAt: raw.email_confirmed_at || raw.confirmed_at || null,
    createdAt: raw.created_at || null,
    updatedAt: raw.updated_at || null,
    lastSignInAt: raw.last_sign_in_at || null,
    bannedUntil: raw.banned_until || null,
    deletedAt: raw.deleted_at || null,
    phone: raw.phone || '',
  }
}

async function findUser(client, { email, id }) {
  const schema = await loadSchema()
  if (schema.hasAuthUsers) {
    const { rows } = await client.query(
      email
        ? 'SELECT to_jsonb(u) AS u FROM auth.users u WHERE lower(u.email) = lower($1) LIMIT 1'
        : 'SELECT to_jsonb(u) AS u FROM auth.users u WHERE u.id = $1 LIMIT 1',
      [email || id])
    const user = normalizeUser(rows[0]?.u, true)
    return user && !user.deletedAt ? user : null
  }
  await ensureStore()
  const { rows } = await client.query(
    email
      ? 'SELECT to_jsonb(u) AS u FROM kemex_api.users u WHERE lower(u.email) = lower($1) LIMIT 1'
      : 'SELECT to_jsonb(u) AS u FROM kemex_api.users u WHERE u.id = $1 LIMIT 1',
    [email || id])
  return normalizeUser(rows[0]?.u, false)
}

// Insert an auth user inside an existing (privileged) transaction.
// Returns the new user id. Column list is intersected with what actually
// exists so older/newer auth schemas both work.
async function createAuthUser(client, { email, password, metadata = {} }) {
  const schema = await loadSchema()
  const id = randomUUID()
  const passwordHash = await hashPassword(password)
  const now = new Date().toISOString()
  if (schema.hasAuthUsers) {
    const values = {
      id, email, encrypted_password: passwordHash,
      email_confirmed_at: now, confirmed_at: now,
      created_at: now, updated_at: now,
      raw_app_meta_data: JSON.stringify({ provider: 'email', providers: ['email'] }),
      raw_user_meta_data: JSON.stringify(metadata),
      aud: 'authenticated', role: 'authenticated',
      confirmation_token: '', recovery_token: '',
      email_change_token_new: '', email_change: '', phone_change: '',
      phone_change_token: '', email_change_token_current: '', reauthentication_token: '',
      is_super_admin: false, is_sso_user: false, is_anonymous: false,
    }
    const cols = Object.keys(values).filter((c) => schema.authUsersCols.has(c))
    const params = new Params()
    await client.query(
      `INSERT INTO auth.users (${cols.map(qi).join(', ')})
       VALUES (${cols.map((c) => params.add(values[c])).join(', ')})`,
      params.values)
    if (schema.hasIdentities) {
      try {
        await client.query('SAVEPOINT kemex_identity')
        const idValues = {
          id: randomUUID(), user_id: id, provider: 'email', provider_id: id,
          identity_data: JSON.stringify({ sub: id, email, email_verified: true, phone_verified: false }),
          created_at: now, updated_at: now, last_sign_in_at: now,
        }
        const idCols = Object.keys(idValues).filter((c) => schema.identitiesCols.has(c))
        const p2 = new Params()
        await client.query(
          `INSERT INTO auth.identities (${idCols.map(qi).join(', ')})
           VALUES (${idCols.map((c) => p2.add(idValues[c])).join(', ')})`,
          p2.values)
        await client.query('RELEASE SAVEPOINT kemex_identity')
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT kemex_identity')
        console.error('kemex-api identity insert skipped', err.message)
      }
    }
    return id
  }
  await ensureStore()
  await client.query(
    `INSERT INTO kemex_api.users (id, email, password_hash, user_metadata, app_metadata, email_confirmed_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [id, email, passwordHash, JSON.stringify(metadata),
     JSON.stringify({ provider: 'email', providers: ['email'] })])
  return id
}

async function updateAuthUser(client, user, { password, email, data }) {
  const schema = await loadSchema()
  const now = new Date().toISOString()
  const sets = []
  const params = new Params()
  if (password) {
    const hash = await hashPassword(password)
    sets.push(`${qi(schema.hasAuthUsers ? 'encrypted_password' : 'password_hash')} = ${params.add(hash)}`)
  }
  if (email) sets.push(`email = ${params.add(email)}`)
  if (data && typeof data === 'object') {
    const merged = { ...user.userMetadata, ...data }
    const col = schema.hasAuthUsers ? 'raw_user_meta_data' : 'user_metadata'
    sets.push(`${qi(col)} = ${params.add(JSON.stringify(merged))}`)
  }
  sets.push(`updated_at = ${params.add(now)}`)
  const table = schema.hasAuthUsers ? 'auth.users' : 'kemex_api.users'
  await client.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ${params.add(user.id)}`, params.values)
}

function publicUser(user) {
  return {
    id: user.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: user.email,
    email_confirmed_at: user.emailConfirmedAt,
    phone: user.phone || '',
    confirmed_at: user.emailConfirmedAt,
    last_sign_in_at: user.lastSignInAt,
    app_metadata: { provider: 'email', providers: ['email'], ...user.appMetadata },
    user_metadata: user.userMetadata || {},
    identities: [],
    created_at: user.createdAt,
    updated_at: user.updatedAt,
    is_anonymous: false,
  }
}

async function issueTokens(user, sessionId = randomUUID()) {
  const now = Math.floor(Date.now() / 1000)
  const refreshJti = randomUUID()
  const accessToken = signJwt({
    sub: user.id, email: user.email, role: 'authenticated', aud: 'authenticated',
    session_id: sessionId, iat: now, exp: now + ACCESS_TTL,
    app_metadata: { provider: 'email', providers: ['email'], ...user.appMetadata },
    user_metadata: user.userMetadata || {},
    aal: 'aal1', amr: [{ method: 'password', timestamp: now }],
  })
  const refreshToken = signJwt({
    sub: user.id, typ: 'refresh', session_id: sessionId, jti: refreshJti,
    iat: now, exp: now + REFRESH_TTL,
  })
  const { sessions } = await ensureStore()
  if (sessions) {
    await query(
      `INSERT INTO kemex_api.sessions (session_id, user_id, refresh_jti, expires_at)
       VALUES ($1, $2, $3, to_timestamp($4))
       ON CONFLICT (session_id) DO UPDATE
         SET refresh_jti = EXCLUDED.refresh_jti, expires_at = EXCLUDED.expires_at,
             revoked_at = NULL`,
      [sessionId, user.id, refreshJti, now + REFRESH_TTL])
  }
  return {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: ACCESS_TTL,
    expires_at: now + ACCESS_TTL,
    refresh_token: refreshToken,
    user: publicUser(user),
  }
}

// Best-effort per-instance login throttling (serverless instances are
// ephemeral; put a real rate limiter in front for production).
const loginAttempts = new Map()
function throttleLogin(key) {
  const now = Date.now()
  const hits = (loginAttempts.get(key) || []).filter((t) => now - t < 10 * 60_000)
  if (hits.length >= 10) throw authError(429, 'over_request_rate_limit', 'Too many login attempts, try again later')
  hits.push(now)
  loginAttempts.set(key, hits)
  if (loginAttempts.size > 5000) loginAttempts.clear()
}

function bearerToken(req) {
  const header = String(req.headers?.authorization || '')
  const m = header.match(/^Bearer\s+(.+)$/i)
  return m ? m[1].trim() : null
}
function requireAccessClaims(req) {
  const token = bearerToken(req)
  if (!token) throw authError(401, 'no_authorization', 'Missing Authorization header')
  const claims = verifyJwt(token)
  if (claims.typ === 'refresh' || claims.typ === 'storage' || !claims.sub) {
    throw authError(401, 'invalid_token', 'Invalid access token')
  }
  return claims
}

async function handleAuth(req, url, body, segments) {
  const [action] = segments
  if (action === 'settings' && req.method === 'GET') {
    return jsonResult(200, {
      external: {}, disable_signup: true, mailer_autoconfirm: true,
      phone_autoconfirm: true, sms_provider: '', saml_enabled: false,
    })
  }
  if (action === 'signup') {
    throw authError(422, 'signup_disabled', 'Signups are disabled; accounts are created by an administrator')
  }
  if (action === 'token' && req.method === 'POST') {
    const grant = url.searchParams.get('grant_type')
    if (grant === 'password') {
      const email = String(body?.email || '').trim().toLowerCase()
      const password = String(body?.password || '')
      if (!email || !password) throw authError(400, 'validation_failed', 'Email and password are required')
      const ip = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim()
      throttleLogin(`${ip}|${email}`)
      const pool = await getPool()
      const client = await pool.connect()
      let user
      try { user = await findUser(client, { email }) } finally { client.release() }
      const ok = await verifyPassword(password, user?.passwordHash || DUMMY_HASH)
      if (!user || !ok) throw authError(400, 'invalid_credentials', 'Invalid login credentials')
      if (user.bannedUntil && new Date(user.bannedUntil).getTime() > Date.now()) {
        throw authError(403, 'user_banned', 'User is banned')
      }
      if (env('REQUIRE_EMAIL_CONFIRMED') === 'true' && !user.emailConfirmedAt) {
        throw authError(400, 'email_not_confirmed', 'Email not confirmed')
      }
      loginAttempts.delete(`${ip}|${email}`)
      return jsonResult(200, await issueTokens(user))
    }
    if (grant === 'refresh_token') {
      const claims = verifyJwt(String(body?.refresh_token || ''))
      if (claims.typ !== 'refresh' || !claims.sub) {
        throw authError(400, 'refresh_token_not_found', 'Invalid refresh token')
      }
      const { sessions } = await ensureStore()
      if (sessions) {
        const { rows } = await query(
          'SELECT refresh_jti, revoked_at, expires_at FROM kemex_api.sessions WHERE session_id = $1',
          [claims.session_id])
        const row = rows[0]
        if (row && !row.revoked_at && row.refresh_jti !== claims.jti) {
          // Rotated token presented again: treat as theft, kill the session.
          await query('UPDATE kemex_api.sessions SET revoked_at = now() WHERE session_id = $1',
            [claims.session_id])
        }
        if (!row || row.revoked_at || row.refresh_jti !== claims.jti
            || new Date(row.expires_at).getTime() < Date.now()) {
          throw authError(400, 'refresh_token_not_found', 'Refresh token is revoked or already used')
        }
      }
      const pool = await getPool()
      const client = await pool.connect()
      let user
      try { user = await findUser(client, { id: claims.sub }) } finally { client.release() }
      if (!user) throw authError(400, 'refresh_token_not_found', 'User not found')
      if (user.bannedUntil && new Date(user.bannedUntil).getTime() > Date.now()) {
        throw authError(403, 'user_banned', 'User is banned')
      }
      return jsonResult(200, await issueTokens(user, claims.session_id))
    }
    throw authError(400, 'unsupported_grant_type', `Unsupported grant_type '${grant}'`)
  }
  if (action === 'user' && (req.method === 'GET' || req.method === 'PUT')) {
    const claims = requireAccessClaims(req)
    return withTx(null, async (client) => {
      await assertSessionLive(client, claims)
      const user = await findUser(client, { id: claims.sub })
      if (!user) throw authError(401, 'user_not_found', 'User not found')
      if (req.method === 'GET') return jsonResult(200, publicUser(user))
      const password = body?.password ? String(body.password) : null
      const email = body?.email ? String(body.email).trim().toLowerCase() : null
      if (password && password.length < 8) {
        throw authError(422, 'weak_password', 'Password should be at least 8 characters')
      }
      if (email && !/^\S+@\S+\.\S+$/.test(email)) {
        throw authError(422, 'validation_failed', 'Invalid email address')
      }
      if (email && email !== user.email) {
        const existing = await findUser(client, { email })
        if (existing) throw authError(422, 'email_exists', 'Email address is already in use')
      }
      await updateAuthUser(client, user, { password, email, data: body?.data })
      const updated = await findUser(client, { id: claims.sub })
      return jsonResult(200, publicUser(updated))
    })
  }
  if (action === 'logout' && req.method === 'POST') {
    const claims = requireAccessClaims(req)
    const scope = url.searchParams.get('scope') || 'global'
    const { sessions } = await ensureStore()
    if (sessions) {
      if (scope === 'local') {
        await query('UPDATE kemex_api.sessions SET revoked_at = now() WHERE session_id = $1', [claims.session_id])
      } else if (scope === 'others') {
        await query(
          'UPDATE kemex_api.sessions SET revoked_at = now() WHERE user_id = $1 AND session_id <> $2 AND revoked_at IS NULL',
          [claims.sub, claims.session_id])
      } else {
        await query(
          'UPDATE kemex_api.sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
          [claims.sub])
      }
    }
    return emptyResult(204)
  }
  throw authError(404, 'not_found', `Auth endpoint '${action}' not found`)
}

// ---------------------------------------------------------------------------
// Storage (/storage/v1/object/*). Bytes live in kemex_api.storage_objects
// (bytea) because a plain Postgres deployment has no S3 backend; swap this
// section for S3 if files outgrow the database / Vercel's ~4.5MB body cap.
// ---------------------------------------------------------------------------

const storageError = (status, message) =>
  new HttpError(status, { statusCode: String(status), error: message, message })

function requireBucket(bucket) {
  if (!STORAGE_BUCKETS.has(bucket)) throw storageError(404, 'Bucket not found')
}
function requireStoragePath(path) {
  if (!path || path.length > 1024 || path.includes('\\') || path.includes('\0')
      || path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw storageError(400, 'Invalid storage path')
  }
  return path
}
async function requireStorage() {
  const { storage } = await ensureStore()
  if (!storage) throw storageError(503, 'Storage backend is not configured')
}
async function isAdminProfile(userId) {
  try {
    const { rows } = await query(
      "SELECT 1 FROM public.profiles WHERE id = $1 AND role = 'admin' AND active = true",
      [userId])
    return rows.length > 0
  } catch { return false }
}
function serveObject(row, downloadName) {
  const headers = {
    'content-type': row.content_type || 'application/octet-stream',
    'cache-control': 'private, max-age=0',
    'x-content-type-options': 'nosniff',
  }
  const dangerous = /^(text\/html|image\/svg\+xml|text\/javascript|application\/xhtml)/i
    .test(row.content_type || '')
  if (downloadName || dangerous) {
    const safe = String(downloadName || 'download').replace(/["\r\n]/g, '_')
    headers['content-disposition'] = `attachment; filename="${safe}"`
  }
  return { status: 200, headers, body: row.data }
}

async function handleStorage(req, url, segments, rawBody, jsonBody) {
  // segments after /storage/v1 : ['object', ...]
  if (segments[0] !== 'object') throw storageError(404, 'Storage endpoint not found')
  const rest = segments.slice(1)

  // Signed download: GET /object/sign/:bucket/:path?token=...
  if (rest[0] === 'sign' && req.method === 'GET') {
    const bucket = rest[1]
    const path = requireStoragePath(rest.slice(2).join('/'))
    requireBucket(bucket)
    const claims = verifyJwt(url.searchParams.get('token') || '')
    if (claims.typ !== 'storage' || claims.bucket !== bucket || claims.path !== path) {
      throw storageError(403, 'Invalid signed URL')
    }
    await requireStorage()
    const { rows } = await query(
      'SELECT content_type, data FROM kemex_api.storage_objects WHERE bucket = $1 AND path = $2',
      [bucket, path])
    if (!rows[0]) throw storageError(404, 'Object not found')
    return serveObject(rows[0], url.searchParams.get('download'))
  }

  const claims = requireAccessClaims(req)
  await assertSessionLive(await getPool(), claims)
  await requireStorage()

  // Create signed URL: POST /object/sign/:bucket/:path {expiresIn}
  if (rest[0] === 'sign' && req.method === 'POST') {
    const bucket = rest[1]
    const path = requireStoragePath(rest.slice(2).join('/'))
    requireBucket(bucket)
    const { rows } = await query(
      'SELECT 1 FROM kemex_api.storage_objects WHERE bucket = $1 AND path = $2', [bucket, path])
    if (!rows[0]) throw storageError(404, 'Object not found')
    const expiresIn = Math.min(Math.max(Number(jsonBody?.expiresIn) || 3600, 60), 7 * 24 * 3600)
    const now = Math.floor(Date.now() / 1000)
    const token = signJwt({ typ: 'storage', bucket, path, sub: claims.sub, iat: now, exp: now + expiresIn })
    const encodedPath = path.split('/').map(encodeURIComponent).join('/')
    // storage-js prepends "<supabaseUrl>/storage/v1" to this relative URL.
    return jsonResult(200, { signedURL: `/object/sign/${bucket}/${encodedPath}?token=${token}` })
  }

  if (rest[0] === 'public') throw storageError(404, 'Object not found') // buckets are private

  const bucket = rest[0]
  requireBucket(bucket)
  const path = rest.slice(1).join('/')

  // Upload: POST /object/:bucket/:path  (raw body, x-upsert header)
  if (req.method === 'POST' && path) {
    requireStoragePath(path)
    const upsert = String(req.headers?.['x-upsert'] || '').toLowerCase() === 'true'
    const contentType = String(req.headers?.['content-type'] || 'application/octet-stream')
    const { rows } = await query(
      `INSERT INTO kemex_api.storage_objects (bucket, path, id, content_type, data, owner_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (bucket, path) DO ${upsert
         ? 'UPDATE SET content_type = EXCLUDED.content_type, data = EXCLUDED.data, owner_id = EXCLUDED.owner_id, updated_at = now()'
         : 'NOTHING'}
       RETURNING id`,
      [bucket, path, randomUUID(), contentType, rawBody, claims.sub])
    if (!rows[0]) throw storageError(409, 'The resource already exists')
    return jsonResult(200, { Id: rows[0].id, Key: `${bucket}/${path}` })
  }

  // Authenticated download: GET /object/:bucket/:path
  if (req.method === 'GET' && path) {
    requireStoragePath(path)
    const { rows } = await query(
      'SELECT content_type, data FROM kemex_api.storage_objects WHERE bucket = $1 AND path = $2',
      [bucket, path])
    if (!rows[0]) throw storageError(404, 'Object not found')
    return serveObject(rows[0], url.searchParams.get('download'))
  }

  // Remove: DELETE /object/:bucket {prefixes:[...]} — owner or admin only.
  if (req.method === 'DELETE' && !path) {
    const prefixes = Array.isArray(jsonBody?.prefixes) ? jsonBody.prefixes.map(String) : []
    for (const p of prefixes) requireStoragePath(p)
    if (!prefixes.length) return jsonResult(200, [])
    const admin = await isAdminProfile(claims.sub)
    const { rows } = await query(
      `DELETE FROM kemex_api.storage_objects
        WHERE bucket = $1 AND path = ANY($2) AND ($3 OR owner_id = $4)
        RETURNING id, path, owner_id, created_at, updated_at,
                  octet_length(data) AS size, content_type`,
      [bucket, prefixes, admin, claims.sub])
    return jsonResult(200, rows.map((r) => ({
      name: r.path, bucket_id: bucket, id: r.id, owner: r.owner_id,
      created_at: r.created_at, updated_at: r.updated_at, last_accessed_at: r.updated_at,
      metadata: { size: Number(r.size), contentType: r.content_type },
    })))
  }

  throw storageError(501, `Storage operation ${req.method} not implemented`)
}

// ---------------------------------------------------------------------------
// Edge-function replacements (/functions/v1/*), mirroring
// supabase/functions/admin-create-user and platform-admin semantics.
// Privileged (RLS-bypassing) like the service-role client they used, but
// only after verifying the caller's JWT + admin/operator status, and fully
// transactional so failures never leave half-created tenants/users.
// ---------------------------------------------------------------------------

const fnError = (status, code, message) => new HttpError(status, { error_code: code, error: message })
const ROLES = new Set(['admin', 'mgmt', 'fleet', 'pm', 'eng', 'maint', 'acct', 'driver'])
const PLANS = new Set(['trial', 'standard', 'enterprise'])
const validEmail = (v) => /^\S+@\S+\.\S+$/.test(v)

// Insert/upsert only columns that exist on the target public table.
async function insertKnownColumns(client, table, values, { conflictTarget = null } = {}) {
  const { tables } = await loadSchema()
  const columns = tables.get(table)
  if (!columns) throw fnError(500, 'INTERNAL_ERROR', `Table '${table}' is missing`)
  const cols = Object.keys(values).filter((c) => columns.has(c) && values[c] !== undefined)
  const params = new Params()
  let sql = `INSERT INTO ${qi(table)} (${cols.map(qi).join(', ')})
             VALUES (${cols.map((c) => params.add(paramFor(values[c], columns.get(c)))).join(', ')})`
  if (conflictTarget) {
    const updates = cols.filter((c) => !conflictTarget.includes(c))
    sql += ` ON CONFLICT (${conflictTarget.map(qi).join(', ')}) DO UPDATE SET ${
      updates.map((c) => `${qi(c)} = EXCLUDED.${qi(c)}`).join(', ')}`
  }
  sql += ' RETURNING *'
  const { rows } = await client.query(sql, params.values)
  return rows[0]
}

async function adminCreateUser(claims, body) {
  const email = String(body?.email ?? '').trim().toLowerCase()
  const fullName = String(body?.full_name ?? '').trim()
  const role = String(body?.role ?? '').trim()
  const initialPassword = String(body?.initial_password ?? '')
  const driverId = body?.driver_id == null || String(body.driver_id).trim() === ''
    ? null : String(body.driver_id).trim()
  if (!validEmail(email)) throw fnError(400, 'VALIDATION_ERROR', 'البريد الإلكتروني غير صالح.')
  if (fullName.length < 2) throw fnError(400, 'VALIDATION_ERROR', 'الاسم الكامل مطلوب.')
  if (!ROLES.has(role)) throw fnError(400, 'VALIDATION_ERROR', 'الدور المحدد غير صالح.')
  if (initialPassword.length < 8) throw fnError(400, 'VALIDATION_ERROR', 'كلمة المرور المؤقتة يجب ألا تقل عن 8 أحرف.')
  if (role === 'driver' && !driverId) throw fnError(400, 'DRIVER_INVALID', 'يجب ربط حساب السائق بملف سائق.')
  if (role !== 'driver' && driverId) throw fnError(400, 'VALIDATION_ERROR', 'لا يجوز ربط ملف سائق بدور غير سائق.')

  return withTx(null, async (client) => {
    await assertSessionLive(client, claims)
    const { rows: actors } = await client.query(
      'SELECT role, active, tenant_id FROM public.profiles WHERE id = $1', [claims.sub])
    const actor = actors[0]
    if (!actor || actor.active !== true || actor.role !== 'admin') {
      throw fnError(403, 'FORBIDDEN', 'إنشاء الحسابات متاح لمدير النظام فقط.')
    }
    if (!actor.tenant_id) {
      throw fnError(403, 'FORBIDDEN', 'حساب المدير غير مرتبط بمنشأة. تواصل مع الدعم الفني.')
    }
    if (role === 'driver') {
      const { rows: linked } = await client.query(
        'SELECT id FROM public.profiles WHERE driver_id = $1 AND tenant_id = $2 LIMIT 1',
        [driverId, actor.tenant_id])
      if (linked[0]) throw fnError(400, 'DRIVER_INVALID', 'ملف السائق مرتبط بالفعل بحساب مستخدم.')
      const { rows: drivers } = await client.query(
        'SELECT id FROM public.drivers WHERE id = $1 AND tenant_id = $2 LIMIT 1',
        [driverId, actor.tenant_id])
      if (!drivers[0]) throw fnError(400, 'DRIVER_INVALID', 'ملف السائق المحدد غير موجود.')
    }
    if (await findUser(client, { email })) {
      throw fnError(409, 'USER_EXISTS', 'البريد الإلكتروني مستخدم بالفعل. استخدم بريدًا آخر.')
    }
    const userId = await createAuthUser(client, {
      email, password: initialPassword,
      metadata: { full_name: fullName, tenant_id: actor.tenant_id },
    })
    // Upsert: a migrated on_auth_user_created trigger may have made the row.
    const profile = await insertKnownColumns(client, 'profiles', {
      id: userId, email, full_name: fullName, role, active: true,
      must_change_password: true, driver_id: role === 'driver' ? driverId : null,
      tenant_id: actor.tenant_id,
    }, { conflictTarget: ['id'] })
    return jsonResult(200, {
      user: {
        id: profile.id, email: profile.email, full_name: profile.full_name,
        role: profile.role, active: profile.active,
        must_change_password: profile.must_change_password, driver_id: profile.driver_id,
      },
    })
  })
}

async function platformAdmin(claims, body) {
  const action = String(body?.action ?? 'list').trim()
  return withTx(null, async (client) => {
    await assertSessionLive(client, claims)
    const { rows: ops } = await client.query(
      'SELECT user_id FROM public.platform_operators WHERE user_id = $1 AND active = true',
      [claims.sub])
    if (!ops[0]) throw fnError(403, 'FORBIDDEN', 'هذه العملية متاحة لمالك المنصة فقط.')

    if (action === 'list') {
      const { rows: tenants } = await client.query(
        `SELECT id, slug, name, plan, active, created_at, updated_at
           FROM public.tenants ORDER BY created_at DESC`)
      const { rows: profiles } = await client.query(
        `SELECT id, tenant_id, full_name, email, role, active
           FROM public.profiles ORDER BY created_at ASC`)
      const byTenant = new Map()
      for (const p of profiles) {
        const key = String(p.tenant_id)
        if (!byTenant.has(key)) byTenant.set(key, [])
        byTenant.get(key).push(p)
      }
      return jsonResult(200, {
        tenants: tenants.map((t) => {
          const rows = byTenant.get(String(t.id)) || []
          const firstAdmin = rows.find((r) => r.role === 'admin' && r.active !== false)
          return {
            id: t.id, slug: t.slug, name: t.name, plan: t.plan, active: t.active,
            created_at: t.created_at, updated_at: t.updated_at,
            user_count: rows.length,
            admin_count: rows.filter((r) => r.role === 'admin').length,
            first_admin: firstAdmin
              ? { id: firstAdmin.id, name: firstAdmin.full_name ?? '', email: firstAdmin.email ?? '', active: firstAdmin.active !== false }
              : null,
          }
        }),
      })
    }

    if (action === 'create') {
      const name = String(body?.company_name ?? '').trim()
      const slug = String(body?.slug ?? '').trim().toLowerCase()
      const plan = String(body?.plan ?? 'trial').trim().toLowerCase()
      const adminName = String(body?.admin_name ?? '').trim()
      const adminEmail = String(body?.admin_email ?? '').trim().toLowerCase()
      const initialPassword = String(body?.initial_password ?? '')
      if (name.length < 2) throw fnError(400, 'VALIDATION_ERROR', 'اسم الشركة مطلوب.')
      if (!/^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/.test(slug)) {
        throw fnError(400, 'VALIDATION_ERROR', 'معرّف الشركة يجب أن يحتوي على حروف إنجليزية صغيرة وأرقام وشرطة فقط.')
      }
      if (!PLANS.has(plan)) throw fnError(400, 'VALIDATION_ERROR', 'خطة الشركة غير صالحة.')
      if (adminName.length < 2) throw fnError(400, 'VALIDATION_ERROR', 'اسم أول مدير مطلوب.')
      if (!validEmail(adminEmail)) throw fnError(400, 'VALIDATION_ERROR', 'بريد أول مدير غير صالح.')
      if (initialPassword.length < 8) throw fnError(400, 'VALIDATION_ERROR', 'كلمة المرور المؤقتة يجب ألا تقل عن 8 أحرف.')
      const { rows: existing } = await client.query(
        'SELECT id FROM public.tenants WHERE slug = $1', [slug])
      if (existing[0]) throw fnError(409, 'TENANT_EXISTS', 'معرّف الشركة مستخدم بالفعل.')
      if (await findUser(client, { email: adminEmail })) {
        throw fnError(409, 'USER_EXISTS', 'البريد الإلكتروني مستخدم بالفعل.')
      }

      const tenant = await insertKnownColumns(client, 'tenants', { slug, name, plan, active: true })
      await insertKnownColumns(client, 'organization_settings', {
        tenant_id: tenant.id, company_name: name, group_name: name, currency_code: 'EGP',
        vat: 14, diesel: 0, petrol: 0, alert_days: 30, alert_km: 1500,
        alert_hours: 80, trip_geofence_radius_m: 1000, print_settings: {},
      })
      const userId = await createAuthUser(client, {
        email: adminEmail, password: initialPassword,
        metadata: { full_name: adminName, tenant_id: tenant.id },
      })
      const profile = await insertKnownColumns(client, 'profiles', {
        id: userId, email: adminEmail, full_name: adminName, role: 'admin',
        active: true, must_change_password: true, driver_id: null, tenant_id: tenant.id,
      }, { conflictTarget: ['id'] })
      try {
        await client.query('SAVEPOINT kemex_audit')
        await insertKnownColumns(client, 'audit_log', {
          id: randomUUID(), user_id: claims.sub, username: adminEmail, action: 'create',
          entity: 'tenant', reference: String(tenant.id),
          details: `تم إنشاء شركة ${name} بخطة ${plan} وإنشاء أول مدير للنظام.`,
          source: 'platform-admin',
          metadata: { tenant_id: tenant.id, tenant_slug: slug, plan, first_admin_id: profile.id },
        })
        await client.query('RELEASE SAVEPOINT kemex_audit')
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT kemex_audit')
        console.error('kemex-api platform-admin audit skipped', err.message)
      }
      return jsonResult(201, {
        tenant: {
          id: tenant.id, slug: tenant.slug, name: tenant.name, plan: tenant.plan,
          active: tenant.active, created_at: tenant.created_at, updated_at: tenant.updated_at,
          user_count: 1, admin_count: 1,
          first_admin: { id: profile.id, name: profile.full_name, email: profile.email, active: profile.active },
        },
      })
    }

    throw fnError(400, 'VALIDATION_ERROR', 'الإجراء المطلوب غير معروف.')
  })
}

async function handleFunctions(req, claims, name, body) {
  if (req.method !== 'POST') throw fnError(405, 'METHOD_NOT_ALLOWED', 'الطريقة غير مسموحة.')
  if (name === 'admin-create-user') return adminCreateUser(claims, body)
  if (name === 'platform-admin') return platformAdmin(claims, body)
  throw fnError(404, 'NOT_FOUND', `Function '${name}' not found`)
}

// ---------------------------------------------------------------------------
// Router / HTTP plumbing
// ---------------------------------------------------------------------------

async function readRawBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return Buffer.alloc(0)
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw restError(413, 'KEMEX_TOO_LARGE', `Request body exceeds ${MAX_BODY_BYTES} bytes`)
    }
    chunks.push(buf)
  }
  if (total === 0 && req.body != null) {
    // Fallback if the platform pre-parsed the body despite bodyParser:false.
    if (Buffer.isBuffer(req.body)) return req.body
    if (typeof req.body === 'string') return Buffer.from(req.body)
    return Buffer.from(JSON.stringify(req.body))
  }
  return Buffer.concat(chunks)
}

function parseJsonBody(raw) {
  if (!raw.length) return {}
  try { return JSON.parse(raw.toString('utf8')) } catch {
    throw restError(400, 'PGRST100', 'Request body is not valid JSON')
  }
}

function corsHeaders(req) {
  const origin = String(req.headers?.origin || '')
  const headers = {
    'access-control-allow-methods': 'GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS',
    'access-control-allow-headers':
      'authorization, apikey, content-type, prefer, range, range-unit, ' +
      'x-client-info, x-upsert, cache-control, accept, accept-profile, ' +
      'content-profile, x-supabase-api-version',
    'access-control-expose-headers': 'content-range, content-location',
    'access-control-max-age': '86400',
  }
  if (!CORS_ORIGINS.length) headers['access-control-allow-origin'] = '*'
  else if (origin && CORS_ORIGINS.includes(origin)) {
    headers['access-control-allow-origin'] = origin
    headers.vary = 'Origin'
  }
  return headers
}

function checkApiKey(req) {
  if (!API_KEY) return
  const given = String(req.headers?.apikey || '')
  if (given !== API_KEY && bearerToken(req) !== API_KEY) {
    throw authError(401, 'invalid_api_key', 'Invalid API key')
  }
}

async function route(req) {
  const url = new URL(req.url || '/', 'http://kemex.local')
  let pathname = url.searchParams.get('__path') || url.pathname
  url.searchParams.delete('__path'); url.searchParams.delete('path')
  if (pathname.startsWith('/api/')) pathname = pathname.slice(4)
  else if (pathname === '/api') pathname = '/'
  const segments = pathname.split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s) } catch { return s }
  })

  if (segments.length === 1 && segments[0] === 'health') {
    return jsonResult(200, {
      ok: true,
      databaseConfigured: Boolean(DATABASE_URL),
      jwtConfigured: Boolean(JWT_SECRET && JWT_SECRET.length >= 32),
    })
  }

  const [service, version, ...rest] = segments
  if (service === 'realtime') {
    // supabase-js channel('kemex-gps-live') needs a websocket server;
    // Vercel Functions cannot hold one. Poll vehicle_latest_gps_positions
    // via REST or run a separate realtime service. See api/README.md.
    throw restError(501, 'KEMEX_REALTIME_UNSUPPORTED',
      'Realtime websockets are not available on Vercel Functions; poll the REST endpoint instead')
  }
  if (version !== 'v1') throw restError(404, 'PGRST100', `Unknown path '${pathname}'`)

  const isSignedDownload = service === 'storage' && rest[0] === 'object'
    && rest[1] === 'sign' && req.method === 'GET'
  if (!isSignedDownload) checkApiKey(req)

  const rawBody = await readRawBody(req)
  const isStorageUpload = service === 'storage' && req.method === 'POST'
    && rest[0] === 'object' && rest[1] !== 'sign'
  const jsonBody = isStorageUpload ? {} : parseJsonBody(rawBody)

  // Guest demo account: read-only. Writes, RPC mutations, storage uploads
  // and admin functions are rejected server-side regardless of the UI.
  const GUEST_EMAIL = 'guest@kemex.local'
  const bearer = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '')
  let guestClaims = null
  try { guestClaims = bearer ? verifyJwt(bearer) : null } catch { guestClaims = null }
  const isGuest = guestClaims?.email === GUEST_EMAIL
  if (isGuest) {
    const readOnlyRpc = service === 'rest' && rest[0] === 'rpc' && ['trip_vehicle_info'].includes(rest[1])
    const storageSign = service === 'storage' && rest[0] === 'object' && rest[1] === 'sign'
    const authRead = service === 'auth' && (req.method === 'GET' || rest[0] === 'token' || rest[0] === 'logout')
    if (!['GET', 'HEAD'].includes(req.method) && !readOnlyRpc && !storageSign && !authRead) {
      throw restError(403, 'KEMEX_GUEST_READ_ONLY', 'وضع الزائر للعرض فقط، التعديل غير متاح.')
    }
  }

  if (service === 'auth') return handleAuth(req, url, jsonBody, rest)

  if (service === 'rest') {
    const profile = String(req.headers?.['accept-profile'] || req.headers?.['content-profile'] || '')
    if (profile && profile !== 'public') {
      throw restError(406, 'PGRST106', `Schema '${profile}' is not exposed`)
    }
    const claims = requireAccessClaims(req)
    if (rest[0] === 'rpc') {
      if (req.method !== 'POST') throw restError(405, 'PGRST100', 'RPC requires POST')
      return handleRpc(req, claims, rest[1] || '', jsonBody)
    }
    if (rest.length !== 1) throw restError(404, 'PGRST205', 'Table not found')
    return handleRest(req, claims, rest[0], url, jsonBody)
  }

  if (service === 'storage') return handleStorage(req, url, rest, rawBody, jsonBody)

  if (service === 'functions') {
    const claims = requireAccessClaims(req)
    return handleFunctions(req, claims, rest[0] || '', jsonBody)
  }

  throw restError(404, 'PGRST100', `Unknown service '${service}'`)
}

export default async function handler(req, res) {
  const cors = corsHeaders(req)
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors)
      res.end()
      return
    }
    const result = await route(req)
    res.writeHead(result.status, { ...cors, ...result.headers })
    res.end(result.body ?? undefined)
  } catch (err) {
    const httpErr = pgErrorToHttp(err)
    if (httpErr.status >= 500 && httpErr.status !== 501) console.error('kemex-api error', err)
    const body = JSON.stringify(httpErr.body)
    res.writeHead(httpErr.status, {
      ...cors, 'content-type': 'application/json; charset=utf-8',
    })
    res.end(body)
  }
}

// Exported for unit tests of the pure parsing/signing helpers.
export const _internals = {
  splitTopLevel, logicTerm, buildWhere, parseSelect, parseOrder,
  signJwt, verifyJwt, Params, pgErrorToHttp,
}
