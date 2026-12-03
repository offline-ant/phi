// phi: dictation into one pane. A recording runs `herdr-dictate` (phi/bin) on the pane's
// machine, where `pi-sound dictate` records (with "share": true, from the microphone that
// `phi share` lends it) and transcribes. While it records, its state file is read a few
// times a second for the partial transcript. The final text goes into the pane through the
// clipboard and Herdr's terminal.paste, so any program takes it (vim, shells, agents) without
// Enter; the clipboard's previous text comes back afterwards. A trailing send word presses
// Enter in agent panes; elsewhere recordings start with `--send-word ""`, so it is typed.
//
// shared("phi.dictation"): null, or the one recording of the window:
//   {id, pane, terminal, machine, state: "starting" | "recording" | "stopping", text, startedAt}

import { exec, hc, run, shared, setShared, notify, readTextFile, spaces } from "herdr";

export const DICTATION_KEY = "phi.dictation";
const POLL_MS = 250;
const RUN_TIMEOUT_MS = 330_000; // pi-sound stops at five minutes of audio
const RESTORE_MS = 1000;
const MAX_RESTORE = 100_000; // one argv string; larger clipboards are left replaced

/** The recording of the window, or null; one older than a run can last is stale. */
export function dictation() {
  const d = shared(DICTATION_KEY);
  if (!d || typeof d !== "object" || typeof d.pane !== "string") return null;
  return Date.now() - (d.startedAt ?? 0) > RUN_TIMEOUT_MS + 30_000 ? null : d;
}

function update(id, patch) {
  const d = dictation();
  if (d?.id === id) setShared(DICTATION_KEY, { ...d, ...patch });
}

function machineOf(pane) {
  return spaces().find((s) => s.tabs?.some((t) => t.id === pane.tab))?.machine ?? null;
}

function lastLine(stdout) {
  const line = stdout.trim().split("\n").pop();
  try { return JSON.parse(line); } catch { return null; }
}

function fail(message) {
  notify({ title: "Dictation failed", body: message, level: "error" });
}

/** Text into the focused terminal without Enter, through the clipboard. */
async function paste(cx, text) {
  const saved = await exec("wl-paste", ["-n", "-t", "text"], { on: null }).catch(() => null);
  // wl-copy keeps serving the clipboard in the background: no pipe may stay open to it.
  const copy = (value) => exec("sh", ["-c", 'wl-copy -- "$1" >/dev/null 2>&1 </dev/null', "sh", value], { on: null });
  const r = await copy(text);
  if (r.code !== 0) throw new Error(`wl-copy failed (exit ${r.code})`);
  run("terminal.paste");
  if (saved?.code === 0 && saved.stdout.length <= MAX_RESTORE) {
    await cx.sleep(RESTORE_MS);
    await copy(saved.stdout);
  }
}

/** Start recording into PANE (a PaneInfo with a terminal); returns its ID, or null when one runs. */
export function startDictation(cx, pane) {
  if (dictation()) return null;
  const id = `d${Date.now().toString(36)}`;
  const on = machineOf(pane);
  const agent = Boolean(pane.program?.agent);
  setShared(DICTATION_KEY, { id, pane: pane.pane, terminal: pane.terminal, machine: on, state: "starting", text: "", startedAt: Date.now() });
  cx.spawn(async (cx) => {
    let recording = true;
    try {
      const where = await exec("herdr-dictate", ["path", id], { on });
      if (where.code !== 0) throw new Error(where.stderr.trim() || "herdr-dictate is not on PATH there");
      const file = where.stdout.trim();
      cx.spawn(async (cx) => {
        let last = "";
        while (recording) {
          await cx.sleep(POLL_MS);
          const text = recording ? await readTextFile(file, { on }).catch(() => null) : null;
          if (!recording || !text || text === last) continue;
          last = text;
          try {
            const s = JSON.parse(text);
            const d = dictation();
            if (d?.id === id && d.state !== "stopping") update(id, { state: s.ready ? "recording" : "starting", text: s.text ?? "" });
            else if (d?.id === id) update(id, { text: s.text ?? "" });
          } catch { /* replaced while read: the next poll gets it */ }
        }
      });
      // As pi-sound.el does for terminals: no stop on a pause (it would submit), only the button or
      // the send word, and that only in agent panes.
      const r = await exec("herdr-dictate", ["run", id, "--pause-ms", "0", ...(agent ? [] : ["--send-word", ""])], { on, timeout: RUN_TIMEOUT_MS });
      recording = false;
      setShared(DICTATION_KEY, null);
      const result = lastLine(r.stdout);
      if (result?.type === "error") return fail(result.message);
      if (result?.type !== "final") {
        if (result?.type !== "cancelled") fail(r.stderr.trim().split("\n").pop() || `herdr-dictate exited ${r.code}`);
        return;
      }
      if (result.clear) return;
      run("pane.focus", { pane: pane.pane });
      await cx.sleep(50);
      if (result.text) await paste(cx, result.text);
      if (result.send && agent) {
        await cx.sleep(150);
        await hc(["keys", pane.terminal, "enter"]);
      }
    } catch (error) {
      recording = false;
      if (dictation()?.id === id) setShared(DICTATION_KEY, null);
      fail(String(error?.message ?? error));
    }
  });
  return id;
}

/** Stop the recording (it transcribes what was said), or cancel it. */
export function stopDictation(cancel = false) {
  const d = dictation();
  if (!d) return;
  if (!cancel) update(d.id, { state: "stopping" });
  exec("herdr-dictate", [cancel ? "cancel" : "stop", d.id], { on: d.machine }).then((r) => {
    // Nothing runs under that ID (a restart lost it): forget it.
    if (r.code !== 0 && dictation()?.id === d.id) setShared(DICTATION_KEY, null);
  }, () => {});
}
