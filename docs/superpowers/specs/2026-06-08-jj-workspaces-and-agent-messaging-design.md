# Design: jj workspaces + megamerge orchestration & agent-to-agent messaging

**Date:** 2026-06-08
**Status:** Approved (design); implementation plans to follow
**Author:** Claude (brainstormed with Yoav)

## 1. Summary

Two independent features, delivered on two jj bookmarks off `main`, designed to merge cleanly:

- **Feature A — jj workspaces + megamerge orchestration.** Add a Jujutsu (`jj`) workspace backend alongside Paseo's existing git-worktree support, so an agent can be spawned into its own jj workspace. The "megamerge orchestrator" use case (one agent working in a workspace whose working copy is a merge of N sub-agents' changes, coordinating those sub-agents) is driven by the orchestrator agent **in its own shell using plain `jj`** — it is not re-exposed as daemon/MCP surface. Paseo's job is the part only the daemon can do: spawning managed sub-agents, provisioning their jj workspaces (with `paseo.json` setup/ports/services), and jj-aware lifecycle/cleanup. The megamerge workflow itself is delivered as **documentation**.
- **Feature B — agent-to-agent messaging (extend the existing chat CLI).** Agents can *already* message harness-agnostically today via the `paseo chat` CLI (post/read/wait/rooms), correctly attributed through the daemon-injected `PASEO_AGENT_ID` env var, with the daemon handling `@mention` delivery. So this feature adds **no MCP tools** (same principle as Feature A). It fills the three real gaps for a peers/teams feel — **direct DMs**, a **cross-room inbox**, and **wait-for-me** — and adds **non-interrupting, next-turn delivery** so a message to a busy agent waits for its next turn instead of canceling its in-flight work.

The repository is initialized as a **colocated jj repo** (`jj git init --colocate`): jj and git coexist, all existing git tooling keeps working, and `.jj/` is git-excluded.

### Design principle that shaped this spec
**MCP surface is reserved for operations that require the daemon.** The orchestrator is itself a coding agent with a shell; `jj` is a CLI; and `paseo chat` is a CLI agents already have (attributed by `PASEO_AGENT_ID`). So neither the megamerge mechanics nor messaging warrant new MCP tools — wrapping CLI-accessible behavior in MCP is a second, narrower interface we'd have to maintain and version under the protocol back-compat contract, exactly the entropy CLAUDE.md tells us to avoid. We add daemon code only where the daemon is unavoidable: spawning + provisioning agents into jj workspaces (Feature A, via the existing `create_agent`), and non-interrupting cross-room delivery (Feature B, in the chat service).

## 2. Background: relevant existing architecture

Paseo is an npm-workspace monorepo. A daemon (`packages/server`) manages agent lifecycle, exposes a WebSocket API to clients (`packages/app`, `packages/cli`) and an MCP server to the agents it spawns. Persistence is file-based JSON under `$PASEO_HOME` with Zod schemas and atomic writes.

Key facts established before this design (with file anchors), so an implementer with no prior context can start:

### 2.1 Worktrees already exist (git only, today)
- `packages/server/src/utils/worktree.ts` — `createWorktree()` (line ~1170) shells out `git worktree add`. Exposes the `paseo.json` machinery: `readPaseoConfig`, `getWorktreeSetupCommands`, `getWorktreeTeardownCommands`, `getWorktreeTerminalSpecs`, `getScriptConfigs`, `runWorktreeSetupCommands`, `computeWorktreePath`, `getPaseoWorktreesRoot`, `deletePaseoWorktree`, `listPaseoWorktrees`, `resolveExistingWorktreeForSlug`, plus `WorktreeConfig`/`CreateWorktreeOptions`/`WorktreeSource` types.
- `packages/server/src/server/worktree-core.ts` — `createWorktreeCore(input, deps)` resolves intent (branch-off / checkout / checkout-github-pr) via `resolveWorktreeCreationIntent`, dedupes against `resolveExistingWorktreeForSlug`, then calls `createWorktree(...)`. Returns `{ worktree, intent, repoRoot, created }`.
- Worktrees live at `$PASEO_HOME/worktrees/{repo-hash}/{slug}/`; `slug` is a random mnemonic (`createNameId()` from `mnemonic-id`).
- `paseo.json` configures setup/teardown commands, scripts, long-running services with assigned ports + reverse-proxy URLs, terminals, and env vars (`$PASEO_SOURCE_CHECKOUT_PATH`, `$PASEO_WORKTREE_PATH`, `$PASEO_BRANCH_NAME`, `$PASEO_PORT`). Schema: `packages/protocol/src/paseo-config-schema.ts` (`PaseoConfigRawSchema`/`PaseoConfigSchema`, with `worktree: PaseoWorktreeConfigRawSchema.optional()`).
- CLI: `packages/cli/src/commands/worktree/` (`create`, `ls`, `archive`). Tests: `packages/cli/tests/14-worktree.test.ts`, `20-worktree-ls-paths.test.ts`.
- MCP tools: `create_worktree` (mcp-server.ts:2111), `list_worktrees` (2076), `archive_worktree` (2181).

