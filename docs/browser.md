# Browser and web tools

phi's browser area (`extensions/browser/`) gives Pi the `browser`, `web_search`,
`web_fetch` and `web_snapshot_read` tools on a shared Chromium (CDP) or Firefox
(WebDriver BiDi). It needs no hc terminal and depends on no other phi area. The tool
descriptions and output schemas in the code state the parameters, limits and
`structuredContent` fields; this document holds the contracts behind them.

Requirements: Node 24+ and a recent Chromium or Firefox on the browser host;
Poppler's `pdfinfo`, `pdftotext` and `pdftoppm` on the Pi host for PDFs; Pi's
`openai-codex` login for the Codex backend. Browser operations need no
model-provider credentials.

## Backend and browser selection

The host and the user select the backend and the browser, never the model: the tools
have no backend, browser, remote, `ssh` or endpoint arguments.

- `/web-backend [auto|codex|browser|reset|status]` selects the search/fetch backend.
- `/browser [auto|chromium|firefox|firefox-default-profile|remote <name>|<a>,<b>,...|reset|status]`
  selects the one browser that `browser`, `web_search` and `web_fetch` share.

Without an argument, each command opens a picker. Each choice is a session-branch
override: it survives `/reload` and `/resume`, forks inherit it, tree navigation
restores the branch's choice, and new sessions follow the configured default. The
footer shows `web:<policy>` and `browser:<choice>`, with `*` for an override.
Neither command changes global settings or the environment. A call fixes its
backend and browser before it starts; a switch affects later calls only and does
not cancel requests, close tabs or discard cookies. To switch a request that waits
for a CAPTCHA, cancel it, switch, then retry.

The environment sets the defaults. It is read when a session first uses the tools;
restart or `/reload` after a change.

| Variable | Default | Values |
|---|---|---|
| `PI_WEB_BACKEND` | `browser` | `auto` (Codex first, browser fallback), `codex`, `browser` |
| `PI_BROWSER` | `auto` | `chromium`, `firefox`, `firefox-default-profile`, `remote:<name>`, `auto`, or a comma list of those and `remote` |
| `PI_WEB_SEARCH_ENGINE` | `duckduckgo` | `duckduckgo`, `bing`, `brave` |
| `PI_BROWSER_HEADLESS` | `false` | `true`/`1`, `false`/`0` |
| `PI_BROWSER_X11_DISPLAY` | unset (detect) | X11 display such as `:99` for locally launched headed browsers |
| `CHROMIUM_BINARY`, `FIREFOX_BINARY` | discovery | browser executable |

Backend precedence: session override, SDK host setting, `PI_WEB_BACKEND`, `browser`.
`reset` follows the configured default. With `auto`, missing or expired credentials,
an unavailable service or model, transport errors, timeouts, HTTP 429 and 5xx fall
back to the browser, and the result names the backend and the reason. Cancellation,
invalid arguments, malformed responses and other request errors do not fall back.
`codex` never falls back; `browser` never reads Codex credentials. There is no
HTTP-scraping fallback.

A concrete browser is strict: when it is unavailable, calls fail. A fallback list
(`auto` is `chromium,firefox,remote`) resolves per call without starting anything:
a local entry needs its executable and a reachable display (unless headless),
`firefox-default-profile` also a resolvable default profile, and a remote a socket
that accepts connections. `remote` expands to every published remote, this host's
name first. The first available entry wins and stays while it is available, so a
session keeps its tabs; when it goes, the next call falls through. If none is
available, the error gives the reason for each entry.

Profiles: `chromium` and `firefox` use stable Pi profiles in
`<agentDir>/browser/profiles/`; history, cookies and logins persist.
`firefox-default-profile` is this OS user's own Firefox default profile from
`~/.mozilla/firefox/profiles.ini` (an ambiguous default is an error); close any
Firefox that uses it first. **Its logged-in pages are visible to the agent**, also
through search and fetch.

Browsers start headed. A missing display is an error, never a silent headless
launch; headless mode is for unattended use and tests and cannot take manual
clicks. Sandboxes stay enabled. `PI_BROWSER_X11_DISPLAY` keeps the browser off the
desktop session, for example on a virtual VNC display where tab activation cannot
take desktop focus: only that display is used, an unreachable one is an error, and
headless and remote browsers ignore it. Chromium hides `navigator.webdriver`
with a launch flag and Firefox with a preload script, because Cloudflare managed
challenges never clear while it is true.

## Shared browser broker

Each browser source (a profile or a remote socket) has one **broker**: a detached
Node process that alone holds the browser's debugging connection (Firefox accepts
one BiDi session). All Pi sessions, workers and forks share the browser through it.
The first call starts the broker, which launches the browser (or attaches to the
remote) and holds the profile lock. Its private Unix socket and its log are in
`$TMPDIR/pi-browser-<uid>/`. The broker exits **60 seconds** after its last session
disconnects: a launched browser closes normally; a remote keeps running, with only
Pi-opened tabs closed.

