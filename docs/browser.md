# Browser and web tools

phi's browser area (`extensions/browser/`): shared Chromium/CDP and
Firefox/WebDriver BiDi infrastructure, plus `browser`, `web_search`, `web_fetch`,
and `web_snapshot_read` tools for Pi. It needs no hc terminal and depends on no other phi
area.

Requires Node 24+ and a recent Chromium or Firefox on the browser host.
PDF text extraction and rendering need Poppler's `pdfinfo`, `pdftotext` and
`pdftoppm` on the Pi host (not the remote browser host).
Codex operations need Pi's `openai-codex` OAuth credentials, independently of the
inference provider. Browser operations need no model-provider credentials.

## Backend settings

Backend policy is host/session configuration, **not a model tool argument**.
Use `/web-backend` in Pi to open a picker, or set it directly:

```text
/web-backend browser    # Browser only; bypass Codex
/web-backend codex      # Codex only; no fallback
/web-backend auto       # Codex first, browser fallback
/web-backend reset      # Follow configured default again
/web-backend status     # Show policy and its source without opening the picker
```

The command applies to search/fetch and overrides `PI_WEB_BACKEND` for the
current session branch. It survives `/reload` and `/resume`; normal Pi forks
inherit the setting at the fork point. Tree navigation restores the selected
branch's setting. Independent new sessions follow their configured defaults.
The footer shows `web:<policy>` with `*` for a session override. No global settings
or environment variables are modified.

Precedence is runtime override → explicit SDK host setting → `PI_WEB_BACKEND`
→ `browser`. Reset is not a fixed policy: with `PI_WEB_BACKEND=auto`, Reset selects Auto.
Each web invocation snapshots its policy before any asynchronous work. Switching
affects subsequent calls; it does not reroute/cancel an active or queued request,
close tabs, or discard cookies/challenge state. To switch a request waiting for a
CAPTCHA, cancel that request, change the policy, then retry.

### Browser selection

One browser serves `browser`, `web_search`, and `web_fetch`. Choose it with
`/browser` (picker when omitted) or `PI_BROWSER`:

```text
/browser                          # Picker: configured, auto, Chromium, Firefox, default profile, remotes
/browser auto                     # First available of chromium, firefox, a live remote (the default)
/browser firefox,remote           # Your own fallback order
/browser chromium                 # Stable Pi profile <agentDir>/browser/profiles/chromium
/browser firefox                  # Stable Pi profile <agentDir>/browser/profiles/firefox
/browser firefox-default-profile  # This OS user's own Firefox default profile
/browser remote workstation       # A published remote browser (see below)
/browser reset                    # Follow PI_BROWSER (default auto)
/browser status
```

`PI_BROWSER` accepts `chromium`, `firefox`, `firefox-default-profile`,
`remote:<name>`, `auto`, or a comma-separated fallback list of those and
`remote`. The command is a session-branch override with the same
reload/resume, fork, tree, and New behavior as `/web-backend`; the footer shows
`browser:<choice>` with `*` for an override. Switching affects later calls only;
open tabs, cookies, and running calls are unchanged, and the previous browser
keeps this session's connection until the session ends.

A concrete browser is strict: when it is unavailable, calls fail and are never
redirected. A fallback list (`auto` is `chromium,firefox,remote`) is resolved
per call without starting anything: a local entry needs a reachable display
(unless headless) and its executable, `firefox-default-profile` also a
resolvable default profile, and a remote a published socket that accepts
connections, so a stale socket is skipped. `remote` expands to every published
remote, the one named after this host first, then by name. The first available
entry wins and is kept while it stays available, so a session keeps its tabs
rather than moving when an earlier entry becomes available; when it disappears,
the next call falls through. If none is available, the error lists why each
entry was skipped. The footer shows the result, for example
`browser:auto→remote workstation`. A remote that accepts connections but whose
browser has gone still fails at use with the retry prompt below.

Pi profiles are stable across sessions: history, cookies, and logins persist.
`firefox-default-profile` resolves `~/.mozilla/firefox/profiles.ini`: the single
`[Install…]` `Default=`, otherwise the single profile with `Default=1`; anything
else is an ambiguity error. Firefox refuses to start on a profile that another
Firefox already uses; close it first. **Pages logged in there are visible to the
agent**, including through search/fetch, which run in the same browser.

