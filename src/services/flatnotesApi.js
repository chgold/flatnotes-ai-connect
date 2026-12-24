'use strict';
/**
 * flatnotes upstream client (flatnotes REST API, verified live on flatnotes v5.5.5). READ ONLY: GET requests to a fixed allow-list of paths. The one exception is the login of the single account (POST /api/token), only in password mode.
 *
 * ENV (operator only, never taken from a tool call):
 *   FLATNOTES_BASE_URL       e.g. https://notes.example.com
 *   FLATNOTES_USERNAME / FLATNOTES_PASSWORD
 *                            the ONE flatnotes account (password mode). flatnotes has no roles and no API keys: the account can write, so the GET allow-list below is the read-only guarantee. Memory only, never returned or logged.
 *                            Best setup: a second flatnotes process on the same notes folder with FLATNOTES_AUTH_TYPE=read_only, bound to 127.0.0.1 (verified live: POST / PATCH / DELETE / token answer 405 there, no credentials needed).
 *                            totp mode is refused (the sidecar cannot answer a one-time code).
 *   FLATNOTES_HIDDEN_TAGS    optional, comma separated tag names or globs (private, secret-*): notes with such a tag do not exist for the agent, the tags are not listed or counted
 *   FLATNOTES_HIDDEN_TITLES  optional, comma separated note titles or globs (Payroll*): these notes do not exist for the agent
 *
 * ISOLATION (verified live, Deep Research round): flatnotes has ONE account for ALL notes, so everything the agent may see is decided here:
 *   1. GET-only allow-list + operator hide-lists (hidden = dropped from every list and the same 404 as a missing note; hidden tags are computed through flatnotes' own #tag search, and again from the note's own text).
 *   2. Redaction: a line that mentions a credential is replaced, secret-like URL query parameters and user:password@ in URLs inside the text are masked; the flatnotes search highlights are never returned (verified live: they quote the matching line, credential or not).
 *   3. No search oracle: flatnotes searches the raw text, so a hit is kept only when every plain word also appears in the title or the redacted text the agent may see.
 *   4. Counts (tags, overview) come from the visible notes only; flatnotes' /api/tags lists tags of hidden notes (verified live) and is only used to find candidates.
 * Never requested: every write route, attachments (binary, can be anything), the UI routes. Redirects are never followed; answers are size-capped; timeouts everywhere.
 */
const fetch = require('node-fetch');

const TIMEOUT_MS = 15000;
const MAX_BYTES = 8 * 1024 * 1024;
const CONTENT_CAP = 20000;
const MAX_TAGS = 200;
const fail = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });
const bad = (m) => fail(m, 'validation_error', 422);
const notFound = () => fail('Not found', 'not_found', 404);

