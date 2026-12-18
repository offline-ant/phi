# Herdr app layout and mods

A layout and mods for the [Herdr app](https://herdr.dev) (the desktop window, `herdr-app`),
made from its shipped `main` layout and `tabs` and `pane` mods (Herdr app 0.1.18) and its
`spaces`, `workspace-chrome`, `agents`, `menu` and `new-menu` mods (0.1.20).

| Path | What it is |
|---|---|
| `layouts/phi.json` | Herdr's `main` layout with `phi-tabs` as the tab bar, `phi-pane` as the pane header, `phi-spaces` as the spaces list, `phi-agents` as the agents list, `phi-chrome` as the sidebar's top bar and footer, `phi-menu` as the pane right-click menu, and only the Files side panel (no Changes) |
| `mods/phi-spaces/` | Herdr's `spaces` list with [remote CPU use](#remote-cpu-use), without the "Spaces +" header and this computer's group while another machine is known ([below](#this-computers-spaces)); right-click opens `phi-menu` |
| `mods/phi-agents/` | Herdr's `agents` list with [heavy commands](#heavy-commands); right-click on an agent opens `phi-menu`'s agent menu ([below](#fork)); sub-agent rows show a phi worker's task title (`phi.title`) or a panel's name (`phi.name`) instead of the program |
| `mods/phi-menu/` | Herdr's context menus without the worktree items, with Fork for Pi agents ([below](#fork)) |
| `mods/phi-new-menu/` | Herdr's new menu (terminal, agents, new space) without the worktree items |
| `mods/phi-chrome/` | Herdr's `workspace-chrome` with a monitor button before the sidebar toggle that shows or hides them |
| `mods/phi-tabs/` | Herdr's `tabs` mod with three changes: **+** starts `pi` in the shown space (right-click **+** opens `phi-new-menu`), no Changes button, and a usage chip (Claude and Codex icons with each account's highest window share) after the Files button |
| `mods/phi-usage/` | The popup the chip opens: per account and window a bar, share used and time to reset, plus ↻ |
| `mods/phi-pane/` | Herdr's `pane` header with a 🎤 button that dictates into that pane ([below](#dictation)) |

Install them with [`phi install-app`](../docs/desktop.md), which copies `layouts/` and `mods/`
into the window user's `~/.config/herdr-app`, checks the mods and switches to the layout.
Rerun it after changing these files; Herdr reloads mods in place. `ctrl-shift-l` cycles back
to Herdr's layouts.

## Fork

Right-click a Pi agent in the agents list (or in its pane) and choose **Fork**: phi's
[`/fork-here`](../docs/orchestration.md#forks) opens an independent copy of that conversation
as a sibling: a new tab in the same space, listed as an agent of its own. The menu sends Pi's fork shortcut (Ctrl+Alt+F) to the agent's terminal,
so it works while the agent works (the fork then starts from the last finished message) and
leaves its draft alone. A dialog open in that Pi takes the key instead. The agent menu also has
Rename and Close (its pane); a sub-agent without a pane has no menu.

## Heavy commands

For [`bash({heavy: true})`](../docs/extensions.md#safety) and heavy
[panels](../docs/orchestration.md#panels-and-wait), a green play icon
replaces the spinner while running and an amber clock while queued. The time
is for the current phase. Hover for the command summary, execution host and
elapsed time to the second. The header counts commands across connected
machines, including folded workers. A script can have several calls at once:
the row shows the running one first, and the tooltip lists them all.

Pi publishes changes in the hc terminal label `phi.heavy`: an agent's own, or a heavy
panel's, shown on the panel's row until its command exits. Since hc stores
labels, Pi sends a short command name, not the command line. The sidebar
does not inspect shell output or track external lock wrappers.

## Usage chip

The chip runs [`pi-usage`](../bin/pi-usage.ts) on the shown space's machine every five minutes
while the window is visible (or "Refresh Claude/Codex usage" in the palette). To run it on a
fixed machine instead, give the tab bar block `"props": {"usageOn": "<machine>"}` (`""`: this
computer). `pi-usage` reads the stored Claude Code, Codex and Pi logins on that machine and
never refreshes them. With pi-claude-agent's `accounts.json`, each configured Claude account is
its own entry in configuration order. The chip shows an icon and percentage per account;
click for the account IDs. Shares of 75% and 90% turn the working and blocked colors.

## Remote CPU use

Each connected remote's Spaces header shows its hostname (once if it matches the machine
name) and two percentages: CPU use over the last three seconds and, dimmer, over the last
minute. Hover for the labels. A dash means not enough samples or no reading.

Every three seconds while the window and sidebar are visible and the sidebar is at least
220 px wide, the mod runs `head` on each connected remote to read the Linux hostname and
aggregate `/proc/stat` counters. All cores busy is 100%; I/O wait counts as idle.

## This computer's spaces

With agents on other machines, the spaces list starts with those machines' groups: the
"Spaces +" header and the This computer group are hidden. The monitor button in the sidebar's
top bar (next to search), or "Show or hide this computer's spaces" in the palette
(`phi-chrome.toggle-local`, bindable in `keys.json`), shows them again; the button stays lit
while they are. The choice is kept in the app's shared storage (`phi.spaces.local`). While
the shown space is on this computer, its group is shown regardless, and the button has
nothing to hide. With no other machine known, the list is Herdr's.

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
`mods/phi-pane/main.js`, `mods/spaces/main.js` and `mods/phi-spaces/main.js`,
`mods/workspace-chrome/main.js` and `mods/phi-chrome/main.js`, `mods/agents/main.js` and
`mods/phi-agents/main.js`, `mods/menu/main.js` and `mods/phi-menu/main.js`,
`mods/new-menu/main.js` and `mods/phi-new-menu/main.js` (0.1.20 for these five), and
`layouts/main.json` and `layouts/phi.json`.

## License

`mods/phi-tabs/` (except `usage.js`), `mods/phi-pane/` (except `dictation.js` and `mic.svg`),
`mods/phi-spaces/` (except `cpu.js`), `mods/phi-chrome/`, `mods/phi-agents/` (except `play.svg`), `mods/phi-menu/`, `mods/phi-new-menu/`
and `layouts/phi.json` are modified copies of Herdr app files under the
[Apache License 2.0](LICENSE); the rest is phi's MIT.