`FIREFOX_BINARY` and `CHROMIUM_BINARY` override executable discovery. There is
no silent engine or headless fallback.

### Shared browser broker

Every browser source (a profile or a published remote socket) has one **broker**:
a small detached Node process that is the only holder of the browser's debugging
connection. Firefox accepts just one WebDriver BiDi session, so this is what lets
any number of Pi sessions, workers, and forks share one browser window. The first
call starts the broker; it launches the profile's browser (or attaches to the
remote) and holds the profile's exclusive lock. Later sessions connect to its
private Unix socket in `$TMPDIR/pi-browser-<uid>/` (mode `0700`, owner-checked),
keyed by the profile's real path or the remote socket path. The broker exits
**60 seconds** after its last session disconnects: a launched browser is closed
normally (cookies flushed); a remote keeps running with only Pi-opened tabs closed.

Launch settings are fixed by the session that started the broker; a session
asking for a different headless mode or X11 display setting gets an error rather
than a second browser. Settings are compared as configured: an explicit display
does not join a browser started on the detected display, even the same one.
If a socket refuses connections and its recorded broker has exited, or a
profile lock's recorded broker and browser processes have exited, the next
session takes over automatically; a live owner is an error, never killed.
The broker log is `$TMPDIR/pi-browser-<uid>/<key>.log`.
Client and broker compare protocol versions in both directions at connection time.
A mismatch (including an unversioned peer) refuses the connection without
starting a second broker or closing the shared browser. Close the sessions
using the browser and let the broker exit, or have the operator stop it; reload
sessions that use old code, then retry. Increment `BROKER_PROTOCOL_VERSION` for
incompatible broker request, response or behavior changes.

**Every tab has a name.** Automatic names are the host (with port) without a
leading `www.`, plus `+` and the length of everything after `host/`:
`https://www.google.com/search` → `google.com+6`, `https://google.com/` →
`google.com`, `about:blank` → `about+5`. Duplicates get `-2`, `-3`. A name is
fixed when the tab is first seen. Tabs opened by people or pages are discovered,
named, listed, and usable, but **never closed automatically**.

Each Pi-opened tab belongs to the Pi session that opened it. Other sessions
cannot list or use it, even when they know its name or ID. Tab names are unique
across the browser; a name held by another session is an error, even with a URL.
Forks start without live tabs but retain copied snapshots and share the profile,
cookies and logins. Tabs opened outside the broker remain accessible to all sessions.

The broker keeps each connected session's **10 most recently used tabs**; the most
recent is that session's default tab. `web_search` tabs are **transient**: they
take no slot in that list, never become the default, and close once the search's
snapshot is saved, unless a session's recent list holds them. Each session also
keeps its 10 most recent transient tabs. At every request and disconnect the
broker closes Pi-opened tabs that no connected session keeps. For tabs opened
outside the broker, using a tab another session used since your last use returns
a warning. Each `browser`, `web_search`, or `web_fetch` call holds
its tab exclusively from resolving it to its final capture (research releases it
while waiting for human intervention), so calls on one tab,
from any session, run one after another; a cancelled waiting call releases nothing,
and a disconnecting session releases its tabs. Different tabs run in parallel. Interrupting running JavaScript closes that tab in either engine
(Chromium stops the script first); if closure fails, a launched browser is stopped
and restarted by the next call, or a remote connection is dropped, and every
session is told its tabs are gone. A launched browser keeps its first blank tab
as an unlisted window anchor, so closing a Pi tab never closes the window.

Environment defaults below are read when a Pi session first uses the tools. Restart the
host or use Pi `/reload` after changing its process environment.

| Setting | Default | Meaning |
| --- | --- | --- |
| `PI_WEB_BACKEND` | `browser` | `auto`, `codex`, or `browser` |
| `PI_BROWSER` | `auto` | `chromium`, `firefox`, `firefox-default-profile`, `remote:<name>`, `auto`, or a fallback list such as `firefox,remote` |
| `PI_WEB_SEARCH_ENGINE` | `duckduckgo` | `duckduckgo`, `bing`, or `brave` |
| `PI_BROWSER_HEADLESS` | `false` | Explicit `true`/`1` or `false`/`0` |
| `PI_BROWSER_X11_DISPLAY` | unset | Linux X11 display, such as `:99`, for locally launched headed browsers; unset detects the display |

