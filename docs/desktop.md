# The desktop: Herdr app and device sharing

The agents run as their own user (here `claude`) in hc terminals, on this computer and
on other machines. You sit at a desktop as another user. That desktop runs the Herdr
app, whose hc core reaches every machine over SSH, and lends its microphone, speaker
and notifications to all of them with `phi share`. `bin/phi` is the desktop user's
command (`phi --help` lists its subcommands); it is one standalone bash script, so the
desktop user needs no access to the phi checkout.

## Install for the desktop user

As the desktop user, with SSH access to the agents' user where the phi checkout is:

```sh
scp claude@localhost:Projects/pi/phi/bin/phi ~/.local/bin/phi
phi install-app claude@localhost:Projects/pi/phi   # layout and mods into ~/.config/herdr-app
phi update                                         # later: fetch bin/phi again
```

Install the Herdr app itself with `curl -fsSL https://releases.herdr.dev/app/install.sh | sh`
(it brings hc too) and add the agents' machines to its core: `hc machine add
claude@localhost --name claude`, `hc machine add claude@pc --name pc`. The header of
`bin/phi` lists what sharing needs.

Each agents' machine needs phi's CLIs and `"share": true` in its `voice.json`
([sound.md](sound.md#install-on-an-agents-machine)).

## Start sharing with the desktop session

`phi share` must run inside your graphical login session. The microphone and speaker
belong to that session's PulseAudio or PipeWire server, and notifications to its D-Bus
session bus; both are found through the session's environment (`XDG_RUNTIME_DIR`,
`DBUS_SESSION_BUS_ADDRESS`, `WAYLAND_DISPLAY`). A shell from `su - <you>` or
`ssh <you>@…` has none of them, so a share started there records nothing and shows no
notifications. The Herdr app also needs the desktop: dictated text is pasted through
the window's Wayland clipboard (`wl-copy`).

So start the share from the desktop's XDG autostart and open the app from its menu.
In KDE, `~/.config/autostart/phi-share.desktop`:

```ini
[Desktop Entry]
Type=Application
Name=phi share
Comment=Lend this microphone, speaker and notifications to every hc machine
Exec=sh -c 'exec "$HOME/.local/bin/phi" share'
X-KDE-autostart-phase=2
NoDisplay=true
```

`phi app`, run inside the session, starts `phi share` if it does not run (log:
`~/.local/state/phi/share.log`) and opens the Herdr app if it is not open.

## What `phi share` does

Every 15 seconds it reads the core's machines (`hc machine ls`) and the desktop's
devices, and keeps one connection per SSH machine (a machine reached through `--via`
has no SSH destination to forward to). A connection offers only the device kinds the
desktop has, so a desktop without a microphone never serves the agents' microphone.
When the machines or devices change, the affected connections start, end or
reconnect.

A connection runs `pi-sound share-dir` on the machine through hc, then forwards the
desktop's listeners into that directory with one `ssh -N -R`; when it ends,
`pi-sound share-release` removes its sockets. A failed connection retries after five
seconds. Only one `phi share` runs per desktop user. Which connection serves the
agents, and the protocol, are in [sound.md](sound.md#device-sharing).

`phi status` lists the share, the desktop's devices, each machine's device
connections and whether the app is open.
