// Release: the user lets every running do and wait call return at once, so the agent continues. A released
// do leaves its worker running in the background (background.ts); a released wait stops waiting. Calls that
// already returned keep their results; later calls of a released script are released as they start. While
// calls run longer than a moment, one line above the editor offers the release, clickable in fullscreen
// Pi; the shortcut does the same from the keyboard.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MouseRegion, Text } from "@earendil-works/pi-tui";
import { trackToolOrigins } from "../../lib/tool-origins.ts";

export const RELEASE_SHORTCUT = "ctrl+alt+b";
const WIDGET = "orchestration-release";
/** Calls that end sooner are never listed, so short waits do not flash above the editor. */
const SHOW_AFTER_MS = 2000;

export type ReleaseKind = "worker" | "wait";

interface Offer {
  kind: ReleaseKind;
  /** The model-issued call: the script around a nested call. */
  origin?: string;
  controller: AbortController;
  shown: boolean;
  timer: NodeJS.Timeout;
}

export interface Release {
  /** Aborts when the user releases the running calls. */
  signal: AbortSignal;
  /** Withdraw the offer: call it when the call returns. */
  end(): void;
}

export interface Releases {
  /** Offer the user to release this running call with all others; already released in a released script. */
  offer(toolCallId: string, kind: ReleaseKind, ctx: ExtensionContext): Release;
}

export default function releaseExtension(pi: ExtensionAPI): Releases {
  const offers = new Map<string, Offer>();
  const origins = trackToolOrigins(pi);
  /** Model-issued calls the user released, until they end. */
  const releasedOrigins = new Set<string>();
  let ui: ExtensionContext | undefined;

  const end = (id: string): void => {
    const offer = offers.get(id);
    if (!offer) return;
    clearTimeout(offer.timer);
    offers.delete(id);
    if (offer.shown) show();
  };
  const releaseAll = (): void => {
    const released = [...offers.values()];
    for (const offer of released) {
      clearTimeout(offer.timer);
      if (offer.origin !== undefined) releasedOrigins.add(offer.origin);
    }
    offers.clear();
    show();
    for (const offer of released) offer.controller.abort();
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
        releaseAll();
        return { handled: true };
      },
    ));
  }

  pi.registerShortcut(RELEASE_SHORTCUT, {
    description: "Move every running do worker to the background and stop every running wait",
    handler: async (ctx) => {
      if (offers.size === 0) return ctx.ui.notify("No running do or wait call to release.", "info");
      releaseAll();
    },
  });

  pi.on("tool_execution_end", (event) => { releasedOrigins.delete(event.toolCallId); });
  pi.on("agent_end", () => { releasedOrigins.clear(); });

  pi.on("session_shutdown", () => {
    for (const offer of offers.values()) clearTimeout(offer.timer);
    offers.clear();
    ui = undefined;
  });

  return {
    offer(toolCallId, kind, ctx) {
      ui = ctx;
      const origin = origins(toolCallId)?.toolCallId;
      if (origin !== undefined && releasedOrigins.has(origin)) return { signal: AbortSignal.abort(), end: () => undefined };
      const offer: Offer = {
        kind, origin, controller: new AbortController(), shown: false,
        timer: setTimeout(() => { offer.shown = true; show(); }, SHOW_AFTER_MS),
      };
      offers.set(toolCallId, offer);
      return { signal: offer.controller.signal, end: () => end(toolCallId) };
    },
  };
}
