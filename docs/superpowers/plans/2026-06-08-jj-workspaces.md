# jj Workspaces + Megamerge Orchestration — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Jujutsu (`jj`) workspace backend alongside Paseo's existing git-worktree support so agents can be spawned into jj workspaces, enabling the megamerge-orchestrator workflow (which the orchestrator drives with plain `jj` in its shell).

**Architecture:** Introduce a thin `WorkspaceBackend` abstraction that wraps only the VCS-specific create/list/remove primitive. `GitWorktreeBackend` preserves today's `git worktree add` behavior; `JjWorkspaceBackend` uses `jj workspace add/list/forget`. Backend is selected per-repo by detecting `.jj/` (overridable via `paseo.json`). All surrounding orchestration (`paseo.json` setup, ports, services, terminals, agent attachment) is reused unchanged. No new MCP tools — the megamerge mechanics are documentation; `create_agent` just gains jj provisioning.

**Tech Stack:** TypeScript (strict), Node, Vitest, Zod, `jj` (Jujutsu) CLI, colocated jj+git repo.

**Spec:** `docs/superpowers/specs/2026-06-08-jj-workspaces-and-agent-messaging-design.md` (Feature A = §4). Read it first for full context.

**Branch:** `feat/jj-workspaces` off the design-doc change.

---

## Repo-specific conventions (read before starting)

- **VCS is colocated jj.** `snapshot.auto-track = "none()"`, so **every new file you create must be tracked**: `jj file track <path>` before committing. Commit with `jj commit -m "<msg>"` (creates a commit from `@` and starts a fresh change). Inspect with `jj status` / `jj diff`.
- **Never restart the daemon on port 6767** (CLAUDE.md). Tests spin up their own isolated state.
- **Run only the single changed test file:** `npx vitest run <file> --bail=1` from `packages/server`. Never the full suite.
- **After every task:** `npm run typecheck` and `npm run lint -- <changed files>` from repo root; `npm run format` before committing.
- **Server code style:** `function` declarations over arrows; `interface` over `type`; object params when >1 arg; double quotes; infer types from Zod; typed domain errors; no `any`.
- Path alias in server package: `@server/*` → `packages/server/src/*`.

## File structure

| File | Responsibility | New/Modify |
| --- | --- | --- |
| `packages/server/src/utils/jj.ts` | jj CLI exec wrapper + `isJjRepo` detection | **New** |
| `packages/server/src/utils/jj.test.ts` | tests for detection + command wrapper | **New** |
| `packages/server/src/server/workspace-backend.ts` | `WorkspaceBackend` interface, `resolveWorkspaceBackend`, `GitWorktreeBackend`, `JjWorkspaceBackend` | **New** |
| `packages/server/src/server/workspace-backend.test.ts` | backend selection + jj backend behavior tests | **New** |
| `packages/protocol/src/paseo-config-schema.ts` | add `workspaceBackend` option | Modify |
| `packages/protocol/src/paseo-config-schema.test.ts` | schema test | Modify |
| `packages/server/src/server/worktree-core.ts` | route VCS step through selected backend | Modify |
| `packages/server/src/server/agent/create-agent/create.ts` | thread `workspaceName`/`ref` out of provisioning | Modify |
| `packages/server/src/server/agent/mcp-server.ts` | `create_agent` structured output gains `workspaceName` | Modify |
| `docs/jj-workspaces.md` | model, megamerge workflow, gotchas | **New** |
| `docs/architecture.md`, `docs/agent-lifecycle.md` | mention backend + megamerge pattern | Modify |

---

## Task 1: jj CLI wrapper + repo detection

**Files:**
- Create: `packages/server/src/utils/jj.ts`
- Test: `packages/server/src/utils/jj.test.ts`

Mirror the existing git exec pattern in `packages/server/src/utils/worktree.ts` (`runGitCommand`). Look at it first for the spawn/timeout/error conventions used in this repo.

- [ ] **Step 1: Write the failing test**

