// The interface a session runs: recorded on its branch, so resumes, restarts and workers keep it.
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Branch entry recording the session's interface; its data is {@link InterfaceRecord}. */
export const INTERFACE_ENTRY = "phi:interface";
export const INTERFACE_MODES = ["minimal", "full"] as const;
/** `minimal`: the model gets bash and `code` and a short preamble. `full`: every active tool and Pi's prompt. */
export type InterfaceMode = (typeof INTERFACE_MODES)[number];
export interface InterfaceRecord {
  mode: InterfaceMode;
}
/** The interface of a session that records none. */
export const DEFAULT_INTERFACE: InterfaceMode = "minimal";

/** The interface the branch last recorded, if any. */
export function recordedInterface(branch: readonly SessionEntry[]): InterfaceMode | undefined {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type !== "custom" || entry.customType !== INTERFACE_ENTRY) continue;
    // Session files are read from disk: check the stored value.
    const mode = (entry.data as { mode?: unknown } | undefined)?.mode;
    if (isInterfaceMode(mode)) return mode;
  }
  return undefined;
}

/** The interface the branch runs: the recorded one, else {@link DEFAULT_INTERFACE}. */
export function sessionInterface(branch: readonly SessionEntry[]): InterfaceMode {
  return recordedInterface(branch) ?? DEFAULT_INTERFACE;
}

export function isInterfaceMode(value: unknown): value is InterfaceMode {
  return (INTERFACE_MODES as readonly unknown[]).includes(value);
}
