// phi orchestration: workers (do), panels, wait and fork-here, all in hc
// terminals; the worker side activates itself in a Pi started as a worker. Under PI_REMOTE the file and
// shell tools run over SSH (remote.ts).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import backgroundWorkers from "./background.ts";
import forkExtension from "./fork.ts";
import workerFrame from "./frame.ts";
import panelTools from "./panels.ts";
import releaseExtension from "./release.ts";
import remoteExtension from "./remote.ts";
import statusExtension from "./status.ts";
import waitTool from "./wait.ts";
import workerTools from "./workers.ts";

export default function orchestration(pi: ExtensionAPI): void {
  const releases = releaseExtension(pi);
  const background = backgroundWorkers(pi);
  remoteExtension(pi);
  workerFrame(pi);
  workerTools(pi, releases, background);
  panelTools(pi);
  waitTool(pi, releases, background);
  forkExtension(pi);
  statusExtension(pi);
}
