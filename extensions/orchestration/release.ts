// Release: every running do and wait call returns at once, so the agent continues. A released do leaves its
// worker running in the background (background.ts); a released wait stops waiting. Calls that already
// returned keep their results; later calls of a released script fail, so it ends. The user releases
// them: while calls run longer than a moment, one line above the editor offers the release, clickable in
// fullscreen Pi, and the shortcut does the same from the keyboard. They are also released before the last
// model request's prompt cache expires, so the next request reads that cache instead of writing it again.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MouseRegion, Text } from "@earendil-works/pi-tui";
import { trackToolOrigins } from "../../lib/tool-origins.ts";

export const RELEASE_SHORTCUT = "ctrl+alt+b";
const WIDGET = "orchestration-release";
/** Calls that end sooner are never listed, so short waits do not flash above the editor. */
const SHOW_AFTER_MS = 2000;

export type ReleaseKind = "worker" | "wait";
/** user: the user released the calls. cache: the prompt cache of the last model request was about to expire. */
export type ReleaseReason = "user" | "cache";

/**
 * Running calls are released this long after the last model response. Claude's prompt cache lives one hour after a
 * request; in our session logs, cache misses rise above their 1-5% base rate from 46 minutes after the response.
 */
export const CACHE_RELEASE_MS = 45 * 60_000;

interface Offer {
  kind: ReleaseKind;
  /** The model-issued call: the script around a nested call. */
  origin?: string;
  controller: AbortController;
  shown: boolean;
  timer: NodeJS.Timeout;
  expiry: NodeJS.Timeout;
}

export interface Release {
  /** Aborts when the running calls are released. */
  signal: AbortSignal;
  /** Why the calls were released; undefined until they are. */
  reason(): ReleaseReason | undefined;
  /** Withdraw the offer: call it when the call returns. */
  end(): void;
}

export interface Releases {
  /** Release this running call with all others on request or before the prompt cache expires; throws in a released script. */
  offer(toolCallId: string, kind: ReleaseKind, ctx: ExtensionContext): Release;
}

export default function releaseExtension(pi: ExtensionAPI): Releases {
  const offers = new Map<string, Offer>();
  const origins = trackToolOrigins(pi);
  /** Model-issued calls that were released, until they end. */
  const releasedOrigins = new Map<string, ReleaseReason>();
  let ui: ExtensionContext | undefined;
  let responded = Date.now();

  const end = (id: string): void => {
    const offer = offers.get(id);
    if (!offer) return;
    clearTimeout(offer.timer);
    clearTimeout(offer.expiry);
    offers.delete(id);
    if (offer.shown) show();
  };
  const releaseAll = (reason: ReleaseReason): void => {
    const released = [...offers.values()];
    for (const offer of released) {
      clearTimeout(offer.timer);
      clearTimeout(offer.expiry);
      if (offer.origin !== undefined) releasedOrigins.set(offer.origin, reason);
    }
    offers.clear();
    show();
    for (const offer of released) offer.controller.abort(reason);
  };

  function show(): void {
    if (!ui?.hasUI) return;
    const shown = [...offers.values()].filter((offer) => offer.shown);
    if (shown.length === 0) return ui.ui.setWidget(WIDGET, undefined);
    const count = (kind: ReleaseKind, noun: string): string[] => {
      const n = shown.filter((offer) => offer.kind === kind).length;
      return n ? [`${n} ${noun}${n === 1 ? "" : "s"}`] : [];
    };
    const summary = [...count("worker", "worker"), ...count("wait", "wait")].join(", ");
    ui.ui.setWidget(WIDGET, (_tui, theme) => new MouseRegion(
      new Text(`${theme.fg("accent", "[Continue]")} ${summary}${theme.fg("dim", `  click, or ${RELEASE_SHORTCUT}`)}`, 1, 0),
      (event) => {
        if (event.type !== "click" || event.button !== "left") return undefined;
        releaseAll("user");
        return { handled: true };
      },
    ));
  }

  pi.registerShortcut(RELEASE_SHORTCUT, {
    description: "Move every running do worker to the background and stop every running wait",
    handler: async (ctx) => {
      if (offers.size === 0) return ctx.ui.notify("No running do or wait call to release.", "info");
      releaseAll("user");
    },
  });

  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") responded = Date.now();
  });

  pi.on("tool_execution_end", (event) => { releasedOrigins.delete(event.toolCallId); });
  pi.on("agent_end", () => { releasedOrigins.clear(); });

  pi.on("session_shutdown", () => {
    for (const offer of offers.values()) {
      clearTimeout(offer.timer);
      clearTimeout(offer.expiry);
    }
    offers.clear();
    ui = undefined;
  });

  return {
    offer(toolCallId, kind, ctx) {
      ui = ctx;
      const origin = origins(toolCallId)?.toolCallId;
      const earlier = origin === undefined ? undefined : releasedOrigins.get(origin);
      // A script that loops over released calls would spin: its later calls fail instead.
      if (earlier) throw new Error(`Not started: this script was released ${earlier === "user" ? "by the user" : "before the prompt cache expires"}. End it.`);
      const offer: Offer = {
        kind, origin, controller: new AbortController(), shown: false,
        timer: setTimeout(() => { offer.shown = true; show(); }, SHOW_AFTER_MS),
        expiry: setTimeout(() => releaseAll("cache"), Math.max(0, responded + CACHE_RELEASE_MS - Date.now())),
      };
      offers.set(toolCallId, offer);
      const { signal } = offer.controller;
      // The reason is what releaseAll passed to abort.
      return { signal, reason: () => signal.aborted ? signal.reason as ReleaseReason : undefined, end: () => end(toolCallId) };
    },
  };
}
