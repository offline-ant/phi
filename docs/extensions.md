# General extensions

phi's general Pi extensions, one directory per area under `extensions/`, each
loaded through its `index.ts`. They work in any Pi TUI; only the `ask` fork
option needs an hc terminal and phi's orchestration. Tests:
`node scripts/test.mjs $(find test/extensions -name '*.test.ts')`.

| Area | Tools | Commands and behaviour |
|---|---|---|
| `ask` | `ask` | One TUI form for the model's questions |
| `safety` | `bash`, `edit`, `write` | 900 s default bash timeout, changed-file lints, `/exec-lints` command lints |
| `session` | `self_compact` | `/tools`, the `memory` prompt section, the prompt after an unrecovered error |
| `ui` | | `#` snippets, plain working text, `/cwd`, `/vim`, `/copy-quote` |
| `git` | | `/git-commit`, `/worktree` |
| `context` | | `AGENTS.d/` auto-loading, `/init-agents-md` |
| `document-flow-review` | `document_flow_review` (inactive by default) | `/document-flow-review` |
| `interface` | `code` | The minimal (default) or full interface, `--interface`; `mapi` |

The [`agents`](../skills/agents/SKILL.md) skill reads, waits for and messages
other live agents through hc, and finds and reopens saved conversations.

## Contracts with other areas

[`lib/events.ts`](../lib/events.ts) holds what these extensions share with
orchestration:

- `phi:fork` (`FORK_EVENT`): `ask` asks orchestration to fork the conversation,
  ending before the model-issued call (`ask`, or the script call whose script
  asked), into a new hc terminal. The handler sets the
  request's `result` promise; without one the fork fails with a message. The
  option appears only when `HC_TERMINAL_ID` is set.
- `phi:error-claim` / `phi:error-continue`: a run whose failure an extension
  owns (a worker finishing its result) claims it at `agent_end`, so the error
  prompt stays away; Continue announces the text it sends.
- `phi:self-compact-handoff`: `self_compact`'s pending, resumed or failed
  handoff, so a worker does not finish in between.
- Session entries `phi:tool-selection` (`{enabledTools}`, written by `/tools`)
  and `phi:tool-control` (`{owner}`): while the latest control entry names an
  owner, such as a worker, `/tools` neither applies nor edits a selection; a
  fork appends `{owner: null}` to take its tools back.
- Session entry `phi:interface` (`{mode}`, [`lib/interface.ts`](../lib/interface.ts)):
  the interface the branch runs. Workers record their parent's.

`exec-lints` also inspects orchestration's `panel_start` and `panel_send`
commands and points to its `wait` and `do` tools.

## ask

The model asks interactive multiple-choice or free-form questions, answered in
any order. A skipped question is reported as `(unanswered)`; cancelling the
whole ask is reported separately. One form stacks all questions and scrolls to
keep the focused row and its question in view: up/down move, Tab/Shift+Tab jump
between questions, Enter selects or toggles, Right/Ctrl+E edits an option or
Other as text in an embedded editor, Delete/Backspace clears the answer, the
Submit row submits (unanswered questions included) and Esc cancels. These are
the keybindings `ask.nextQuestion`, `ask.previousQuestion`, `ask.edit`,
`ask.clear` and the `tui.select.*` bindings. A lone single-choice question
submits with its answer. While the form is open, hc reports the terminal as
`blocked`.

In an hc terminal each question also offers **Fork (discuss separately)**: edit
a discussion prompt, start a fork in a new terminal, then come back to the
unchanged questions. Other modes than the TUI are told that ask needs it.
Codemode scripts may call `ask`.

## safety

- `bash` is Pi's own tool whose omitted `timeout` is 900 seconds; explicit
  values keep Pi's validation. Shell settings, cwd, streaming, cancellation and
  results stay native.
- `bash`, `edit` and `write` use the same file lints: `ty` for Python (a
  PEP 723 script is checked in the environment `uv` selects for it; unresolved
  imports explain how to expose them), `shellcheck` for scripts with a Bash/sh
  shebang, and a Rust check for unjustified `String::from_utf8_lossy`.
  Bash scans its command for literal paths, including quoted paths and
  heredoc contents, resolving relative paths from the working directory and
  literal `cd` destinations. It compares named files before and after
  completed commands (also nonzero exits): content hashes up to 1 MiB per
  lintable file, metadata above that limit. New files are checked too.
  Variables, globs and constructed paths are not resolved; this is
  best-effort feedback for named files, not proof of all writes.
- Warnings are attached to the tool result, not a user message or a command
  failure. Bash's structured result adds optional `lintWarnings` without
  changing its stdout. When a script calls bash, the enclosing tool result
  also reports these warnings even if the script returns only stdout.
- `/exec-lints` toggles command lints on `bash`, `panel_start` and
  `panel_send`. They parse local commands, also behind wrappers and in
  `<shell> -c` scripts; quoted text, heredoc bodies and `ssh` commands are not
  inspected. They apply regardless of command length:
  - `git restore` is always blocked, except `--staged` without `--worktree`;
  - `git checkout` and `git stash` (not `stash list` or `stash show`) are blocked
    once per exact command; the same command passes later in the session, for
    example after the user approved it;
  - a local `sleep` of 6 seconds or more, or any `sleep` in a shell loop, is
    blocked in favor of the `wait` tool (not in `panel_start`);
  - `pi` launches with `--no-session`, `-p` or `--print` are always blocked,
    pointing to `do`, or to `ask` when spawning failed.

  This is command inspection, not a security boundary.
