// `phi share` against fake hc, ssh, pactl and socat: which machines get a forward, which device
// kinds it offers, and what it releases. No real SSH, audio or hc core.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

const phi = path.join(import.meta.dirname, "../../bin/phi");

const FAKES: Record<string, string> = {
  // hc: the machine list from a file; `exec --on NAME ... pi-sound share-dir|share-release ID`.
  hc: `#!/bin/sh
if [ "$1 $2" = "machine ls" ]; then cat "$FAKE/machines.json"; exit; fi
[ "$1" = exec ] || exit 2
name=$3; shift 5
case "$2" in
share-dir) mkdir -p "$FAKE/remote/$name"; echo "$FAKE/remote/$name" ;;
share-release) echo "release $name $3" >>"$FAKE/log" ;;
*) exit 2 ;;
esac`,
  ssh: `#!/bin/sh
echo "ssh $*" >>"$FAKE/log"
exec sleep 1000`,
  pactl: `#!/bin/sh
case "$3" in sources) cat "$FAKE/sources" ;; sinks) echo "0	sink	module	s16le 2ch 44100Hz	IDLE" ;; esac`,
  socat: "#!/bin/sh\nexec sleep 1000",
  parecord: "#!/bin/sh\nexit 0",
  pacat: "#!/bin/sh\nexit 0",
  "notify-send": "#!/bin/sh\nexit 0",
};

const MIC = "1\talsa_input.usb-mic\tmodule\ts16le 1ch 16000Hz\tIDLE\n";
const MONITOR = "0\talsa_output.speaker.monitor\tmodule\ts16le 2ch 44100Hz\tIDLE\n";

function machines(list: Array<{ name: string; target: string; via?: string | false }>): string {
  return JSON.stringify({ machines: list.map((m) => ({ host: "h", name: m.name, state: "connected", target: m.target, via: m.via ?? false })) });
}

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phi-share-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  for (const [name, script] of Object.entries(FAKES)) fs.writeFileSync(path.join(bin, name), `${script}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "log"), "");
  fs.writeFileSync(path.join(dir, "sources"), MONITOR + MIC);
  fs.writeFileSync(path.join(dir, "machines.json"), machines([
    // An SSH machine last: hc's JSON has no newline after the final entry.
    { name: "laptop", target: "claude@localhost" }, { name: "wsl", target: "wsl", via: "wsl.exe -d Ubuntu -e sh -c" },
    { name: "pc", target: "claude@pc" }]));
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, FAKE: dir, TMPDIR: dir, XDG_STATE_HOME: path.join(dir, "state"),
    XDG_CONFIG_HOME: path.join(dir, "config"), PHI_SHARE_POLL: "1" };
  const children: Array<ReturnType<typeof spawn>> = [];
  t.after(() => {
    // TERM, so a share still running stops its machines' fake forwards too.
    for (const child of children) child.kill("SIGTERM");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const start = () => {
    const child = spawn(phi, ["share"], { env, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let output = "";
    child.stdout!.on("data", (chunk) => { output += chunk; });
    child.stderr!.on("data", (chunk) => { output += chunk; });
    const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    return { child, exited, output: () => output };
  };
  const log = () => fs.readFileSync(path.join(dir, "log"), "utf8").trim().split("\n").filter(Boolean);
  return { dir, env, start, log };
}

async function until<T>(read: () => T, what: string): Promise<NonNullable<T>> {
  for (let i = 0; i < 150; i++) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The forwarded kinds and the connection ID of TARGET's latest ssh line. */
function forward(lines: string[], target: string): { id: string; kinds: string[] } | undefined {
  const line = lines.filter((l) => l.startsWith("ssh ") && l.endsWith(` -- ${target}`)).at(-1);
  if (!line) return undefined;
  const sockets = [...line.matchAll(/-R \S+\/([A-Za-z0-9_-]+)\.(mic|speaker|notify)\.sock:/g)];
  return { id: sockets[0][1], kinds: sockets.map((m) => m[2]) };
}

test("phi share forwards every SSH machine of hc, follows devices and machines, and releases", async (t) => {
  const { dir, start, log } = setup(t);
  const share = start();
  const laptop = await until(() => forward(log(), "claude@localhost"), "the laptop forward");
  const pc = await until(() => forward(log(), "claude@pc"), "the pc forward");
  assert.deepEqual(laptop.kinds, ["mic", "speaker", "notify"]);
  assert.deepEqual(pc.kinds, ["mic", "speaker", "notify"]);
  assert.ok(!log().some((l) => l.includes("wsl")), "a --via machine has no SSH destination to forward to");
  const line = log().find((l) => l.endsWith("-- claude@pc"))!;
  assert.ok(line.includes(`-R ${dir}/remote/pc/${pc.id}.mic.sock:`), line);
  assert.ok(line.includes("-o ControlPath=none") && line.includes("-o ExitOnForwardFailure=yes"), line);

  const second = start();
  assert.equal(await second.exited, 1);
  assert.match(second.output(), /phi share already runs/);

  // The microphone goes (only a monitor source is left): reconnect without it, releasing the old ID.
  fs.writeFileSync(path.join(dir, "sources"), MONITOR);
  const micless = await until(() => { const f = forward(log(), "claude@pc"); return f && f.id !== pc.id ? f : null; }, "a reconnect");
  assert.deepEqual(micless.kinds, ["speaker", "notify"]);
  assert.ok(log().includes(`release pc ${pc.id}`));

  // A removed machine's share ends and releases its sockets there.
  fs.writeFileSync(path.join(dir, "machines.json"), machines([{ name: "laptop", target: "claude@localhost" }]));
  await until(() => log().some((l) => l.startsWith(`release pc `) && l !== `release pc ${pc.id}`), "the pc release");

  share.child.kill("SIGTERM");
  assert.equal(await share.exited, 0);
  const latest = forward(log(), "claude@localhost")!;
  assert.ok(log().includes(`release laptop ${latest.id}`), log().join("\n"));
  assert.ok(!fs.existsSync(path.join(dir, "state", "phi", "share.pid")));
});
