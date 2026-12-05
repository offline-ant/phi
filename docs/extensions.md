# General extensions

phi's general Pi extensions, one directory per area under `extensions/`, each
loaded through its `index.ts`. They work in any Pi TUI; only the `ask` fork
option needs an hc terminal and phi's orchestration. Tests:
`node scripts/test.mjs $(find test/extensions -name '*.test.ts')`.

| Area | Tools | Commands and behaviour |
|---|---|---|
| `ask` | `ask` | One TUI form for the model's questions |
| `safety` | `bash`, `edit`, `write` | 900 s default bash timeout, post-write lints, `/exec-lints` command lints |
| `py` | `py` | One-off Python scripts through `uv` |
| `session` | `prompt_history`, `self_compact` | `/tools`, the prompt after an unrecovered error |
| `ui` | | `#` snippets, plain working text, `/cwd`, `/vim`, `/copy-quote` |
| `git` | | `/git-commit`, `/worktree` |
| `context` | | `AGENTS.d/` auto-loading, `/init-agents-md` |
| `workboard` | `present_guidance` (during `/ugo`) | `workboard.md` context, `/new-workboard`, `/new-workflow`, `/ugo`, `/ugo-pause` |
| `document-flow-review` | `document_flow_review` (inactive by default) | `/document-flow-review` |

The [`saved-sessions`](../skills/saved-sessions/SKILL.md) skill finds saved
conversations and reopens one in a new hc terminal.

## Contracts with other areas

[`lib/events.ts`](../lib/events.ts) holds what these extensions share with
orchestration:

