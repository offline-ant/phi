# The desktop: Herdr app and device sharing

The agents run as their own user (here `claude`) in hc terminals, on this computer and on
other machines. You sit at a desktop as another user. That desktop runs the
Herdr app, whose hc core reaches every machine over SSH, and lends its microphone, speaker
and notifications to all of them with `phi share`. `bin/phi` is that desktop user's command;
it is one standalone bash script, so the desktop user needs no access to the phi checkout.

## Install for the desktop user

As the desktop user, with SSH access to the agents' user where the phi checkout is:

```sh
scp claude@localhost:Projects/pi/phi/bin/phi ~/.local/bin/phi
phi install-app claude@localhost:Projects/pi/phi   # layout and mods into ~/.config/herdr-app
phi update                                         # later: fetch bin/phi again (the source is remembered)
```

Install the Herdr app itself with `curl -fsSL https://releases.herdr.dev/app/install.sh | sh`
(it brings hc too) and add the agents' machines to its core: `hc machine add claude@localhost
--name claude`, `hc machine add claude@pc --name pc`. Sharing needs bash 5.1+, `socat` and
`flock`; `parecord` and `pacat` (PulseAudio or PipeWire) and `notify-send` provide the devices.

Each agents' machine needs phi's `pi-sound`, `herdr-dictate` and `pi-usage` on its `PATH` and
`"share": true` in its `voice.json` ([sound.md](sound.md#install-on-an-agents-machine)).

## Start sharing with the desktop session

`phi share` must run inside your graphical login session. The microphone and speaker belong to
that session's PulseAudio or PipeWire server, and notifications to its D-Bus session bus; both
are found through the session's environment (`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`,
`WAYLAND_DISPLAY`). A shell from `su - <you>` or `ssh <you>@…` has none of them, so a share started
there records nothing and shows no notifications. The Herdr app likewise needs the desktop:
dictated text is pasted through the window's Wayland clipboard (`wl-copy`).

So start the share from the desktop's autostart and open the app from its menu. In KDE,
`~/.config/autostart/phi-share.desktop`:

```ini
[Desktop Entry]
Type=Application
Name=phi share
Comment=Lend this microphone, speaker and notifications to every hc machine
Exec=sh -c 'exec "$HOME/.local/bin/phi" share'
X-KDE-autostart-phase=2
NoDisplay=true
```

Other desktops have the same XDG autostart directory. `phi app` does both at once, from a
terminal or launcher inside the session: it starts `phi share` if it does not run (logging to
`~/.local/state/phi/share.log`) and opens the Herdr app if it is not open. It refuses outside a
desktop session.

## What `phi share` does

Every 15 seconds it reads the core's machines (`hc machine ls`) and the desktop's devices:

- **Machines:** one connection per SSH machine (machines reached through `--via` have no SSH
  destination to forward to). A machine added to the core gets a connection within the next
  poll; a removed one's connection ends and releases its sockets. The local machine counts like
  any other when it is in the list (`claude@localhost`).
- **Devices:** a microphone needs a capture source other than a monitor, a speaker a sink
  (`pactl list short sources|sinks`), notifications `notify-send`. A kind the desktop lacks is
  not offered, so a desktop without a microphone never becomes the agents' newest answering
  microphone. When the devices change (a USB microphone plugged in or out), every connection
  reconnects with the new set.
- **Connection:** `hc exec --on <machine> pi-sound share-dir` prepares the agents' share
  directory there (`/tmp/phi-share-<uid>`), then one `ssh -N -R` forwards this desktop's
  listeners into it as `<device>-<random>.{mic,speaker,notify}.sock`; when it ends, `pi-sound
  share-release` removes that connection's sockets. A failed connection retries after five
  seconds. The protocol is in [sound.md](sound.md#device-sharing).

On the agents' side, per kind the newest connection that answers wins, so the desktop you
connected last serves every machine. Only one `phi share` runs per desktop user.

`phi status` lists the share, the desktop's devices, each machine's device connections (newest
first) and whether the app is open.

## Moving from Phimacs

Phimacs shared to one host per process, into `/tmp/phimacs-share-<uid>`; phi's agents read
`/tmp/phi-share-<uid>`, so the two never see each other's devices. To move a desktop:

1. Remove the old autostart entry (`~/.config/autostart/phimacs-share.desktop`, or `pim.desktop`
   running `pim serve`) and stop its share (`pkill -f 'phimacs share'`, or log out).
2. Add `phi-share.desktop` as above and log in again (or run `phi share` from a desktop terminal).
3. Point each agents' machine's `pi-sound` link at phi's `bin/pi-sound`, and `herdr-dictate` and
   `pi-usage` likewise; then `phi install-app` and switch the app to the `phi` layout, whose mods
   run them.
