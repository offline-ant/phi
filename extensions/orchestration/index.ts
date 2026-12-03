// phi orchestration: workers (do, microdo, delegate, fresh_look), panels, wait and fork-here, all in hc
// terminals; the worker side activates itself in a Pi started as a worker.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import forkExtension from "./fork.ts";
import workerFrame from "./frame.ts";
import panelTools from "./panels.ts";
import statusExtension from "./status.ts";
import waitTool from "./wait.ts";
import workerTools from "./workers.ts";

export default function orchestration(pi: ExtensionAPI): void {
  workerFrame(pi);
  workerTools(pi);
  panelTools(pi);
  waitTool(pi);
  forkExtension(pi);
  statusExtension(pi);
}
