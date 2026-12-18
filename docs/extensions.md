# General extensions

phi's general Pi extensions: one directory per area under `extensions/`. They work
in any Pi TUI; only the `ask` fork option needs an hc terminal and phi's
orchestration. Tool and command descriptions are in the code; this page holds what
they do not show. Tests:
`node scripts/test.mjs $(find test/extensions -name '*.test.ts')`.

| Area | Gives |
|---|---|
| `ask` | the `ask` tool ([below](#ask)) |
| `safety` | `bash`, `edit` and `write` with lints ([below](#safety)) |
| `session` | `/tools`, `self_compact`, the `memory` prompt section, the error prompt ([below](#session)) |
| `ui` | `#` prompt snippets (`snippets.ts`), plain `Working...` status, `/cwd`, `/vim`, `/copy-quote` |
| `git` | `/git-commit`, `/worktree` |
| `context` | `AGENTS.d/` loading (`agents-d.ts`), [hypno-toad](#hypno-toad), `/init-agents-md` from the [rules template](../extensions/context/agents-md-template.md) |
| `document-flow-review` | `/document-flow-review` and the `document_flow_review` tool (inactive until enabled in `/tools`): an isolated reader checks whether each part of a Markdown document follows from what came before |
| `interface` | `code`, `--interface`, `mapi` ([below](#interface)) |

## Contracts with other areas

[`lib/events.ts`](../lib/events.ts) and [`lib/interface.ts`](../lib/interface.ts)
define what these extensions share with orchestration, each contract in its doc
comment: the events `phi:fork` (ask's fork option), `phi:error-claim`,
`phi:error-continue` and `phi:self-compact-handoff`, and the session entries
`phi:tool-selection`, `phi:tool-control` and `phi:interface`. `exec-lints` also
inspects orchestration's `panel_start` and `panel_send` commands and points to its
`wait` and `do` tools.

## ask

One TUI form for the model's questions, answered in any order. A skipped question
is reported as `(unanswered)`; cancelling the whole form is reported separately.
The keybindings are `ask.nextQuestion`, `ask.previousQuestion`, `ask.edit`,
`ask.clear` and the `tui.select.*` bindings. While the form is open, hc reports the
terminal as `blocked`. In an hc terminal each question also offers
**Fork (discuss separately)**: edit a discussion prompt, start a fork that ends
before the model-issued call, then come back to the unchanged questions.

## safety

- `bash` is Pi's own tool with a 900-second default timeout
  ([`lib/bash-tool.ts`](../lib/bash-tool.ts)). With `heavy: true`, the command
  waits for one of the execution host's heavy slots, one per 16 cores (at
  least one), including calls from scripts and over SSH. The host needs bash
  and util-linux `flock`. Slots are `/tmp/phi-heavy.<n>.lock`, shared by all
  accounts; the files stay, the locks do not. The command sees `PHI_HEAVY=1`.
  Waiting is cancellable and does not use the command timeout. A script's
  own deadline still applies. Cancellation, timeout or loss of Pi stops the
  command's process group. Detached work does not keep the slot; when a job
  started with `&` outlives the call, the result says so (best effort: `setsid`
  escapes the check). Long jobs take the same slots as a heavy
  [panel](orchestration.md#panels-and-wait).
- `bash`, `edit` and `write` lint the files they change (`lints.ts`: `ty`,
  `shellcheck`, unjustified `String::from_utf8_lossy`). Bash finds the literal paths
  in its command, including quoted paths, heredoc contents and literal `cd`
  destinations, and compares those files before and after the command. Variables,
  globs and constructed paths are not resolved: this is best-effort feedback, not
  proof of all writes. Warnings go into the tool result (bash adds `lintWarnings`
  to its structured result), also into the result of a script that called bash.
- `/exec-lints` toggles command lints on `bash`, `panel_start` and `panel_send`:
  guards for `git restore`, `git checkout`, `git stash`, long or looped `sleep`
  (use `wait`) and print-mode `pi` launches (use `do`). The rules are in the
  header of `exec-lints.ts`. This is command inspection, not a security boundary.
- Under [`PI_REMOTE`](orchestration.md#remote-execution-over-ssh-pi_remote) the
  remote `bash`, `edit` and `write` keep the timeout default but have no file
  lints; command lints still apply.

## session

- `/tools` selects the active tools and records the selection on the branch. The
  `app.models.save` key (Ctrl+S) saves it as the default for branches without
  their own, in `<agentDir>/tool-selection.json`.
- The `memory` prompt section names the session-log folder (`memory.ts`).
- `self_compact({note})` compacts and continues with the note
  (`self-compact.ts`). At 69% context use, one reminder per compaction cycle
  suggests it and asks for a docs update first.
- When a run ends in an error that nothing else recovers from, a dialog offers
  **Continue** (sends `continue`) or **Type my own reply**.

## hypno-toad

Create a regular file named `.hypno` in Pi's working directory. Give it one
line of up to 80 Unicode code points, for example
`Solve the underlying problem, not the symptoms.`
Pi reads it at session start and shows the phrase. A missing or blank file
disables reminders. Invalid input warns instead of truncating. Remote sessions
(`PI_REMOTE`) do not read the local file.

Pi saves a reminder after a user prompt starts a run and after each tool batch
that continues it. Expand the dim `◉ hypno-toad` line (Ctrl+O by default) to see
the phrase saved at that point. Changing the file does not rewrite history.

## Interface

Each session runs one of two interfaces, recorded on its branch as `phi:interface`:

- **minimal** (the default): the model gets `bash`, `code` and a short preamble
  (`PREAMBLE` in `extensions/interface/index.ts`) in place of Pi's preamble, tool
  list, rules and docs sections. Project context, skills, cwd and named sections
  stay. `code` is Pi's codemode under its own name (`code.ts`): every other active
  tool is callable from its scripts, so `/tools` selects what scripts can reach.
  Pi's renderer titles `code` rows "codemode".
- **full**: Pi's prompt and every active tool, with Pi's `codemode`.

`--interface minimal|full` records the interface for the session, also on resume;
without it a session keeps the recorded one, and a session without one records
minimal. `mapi` runs `pi --interface full`. Because the record is in the session,
hc restarts and the watcher handoff keep it (Pi's resume command keeps only Pi's own
flags). Workers record their parent's interface; forks copy it with the branch.
