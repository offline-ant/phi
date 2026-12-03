// phi: the usage popup the phi-tabs chip opens. Per account (Claude, Codex) one row per
// subscription window: bar, share used, time to reset. The numbers come from the shared "phi.usage" value phi-tabs fetches.

import { View, div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, shared, run } from "herdr";

const KEY = "phi.usage";
const BAR = 110;
const ICONS = { claude: "icons/claude.svg", codex: "icons/codex.svg" };

function color(t, percent, fallback) {
  return percent >= 90 ? t.blocked : percent >= 75 ? t.working : fallback;
}

/** Minutes compactly: 45m, 3h15m, 3d2h. */
function duration(minutes) {
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
  const hours = Math.floor((minutes % 1440) / 60);
  return `${Math.floor(minutes / 1440)}d${hours ? `${hours}h` : ""}`;
}

function until(resetsAt, now) {
  if (resetsAt == null) return "";
  const minutes = Math.ceil((resetsAt - now) / 60);
  return minutes <= 0 ? "now" : duration(minutes);
}

function clock(seconds) {
  const d = new Date(seconds * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export default class UsagePopup extends View {
  render() {
    const t = theme();
    const data = shared(KEY);
    const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
    const now = Date.now() / 1000;
    const note = (id, text, c = t.dim) => div().id(id).pl(12).h(22).flex().items_center().text_size(11.5).text_color(c).truncate().child(text);
    const windowRow = (a, w, i) => {
      const p = Math.min(100, Math.max(0, w.usedPercent));
      const c = color(t, p, t.accent);
      return h_flex().id(`w-${a.label}-${i}`).h(24).pl(12).gap(8).items_center().text_size(12)
        .child(div().w(44).truncate().text_color(t.muted).child(w.name))
        .child(div().w(BAR).h(6).rounded(3).bg(t.border).child(div().h_full().w(Math.round((BAR * p) / 100)).rounded(3).bg(c)))
        .child(div().w(36).text_color(color(t, p, t.foreground)).child(`${Math.round(p)}%`))
        .child(div().flex_1().text_color(t.dim).child(until(w.resetsAt, now)));
    };
    return v_flex().size_full().bg(t.popover).p(8).gap(2).text_color(t.foreground)
      .child(h_flex().h(26).px(4).gap(8).items_center()
        .child(div().font_semibold().text_size(12.8).child("Usage"))
        .child(div().flex_1().text_size(11.5).text_color(t.dim)
          .child([data?.machine ?? "this computer", data?.fetchedAt ? `as of ${clock(data.fetchedAt)}` : ""].filter(Boolean).join(" · ")))
        .child(div().id("refresh").size(22).flex().items_center().justify_center().rounded(5).text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("phi-tabs.usage-refresh"))
          .child("↻")))
      .when(Boolean(data?.error), (el) => el.child(note("error", `failed: ${data.error}`, t.blocked)))
      .when(!accounts.length && !data?.error, (el) => el.child(note("waiting", "fetching…")))
      .children(accounts.map((a) => v_flex().id(`a-${a.label}`).pt(4)
        .child(h_flex().px(4).h(22).gap(6).items_center().text_size(12).font_semibold()
          .when(Boolean(ICONS[a.label.split(" ")[0]]), (el) => el.child(image(ICONS[a.label.split(" ")[0]]).size(13)))
          .child(a.label))
        .children(a.windows.map((w, i) => windowRow(a, w, i)))
        .when(!a.windows.length, (el) => el.child(note(`none-${a.label}`, a.error ?? "no data")))
        .when(Boolean(a.error) && a.windows.length > 0, (el) => el.child(note(`old-${a.label}`,
          `${a.fetchedAt ? `${duration(Math.max(0, Math.floor((now - a.fetchedAt) / 60)))} ago: ` : ""}${a.error}`)))));
  }
}
