// Safety around shell and file tools: bash's default timeout, post-write lints, command lints.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import bash from "./bash.ts";
import execLints from "./exec-lints.ts";
import lints from "./lints.ts";

export default function safety(pi: ExtensionAPI): void {
  bash(pi);
  lints(pi);
  execLints(pi);
}