### 2.2 Agent spawning & orchestration already exist
- Creation: `packages/server/src/server/agent/create-agent/create.ts` — `createAgentCommand()` (line ~143). For MCP-created agents, cwd resolves through `resolveChildAgentCwd()` (line ~377) and `resolveMcpCwd()` (line ~396); when `input.worktree` is set, `resolveMcpCwd` calls `createWorktreeCore` and sets `resolvedCwd = createdWorktree.worktree.worktreePath` (line ~455). The `create_agent` MCP input already has a `worktree?: { worktreeName?; baseBranch?; refName?; action?; githubPrNumber? }` shape (create.ts:104).
- `agent-manager.ts` — `createAgent()`, `registerSession()`; injects `PASEO_AGENT_ID` into the agent launch context (`buildLaunchContext`).
- Providers (Claude, Codex, Copilot, OpenCode, Pi) implement an `AgentClient` interface under `packages/server/src/server/agent/providers/`; the manager is provider-agnostic.
- Agent record schema: `packages/server/src/server/agent/agent-storage.ts` (~lines 35–66). Persisted at `$PASEO_HOME/agents/{sanitized-cwd}/{agentId}.json`. Notable fields: `id`, `provider`, `cwd` (set once, never re-resolved), `labels: Record<string,string>`, `config`, `runtimeInfo`, `persistence`, `archivedAt`.
- **Parent/child** is label-based: `PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id"` (`packages/protocol/src/agent-labels.ts`). Set automatically by the agent-scoped `create_agent` MCP tool unless `detached: true`. Archiving a parent cascade-archives children.
- Agents already drive other agents via MCP: `create_agent`, `send_agent_prompt`, `wait_for_agent`, `cancel_agent`, `get_agent_status`, `list_agents`, etc.

### 2.3 MCP server
- `packages/server/src/server/agent/mcp-server.ts` — `createAgentMcpServer()` (~line 493). Tools registered via a `registerTool(name, { title, description, inputSchema, outputSchema }, handler)` wrapper (~line 514). Handlers return `{ content: [], structuredContent: <json> }`. `callerAgentId` is available in scope (~line 500).
- Transport is HTTP/SSE served at `/mcp/agents?callerAgentId={agentId}`.
- **MCP tool names are snake_case**. The dotted `domain.provider.op.request/response` convention in `docs/rpc-namespacing.md` is for **WebSocket RPCs**.

### 2.4 Chat / messaging already exists — fully, including the CLI
- Service: `packages/server/src/server/chat/chat-service.ts` — `FileBackedChatService`, persisted at `$PASEO_HOME/chat/rooms.json`. Methods: `createRoom`, `listRooms`, `inspectRoom`, `deleteRoom`, `dispatchMessage` (post), `readMessages({room, limit?, since?, authorAgentId?})`, `waitForMessages({room, afterMessageId?, timeoutMs?})`, `listRoomPosterAgentIds`. Messages carry `authorAgentId`, `mentionAgentIds` (parsed from `@name`), `replyToMessageId`. The in-memory `Waiter` mechanism + `notifyWaiters`/`selectMessagesAfter` already supports blocking waits per room.
- Mentions/delivery: `packages/server/src/server/chat/chat-mentions.ts` — `prepareChatMentionFanout` + `notifyChatMentions` (fanout cap `CHAT_MENTION_FANOUT_LIMIT = 25`, `@everyone` support); calls a `sendAgentMessage(agentId, text)` callback.
- Delivery into a running agent: `packages/server/src/server/agent/agent-prompt.ts` — `formatSystemNotificationPrompt()` wraps a body in `<paseo-system>…</paseo-system>`; `sendPromptToAgent()` orchestrates unarchive→load→mode→`startAgentRun()`. **`sendPromptToAgent` hardcodes `replaceRunning: true`** (line 208-211); `startAgentRun` → `replaceAgentRun` **interrupts the recipient's in-flight turn** (comment at lines 38-48). `setupFinishNotification` (lines 255-331) shows the canonical lifecycle-subscription idle-detection pattern.
- WebSocket RPC: `packages/protocol/src/chat/rpc-schemas.ts`, types in `packages/protocol/src/chat/types.ts`.
- **CLI: `paseo chat`** — `packages/cli/src/commands/chat/` with `create`, `ls`, `inspect`, `delete`, `post <room> <msg> [--reply-to]`, `read <room> [--limit|--since|--agent(author)]`, `wait <room> [--timeout]`. Author resolved by `resolveChatAuthorAgentId()` reading `process.env.PASEO_AGENT_ID` (falling back to `"manual"`) — `packages/cli/src/commands/chat/shared.ts:125`.
- **Gap:** everything is single-room scoped; there is no DM addressing, no cross-room "messages for me" inbox, and no wait-for-me. There are **no chat MCP tools** (none needed).

