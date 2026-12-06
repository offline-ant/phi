// Safety around shell and file tools: bash's default timeout, changed-file lints, command lints.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { remoteSpec } from "../../lib/remote.ts";
import bash from "./bash.ts";
import execLints from "./exec-lints.ts";
import lints from "./lints.ts";

export default function safety(pi: ExtensionAPI): void {
  // Local file checks cannot see the SSH target's files.
  if (!remoteSpec()) bash(pi, lints(pi));
  execLints(pi);
}
