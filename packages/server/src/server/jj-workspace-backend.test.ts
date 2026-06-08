import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runJjCommand } from "../utils/jj.js";
import { createJjWorkspaceBackend } from "./jj-workspace-backend.js";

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
});
