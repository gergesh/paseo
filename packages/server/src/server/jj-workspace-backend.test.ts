import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JJ_WORKSPACE_LABEL } from "@getpaseo/protocol/agent-labels";
import { runJjCommand } from "../utils/jj.js";
import { createJjWorkspaceBackend } from "./jj-workspace-backend.js";
import { archivePaseoWorktree } from "./paseo-worktree-archive-service.js";

const execFileAsync = promisify(execFile);

async function initColocatedRepo(dir: string): Promise<void> {
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  await fs.writeFile(path.join(dir, "README.md"), "# test\n");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
    { cwd: dir },
  );
  await runJjCommand(["git", "init", "--colocate"], { cwd: dir });
}

describe("JjWorkspaceBackend", () => {
  let repo: string;
  let home: string;
  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-jjrepo-"));
    home = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-jjhome-"));
    await initColocatedRepo(repo);
  });
  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it("creates a named workspace whose path exists and is listed", async () => {
    const backend = createJjWorkspaceBackend();
    const result = await backend.create({
      cwd: repo,
      worktreeSlug: "tidy-fox",
      source: { kind: "branch-off", baseBranch: "main", branchName: "tidy-fox" },
      runSetup: false,
      paseoHome: home,
    });
    expect(result.workspaceName).toBe("tidy-fox");
    expect((await fs.stat(result.worktreePath)).isDirectory()).toBe(true);
    const list = await runJjCommand(["workspace", "list"], { cwd: repo });
    expect(list.stdout).toContain("tidy-fox");
  });

  it("removes a workspace: forgets it and deletes the directory", async () => {
    const backend = createJjWorkspaceBackend();
    const result = await backend.create({
      cwd: repo,
      worktreeSlug: "bold-owl",
      source: { kind: "branch-off", baseBranch: "main", branchName: "bold-owl" },
      runSetup: false,
      paseoHome: home,
    });
    await backend.remove({
      repoRoot: repo,
      worktreePath: result.worktreePath,
      workspaceName: "bold-owl",
      paseoHome: home,
    });
    await expect(fs.stat(result.worktreePath)).rejects.toThrow();
    const list = await runJjCommand(["workspace", "list"], { cwd: repo });
    expect(list.stdout).not.toContain("bold-owl");
  });

  it("archive of a jj-workspace agent forgets the workspace and removes the directory", async () => {
    const backend = createJjWorkspaceBackend();
    const created = await backend.create({
      cwd: repo,
      worktreeSlug: "keen-lynx",
      source: { kind: "branch-off", baseBranch: "main", branchName: "keen-lynx" },
      runSetup: false,
      paseoHome: home,
    });

    const agent = {
      id: "agent-keen-lynx",
      cwd: created.worktreePath,
      labels: { [JJ_WORKSPACE_LABEL]: "keen-lynx" },
    };

    await archivePaseoWorktree(
      {
        paseoHome: home,
        github: { invalidate: vi.fn() } as never,
        workspaceGitService: { getSnapshot: vi.fn().mockResolvedValue(undefined) } as never,
        agentManager: {
          listAgents: () => [agent],
          archiveAgent: vi.fn().mockResolvedValue(undefined),
          archiveSnapshot: vi.fn().mockResolvedValue(undefined),
        } as never,
        agentStorage: { list: async () => [] } as never,
        archiveWorkspaceRecord: vi.fn().mockResolvedValue(undefined),
        emitWorkspaceUpdatesForWorkspaceIds: vi.fn().mockResolvedValue(undefined),
        markWorkspaceArchiving: vi.fn(),
        clearWorkspaceArchiving: vi.fn(),
        isPathWithinRoot: (root, candidate) => candidate.startsWith(root),
        killTerminalsUnderPath: vi.fn().mockResolvedValue(undefined),
      },
      {
        targetPath: created.worktreePath,
        repoRoot: repo,
        paseoHome: home,
        requestId: "test:archive",
      } as never,
    );

    await expect(fs.stat(created.worktreePath)).rejects.toThrow();
    const list = await runJjCommand(["workspace", "list"], { cwd: repo });
    expect(list.stdout).not.toContain("keen-lynx");
  });
});
