# phi

One [Pi](https://pi.dev) package for coding agents that run in
[herdr-core](https://herdr.dev/core/) (`hc`) terminals and are viewed through the
[Herdr app](https://herdr.dev). hc is the only host: workers, panels and forks are hc
terminals, other machines are hc machines, and the desktop lends its microphone,
speaker and notifications to every machine its hc core reaches.

| Area | What it gives | Docs |
|---|---|---|
| Orchestration | `do` workers (from this conversation or `fresh`); shell panels; `wait`; `/fork-here`; `/orchestration` | [docs/orchestration.md](docs/orchestration.md) |
| Extensions | `ask`, bash and lint safety, `/tools`, the session-log `memory` prompt section, self-compact, snippets, `/git-commit`, `/worktree`, `AGENTS.d`, `/init-agents-md`, document-flow review; the minimal (default) or full interface and `mapi` | [docs/extensions.md](docs/extensions.md) |
| Browser | `browser`, `web_fetch`, `web_search`, `web_snapshot_read` on Chromium or Firefox, session-owned named tabs, shared browser profiles, snapshots | [docs/browser.md](docs/browser.md) |
| Sound | dictation, `/speak` and the `speak` tool, `pi-sound` | [docs/sound.md](docs/sound.md) |
| Desktop | `phi share`, `phi app`, `phi install-app`; the Herdr app layout with the usage chip and the dictation button | [docs/desktop.md](docs/desktop.md), [herdr-app/README.md](herdr-app/README.md) |
| Skills | `agents` (other live agents through hc; find and reopen saved conversations); `tighten-prose` (removable words per paragraph from a cheap model, a sentence-rhythm plot, and how to decide cuts and pacing with the author); `skill-use` (apply skills from the unloaded collection in `/home/devops/Projects/skills`: search, fetch, worker review, one or two worker runs, then reflect and reorganize) | `skills/` |

## Install (agents' user)

```sh
git clone https://github.com/offline-ant/phi.git ~/Projects/pi/phi
cd ~/Projects/pi/phi && npm install --ignore-scripts
pi install "$PWD"
ln -s "$PWD"/bin/{mapi,pi-sound,pi-usage,herdr-dictate} ~/.local/bin/
```

Pi loads the TypeScript from the checkout; there is no build. Start Pi in an hc
terminal (`hc run --bg pi`, or **+** in the Herdr app). The desktop user's side is in
[docs/desktop.md](docs/desktop.md).

## Development

See [AGENTS.md](AGENTS.md). `npm run check` type-checks; `node scripts/test.mjs` runs
every test (one file at a time, about 5 minutes) or the files given.
`REAL_HC=1 node scripts/test.mjs test/orchestration/real-hc.test.ts` runs workers and
panels on a disposable hc core.

phi replaces [Phimacs](https://github.com/offline-ant/phimacs) and ports its ideas
without its Emacs, tmux, Herdr TUI, pimux and Tau parts.

## License

MIT ([LICENSE](LICENSE)), except the modified Herdr app files in `herdr-app/` and the
Herdr notification sounds in `extensions/sound/sounds/`, which keep Apache-2.0.
