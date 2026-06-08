import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runJjCommand } from "../utils/jj.js";
import { resolveWorkspaceBackend } from "./workspace-backend.js";

describe("resolveWorkspaceBackend", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-wb-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("selects git when no .jj present and config is auto", async () => {
    const backend = await resolveWorkspaceBackend({ repoRoot: dir, configBackend: undefined });
    expect(backend.kind).toBe("git");
  });

  it("selects jj when repo is colocated jj and config is auto", async () => {
    await runJjCommand(["git", "init", "--colocate"], { cwd: dir });
    const backend = await resolveWorkspaceBackend({ repoRoot: dir, configBackend: "auto" });
    expect(backend.kind).toBe("jj");
  });

  it("honors an explicit git override even in a jj repo", async () => {
    await runJjCommand(["git", "init", "--colocate"], { cwd: dir });
    const backend = await resolveWorkspaceBackend({ repoRoot: dir, configBackend: "git" });
    expect(backend.kind).toBe("git");
  });
});
