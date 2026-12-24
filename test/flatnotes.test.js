'use strict';
// node --test test/   - unit tests against a fake flatnotes (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/flatnotes.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { v, safeContent, tagsOf, plainTerms } = require('../src/services/flatnotesApi');
const { tools } = require('../src/tools');
const { testUsers, listen, token, call } = require('./helpers');

const seen = []; const JWT = 'jwt-SECRETVALUE'; const LS = 'LINESECRETXYZ'; const UT = 'URLTOKENXYZ'; const HB = 'HIDDENBODYXYZ';
const N = { Welcome: '# Welcome\n\nQA instance #public #docs', 'Meeting notes': '# Meeting notes\n\nDecide the release\n\n## Agenda\n\nitems #work', Runbook: `# Runbook\n\nRestart it.\nadmin password: ${LS}\nthen logs #ops`, Links: `# Links\n\nhttps://h.example.test/d?token=${UT}&env=prod\nhttps://u:pw@x.example.test/a #ops`,
  Code: '`#notatag` text\n```\n#alsonot\n```\nreal #snippets', Diary: `# Diary\n\n${HB} #private #work`, 'Payroll 2026': `# Payroll\n\n${HB} #finance`, Untagged: '# Untagged\n\nnothing here', Long: '# Long\n\n' + 'word '.repeat(6000) + '\n#docs' };