## 3. Decisions (with rationale)

1. **jj backend alongside git, selected per-repo by detection.** A repo with `.jj/` (native or git-colocated) uses jj workspaces; pure-git repos keep using git worktrees. Overridable via `paseo.json`. Rationale: Paseo runs against arbitrary user repos, most git-only; replacing worktrees wholesale would break them. Back-compat is preserved and no migration is forced.

2. **Megamerge is a documented shell workflow driven by the orchestrator agent — not daemon/MCP surface, and not auto-watched.** The merge mechanics are pure `jj` (`jj new childA@ childB@ …`, `jj absorb`, `jj squash --into`, `jj log`, `jj workspace list`). Rationale, informed by the jj agent-orchestration ecosystem:
   - **jj-navi** (`github.com/eersnington/jj-navi`) documents the **stale-snapshot problem**: jj snapshots only the *current* workspace when a command runs, so every *other* workspace shows outdated heads. The fix is to snapshot each workspace before reading its head. This makes **auto-watch** (re-merge on a filesystem event) actively wrong — it would merge stale heads — and makes refresh a deliberate, ordered procedure captured in docs, not a daemon watcher.
   - **jjw** (`aran.dev/posts/introducing-jjw-jj-workspace-manager`) is built "to run multiple coding agents in parallel without them trampling each other's working copies, local state, or setup," with per-workspace lifecycle hooks (ports, `.env`, temp DBs). That's the part worth productizing — and it maps onto Paseo's existing `paseo.json` setup/services, which we reuse rather than reinvent.
   - Both treat "forget workspace" and "delete directory" as two separate cleanup steps that must both happen — reflected in §4.4.

3. **Messaging extends the existing chat CLI — no new MCP, non-interrupting delivery.** Agents already send/read/wait via `paseo chat` (attributed by `PASEO_AGENT_ID`); the daemon already delivers `@mentions` by injecting a `<paseo-system>` prompt. By the same principle as Feature A we don't wrap this in MCP. We add DM addressing, a cross-room inbox, and wait-for-me to the chat service + CLI, and change addressed-message delivery from the current *interrupt* behavior to a **deferred next-turn** default (see §5.3).

## 4. Feature A — jj workspaces + megamerge orchestration

### 4.1 Workspace backend abstraction
Introduce a `WorkspaceBackend` interface that wraps only the VCS-specific operations, keeping the surrounding orchestration (paseo.json setup, port allocation, services, terminals, agent attachment) shared and unchanged:

```
interface WorkspaceBackend {
  kind: "git" | "jj";
  create(opts): Promise<{ path: string; ref: string; workspaceName?: string }>;
  list(): Promise<WorkspaceInfo[]>;
  remove(args: { name: string; path: string }): Promise<void>;
}
```

- `GitWorktreeBackend` = today's `createWorktreeCore`/`createWorktree` behavior refactored behind the interface (no behavior change for git repos).
- `JjWorkspaceBackend` = new: `jj workspace add --name <name> <path>` (with `--revision <base>`), `jj workspace list`, `jj workspace forget <name>` + directory removal.
- **Selection:** detect `.jj/` at the repo root → jj; else git. `paseo.json` may set `workspaceBackend: "jj" | "git" | "auto"` (default `auto`).
- Layout mirrors worktrees: reuse `computeWorktreePath`/`getPaseoWorktreesRoot` so jj workspaces land under `$PASEO_HOME/worktrees/{repo-hash}/{slug}/` too (one root, both backends).
- No jj merge/snapshot helpers belong on this interface — those are the orchestrator's shell concern.

