# Orchestration

Workers (`do`, `microdo`, `delegate`, `fresh_look`), shell panels (`panel-start`,
`panel-read`, `panel-send`, `panel-close`), `wait` and `/fork-here`, all as
[hc](https://herdr.dev/core/) terminals. Source: `extensions/orchestration/`, entry
`index.ts`; hc client: `lib/hc.ts`.

## Requirements

- Pi runs in an hc terminal (`hc run pi`, or the Herdr app): `HC_TERMINAL_ID` and
  `HC_TERMINAL_SOCKET` are set. Every request is JSON-RPC to that socket, never the
  `hc` CLI (it starts a stopped core by itself). Outside hc these tools fail with
  that explanation.
- A worker on another machine (`on`) runs Pi there: that machine needs `pi` on the
  core's PATH, phi installed as a Pi package, and the model's login. Panels there
  need `sh`, `script` (util-linux or BSD) and, for prompt detection, shell
  integration (below).

## hc terminals phi starts

Each carries labels: `phi` (`worker`, `panel` or `fork`), `phi.name` and
`phi.parent` (the starting terminal). hc is the only registry: `/orchestration`
lists this Pi's workers and forks and every panel. No terminal is `keep`, so hc's
OSC 7577 resume after a core restart never brings one back.

| Kind | Started with | Ends |
|---|---|---|
| worker | `parent`, `no_notify`, `rm` | when its result is written (it shuts itself down), when the call is cancelled, or with its parent's program |
| panel | `parent`, `no_notify` | with its parent's program, or `panel-close` (which also removes the record) |
| fork | `parent`, `no_notify`, `rm`, `outlive_parent` | when its user quits it |

hc parents live on one core: a terminal on another machine has none. This Pi ends
the workers and panels it started there when it quits (`session_shutdown` with
reason `quit`); a crashed Pi leaves them running (`hc ls`, `hc kill`).

## Workers

`do({task, resume?, on?, rank?})` continues from the conversation as it stood
before the calling assistant message, in the current directory. `microdo({task})`
(at most 40 characters) does the same and reports in at most three sentences
without a retrospective. `delegate({task, folder?, on?, rank?})` starts blank with
the folder's project instructions; `fresh_look` also without context files,
skills, templates and system prompts (disabled at startup; enable it in `/tools`).
Calls of one batch run concurrently. Workers get this Pi's active tools in the same
order plus `do`, its model and thinking level (or a ranked model), so an inheriting
worker's first request extends the parent's and can reuse its prompt cache.

- **Launch.** The parent writes the worker's session file (a branch copy for
  `do`/`microdo`, with Pi's own header and file naming, in this session's custom
  session directory or the worker cwd's default one) and `request.json` in a new
  artifact directory, both on the worker's machine. It starts
  `pi --session <file> --provider … --model … --thinking … <first prompt>`; the
  first prompt is Pi's initial message, so delivery does not depend on typing or
  readiness. `PHI_WORKER` names the artifact directory, `PI_NESTED` the depth
  (a fourth level is refused), and `PI_CODING_AGENT_DIR` is passed on when set:
  hc builds a terminal's environment from the core's, not the caller's.
- **Worker side** (`frame.ts`, active only with `PHI_WORKER`). When the first
  prompt arrives it applies the request's model, thinking and tools. Its final
  reply is the result; ordinary requests then answer a retrospective prompt.
  `result.json` (written once), `result.md` and `retrospective.md` follow, and the
  worker shuts down. `status.json` says `running`, `retrospective`, `waiting` or
  `closed`. A run that ends in an error or abort, including provider quota or a
  human interrupt, makes the worker **wait for you**: type a message in it to
  continue, or `/worker-return [text]` to hand back now. Everything a human types
  reaches the parent as positioned user guidance before the result. A first
  action that delegates gets a one-time forwarding warning (an ordinary worker
  may start with `microdo`).
- **Parent side** (`runner.ts`). It polls `result.json` and `status.json` each
  second (one `machine.exec` there), the terminal's state every two seconds, and
  publishes progress every five seconds: waiting for you, a dialog (hc status
  `blocked`), a quota retry time, and a preview of what the worker added to its
  session. A terminal that ends without a result fails the call with the
  worker's last reply from its session file. Cancellation ends the terminal.
- **Recovery.** Every start appends a `phi:worker` entry to the parent's branch;
  `do({resume: "<name>", task})` reopens that session with its model and machine
  and a new request (refused while that worker still runs). Failures name the
  worker, the resume call, and a command to reopen it by hand
  (`hc run --bg [--on m] -- pi --session '<file>'`).
- **Ranks.** `/delegate-models [first-rank] provider/model ...` saves
  `delegate-models.json` in Pi's agent directory; with it, `do`, `delegate` and
  `fresh_look` take `rank` (the first available model at that rank or above).
  `/codemode-delegate` (`codemode-delegate.json`) lets codemode scripts call the
  worker tools; nested calls fork before the outer model-issued call.
- **Context warning.** Above 90% context the first `do`/`microdo` on a branch is
  not started and suggests `delegate`; retrying proceeds.

## Panels and wait

`panel-start({name, command, folder?, on?})` runs `command` in a bash login shell
(sh without bash) under `script`, which appends every byte to a capture log on
the panel's machine (`$TMPDIR/phi-panel-*/output.log`, removed on close). Names
match `^[a-z][a-z0-9_-]{0,31}$` and stay reserved until `panel-close`, also after
the command exits. hc labels hold the log path and the shared wait cursor, so
every session continues where the last `panel-send` or `wait` result ended.

Prompt detection uses OSC 133 marks in the log (also through ssh): `A` prompt
start, `B` input end, `C` command start (fish adds its command line), `D;<status>`
command end. fish 4 emits them; bash and fish 3 source
`extensions/orchestration/shell/osc133.bash` / `osc133.fish`; gdb loads
`osc133.gdb`. Copy these files to other machines. `panel-send` text pastes and
presses Enter (hc waits out a person's draft); at a marked prompt it returns the
command's output and exit status within five seconds, else what came so far
(`running`). Keys use hc's names (`enter`, `esc`, `ctrl+c`, …). Input reaching an
unmarked program returns a warning, once per program also as a notification.

`wait({panel|file|pid, match?, timeoutSeconds})` returns at a matching line, a
panel's prompt, an exit (with hc's exit code), or the timeout (a result, not an
error). `file` and `pid` are on this machine.

## Forks

`/fork-here [name] [folder] [-- <prompt>]` and Ctrl+Alt+F copy this conversation
to a new session (the active branch, or while running the latest finished entry)
with the parent's model, thinking and active tools (`phi:tool-selection`), and
open it in a new hc terminal beside this one. `ask`'s "Discuss in a fork" emits
`phi:fork` (`lib/events.ts`); orchestration answers it the same way. A fork gets a
system prompt section saying it is an independent fork.

## Contracts with other areas

- `lib/events.ts`: `phi:error-claim` (the worker claims failed runs outside its
  main task), `phi:error-continue` (a dialog's text counts as guidance),
  `phi:self-compact-handoff` (no completion during a self-compaction),
  `phi:tool-control` (`owner: "worker"` in worker sessions, `null` in forks),
  `phi:tool-selection`, `phi:fork`.
- Provider events (public): the worker emits `pi-provider:recovery-policy`
  `{allowed}` (false during the retrospective) and reads
  `pi-provider:recovery-status` `{sessionId, retryAt?}` for quota waits.
- Extension status `orchestration-waiting` is `waiting` while every running tool
  only waits on workers or `wait`; `worker` shows a worker's state.
- Session entries: `phi:worker-session` and `phi:fork-session` mark child session
  files; `phi:worker` records workers on the parent's branch.

## Tests

```sh
node scripts/test.mjs test/orchestration/*.test.ts
REAL_HC=1 node scripts/test.mjs test/orchestration/real-hc.test.ts   # disposable core; REAL_HC_BIN selects hc
```

Unit tests use a fake hc socket (`test/orchestration/fakes.ts`); the panel tests
run real shells under `script`. The real lane starts its own core under a
temporary HOME, runs a Pi worker with the in-process faux model
(`test/orchestration/faux.ts`) and a marked bash panel, and stops the core.
