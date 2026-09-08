const express = require('express');
const fetch = require('node-fetch');

/**
 * Flatnotes sidecar over its REST API. Verified gotchas from source
 * (dullage/flatnotes, FastAPI):
 *  - AUTH: JWT via POST /api/token with a JSON body {username,password} (NOT an
 *    OAuth2 form) -> {access_token, token_type}. Then Authorization: Bearer <token>.
 *    We cache the token and re-login on 401. With FLATNOTES_AUTH_TYPE=none the
 *    token endpoint does not exist and no auth is needed.
 *  - Notes are identified by TITLE in the path (no ids). There is NO GET /api/notes
 *    list endpoint — list all via GET /api/search?term=*.
 *  - JSON keys are camelCase: newTitle, newContent, lastModified.
 *  - Base path /api/, default port 8080, JSON responses.
 *
 * Env:
 *   FLATNOTES_BASE_URL   e.g. http://localhost:8080
 *   FLATNOTES_USERNAME   (omit for auth_type=none)
 *   FLATNOTES_PASSWORD
 */
function baseUrl() {
  const u = process.env.FLATNOTES_BASE_URL;
  if (!u) throw new Error('FLATNOTES_BASE_URL not set');
  return u.replace(/\/$/, '');
}

let cachedToken = null;
async function login() {
  const { FLATNOTES_USERNAME: u, FLATNOTES_PASSWORD: p } = process.env;
  if (!u || !p) throw new Error('FLATNOTES_USERNAME / FLATNOTES_PASSWORD not set');
  const res = await fetch(`${baseUrl()}/api/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ username: u, password: p }),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(text ? text.slice(0, 300) : `Flatnotes login ${res.status}`);
    err.statusCode = res.status; err.code = 'flatnotes_auth_error';
    throw err;
  }
  cachedToken = JSON.parse(text).access_token;
  return cachedToken;
}

async function flatnotes(path, { method = 'GET', body, query, auth = false, _retried = false } = {}) {
  const headers = { Accept: 'application/json' };
  if (auth || cachedToken || process.env.FLATNOTES_USERNAME) {
    if (!cachedToken && (auth || process.env.FLATNOTES_USERNAME)) { try { await login(); } catch (e) { if (auth) throw e; } }
    if (cachedToken) headers.Authorization = `Bearer ${cachedToken}`;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const qs = query ? '?' + new URLSearchParams(
    Object.entries(query).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])
  ).toString() : '';
  const res = await fetch(`${baseUrl()}/api${path}${qs}`, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !_retried && (auth || process.env.FLATNOTES_USERNAME)) {
    cachedToken = null; await login(); return flatnotes(path, { method, body, query, auth, _retried: true });
  }
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(text ? text.slice(0, 300) : `Flatnotes ${res.status}`);
    err.statusCode = res.status; err.code = 'flatnotes_error';
    throw err;
  }
  if (!text) return { ok: true };
  try { return JSON.parse(text); } catch (_e) { return { raw: text }; }
}

const tools = [
  {
    name: 'flatnotes.listNotes',
    description: 'List all notes (via search term=*). Optional sort (score|title|lastModified), order, limit.',
    input_schema: { type: 'object', properties: { sort: { type: 'string' }, order: { type: 'string' }, limit: { type: 'integer' } } },
    required_scope: 'read',
    handler: (p) => flatnotes('/search', { query: { term: '*', sort: p.sort || 'lastModified', order: p.order || 'desc', limit: p.limit } }),
  },
  {
    name: 'flatnotes.getNote',
    description: 'Get a note by title (no .md extension).',
    input_schema: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => flatnotes(`/notes/${encodeURIComponent(p.title)}`),
  },
  {
    name: 'flatnotes.createNote',
    description: 'Create a note. title required; content optional.',
    input_schema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, content: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => flatnotes('/notes', { method: 'POST', auth: true, body: { title: p.title, content: p.content } }),
  },
  {
    name: 'flatnotes.updateNote',
    description: 'Update a note by title. Provide newTitle and/or newContent (camelCase).',
    input_schema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, newTitle: { type: 'string' }, newContent: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => flatnotes(`/notes/${encodeURIComponent(p.title)}`, { method: 'PATCH', auth: true, body: { newTitle: p.newTitle, newContent: p.newContent } }),
  },
  {
    name: 'flatnotes.deleteNote',
    description: 'Delete a note by title.',
    input_schema: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => flatnotes(`/notes/${encodeURIComponent(p.title)}`, { method: 'DELETE', auth: true }),
  },
  {
    name: 'flatnotes.searchNotes',
    description: 'Full-text search. term required; #tag searches tags. Optional sort, order, limit.',
    input_schema: { type: 'object', required: ['term'], properties: { term: { type: 'string' }, sort: { type: 'string' }, order: { type: 'string' }, limit: { type: 'integer' } } },
    required_scope: 'read',
    handler: (p) => flatnotes('/search', { query: { term: p.term, sort: p.sort, order: p.order, limit: p.limit } }),
  },
  {
    name: 'flatnotes.listTags',
    description: 'List all tags.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => flatnotes('/tags'),
  },
  {
    name: 'flatnotes.getConfig',
    description: 'Get the instance config (auth type, quick-access settings). No auth.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => flatnotes('/config'),
  },
];

function loadPro() {
  try {
    const Pro = require('flatnotes-ai-connect-pro');
    return typeof Pro === 'function' ? Pro({ flatnotes }) : (Array.isArray(Pro) ? Pro : []);
  } catch (_e) { return []; }
}

function buildManifest(all) {
  return {
    protocol: 'servio/1.0',
    plugin: { slug: 'flatnotes-ai-connect', name: 'Flatnotes AI Connect', version: require('../package.json').version },
    tools: all.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, required_scope: t.required_scope })),
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const all = [...tools, ...loadPro()];
  const byName = Object.fromEntries(all.map((t) => [t.name, t]));
  app.get('/api/aiconnect-manifest', (req, res) => res.json(buildManifest(all)));
  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const t = byName[req.params.name];
    if (!t) return res.status(404).json({ success: false, code: 'not_found', error: 'Tool not found' });
    try { res.json({ success: true, data: await t.handler(req.body || {}) }); }
    catch (err) { res.status(err.statusCode || 500).json({ success: false, code: err.code || 'error', error: err.message }); }
  });
  app.get('/health', (req, res) => res.json({ ok: true, tools: all.length }));
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3266);
  createApp().listen(port, '0.0.0.0', () => console.log(`Flatnotes AI Connect on ${port}`));
}

module.exports = { createApp, flatnotes, tools };