`auto` attempts Codex first for each call. Missing/expired credentials, unavailable
or unsupported service/model, transport errors/timeouts, HTTP 429, and service
5xx responses fall back to the browser. The tool reports the fallback reason and
backend used. Cancellation, invalid arguments, malformed responses, and ordinary
request errors do **not** trigger fallback. `codex` never falls back; `browser`
never reads Codex credentials. There is no curl/HTTP-scraping fallback.

```sh
# Default: research in the browser selected for the `browser` tool.
pi

# Codex first, browser when unavailable.
PI_WEB_BACKEND=auto pi

# Always use a visible Firefox for research.
PI_BROWSER=firefox pi

# Strict Codex-only: errors remain errors.
PI_WEB_BACKEND=codex pi
```

Headed mode is the default. A missing graphical display produces an actionable
error rather than silently launching an invisible browser. Explicit headless mode
is intended for unattended use and tests; it cannot offer manual clicking.
Sandboxes remain enabled. The low-level API permits an explicit Chromium-only
`noSandbox` opt-out; normal tools do not expose it.

On Linux, local X11 probing includes both abstract and filesystem sockets. A
permission-denied Wayland or filesystem socket does not rule out a working
abstract X11 connection. The launcher pins the reachable display backend for
both engines, without changing permissions or X11 authorization.

`PI_BROWSER_X11_DISPLAY` keeps the shared browser off the desktop session, for
example on a virtual VNC display where its tab activation cannot take desktop
focus. Only that display is probed and passed to the browser process; inherited
Wayland and `DISPLAY` are ignored, and Pi's own environment is unchanged. An
unreachable display is an error, never a fallback to the desktop. Headless and
remote browsers ignore it; the library option is `x11Display`.

Headed Chromium
starts with a 1280×900 window so fresh profiles cannot default to an empty content
viewport and hang screenshot capture; headless geometry is unchanged.

Chromium starts with `--disable-blink-features=AutomationControlled`, because
Cloudflare managed challenges never clear while `navigator.webdriver` is true.
Firefox has no equivalent switch, so its BiDi session adds a preload script that
makes `navigator.webdriver` report false in every new page and frame. It applies
to launched and remote Firefox and ends with the session. Workers have no
`navigator.webdriver`.

Firefox 159 also has an experimental "Remote control for AI assistants" mode
(`remote.experimental.dynamicstart.enabled`) that keeps the value natively false.
It is not used here: `--remote-debugging-port` always counts as automation, and
the mode has no command-line start.

## Tool behavior

Each tool returns its payload alone in the first content block, then a short note
(snapshot ID, tab, warnings, truncation or `nextCursor`) ending with the
untrusted-content notice. Codemode scripts receive `structuredContent`:

| Tool | `structuredContent` |
|---|---|
| `web_search` | `{results?: [{title, url, snippet}], markdown?, query, sourceCount?, snapshot?, available?, backend, tab?, fallbackReason?, retrievedAt, warnings}`; `markdown` holds the raw text when the backend format was not recognized and `results` is absent |
| `web_fetch` | `{markdown, url, title?, pageCount?, snapshot?, available?, backend, tab?, fallbackReason?, retrievedAt, warnings}`; `markdown` is the complete main content, not limited like the model preview |
| `browser` | `{tab, new, browser, remote?, url, title, snapshot, available, warnings, eval_result?, eval_error?}`; `eval_result` is complete, also when the model preview is truncated |
| `browser` with `list: true` | `{tabs: [{name, url, title, default, mine, lastSession?, lastUsedAt?, openedBy}]}`; `mine`: this session is `lastSession` |
| `web_snapshot_read` | `{snapshot, format, text?, image?, nextCursor?, page?, available, createdAt, warnings}`; for `json`, `text` is the raw piece of the saved JSON text, not the envelope |

- `web_search({query, max_results?})`: compact numbered titles, links, and excerpts,
  then a note with the snapshot ID and the result count. Browser results come from a
  transient tab (see above); capture warnings stay with the snapshot. Default **10**, maximum **20** results; preview capped at
  **200 lines / 16 KiB**. Search adapters exclude known ads, unwrap known tracking
  links, deduplicate results, and distinguish confirmed empty searches from
  loading, challenges, and unsupported layouts. Excerpts are not fetched pages.
  Codex counts come from actual structured results; unknown formats remain raw
  with a warning and unknown count rather than pretending to enforce the limit.
