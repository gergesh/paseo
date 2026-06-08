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

  it("selects git when no .jj is present", async () => {
    const backend = await resolveWorkspaceBackend({ repoRoot: dir });
    expect(backend.kind).toBe("git");
  });

  it("selects jj when the repo is colocated jj", async () => {
    await runJjCommand(["git", "init", "--colocate"], { cwd: dir });
    const backend = await resolveWorkspaceBackend({ repoRoot: dir });
    expect(backend.kind).toBe("jj");
  });
});
