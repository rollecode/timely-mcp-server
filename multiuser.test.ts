// Runs the login server and the MCP against a fake Timely, signs people in the
// way claude.ai does, and checks every call runs with the caller's own token.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { Subprocess } from "bun";

const ACCOUNT = 12345;
const CLIENT_ID = "app-id";
const CLIENT_SECRET = "app-secret";
const STATIC_TOKEN = "static-token";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

const people: Record<string, { token: string; accounts: number[]; user?: { id: number; name: string } }> = {
  "code-alice": { token: "tok-alice", accounts: [ACCOUNT], user: { id: 1, name: "Alice" } },
  "code-bob": { token: "tok-bob", accounts: [ACCOUNT], user: { id: 2, name: "Bob" } },
  "code-eve": { token: "tok-eve", accounts: [999] },
};
const byToken = (token: string) => Object.values(people).find((p) => `Bearer ${p.token}` === token);
const seenTokens: string[] = [];

const port = () => 20000 + Math.floor(Math.random() * 20000);
const AUTH_PORT = port();
const MCP_PORT = AUTH_PORT + 1;
const ISSUER = `http://127.0.0.1:${AUTH_PORT}`;
const configDir = mkdtempSync(join(tmpdir(), "timely-mcp-test-"));
let timely: ReturnType<typeof Bun.serve>;
const children: Subprocess[] = [];

beforeAll(async () => {
  timely = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/1.1/oauth/token") {
        const body = await req.json();
        const person = people[body.code];
        if (body.client_id !== CLIENT_ID || body.client_secret !== CLIENT_SECRET || !person) {
          return new Response("bad", { status: 401 });
        }
        return Response.json({ access_token: person.token, refresh_token: `r-${person.token}`, token_type: "Bearer" });
      }

      const person = byToken(req.headers.get("authorization") ?? "");
      if (!person) {
        return new Response("no", { status: 401 });
      }
      seenTokens.push(person.token);
      if (url.pathname === "/1.1/accounts") {
        return Response.json(person.accounts.map((id) => ({ id })));
      }
      if (url.pathname === `/1.1/${ACCOUNT}/users/current` && person.user) {
        return Response.json(person.user);
      }
      return new Response("not found", { status: 404 });
    },
  });

  const base = `http://127.0.0.1:${timely.port}`;
  writeFileSync(join(configDir, "token"), STATIC_TOKEN);
  children.push(
    Bun.spawn(["bun", "server.ts", "--transport", "http", "--port", String(MCP_PORT)], {
      env: { ...process.env, TIMELY_BASE: base },
      stderr: "ignore",
    }),
    Bun.spawn(["node", "auth-server.cjs"], {
      env: {
        ...process.env,
        PORT: String(AUTH_PORT),
        UPSTREAM: `http://127.0.0.1:${MCP_PORT}`,
        ISSUER,
        CONFIG_DIR: configDir,
        TIMELY_BASE: base,
        TIMELY_CLIENT_ID: CLIENT_ID,
        TIMELY_CLIENT_SECRET: CLIENT_SECRET,
        TIMELY_ACCOUNT_ID: String(ACCOUNT),
        STATIC_TOKEN_USER: "1",
      },
      stdout: "ignore",
    }),
  );

  for (let i = 0; i < 50; i++) {
    const up = await Promise.all([
      fetch(`${ISSUER}/healthz`).then((r) => r.ok, () => false),
      fetch(`http://127.0.0.1:${MCP_PORT}/`).then(() => true, () => false),
    ]);
    if (up.every(Boolean)) {
      return;
    }
    await Bun.sleep(100);
  }
  throw new Error("servers did not start");
});

afterAll(() => {
  children.forEach((c) => c.kill());
  timely?.stop();
  rmSync(configDir, { recursive: true, force: true });
});

async function register(redirect: string, name?: string): Promise<string> {
  const client = await fetch(`${ISSUER}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  }).then((r) => r.json());
  return client.client_id;
}

/** Opens the approval page the way a browser does. */
async function openApproval(clientId: string, redirect: string, challenge: string) {
  const authorize = new URL(`${ISSUER}/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "claude-state",
  })) {
    authorize.searchParams.set(k, v);
  }

  const page = await fetch(authorize, { redirect: "manual" });
  const html = await page.text();
  const fields = [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)];
  return {
    page,
    html,
    cookie: (page.headers.get("set-cookie") ?? "").split(";")[0],
    form: Object.fromEntries(fields.map(([, name, value]) => [name, value])) as Record<string, string>,
  };
}