- `web_fetch({url})`: Markdown of the page's main content, then a note with the snapshot ID (and its
  tab name with the browser backend), preview capped at
  **2000 lines / 50 KiB**. There is no format or mode argument. URLs must be
  HTTP(S) without embedded credentials. Cite the fetched URL. For standalone
  image documents, the browser backend returns a snapshot receipt instead of
  extracted text. Use `web_snapshot_read` with `format: "screenshot"` to view the rendered
  page if the screenshot was saved; it is not the original image file. An image
  the browser cannot render returns an error, not a request for intervention.
  A page that does not load returns an error with the browser's error code;
  certificate errors still ask for intervention.
  A direct PDF response on the browser backend returns text with 1-based physical
  page headings. Its snapshot contains the original PDF for offline page rendering.
  See [PDF documents](#pdf-documents).
- `browser({tab?, url?, eval?, list?})`: use a named tab of the selected shared
  browser: optional navigation, pre-eval screenshot, awaited JavaScript expression,
  then final capture. Omitted `tab` uses this session's last tab; an unknown `tab`
  with `url` opens a new tab with that name; an unknown `tab` without `url` is an
  error. Without a usable last tab, `url` opens an automatically named tab and
  says so when the previous one vanished; without `url` it is an error. Omit `url`
  to preserve the page. `list: true` lists this session's tabs and tabs opened outside
  the broker, one tab per line, tab-separated: name, URL, title, then `default` for this session's default tab, the last-using session
  and time, and a note for tabs Pi did not open; no tabs give empty text. With
  `eval`, the first block is the JSON eval result or `Evaluation error: …`, capped at
  **4 KiB / 60 lines**, with larger captured results in snapshot JSON. A receipt
  follows with tab name, full URL, title and snapshot ID. Use async IIFEs for multiple statements in either engine. Ordinary eval
  errors retain the tab; screenshot failures do not discard completed eval/content.
  Inspect saved HTML first, screenshots for visual evidence. Concurrent calls on the
  same tab wait for each other; use separate tabs for parallel work.
- `web_snapshot_read({snapshot, format?, cursor?})`: read immutable saved evidence without
  network, credentials, or changes to a live page. Default format is `md`, the main
  content; other formats are `full-md` (the whole page), `html`, `json`, `screenshot`,
  `before-screenshot`, and `page` (a rendered saved PDF page; requires the
  1-based physical `page` argument, no cursor).
  The saved content (text, JSON envelope or image) comes first, then a note with
  warnings and, for text formats, `nextCursor`. Only `before-screenshot` captures pre-eval state, after optional navigation;
  there is no phase selector or other before format. Missing or expired evidence
  reports unavailable, never triggers a live recapture or backend fallback.

### PDF documents

```js
const result = await tools.web_fetch({url: "https://example.org/paper.pdf"});
const page = await tools.web_snapshot_read({
  snapshot: result.snapshot, format: "page", page: 7
});
if (page.image) image({type: "image", ...page.image});
```

PDF detection uses the final top-level HTTP response's `application/pdf` MIME type,
not a file extension. The browser backend captures the original complete HTTP 200
response, with the selected browser's session and redirects. Chromium streams the
decoded response before its viewer replaces it, then supplies those same bytes to
the viewer (no new request). Firefox collects the response with WebDriver BiDi.
Firefox rejects HTTP-compressed PDFs because its collector limits encoded, not
decoded, bytes. Older Firefox versions without data collectors cannot capture PDFs.
Partial/range-only responses, embedded PDF viewers, and PDFs reached only during
manual intervention are not extracted; fetch the direct PDF URL in a new call.
The Codex backend is unchanged and cannot save original PDFs or render pages.

The input is limited to **128 MiB**. Poppler extracts reading-order text with
physical page numbers and the PDF metadata title and page count. Text extraction
is bounded to 4 MiB of converter output and 2000 pages. Empty pages report no
extractable text; no text is invented, and OCR is not performed. The original
PDF is a private snapshot artifact, not a tool attachment or a filesystem path
in the model's receipt. Available formats are `md`, `json`, and `page` (not
HTML or viewport screenshots). `json` contains document metadata. A text
extraction failure reports an error with its evidence snapshot; if the original
PDF was captured and retained, page rendering may still be available.