```ts
// packages/server/src/utils/jj.test.ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/server && npx vitest run src/utils/jj.test.ts --bail=1`
Expected: FAIL — cannot find module `./jj.js`.

- [ ] **Step 3: Implement `jj.ts`**

```ts
// packages/server/src/utils/jj.ts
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

/** A repo is jj-managed (native or git-colocated) when a `.jj` directory exists at the root. */
export async function isJjRepo(repoRoot: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(repoRoot, ".jj"));
    return stat.isDirectory();
  } catch {
    return false;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/server && npx vitest run src/utils/jj.test.ts --bail=1`
Expected: PASS (2 tests). Requires `jj` on PATH.

- [ ] **Step 5: Typecheck, lint, format, commit**

```bash
npm run typecheck
npm run lint -- packages/server/src/utils/jj.ts packages/server/src/utils/jj.test.ts
npm run format
jj file track packages/server/src/utils/jj.ts packages/server/src/utils/jj.test.ts
jj commit -m "feat(server): add jj CLI wrapper and isJjRepo detection"
```

---

## Task 2: `workspaceBackend` option in `paseo.json` schema

**Files:**
- Modify: `packages/protocol/src/paseo-config-schema.ts` (anchor: `PaseoWorktreeConfigRawSchema` at line ~25, `PaseoConfigRawSchema` at line ~50)
- Test: `packages/protocol/src/paseo-config-schema.test.ts`

- [ ] **Step 1: Write the failing test** (append to the existing test file)

```ts
// packages/protocol/src/paseo-config-schema.test.ts (add)
import { describe, expect, it } from "vitest";
import { PaseoConfigSchema } from "./paseo-config-schema.js";

describe("workspaceBackend", () => {
  it("defaults to undefined (auto) when omitted", () => {
    const cfg = PaseoConfigSchema.parse({});
    expect(cfg.workspaceBackend).toBeUndefined();
  });
  it("accepts auto | git | jj", () => {
    for (const value of ["auto", "git", "jj"] as const) {
      expect(PaseoConfigSchema.parse({ workspaceBackend: value }).workspaceBackend).toBe(value);
    }
  });
  it("ignores unknown values gracefully (back-compat)", () => {
    // old config tolerance: invalid enum falls back to undefined, never throws
    expect(() => PaseoConfigSchema.parse({ workspaceBackend: "nonsense" })).not.toThrow();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/protocol && npx vitest run src/paseo-config-schema.test.ts --bail=1`
Expected: FAIL — `workspaceBackend` not in schema; unknown-value case throws.

- [ ] **Step 3: Add the field** — edit `PaseoConfigRawSchema` (the `z.object({...})` near line 50) to include:

```ts
    // Selects the workspace VCS backend. "auto" (default) detects a colocated/native
    // jj repo and uses jj workspaces, otherwise git worktrees.
    workspaceBackend: z
      .enum(["auto", "git", "jj"])
      .optional()
      .catch(undefined),
```

`.catch(undefined)` keeps old/garbage configs parseable (protocol back-compat). `PaseoConfigSchema` extends `PaseoConfigRawSchema` so it inherits the field automatically; no separate edit needed there.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/protocol && npx vitest run src/paseo-config-schema.test.ts --bail=1`
Expected: PASS.

- [ ] **Step 5: Build protocol, typecheck, commit**

```bash
npm run build:client     # protocol consumers read generated declarations
npm run typecheck
npm run lint -- packages/protocol/src/paseo-config-schema.ts
npm run format
jj commit -m "feat(protocol): add paseo.json workspaceBackend option"
```

---

## Task 3: `WorkspaceBackend` interface + `GitWorktreeBackend` adapter

**Files:**
- Create: `packages/server/src/server/workspace-backend.ts`
- Test: `packages/server/src/server/workspace-backend.test.ts`

The interface wraps only the VCS primitive. `GitWorktreeBackend` delegates to the existing `createWorktree` / `deletePaseoWorktree` (in `utils/worktree.ts`) so git behavior is byte-for-byte unchanged.

- [ ] **Step 1: Write the failing test** (selection only here; jj behavior in Task 4)

```ts
// packages/server/src/server/workspace-backend.test.ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/server && npx vitest run src/server/workspace-backend.test.ts --bail=1`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the interface, selection, and git adapter**

