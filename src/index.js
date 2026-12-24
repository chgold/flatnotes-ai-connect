'use strict';
/**
 * flatnotes AI Connect - Servio sidecar for flatnotes (self-hosted markdown notes), over its REST API.
 *
 * 2.0.0 is a rewrite (Deep Research round, 2026-12-24). 1.x had no inbound auth (anyone who reached the port could read, change and DELETE every note with the account from the environment), listened on 0.0.0.0, returned raw answers
 * (note text with credentials, search highlights that quote the matching line) and kept createNote / updateNote / deleteNote in the free package. Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit 1.2.0, vendored in src/lib);
 *   - upstream: src/services/flatnotesApi.js - GET only on a fixed allow-list (flatnotes has ONE account and no roles, so the allow-list IS the read-only guarantee; a read_only flatnotes instance is supported and preferred), operator hide-lists (tags, titles),
 *     credential-line and URL-secret redaction, no search highlights, no search oracle, counts from visible notes;
 *   - core = 7 READ tools (src/tools.js). Every write: Pro / gone.
 * Run: FLATNOTES_BASE_URL=... [FLATNOTES_USERNAME=... FLATNOTES_PASSWORD=...] [FLATNOTES_HIDDEN_TAGS=private,secret-*] [FLATNOTES_HIDDEN_TITLES='Payroll*']
 *      SERVIO_PUBLIC_URL=https://... SERVIO_USERS_FILE=... node src/index.js   (listens on 127.0.0.1:${PORT:-3266})
 */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/flatnotesApi');
const { tools } = require('./tools');

const PORT = 3266;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const servio = createServio({
    slug: 'flatnotes-ai-connect',
    name: 'Flatnotes AI Connect',
    version: require('../package.json').version,
    description: 'flatnotes (self-hosted markdown notes): notes, outlines, search and tags as read-only Servio tools',
    tools: tools(api),
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'Flatnotes AI Connect' });
}

module.exports = { createApp };
