# [Project name]

[One or two sentences: what it enables, and which documents own its design,
commands and layout.]

## Principles

- Aim for the cleanest final state with the fewest concepts and the least code,
  functionally complete; treat change as free. Prefer changes that remove code;
  delete stale material instead of annotating it.
- Build the final state directly: no compatibility code, aliases, migrations or
  parallel mechanisms unless requested.
- Do the hard part first. Add a choice, mechanism or defensive branch only when
  a request or accepted plan needs it; a general design no larger than the
  special case is the simpler one.
- Put each concept in the outermost layer that can hold it (Liedtke's
  minimality). Move it inward only when outer layers cannot do it correctly or
  with the needed authority, or when it costs more outside than a core concept
  would; then add a general mechanism.
- Prefer the cheap mechanism that is good enough: fail fast and cleanly instead
  of recovering from every failure; bound work with a limit or timeout instead
  of proving it safe in advance. A failure settles what it owns, keeps every
  error and never reports uncertainty as success.
- Keep supported platforms alike in observable behavior, not mechanism.
- Act only on state you can identify as yours. Fix warnings by cleanup, not
  suppression.
- Make only requested or necessary changes. Name concepts for their role. Ask
  before inventing terminology, compatibility behavior or authority boundaries,
  or removing apparently intentional functionality; otherwise decide by these
  principles.

## Reading and docs

- Read the instructions, documents and files you rely on completely; report
  discrepancies instead of inventing behavior.
- Give each fact one source of truth, preferably the code. Docs hold only what
  code cannot show, such as purpose, architecture and contracts, and link to the
  rest. Put each note in the document that owns its subject; update it in the
  same change. Docs describe the current state, not its history.

## Style and tests

- Concise technical prose, 80% of the way to ASD-STE100 Simplified Technical
  English.
- Source files under 1000 lines; split before 1500.
- Run the smallest meaningful checks. Prefer boundary-crossing tests; test what
  exists, not only what was removed; skip tests of obvious behavior.
- Tests finish within 20 s and commands time out within 60 s; long tests are
  marked and kept out of the default run. Inject tiny limits or a paused clock;
  wait on events, not delays.
- Use `uv` for Python and `rg` for search.

## Git and safety

- Other agents may work concurrently: touch only task files, preserve others'
  changes, stage explicit paths and commit only when asked.
- No destructive git commands (`reset --hard`, `checkout .`, `clean`, `stash`,
  force push) without approval.
- Worktrees go under the ignored `worktrees/` folder; remove them when done.
- Never commit or print secrets. Get approval before disruptive operations on
  live systems or data.

## Agent behavior

- Verify instead of assuming; check outcomes before claiming success.
- Ask when ambiguity affects scope, safety or a material decision. Answer
  questions before editing.