```ts
// packages/server/src/server/workspace-backend.ts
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
  create(args: CreateWorkspaceArgs): Promise<WorktreeConfig & { workspaceName?: string }>;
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
      worktreePath: args.worktreePath,
      paseoHome: args.paseoHome,
      worktreesRoot: args.worktreesRoot,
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
```

> NOTE: verify the exact `deletePaseoWorktree` parameter shape against `utils/worktree.ts:1049` and adjust the `remove` delegation to match its real signature before running.

- [ ] **Step 4: Stub `jj-workspace-backend.ts` so the module resolves** (full impl in Task 4)

```ts
// packages/server/src/server/jj-workspace-backend.ts
import type { WorkspaceBackend } from "./workspace-backend.js";

export function createJjWorkspaceBackend(): WorkspaceBackend {
  throw new Error("not implemented: createJjWorkspaceBackend (Task 4)");
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd packages/server && npx vitest run src/server/workspace-backend.test.ts --bail=1`
Expected: PASS — selection works (the jj path constructs the backend object; it does not call the throwing primitive yet). If construction throws, make `createJjWorkspaceBackend` return an object whose methods throw, not throw on construction.

- [ ] **Step 6: Typecheck, lint, format, commit**

```bash
npm run typecheck
npm run lint -- packages/server/src/server/workspace-backend.ts packages/server/src/server/workspace-backend.test.ts packages/server/src/server/jj-workspace-backend.ts
npm run format
jj file track packages/server/src/server/workspace-backend.ts packages/server/src/server/workspace-backend.test.ts packages/server/src/server/jj-workspace-backend.ts
jj commit -m "feat(server): add WorkspaceBackend interface and git adapter + selection"
```

---

## Task 4: `JjWorkspaceBackend` implementation

**Files:**
- Modify: `packages/server/src/server/jj-workspace-backend.ts`
- Test: `packages/server/src/server/jj-workspace-backend.test.ts`

jj commands used:
- Create: `jj workspace add --name <slug> --revision <base> <path>` (run with `cwd: repoRoot`). For branch-off, `base` is the resolved base change/bookmark; for checkout, the existing ref.
- The created working copy path becomes the agent cwd. Reuse `computeWorktreePath`/`getPaseoWorktreesRoot` from `utils/worktree.ts` for the path so both backends share one root.
- Remove: `jj workspace forget <name>` (cwd: repoRoot) **then** `fs.rm(path, { recursive: true, force: true })`.

- [ ] **Step 1: Write the failing test** (real temp colocated jj repo)

```ts
// packages/server/src/server/jj-workspace-backend.test.ts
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
  await execFileAsync("git", ["init", "-q"], { cwd: dir });
  await fs.writeFile(path.join(dir, "README.md"), "# test\n");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: dir });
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
    await backend.remove({ repoRoot: repo, worktreePath: result.worktreePath, workspaceName: "bold-owl", paseoHome: home });
    await expect(fs.stat(result.worktreePath)).rejects.toThrow();
    const list = await runJjCommand(["workspace", "list"], { cwd: repo });
    expect(list.stdout).not.toContain("bold-owl");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/server && npx vitest run src/server/jj-workspace-backend.test.ts --bail=1`
Expected: FAIL — `not implemented`.

- [ ] **Step 3: Implement the backend**

