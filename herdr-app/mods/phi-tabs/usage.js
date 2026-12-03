// phi: the tab bar's usage chip and its fetcher. `pi-usage` (phi/bin) runs on the
// shown space's machine (props.usageOn overrides: a machine name, "" for this computer) every
// five minutes while the window is visible, and on the "usage-refresh" command; the
// phi-usage popup reads the same shared value.

import { div, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, shared, setShared, spaces, openOverlay, window } from "herdr";

export const USAGE_KEY = "phi.usage";
export const USAGE_INTERVAL = 300_000;

/** The machine pi-usage runs on: props.usageOn, else the shown space's. */
export function usageMachine(props) {
  if (typeof props?.usageOn === "string") return props.usageOn || null;
  return spaces().find((s) => s.active)?.machine ?? null;
}

function validAccount(a) {
  return a && typeof a.label === "string" && Array.isArray(a.windows)
    && a.windows.every((w) => w && typeof w.name === "string" && typeof w.usedPercent === "number"
      && (w.resetsAt == null || typeof w.resetsAt === "number"))
    && (a.error == null || typeof a.error === "string");
}

/** Runs pi-usage on `on` and stores the result (or why it failed, keeping the last numbers). */
export async function fetchUsage(on, fresh) {
  const last = shared(USAGE_KEY);
  const keep = last && typeof last === "object" ? last : {};
  let error = null;
  try {
    const r = await exec("pi-usage", fresh ? ["--max-age", "0"] : [], { on, timeout: 60_000 });
    if (r.code !== 0) error = (r.stderr.trim().split("\n").pop() || `exit ${r.code}`);
    else {
      const data = JSON.parse(r.stdout);
      // Trust boundary: another program's output.
      if (typeof data?.fetchedAt !== "number" || !Array.isArray(data.accounts) || !data.accounts.every(validAccount)) {
        error = "unexpected pi-usage output";
      } else {
        // An account that failed without numbers keeps its last ones, marked with the error.
        const accounts = data.accounts.map((a) => {
          const old = keep.accounts?.find((o) => o.label === a.label);
          return a.error && !a.windows.length && old?.windows?.length
            ? { ...a, windows: old.windows, fetchedAt: old.fetchedAt } : { ...a, fetchedAt: data.fetchedAt };
        });
        setShared(USAGE_KEY, { machine: on, fetchedAt: data.fetchedAt, accounts, error: null });
        return;
      }
    }
  } catch (e) {
    error = String(e?.message ?? e);
  }
  setShared(USAGE_KEY, { ...keep, machine: on, error });
}

/** The highest share used of an account's windows, or null without numbers. */
export function peak(account) {
  const used = (account.windows ?? []).map((w) => Math.min(100, Math.max(0, w.usedPercent)));
  return used.length ? Math.max(...used) : null;
}

/** Theme color for a share used: blocked from 90%, working from 75%. */
export function usageColor(t, percent, fallback) {
  return percent >= 90 ? t.blocked : percent >= 75 ? t.working : fallback;
}

function popupHeight(data) {
  const rows = (data?.accounts ?? []).reduce((n, a) => n + 1 + Math.max(1, a.windows.length) + (a.error ? 1 : 0), 0);
  return Math.min(480, 58 + Math.max(1, rows) * 24 + (data?.error ? 24 : 0));
}

// Herdr's own program icons (~/.config/herdr-app/icons) for the accounts pi-usage reports.
const ICONS = { claude: "icons/claude.svg", codex: "icons/codex.svg" };

/** The chip: each account's icon (else its name) and peak share ("87%  28%"), dim when stale. */
export function usageChip(t, stop) {
  const data = shared(USAGE_KEY);
  const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
  const stale = !data?.fetchedAt || Date.now() / 1000 - data.fetchedAt > (2 * USAGE_INTERVAL) / 1000;
  const chip = h_flex().id("usage-chip").h(26).px(8).gap(9).flex_none().items_center().rounded(6)
    .text_size(12).text_color(t.dim).hover((s) => s.bg(t.hover))
    .on_mouse_down("left", stop)
    .on_click(() => openOverlay({ mod: "phi-usage", kind: "popup", width: 300, height: popupHeight(data) }));
  if (!accounts.length) return chip.child(data?.error ? "usage !" : "usage …");
  return chip.children(accounts.map((a) => {
    const p = peak(a);
    // "claude second": the Claude icon, then the account ID (pi-usage labels one per pi-claude-agent account).
    const [program, ...account] = a.label.split(" ");
    return h_flex().gap(4).items_center()
      .child(ICONS[program] ? image(ICONS[program]).size(13) : div().text_color(t.dim).child(program))
      .when(account.length > 0, (el) => el.child(div().text_color(t.dim).child(account.join(" "))))
      .child(div().text_color(p == null || stale ? t.dim : usageColor(t, p, t.muted))
        .child(p == null ? "–" : `${Math.round(p)}%`));
  })).when(Boolean(data?.error), (el) => el.child(div().text_color(t.dim).child("!")));
}

/** True when the timer should fetch: the window is visible (or not known). */
export function usageVisible() {
  return window()?.visible !== false;
}
