import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isJjRepo, runJjCommand } from "./jj.js";

describe("jj utils", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-jj-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reports false for a non-jj directory", async () => {
    expect(await isJjRepo(dir)).toBe(false);
  });

  it("reports true after jj git init --colocate", async () => {
    await runJjCommand(["git", "init", "--colocate"], { cwd: dir });
    expect(await isJjRepo(dir)).toBe(true);
  });
});