```ts
// packages/server/src/server/jj-workspace-backend.ts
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

export function createJjWorkspaceBackend(): WorkspaceBackend {
  return {
    kind: "jj",
    async create(args: CreateWorkspaceArgs): Promise<WorktreeConfig & { workspaceName?: string }> {
      const root = await getPaseoWorktreesRoot(args.cwd, args.paseoHome, args.worktreesRoot);
      const worktreePath = join(root, args.worktreeSlug);
      await fs.mkdir(root, { recursive: true });
      // `base` accepts any jj revset (default trunk(), applied upstream in Task 6);
      // fall back to the source-derived branch when no explicit revset was provided.
      const revision = args.baseRevset ?? baseRevisionForSource(args.source);
      await runJjCommand(
        ["workspace", "add", "--name", args.worktreeSlug, "--revision", revision, worktreePath],
        { cwd: args.cwd },
      );
      const branchName =
        args.source.kind === "checkout-github-pr"
          ? (args.source.localBranchName ?? args.source.headRef)
          : args.source.branchName;
      // Construct a complete WorktreeConfig (read worktree.ts:43 for the full field set
      // and populate every required field). Step 0 of this task adds `workspaceName?`.
      return {
        worktreePath,
        branchName,
        workspaceName: args.worktreeSlug,
      };
    },
    async remove(args: RemoveWorkspaceArgs): Promise<void> {
      if (args.workspaceName) {
        await runJjCommand(["workspace", "forget", args.workspaceName], { cwd: args.repoRoot });
      }
      await fs.rm(args.worktreePath, { recursive: true, force: true });
    },
  };
}
```

> **Step 0 (do this first):** Read `WorktreeConfig` at `utils/worktree.ts:43`. Add `workspaceName?: string` to the interface so the name flows through `createWorktreeCore`/`createPaseoWorktree` to `resolveMcpCwd` (Task 6) without casts. The git backend simply won't set it. Then make the returned object above include every field `WorktreeConfig` marks required (make jj-irrelevant fields optional on the interface if the jj path genuinely cannot supply them — do not cast).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/server && npx vitest run src/server/jj-workspace-backend.test.ts --bail=1`
Expected: PASS (2 tests).

- [ ] **Step 5: Re-run Task 3 selection test (no regression)**

Run: `cd packages/server && npx vitest run src/server/workspace-backend.test.ts --bail=1`
Expected: PASS.

- [ ] **Step 6: Typecheck, lint, format, commit**

```bash
npm run typecheck
npm run lint -- packages/server/src/server/jj-workspace-backend.ts packages/server/src/server/jj-workspace-backend.test.ts
npm run format
jj file track packages/server/src/server/jj-workspace-backend.test.ts
jj commit -m "feat(server): implement JjWorkspaceBackend (add/list/forget)"
```

---

## Task 5: Route the worktree pipeline through the selected backend

**Files:**
- Modify: `packages/server/src/server/worktree-core.ts` (`createWorktreeCore`, line 44; the `createWorktree(...)` call at line 109)
- Test: extend `packages/server/src/server/workspace-backend.test.ts` (or a new `worktree-core.jj.test.ts`)

`createWorktreeCore` currently hard-calls `createWorktree(...)`. Replace that single call with `backend.create(...)` where `backend = await resolveWorkspaceBackend({ repoRoot, configBackend })`. Read `paseo.json` via the existing `readPaseoConfig(repoRoot)` (utils/worktree.ts:223) to get `workspaceBackend`. Everything else in `createWorktreeCore` (intent resolution, slug dedupe via `resolveExistingWorktreeForSlug`) stays.

- [ ] **Step 1: Write the failing test** — `createWorktreeCore` against a colocated jj repo produces a jj workspace (assert `jj workspace list` contains the slug). Construct `CreateWorktreeCoreDeps` with a minimal `workspaceGitService` stub whose `resolveRepoRoot` returns the temp repo and `resolveDefaultBranch` returns `"main"`. Model the test on the existing `worktree` tests; read `packages/cli/tests/14-worktree.test.ts` for the dep-stub shape.

