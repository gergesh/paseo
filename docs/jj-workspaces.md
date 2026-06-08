# jj workspaces + megamerge orchestration

Paseo can provision agents into **Jujutsu (`jj`) workspaces** as an alternative to git
worktrees. This unlocks the "megamerge orchestrator" pattern: one agent works in a
workspace whose working copy is a merge of N sub-agents' changes, coordinating those
sub-agents — all driven by the orchestrator agent **in its own shell using plain `jj`**.

Paseo's job is only the part that requires the daemon: spawning managed sub-agents,
provisioning their jj workspaces (with `paseo.json` setup/ports/services), and jj-aware
lifecycle/cleanup. The merge mechanics themselves are **documentation**, not daemon or MCP
surface. There are deliberately **no megamerge MCP tools** — `jj` is a CLI the orchestrator
already has.

## The backend model

A repo's workspace VCS backend is selected per-repo:

- **Auto-detect (default):** a repo with a `.jj/` directory at its root (native jj or a
  git-colocated repo created with `jj git init --colocate`) uses **jj workspaces**.
  Everything else uses **git worktrees**, exactly as before.
- **Override:** set `workspaceBackend` in `paseo.json` to `"auto"` (default), `"git"`, or
  `"jj"`. An invalid value is ignored and falls back to `auto` (protocol back-compat).

Both backends share one layout root: jj workspaces and git worktrees both land under
`$PASEO_HOME/worktrees/{repo-hash}/{slug}/`. All surrounding orchestration —`paseo.json`
setup/teardown commands, port allocation, long-running services, terminals, env vars, agent
attachment — is reused unchanged across backends.

The abstraction is a thin `WorkspaceBackend` interface
(`packages/server/src/server/workspace-backend.ts`) wrapping only the VCS create/remove
primitive:

- `GitWorktreeBackend` delegates to the existing `createWorktree` / `deletePaseoWorktree`
  (`packages/server/src/utils/worktree.ts`) — git behavior is byte-for-byte unchanged.
- `JjWorkspaceBackend` (`packages/server/src/server/jj-workspace-backend.ts`) runs
  `jj workspace add` / `jj workspace forget` + directory removal.

`resolveWorkspaceBackend({ repoRoot, configBackend })` picks the backend.
`createWorktreeCore` routes the VCS step through it while reusing intent resolution, slug
dedupe, and the setup pipeline.

## Agent ↔ workspace ↔ branch model

- **agent ↔ workspace is 1:1.** Each agent provisioned via `create_agent`'s `worktree`
  option lands in its own jj workspace; the agent's `cwd` is the workspace path.
- **workspace ↔ change (`@`) is 1:1.** A workspace's `@` is a fresh change off the base.
- **Reference another workspace's head with the revset `"<name>@"`.** `create_agent`'s
  structured output returns `workspaceName`, and the agent is tagged with the
  `paseo.jj-workspace` label (constant `JJ_WORKSPACE_LABEL` in
  `packages/protocol/src/agent-labels.ts`), so it shows up in `list_agents`. Deterministic
  naming is the glue: the orchestrator builds a merge with `jj new childA@ childB@ …` using
  only the returned names — no extra bookkeeping.
- **Bookmarks (jj "branches") are optional — 0..1 per workspace.** The megamerge references
  children by `"<name>@"`, so no bookmark is required and the jj backend does **not**
  auto-create one. Create a bookmark only when a child's work is ready to push or open a PR
  (the orchestrator does that in its shell).
- **`base` accepts any jj revset** (default `trunk()`). The jj path passes the resolved base
  straight to `jj workspace add --revision <revset>`. The git path keeps using branch names.

## Two creation paths

`jj workspace add -r` already accepts multiple parents — verbatim from `--help`: _"the
working-copy commit will be created with all these revisions as parents, i.e. as if you had
run `jj new r1 r2 r3 …`"_. A **merge** workspace is just multiple `-r`; a **feature**
workspace is one. Paseo keeps that expressiveness in the agent's shell, not on `create_agent`:

### Convenience path (the common case)

Call `create_agent` with the `worktree` option. The daemon provisions a single-base feature
workspace in one call, runs `paseo.json` setup, and returns `workspaceName`.

```jsonc
create_agent({
  provider: "codex/gpt-5.4",
  title: "Child A",
  initialPrompt: "…",
  worktree: { worktreeName: "child-a", baseBranch: "main" },
  // jj-only: pass an explicit revset instead of a branch with `base`:
  // worktree: { worktreeName: "child-a", base: "trunk()" },
})
// → structuredContent.workspaceName === "child-a"
```

### Bring-your-own-cwd path (merge / custom topologies)

For anything beyond a single base — most importantly a **merge workspace** — the agent
creates the topology in its own shell, then spawns a _managed_ agent into it by calling
`create_agent` with `cwd: <path>` and **no** worktree option (the daemon returns the cwd
untouched):

```bash
# In the orchestrator's shell — full jj flag access, no MCP wrapping:
jj workspace add -r childA@ -r childB@ "$PASEO_HOME/worktrees/<hash>/megamerge"
```

```jsonc
create_agent({ provider: "codex/gpt-5.4", title: "Integrator", cwd: ".../megamerge", initialPrompt: "…" })
```

**Caveat:** a child agent's ability to set an arbitrary `cwd` is gated by the parent's
`allowCustomCwd` / `lockedCwd` policy (`resolveChildAgentCwd`). An orchestrator using the
bring-your-own path must run children with `allowCustomCwd` enabled; otherwise use the
convenience path.

## The megamerge orchestrator workflow

Driven entirely by the orchestrator agent in its shell. jj remains the single source of
truth — Paseo stores no separate megamerge state. The canonical loop:

