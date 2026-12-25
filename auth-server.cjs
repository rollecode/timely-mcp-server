#!/usr/bin/env node
//
// Handles signing in, and lets nothing through to the Timely MCP without it.
// Each person signs in with their own Timely account, and every call is made
// with their own Timely token. Takes an OAuth token (claude.ai) or a fixed
// token tied to one person (Claude Code).
// RFC 9728, RFC 8414, RFC 7591, PKCE S256, RFC 8707 audience binding.

'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const approval = require('./approval.cjs');

const PORT = Number(process.env.PORT || 8452);
const UPSTREAM = process.env.UPSTREAM || 'http://127.0.0.1:8450';
const ISSUER = (process.env.ISSUER || '').replace(/\/$/, '');
if (!ISSUER) {
  console.error('ISSUER is required, e.g. https://timely-mcp.example.com');
  process.exit(1);
}
// The canonical resource identifier tokens are bound to (RFC 8707). Trailing
// slash omitted deliberately - the spec asks for consistency and clients send
// the form without it.
const RESOURCE = `${ISSUER}/mcp`;

// How long a proxied call may go without a single byte from upstream before it
// is treated as wedged. Inactivity, not total duration, so a slow tool that
// streams progress is never cut.
const CALL_TIMEOUT_MS = Number(process.env.CALL_TIMEOUT_MS || 120000);
const CONFIG_DIR = process.env.CONFIG_DIR || path.join(os.homedir(), '.config', 'timely-mcp');
const DB_PATH = path.join(CONFIG_DIR, 'oauth.db');
const KEY_PATH = path.join(CONFIG_DIR, 'key');
const STATIC_TOKEN_PATH = path.join(CONFIG_DIR, 'token');

// The Timely OAuth app people sign in through, and the one Timely account
// whose members may use this server.
const TIMELY_BASE = (process.env.TIMELY_BASE || 'https://api.timelyapp.com').replace(/\/$/, '');
const TIMELY_CLIENT_ID = process.env.TIMELY_CLIENT_ID;
const TIMELY_CLIENT_SECRET = process.env.TIMELY_CLIENT_SECRET;
const TIMELY_ACCOUNT_ID = Number(process.env.TIMELY_ACCOUNT_ID);
if (!TIMELY_CLIENT_ID || !TIMELY_CLIENT_SECRET || !TIMELY_ACCOUNT_ID) {
  console.error('TIMELY_CLIENT_ID, TIMELY_CLIENT_SECRET and TIMELY_ACCOUNT_ID are required');
  process.exit(1);
}
const CALLBACK_URL = `${ISSUER}/callback`;
// The Timely user the fixed token acts as. That person signs in once with OAuth first.
const STATIC_TOKEN_USER = Number(process.env.STATIC_TOKEN_USER) || null;

const ACCESS_TOKEN_TTL_S = 3600;
const REFRESH_TOKEN_TTL_S = 30 * 24 * 3600;
const AUTH_CODE_TTL_S = 60;
const SIGN_IN_TTL_S = 600;
const TIMELY_REFRESH_MARGIN_S = 300;

fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });

// --- storage ---------------------------------------------------------------

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

// Codes and tokens from the single-user version belong to nobody, so they go.
const tokenColumns = db.prepare("SELECT name FROM pragma_table_info('tokens')").all().map((c) => c.name);
if (tokenColumns.length && !tokenColumns.includes('user_id')) db.exec('DROP TABLE tokens; DROP TABLE IF EXISTS codes;');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    user_id INTEGER PRIMARY KEY,
    name TEXT,
    email TEXT,
    timely_tokens TEXT NOT NULL,
    timely_expires_at INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sign_ins (
    state TEXT PRIMARY KEY,
    params TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS clients (
    client_id TEXT PRIMARY KEY,
    client_secret_hash TEXT,
    redirect_uris TEXT NOT NULL,
    client_name TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS codes (
    code TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    resource TEXT,
    scope TEXT,
    user_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tokens (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    client_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    audience TEXT,
    scope TEXT,
    expires_at INTEGER NOT NULL
  );
`);

const now = () => Math.floor(Date.now() / 1000);

// Tokens are stored hashed: a leaked database should not hand over live
// credentials the way a plaintext table would.
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const newSecret = () => crypto.randomBytes(32).toString('base64url');

function purgeExpired() {
  const t = now();
  db.prepare('DELETE FROM codes WHERE expires_at < ?').run(t);
  db.prepare('DELETE FROM tokens WHERE expires_at < ?').run(t);
  db.prepare('DELETE FROM sign_ins WHERE expires_at < ?').run(t);
}
setInterval(purgeExpired, 10 * 60 * 1000).unref();
purgeExpired();

// --- Timely tokens ---------------------------------------------------------

// People's Timely tokens are encrypted, so a copy of the database alone does
// not hand over anyone's Timely account.
function loadKey() {
  try {
    return fs.readFileSync(KEY_PATH);
  } catch {
    const key = crypto.randomBytes(32);
    fs.writeFileSync(KEY_PATH, key, { mode: 0o600, flag: 'wx' });
    return key;
  }
}
const KEY = loadKey();

function seal(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

function unseal(text) {
  const raw = Buffer.from(text, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
}

async function timelyPost(pathname, body) {
  const res = await fetch(`${TIMELY_BASE}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: TIMELY_CLIENT_ID, client_secret: TIMELY_CLIENT_SECRET, ...body }),
  });
  if (!res.ok) throw new Error(`Timely ${pathname} ${res.status}: ${await res.text()}`);
  return res.json();
}