```ts
// (sketch — fill dep stubs from existing worktree tests)
const result = await createWorktreeCore(
  { cwd: repo, action: "branch-off", paseoHome: home, runSetup: false },
  { github: fakeGithub, workspaceGitService: { resolveRepoRoot: async () => repo, resolveDefaultBranch: async () => "main" } },
);
expect(result.worktree.worktreePath).toContain(home);
const list = await runJjCommand(["workspace", "list"], { cwd: repo });
expect(list.stdout.split("\n").length).toBeGreaterThan(1);
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/server && npx vitest run src/server/worktree-core.jj.test.ts --bail=1`
Expected: FAIL — currently runs `git worktree add`, so `jj workspace list` shows only the default workspace.

- [ ] **Step 3: Edit `createWorktreeCore`** — replace the `createWorktree({...})` call (lines 109-116) with:

```ts
  const configResult = readPaseoConfig(repoRoot);
  const configBackend = configResult.ok ? (configResult.config?.workspaceBackend ?? "auto") : "auto";
  const backend = await resolveWorkspaceBackend({ repoRoot, configBackend });
  return {
    worktree: await backend.create({
      cwd: repoRoot,
      worktreeSlug: normalizedSlug,
      source: intent,
      runSetup: input.runSetup ?? true,
      paseoHome: input.paseoHome,
      worktreesRoot: input.worktreesRoot,
      baseRevset: input.baseRevset,
    }),
    intent,
    repoRoot,
    created: true,
  };
```

Add imports for `resolveWorkspaceBackend` and `readPaseoConfig`. Add `baseRevset?: string` to `CreateWorktreeCoreInput` (the interface at the top of `worktree-core.ts`) so the jj revset can flow in from `resolveMcpCwd` (Task 6). NOTE: `intent` is a `WorktreeCreationIntent`; confirm it is assignable to `WorktreeSource` (the existing code already passes `intent` to `createWorktree` as `source`, so it is).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/server && npx vitest run src/server/worktree-core.jj.test.ts --bail=1`
Expected: PASS.

- [ ] **Step 5: Regression — git path still works**

Run: `cd packages/server && npx vitest run src/server/worktree-core.test.ts --bail=1` (if it exists) and `cd ../cli && npx vitest run tests/14-worktree.test.ts --bail=1`
Expected: PASS — git repos are unaffected.

- [ ] **Step 6: Typecheck, lint, format, commit**

```bash
npm run typecheck
npm run lint -- packages/server/src/server/worktree-core.ts
npm run format
jj file track packages/server/src/server/worktree-core.jj.test.ts
jj commit -m "feat(server): route worktree creation through WorkspaceBackend (jj-aware)"
```

---

## Task 6: Surface `workspaceName` through `create_agent`

**Files:**
- Modify: `packages/server/src/server/agent/create-agent/create.ts` (`resolveMcpCwd` line 396; return type at line 401)
- Modify: `packages/server/src/server/agent/mcp-server.ts` (`create_agent` output schema + structuredContent, lines 878-999)
- Test: `packages/server/src/server/agent/mcp-server.test.ts` (extend)

Goal: when a jj workspace is provisioned, `create_agent`'s structured output includes `workspaceName`, and the agent record gets a `paseo.jj-workspace` label so the orchestrator can build `jj new <name>@ …`.

Also thread an optional **`base` (jj revset)** from the `create_agent` `worktree`/`workspace` input down to `baseRevset`: `create_agent` input → `resolveMcpCwd` → `CreatePaseoWorktreeInput` → `CreateWorktreeCoreInput.baseRevset` → `backend.create`. Default to `trunk()` when unset. The git path ignores it. Do **not** add multi-parent/merge inputs — merge workspaces are the bring-your-own-cwd shell pattern (spec §4.2.1), documented in Task 8.

- [ ] **Step 1: Write the failing test** — extend `mcp-server.test.ts`: call the `create_agent` tool with a `worktree` option in a colocated jj repo fixture; assert `structuredContent.workspaceName` is a non-empty string and `labels["paseo.jj-workspace"]` equals it. Read the existing `mcp-server.test.ts` harness (top of file) for how it builds the server + a fake agent manager.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/server && npx vitest run src/server/agent/mcp-server.test.ts -t "workspaceName" --bail=1`
Expected: FAIL — `workspaceName` undefined.

