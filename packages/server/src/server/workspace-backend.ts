import { isJjRepo } from "../utils/jj.js";
import {
  createWorktree,
  deletePaseoWorktree,
  type WorktreeConfig,
  type WorktreeSource,
} from "../utils/worktree.js";
import { createJjWorkspaceBackend } from "./jj-workspace-backend.js";

export type WorkspaceBackendKind = "git" | "jj";

export interface CreateWorkspaceArgs {
  cwd: string;
  worktreeSlug: string;
  source: WorktreeSource;
  runSetup: boolean;
  paseoHome?: string;
  worktreesRoot?: string;
  /** jj-only: explicit base revset for the new workspace's @ (default trunk()). Ignored by git. */
  baseRevset?: string;
}

export interface RemoveWorkspaceArgs {
  repoRoot: string;
  worktreePath: string;
  workspaceName?: string;
  paseoHome?: string;
  worktreesRoot?: string;
}

export interface WorkspaceBackend {
  readonly kind: WorkspaceBackendKind;
  /** Create the working copy. Returns a WorktreeConfig whose worktreePath the caller treats as cwd. */
  create(args: CreateWorkspaceArgs): Promise<WorktreeConfig>;
  remove(args: RemoveWorkspaceArgs): Promise<void>;
}

const gitWorktreeBackend: WorkspaceBackend = {
  kind: "git",
  create: (args) =>
    createWorktree({
      cwd: args.cwd,
      worktreeSlug: args.worktreeSlug,
      source: args.source,
      runSetup: args.runSetup,
      paseoHome: args.paseoHome,
      worktreesRoot: args.worktreesRoot,
    }),
  remove: (args) =>
    deletePaseoWorktree({
      cwd: args.repoRoot,
      worktreePath: args.worktreePath,
      paseoHome: args.paseoHome,
      worktreesBaseRoot: args.worktreesRoot,
    }),
};

export async function resolveWorkspaceBackend(params: {
  repoRoot: string;
  configBackend: "auto" | "git" | "jj" | undefined;
}): Promise<WorkspaceBackend> {
  const choice = params.configBackend ?? "auto";
  if (choice === "git") {
    return gitWorktreeBackend;
  }
  if (choice === "jj") {
    return createJjWorkspaceBackend();
  }
  // auto
  return (await isJjRepo(params.repoRoot)) ? createJjWorkspaceBackend() : gitWorktreeBackend;
}