async function timelyGet(pathname, accessToken) {
  const res = await fetch(`${TIMELY_BASE}${pathname}`, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`Timely ${pathname} ${res.status}: ${await res.text()}`);
  return res.json();
}

// Timely has answered without expires_in so far, and those tokens kept
// working for months; when it does send one, the token is renewed early.
const expiresAt = (tokens) => (tokens.expires_in ? now() + Number(tokens.expires_in) : null);

function saveUser(user, tokens) {
  db.prepare(
    `INSERT INTO users (user_id, name, email, timely_tokens, timely_expires_at, updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, email = excluded.email,
       timely_tokens = excluded.timely_tokens, timely_expires_at = excluded.timely_expires_at, updated_at = excluded.updated_at`
  ).run(user.id, user.name ?? null, user.email ?? null, seal(tokens), expiresAt(tokens), now());
}

// One renewal per person at a time; Timely may retire the old refresh token.
const renewals = new Map();

async function timelyAccessToken(userId) {
  const row = db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId);
  if (!row) return null;
  const tokens = unseal(row.timely_tokens);
  if (!row.timely_expires_at || row.timely_expires_at - TIMELY_REFRESH_MARGIN_S > now()) return tokens.access_token;

  if (!renewals.has(userId)) {
    const renewal = timelyPost('/1.1/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token })
      .then((fresh) => {
        const merged = { ...tokens, ...fresh };
        db.prepare('UPDATE users SET timely_tokens = ?, timely_expires_at = ?, updated_at = ? WHERE user_id = ?').run(
          seal(merged),
          expiresAt(merged),
          now(),
          userId
        );
        return merged.access_token;
      })
      .finally(() => renewals.delete(userId));
    renewals.set(userId, renewal);
  }
  return renewals.get(userId);
}

function readStaticToken() {
  try {
    return fs.readFileSync(STATIC_TOKEN_PATH, 'utf8').trim();
  } catch {
    return null;
  }
}

function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// --- app -------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.urlencoded({ extended: false, limit: '64kb' }));
app.use(express.json({ limit: '256kb' }));

// Discovery and token endpoints are fetched cross-origin by browser-based MCP
// clients; the diary data itself is never served to a browser origin.
function cors(req, res, next) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

// --- discovery -------------------------------------------------------------

const resourceMetadata = {
  resource: RESOURCE,
  authorization_servers: [ISSUER],
  bearer_methods_supported: ['header'],
  scopes_supported: ['timely'],
  // RFC 9728 section 2. A client with somewhere to show a name gets one.
  resource_name: 'Timely',
  resource_documentation: ISSUER,
};

app.get('/.well-known/oauth-protected-resource', cors, (_req, res) => res.json(resourceMetadata));

// Some clients probe the path-suffixed form from RFC 9728 section 3.
app.get('/.well-known/oauth-protected-resource/mcp', cors, (_req, res) => res.json(resourceMetadata));

const asMetadata = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  registration_endpoint: `${ISSUER}/register`,
  scopes_supported: ['timely'],
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
  service_documentation: ISSUER,
};

app.get('/.well-known/oauth-authorization-server', cors, (_req, res) => res.json(asMetadata));
app.get('/.well-known/oauth-authorization-server/mcp', cors, (_req, res) => res.json(asMetadata));