- [ ] **Step 3: Thread the name out of provisioning** — in `create.ts`, widen `resolveMcpCwd`'s return:

```ts
): Promise<{ resolvedCwd: string; workspaceName?: string; setupContinuation?: AgentWorktreeSetupContinuation }> {
```

and at the return (line 454):

```ts
  return {
    resolvedCwd: createdWorktree.worktree.worktreePath,
    workspaceName: createdWorktree.worktree.workspaceName, // typed via Task 4 Step 0
    setupContinuation: createdWorktree.setupContinuation,
  };
```

In `resolveMcpCreateAgent` (the caller of `resolveMcpCwd`), when `workspaceName` is present add the label to the config labels: `labels: { ...labels, "paseo.jj-workspace": workspaceName }`, and carry `workspaceName` into `ResolvedCreateAgent` so it can reach the tool result. Define the label constant in `packages/protocol/src/agent-labels.ts` next to `PARENT_AGENT_ID_LABEL`:

```ts
export const JJ_WORKSPACE_LABEL = "paseo.jj-workspace";
```

- [ ] **Step 4: Add `workspaceName` to the `create_agent` output** — in `mcp-server.ts` (create_agent registration, ~line 885 outputSchema and the `structuredContent` return ~line 1000):

```ts
// outputSchema additions:
        workspaceName: z.string().optional(),
// structuredContent additions:
        workspaceName: snapshot.labels?.["paseo.jj-workspace"],
```

(Read the snapshot/labels available in the handler; the label set in Step 3 is the source of truth, so reading it off the created snapshot keeps one source.)

- [ ] **Step 5: Run test to verify it passes**

Run: `cd packages/server && npx vitest run src/server/agent/mcp-server.test.ts -t "workspaceName" --bail=1`
Expected: PASS.

- [ ] **Step 6: Build + typecheck + commit**

```bash
npm run build:client
npm run typecheck
npm run lint -- packages/server/src/server/agent/create-agent/create.ts packages/server/src/server/agent/mcp-server.ts packages/protocol/src/agent-labels.ts
npm run format
jj commit -m "feat(server): return jj workspaceName + label from create_agent"
```

---

## Task 7: jj-aware archive cleanup

**Files:**
- Modify: the agent/worktree archive path — start at `archive_worktree` (mcp-server.ts:2181) and the CLI `packages/cli/src/commands/worktree/archive.ts`; both funnel to `deletePaseoWorktree`. Generalize to `backend.remove`.
- Test: `packages/server/src/server/jj-workspace-backend.test.ts` already covers `remove`; add a higher-level test that archiving an agent created in a jj workspace forgets the workspace.

- [ ] **Step 1: Write the failing test** — provision a jj workspace agent (Task 6 path), archive it, assert `jj workspace list` no longer contains the name and the dir is gone. Reuse the colocated-repo fixture.

- [ ] **Step 2: Run to verify it fails**

Run: `cd packages/server && npx vitest run src/server/jj-workspace-backend.test.ts -t "archive" --bail=1`
Expected: FAIL — current archive calls `deletePaseoWorktree` (git remove), which does not run `jj workspace forget`, leaving a stale workspace entry.

- [ ] **Step 3: Route archive through the backend** — at the archive call site, resolve the backend for the repo root and call `backend.remove({ repoRoot, worktreePath, workspaceName, paseoHome, worktreesRoot })`. Read `workspaceName` from the agent's `paseo.jj-workspace` label (fall back to the worktree dir name). NOTE: read the exact archive call site first; keep the git path identical (git backend's `remove` already delegates to `deletePaseoWorktree`).

- [ ] **Step 4: Run to verify it passes**

Run: `cd packages/server && npx vitest run src/server/jj-workspace-backend.test.ts -t "archive" --bail=1`
Expected: PASS.

- [ ] **Step 5: Typecheck, lint, format, commit**

```bash
npm run typecheck
npm run lint -- packages/server/src/server/agent/mcp-server.ts packages/cli/src/commands/worktree/archive.ts
npm run format
jj commit -m "feat(server): jj-aware workspace archive (forget + rmdir)"
```

