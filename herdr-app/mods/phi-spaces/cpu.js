// phi: whole-machine CPU use in each remote's Spaces header.
import { h_flex } from "gpui-base";
import { exec, machines } from "herdr";

export const CPU_INTERVAL = 3000;

// One small reply per remote, independent of how many cores or spaces it has.
async function sample(on) {
  const r = await exec("head", ["-q", "-n", "1", "/proc/sys/kernel/hostname", "/proc/stat"], { on, timeout: 2500 });
  if (r.code !== 0) return null;
  const [host, row] = r.stdout.trim().split("\n");
  const [label, ...fields] = (row ?? "").split(/\s+/);
  // Linux already counts guest time in user and nice. I/O wait isn't CPU work.
  const ticks = fields.slice(0, 8).map(Number);
  if (!host || label !== "cpu" || ticks.length !== 8 || !ticks.every(Number.isSafeInteger)) return null;
  return { host, at: Date.now(), total: ticks.reduce((a, b) => a + b), idle: ticks[3] + ticks[4] };
}

export function refreshCpu(cpu, cx) {
  const ready = new Set(machines().filter(m => m.name && m.layout === "ready").map(m => m.name));
  const count = cpu.size;
  for (const name of cpu.keys()) if (!ready.has(name)) cpu.delete(name);
  if (cpu.size !== count) cx.notify();
  for (const name of ready) {
    const state = cpu.get(name) ?? { samples: [] };
    if (state.pending) continue;
    cpu.set(name, state);
    state.pending = true;
    cx.spawn(async cx => {
      const next = await sample(name).catch(() => null);
      state.pending = false;
      const samples = state.samples;
      const last = samples.at(-1);
      if (!next || last && (next.host !== last.host || next.total <= last.total || next.at - last.at > 2 * CPU_INTERVAL)) {
        samples.length = 0;
      }
      const current = percent(samples.at(-1), next);
      // Keep the sample just before the minute boundary, even if a poll ran late.
      if (next) {
        samples.push(next);
        while (samples.length > 1 && samples[1].at <= next.at - 60000) samples.shift();
      }
      const minute = next && next.at - samples[0].at >= 60000 ? percent(samples[0], next) : "–";
      if (state.host === next?.host && state.current === current && state.minute === minute) return;
      state.host = next?.host;
      state.current = current;
      state.minute = minute;
      cx.notify();
    });
  }
}

function percent(from, to) {
  if (!from) return "–";
  const busy = 1 - (to.idle - from.idle) / (to.total - from.total);
  return `${Math.round(100 * Math.max(0, Math.min(1, busy)))}%`;
}

export function cpuBadge(name, { host, current = "–", minute = "–" }, t) {
  return h_flex().id(`cpu-${name}`).flex_none().gap(4).items_center()
    .tooltip(`${host ?? name} · CPU: ${current} last 3s · ${minute} last minute`)
    .child(h_flex().w(32).justify_end().text_color(t.muted).child(current))
    .child(h_flex().w(32).justify_end().text_color(t.dim).child(minute));
}