const T0 = 1798110000;
function upstream(mode = 'password') {
  const titles = Object.keys(N);
  const hit = (t, term) => { const m = /^#(.+)$/.exec(term); if (m) return tagsOf(N[t]).includes(m[1]); return term === '*' || (t + '\n' + N[t]).toLowerCase().includes(term.toLowerCase()); };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); let raw = ''; req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      seen.push({ method: req.method, path: u.pathname, auth: req.headers.authorization });
      const send = (st, b) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(typeof b === 'string' ? JSON.stringify(b) : JSON.stringify(b)); };
      if (u.pathname === '/health') return send(200, 'OK');
      if (u.pathname === '/api/config') return send(200, { authType: mode });
      if (u.pathname === '/api/token' && req.method === 'POST') { const b = JSON.parse(raw || '{}'); return b.username === 'qa' && b.password === 'pw' ? send(200, { access_token: JWT, token_type: 'bearer' }) : send(401, { detail: 'Invalid login details.' }); }
      if (mode === 'password' && req.headers.authorization !== `Bearer ${JWT}`) return send(401, { detail: 'Invalid authentication credentials' });
      if (u.pathname === '/api/tags') return send(200, [...new Set(titles.flatMap((t) => tagsOf(N[t])))].sort());
      if (u.pathname === '/api/search') { const term = u.searchParams.get('term'); const sort = u.searchParams.get('sort') || 'score'; let rows = titles.filter((t) => hit(t, term)).map((t, i) => ({ title: t, lastModified: T0 + i, score: 1, contentHighlights: `<b>${N[t].slice(0, 40)}</b>` })); if (sort === 'title') rows.sort((a, b) => a.title.localeCompare(b.title)); else if (sort === 'lastModified') rows.sort((a, b) => b.lastModified - a.lastModified); const lim = Number(u.searchParams.get('limit') || 0); if (lim) rows = rows.slice(0, lim); return send(200, rows); }
      const m = /^\/api\/notes\/(.+)$/.exec(u.pathname); if (m) { const t = decodeURIComponent(m[1]); return N[t] === undefined ? send(404, { detail: 'nf' }) : send(200, { title: t, content: N[t], lastModified: T0 + titles.indexOf(t) }); }
      return send(404, {});
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
async function setup(extra = {}, mode = 'password') {
  const up = await upstream(mode);
  const app = createApp({ upstreamEnv: { FLATNOTES_BASE_URL: up.url, FLATNOTES_USERNAME: 'qa', FLATNOTES_PASSWORD: 'pw', ...extra }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}
const run = async (x, name, body) => { const r = await call(x.s.base, `flatnotes.${name}`, x.tok, body); return { status: r.status, text: await r.text() }; };
const data = (r) => JSON.parse(r.text).data;

test('manifest: 7 read-only tools, no write / attachment tool', () => {
  const t = tools({});
  assert.strictEqual(t.length, 7);
  for (const x of t) { assert.strictEqual(x.required_scope, 'read'); assert.strictEqual(x.input_schema.additionalProperties, false); assert.ok(x.annotations.readOnlyHint); assert.ok(/^flatnotes\.(get|list|search)[A-Z]/.test(x.name), x.name); }
  assert.ok(!t.some((x) => /create|update|delete|attach|upload/i.test(x.name)));
});

test('no token -> 401; with token tools answer (login happens upstream, in memory)', async () => {
  const x = await setup();
  try { assert.strictEqual((await call(x.s.base, 'flatnotes.listNotes', null, {})).status, 401); const ok = await run(x, 'listNotes', {}); assert.strictEqual(ok.status, 200); assert.strictEqual(data(ok).total, 9); } finally { x.close(); }
});

test('credential line, URL secrets, login, highlights never leave the sidecar', async () => {
  const x = await setup();
  try {
    for (const [n, b] of [['getNote', { title: 'Runbook' }], ['getNote', { title: 'Links' }], ['getNoteOutline', { title: 'Runbook' }], ['searchNotes', { term: 'restart' }], ['searchNotes', { term: 'runbook' }], ['listNotes', {}], ['listTags', {}], ['getNotesOverview', {}], ['getServerInfo', {}]]) {
      const r = await run(x, n, b); assert.strictEqual(r.status, 200, n);
      for (const bad of [JWT, 'pw"', LS, UT, ':pw@', '<b>', 'contentHighlights']) assert.ok(!r.text.includes(bad), n + ' leaks ' + bad);
    }
    const c = data(await run(x, 'getNote', { title: 'Runbook' })).note.content; assert.ok(c.includes('Restart it.') && c.includes('then logs') && c.includes('[line redacted'));
    const l = data(await run(x, 'getNote', { title: 'Links' })).note.content; assert.ok(l.includes('token=[redacted]') && l.includes('env=prod') && !l.includes('@'));
  } finally { x.close(); }
});

test('hide-lists: tags and titles vanish, hidden = missing; tags only on hidden notes vanish', async () => {
  const x = await setup({ FLATNOTES_HIDDEN_TAGS: 'private,secret-*', FLATNOTES_HIDDEN_TITLES: 'Payroll*' });
  try {
    assert.ok(!data(await run(x, 'listNotes', { page_size: 100 })).notes.some((n) => ['Diary', 'Payroll 2026'].includes(n.title)));
    for (const t of ['Diary', 'Payroll 2026', 'Nope']) assert.strictEqual((await run(x, 'getNote', { title: t })).status, 404, t);
    assert.strictEqual((await run(x, 'getNoteOutline', { title: 'Diary' })).status, 404);
    const tags = data(await run(x, 'listTags', {})).tags.map((t) => t.tag); assert.ok(!tags.includes('private') && !tags.includes('finance') && tags.includes('work') && tags.includes('ops'));
    assert.strictEqual(data(await run(x, 'listNotes', { tag: 'private' })).total, 0); assert.strictEqual(data(await run(x, 'listNotes', { tag: 'nosuch' })).total, 0);
    for (const q of [HB, 'diary', 'payroll', '#private']) assert.strictEqual(data(await run(x, 'searchNotes', { term: q })).total, 0, q);
    assert.strictEqual(data(await run(x, 'listTags', {})).tags.find((t) => t.tag === 'work').notes, 1);
    assert.strictEqual(data(await run(x, 'getNotesOverview', {})).notes, 7);
  } finally { x.close(); }
});

test('search oracle closed: a word that only occurs in a redacted line / masked URL finds nothing', async () => {
  const x = await setup();
  try {
    assert.strictEqual(data(await run(x, 'searchNotes', { term: LS })).total, 0); assert.strictEqual(data(await run(x, 'searchNotes', { term: UT })).total, 0);
    const r = data(await run(x, 'searchNotes', { term: 'logs' })); assert.strictEqual(r.total, 1); assert.ok(r.notes[0].snippet.includes('logs') && !r.notes[0].snippet.includes(LS));
    assert.strictEqual(data(await run(x, 'searchNotes', { term: '#ops' })).total, 2);
  } finally { x.close(); }
});

test('tags, outline, truncation, overview, paging', async () => {
  const x = await setup();
  try {
    assert.deepStrictEqual(data(await run(x, 'getNote', { title: 'Code' })).note.tags, ['snippets']);
    const o = data(await run(x, 'getNoteOutline', { title: 'Meeting notes' })); assert.deepStrictEqual(o.headings, [{ level: 1, text: 'Meeting notes' }, { level: 2, text: 'Agenda' }]); assert.deepStrictEqual(o.tags, ['work']);
    const long = data(await run(x, 'getNote', { title: 'Long' })).note; assert.strictEqual(long.truncated, true); assert.ok(long.content.length <= 20001);
    const ov = data(await run(x, 'getNotesOverview', {})); assert.strictEqual(ov.notes, 9); assert.strictEqual(ov.without_tag, 1); assert.strictEqual(ov.latest.length, 5);
    assert.strictEqual(data(await run(x, 'listNotes', { sort: 'title', order: 'asc', page: 2, page_size: 4 })).notes[0].title, 'Links'.length ? data(await run(x, 'listNotes', { sort: 'title', order: 'asc', page_size: 100 })).notes[4].title : '');
    const si = data(await run(x, 'getServerInfo', {})); assert.strictEqual(si.auth_mode, 'password'); assert.strictEqual(si.upstream_cannot_write, false);
  } finally { x.close(); }
});

test('read_only flatnotes: no login at all; only GET reaches the upstream (login POST only in password mode)', async () => {
  const x = await setup({ FLATNOTES_USERNAME: '', FLATNOTES_PASSWORD: '' }, 'read_only');
  try {
    seen.length = 0; for (const [n, b] of [['listNotes', {}], ['getNote', { title: 'Welcome' }], ['searchNotes', { term: 'welcome' }], ['listTags', {}], ['getServerInfo', {}]]) assert.strictEqual((await run(x, n, b)).status, 200, n);
    assert.ok(seen.every((s) => s.method === 'GET' && !s.auth), JSON.stringify(seen.filter((s) => s.method !== 'GET'))); assert.strictEqual(data(await run(x, 'getServerInfo', {})).upstream_cannot_write, true);
  } finally { x.close(); }
  const y = await setup();
  try {
    seen.length = 0; for (const [n, b] of [['listNotes', {}], ['getNote', { title: 'Welcome' }], ['searchNotes', { term: 'welcome' }], ['listTags', {}], ['getNotesOverview', {}]]) await run(y, n, b);
    for (const s of seen) { if (s.method === 'POST') { assert.strictEqual(s.path, '/api/token'); continue; } assert.strictEqual(s.method, 'GET'); assert.ok(/^\/(health|api\/(config|search|tags|notes\/[^/]+))$/.test(s.path), s.path); if (!['/health', '/api/config'].includes(s.path)) assert.strictEqual(s.auth, `Bearer ${JWT}`); }
    assert.strictEqual(seen.filter((s) => s.method === 'POST').length, 1, 'one login, then the token is reused');
  } finally { y.close(); }
});

test('validation refused before any upstream call', async () => {
  const x = await setup();
  try {
    seen.length = 0;
    for (const [n, b] of [['getNote', {}], ['getNote', { title: '../etc' }], ['getNote', { title: 'a/b' }], ['getNote', { title: ' pad ' }], ['getNote', { title: 'a|b' }], ['getNote', { title: '.' }], ['getNote', { title: 'Welcome', evil: 1 }], ['getNoteOutline', { title: '' }], ['listNotes', { sort: 'score' }], ['listNotes', { order: 'up' }], ['listNotes', { tag: 'a b' }], ['listNotes', { tag: '#x' }], ['listNotes', { page_size: 101 }], ['listNotes', { page: 0 }],
      ['searchNotes', {}], ['searchNotes', { term: '' }], ['searchNotes', { term: '   ' }], ['searchNotes', { term: 'x'.repeat(201) }], ['searchNotes', { term: 'a', sort: 'bad' }], ['listTags', { search: 'x'.repeat(65) }], ['getServerInfo', { x: 1 }], ['getNotesOverview', { x: 1 }]]) assert.strictEqual((await run(x, n, b)).status, 422, JSON.stringify([n, b]));
    assert.strictEqual(seen.length, 0, JSON.stringify(seen));
  } finally { x.close(); }
});

test('wrong login / unreachable upstream / totp: generic errors without the password', async () => {
  const y = await setup({ FLATNOTES_PASSWORD: 'wrong-xyz' });
  try { const r = await run(y, 'listNotes', {}); assert.strictEqual(r.status, 502); assert.ok(!r.text.includes('wrong-xyz')); } finally { y.close(); }
  const z = await setup({ FLATNOTES_BASE_URL: 'http://127.0.0.1:9' });
  try { assert.strictEqual((await run(z, 'listTags', {})).status, 502); } finally { z.close(); }
  const t = await setup({}, 'totp');
  try { const r = await run(t, 'listNotes', {}); assert.ok(r.status >= 500, r.text); assert.ok(!r.text.includes('pw'), r.text); } finally { t.close(); }
});

test('helpers: safeContent / tagsOf / plainTerms / validators', () => {
  assert.strictEqual(safeContent('a\nmy password x\nsee https://u:p@x.test/a?token=Z&b=1 now'), 'a\n[line redacted: looks like a credential]\nsee https://x.test/a?token=[redacted]&b=1 now');
  assert.deepStrictEqual(tagsOf('hi #A #b-c `#code` word#no\n#top'), ['a', 'b-c', 'top']); assert.deepStrictEqual(plainTerms('foo "bar" #tag -x tags:y *'), ['foo', 'bar']);
  assert.throws(() => v.title('a/b')); assert.throws(() => v.tag('a b')); assert.strictEqual(v.tag('Ops'), 'ops');
});