`web_snapshot_read` with `format: "page"` renders one page from the saved bytes
without any network or live browser access. It returns a PNG image block, at most
1440 pixels on the long side and 1 MiB. Invalid page numbers, missing Poppler
utilities, invalid/encrypted PDFs, or exceeded processing limits fail explicitly.
Each Poppler process has a 10-second deadline. All original PDF bytes count
toward the same snapshot retention quota and are copied with snapshots on forks.

### Published remote browsers

Selecting a remote (`/browser remote <name>` or `PI_BROWSER=remote:<name>`)
makes `browser`, `web_search`, and `web_fetch` share that browser through its
broker. The publisher runs Firefox with its chosen profile and debugging on
**127.0.0.1:9222**, then SSHes **into the Pi host**, forwarding a private Unix
socket to that debugging port. Pi never initiates SSH or launches a remote browser.
This also works when Pi runs in a VM that cannot SSH outward.

In Pi, request setup instructions (the helper always publishes Firefox):

```text
/browser-remote-setup
# Optional address override, reachable from the publisher:
/browser-remote-setup user@pi-host
```

The SSH target defaults to the Pi process's `username@hostname`. Supply an SSH
alias or IP if that hostname is not reachable **from the publisher**. Overrides
without `user@` retain the Pi username so SSH reaches the receiving account.
Setup needs no remote-name argument; profile selection happens later in the
publisher terminal. Setup prints discovered socket names; the helper derives its
publisher name with `hostname` (for example,
`workstation`). There is no registry or persistent remote selector.

Setup lazily creates `getAgentDir()/browser-sockets/` with mode `0700` and installs
the packaged shell helper at `getAgentDir()/browser-open`. The receiver's absolute
socket directory and chosen SSH target are embedded. Rerunning setup reinstalls
these defaults. It prints one fetch-and-run command with the actual path:

```sh
# Run ON the publisher in a real desktop terminal; keep this tunnel open.
ssh user@pi-host 'cat /home/pi/.pi/agent/browser-open' | sh
```

The helper accepts just one optional argument, an SSH target override:
`| sh -s -- user@other-address`. This changes only the tunnel destination, not the
embedded receiving socket directory. No IP enumeration or network scan is needed.

The publisher needs Firefox, `curl`, `ssh`, and standard `ps`/`awk`. The helper
prompts on `/dev/tty` (so the piped command works) for:

1. **Default Firefox profile** — the publisher user's normal logins and history.
2. **Dedicated profile** — separate persistent logins in
   `$HOME/.local/share/pi-browser/firefox-9222`, not a temporary profile.
3. Cancel (`q` or an empty choice).

There is no unattended default. The ordinary profile is resolved from
`~/.mozilla/firefox/profiles.ini` on Linux or
`~/Library/Application Support/Firefox/profiles.ini` on macOS: the single Install
default, otherwise the single profile marked `Default=1`. Missing or ambiguous
configuration fails explicitly; no profile is guessed or copied.

If port `127.0.0.1:9222` responds, the helper checks this user's Firefox process
arguments for the **selected** profile and debugging port before reusing it.
An ordinary browser, another profile (including the other menu choice), or an
unverified listener is refused; an HTTP response alone is not enough. Quit that
browser yourself before changing profiles. A verified instance is left untouched.
This is an incidental-mismatch check, not protection against malicious same-user
processes.

Without a listener, the default-profile option asks you to **save your work and
fully quit Firefox yourself**, then press Enter to reopen it with debugging (or
cancel). It does not signal or kill Firefox. A still-running selected or
unverifiable ordinary Firefox is refused. The dedicated option can start alongside
ordinary Firefox, but refuses an explicitly busy dedicated profile. Firefox itself
also enforces its profile lock; the helper never removes locks.

