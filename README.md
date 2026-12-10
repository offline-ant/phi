# phi

One [Pi](https://pi.dev) package for coding agents that run in
[herdr-core](https://herdr.dev/core/) (`hc`) terminals and are viewed through the
[Herdr app](https://herdr.dev). hc is the only host: workers, panels and forks are hc
terminals, other machines are hc machines, and the desktop lends its microphone,
speaker and notifications to every machine its hc core reaches.

| Area | What it gives | Docs |
|---|---|---|
| Orchestration | `do` workers, shell panels, `wait`, `/fork-here`, remote execution over SSH | [docs/orchestration.md](docs/orchestration.md) |
| Extensions | `ask`, bash and lint safety, `/tools`, `self_compact`, snippets, git commands, `AGENTS.d`, document-flow review; the minimal (default) or full interface | [docs/extensions.md](docs/extensions.md) |
| Browser | `browser`, `web_fetch`, `web_search`, `web_snapshot_read` on Chromium or Firefox | [docs/browser.md](docs/browser.md) |
| Sound | dictation, speech, `pi-sound` | [docs/sound.md](docs/sound.md) |
| Desktop | `phi share`, `phi app`, the Herdr app layout | [docs/desktop.md](docs/desktop.md), [herdr-app/README.md](herdr-app/README.md) |
| Skills | `agents`, `tighten-prose`, `skill-use` | [skills/](skills/) |

## Install (agents' user)

```sh
git clone https://github.com/offline-ant/phi.git ~/Projects/pi/phi
cd ~/Projects/pi/phi && npm install --ignore-scripts
pi install "$PWD"
ln -s "$PWD"/bin/{mapi,pi-sound,pi-usage,herdr-dictate} ~/.local/bin/
```

Start Pi in an hc terminal (`hc run --bg pi`, or **+** in the Herdr app). The desktop
user's side is in [docs/desktop.md](docs/desktop.md). Development: [AGENTS.md](AGENTS.md).

## License

MIT ([LICENSE](LICENSE)), except the modified Herdr app files in `herdr-app/` and the
Herdr notification sounds in `extensions/sound/sounds/`, which keep Apache-2.0.