- Under `PI_REMOTE` ([remote execution](orchestration.md#remote-execution-over-ssh-pi_remote))
  `bash`, `edit` and `write` run over SSH with the same 900-second default and
  no changed-file lints: local linters cannot see the remote files. Command lints
  still apply.

## session

- `/tools` opens a toggle list of every tool that changes the active tools at
  once and records the selection on the branch. The `app.models.save` key
  (Ctrl+S by default) saves it as the global
  default `{"enabledTools": [...]}` in `<agentDir>/tool-selection.json`, used by
  branches without their own selection; without one, Pi's own active set
  stands. The selection is reapplied at session start, on branch changes, and
  before a prompt when it changed. Tools Pi activates itself in between (MCP's
  `codemode` or `tool_search`, tools `tool_search` loads) stay active; selected
  tools that register later become active.
- The `memory` system-prompt section names the folder of the session's JSONL
  log, so the agent can search its own and earlier sessions. It names the
  folder, not the file: a `do` worker's system prompt then equals its parent's,
  so the worker's first request reuses the parent's prompt cache. No section
  without a session file or under `PI_REMOTE`.
- `self_compact({note})`, called alone in its batch at a clean checkpoint, ends
  the run, runs Pi's native compaction (each summary capped at 3,000 words) and
  delivers the note verbatim as the next message, which continues the work. It
  never retries; a failure is reported and work stops. A `code` script alone in
  its batch may call it last: the handoff then belongs to the `code` call, whose
  result ends the run. Pi's `codemode` does not end the run, so from its
  scripts the handoff is skipped with a report. The first turn that ends at 69%
  context usage or more saves a visible reminder, marked as automatic and
  ignorable, once per compaction cycle. It stays in place, so later requests do
  not edit earlier input (OpenAI drops reasoning after such an edit). Adapted from
  [disler/self-compact-pi-agent](https://github.com/disler/self-compact-pi-agent) (MIT).
- When a run ends in an error nothing else recovers from (after Pi's retries
  and compaction), a dialog shows the error: **Continue** sends `continue`;
  **Type my own reply** or cancelling leaves you at the input. Your own aborts,
  sessions without UI, queued work and claimed failures are skipped; anything
  that starts a new run closes the dialog.

## ui

- `#key` completes to a prompt snippet: `#principles`, `#cut`, `#simplify`,
  `#delegate-review`, `#ts`, `#delegate-progress`, `#supervise`,
  `#api-review`, `#distill` (see `extensions/ui/snippets.ts`).
- The working status is the plain text `Working...`, without a spinner.
- `/cwd <path>` switches Pi's working directory.
- `/vim` opens the conversation in `$VISUAL`/`$EDITOR`/`vim`; changed lines are
  sent as the next user message.
- `/copy-quote` copies a blockquote of the latest completed answer: one quote
  at once, several through a numbered picker. Nested quotes stay inside their
  enclosing quote without markers; the Markdown inside is kept. It uses Pi's
  clipboard helper (OSC 52 included) and micromark for exact source positions.

## git

- `/git-commit [message]` runs `git add -A && git commit -m <message>`,
  default message `auto`.
- `/worktree <name>` creates `../<repo>-<name>` as a git worktree, forks the
  session's current branch into it (a new file; the source stays untouched)
  and switches Pi there.

## context

- Before every run, `AGENTS.d/` in the current directory and every ancestor is
  loaded, outermost first: each directory's top-level files and file symlinks
  alphabetically, with subdirectories listed in a tree but not loaded. Paths are
  relative to the current directory; contents refresh each run. Under
  `PI_REMOTE` the remote directory's `AGENTS.d/` loads instead
  ([remote execution](orchestration.md#remote-execution-over-ssh-pi_remote)).
- `/init-agents-md [instructions]` asks the agent to create or update
  `./AGENTS.md` from the [rules template](../extensions/context/agents-md-template.md),
  keeping the project's own rules.

## document-flow-review

`/document-flow-review <file> [--profile <reader profile>]` and the
`document_flow_review({file, prompt?})` tool (inactive by default; enable it in
`/tools`) run an isolated reader agent without context, skills or tools. It
reads Markdown in 3–6-sentence units and assesses whether each follows from
what came before: flow, definitions, transitions, contradictions and late
information, not factual truth. The session, metadata and review are saved
under `scratch/document-flow-review/` in the working directory.

## Interface

Each session runs one of two interfaces, recorded on its branch as
`phi:interface`:

- **minimal** (the default): the model gets `bash`, `code` and a short preamble
  (`PREAMBLE` in `extensions/interface/index.ts`) in place of Pi's preamble,
  tool list, rules and docs sections. Project context, skills, cwd and named
  sections stay. `code` is Pi's codemode under its own name, with a shorter
  description of its own that lists the callable tools by script name
  (`panel_start`) and those that return objects; `describeTool()` shows a tool's
  description without its prompt guidelines, which are rules for the full
  interface; a nested result with `terminate` (`self_compact`) ends the run
  after a script that did not fail. Every other active tool stays callable
  from scripts, so `/tools` selects what scripts can reach. Model-only tools
  are not callable. Pi's `codemode` stays inactive.
- **full**: Pi's prompt and every active tool, with Pi's `codemode`; `code`
  stays inactive.

`--interface minimal|full` records that interface for the session, also on
resume; without it a session keeps the recorded one, and a session without one
records minimal. `mapi` (`bin/mapi`) runs `pi --interface full`. The record is
in the session, so hc restarts and the watcher handoff keep it; Pi's resume
command keeps only Pi's own flags. Workers record their parent's interface;
forks copy it with the branch. Before each run the interface sets its tools
last, after `/tools`, worker requests and Pi's own activations.

`code` is not named `codemode`: Pi has no command-line option to turn off its
built-in codemode, which the full interface uses, and an extension tool of that
name would replace it with a startup warning. Pi's renderer titles `code` rows
"codemode".