`worktree-core.ts` is refactored so `createWorktreeCore` selects the backend for the VCS step while reusing intent resolution, slug dedupe, and the setup pipeline.

### 4.2 Spawning agents into jj workspaces
- Extend the `create_agent` `worktree` option (and `resolveMcpCwd`) so that when the repo backend is jj, the request provisions a jj workspace instead of a git worktree.
- **`base` accepts any jj revset** (default `trunk()`). jj is revset-native, so instead of restricting to a branch name the jj path passes the resolved base straight to `jj workspace add --revision <revset>`. (The git path keeps using branch names.)
- Each sub-agent gets its own jj workspace whose `@` is a fresh change off `base`. The agent's `cwd` is the workspace path. **agent ↔ workspace is 1:1**; **workspace ↔ change (`@`) is 1:1**.
- **Deterministic naming is the glue.** The workspace gets a stable `--name`; `create_agent`'s structured output returns `{ workspaceName, path, ref }`. jj exposes another workspace's working-copy commit as the revset `"<workspaceName>@"`, so the orchestrator builds the merge with `jj new childA@ childB@ …` using just the returned names.
- **Bookmarks (jj "branches") are optional — 0..1 per workspace.** The megamerge references children by `"<name>@"`, so no bookmark is required; the jj backend does **not** auto-create one. A bookmark is created only when a child's work is ready to push/PR (the orchestrator does that in its shell).
- Parent/child uses the existing `PARENT_AGENT_ID_LABEL`. The workspace name is also stored as the `paseo.jj-workspace` label for discoverability in `list_agents`.

#### 4.2.1 Two creation paths (and why no merge flags on `create_agent`)
`jj workspace add -r` already accepts multiple parents — verbatim from `--help`: *"the working-copy commit will be created with all these revisions as parents, i.e. as if you had run `jj new r1 r2 r3 …`"*. So a **merge** workspace is just multiple `-r`, a **feature** workspace is one. We keep that expressiveness in the agent's shell, not on `create_agent`:
- **Convenience path** — `create_agent` with the `worktree`/`workspace` option provisions a single-base feature workspace in one daemon call. The common case.
- **Bring-your-own path** — the agent creates any topology in its shell (`jj workspace add -r a@ -r b@ <path>`), then spawns a *managed* agent into it by calling `create_agent` with `cwd: <path>` and **no** worktree option (`resolveMcpCwd` returns the cwd untouched). Full `jj` flag access without re-exposing `jj new`/`jj workspace add` through MCP.
- **Caveat:** a child agent's ability to set an arbitrary `cwd` is gated by the parent's `allowCustomCwd`/`lockedCwd` policy (`resolveChildAgentCwd`). An orchestrator using the bring-your-own path must run children with `allowCustomCwd` enabled; otherwise it uses the convenience path.

### 4.3 The megamerge workflow (orchestrator shell + docs, no new code)
Delivered as documentation seeded into the orchestrator's context. The canonical loop:
1. Spawn N sub-agents via `create_agent` (each lands in its own jj workspace); capture each `workspaceName`.
2. Build the megamerge in the orchestrator's own workspace: `jj new childA@ childB@ … childN@` (+ a working commit on top). (Alternatively, create a dedicated merge workspace in one step with `jj workspace add -r childA@ -r childB@ … <path>`, then spawn a managed agent into it via the bring-your-own-cwd path in §4.2.1.)
3. When children advance: **snapshot each child workspace first** (the stale-snapshot footgun — run `jj` from each workspace dir), then rebuild the merge from the current `name@` heads.
4. Push the orchestrator's own integration edits back down with `jj absorb` (fallback `jj squash --into <child>` when a hunk is ambiguous), and check the result for hunks that didn't absorb cleanly.

This lives in `docs/jj-workspaces.md` and is referenced from the orchestrator's seeded prompt. jj remains the single source of truth for the merge — Paseo stores no separate megamerge state.

### 4.4 Lifecycle & cleanup
- Archiving a jj-workspace agent performs **both** `jj workspace forget <name>` **and** directory removal (and `paseo.json` teardown), via the archive path generalized to the backend.
- Existing cascade-archive forgets all child workspaces when the orchestrator is archived.

