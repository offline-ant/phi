import { hcPlace, type HcPlace } from "../../lib/hc.ts";
import { MAX_NESTING_DEPTH, NESTING_ENV } from "./protocol.ts";

/** The hc terminal this Pi runs in; host-dependent tools need one. */
export function requireHc(): HcPlace {
  const place = hcPlace();
  if (!place) throw new Error("This Pi does not run in an hc terminal (HC_TERMINAL_ID and HC_TERMINAL_SOCKET are unset). Start it with `hc run pi` or from the Herdr app.");
  return place;
}

/** Variables every Pi child gets: hc builds a terminal's environment from the core's, not this process's. */
export function childEnvironment(local: boolean, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const depth = Number.parseInt(env[NESTING_ENV] ?? "0", 10) || 0;
  if (depth + 1 >= MAX_NESTING_DEPTH) {
    throw new Error("Pi instances are nested too deep: do this yourself instead of passing it to further workers.");
  }
  return {
    [NESTING_ENV]: String(depth + 1),
    ...local && env.PI_CODING_AGENT_DIR ? { PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR } : {},
  };
}
