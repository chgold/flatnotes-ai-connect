'use strict';
/**
 * flatnotes AI Connect - core (free) tools. READ ONLY: every tool has required_scope 'read'. Creating / updating / deleting notes and uploading attachments belong to the Pro package (separate; user confirmation there). Attachments are not offered (binary files can be anything).
 * Built against flatnotes v5.5.5 - every route was called live (curl-verify file), including a read_only instance.
 * ISOLATION: flatnotes has one account and no roles, so: GET-only allow-list, hide-lists for tags and titles, credential lines and URL secrets redacted, no search highlights, no search oracle, counts from visible notes only (see services/flatnotesApi.js).
 */
const { v, bad, CONTENT_CAP } = require('./services/flatnotesApi');

const intIn = (p, k, def, min, max) => (p[k] === undefined || p[k] === null || p[k] === '' ? def : v.int(p[k], k, min, max));
const opt = (p, k) => (p[k] === undefined || p[k] === null || p[k] === '' ? undefined : p[k]);
const S = {
  title: { type: 'string', description: 'note title exactly as listNotes returns it (no .md)' },
  page: { type: 'integer', description: 'page number, 1-based (default 1)' },
  pageSize: (def) => ({ type: 'integer', description: `items per page (default ${def}, max 100)` }),
};

function tools(api) {
  const T = [];
  const add = (name, description, properties, required, handler) => T.push({
    name: `flatnotes.${name}`, description, required_scope: 'read',
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p);
    },
  });
  const paging = (p, def = 25) => ({ page: intIn(p, 'page', 1, 1, 100000), size: intIn(p, 'page_size', def, 1, 100) });
  const shape = (rows, pg, key, extra = {}) => { const part = rows.slice((pg.page - 1) * pg.size, pg.page * pg.size); return { page: pg.page, page_size: pg.size, total: rows.length, count: part.length, [key]: part, ...extra }; };
  const strip = (n) => { const { _full, ...r } = n; return r; };

  add('getServerInfo', 'Check that flatnotes answers: how it authenticates (password, read_only or none) and how many notes and tags the agent may see. The login, settings and hidden notes are not returned.', {}, [], async () => {
    await api.health(); const mode = await api.authMode(); const notes = await api.notes({}); const tm = await api.tagMap();
    return { reachable: true, auth_mode: mode, upstream_cannot_write: mode === 'read_only', note_count: notes.length, tag_count: tm.map.size, hide_lists_active: api.hiddenAny(api.cfg()), ...(tm.truncated ? { truncated: true, note: 'only the first 200 tags were examined' } : {}) };
  });

  add('listNotes', 'List the notes in pages (no text): title, last modified. Sorted by last modified (newest first) or title. Optional tag filter. Hidden notes are not listed.',
    { sort: { type: 'string', enum: ['lastModified', 'title'], description: 'lastModified (default) or title' }, order: { type: 'string', enum: ['asc', 'desc'], description: 'desc (default) or asc' }, tag: { type: 'string', description: 'only notes with this tag' }, page: S.page, page_size: S.pageSize(25) }, [], async (p) => {
      const pg = paging(p); const sort = opt(p, 'sort') === undefined ? 'lastModified' : v.sort(p.sort); const order = opt(p, 'order') === undefined ? 'desc' : v.order(p.order); const tag = opt(p, 'tag') === undefined ? undefined : v.tag(p.tag);
      let rows = await api.notes({ sort, order });
      if (tag) { if (api.tagHidden(api.cfg(), tag)) rows = []; else { const tm = await api.tagMap(); const set = new Set((tm.map.get(tag) || []).map((n) => n.title)); rows = rows.filter((n) => set.has(n.title)); } }
      return shape(rows, pg, 'notes');
    });

  add('getNote', `One note by title: text (credential lines replaced, secret-like URL parts masked, cut at ${CONTENT_CAP} characters), tags and last modified. A missing note and a hidden note both answer "not found".`, { title: S.title }, ['title'], async (p) => ({ note: strip(await api.note(p.title)) }));

  add('getNoteOutline', 'The headings of one note (markdown # lines) with their level, plus word count and tags - to decide whether to read it. Hidden and missing notes answer "not found".', { title: S.title }, ['title'], async (p) => {
    const n = await api.note(p.title); const lines = n._full.split('\n'); let inCode = false; const heads = [];
    for (const l of lines) { if (/^\s*```/.test(l)) { inCode = !inCode; continue; } const m = !inCode && /^(#{1,6})\s+(.{1,200})$/.exec(l); if (m) heads.push({ level: m[1].length, text: m[2].trim() }); }
    return { title: n.title, last_modified: n.last_modified, tags: n.tags, words: n._full.split(/\s+/).filter(Boolean).length, characters: n.content_length, headings: heads.slice(0, 100) };
  });

  add('searchNotes', 'Full-text search over the notes (flatnotes syntax: words, "phrases", #tag). Every word must appear in the title or in the text the agent may see; hits come with a short masked snippet, never flatnotes\' own highlights. Up to 50 hits, best first. Hidden notes are not found.',
    { term: { type: 'string', description: 'search text (1-200 characters); #tag restricts to a tag' }, sort: { type: 'string', enum: ['score', 'title', 'lastModified'], description: 'score (default), title or lastModified' }, order: { type: 'string', enum: ['asc', 'desc'], description: 'desc (default) or asc' }, page: S.page, page_size: S.pageSize(25) }, ['term'], async (p) => {
      const pg = paging(p); const term = v.text(p.term, 'term', 200).trim(); if (!term) throw bad('term must not be empty');
      const sort = opt(p, 'sort') === undefined ? 'score' : (['score', 'title', 'lastModified'].includes(p.sort) ? p.sort : (() => { throw bad('sort must be score, title or lastModified'); })()); const order = opt(p, 'order') === undefined ? 'desc' : v.order(p.order);
      const rows = await api.search(term, { sort, order }); return shape(rows, pg, 'notes', rows.length >= 50 ? { note: 'at most 50 hits are examined' } : {});
    });

  add('listTags', 'List the tags with how many notes carry each, alphabetical. Counted from the visible notes only; tags used only by hidden notes are not listed. Optional search (substring of the name).', { search: { type: 'string', description: 'part of a tag name (1-64 characters)' }, page: S.page, page_size: S.pageSize(100) }, [], async (p) => {
    const pg = paging(p, 100); const s = opt(p, 'search') === undefined ? undefined : v.text(p.search, 'search', 64); const tm = await api.tagMap();
    return shape([...tm.map.entries()].map(([tag, ns]) => ({ tag, notes: ns.length })).filter((t) => !s || t.tag.includes(s.toLowerCase())).sort((a, b) => a.tag.localeCompare(b.tag)), pg, 'tags', tm.truncated ? { truncated: true } : {});
  });

  add('getNotesOverview', 'A summary of the notes the agent may see: how many, how many tags, notes without a tag, the ten most used tags and the five most recently changed notes. Hidden notes and tags are not counted.', {}, [], async () => {
    const notes = await api.notes({}); const tm = await api.tagMap(); const tagged = new Set([...tm.map.values()].flat().map((n) => n.title));
    return { notes: notes.length, tags: tm.map.size, without_tag: notes.filter((n) => !tagged.has(n.title)).length, top_tags: [...tm.map.entries()].map(([tag, ns]) => ({ tag, notes: ns.length })).sort((a, b) => b.notes - a.notes || a.tag.localeCompare(b.tag)).slice(0, 10), latest: notes.slice(0, 5), ...(tm.truncated ? { truncated: true } : {}) };
  });

  return T;
}

module.exports = { tools };