1. **Spawn N sub-agents** via `create_agent` (each lands in its own jj workspace); capture
   each `workspaceName` from the structured output.
2. **Build the megamerge** in the orchestrator's own workspace:
   ```bash
   jj new childA@ childB@ … childN@   # + a working commit on top
   ```
   Or create a dedicated merge workspace in one step and spawn a managed agent into it via
   the bring-your-own-cwd path:
   ```bash
   jj workspace add -r childA@ -r childB@ … <path>
   ```
3. **When children advance, snapshot each child workspace FIRST**, then rebuild the merge
   from the current `name@` heads. This is the stale-snapshot footgun (see gotchas): jj only
   snapshots the _current_ workspace when a command runs, so every _other_ workspace shows an
   outdated head until you run `jj` from its directory.
   ```bash
   for ws in childA childB … ; do (cd "$(jj workspace root --name "$ws" 2>/dev/null || echo .)" && jj status >/dev/null); done
   jj new childA@ childB@ … childN@   # rebuild from fresh heads
   ```
   (In practice: run any `jj` command from each child's workspace dir to force its snapshot
   before reading `name@`.)
4. **Push the orchestrator's integration edits back down** with `jj absorb` (it routes each
   hunk to the child commit that last touched those lines). Fall back to
   `jj squash --into <child>` for a hunk that is too ambiguous to absorb, then **check the
   result** for hunks that did not absorb cleanly:
   ```bash
   jj absorb
   jj log    # verify nothing unexpected is left on the merge working copy
   ```

## Lifecycle & cleanup

Archiving a jj-workspace agent performs **both** `jj workspace forget <name>` **and**
directory removal (plus `paseo.json` teardown), via the archive path generalized to the
backend (`packages/server/src/server/paseo-worktree-archive-service.ts`). The workspace name
is read from the agent's `paseo.jj-workspace` label, falling back to the workspace directory
name. Existing cascade-archive forgets all child workspaces when the orchestrator is archived.

## Listing & introspection (CLI / app)

Worktree listing is jj-aware: when the repo is jj-managed (a `.jj/` at the root),
`listPaseoWorktrees` (`packages/server/src/utils/worktree.ts`) enumerates Paseo-managed jj
workspaces via `jj workspace list` instead of `git worktree list`. It skips the `default`
workspace (the main checkout), keeps only workspaces whose directory exists under
`$PASEO_HOME/worktrees/{repo-hash}/`, and returns the same `PaseoWorktreeInfo` shape as the
git path — deriving `head` from the workspace's `@` commit and `branchName` from the bookmark
at `<name>@` (falling back to the workspace name when no bookmark exists, since bookmarks are
optional). The git path is unchanged for non-jj repos.

Because every consumer reads through that one function, jj workspaces now surface everywhere
the git worktrees did:

- **CLI** — `paseo worktree ls` lists jj workspaces; the BRANCH column shows the bookmark or
  the workspace name (`-` when neither resolves).
- **`list_worktrees` MCP tool** — returns jj workspaces to orchestrator agents.
- **App** — the same `paseo_worktree_list_request` RPC feeds the app's worktree surfaces, and
  the archive action (`archivePaseoWorktree`) is already backend-agnostic (it does
  `jj workspace forget` + directory removal for jj agents). Git-specific status/diff/PR UI is
  keyed on a `.git` working copy; a secondary jj workspace has only `.jj`, so those panels
  degrade to "not a git repo" rather than crashing. Full jj git-action parity (jj-native
  diff/status/PR affordances) is a deliberate follow-on, not part of this listing work.

Slug dedupe is jj-aware too: `resolveExistingWorktreeForSlug` no longer runs
`git branch --show-current` (which throws in a `.git`-less jj workspace) for jj repos — it
reuses the bookmark/workspace-name already resolved during listing.

## Gotchas

- **Stale snapshots.** jj snapshots only the _current_ workspace per command, so other
  workspaces show outdated heads. Always snapshot each child (run `jj` from its dir) before
  reading its `name@` head or rebuilding the merge. This is also why there is **no
  auto-watch / event-driven re-merge** — it would merge stale heads. Refresh is a deliberate,
  ordered step.
- **Colocated drift.** jj and git share the working copy; jj auto-imports/exports git refs.
  Keep `.jj/` git-excluded; don't run destructive git ref surgery on jj-managed bookmarks. A
  jj workspace's working copy has a `.jj` dir but **no `.git`** — git-only worktree machinery
  (e.g. the first-agent branch auto-name metadata) does not apply and is skipped for jj.
- **`jj absorb` ambiguity.** A hunk that doesn't map cleanly to a single child won't absorb;
  check the result and fall back to explicit `jj squash --into <child>`.
- **Conflicts in the merge.** jj represents conflicts in the working copy without blocking;
  inspect via `jj status` / `jj log` and resolve in-place.

## Seed this into the orchestrator

Paste-able instructions for an orchestrator agent's prompt:

> You are coordinating sub-agents using jj workspaces. To create a worker, call
> `create_agent` with a `worktree` option and record the returned `workspaceName`. Reference
> any worker's latest change as the revset `"<workspaceName>@"`. To integrate workers, in
> your shell run `jj new workerA@ workerB@ …` to build a merge on your working copy. Before
> every rebuild, FIRST snapshot each worker by running a `jj` command from its workspace
> directory (jj only snapshots the current workspace, so other heads are stale until you do).
> Push your integration edits back to the workers with `jj absorb`, then run `jj log` to
> confirm nothing is left behind; use `jj squash --into <worker>` for hunks that don't
> absorb. Do not create bookmarks unless a worker is ready to push/PR. There are no Paseo MCP
> tools for any of this — use plain `jj`.
