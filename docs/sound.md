# Sound: dictation, speech, sounds and notifications

`extensions/sound/` holds phi's sound library, its Pi extension and the `pi-sound`
CLI. Dictation is English 16 kHz mono s16le PCM, with no backend fallback. Loading
the extension does not enable dictation or speech, open a microphone, find devices
or read credentials.

Agents run in hc terminals on machines without audio of their own. The desktop you
sit at lends its microphone, speaker and notifications to them through
[device sharing](#device-sharing) ([`phi share`](desktop.md)). In the Herdr app, each
pane's 🎤 button dictates into that pane through `herdr-dictate`
([herdr-app/README.md](../herdr-app/README.md#dictation)).

## Install on an agents' machine

Install phi as the [README](../README.md#install-agents-user) says, so that `pi-sound`,
`herdr-dictate` and `pi-usage` are on the login `PATH` that hc terminals and `hc exec`
get: `phi share` runs `pi-sound share-dir`, `share-list` and `share-release` through
hc, and a machine without `pi-sound` gets no devices. Then select the shared devices
in `<agentDir>/voice.json`:

```json
{ "backend": "anthropic", "options": { "language": "en" }, "mode": "type", "share": true }
```

## Configuration

`<agentDir>/voice.json` holds the settings; `extensions/sound/settings.ts` defines
the keys. A missing file means dictation and speech are disabled, in type mode;
malformed settings are an error. Writes are atomic and private (0600). Each backend
validates its own `options` strictly before capture or any request, and no status
command prints them.

Audio sources and sinks: `"share": true` uses the [shared devices](#device-sharing)
for the microphone, speaker and notifications, with no local fallback. Instead, an
explicit `capture` command with string args (run without a shell, for example
`parecord --raw --rate=16000 --channels=1 --format=s16le`) can record. `share` and
`capture` are exclusive.

Dictation backends (`backend` and `options`):

- `local` posts a WAV to `<url>/v1/audio/transcriptions` of a credential-free HTTP(S)
  server. It has no live partials.
- `anthropic` streams the audio to the speech-to-text WebSocket of Claude Code's voice
  mode, so partial transcripts arrive while you talk. It signs in with Claude Code's
  login in `${CLAUDE_CONFIG_DIR:-~/.claude}/.credentials.json`, which it only reads:
  an expired or missing login is an error that asks you to run `claude` once. The
  endpoint is undocumented and may change. A rejected login shows as a refused
  connection, because the WebSocket API hides the HTTP status.

`dictatedFormat` (default `"(dictated) %s"`) wraps the text that the Pi extension
puts into Pi, so the model can read a misheard word as a transcription error;
`herdr-dictate` types pane text unwrapped. `sendWord`, `clearWord` and `sendWordMs`
are described in [CLI](#cli).

An optional `speech` section (`backend`, `options`) enables text to speech, without
changing the dictation settings. Both speech backends accept at most 4096 characters
per request.

- `openai-speech` posts to `<url>/v1/audio/speech`, as OpenAI and compatible local
  servers accept. `authProvider` names a Pi provider whose API key is sent as a
  bearer token; omit it for a local server without a key. The CLI resolves the key as
  Pi does (`<agentDir>/auth.json`, configured commands, the provider's environment
  variable); the extension uses its session's model registry. Keys are never printed
  or stored, and errors never include server response bodies.

  ```json
  { "speech": { "backend": "openai-speech", "options": { "url": "https://api.openai.com",
    "model": "gpt-4o-mini-tts", "voice": "marin", "authProvider": "openai" } } }
  ```

- `command` runs a local synthesizer once per request, without a shell, such as Flite
  or eSpeak NG. In `args`, `{text}`, `{voice}` and `{output}` are replaced in one
  pass. Without `{text}`, the text goes to standard input; with `{output}` the
  synthesizer writes a WAV file in a private temporary directory, otherwise to
  standard output. The output must be 16-bit PCM WAV. Saved speech is encoded to Ogg
  Opus with `ffmpeg` (with `libopus`) from `PATH`.

  ```json
  { "speech": { "backend": "command", "options": { "command": "espeak-ng",
    "args": ["-v", "{voice}", "--stdin", "--stdout"], "voice": "en+klatt" } } }
  ```

## CLI

`pi-sound` with no valid command prints its usage. Usage errors exit 2, other errors
1 (`pi-sound: message` on stderr; silent on a signal).

**dictate** records from the configured capture or shared microphone, or from
`--pcm FILE|-`, and prints JSON lines: `ready` (device, backend, mode,
dictatedFormat), any `partial` previews, then one `final` (text, optional `limited`,
`send` and `clear`) or `error`. It exits 0 in all these cases. No audio is stored.

- A transcript that ends in the send word (`sendWord`, default `"send"`), then only
  punctuation, gets `send: true` and loses the word; frontends submit it in either mode.
- A transcript that ends in the clear word (`clearWord`, default `"clear stop"`; a
  phrase, because transcription tends to merge a repeated word) gives
  `{type: "final", text: "", clear: true}`; frontends insert, submit and save nothing.
  `""` disables either word.
- After speech, recording stops by itself `sendWordMs` (default 1000) after a partial
  that ends in the send or clear word, or four seconds after any other partial; that
  final gets `send: true`. Backends without partials stop only on request.
- `--send-word`, `--clear-word` and `--pause-ms` override the words and the four
  seconds for one recording (`""` and `0` disable them), for a target that cannot
  submit.
- EOF on standard input stops capture (with `--pcm -`, it ends the audio).
  SIGINT, SIGTERM and SIGHUP cancel without a final line. A recording is at most
  five minutes, and 15 seconds without audio fails.

**speak** synthesizes TEXT, or standard input with `-`, with the speech backend.
Text over the backend limit is an error, never truncated. Without `--play` it saves
one Ogg Opus file, `--out FILE` or a new file in
`${XDG_RUNTIME_DIR:-$TMPDIR}/pi-speech-<uid>/`, and prints its JSON description.
Files are created exclusively (0600), never replace a file, and are removed when
synthesis fails; nothing deletes them later. `--play` speaks text of any length on
the speaker: it fails before any request when no device answers a probe, then
synthesizes sentence chunks of at most 500 characters, one ahead of playback.
Cancellation stops synthesis and sending; audio already sent plays to its end.

**play done|request** and **notify TITLE [BODY]** use the output sink; without one
they succeed silently, but `share` without an answering device exits 1.
**mode [type|send|toggle]** prints or sets the dictation mode. **share-dir**,
**share-list** and **share-release ID** serve the device client (see below).

## Device sharing

Protocol v1 lets the machine you sit at lend its microphone, speaker and desktop
notifications to the machines that run Pi, over SSH. `pi-sound` implements the host
side; [`phi share`](desktop.md) is the device client.

- **Share directory:** `PHI_SHARE_DIR` (absolute) if non-empty, else
  `/tmp/phi-share-<uid>`, lexically normalized before any check so that a trailing
  `/` or `/.` cannot make the check follow a symbolic link. It must be a directory,
  not a link, owned by the user, with permission bits exactly 0700; anything else is
  refused. `pi-sound share-dir` creates it (`mkdir -p`, then `mkdir -m 700`), checks
  it and prints its path. Pi, `herdr-dictate` and the device client must agree on
  `PHI_SHARE_DIR` (normally unset).
- **Device connections:** each connection picks `id = <device>-<random>`, the device
  being its short host name reduced to `[A-Za-z0-9_-]`. One `ssh -N -R` creates
  `<id>.mic.sock`, `<id>.speaker.sock` and `<id>.notify.sock` there. Status and
  results name the device without the random part.
- **mic:** for each connection the device streams raw s16le 16 kHz mono PCM until the
  host closes it.
- **speaker:** the host writes raw s16le 44.1 kHz mono and closes its write side; the
  device reads to EOF and plays the buffered audio to its end.
- **notify:** the host writes a UTF-8 title line, an optional body and EOF; the device
  reads to EOF and shows a desktop notification.
- **Status line:** after its player or notifier child exits, a speaker or notify
  device writes exactly one ASCII line, `ok\n` for exit 0, else
  `error <exit code>\n`, then closes. The host succeeds only on `ok`; `error N`
  fails as `Shared <kind> device <name> failed: player exited N` (or
  `notifier exited N`). EOF without a status line is uncertain delivery; any other
  reply is an invalid status line.
- **Delivery:** a delivery settles at that status and close. A reset connection (an
  accepted forward whose device listener is gone), a write error and no close within
  the audio's duration plus 10 seconds are errors. A speaker probe sends one silent
  sample and needs its status too, so speech is never synthesized for a device that
  cannot play. Cancelling before anything was written closes the connection;
  afterwards it stops waiting without cutting audio already sent.
- **Selection:** per kind, the newest socket (modification time) that accepts a
  connection wins. No answering device is an error naming the directory.
- **Cleanup:** nobody removes another connection's sockets, except that the host
  prunes a socket that refuses connections and is older than 60 seconds (a younger
  one can be between bind and listen), after it checks that the inode and
  modification time did not change. A device removes its own sockets with
  `pi-sound share-release ID` as it disconnects.

## Pi extension

`/dictate` and Alt+V start and stop dictation; `/dictate-setting` sets the backend
(an ID and a JSON options object), `disabled`, `type`, `send` or `status`. Type mode
pastes at the TUI cursor and refuses RPC frontends; send mode submits the
transcript, steering a busy agent. A `send` final pastes and submits the whole
editor in type mode too; a `clear` final inserts nothing. Session shutdown cancels
the recording.

`/speak TEXT` speaks TEXT on the speaker; `/speak` alone speaks the latest assistant
message on the branch, reduced from Markdown to prose, or stops speech in progress.
Playback runs in the background with a `speech` status; a new prompt, a new
`/speak` and session shutdown cancel it. `/speak-setting` takes a speech backend ID
with a JSON options object, `disabled` or `status`; it validates the options without
credentials or network access.

The `speak` tool saves one Ogg Opus file like `pi-sound speak` and returns its path;
it does not play audio. It is off by default: enable it with `/tools`, `--tools` or
`defaultTools`.

## Composition

The package exports the library as `phi/sound`, `runCli` as `phi/sound/cli`, and
`registerDictation` and `registerSpeech` as `phi/sound/extension` (its default export
registers both). Each runtime from `createSoundRuntime` holds explicit dictation and
speech backend registries and an optional capture source, output sink and credential
resolver; there is no global registry. The speech models follow the Vercel AI SDK's
speech model shape. A private backend lives in its own package: it registers on
`createSoundRuntime()`'s registries and is loaded by Pi, and run as `pi-sound`,
instead of phi's extension and CLI. Link the phi checkout there as
`node_modules/phi`; Node then strips the types of its TypeScript, which lies
outside `node_modules` once the link is resolved.

## Licenses

The software is MIT. The notification sounds derive from Herdr and keep their
Apache-2.0 grant and provenance in `extensions/sound/sounds/LICENSE-APACHE-2.0` and
`extensions/sound/sounds/NOTICE`.
