// Files of the machine a worker or panel runs on: this one directly, an added hc machine through
// hc's `machine.exec` (one round trip per call; `sh` and coreutils there).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { hcExec, hcMachines, type Hc } from "../../lib/hc.ts";

export interface Machine {
  /** hc machine name; undefined is this machine. */
  readonly on?: string;
  /** Contents of each file, undefined where none exists. */
  readTexts(files: string[], signal?: AbortSignal): Promise<Array<string | undefined>>;
  /** Byte size, or undefined when the file does not exist. */
  size(file: string, signal?: AbortSignal): Promise<number | undefined>;
  /** Bytes from `start` to `end` (exclusive), fewer when the file is shorter. */
  readRange(file: string, start: number, end: number, signal?: AbortSignal): Promise<Buffer>;
  /** Replace a private (0600) file, creating its directory. */
  writeText(file: string, text: string, signal?: AbortSignal): Promise<void>;
  /** A new private directory under the temporary directory. */
  tempDir(prefix: string, signal?: AbortSignal): Promise<string>;
  remove(file: string, signal?: AbortSignal): Promise<void>;
  /** The absolute directory `folder` names from `base` (default: this process's cwd here, home there). */
  directory(folder: string | undefined, base: string | undefined, signal?: AbortSignal): Promise<string>;
  /** Pi's agent directory there. */
  agentDir(signal?: AbortSignal): Promise<string>;
}

export async function readText(machine: Machine, file: string, signal?: AbortSignal): Promise<string | undefined> {
  return (await machine.readTexts([file], signal))[0];
}

const enoent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

export const localMachine: Machine = {
  async readTexts(files) {
    return files.map((file) => {
      try { return fs.readFileSync(file, "utf8"); }
      catch (error) { if (enoent(error)) return undefined; throw error; }
    });
  },
  async size(file) {
    try { return fs.statSync(file).size; }
    catch (error) { if (enoent(error)) return undefined; throw error; }
  },
  async readRange(file, start, end) {
    if (end <= start) return Buffer.alloc(0);
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(end - start);
      return buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, start));
    } finally { fs.closeSync(fd); }
  },
  async writeText(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, text, { mode: 0o600 });
    fs.renameSync(temporary, file);
  },
  async tempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  },
  async remove(file) {
    fs.rmSync(file, { recursive: true, force: true });
  },
  async directory(folder, base) {
    const directory = path.resolve(base ?? process.cwd(), (folder ?? ".").replace(/^~(?=\/|$)/, os.homedir()));
    if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not a directory: ${directory}`);
    return directory;
  },
  async agentDir() {
    return getAgentDir();
  },
};

/** An added hc machine. Paths are that machine's; `~` is its home. */
export function remoteMachine(hc: Hc, on: string): Machine {
  async function sh(script: string, args: string[], options: { input?: string; signal?: AbortSignal } = {}): Promise<Buffer> {
    const result = await hcExec(hc, { on, argv: ["sh", "-c", script, "sh", ...args], input: options.input, signal: options.signal });
    if (result.code !== 0) throw new Error(`On ${on}: ${result.stderr.trim() || `sh exited with ${result.code ?? `signal ${result.signal}`}`}`);
    return result.stdout;
  }
  return {
    on,
    async readTexts(files, signal) {
      if (files.length === 0) return [];
      const out = await sh(`for f; do if [ -f "$f" ]; then printf 1; base64 < "$f" | tr -d '\\n'; else printf 0; fi; echo; done`, files, { signal });
      return out.toString("utf8").split("\n").slice(0, files.length)
        .map((line) => line.startsWith("1") ? Buffer.from(line.slice(1), "base64").toString("utf8") : undefined);
    },
    async size(file, signal) {
      const out = (await sh(`if [ -f "$1" ]; then wc -c < "$1"; fi`, [file], { signal })).toString().trim();
      return out === "" ? undefined : Number(out);
    },
    async readRange(file, start, end, signal) {
      if (end <= start) return Buffer.alloc(0);
      return sh(`tail -c +"$2" "$1" | head -c "$3"`, [file, String(start + 1), String(end - start)], { signal });
    },
    async writeText(file, text, signal) {
      await sh(`umask 077 && mkdir -p "$(dirname "$1")" && cat > "$1.$$.tmp" && mv "$1.$$.tmp" "$1"`, [file], { input: text, signal });
    },
    async tempDir(prefix, signal) {
      return (await sh(`umask 077 && mktemp -d "\${TMPDIR:-/tmp}/$1XXXXXX"`, [prefix], { signal })).toString().trim();
    },
    async remove(file, signal) {
      await sh(`rm -rf -- "$1"`, [file], { signal });
    },
    async directory(folder, base, signal) {
      const out = await sh(`cd "\${2:-$HOME}" 2>/dev/null || cd; case "$1" in "~"|"~/"*) set -- "$HOME\${1#\\~}";; esac; cd -- "\${1:-.}" && pwd -P`,
        [folder ?? "", base ?? ""], { signal });
      return out.toString().trim();
    },
    async agentDir(signal) {
      return (await sh(`printf %s "\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"`, [], { signal })).toString();
    },
  };
}

/** The machine `on` names, checked against hc's added machines; undefined is this one. */
export async function machineFor(hc: Hc, on: string | undefined, signal?: AbortSignal): Promise<Machine> {
  if (on === undefined) return localMachine;
  const machines = await hcMachines(hc, signal);
  const machine = machines.find((candidate) => candidate.name === on);
  if (!machine) throw new Error(`No hc machine named '${on}'. Added machines: ${machines.map((candidate) => candidate.name).join(", ") || "none"} (hc machine add).`);
  if (machine.state !== "connected") throw new Error(`hc machine '${on}' is ${machine.state}; it must be connected (hc machine ls).`);
  return remoteMachine(hc, on);
}