### 4.5 Scope guard (MVP for branch A)
- In scope: backend abstraction + `JjWorkspaceBackend`, jj-aware `create_agent` provisioning (deterministic naming + returned refs), jj-aware archive/cleanup, `paseo.json` `workspaceBackend` option, server tests, and `docs/jj-workspaces.md`.
- Deferred (detection-safe, follow-on): jj-specific CLI polish, app-UI affordances. Existing git CLI/UI paths must keep working untouched.
- **Footgun helper:** document the snapshot-before-refresh procedure now; add a thin convenience (jj `alias`, or a small `paseo` CLI subcommand) only if agents fumble it. No MCP tool either way.
- Docs: also update `docs/architecture.md` and `docs/agent-lifecycle.md`.

## 5. Feature B — agent-to-agent messaging (extend the chat CLI + service)

No new MCP tools. Build on the existing chat stack. Agents are attributed by `PASEO_AGENT_ID`.

### 5.1 What exists vs. the gaps
Every `paseo chat` command is single-room scoped (see §2.4). Delivery to a mentioned agent already works. Missing for a peers/teams feel:
- **DM addressing** — no `paseo chat dm <agent>`; you must create + share a room name and `@mention` inside it.
- **Cross-room inbox** — `read --agent` is *from*-X; nothing answers "messages addressed to *me*, across all rooms"; no unread state.
- **Wait-for-me** — `wait <room>` is one room and wakes on unrelated traffic; can't block on "anything addressed to me."