// --- dynamic client registration (RFC 7591) --------------------------------

app.post('/register', cors, (req, res) => {
  const body = req.body || {};
  const redirectUris = body.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
    return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris is required' });
  }
  for (const uri of redirectUris) {
    let parsed;
    try {
      parsed = new URL(uri);
    } catch {
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: `not a URI: ${uri}` });
    }
    // OAuth 2.1: redirect URIs must be HTTPS, with localhost the only exception.
    const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
    if (parsed.protocol !== 'https:' && !isLocalhost) {
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must use https, or localhost' });
    }
  }

  const clientId = crypto.randomUUID();
  const authMethod = body.token_endpoint_auth_method || 'client_secret_post';
  let clientSecret = null;
  if (authMethod !== 'none') clientSecret = newSecret();

  db.prepare(
    'INSERT INTO clients (client_id, client_secret_hash, redirect_uris, client_name, created_at) VALUES (?,?,?,?,?)'
  ).run(
    clientId,
    clientSecret ? hashToken(clientSecret) : null,
    JSON.stringify(redirectUris),
    typeof body.client_name === 'string' ? body.client_name.slice(0, 200) : null,
    now()
  );

  const out = {
    client_id: clientId,
    client_id_issued_at: now(),
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  };
  if (clientSecret) {
    out.client_secret = clientSecret;
    out.client_secret_expires_at = 0;
  }
  res.status(201).json(out);
});

// --- authorization ---------------------------------------------------------

