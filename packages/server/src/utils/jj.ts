import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface RunJjCommandOptions {
  cwd: string;
  timeoutMs?: number;
}

export interface RunJjCommandResult {
  stdout: string;
  stderr: string;
}

export class JjCommandError extends Error {
  readonly args: string[];
  readonly cause: unknown;
  constructor(args: string[], cause: unknown) {
    super(`jj ${args.join(" ")} failed: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = "JjCommandError";
    this.args = args;
    this.cause = cause;
  }
}

/** Run a `jj` subcommand. Throws a typed error on non-zero exit. */
export async function runJjCommand(
  args: string[],
  options: RunJjCommandOptions,
): Promise<RunJjCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync("jj", args, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { stdout, stderr };
  } catch (error) {
    throw new JjCommandError(args, error);
  }
}

/** A repo is jj-managed (native or git-colocated) when a `.jj` directory exists at the root. */
export async function isJjRepo(repoRoot: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(repoRoot, ".jj"));
    return stat.isDirectory();
  } catch {
    return false;
  }
}
