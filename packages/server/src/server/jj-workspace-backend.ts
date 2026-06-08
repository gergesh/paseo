import { promises as fs } from "node:fs";
import { join } from "node:path";
import { runJjCommand } from "../utils/jj.js";
import { getPaseoWorktreesRoot, type WorktreeConfig } from "../utils/worktree.js";
import type {
  CreateWorkspaceArgs,
  RemoveWorkspaceArgs,
  WorkspaceBackend,
} from "./workspace-backend.js";

function baseRevisionForSource(source: CreateWorkspaceArgs["source"]): string {
  switch (source.kind) {
    case "branch-off":
      return source.baseBranch;
    case "checkout-branch":
      return source.branchName;
    case "checkout-github-pr":
      return source.headRef;
  }
}

function branchNameForSource(source: CreateWorkspaceArgs["source"]): string {
  switch (source.kind) {
    case "branch-off":
    case "checkout-branch":
      return source.branchName;
    case "checkout-github-pr":
      return source.localBranchName ?? source.headRef;
  }
}

export function createJjWorkspaceBackend(): WorkspaceBackend {
  return {
    kind: "jj",
    async create(args: CreateWorkspaceArgs): Promise<WorktreeConfig> {
      const root = await getPaseoWorktreesRoot(args.cwd, args.paseoHome, args.worktreesRoot);
      const worktreePath = join(root, args.worktreeSlug);
      await fs.mkdir(root, { recursive: true });
      // `baseRevset` accepts any jj revset (default trunk(), applied upstream in
      // Task 6); fall back to the source-derived branch when no explicit revset
      // was provided.
      const revision = args.baseRevset ?? baseRevisionForSource(args.source);
      await runJjCommand(
        ["workspace", "add", "--name", args.worktreeSlug, "--revision", revision, worktreePath],
        { cwd: args.cwd },
      );
      return {
        worktreePath,
        branchName: branchNameForSource(args.source),
        workspaceName: args.worktreeSlug,
      };
    },
    async remove(args: RemoveWorkspaceArgs): Promise<void> {
      if (args.workspaceName) {
        await runJjCommand(["workspace", "forget", args.workspaceName], {
          cwd: args.repoRoot,
        });
      }
      await fs.rm(args.worktreePath, { recursive: true, force: true });
    },
  };
}