function answer(form: Record<string, string>, cookie: string, decision: "allow" | "cancel") {
  return fetch(`${ISSUER}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie },
    body: new URLSearchParams({ ...form, decision }),
  });
}

async function stateAfterAllow(redirect = REDIRECT) {
  const { form, cookie } = await openApproval(await register(redirect), redirect, "x");
  const toTimely = new URL((await answer(form, cookie, "allow")).headers.get("location")!);
  return { state: toTimely.searchParams.get("state")!, cookie };
}

function callback(timelyCode: string, state: string, cookie = "") {
  return fetch(`${ISSUER}/callback?code=${timelyCode}&state=${state}`, { redirect: "manual", headers: { cookie } });
}

/** Walks the sign-in the way claude.ai does; Timely's own login page is skipped. */
async function signIn(timelyCode: string): Promise<Response> {
  const clientId = await register(REDIRECT);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const { form, cookie } = await openApproval(clientId, REDIRECT, challenge);

  const toTimely = new URL((await answer(form, cookie, "allow")).headers.get("location")!);
  expect(toTimely.pathname).toBe("/1.1/oauth/authorize");
  expect(toTimely.searchParams.get("client_id")).toBe(CLIENT_ID);
  expect(toTimely.searchParams.get("redirect_uri")).toBe(`${ISSUER}/callback`);

  const back = await callback(timelyCode, toTimely.searchParams.get("state")!, cookie);
  if (back.status !== 302) {
    return back;
  }
  const toClaude = new URL(back.headers.get("location")!);
  expect(toClaude.searchParams.get("state")).toBe("claude-state");

  return fetch(`${ISSUER}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: toClaude.searchParams.get("code")!,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: clientId,
    }),
  });
}

async function accessToken(timelyCode: string): Promise<string> {
  const res = await signIn(timelyCode);
  expect(res.status).toBe(200);
  return (await res.json()).access_token;
}

function mcp(token: string, body: unknown, sessionId?: string, extra: Record<string, string> = {}) {
  return fetch(`${ISSUER}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      ...extra,
    },
    body: JSON.stringify(body),
  });
}

async function openSession(token: string): Promise<string> {
  const res = await mcp(token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  expect(res.status).toBe(200);
  await res.text();
  const sessionId = res.headers.get("mcp-session-id")!;
  await (await mcp(token, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId)).text();
  return sessionId;
}

async function callMe(token: string, sessionId: string, extra?: Record<string, string>) {
  const res = await mcp(
    token,
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "timely_me", arguments: {} } },
    sessionId,
    extra,
  );
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  return { status: res.status, result: data ? JSON.parse(data.slice(6)) : JSON.parse(text) };
}

test("each person's calls use their own Timely token", async () => {
  const alice = await accessToken("code-alice");
  const bob = await accessToken("code-bob");
  const aliceSession = await openSession(alice);
  const bobSession = await openSession(bob);

  seenTokens.length = 0;
  const a = await callMe(alice, aliceSession);
  expect(a.result.result.content[0].text).toContain(`"account_id":"${ACCOUNT}"`);
  expect(seenTokens).toEqual(["tok-alice"]);

  seenTokens.length = 0;
  await callMe(bob, bobSession);
  expect(seenTokens).toEqual(["tok-bob"]);
});

test("a client cannot pick the Timely token itself", async () => {
  const alice = await accessToken("code-alice");
  const session = await openSession(alice);
  seenTokens.length = 0;
  await callMe(alice, session, { "x-timely-token": "tok-bob", "x-timely-account": "999" });
  expect(seenTokens).toEqual(["tok-alice"]);
});

test("one person cannot use another person's session", async () => {
  const alice = await accessToken("code-alice");
  const bob = await accessToken("code-bob");
  const aliceSession = await openSession(alice);
  seenTokens.length = 0;
  const res = await callMe(bob, aliceSession);
  expect(res.status).toBe(404);
  expect(seenTokens).toEqual([]);
});

test("people outside the account are refused", async () => {
  const res = await signIn("code-eve");
  expect(res.status).toBe(403);
});

test("the fixed token acts as its configured person", async () => {
  await accessToken("code-alice");
  const session = await openSession(STATIC_TOKEN);
  seenTokens.length = 0;
  await callMe(STATIC_TOKEN, session);
  expect(seenTokens).toEqual(["tok-alice"]);
});

test("no token, no access", async () => {
  const res = await fetch(`${ISSUER}/mcp`, { method: "POST", body: "{}" });
  expect(res.status).toBe(401);
});

test("Timely tokens are not stored in plain text", () => {
  const db = new Database(join(configDir, "oauth.db"), { readonly: true });
  const rows = db.query("SELECT timely_tokens FROM users").all() as { timely_tokens: string }[];
  db.close();
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.timely_tokens).not.toContain("tok-");
    expect(Buffer.from(row.timely_tokens, "base64").toString("latin1")).not.toContain("tok-");
  }
});

test("a Timely sign-in cannot be replayed", async () => {
  const { state, cookie } = await stateAfterAllow();
  expect((await callback("code-alice", state, cookie)).status).toBe(302);
  expect((await callback("code-alice", state, cookie)).status).toBe(400);
  expect((await callback("code-alice", "made-up", cookie)).status).toBe(400);
});

test("nobody is sent to Timely before seeing who asks and where access goes", async () => {
  const redirect = "https://claude.ai@attacker.example/cb";
  const { page, html } = await openApproval(await register(redirect, "<b>Claude</b>"), redirect, "x");
  expect(page.status).toBe(200);
  expect(page.headers.get("location")).toBeNull();
  expect(page.headers.get("x-frame-options")).toBe("DENY");
  expect(html).toContain("&lt;b&gt;Claude&lt;/b&gt;");
  expect(html).not.toContain("<b>Claude</b>");
  expect(html).toContain("<strong>attacker.example</strong>");
});

test("an approval counts only from the browser that saw the page", async () => {
  const clientId = await register(REDIRECT);
  const { form, cookie } = await openApproval(clientId, REDIRECT, "x");
  const other = await openApproval(clientId, REDIRECT, "x");
  expect((await answer(form, "", "allow")).status).toBe(403);
  expect((await answer(form, other.cookie, "allow")).status).toBe(403);
  expect((await answer({ ...form, code_challenge: "y" }, cookie, "allow")).status).toBe(403);
  expect((await answer(form, cookie, "allow")).status).toBe(302);
});

test("a Timely link sent to somebody else gives no code", async () => {
  const attacker = await stateAfterAllow("https://attacker.example/cb");
  const withoutCookie = await callback("code-alice", attacker.state);
  expect(withoutCookie.status).toBe(400);
  expect(withoutCookie.headers.get("location")).toBeNull();

  const again = await stateAfterAllow("https://attacker.example/cb");
  const victim = await stateAfterAllow();
  expect((await callback("code-alice", again.state, victim.cookie)).status).toBe(400);
});

test("cancel gives the client no code", async () => {
  const { form, cookie } = await openApproval(await register(REDIRECT), REDIRECT, "x");
  const back = new URL((await answer(form, cookie, "cancel")).headers.get("location")!);
  expect(back.searchParams.get("error")).toBe("access_denied");
  expect(back.searchParams.get("state")).toBe("claude-state");
  expect(back.searchParams.get("code")).toBeNull();
});

test("a broken request does not reveal server paths", async () => {
  const res = await fetch(`${ISSUER}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{broken",
  });
  expect(res.status).toBe(400);
  expect(await res.text()).not.toContain("node_modules");
});

