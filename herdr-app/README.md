# Herdr app layout and mods

A layout and mods for the [Herdr app](https://herdr.dev) (the desktop window, `herdr-app`),
made from its shipped `main` layout and `tabs` and `pane` mods (Herdr app 0.1.18).

| Path | What it is |
|---|---|
| `layouts/phi.json` | Herdr's `main` layout with `phi-tabs` as the tab bar and `phi-pane` as the pane header |
| `mods/phi-tabs/` | Herdr's `tabs` mod with two changes: **+** starts `pi` in the shown space (right-click **+** opens Herdr's new menu: terminal, other agents, worktrees), and a usage chip (Claude and Codex icons with each account's highest window share) after the Files/Changes buttons |
| `mods/phi-usage/` | The popup the chip opens: per account and window a bar, share used and time to reset, plus ↻ |
| `mods/phi-pane/` | Herdr's `pane` header with a 🎤 button that dictates into that pane ([below](#dictation)) |

Install them with [`phi install-app`](../docs/desktop.md), which copies `layouts/` and `mods/`
into the window user's `~/.config/herdr-app`, checks the mods and switches to the layout.
Rerun it after changing these files; Herdr reloads mods in place. `ctrl-shift-l` cycles back
to Herdr's layouts.

## Usage chip

The chip runs [`pi-usage`](../bin/pi-usage.ts) on the shown space's machine every five minutes
while the window is visible (or "Refresh Claude/Codex usage" in the palette). To run it on a
fixed machine instead, give the tab bar block `"props": {"usageOn": "<machine>"}` (`""`: this
computer). `pi-usage` reads the stored Claude Code, Codex and Pi logins on that machine and
never refreshes them. With pi-claude-agent's `accounts.json`, each configured Claude account is
its own entry (`claude <id>`), shown as the Claude icon followed by the ID. Shares of 75% and
90% turn the working and blocked colors.

## Dictation

Every terminal pane's header has a 🎤 button. Press it and talk: the header shows a red REC and
the live transcript in place of the folder. Press it again to stop (a pause doesn't stop it,
since a pause would submit); the text then goes into that pane without Enter, whatever runs
there (vim, a shell, Pi, Claude Code). One pane records at a time; the other headers' buttons
are dimmed meanwhile. Ending with the send word (`send`) also presses Enter in agent panes;
elsewhere the word is typed like any other. Ending with the clear word (`clear stop`) discards
the recording.

The button runs [`herdr-dictate`](../bin/herdr-dictate.ts) on the pane's machine. It runs
[`pi-sound dictate`](../docs/sound.md#cli) there with that machine's `voice.json`, writes the
partial transcript to a state file the header reads four times a second while it records, and
ends pi-sound's standard input when you press stop. The microphone is the one the desktop lends
that machine through [`phi share`](../docs/desktop.md): without a share to the pane's machine
the recording fails with "No shared microphone device answers". The text reaches the pane
through the window's clipboard (`wl-copy`, Wayland) and Herdr's `terminal.paste`; the
clipboard's previous text is put back a second later (an image or more than 100 kB of text is
not). Failures show as a notification.

The agents' machines need `pi-sound`, `herdr-dictate` and `pi-usage` on their `PATH`
([sound.md](../docs/sound.md#install-on-an-agents-machine)).

## Upstream updates

Herdr never updates copies. After a Herdr app update, diff its shipped
`~/.config/herdr-app/mods/tabs/main.js` against the 0.1.18 version and carry the changes into
`mods/phi-tabs/main.js` (its header lists phi's changes); likewise `mods/pane/main.js` and
`mods/phi-pane/main.js`, and `layouts/main.json` and `layouts/phi.json`.

## License

`mods/phi-tabs/` (except `usage.js`), `mods/phi-pane/` (except `dictation.js` and `mic.svg`)
and `layouts/phi.json` are modified copies of Herdr app files under the
[Apache License 2.0](LICENSE); the rest is phi's MIT.
