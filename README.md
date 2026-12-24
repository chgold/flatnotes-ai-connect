# Flatnotes AI Connect (2.0.0)

Servio sidecar that lets an AI agent (goldnat, Claude, ChatGPT ...) **read** a self-hosted [flatnotes](https://github.com/dullage/flatnotes) markdown notes app (verified live on v5.5.5) through its REST API.
Free core = **7 read-only tools** (`flatnotes.*`): server info, notes (list, one), note outline, search, tags, notes overview.
Creating, updating and deleting notes and uploading attachments belong to the Pro package (user confirmation needed there). Attachments are not offered at all (binary files can be anything).

## Security
- Inbound: OAuth 2 + PKCE and a scope check (servio-sidecar-kit 1.2.0), per-user rate limit, binds `127.0.0.1` (put a TLS reverse proxy in front).
- flatnotes has **one account for all notes and no roles or API keys**, and that account can write. So the sidecar sends GET only, on a fixed allow-list (the one exception is the login of that account in password mode, kept in memory). **Best setup:** a second flatnotes process on the same notes folder with `FLATNOTES_AUTH_TYPE=read_only`, bound to `127.0.0.1` - verified live: POST / PATCH / DELETE / login answer 405 there and no credentials are needed. `totp` mode is refused.
- Operator hide-lists: `FLATNOTES_HIDDEN_TAGS` (names or globs) and `FLATNOTES_HIDDEN_TITLES` (note titles or globs). A hidden note answers 404 exactly like a missing one; a tag filter naming a hidden tag = an unknown tag; tags used only by hidden notes are not listed (flatnotes' own `/api/tags` lists them, verified live).
- Redaction: a line that mentions a credential (outside a URL) is replaced as a whole; secret-like URL query parameters and `user:password@` inside the text are masked; the text is cut at 20000 characters. flatnotes' search highlights (they quote the matching line) are never returned.
- No search oracle: flatnotes searches the raw text, so a hit is kept only when every plain word also appears in the title or the redacted text. Counts come from visible notes only.
- Upstream: redirects refused, answers size-capped, timeouts; no tool takes a URL.

## Run
```
FLATNOTES_BASE_URL=http://127.0.0.1:8080 [FLATNOTES_USERNAME=... FLATNOTES_PASSWORD=...] [FLATNOTES_HIDDEN_TAGS='private,secret-*'] [FLATNOTES_HIDDEN_TITLES='Payroll*']
SERVIO_PUBLIC_URL=https://your-host/sidecars/flatnotes-ai-connect SERVIO_USERS_FILE=users.json node src/index.js
```
Listens on `127.0.0.1:3266`. `npm test` runs the unit tests against a fake flatnotes.