---

## Task 8: Documentation

**Files:**
- Create: `docs/jj-workspaces.md`
- Modify: `docs/architecture.md` (worktree/workspace section), `docs/agent-lifecycle.md` (orchestration), root `CLAUDE.md` docs table (add the new doc row)

- [ ] **Step 1: Write `docs/jj-workspaces.md`** covering, in prose an agent with zero context can follow:
  - The backend model (auto-detect `.jj/`; `paseo.json` `workspaceBackend` override; shared `$PASEO_HOME/worktrees` root).
  - The **agent ↔ workspace ↔ branch model** (spec §4.2): agent↔workspace is 1:1; reference another workspace's head as `"<name>@"`; bookmarks (jj "branches") are optional — create one only to push/PR.
  - The **two creation paths** (spec §4.2.1): the `create_agent` convenience path (single-base feature workspace) vs the bring-your-own-cwd path for merge/custom topologies — `jj workspace add -r a@ -r b@ <path>` in the shell, then `create_agent({ cwd: <path> })` with no worktree option. Include the `allowCustomCwd` caveat and a worked merge-workspace example.
  - The **megamerge orchestrator workflow** (copy the canonical loop from spec §4.3 verbatim, with concrete commands): spawn sub-agents via `create_agent`, capture `workspaceName`, `jj new childA@ childB@ …`, **snapshot each child before refresh** (the stale-snapshot footgun), `jj absorb` to push edits down and check leftovers.
  - Gotchas from spec §7 (stale snapshots, colocated drift, absorb ambiguity, conflicts).
  - A "seed this into the orchestrator" note (paste-able instructions block).

- [ ] **Step 2: Update `docs/architecture.md` and `docs/agent-lifecycle.md`** — one short paragraph each: the `WorkspaceBackend` abstraction and the megamerge orchestration pattern. Add the `docs/jj-workspaces.md` row to the table in root `CLAUDE.md`.

- [ ] **Step 3: Format + commit**

```bash
npm run format:files -- docs/jj-workspaces.md docs/architecture.md docs/agent-lifecycle.md CLAUDE.md
jj file track docs/jj-workspaces.md
jj commit -m "docs: jj workspaces, megamerge workflow, backend abstraction"
```

---

## Task 9: Branch bookmark + final verification

- [ ] **Step 1: Name the branch.** From the design-doc change, the feature commits live on top of it. Set a bookmark on the tip:

```bash
jj bookmark create feat/jj-workspaces -r @-   # @- is the last committed change (since @ is the empty working copy)
jj log -r 'main..@' --no-graph -T 'change_id.shortest(8) ++ " " ++ description.first_line() ++ "\n"'
```

- [ ] **Step 2: Cross-package typecheck after a full server build** (declarations across workspaces):

```bash
npm run build:server
npm run typecheck
```

Expected: clean.

- [ ] **Step 3: Re-run the feature test files** (only the ones changed):

```bash
cd packages/server
npx vitest run src/utils/jj.test.ts src/server/workspace-backend.test.ts src/server/jj-workspace-backend.test.ts src/server/worktree-core.jj.test.ts --bail=1
```

Expected: all PASS. For broad verification, push the bookmark and let CI run the full suite (per CLAUDE.md, never run the full suite locally).

- [ ] **Step 4: Confirm git-only repos are untouched** — `npx vitest run packages/cli/tests/14-worktree.test.ts --bail=1` stays green.

---

## Self-review checklist (run before handing off)
- [ ] Every new file is `jj file track`-ed (auto-track is off).
- [ ] No behavior change for pure-git repos (selection returns `git`; backend delegates to existing functions).
- [ ] `WorktreeConfig` casts replaced with fully-typed objects (or `workspaceName?` added to the type).
- [ ] `create_agent` output `workspaceName` is optional (back-compat).
- [ ] Megamerge has **no** MCP tools and **no** Paseo-side merge state (spec §9).