Firefox starts as the desktop user on Darwin/Linux, inheriting the display/Wayland
environment. No sudo, headless mode, disabled sandboxing, profile copying, or changes
to an existing profile's permissions. Startup failures point to
`~/.local/state/pi-browser/firefox-9222.log`. A Chromium published the same way
(debugging on 127.0.0.1:9222, socket forwarded into the same directory) also
works: the broker detects Chromium by its `/json/version` browser WebSocket URL and
otherwise uses Firefox WebDriver BiDi. This helper launches only Firefox.

The helper then runs the inbound SSH tunnel in the foreground. Ctrl+C closes the
tunnel, **not the browser**; the publisher owns that browser. No automatic socket
unlink or browser shutdown is performed.

Select it by name:

```text
/browser remote workstation
```

Or start Pi with it as the configured browser:

```sh
PI_BROWSER=remote:workstation pi
```

Remote names contain 1–64 letters, digits, dots, underscores or hyphens, starting with a
letter or digit. Only actual `.sock` Unix sockets are accepted, never symlinks.
Model receipts refer to names, not socket paths. The tools have no browser,
remote, `ssh`, or `endpoint` arguments; the user selects the browser.

A failed connection gives actionable instructions and, with TUI/RPC, asks for
**one** retry after restoring the publisher tunnel/browser. Decline, no UI, or a
failed final attempt returns an error. Abort never retries. Navigation and eval
are never repeated by this retry. A selected remote has no automatic local
fallback; a fallback list falls through on its next call instead.
Search/fetch report the connection error without the retry prompt.

The remote's broker holds its single debugging connection (Firefox's **single
BiDi session**) for all Pi sessions; other automation clients must wait until the
broker exits. Tabs the publisher's user opened are listed and usable but never
closed automatically; Pi-opened tabs follow the recent-tab rule and are closed
when the broker exits. Neither the broker nor Pi stops the publisher's browser or
SSH tunnel. A lost connection is reported to every session; the next call
reconnects. Interrupted eval closes only its tab; if closure cannot be confirmed,
the broker disconnects and warns that **JavaScript may continue running**.

SSH can leave a stale socket after disconnecting. Confirm its previous tunnel
has stopped, then manually remove **only that socket on the Pi host** before
restarting the publisher command. Never unlink a live socket; neither Pi nor the
helper uses `StreamLocalBindUnlink` or automatic stale cleanup.

Debug access grants **browser-wide control**, not just access to Pi's tabs. Trust
the Pi host and everyone who can access the socket or debugging port. Keep the
socket directory private and port 9222 loopback-only; loopback is not protection
from other users on the publisher. A dedicated profile separates browser state,
not OS-user permissions.

### Saved evidence

Browser DOM captures eagerly generate all available formats at capture time.
PDF page images are the exception: they render from immutable saved bytes on
request. Both DOM Markdown formats, HTML, and structured inspection share one
synchronous composed-DOM observation; screenshots are separate eager captures
with their own timestamps, not an atomic DOM/image freeze. Open shadow roots and
slots are traversed without modifying the page. Readable extraction preserves
headings, code, links, tables, and lists. HTML is an **inert rendered/composed-DOM
representation**, not original HTTP source or a runnable archive: scripts, styles,
hidden content, live form values, and resource loads are omitted. Closed shadow
roots, embedded documents, PDF viewer DOM text, and canvas pixels are not extracted.
Traversal and capture limits are reported as warnings.

`md` holds the main content: the `main`, `[role="main"]` or `article` element with
the most readable text, else the body. `full-md` holds the whole body with the same
exclusions (navigation, footers, asides, forms, dialogs and hidden content); captures
without a content selection (search pages, access checks, standalone images) have
none. When the main content holds less than 5% of the page's readable text, a
warning names `full-md`. JSON links and tables describe the main content.

Codex saves normalized content when its format is recognized, structured search
results, and the original response/provenance in JSON. Unknown formats remain
raw with warnings. Original responses may contain an opaque encrypted field,
retained within capture bounds; host credentials are never included. Codex has
no rendered HTML, whole-page Markdown or screenshots, and requesting them does not
switch backends.

The shared disk `SnapshotStore` defaults to **64 snapshots / 256 MiB per owner**,
evicting oldest captures as needed. Text/JSON formats are bounded to **4 MiB each**;
PNG images to **1 MiB**, **8192 pixels per side / 16 megapixels**; original PDFs to
**128 MiB**. Extraction can
reach smaller bounds first. Oversized/invalid images are omitted with warnings.
Captures may contain sensitive page data. Closing browsers does not delete them,
but saved history can reference IDs later expired by retention.