function getClient(clientId) {
  return db.prepare('SELECT * FROM clients WHERE client_id = ?').get(clientId);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const messagePage = (error) => page(`<p class="err">${escapeHtml(error)}</p>`);

function page(body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Timely MCP</title>
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/icon.png" type="image/png">
<link rel="apple-touch-icon" href="/icon.png">
<style>
  /* Timely's own palette, taken from timely.com. */
  :root{color-scheme:light dark;--fg:#150827;--muted:#6a6377;--line:#e5e0f0;
        --bg:#fcf9ff;--accent:#7c5cfc}
  @media (prefers-color-scheme:dark){
    :root{--fg:#fcf9ff;--muted:#9a93a8;--line:#2a1d3d;--bg:#150827;--accent:#7c5cfc}
  }
  *{box-sizing:border-box}
  body{font:15px/1.5 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg);
       display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:1.5rem}
  main{width:100%;max-width:20rem}
  img{display:block;width:40px;height:40px;margin-bottom:1.25rem}
  h1{font-size:1rem;font-weight:600;margin:0 0 .25rem}
  p{margin:0 0 1rem;overflow-wrap:anywhere}
  button{width:100%;margin-top:.5rem;padding:.5rem;border:1px solid var(--accent);border-radius:6px;
         background:var(--accent);color:#150827;font:inherit;cursor:pointer}
  button.quiet{background:transparent;border-color:var(--line);color:inherit}
  .err{color:#c0392b;margin:0}
  @media (prefers-color-scheme:dark){.err{color:#ff7a6b}}
</style></head><body>
  <main>
      <img src="/icon.png" alt="">
      <h1>Timely</h1>
      ${body}
  </main>
</body></html>`;
}

function validateAuthRequest(q) {
  if (q.response_type !== 'code') return 'response_type must be code';
  if (!q.client_id) return 'client_id is required';
  const client = getClient(q.client_id);
  if (!client) return 'unknown client_id';
  if (!q.redirect_uri) return 'redirect_uri is required';
  const allowed = JSON.parse(client.redirect_uris);
  // Exact match only - prefix matching is how open-redirect bugs happen.
  if (!allowed.includes(q.redirect_uri)) return 'redirect_uri does not match a registered value';
  if (q.code_challenge_method !== 'S256') return 'code_challenge_method must be S256';
  if (!q.code_challenge) return 'code_challenge is required';
  return null;
}

const APPROVAL_FIELDS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'resource', 'scope', 'state'];

app.get('/authorize', (req, res) => {
  approval.noFraming(res);
  const err = validateAuthRequest(req.query);
  // A bad client_id or redirect_uri must render here, never redirect - bouncing
  // an unvalidated redirect_uri back is the open-redirect the spec warns about.
  if (err) return res.status(400).type('html').send(messagePage(err));

  const browser = approval.rememberBrowser(req, res);
  const fields = Object.fromEntries(APPROVAL_FIELDS.map((name) => [name, req.query[name]]));
  fields.approval = approval.approvalToken(browser, req.query);
  res.type('html').send(
    page(
      approval.approvalBody({
        clientName: getClient(req.query.client_id).client_name,
        redirectUri: req.query.redirect_uri,
        fields,
        escapeHtml,
      })
    )
  );
});

function backToClient(res, { redirect_uri, state }, answer) {
  const target = new URL(redirect_uri);
  for (const [name, value] of Object.entries(answer)) target.searchParams.set(name, value);
  if (state) target.searchParams.set('state', state);
  res.redirect(302, target.toString());
}

// The client's request waits here while the person signs in at Timely.
app.post('/authorize', (req, res) => {
  approval.noFraming(res);
  const params = req.body || {};
  const err = validateAuthRequest(params);
  if (err) return res.status(400).type('html').send(messagePage(err));

  const browser = approval.readBrowser(req);
  if (!approval.isApproved(browser, params)) {
    return res.status(403).type('html').send(messagePage('This page has expired. Start again from Claude.'));
  }
  if (params.decision !== 'allow') return backToClient(res, params, { error: 'access_denied' });

  const { client_id, redirect_uri, code_challenge, resource, scope, state } = params;
  const signIn = newSecret();
  db.prepare('INSERT INTO sign_ins (state, params, expires_at) VALUES (?,?,?)').run(
    hashToken(signIn),
    JSON.stringify({ client_id, redirect_uri, code_challenge, resource, scope, state, browser: hashToken(browser) }),
    now() + SIGN_IN_TTL_S
  );
  approval.rememberBrowser(req, res);

  const target = new URL(`${TIMELY_BASE}/1.1/oauth/authorize`);
  target.searchParams.set('response_type', 'code');
  target.searchParams.set('client_id', TIMELY_CLIENT_ID);
  target.searchParams.set('redirect_uri', CALLBACK_URL);
  target.searchParams.set('state', signIn);
  res.redirect(302, target.toString());
});

// Timely sends the person back here; they are checked, then handed to the client.
app.get('/callback', async (req, res) => {
  const signIn = String(req.query.state || '');
  const row = signIn && db.prepare('SELECT * FROM sign_ins WHERE state = ?').get(hashToken(signIn));
  if (row) db.prepare('DELETE FROM sign_ins WHERE state = ?').run(hashToken(signIn));
  if (!row || row.expires_at < now()) {
    return res.status(400).type('html').send(messagePage('This sign-in has expired. Start again from Claude.'));
  }
  // Only the browser that pressed Allow may finish, or a Timely link sent to
  // somebody else would sign them in for the sender.
  const p = JSON.parse(row.params);
  const browser = approval.readBrowser(req);
  if (!browser || hashToken(browser) !== p.browser) {
    return res.status(400).type('html').send(messagePage('This sign-in was started in another browser. Start again from Claude.'));
  }
  if (!req.query.code) {
    return res.status(400).type('html').send(messagePage('Timely did not approve the sign-in.'));
  }

  let user;
  try {
    const tokens = await timelyPost('/1.1/oauth/token', {
      grant_type: 'authorization_code',
      code: String(req.query.code),
      redirect_uri: CALLBACK_URL,
    });
    const accounts = await timelyGet('/1.1/accounts', tokens.access_token);
    if (!accounts.some((a) => a.id === TIMELY_ACCOUNT_ID)) {
      return res.status(403).type('html').send(messagePage('This Timely account has no access to this server.'));
    }
    user = await timelyGet(`/1.1/${TIMELY_ACCOUNT_ID}/users/current`, tokens.access_token);
    saveUser(user, tokens);
  } catch (err) {
    console.error(`sign-in failed: ${err.message}`);
    return res.status(502).type('html').send(messagePage('Timely sign-in failed. Try again.'));
  }

  const code = newSecret();
  db.prepare(
    'INSERT INTO codes (code, client_id, redirect_uri, code_challenge, resource, scope, user_id, expires_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run(
    hashToken(code),
    p.client_id,
    p.redirect_uri,
    p.code_challenge,
    p.resource || RESOURCE,
    p.scope || 'timely',
    user.id,
    now() + AUTH_CODE_TTL_S
  );
  console.log(`signed in: Timely user ${user.id}`);

  backToClient(res, p, { code });
});

// --- token -----------------------------------------------------------------

function authenticateClient(req) {
  const body = req.body || {};
  let clientId = body.client_id;
  let clientSecret = body.client_secret;

  const auth = req.get('authorization');
  if (auth && auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx !== -1) {
      clientId = decodeURIComponent(decoded.slice(0, idx));
      clientSecret = decodeURIComponent(decoded.slice(idx + 1));
    }
  }

  if (!clientId) return { error: 'invalid_client' };
  const client = getClient(clientId);
  if (!client) return { error: 'invalid_client' };

  if (client.client_secret_hash) {
    if (!clientSecret) return { error: 'invalid_client' };
    if (!timingSafeEqualStr(hashToken(clientSecret), client.client_secret_hash)) {
      return { error: 'invalid_client' };
    }
  }
  return { client };
}

function issueTokens(clientId, userId, audience, scope) {
  const accessToken = newSecret();
  const refreshToken = newSecret();
  const t = now();
  const insert = db.prepare(
    'INSERT INTO tokens (token_hash, kind, client_id, user_id, audience, scope, expires_at) VALUES (?,?,?,?,?,?,?)'
  );
  insert.run(hashToken(accessToken), 'access', clientId, userId, audience, scope, t + ACCESS_TOKEN_TTL_S);
  insert.run(hashToken(refreshToken), 'refresh', clientId, userId, audience, scope, t + REFRESH_TOKEN_TTL_S);
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_S,
    refresh_token: refreshToken,
    scope,
  };
}

app.post('/token', cors, (req, res) => {
  const body = req.body || {};
  const auth = authenticateClient(req);
  if (auth.error) return res.status(401).json({ error: auth.error });
  const clientId = auth.client.client_id;

  if (body.grant_type === 'authorization_code') {
    if (!body.code || !body.code_verifier || !body.redirect_uri) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const row = db.prepare('SELECT * FROM codes WHERE code = ?').get(hashToken(body.code));
    // Delete on first sight: an authorization code is single-use whether or not
    // the rest of this request turns out to be valid.
    if (row) db.prepare('DELETE FROM codes WHERE code = ?').run(hashToken(body.code));
    if (!row || row.expires_at < now()) return res.status(400).json({ error: 'invalid_grant' });
    if (row.client_id !== clientId) return res.status(400).json({ error: 'invalid_grant' });
    if (row.redirect_uri !== body.redirect_uri) return res.status(400).json({ error: 'invalid_grant' });

    const challenge = crypto.createHash('sha256').update(body.code_verifier).digest('base64url');
    if (!timingSafeEqualStr(challenge, row.code_challenge)) {
      return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
    }
    return res.json(issueTokens(clientId, row.user_id, row.resource || RESOURCE, row.scope || 'timely'));
  }

  if (body.grant_type === 'refresh_token') {
    if (!body.refresh_token) return res.status(400).json({ error: 'invalid_request' });
    const h = hashToken(body.refresh_token);
    const row = db.prepare("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'refresh'").get(h);
    if (!row || row.expires_at < now() || row.client_id !== clientId) {
      return res.status(400).json({ error: 'invalid_grant' });
    }
    // Rotation: the presented refresh token dies here, per OAuth 2.1 for public clients.
    db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(h);
    return res.json(issueTokens(clientId, row.user_id, row.audience || RESOURCE, row.scope || 'timely'));
  }

  res.status(400).json({ error: 'unsupported_grant_type' });
});

// --- resource guard + proxy ------------------------------------------------

function unauthorized(res, description) {
  res.set(
    'WWW-Authenticate',
    `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource"` +
      (description ? `, error="invalid_token", error_description="${description}"` : '')
  );
  return res.status(401).json({ error: 'invalid_token', error_description: description || 'authorization required' });
}

function authorizeRequest(req, res, next) {
  const header = req.get('authorization') || '';
  if (!header.startsWith('Bearer ')) return unauthorized(res);
  const presented = header.slice(7).trim();

  // Path 1: the fixed token, so Claude Code keeps working, acting as one person.
  const staticToken = readStaticToken();
  if (staticToken && timingSafeEqualStr(presented, staticToken)) {
    if (!STATIC_TOKEN_USER) return unauthorized(res, 'STATIC_TOKEN_USER is not set');
    req.userId = STATIC_TOKEN_USER;
    return next();
  }

  // Path 2: an OAuth access token issued by this server.
  const row = db.prepare("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'access'").get(hashToken(presented));
  if (!row) return unauthorized(res, 'unknown token');
  if (row.expires_at < now()) return unauthorized(res, 'token expired');
  // RFC 8707 audience binding: a token minted for something else is not valid here.
  if (row.audience && row.audience !== RESOURCE) return unauthorized(res, 'token audience mismatch');
  req.userId = row.user_id;
  next();
}

// Each session belongs to the person who opened it. Clients may also send a
// protocol version newer than the upstream SDK accepts, so the version
// negotiated at initialize is enforced instead.
const sessions = new Map();
const MAX_TRACKED_SESSIONS = 500;

function rememberSession(sessionId, userId, version) {
  if (!sessionId) return;
  if (sessions.size >= MAX_TRACKED_SESSIONS) {
    sessions.delete(sessions.keys().next().value);
  }
  sessions.set(sessionId, { userId, version });
}

const sessionNotFound = (req, res) =>
  res.status(404).json({
    jsonrpc: '2.0',
    id: req.body?.id ?? null,
    error: { code: -32001, message: 'Session not found, start a new one' },
  });

// The upstream spawns one stdio child per session, and that child can stop
// answering while its process stays alive. Nothing below this layer notices, so
// without a stall timer the call hangs until the client gives up, and because
// the session outlives it, every later call on the same session hangs too.
class StallError extends Error {}

// Aborting the fetch signal does not reliably reject a read that is already
// parked, so the deadline is raced against the read rather than delegated to it.
function withDeadline(promise, ms) {
  if (!ms) return promise;
  return new Promise((resolve, reject) => {
    const handle = setTimeout(() => reject(new StallError()), ms);
    promise.then(
      (value) => {
        clearTimeout(handle);
        resolve(value);
      },
      (err) => {
        clearTimeout(handle);
        reject(err);
      }
    );
  });
}

// Terminating the session upstream kills the wedged child with it, so the next
// call gets a clean "no valid session" and the client re-initializes.
async function terminateUpstreamSession(sessionId) {
  if (!sessionId) return;
  sessions.delete(sessionId);
  try {
    await fetch(`${UPSTREAM}/mcp`, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
  } catch {
    // The session is being abandoned either way.
  }
}

// The MCP keeps the response open and sends as it goes, so this passes the
// data straight through instead of collecting it first. express.json() has
// already read the request body, so it has to be written out again here.
app.all('/mcp{/*path}', cors, authorizeRequest, async (req, res) => {
  const url = `${UPSTREAM}/mcp`;
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (['host', 'connection', 'content-length', 'authorization'].includes(key)) continue;
    // Only this server may say whose Timely token a call runs with.
    if (key.startsWith('x-timely-')) continue;
    headers[key] = v;
  }

  const rpcMethod =
    req.body && typeof req.body === 'object' ? req.body.method : undefined;
  const isInitialize = rpcMethod === 'initialize';
  const clientSessionId = req.get('mcp-session-id');
  const session = clientSessionId ? sessions.get(clientSessionId) : undefined;
  if (clientSessionId && session?.userId !== req.userId) return sessionNotFound(req, res);

  if (isInitialize) {
    // Negotiation happens in the body; the header would be rejected first.
    delete headers['mcp-protocol-version'];
  } else {
    if (session?.version) headers['mcp-protocol-version'] = session.version;
    else delete headers['mcp-protocol-version'];
  }

  let timelyToken;
  try {
    timelyToken = await timelyAccessToken(req.userId);
  } catch (err) {
    console.error(`Timely token renewal failed for user ${req.userId}: ${err.message}`);
  }
  if (!timelyToken) return unauthorized(res, 'Timely sign-in missing or expired, sign in again');
  headers['x-timely-token'] = timelyToken;
  headers['x-timely-account'] = String(TIMELY_ACCOUNT_ID);

  let body;
  if (!['GET', 'HEAD'].includes(req.method)) {
    body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
    headers['content-type'] = headers['content-type'] || 'application/json';
  }

  // The GET stream is idle by design and must never be cut; only calls that are
  // waiting on the child are watched.
  const watched = !['GET', 'HEAD', 'DELETE'].includes(req.method);
  const deadline = watched ? CALL_TIMEOUT_MS : 0;
  const abort = new AbortController();
  let reader;

  // A client that hangs up must release the upstream socket too, or idle GET
  // streams pile up until the server runs out of file descriptors.
  res.on('close', () => {
    abort.abort();
    reader?.cancel().catch(() => {});
  });

  try {
    const upstream = await withDeadline(
      fetch(url, {
        method: req.method,
        headers,
        body,
        duplex: 'half',
        signal: abort.signal,
      }),
      deadline
    );

    // The upstream answers an unknown or terminated session with 400, but the
    // spec reserves 404 for that case, and only 404 obliges the client to start
    // a new session. With 400 it reports a dead connection and stays stuck.
    if (upstream.status === 400 && clientSessionId) {
      const text = await upstream.text();
      if (text.includes('No valid session ID provided')) {
        sessions.delete(clientSessionId);
        return sessionNotFound(req, res);
      }
      return res.status(400).type('application/json').send(text);
    }

    res.status(upstream.status);
    upstream.headers.forEach((value, key) => {
      if (['content-encoding', 'transfer-encoding', 'connection'].includes(key.toLowerCase())) return;
      res.set(key, value);
    });
    if (!upstream.body) return res.end();

    const newSessionId = upstream.headers.get('mcp-session-id') || clientSessionId;

    // Small enough to buffer; everything else streams.
    if (isInitialize) {
      const text = await withDeadline(upstream.text(), deadline);
      const match = text.match(/"protocolVersion"\s*:\s*"([^"]+)"/);
      rememberSession(newSessionId, req.userId, match?.[1]);
      res.end(text);
      return;
    }
    reader = upstream.body.getReader();
    for (;;) {
      // The deadline covers each read, so it measures silence rather than the
      // total time a legitimately slow, chatty call is allowed to take.
      const { done, value } = await withDeadline(reader.read(), deadline);
      if (done) break;
      res.write(Buffer.from(value));
      if (typeof res.flush === 'function') res.flush();
    }
    res.end();
  } catch (err) {
    if (err instanceof StallError) {
      abort.abort();
      await terminateUpstreamSession(clientSessionId);
      console.error(`upstream silent for ${CALL_TIMEOUT_MS}ms, session terminated: ${clientSessionId || 'none'}`);
      if (!res.headersSent) {
        // 404 rather than an error body, because that is what obliges the
        // client to open a new session instead of reporting a dead one.
        sessionNotFound(req, res);
        return;
      }
      return res.end();
    }
    if (!res.headersSent) res.status(502).json({ error: 'upstream_unavailable' });
    else res.end();
  }
});

// Without these the browser falls back to the parent domain's icon.
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '7d' }));

app.get('/healthz', (_req, res) => res.type('text').send('ok'));

// Clients that show an icon for the connector look for it at the site root, not
// at /favicon.ico. With the root answering 404 JSON there is no markup to read
// an icon from, so they fall back to the registrable domain's favicon - which is
// a different site entirely. Serving real markup here is what fixes that.
app.get('/', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Timely MCP</title>
<meta name="description" content="MCP server for Timely time tracking.">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/icon.png" type="image/png">
<link rel="apple-touch-icon" href="/icon.png">
<style>
  :root{color-scheme:light dark;--fg:#150827;--muted:#6a6377;--bg:#fcf9ff}
  @media (prefers-color-scheme:dark){:root{--fg:#fcf9ff;--muted:#9a93a8;--bg:#150827}}
  body{font:15px/1.5 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg);
       display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:1.5rem}
  main{max-width:20rem}
  img{display:block;width:40px;height:40px;margin-bottom:1.25rem}
  h1{font-size:1rem;font-weight:600;margin:0 0 .25rem}
  p{color:var(--muted);margin:0}
</style></head><body>
  <main>
    <img src="/icon.png" alt="">
    <h1>Timely</h1>
    <p>MCP endpoint. Add it as a connector to use it.</p>
  </main>
</body></html>`);
});

// A CDN will happily cache a 404 for an asset path for an hour, so a file added
// after the first request stays missing long after it exists.
app.use((_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(404).json({ error: 'not_found' });
});

// Express's own handler prints the stack, with file paths, to whoever asked.
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'server_error' : 'invalid_request' });
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`timely-mcp auth server on 127.0.0.1:${PORT}`);
  console.log(`  issuer:   ${ISSUER}`);
  console.log(`  resource: ${RESOURCE}`);
  console.log(`  upstream: ${UPSTREAM}`);
  console.log(`  call timeout: ${CALL_TIMEOUT_MS}ms`);
  console.log(`  Timely account: ${TIMELY_ACCOUNT_ID}`);
});