const SECRET_PARAM_RE = /(pass(?:word|wd)?|secret|token|api[_-]?key|apikey|private[_-]?key|credential|signature|sig|auth|session|jwt|otp|code|key)$/i;
const SECRET_LINE_RE = /(pass(?:word|wd)?|secret|token|api[_ -]?key|private[_ -]?key|credential|recovery[_ -]?code|seed phrase)/i;
const TAGS_RE = /(?:(?<=^#)|(?<=\s#))[a-zA-Z0-9_-]+(?=\s|$)/gm;   // the regex flatnotes itself uses
const CODEBLOCK_RE = /`{1,3}.*?`{1,3}/gs;
const arr = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
const cap = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + '…' : s);
const globRe = (g) => new RegExp('^' + g.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
const iso = (t) => (typeof t === 'number' ? new Date(t * 1000).toISOString() : t);

const v = {
  title(val, k = 'title') {
    if (typeof val !== 'string' || val.length < 1 || val.length > 200 || val !== val.trim()) throw bad(`${k} must be a note title (1-200 characters, no leading / trailing spaces)`);
    if (/[<>:"/\\|?*\x00-\x1f\x7f]/.test(val) || val === '.' || val === '..') throw bad(`${k} contains characters a note title cannot have`); // eslint-disable-line no-control-regex
    return val;
  },
  text(val, k, max = 200, min = 1) {
    if (typeof val !== 'string' || val.length < min || val.length > max) throw bad(`${k} must be a string of ${min} to ${max} characters`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) throw bad(`${k} contains control characters`); // eslint-disable-line no-control-regex
    return val;
  },
  int(val, k, min, max) { const n = typeof val === 'string' && /^-?\d{1,9}$/.test(val) ? Number(val) : val; if (!Number.isInteger(n) || n < min || n > max) throw bad(`${k} must be an integer ${min}..${max}`); return n; },
  tag(val, k = 'tag') { if (typeof val !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(val)) throw bad(`${k} must be a tag name (letters, digits, _ -, 1-64 characters)`); return val.toLowerCase(); },
  sort(val) { if (!['title', 'lastModified'].includes(val)) throw bad('sort must be title or lastModified'); return val; },
  order(val) { if (!['asc', 'desc'].includes(val)) throw bad('order must be asc or desc'); return val; },
};

/** mask a URL found inside text: no user:password@, secret-like query parameter values and fragment parameters masked. */
function maskUrl(u) {
  try {
    const p = new URL(u); p.username = ''; p.password = '';
    for (const k of [...p.searchParams.keys()]) if (SECRET_PARAM_RE.test(k)) p.searchParams.set(k, '[redacted]');
    if (p.hash && /(token|key|secret|password|auth|code)=/i.test(p.hash)) p.hash = '#[redacted]';
    return decodeURIComponent(p.toString());
  } catch (_e) { return '[unparseable url]'; }
}
/** note text as the agent may see it: a line that mentions a credential (outside its URLs) is replaced as a whole, URLs in the other lines are masked. */
const URL_RE = /https?:\/\/[^\s<>)\]"']+/g;
function safeContent(t) {
  return String(t || '').split('\n').map((l) => (SECRET_LINE_RE.test(l.replace(URL_RE, ' ')) ? '[line redacted: looks like a credential]' : l.replace(URL_RE, maskUrl))).join('\n');
}
/** tags of a note: the same extraction flatnotes does (code spans excluded, lower case). */
function tagsOf(content) { return [...new Set((String(content || '').replace(CODEBLOCK_RE, '').match(TAGS_RE) || []).map((x) => x.toLowerCase()))].sort(); }
const stem = (w) => w.replace(/(ing|ed|es|s|ly)$/, '');
/** plain terms of a flatnotes search term (#tag and field:/operator terms are left to flatnotes). */
const plainTerms = (q) => String(q || '').split(/\s+/).filter((t) => t && !/^[#!+-]|^(AND|OR|NOT)$/i.test(t) && !/:/.test(t)).map((t) => t.replace(/^"|"$/g, '').replace(/[*?()]/g, '').toLowerCase()).filter((t) => t.length > 0);

function createClient(env = process.env) {
  const cfg = () => ({ base: String(env.FLATNOTES_BASE_URL || '').replace(/\/+$/, ''), user: env.FLATNOTES_USERNAME || '', pass: env.FLATNOTES_PASSWORD || '', hiddenTags: list(env.FLATNOTES_HIDDEN_TAGS).map(globRe), hiddenTitles: list(env.FLATNOTES_HIDDEN_TITLES).map(globRe) });
  const hiddenAny = (c) => c.hiddenTags.length > 0 || c.hiddenTitles.length > 0;
  const tagHidden = (c, t) => c.hiddenTags.some((re) => re.test(String(t)));
  const titleHidden = (c, t) => c.hiddenTitles.some((re) => re.test(String(t)));

  const ALLOWED_GET = [/^\/health$/, /^\/api\/config$/, /^\/api\/search$/, /^\/api\/tags$/, /^\/api\/notes\/[^/]{1,700}$/];
  let jwt = null; let modeAt = 0; let mode = null;
  async function send(method, p, query, { body, auth = false } = {}) {
    const c = cfg();
    if (!c.base) throw fail('FLATNOTES_BASE_URL is not configured', 'config_error', 500);
    const q = new URLSearchParams();
    for (const [k, val] of Object.entries(query || {})) if (val !== undefined && val !== null && val !== '') q.set(k, String(val));
    const baseUrl = new URL(c.base); const parsed = new URL(c.base + p + (q.toString() ? `?${q}` : ''));
    if (parsed.pathname !== baseUrl.pathname.replace(/\/+$/, '') + p || parsed.origin !== baseUrl.origin) throw bad('refused: the request path would leave the intended API endpoint');
    const headers = { Accept: 'application/json' }; if (auth && jwt) headers.Authorization = `Bearer ${jwt}`; if (body !== undefined) headers['Content-Type'] = 'application/json';
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try { res = await fetch(parsed.toString(), { method, redirect: 'manual', signal: ctl.signal, headers, body: body !== undefined ? JSON.stringify(body) : undefined }); } catch (e) { clearTimeout(timer); throw fail(e.name === 'AbortError' ? 'flatnotes did not answer in time' : 'flatnotes is not reachable', 'flatnotes_unreachable', 502); }
    try {
      if ([301, 302, 303, 307, 308].includes(res.status)) throw fail(`flatnotes answered a redirect (${res.status})`, 'flatnotes_error', 502);
      const chunks = []; let n = 0; let over = false;
      await new Promise((resolve, reject) => {
        res.body.on('data', (d) => { if (over) return; if (n + d.length > MAX_BYTES) { over = true; res.body.destroy(); reject(fail(`flatnotes answer is larger than ${MAX_BYTES} bytes`, 'too_large', 413)); return; } n += d.length; chunks.push(d); });
        res.body.on('end', resolve); res.body.on('close', resolve); res.body.on('error', (e) => (over ? resolve() : reject(e)));
      });
      const text = Buffer.concat(chunks).toString('utf8'); let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (_e) { json = null; }
      return { status: res.status, json, text };
    } catch (e) { if (e.code) throw e; throw fail('flatnotes answer could not be read', 'flatnotes_error', 502); } finally { clearTimeout(timer); }
  }
  /** the authentication mode of the flatnotes server (GET /api/config), cached 10 minutes. totp is refused. */
  async function authMode() {
    if (mode && Date.now() - modeAt < 600000) return mode;
    const r = await send('GET', '/api/config'); if (r.status !== 200 || !r.json) throw fail(`flatnotes answered HTTP ${r.status}`, 'flatnotes_error', 502);
    const m = String(r.json.authType || ''); if (!['none', 'read_only', 'password'].includes(m)) throw fail(`flatnotes auth type "${m}" is not supported (use password, or a read_only instance)`, 'config_error', 500);
    mode = m; modeAt = Date.now(); return m;
  }
  async function login() {
    const c = cfg(); if (!c.user || !c.pass) throw fail('FLATNOTES_USERNAME / FLATNOTES_PASSWORD are not configured', 'config_error', 500);
    const r = await send('POST', '/api/token', null, { body: { username: c.user, password: c.pass } });
    if (r.status !== 200 || !r.json || !r.json.access_token) throw fail('flatnotes refused the login', 'upstream_auth_error', 502);
    jwt = r.json.access_token;
  }
  async function get(p, query, { retried = false } = {}) {
    if (!ALLOWED_GET.some((re) => re.test(p))) throw fail('internal: path not allowed', 'internal_error', 500);
    const needAuth = p !== '/health' && p !== '/api/config' && (await authMode()) === 'password';
    if (needAuth && !jwt) await login();
    const r = await send('GET', p, query, { auth: needAuth });
    if (r.status === 401 && needAuth && !retried) { jwt = null; return get(p, query, { retried: true }); }
    return r;
  }
  const upstream = (r) => {
    if (r.status === 200) return r.json;
    if (r.status === 400) throw notFound();                       // flatnotes answers 400 for an invalid title: the same answer as a missing note
    if (r.status === 401 || r.status === 403) throw fail('flatnotes refused the login', 'upstream_auth_error', 502);
    if (r.status === 404) throw notFound();
    if (r.status === 422) throw bad('flatnotes refused the parameters');
    throw fail(`flatnotes answered HTTP ${r.status}`, 'flatnotes_error', 502);
  };

  /** titles hidden by tag: the notes flatnotes itself finds for every hidden tag (expanded from /api/tags). */
  async function hiddenByTag(c) {
    if (!c.hiddenTags.length) return new Set();
    const tags = arr(upstream(await get('/api/tags'))).filter((t) => tagHidden(c, t)); const out = new Set();
    for (const t of tags.slice(0, MAX_TAGS)) for (const h of arr(upstream(await get('/api/search', { term: `#${t}`, limit: 1000 })))) out.add(h.title);
    return out;
  }
  const searchRaw = async (term, sort, order, limit) => arr(upstream(await get('/api/search', { term, sort, order, limit })));
  const noteOut = (n) => {
    const full = safeContent(n.content); const tags = tagsOf(n.content);
    return { title: n.title, last_modified: iso(n.lastModified), tags, content: cap(full, CONTENT_CAP), content_length: full.length, truncated: full.length > CONTENT_CAP, _full: full };
  };
  return {
    cfg, hiddenAny, tagHidden, safeContent, tagsOf, authMode,
    health: async () => { const r = await send('GET', '/health'); if (r.status !== 200) throw fail(`flatnotes answered HTTP ${r.status}`, 'flatnotes_error', 502); return { ok: true }; },
    /** all visible notes {title, last_modified}, in the order asked. */
    notes: async ({ sort = 'lastModified', order = 'desc' } = {}) => { const c = cfg(); const hid = await hiddenByTag(c); return (await searchRaw('*', sort, order, undefined)).filter((h) => !titleHidden(c, h.title) && !hid.has(h.title)).map((h) => ({ title: h.title, last_modified: iso(h.lastModified) })); },
    /** a visible note, redacted (hidden by title, by tag or missing = the same 404). */
    note: async (title) => {
      const c = cfg(); const t = v.title(title); if (titleHidden(c, t)) throw notFound();
      const n = upstream(await get(`/api/notes/${encodeURIComponent(t)}`)); if (!n || tagsOf(n.content).some((x) => tagHidden(c, x))) throw notFound();
      const o = noteOut(n); o.tags = o.tags.filter((x) => !tagHidden(c, x)); return o;
    },
    /** tag -> visible titles, built from flatnotes' own #tag search for every visible tag; tags used only by hidden notes disappear. */
    tagMap: async () => {
      const c = cfg(); const hid = await hiddenByTag(c); const all = arr(upstream(await get('/api/tags'))).filter((t) => !tagHidden(c, t)); const map = new Map(); let truncated = all.length > MAX_TAGS;
      for (const t of all.slice(0, MAX_TAGS)) { const titles = arr(upstream(await get('/api/search', { term: `#${t}`, limit: 1000 }))).filter((h) => !titleHidden(c, h.title) && !hid.has(h.title)).map((h) => ({ title: h.title, last_modified: iso(h.lastModified) })); if (titles.length) map.set(t, titles); }
      return { map, truncated };
    },
    /** search with no oracle: flatnotes hits are checked against the redacted visible text. Up to 50 hits. */
    search: async (term, { sort, order } = {}) => {
      const c = cfg(); const hid = await hiddenByTag(c); const hits = (await searchRaw(term, sort, order, 100)).filter((h) => !titleHidden(c, h.title) && !hid.has(h.title)).slice(0, 50);
      const terms = plainTerms(term); const out = [];
      for (let i = 0; i < hits.length; i += 5) {
        await Promise.all(hits.slice(i, i + 5).map(async (h) => {
          let n; try { n = upstream(await get(`/api/notes/${encodeURIComponent(h.title)}`)); } catch (e) { if (e.statusCode === 404) return; throw e; }
          if (!n || tagsOf(n.content).some((x) => tagHidden(c, x))) return;
          const full = safeContent(n.content); const vis = (h.title + '\n' + full).toLowerCase();
          if (!terms.every((x) => vis.includes(x) || vis.includes(stem(x)))) return;
          const lf = full.toLowerCase(); const t0 = terms.find((x) => lf.includes(x)); const at = t0 ? Math.max(0, lf.indexOf(t0) - 60) : 0; const body = full;
          out.push({ title: h.title, last_modified: iso(h.lastModified), tags: tagsOf(n.content).filter((x) => !tagHidden(c, x)), snippet: cap(body.slice(at, at + 160).replace(/\s+/g, ' ').trim(), 160), _i: out.length });
        }));
      }
      const order2 = new Map(hits.map((h, i) => [h.title, i])); out.sort((a, b) => order2.get(a.title) - order2.get(b.title)); return out.map(({ _i, ...r }) => r);
    },
  };
}

module.exports = { createClient, v, fail, bad, arr, cap, safeContent, tagsOf, maskUrl, plainTerms, CONTENT_CAP };