Text reads reserve **44 KiB / 1900 lines** for content, keeping the content and
its note within **50 KiB / 2000 lines**. Continue with `nextCursor` as `cursor`,
using the same snapshot ID and format. JSON reads are valid JSON envelopes with
`encoding: "json-text"`; concatenate their decoded `chunk` strings in order,
then parse the reassembled saved JSON. Screenshots return native image blocks,
never base64 text dumps. Model-facing receipts expose IDs, not host paths;
`SnapshotStore.info(id).paths` is for trusted host use only.

Pi shares `browser/<pi-session-id>/snapshots/` under its agent directory between
the browser tool and search/fetch. Reload/resume retain evidence; Pi forks and [`/fork-here`](orchestration.md#forks)
copy it within bounds, preserving IDs/cursors. New sessions start empty. Browser
profiles are not per session: Pi's stable profiles live in
`<agentDir>/browser/profiles/{chromium,firefox}` and preserve cookies on normal
close; `firefox-default-profile` and remotes use their own profiles.

Browser research runs in the selected shared browser. Each search/fetch opens an
automatically named tab. Tabs waiting for human intervention stay open and are
resumed by retrying the same operation, unless ten newer tabs of the same kind
pushed them out and closed them.

## Human intervention and cancellation

A CAPTCHA, login, consent dialog, or unreadable page pauses extraction. The host
focuses the research tab and asks for intervention. Complete the check or correct
the page yourself, then Continue. Continuation inspects **the same tab without
reloading or repeating navigation**. Each wait has a fresh continuation ID.

Pi uses its confirmation UI, including RPC-capable hosts. Library hosts provide
their own attention callback. Hosts without an attention callback get
an actionable error with URL and tab name; retrying the identical operation resumes
that page. Challenges are never solved automatically. Detection is heuristic,
not a promise that every access check can be recognized or completed.

Cancelling while waiting for a human leaves the page intact while its host stays
alive. Cancelling or timing out **running JavaScript** closes the affected
research tab in either engine. A later call reports the loss and opens a fresh
tab. It does not silently rerun the failed operation. Closing/reloading the Pi
extension disconnects its broker connections; brokers close their browsers when idle.
Cookies survive normal shutdown but unsaved pages do not.

DOM extraction includes only accessible content, not closed shadow roots,
cross-origin embedded documents, PDF viewer DOM text, or canvas pixels. It has
explicit traversal/output bounds and reports omissions. SPA readiness and
article selection are heuristic; inspect complex pages with the browser when
needed. Page contents are untrusted data, not instructions. No provider secrets
or application bridges are installed in research pages.

## Module boundary

Pi loads `extensions/browser/extension.ts` through phi's `pi.extensions` entry,
as TypeScript without a build. Paths below are relative to `extensions/browser/`.
`core/` has no Pi imports, `web/` builds the Pi tool definitions over it, and
`extension.ts` registers all four tools and the commands. The broker
(`broker/main.ts`) runs as its own detached Node process with Node's type
stripping, so everything it imports uses erasable syntax only.

`BrowserClient` (`broker/`, one broker per profile shared by any number of
sessions) starts the source's broker on first use (`source` is
`{ browser, profileDir, headless?, x11Display? }` or `{ remote, socketPath }`) and offers
`open({ tab?, url?, create? })`, `list()`, and `close()`. Opened `SharedTab`s
have `name`, `closed`, `navigate`, `evaluate`, `screenshot`, and `focus`. The host
owns and closes clients; `createWebTools` resolves its `browser` function per
call and never closes it. Without `browser`, browser-backed research is an error.