test("a client hanging up closes the upstream stream too", async () => {
  let upstreamClosed!: () => void;
  const closed = new Promise<void>((resolve) => (upstreamClosed = resolve));
  const upstream = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": open\n\n");
    req.socket.on("close", upstreamClosed);
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const authPort = port();
  const auth = Bun.spawn(["node", "auth-server.cjs"], {
    env: {
      ...process.env,
      PORT: String(authPort),
      UPSTREAM: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      ISSUER,
      CONFIG_DIR: configDir,
      TIMELY_BASE: `http://127.0.0.1:${timely.port}`,
      TIMELY_CLIENT_ID: CLIENT_ID,
      TIMELY_CLIENT_SECRET: CLIENT_SECRET,
      TIMELY_ACCOUNT_ID: String(ACCOUNT),
      STATIC_TOKEN_USER: "1",
    },
    stdout: "ignore",
  });
  try {
    for (let i = 0; i < 50 && !(await fetch(`http://127.0.0.1:${authPort}/healthz`).then((r) => r.ok, () => false)); i++) {
      await Bun.sleep(100);
    }
    const abort = new AbortController();
    const res = await fetch(`http://127.0.0.1:${authPort}/mcp`, {
      headers: { authorization: `Bearer ${STATIC_TOKEN}`, accept: "text/event-stream" },
      signal: abort.signal,
    });
    await res.body!.getReader().read();
    abort.abort();
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("upstream socket still open")), 2000));
    await Promise.race([closed, timeout]);
  } finally {
    auth.kill();
    upstream.close();
  }
});

test("a session left idle is closed", async () => {
  const mcpPort = port();
  const server = Bun.spawn(["bun", "server.ts", "--transport", "http", "--port", String(mcpPort)], {
    env: { ...process.env, SESSION_IDLE_MS: "200" },
    stderr: "ignore",
  });
  try {
    const url = `http://127.0.0.1:${mcpPort}/mcp`;
    for (let i = 0; i < 50 && !(await fetch(url.replace("/mcp", "/")).then(() => true, () => false)); i++) {
      await Bun.sleep(100);
    }
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-timely-token": "tok-alice",
      "x-timely-account": String(ACCOUNT),
    };
    const init = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      }),
    });
    const session = init.headers.get("mcp-session-id")!;
    await init.text();
    expect(session).toBeTruthy();

    await Bun.sleep(1500);
    const ping = await fetch(url, {
      method: "POST",
      headers: { ...headers, "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    await ping.text();
    expect(ping.status).toBe(404);
  } finally {
    server.kill();
  }
});
