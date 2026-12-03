// The workboard: workboard.md context, workflow.md policy and the /ugo guide-and-do loop.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import ugo from "./ugo.ts";
import workboard from "./workboard.ts";

export default function workboardArea(pi: ExtensionAPI): void {
  workboard(pi);
  ugo(pi);
}
