// jj-aware worktree introspection: listing + slug dedupe for jj workspaces.
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createJjWorkspaceBackend } from "../server/jj-workspace-backend.js";
import { runJjCommand } from "./jj.js";
import {
  getPaseoWorktreesRoot,
  listPaseoWorktrees,
  resolveExistingWorktreeForSlug,
} from "./worktree.js";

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

describe("listPaseoWorktrees / resolveExistingWorktreeForSlug (jj repos)", () => {
  let repo: string;
  let home: string;
  beforeEach(async () => {
    repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paseo-jjwt-repo-")));
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paseo-jjwt-home-")));
    await initColocatedRepo(repo);
  });
  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it("lists a jj workspace with a valid path and head, skipping the default workspace", async () => {
    const backend = createJjWorkspaceBackend();
    const created = await backend.create({
      cwd: repo,
      worktreeSlug: "tidy-fox",
      source: { kind: "branch-off", baseBranch: "main", branchName: "tidy-fox" },
      runSetup: false,
      paseoHome: home,
    });

    const worktrees = await listPaseoWorktrees({ cwd: repo, paseoHome: home });

    const root = await getPaseoWorktreesRoot(repo, home);
    const expectedPath = await fs.realpath(path.join(root, "tidy-fox"));
    expect(created.worktreePath).toBeDefined();

    // The default workspace (main checkout) must not appear.
    expect(worktrees.some((wt) => wt.path === repo)).toBe(false);

    const entry = worktrees.find((wt) => wt.path === expectedPath);
    expect(entry).toBeDefined();
    expect(entry?.head).toMatch(/^[0-9a-f]{6,}$/);
    expect(entry?.branchName).toBe("tidy-fox");
    expect(entry?.createdAt).toBeTruthy();
  });

  it("surfaces the bookmark name as branchName when one points at the workspace head", async () => {
    const backend = createJjWorkspaceBackend();
    await backend.create({
      cwd: repo,
      worktreeSlug: "bold-owl",
      source: { kind: "branch-off", baseBranch: "main", branchName: "bold-owl" },
      runSetup: false,
      paseoHome: home,
    });
    await runJjCommand(["bookmark", "create", "-r", "bold-owl@", "feature/owl"], { cwd: repo });

    const worktrees = await listPaseoWorktrees({ cwd: repo, paseoHome: home });
    const root = await getPaseoWorktreesRoot(repo, home);
    const expectedPath = await fs.realpath(path.join(root, "bold-owl"));
    const entry = worktrees.find((wt) => wt.path === expectedPath);
    expect(entry?.branchName).toBe("feature/owl");
  });

  it("resolves an existing jj workspace by slug without a git branch", async () => {
    const backend = createJjWorkspaceBackend();
    await backend.create({
      cwd: repo,
      worktreeSlug: "keen-lynx",
      source: { kind: "branch-off", baseBranch: "main", branchName: "keen-lynx" },
      runSetup: false,
      paseoHome: home,
    });

    const resolved = await resolveExistingWorktreeForSlug({
      slug: "keen-lynx",
      repoRoot: repo,
      paseoHome: home,
    });

    expect(resolved).not.toBeNull();
    const root = await getPaseoWorktreesRoot(repo, home);
    const expectedPath = await fs.realpath(path.join(root, "keen-lynx"));
    expect(resolved?.worktreePath).toBe(expectedPath);
    expect(resolved?.branchName).toBe("keen-lynx");
  });

  it("returns no jj workspaces for a freshly-colocated repo with only the default workspace", async () => {
    const worktrees = await listPaseoWorktrees({ cwd: repo, paseoHome: home });
    expect(worktrees).toEqual([]);
  });
});
