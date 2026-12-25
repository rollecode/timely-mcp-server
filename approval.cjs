// The page that asks before anyone is sent to Timely. Timely sees the same app
// for every client and does not ask again, so this is the only place where a
// person learns who gets access.

'use strict';

const crypto = require('crypto');

const COOKIE = '__Host-timely-mcp-browser';
const COOKIE_TTL_MS = 10 * 60 * 1000;
const COOKIE_PATTERN = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`);

function readBrowser(req) {
  return (req.get('cookie') || '').match(COOKIE_PATTERN)?.[1] ?? null;
}

// Reused when present, so two open tabs do not cancel each other.
function rememberBrowser(req, res) {
  const browser = readBrowser(req) ?? crypto.randomBytes(32).toString('base64url');
  res.cookie(COOKIE, browser, { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: COOKIE_TTL_MS });
  return browser;
}

// Ties the form to this browser and to exactly what the page showed.
function approvalToken(browser, { client_id, redirect_uri, code_challenge }) {
  return crypto
    .createHmac('sha256', browser)
    .update(JSON.stringify([client_id, redirect_uri, code_challenge]))
    .digest('base64url');
}

function isApproved(browser, params) {
  if (!browser) {
    return false;
  }
  const expected = Buffer.from(approvalToken(browser, params));
  const given = Buffer.from(String(params.approval || ''));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

function noFraming(res) {
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', "frame-ancestors 'none'");
  res.set('Cache-Control', 'no-store');
}

function approvalBody({ clientName, redirectUri, fields, escapeHtml }) {
  const hidden = Object.entries(fields)
    .filter(([, value]) => value)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join('\n      ');
  const who = clientName ? `An app calling itself ${escapeHtml(clientName)}` : 'An app without a name';
  return `<form method="POST" action="/authorize">
      ${hidden}
      <p>${who} wants to use Timely as you. It can read and change what you can: hours, clients, projects and rates.</p>
      <p>Access goes to <strong>${escapeHtml(new URL(redirectUri).host)}</strong></p>
      <p>Allow this only if you started it yourself.</p>
      <button type="submit" name="decision" value="allow">Allow</button>
      <button type="submit" name="decision" value="cancel" class="quiet">Cancel</button>
    </form>`;
}

module.exports = { approvalBody, approvalToken, isApproved, noFraming, readBrowser, rememberBrowser };