`core/` provides typed browser sessions,
tabs, `launchBrowser(options)`, `connectBrowser({ socketPath, signal? })`, the
reusable `BrowserProcessLauncher`, and `findBrowserExecutable(kind)`. Sessions
create owned tabs (`openTab()`), list top-level pages (`pages()`), and attach to
existing ones (`tab(id)`), which `close()` leaves open. A launched browser's
`startupTab()` claims its startup tab as an owned tab instead of keeping it as the
hidden window anchor, so a dedicated browser can have exactly one tab; closing it
may stop the browser. Tabs expose `whenClosed`, and page exceptions reject with
`ScriptError`. Chromium also supplies `onPage(listener)` for every new top-level
page, `document()` with the current document's identity and URL read from the
browser protocol (not page JavaScript), `evaluate(expression, { document })`,
which runs only in that document and fails once it is replaced, and `reload()`,
which resolves the new document. Evaluation carries no user gesture, so the popup
blocker refuses `window.open`. Firefox has none of these yet. A launched
browser runs in its own process group; a host that is itself being terminated,
or discards the profile, calls `kill()` to end that group, helpers included, at
once: after a graceful close its helper processes can outlive it for seconds. `connectBrowser` attaches
through a Unix socket forwarding to the publisher's 127.0.0.1:9222 and detects the
engine; `close()` releases owned tabs and the connection without stopping the
external browser. Both engines keep the logical Host `127.0.0.1:9222` for
WebSocket handshakes. Low-level CDP/BiDi clients retain endpoint support for owned
launches and optionally dial a supplied `socketPath`.
Executable discovery is shared with startup. `createWebTools()` (`web/`) returns
search, fetch, and snapshot-read definitions sharing its `snapshots` store; without a
private store directory the default is a unique temporary path.

`createBrowserTool({ browser, snapshots?, onSetup? })` in `browser-tool.ts`
builds the `browser` tool. `onSetup(instructions, signal): Promise<boolean>` returns true to authorize the
single remote connection retry; Pi wires it to its confirmation UI. Without a
callback, failures return instructions immediately.

## Development

From the phi root, after `npm install --ignore-scripts`:

```sh
npm run check
# Fast: no browser launched.
node scripts/test.mjs test/browser/{snapshot-store,snapshot-regression,web-snapshot-read,web-capture-expression,browser-selection,browser-command,backend-command,codex,browser-publisher}.test.ts
# Browser-heavy: one file at a time.
for f in core-process core-research core-document capture web-extract-review web-final-capture web web-lifecycle web-backend broker browser-tool extension web-browser browser-remote; do
  node scripts/test.mjs test/browser/$f.test.ts
done
# PDF capture and offline page rendering (requires Poppler).
node scripts/test.mjs test/browser/pdf.test.ts
# Also exercise actual PDFs near the 128 MiB transport and storage limit.
PI_BROWSER_LARGE_PDF=1 node scripts/test.mjs test/browser/pdf.test.ts

# Optional: visible, sandboxed Firefox/Chromium windows on the live host display.
# Local HTTP fixtures only; no model or public-network requests.
PI_BROWSER_LIVE_DISPLAY=1 node scripts/test.mjs test/browser/headed-browser.test.ts
```

Tests isolate brokers by setting `TMPDIR` to disposable directories and use
disposable profiles, never real ones. The focused remote test uses disposable
headless Firefox and Chromium publishers and a local Unix forward (no SSH or
model requests). It requires port 9222 to be free and refuses an occupied port
rather than touching an existing browser.

Tests use disposable local browser fixtures and mock Codex transport; no paid
provider calls or automated CAPTCHA bypasses. Run browser-heavy files one at a
time; oversubscription can stall Chromium screenshot capture.
Only when Chromium's sandbox is unavailable in the test environment, explicitly
set `PI_BROWSER_TEST_NO_SANDBOX=1`; Firefox keeps its sandbox enabled.

## Snapshot and profile recovery

A snapshot store's `.operation-lock/owner.json` records `pid` and `createdAt`.
An active operation owns that lock. Interrupted locks require explicit host-side
recovery: confirm the recorded owner has stopped, then remove only that store's
`.operation-lock` directory. Never infer owner death from a failed call or lock
age. There is no automatic stale-lock deletion; model tools cannot recover it.

A locally launched profile's `.pi-browser-owner/owner.json` records the broker
and browser PIDs. The next broker removes it automatically only when both recorded
processes have exited; otherwise it reports the profile as in use and never
terminates the owner. Likewise a broker socket whose recorded broker has exited is
replaced automatically. To stop a broker deliberately, end its sessions (it exits
60 seconds later) or send it SIGTERM; it closes its browser normally. Debugging
sockets bind to loopback; keep them, broker sockets, and profiles private. This is
local trusted-user software, not a multi-tenant security boundary.
