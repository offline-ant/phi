// Git commands: /git-commit and /worktree.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import gitCommit from "./git-commit.ts";
import worktree from "./worktree.ts";

export default function git(pi: ExtensionAPI): void {
  gitCommit(pi);
  worktree(pi);
}
