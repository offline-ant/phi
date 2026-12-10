# phi development

phi is one Pi package for agents that run in [herdr-core](https://herdr.dev/core/)
(`hc`) terminals, viewed through the Herdr app. Emacs, tmux, the Herdr TUI, pimux and
Tau are out of scope. Port ideas from [Phimacs](https://github.com/offline-ant/phimacs),
not its host abstractions, and add no compatibility code for it.

## Layout

| Path | Owns |
|---|---|
| `extensions/<area>/` | Pi extensions; `package.json` `pi.extensions` lists the entry files |
| `lib/` | Code shared by several areas (`lib/hc.ts`: the hc JSON-RPC client) |
| `skills/` | Agent skills |
| `bin/` | Executables (`package.json` `bin`): Node 24 TypeScript, sh or bash |
| `herdr-app/` | Herdr app layout and mods (plain JS, not type-checked) |
| `test/<area>/` | Tests, `*.test.ts` |
| `docs/` | Longer documentation; [README.md](README.md) is the entry point |

## Rules

- No build step. Pi loads the TypeScript extensions directly and provides the
  `@earendil-works/*` and `typebox` imports. Bin scripts run with Node 24 type
  stripping: erasable syntax only, `.ts` extensions in relative imports.
- The SDK version is pinned in `devDependencies`; `npm install --ignore-scripts`.
- hc is the only host. Detect it from `HC_TERMINAL_ID` and `HC_TERMINAL_SOCKET`;
  talk to that exact socket with JSON-RPC (`lib/hc.ts`), never through the `hc`
  CLI from extensions: the CLI starts a stopped core by itself. Outside hc,
  host-dependent tools say there is no hc terminal.
- Other machines are hc machines (`on`); hc assumes SSH access. No writer claims,
  no private input sockets, no supervisors.
- Keep files under 1000 lines.
- Checks: `npm run check` (type check) and the area's tests,
  `node scripts/test.mjs <files>` (no files: every test, one file at a time).
  Tests use disposable homes and, for hc, a disposable core with an explicit socket
  (never the live one), and faux Pi providers. Each test finishes within 20 s.
- Preserve licenses: `herdr-app/` and `extensions/sound/sounds/` hold Herdr files
  under Apache-2.0; the rest is MIT.