### 5.2 Additions
Service (`FileBackedChatService`):
- `resolveDmRoom(agentA, agentB)` — deterministic, auto-created room named `dm:<sorted-ids>`. `dm` becomes sugar over post + mention.
- `listInbox({ agentId, unreadOnly?, since?, limit? })` — cross-room messages where `mentionAgentIds` includes `agentId` (and messages in the agent's DM rooms), newest-relevant ordering.
- `waitForInbox({ agentId, afterCursor?, timeoutMs })` — generalizes the per-room `Waiter` machinery to an "addressed-to-me" predicate across rooms.
- Optional per-agent read cursor persisted in `rooms.json` for stateful `--unread` (else rely on caller `since`).

CLI (`packages/cli/src/commands/chat/`):
- `paseo chat dm <agent-id-or-name> <message>` — post to the DM room with the recipient mentioned.
- `paseo chat inbox [--unread] [--limit] [--since]` — messages addressed to me, across rooms.
- `paseo chat inbox --wait [--timeout]` — block until something is addressed to me.

WebSocket RPC (`packages/protocol/src/chat/rpc-schemas.ts`): add inbox read/wait + DM resolution following the dotted `*.request`/`*.response` convention, so the CLI (and later the app) can call them. Back-compat: additive only, new fields `.optional()`.

### 5.3 Delivery semantics — non-interrupting, next-turn default
Current behavior is a footgun: `notifyChatMentions` → `sendPromptToAgent` (hardcodes `replaceRunning: true`) → `replaceAgentRun`, which **interrupts the recipient's in-flight turn** (`agent-prompt.ts:38-48,208-211`). For peer messaging that means a teammate's message cancels your current work. Introduce delivery modes for any agent-addressed message (DM or mention):
- **`deferred` (DEFAULT) — never interrupt, deliver at next turn.** Recipient idle → inject the nudge now (becomes its next turn). Recipient running → register a one-shot lifecycle watcher and inject on the next `idle` transition (reuse the idle-detection pattern in `setupFinishNotification`). Multiple messages while busy coalesce into a single nudge ("You have N new messages — run `paseo chat inbox`"). Closed/archived → no injection; stays in the inbox to be pulled.
- **`interrupt` (opt-in, `--interrupt`)** — current behavior; inject now via `replaceRunning` even mid-turn. For urgent "stop what you're doing."
- **`silent` / pull-only (opt-in, `--no-notify`)** — write to inbox, no injection; recipient sees it only when it runs `paseo chat inbox`.

The nudge points at `paseo chat inbox`, keeping the inbox the single source of truth and making coalescing clean. **This deferred default also replaces the existing interrupting `@mention` delivery** — an intentional improvement (flagged for review); `--interrupt` preserves the old behavior. Implementation lives in a new `packages/server/src/server/chat/deferred-delivery.ts` module so edits to `sendPromptToAgent`/`agent-prompt.ts` stay minimal (keeps branch merge-clean).

### 5.4 Reused infrastructure
- Persistence: existing `$PASEO_HOME/chat/rooms.json` via `FileBackedChatService` (+ optional read-cursor field).
- Delivery: existing `formatSystemNotificationPrompt()` + `sendPromptToAgent()`; new deferred coordinator wraps the busy-agent case.
- Observability: DMs/inbox messages appear in the human chat UI for free.

### 5.5 Scope guard (MVP for branch B)
- In scope: `resolveDmRoom`/`listInbox`/`waitForInbox` + deferred-delivery coordinator, the three CLI commands, the inbox RPCs, server + CLI tests, `docs/agent-messaging.md`, and seeding guidance.
- No protocol-breaking changes: additive, optional-with-default (protocol back-compat contract).
- No new MCP tools; no standalone mailbox.

## 6. Delivery & branching

- `jj git init --colocate` already done; `.jj/` git-excluded; `main` bookmark intact. Note: this repo has `snapshot.auto-track = "none()"`, so newly created files must be `jj file track`-ed explicitly.
- This design doc is committed first (shared base).
- Two bookmarks off the design-doc change:
  - `feat/jj-workspaces` — Feature A (touches `worktree.ts`, `worktree-core.ts`, `create-agent/create.ts`, the `create_agent` MCP tool, `paseo-config-schema.ts`, docs).
  - `feat/agent-messaging` — Feature B (touches `chat-service.ts`, `chat/rpc-schemas.ts`, new `chat/deferred-delivery.ts`, the chat-mention wiring, `packages/cli/src/commands/chat/*`, docs).
- **Merge-cleanliness:** the two branches touch disjoint files. Feature A lives in `worktree*.ts` / `create-agent` / the `create_agent` MCP tool / config schema; Feature B lives in `chat/*` / `cli/commands/chat`. The only shared-adjacent file is `agent-prompt.ts` — Feature B keeps the deferred-delivery logic in a new `chat/deferred-delivery.ts` module and makes at most a minimal edit there, while Feature A does not touch it. No shared MCP-tool file edits.
- Final step: a merge commit combining both bookmarks; verify typecheck/lint/targeted tests on the merge.

## 7. Risks & gotchas

- **Stale snapshots.** The orchestrator must snapshot each child workspace before reading its `name@` head or rebuilding the merge. Documented as a required step in the megamerge workflow (§4.3).
- **Colocated drift.** jj and git share the working copy; jj auto-imports/exports git refs. Keep `.jj/` git-excluded; don't run destructive git ref surgery on jj-managed bookmarks.
- **`jj absorb` ambiguity.** A hunk that doesn't map cleanly won't absorb; the workflow tells the orchestrator to check the result and fall back to explicit `jj squash --into <child>`.
- **Conflicts in the merge.** jj represents conflicts in the working copy without blocking; the orchestrator inspects via `jj status`/`jj log` and resolves in-place.
- **Deferred-delivery lifecycle leaks.** One-shot watchers must unsubscribe on fire/close (mirror `setupFinishNotification`'s `fired`/`unsubscribe` guards) so they don't accumulate.
- **Protocol back-compat.** Per CLAUDE.md, new fields (chat inbox fields, `create_agent` workspace option) are optional-with-default; no narrowing/removal. Any new daemon capability the client depends on is gated via `server_info.features.*` with a `COMPAT(...)` comment.

## 8. Testing

- Per CLAUDE.md: run only the specific changed test file (`npx vitest run <file> --bail=1`), never the full suite locally; push to CI for broad verification.
- Feature A: server tests against a temporary real jj repo (real-dependency over mocks, per `docs/testing.md`) covering: backend `create`/`list`/`remove`; `create_agent` provisioning a jj workspace with `paseo.json` setup and returning a referenceable `workspaceName`; that `"<name>@"` resolves to the child's head from the orchestrator workspace after a snapshot; archive cleanup performing both `jj workspace forget` and directory removal. One end-to-end smoke test follows the documented megamerge workflow to guard the naming/ref contract.
- Feature B: chat-service tests for `resolveDmRoom`, `listInbox` (cross-room mentions-of-me), `waitForInbox`, and the deferred-delivery coordinator (busy recipient → injected only on next idle; idle recipient → injected now; coalesced nudge); CLI tests for `dm`/`inbox`/`inbox --wait`.

## 9. Out of scope

- Megamerge MCP tools (`create_megamerge`/`refresh_megamerge`/`absorb_megamerge`/`list_megamerge`) — the orchestrator uses plain `jj` in its shell.
- Any Paseo-side megamerge/merge-parent state store — jj is the source of truth.
- Auto-watch / event-driven megamerge refresh.
- Messaging MCP tools — agents already message via the `paseo chat` CLI.
- A standalone mailbox system separate from chat.
- Replacing git worktrees for pure-git repos.
- jj CLI/app-UI polish (deferred follow-on).