- `phi:fork` (`FORK_EVENT`): `ask` asks orchestration to fork the conversation,
  ending before the model-issued call (`ask`, or the codemode call whose script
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
  fork appends `{owner: null}` to take its tools back. Ugo's own state
  (`phi:ugo-state`) controls tools the same way while Ugo is active.

`exec-lints` also inspects orchestration's `panel-start` and `panel-send`
commands and points to its `wait`, `do` and `delegate` tools.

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
- `edit` and `write` show post-write warnings: `ty` for Python (a PEP 723
  script is checked in the environment `uv` selects for it; unresolved imports
  explain how to expose them), `shellcheck` for shell scripts. The `edit`
  guideline steers file changes away from bash.
- `/exec-lints` toggles command lints on `bash`, `py`, `panel-start` and
  `panel-send`:
  - git and pipe-tail guards;
  - the first standalone local `grep` is blocked once in favor of `rg`;
  - a local `sleep` of 6 seconds or more, or any `sleep` in a shell loop, is
    blocked in favor of the `wait` tool (not in `panel-start`);
  - the first command per chat that rewrites a file with inline Python,
    `sed -i`, `perl -i` or a `cat`/`tee` heredoc is blocked with a reminder to
    use `edit` or `write`; later ones pass;
  - `pi` launches with `--no-session`, `-p` or `--print` are always blocked,
    pointing to `do`/`delegate`, or to `ask` when spawning failed.

  Commands of 120 characters or more skip every lint except the git guards, the
  Pi launch guard and the rewrite reminder. This is command inspection, not a
  security boundary.
- Under `PI_REMOTE` ([remote execution](orchestration.md#remote-execution-over-ssh-pi_remote))
  `bash`, `edit` and `write` run over SSH with the same 900-second default and
  no post-write lints: local linters cannot see the remote files. Command lints
  still apply.

## py

`py({code, dependencies?, timeout?})` runs source in a fresh interpreter; use
`print()` for results. Nothing survives between calls. Each call gets a private
folder `${XDG_RUNTIME_DIR:-/tmp}/pi-py-<uid>/<id>` (mode 0700) holding
`input.py` and the combined `output`, exported to the script as `PY_DIR` and
reported in the result; later calls reuse results by loading files saved there.
A base folder that is a symlink or owned by another user is refused.

The tool is on by default and can be toggled in `/tools`; `bash` must be
enabled, since py runs through Pi's nested bash tool (hooks, streaming,
cancellation, timeouts and output recovery included). Under `PI_REMOTE` that
bash runs over SSH, so the interpreter, `uv`, the code and `PY_DIR` are on the
remote host; `py.json` stays local.

`uv run` uses an isolated environment and an installed interpreter; Python is
never downloaded, and the project environment, dependencies and lockfile are not
used. Bytecode writes, uv configuration and `.env` files are ignored. Optional
`dependencies` are named registry requirements (extras and version comparisons;
no URLs, paths, editable installs or markers). They must be allowed by the
user's `<agentDir>/py.json`, for example `{"dependencies": ["numpy", "pandas"]}`,
read on every call; a missing file allows none and an invalid one fails closed.
The agent must not change that policy. All resolved packages, transitive ones
included, have a 30-day upload cooldown (`--exclude-newer 30d`) and install from
wheels only (`--no-build`). These controls are not a sandbox.

Direct calls show combined output; codemode receives `output`, `truncated`,
optional `full_output_path`, `exit_code` and `wall_time_seconds`. Model-facing
output keeps the last 2,000 lines or 50 KB.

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
- `prompt_history({idx?})` returns the exact text of one user prompt on the
  current branch, compacted ones included; `idx` counts like Python (0 first,
  -1 current).
- `self_compact({note})`, called alone in its batch at a clean checkpoint, ends
  the run, runs Pi's native compaction (each summary capped at 3,000 words) and
  delivers the note verbatim as the next message, which continues the work. It
  never retries; a failure is reported and work stops. A codemode script alone in
  its batch may call it last: the handoff then belongs to the codemode call, and
  needs a codemode tool whose result ends the run when a nested result has
  `terminate`. Pi's built-in codemode does not end it, so there the handoff is
  skipped with a report. From 69% context usage a
  reminder is added to each model request, not saved. Adapted from
  [disler/self-compact-pi-agent](https://github.com/disler/self-compact-pi-agent) (MIT).
- When a run ends in an error nothing else recovers from (after Pi's retries
  and compaction), a dialog shows the error: **Continue** sends `continue`;
  **Type my own reply** or cancelling leaves you at the input. Your own aborts,
  sessions without UI, queued work and claimed failures are skipped; anything
  that starts a new run closes the dialog.

## ui

- `#key` completes to a prompt snippet: `#principles`, `#cut`, `#simplify`,
  `#delegate-review`, `#ts`, `#delegate-progress`, `#supervise`,
  `#api-review`, `#enrich`, `#distill` (see `extensions/ui/snippets.ts`).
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

## Workboard and Ugo

`/new-workboard` creates `workboard.md`; when it exists in the working
directory it is loaded into the agent's context as active state. `/new-workflow`
creates the editable `workflow.md` guidance policy.

`/ugo` runs the workboard in a loop inside this Pi session. `workboard.md` has
sections such as `needs-enrichment`, `ready`, `implementing`, `needs-decision`,
`needs-distill` and `previous-done`. It is active state, not a backlog: keep
unpromoted ideas in another file and promote them to `needs-enrichment` (to
investigate and plan) or `ready` (to execute).

Each iteration has two phases, each in a fresh session:

1. **Guide:** read `workboard.md`, follow `workflow.md` (created with the
   default policy when missing) and call `present_guidance` with one outcome.
   The prompt also carries the previous guidance result and the previous do
   phase's reflection, which the guide may turn into workboard items.
2. **Do:** run the chosen prompt. Afterwards ugo asks for a no-tools reflection
   with `Retrospective` and `Simplify` notes and appends it to the result.

Ugo commits after every phase that changed files (`git add -A`), with the
guidance, prompt, session file, result and reflection in the message; a failed
commit pauses it. Starting needs `workboard.md`, a git repository and a clean
worktree apart from `workboard.md`, `workflow.md` and `scratch/`.

| `present_guidance` status | Fields | Next |
|---|---|---|
| `CONTINUE_WORK` | `item`, `reason`, `nextPrompt` (must say how to update `workboard.md`) | Do phase with `nextPrompt` |
| `UPDATE_WORK` | `item`, `reason`, `workboardUpdate` | Do phase that edits only `workboard.md` |
| `REQUIRE_HUMAN_DECISION` | `item`, `reason`, `artifact` (`scratch/decisions/<slug>.md`), `choices` | Wait for a decision |
| `EMPTY_WORKBOARD` | `item`, `reason` | Wait for new work |

The default policy works through `needs-enrichment -> ready -> implementing ->
needs-distill`: enrichment gathers context without implementing and has a new
or changed plan reviewed with `do`; `ready` gets the lightest safe execution
prompt; `implementing` continues from its handoff; distillation moves durable
facts into the owning docs and removes stale state.

**Decisions.** The guide writes the decision artifact (question, context,
options, recommendation, consequences, and an empty response section). Write
`DONE: <decision>` or `CLARIFY: <what is missing>` on a line in `workboard.md`
or any `scratch/decisions/*` file: `DONE` moves the item to `ready` (or the
section the signal names), `CLARIFY` to `needs-enrichment`, then the loop
continues. **Empty workboard:** ugo stays active and starts the next guide
phase when `workboard.md` changes with only the allowed files dirty.

**Control.** The loop runs until a decision is needed, the workboard is empty,
a commit fails, Escape, or `/ugo-pause`. `/ugo-pause` does not abort a turn: it
pauses after the current phase's checkpoint, or at once while ugo waits on
files. `/ugo` resumes a paused, waiting or empty loop and reports the phase of
a running one. While ugo is active it controls the tools; `/tools` refuses.
