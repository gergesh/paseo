import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitHubService } from "../services/github-service.js";
import { runJjCommand } from "../utils/jj.js";
import { createWorktreeCore } from "./worktree-core.js";

const execFileAsync = promisify(execFile);

function createGitHubServiceStub(): GitHubService {
  return {
    listPullRequests: async () => [],
    listIssues: async () => [],
    searchIssuesAndPrs: async () => ({ items: [], githubFeaturesEnabled: true }),
    getPullRequest: async ({ number }) => ({
      number,
      title: `PR ${number}`,
      url: `https://github.com/acme/repo/pull/${number}`,
      state: "OPEN",
      body: null,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      labels: [],
    }),
    getPullRequestHeadRef: async ({ number }) => `pr-${number}`,
    getCurrentPullRequestStatus: async () => null,
    createPullRequest: async () => ({
      number: 1,
      url: "https://github.com/acme/repo/pull/1",
    }),
    mergePullRequest: async () => ({ success: true }),
    isAuthenticated: async () => true,
    invalidate: () => {},
  };
}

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

describe("createWorktreeCore (jj backend)", () => {
  let repo: string;
  let home: string;
  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-jjcore-repo-"));
    home = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-jjcore-home-"));
    await initColocatedRepo(repo);
  });
  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it("provisions a jj workspace in a colocated jj repo", async () => {
    const result = await createWorktreeCore(
      {
        cwd: repo,
        worktreeSlug: "swift-otter",
        action: "branch-off",
        paseoHome: home,
        runSetup: false,
      },
      {
        github: createGitHubServiceStub(),
        workspaceGitService: {
          resolveRepoRoot: async () => repo,
          resolveDefaultBranch: async () => "main",
        },
        resolveDefaultBranch: async () => "main",
      },
    );

    expect(result.worktree.worktreePath).toContain(home);
    expect(result.worktree.workspaceName).toBe("swift-otter");
    expect((await fs.stat(result.worktree.worktreePath)).isDirectory()).toBe(true);
    const list = await runJjCommand(["workspace", "list"], { cwd: repo });
    expect(list.stdout).toContain("swift-otter");
  });
});
