# phi development

phi is one Pi package for agents that run in [herdr-core](https://herdr.dev/core/)
(`hc`) terminals, viewed through the Herdr app. It replaces Phimacs; Emacs, tmux,
the Herdr TUI, pimux and Tau are out of scope. Port ideas from `../phimacs`, not
its host abstractions.

## Layout

| Path | Owns |
|---|---|
| `extensions/<area>/` | Pi extensions; each area's entry files are listed in `package.json` `pi.extensions` |
| `lib/` | Code shared by several areas (`lib/hc.ts`: the hc JSON-RPC client) |
| `skills/` | Agent skills |
| `bin/` | Executables (`phi`, `pi-usage`, `pi-sound`, `herdr-dictate`), Node 24 TypeScript or sh |
| `herdr-app/` | Herdr app layout and mods (plain JS, not type-checked) |
| `test/<area>/` | Tests, `*.test.ts`, run by `node scripts/test.mjs` |
| `docs/` | Longer documentation; README.md is the entry point |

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
- Keep files under 1000 lines. No compatibility code for Phimacs.
- Checks: `npm run check` and the area's tests. Tests use disposable homes and,
  for hc, a disposable core with an explicit socket (never the live one), and
  faux Pi providers. Each test finishes within 20 s.
- Preserve licenses: `herdr-app/` holds modified Herdr app files (Apache-2.0,
  see `herdr-app/LICENSE`); the rest is MIT.