The broker paces navigation, so search engines and sites see no bursts: tool
navigations (`web_search`, `web_fetch`, `browser` with `url`) to one host start at
least **2 seconds** apart, across all its sessions. The host includes the port,
without `www.`. Later requests wait, in no guaranteed order. Loopback hosts are not
paced. Each broker paces separately, so two browsers on one host do not share turns.

The session that starts a broker fixes its headless and X11 display settings; a
session with other settings gets an error, not a second browser. A broker whose
recorded processes have exited is taken over automatically; a live one is never
killed (see [Recovery](#recovery)). Client and broker refuse a different
`BROKER_PROTOCOL_VERSION`: let the old broker exit, reload the old sessions, then
retry.

### Tabs

**Every tab has a name.** An automatic name is the host (with port) without
`www.`, plus `+` and the length of the rest of the URL: `https://www.google.com/search`
is `google.com+6`. Duplicates get `-2`, `-3`. A name is fixed when the broker first
sees the tab, and names are unique across the browser.

- A Pi-opened tab belongs to the session that opened it; other sessions cannot list
  or use it. Forks start without live tabs. Tabs that people or pages opened are
  listed and usable by all sessions but **never closed automatically**; using one
  that another session used since your last use gives a warning.
- The broker keeps each session's **10 most recently used tabs**; the most recent
  is the default tab. `web_search` tabs are transient: they take no slot, never
  become the default and close after the search, unless a recent list holds them;
  each session keeps its 10 latest. The broker closes Pi-opened tabs that no
  connected session keeps.
- A call holds its tab from open to final capture, so calls on one tab run one after
  another, from any session; different tabs run in parallel. Research releases the
  tab while it waits for a person.
- Interrupting running JavaScript closes its tab. If closure fails, a launched
  browser is restarted on the next call, or a remote connection is dropped, and every
  session learns its tabs are gone.
- A launched browser keeps its first blank tab as an unlisted window anchor.

## Tool behavior

Each tool returns its payload in the first content block, then a note (snapshot
ID, tab, warnings, truncation, `nextCursor`) that ends with the untrusted-content
notice. Codemode scripts get the complete results in `structuredContent`.

- `web_search`: search adapters drop known ads, unwrap tracking links, deduplicate,
  and tell an empty result from loading, a challenge or an unknown layout. Codex
  counts come from structured results; an unknown format stays raw, with a warning
  and no count.
- `web_fetch`: an image document gives a receipt, and its screenshot (if saved)
  is the rendered page, not the original file. An unrenderable image or a page that
  does not load is an error; certificate errors ask for intervention.
- `browser`: navigation, a pre-eval screenshot, the awaited `eval`, then the final
  capture. Without `tab` it uses this session's last tab; an unknown `tab` with
  `url` opens that tab; without a usable tab, `url` opens an automatically named
  tab. An eval error keeps the tab; a screenshot failure keeps the completed eval
  and content. Use an async IIFE for several statements.
- `web_snapshot_read`: reads saved evidence only; it never goes to the network,
  changes a page or falls back to another backend. Missing or expired evidence is
  reported as unavailable. `before-screenshot` is the only pre-eval format.

### PDF documents

A final top-level HTTP 200 response with MIME type `application/pdf` is a PDF.
The browser backend captures the original bytes in the selected browser's session,
without a new request: Chromium streams the body before its viewer takes it, and
Firefox collects it with a BiDi data collector (it refuses HTTP-compressed PDFs,
whose decoded size it cannot bound). Range responses, embedded viewers and PDFs
reached during manual intervention are not extracted; fetch the PDF URL directly.
Codex cannot save PDFs.

Poppler extracts the text with 1-based physical page headings, the title and the
page count, without OCR; empty pages say they have no text. The snapshot keeps the
original PDF (at most **128 MiB**) privately; its formats are `md`, `json`
(metadata) and `page`. `web_snapshot_read` with `format: "page"` renders one page
from the saved bytes as a PNG, without network access:

```js
const result = await tools.web_fetch({url: "https://example.org/paper.pdf"});
const page = await tools.web_snapshot_read({snapshot: result.snapshot, format: "page", page: 7});
if (page.image) image({type: "image", ...page.image});
```

### Published remote browsers

A remote browser runs on another machine, the publisher, with its debugging port on
**127.0.0.1:9222**. The publisher SSHes **into the Pi host** and forwards a Unix
socket in `<agentDir>/browser-sockets/` (0700) to that port. Pi never starts SSH or a
remote browser, so this also works from a VM that cannot SSH out.

`/browser-remote-setup [pi-ssh-target]` installs the helper `<agentDir>/browser-open`
with the socket directory and SSH target, and prints the command to run in a desktop
terminal on the publisher, and what the helper asks. The helper always publishes
Firefox, with the user's default profile or a dedicated persistent one, and names
the remote after the publisher's `hostname`. It never kills a browser, copies a
profile or reuses an unverified listener on port 9222. Ctrl+C closes the tunnel,
not the browser. A Chromium published the same way also works: the broker detects
the engine.

Select a remote with `/browser remote <name>` or `PI_BROWSER=remote:<name>`. A failed
`browser` connection asks, with a UI, for **one** retry after you restore the tunnel
or browser; navigation and eval are never repeated, and search and fetch only report
the error. A selected remote has no local fallback. The broker leaves the
publisher's browser, its user's tabs and the tunnel running; other automation
clients must wait until it exits. If an interrupted eval's tab cannot be closed,
the broker disconnects and warns that **JavaScript may continue running**.

SSH can leave a stale socket. Confirm that its tunnel has stopped, then remove only
that socket on the Pi host. Never remove a live socket; Pi has no automatic cleanup.

Debug access gives **control of the whole browser**, not only Pi's tabs. Trust the
Pi host and everyone who can reach the socket or port; keep the socket directory
private and port 9222 on loopback. Loopback does not protect from other users on
the publisher, and a dedicated profile separates browser state, not OS users.

## Saved evidence

Every capture saves a snapshot. Browser captures save all formats at capture time
(PDF pages render on request) from one composed-DOM observation; screenshots are
separate captures. HTML is an **inert rendering of the composed DOM**, not the HTTP
source: scripts, styles, hidden content, form values and resource loads are
omitted. Closed shadow roots, cross-origin frames, PDF viewer text and canvas pixels
are not extracted; limits are reported as warnings. `md` is the main content (the
`main`, `[role="main"]` or `article` element with the most readable text, else the
body); `full-md` is the whole body, and a warning names it when `md` holds less
than 5% of the page text. Codex snapshots hold the normalized content, structured
results and the original response, never host credentials, and have no HTML,
`full-md` or screenshots.

Each session's snapshots are in `<agentDir>/browser/<pi-session-id>/snapshots/`,
shared by all four tools. The store keeps the newest **64 snapshots / 256 MiB** and
bounds each format (the limits are in `extensions/browser/snapshots.ts`). Reload and
resume keep them; forks and [`/fork-here`](orchestration.md#forks) copy them with
their IDs and cursors; new sessions start empty. Snapshots can hold sensitive page
data; closing the browser does not delete them. Receipts expose IDs, never host
paths. JSON reads are JSON envelopes: concatenate their `chunk` strings in order,
then parse.

## Human intervention and cancellation

A CAPTCHA, login, consent dialog or unreadable page pauses research. Pi focuses the
tab and asks you to resolve it, then continues on **the same tab without reloading
or navigating again**. Without a UI (in a library host: without an attention
callback) the call fails with the URL and tab name, and retrying the same call resumes that
page. Detection is heuristic, and challenges are never solved automatically. A tab
that waits for a person stays open until ten newer tabs of its kind push it out.

Cancelling a wait leaves the page. Cancelling or timing out running JavaScript
closes the tab; the next call reports the loss and opens a fresh tab, without
repeating the failed operation. Shutting down the extension disconnects from the
brokers. Page content is untrusted data, and research pages get no provider secrets
or bridges.

## Module boundary

`extension.ts` registers the tools and commands. `core/` (browser sessions, tabs,
launch and connect) has no Pi imports; `web/` builds the search, fetch and
snapshot-read tools over it, and `browser-tool.ts` the `browser` tool; the host owns
and closes the `BrowserClient`s that `broker/` provides. `broker/main.ts` runs as
its own Node process with type stripping, so everything it imports uses erasable
syntax only.

## Development

Run tests as phi's [AGENTS.md](../AGENTS.md) says. Browser tests use disposable
profiles, brokers in disposable `TMPDIR`s, local fixtures and a mock Codex transport.
The remote test needs port 9222 free and refuses an occupied port. Opt-in variables:

- `PI_BROWSER_LARGE_PDF=1`: PDFs near the 128 MiB limit (`pdf.test.ts`, needs Poppler).
- `PI_BROWSER_LIVE_DISPLAY=1`: visible windows on the live display (`headed-browser.test.ts`).
- `PI_BROWSER_TEST_NO_SANDBOX=1`: Chromium without its sandbox, only where the test
  environment cannot provide it.

## Recovery

A snapshot store's `.operation-lock/owner.json` records the owning `pid`. After an
interrupted operation, confirm that the owner has stopped, then remove only that
store's `.operation-lock` directory. Never infer a dead owner from a failed call or
the lock's age; nothing removes the lock automatically.

A launched profile's `.pi-browser-owner/owner.json` records the broker and browser
PIDs. The next broker removes it only when both have exited, and replaces a broker
socket only when its broker has exited; it never terminates a live owner. To stop a
broker, end its sessions or send it SIGTERM; it closes its browser normally. This is
software for trusted local users, not a multi-tenant security boundary.
