# Agent-to-Agent Messaging (Extend Chat) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give agents a peers/teams messaging experience by extending the existing `paseo chat` stack with direct DMs, a cross-room inbox, and wait-for-me — plus non-interrupting "next turn" delivery so a message to a busy agent waits for its next turn instead of canceling its work. **No new MCP tools.**

**Architecture:** The chat backend (`FileBackedChatService`), mention delivery (`notifyChatMentions`), WebSocket RPC, and the `paseo chat` CLI already exist and agents already use them (attributed by the daemon-injected `PASEO_AGENT_ID`). This feature adds three service methods (`resolveDmRoom`, `listInbox`, `waitForInbox`), a daemon-scoped deferred-delivery coordinator, two inbox RPCs + a DM RPC, three CLI commands (`dm`, `inbox`, `inbox --wait`), and switches addressed-message delivery from interrupt to a deferred next-turn default.

**Tech Stack:** TypeScript (strict), Node, Vitest, Zod, WebSocket JSON-RPC, Commander (CLI).

**Spec:** `docs/superpowers/specs/2026-06-08-jj-workspaces-and-agent-messaging-design.md` (Feature B = §5). Read it first.

**Branch:** `feat/agent-messaging` off the design-doc change.

---

## Repo-specific conventions (read before starting)

- **VCS is colocated jj**, `snapshot.auto-track = "none()"` → `jj file track <path>` every new file before `jj commit -m "<msg>"`.
- **Never restart the daemon on port 6767.**
- **Run only the single changed test file:** `npx vitest run <file> --bail=1`.
- **After every task:** `npm run typecheck`, `npm run lint -- <files>`, `npm run format` before commit. Build protocol with `npm run build:client` when you change `packages/protocol`.
- Style: `function` decls, `interface` over `type`, object params >1 arg, double quotes, infer from Zod, typed errors, no `any`.
- **Protocol back-compat (CLAUDE.md):** new fields `.optional()` (+ default), never narrow/remove. The chat domain uses the `chat/<op>` + `chat/<op>/response` RPC convention — **match it** for the new RPCs (the chat domain predates dotted namespacing; staying consistent within the domain beats mixing styles).

## Key existing anchors (verified)

- `packages/server/src/server/chat/chat-service.ts` — `FileBackedChatService`. `ChatStorePayloadSchema = { rooms, messages }` (line 16). In-memory `rooms`, `messagesByRoomId`, `waitersByRoomId`. `dispatchMessage` (line 184) parses `mentionAgentIds` and calls `notifyWaiters`. `readMessages`/`waitForMessages` are per-room. Helpers: `findRoomByName`, `resolveRoom`, `normalizeLimit`, `selectMessagesAfter`, `toRoomDetail`, `enqueuePersist`.
- `packages/server/src/server/chat/chat-mentions.ts` — `notifyChatMentions({ ..., sendAgentMessage })`.
- `packages/server/src/server/agent/agent-prompt.ts` — `formatSystemNotificationPrompt`, `sendPromptToAgent` (hardcodes `replaceRunning: true` → interrupts), `setupFinishNotification` (idle-detection subscribe pattern).
- `packages/server/src/server/session.ts:8773-8810` — where `prepareChatMentionFanout` + `notifyChatMentions` are called and `sendAgentMessage` is wired. **Delivery hook point.**
- `packages/protocol/src/chat/rpc-schemas.ts` — request/response schemas (`chat/post`, `chat/read`, `chat/wait`, …).
- `packages/client/src/daemon-client.ts:4006-4071` — `listChatRooms`, `postChatMessage`, `readChatMessages`, `waitForChatMessages`.
- `packages/cli/src/commands/chat/` — `index.ts` (command registration), `post.ts`, `read.ts`, `wait.ts`, `shared.ts` (`resolveChatAuthorAgentId()` reads `PASEO_AGENT_ID`, `connectChatClient`, `parseTimeoutMs`, `parseSinceValue`).

## File structure

| File | Responsibility | New/Modify |
| --- | --- | --- |
| `packages/server/src/server/chat/chat-service.ts` | `resolveDmRoom`, `listInbox`, `waitForInbox`, read cursor, DM helpers | Modify |
| `packages/server/src/server/chat/chat-service.test.ts` | service tests | Modify/New |
| `packages/server/src/server/chat/dm-room.ts` | `dmRoomName`/`isDmRoomMember`/`isAddressedTo` pure helpers | **New** |
| `packages/server/src/server/chat/deferred-delivery.ts` | daemon-scoped non-interrupting delivery coordinator | **New** |
| `packages/server/src/server/chat/deferred-delivery.test.ts` | coordinator tests | **New** |
| `packages/protocol/src/chat/rpc-schemas.ts` | `chat/inbox/read`, `chat/inbox/wait`, `chat/dm` schemas | Modify |
| `packages/server/src/server/session.ts` | inbox/dm RPC handlers + deferred delivery wiring | Modify |
| `packages/server/src/server/bootstrap.ts` | construct the coordinator (daemon-scoped) | Modify |
| `packages/client/src/daemon-client.ts` | `readChatInbox`, `waitForChatInbox`, `postChatDm` | Modify |
| `packages/cli/src/commands/chat/{dm,inbox}.ts`, `index.ts` | new CLI commands | New/Modify |
| `docs/agent-messaging.md` | model + workflow + seeding | **New** |

---

## Task 1: DM-room + addressing helpers

**Files:**
- Create: `packages/server/src/server/chat/dm-room.ts`
- Test: `packages/server/src/server/chat/dm-room.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// packages/server/src/server/chat/dm-room.test.ts
import { describe, expect, it } from "vitest";
import { dmRoomName, isDmRoomName, dmParticipants } from "./dm-room.js";

describe("dm-room helpers", () => {
  it("derives a deterministic, order-independent room name", () => {
    expect(dmRoomName("bravo", "alpha")).toBe("dm:alpha+bravo");
    expect(dmRoomName("alpha", "bravo")).toBe(dmRoomName("bravo", "alpha"));
  });
  it("recognizes dm room names and extracts participants", () => {
    expect(isDmRoomName("dm:alpha+bravo")).toBe(true);
    expect(isDmRoomName("general")).toBe(false);
    expect(dmParticipants("dm:alpha+bravo")).toEqual(["alpha", "bravo"]);
    expect(dmParticipants("general")).toEqual([]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd packages/server && npx vitest run src/server/chat/dm-room.test.ts --bail=1`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
// packages/server/src/server/chat/dm-room.ts
import type { ChatMessage } from "@getpaseo/protocol/chat/types";

const DM_PREFIX = "dm:";

export function dmRoomName(agentA: string, agentB: string): string {
  return `${DM_PREFIX}${[agentA.trim(), agentB.trim()].sort().join("+")}`;
}

export function isDmRoomName(name: string): boolean {
  return name.startsWith(DM_PREFIX) && name.length > DM_PREFIX.length;
}

export function dmParticipants(name: string): string[] {
  if (!isDmRoomName(name)) {
    return [];
  }
  return name.slice(DM_PREFIX.length).split("+").filter(Boolean);
}

/** A message is "addressed to" an agent if it @mentions them or it's in their DM room. */
export function isAddressedTo(message: ChatMessage, roomName: string, agentId: string): boolean {
  if (message.authorAgentId === agentId) {
    return false;
  }
  if (message.mentionAgentIds.includes(agentId)) {
    return true;
  }
  return isDmRoomName(roomName) && dmParticipants(roomName).includes(agentId);
}
```

- [ ] **Step 4: Run to verify it passes** — `npx vitest run src/server/chat/dm-room.test.ts --bail=1` → PASS.

- [ ] **Step 5: Commit**

```bash
npm run typecheck
npm run lint -- packages/server/src/server/chat/dm-room.ts packages/server/src/server/chat/dm-room.test.ts
npm run format
jj file track packages/server/src/server/chat/dm-room.ts packages/server/src/server/chat/dm-room.test.ts
jj commit -m "feat(chat): add DM room + addressing helpers"
```

---

## Task 2: `resolveDmRoom` on the chat service

**Files:**
- Modify: `packages/server/src/server/chat/chat-service.ts`
- Test: `packages/server/src/server/chat/chat-service.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// chat-service.test.ts (add)
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileBackedChatService } from "./chat-service.js";

function makeService(home: string) {
  return new FileBackedChatService({ paseoHome: home, logger: pino({ level: "silent" }) });
}

describe("resolveDmRoom", () => {
  let home: string;
  beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-chat-")); });
  afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

  it("creates a canonical DM room once and returns it for either order", async () => {
    const svc = makeService(home);
    const a = await svc.resolveDmRoom("alpha", "bravo");
    const b = await svc.resolveDmRoom("bravo", "alpha");
    expect(a.id).toBe(b.id);
    expect(a.name).toBe("dm:alpha+bravo");
    expect((await svc.listRooms()).filter((r) => r.name === "dm:alpha+bravo")).toHaveLength(1);
  });
});
```

- [ ] **Step 2: Run to verify it fails** — `npx vitest run src/server/chat/chat-service.test.ts -t resolveDmRoom --bail=1` → FAIL.

- [ ] **Step 3: Implement** — add to `FileBackedChatService` (import the helper):

```ts
// top of file
import { dmRoomName } from "./dm-room.js";

// method
async resolveDmRoom(agentA: string, agentB: string): Promise<ChatRoomDetail> {
  await this.load();
  const name = dmRoomName(agentA, agentB);
  const existing = this.findRoomByName(name);
  if (existing) {
    return this.toRoomDetail(existing);
  }
  return this.createRoom({ name, purpose: "Direct messages" });
}
```

- [ ] **Step 4: Run to verify it passes** → PASS.

- [ ] **Step 5: Commit**

```bash
npm run typecheck && npm run lint -- packages/server/src/server/chat/chat-service.ts && npm run format
jj file track packages/server/src/server/chat/chat-service.test.ts
jj commit -m "feat(chat): resolveDmRoom (get-or-create canonical DM room)"
```

---

## Task 3: `listInbox` — cross-room "messages for me"

**Files:**
- Modify: `packages/server/src/server/chat/chat-service.ts`
- Test: `chat-service.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
describe("listInbox", () => {
  let home: string;
  beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-chat-")); });
  afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

  it("returns only messages addressed to me, across rooms, excluding my own", async () => {
    const svc = makeService(home);
    await svc.createRoom({ name: "general" });
    await svc.createRoom({ name: "random" });
    await svc.dispatchMessage({ room: "general", authorAgentId: "alpha", body: "hey @bravo look here" });
    await svc.dispatchMessage({ room: "random", authorAgentId: "carol", body: "@bravo and again" });
    await svc.dispatchMessage({ room: "general", authorAgentId: "alpha", body: "no mention here" });
    await svc.dispatchMessage({ room: "general", authorAgentId: "bravo", body: "@bravo self mention ignored" });
    const dm = await svc.resolveDmRoom("alpha", "bravo");
    await svc.dispatchMessage({ room: dm.id, authorAgentId: "alpha", body: "private hello" });

    const inbox = await svc.listInbox({ agentId: "bravo" });
    const bodies = inbox.map((m) => m.body);
    expect(bodies).toEqual(["hey @bravo look here", "@bravo and again", "private hello"]);
  });

  it("filters by since", async () => {
    const svc = makeService(home);
    await svc.createRoom({ name: "general" });
    await svc.dispatchMessage({ room: "general", authorAgentId: "alpha", body: "@bravo first" });
    const mark = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    await svc.dispatchMessage({ room: "general", authorAgentId: "alpha", body: "@bravo second" });
    const inbox = await svc.listInbox({ agentId: "bravo", since: mark });
    expect(inbox.map((m) => m.body)).toEqual(["@bravo second"]);
  });
});
```

- [ ] **Step 2: Run to verify it fails** → FAIL.

- [ ] **Step 3: Implement** — add to the service (import `isAddressedTo`):

```ts
import { isAddressedTo } from "./dm-room.js";

async listInbox(input: {
  agentId: string;
  since?: string;
  limit?: number;
  unreadOnly?: boolean;
}): Promise<ChatMessage[]> {
  await this.load();
  const agentId = input.agentId.trim();
  const since = trimToNull(input.since);
  const cursor = input.unreadOnly ? (this.readCursors.get(agentId) ?? null) : null;
  const matched: ChatMessage[] = [];
  for (const [roomId, messages] of this.messagesByRoomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      continue;
    }
    for (const message of messages) {
      if (!isAddressedTo(message, room.name, agentId)) {
        continue;
      }
      if (since && message.createdAt < since) {
        continue;
      }
      if (cursor && message.createdAt <= cursor) {
        continue;
      }
      matched.push(message);
    }
  }
  matched.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const limit = this.normalizeLimit(input.limit);
  return limit === 0 || matched.length <= limit ? matched : matched.slice(matched.length - limit);
}
```

Add the cursor field to the class (used here and in Task 5): `private readonly readCursors = new Map<string, string>();` Persistence wiring for `readCursors` is Task 5; for now it's an empty in-memory map so `unreadOnly` simply returns everything until cursors are written.

- [ ] **Step 4: Run to verify it passes** → PASS.

- [ ] **Step 5: Commit**

```bash
npm run typecheck && npm run lint -- packages/server/src/server/chat/chat-service.ts && npm run format
jj commit -m "feat(chat): listInbox (cross-room messages addressed to me)"
```

---

## Task 4: `waitForInbox` — block until something is addressed to me

**Files:**
- Modify: `packages/server/src/server/chat/chat-service.ts`
- Test: `chat-service.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
describe("waitForInbox", () => {
  let home: string;
  beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-chat-")); });
  afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

  it("resolves when a new addressed message arrives", async () => {
    const svc = makeService(home);
    await svc.createRoom({ name: "general" });
    const pending = svc.waitForInbox({ agentId: "bravo", timeoutMs: 1000 });
    await new Promise((r) => setTimeout(r, 10));
    await svc.dispatchMessage({ room: "general", authorAgentId: "alpha", body: "@bravo ping" });
    const got = await pending;
    expect(got.map((m) => m.body)).toEqual(["@bravo ping"]);
  });

  it("returns [] on timeout when nothing is addressed to me", async () => {
    const svc = makeService(home);
    await svc.createRoom({ name: "general" });
    const got = await svc.waitForInbox({ agentId: "bravo", timeoutMs: 30 });
    expect(got).toEqual([]);
  });
});
```

- [ ] **Step 2: Run to verify it fails** → FAIL.

- [ ] **Step 3: Implement** — add an inbox-waiter set parallel to the existing per-room waiters, and notify it from `dispatchMessage`.

```ts
// near the existing Waiter interface
interface InboxWaiter {
  agentId: string;
  afterCursor: string | null;
  resolve: (messages: ChatMessage[]) => void;
  timeout: ReturnType<typeof setTimeout> | null;
}
// field on the class:
private readonly inboxWaiters = new Set<InboxWaiter>();

async waitForInbox(input: {
  agentId: string;
  afterCursor?: string;
  timeoutMs?: number;
}): Promise<ChatMessage[]> {
  await this.load();
  const agentId = input.agentId.trim();
  const afterCursor = trimToNull(input.afterCursor);
  const timeoutMs = Math.max(0, Math.floor(input.timeoutMs ?? 0));

  const existing = await this.listInbox({ agentId, since: afterCursor ?? undefined });
  const fresh = afterCursor ? existing.filter((m) => m.createdAt > afterCursor) : existing;
  if (fresh.length > 0) {
    return fresh;
  }

  return new Promise<ChatMessage[]>((resolve) => {
    const waiter: InboxWaiter = {
      agentId,
      afterCursor,
      resolve: (messages) => {
        if (waiter.timeout) { clearTimeout(waiter.timeout); waiter.timeout = null; }
        this.inboxWaiters.delete(waiter);
        resolve(messages);
      },
      timeout: null,
    };
    if (timeoutMs > 0) {
      waiter.timeout = setTimeout(() => waiter.resolve([]), timeoutMs);
    }
    this.inboxWaiters.add(waiter);
  });
}

private notifyInboxWaiters(message: ChatMessage): void {
  if (this.inboxWaiters.size === 0) {
    return;
  }
  const room = this.rooms.get(message.roomId);
  if (!room) {
    return;
  }
  for (const waiter of Array.from(this.inboxWaiters)) {
    if (!isAddressedTo(message, room.name, waiter.agentId)) {
      continue;
    }
    if (waiter.afterCursor && message.createdAt <= waiter.afterCursor) {
      continue;
    }
    waiter.resolve([message]);
  }
}
```

In `dispatchMessage`, after the existing `this.notifyWaiters(room.id);` (line ~229) add `this.notifyInboxWaiters(message);`.

- [ ] **Step 4: Run to verify it passes** → PASS.

- [ ] **Step 5: Commit**

```bash
npm run typecheck && npm run lint -- packages/server/src/server/chat/chat-service.ts && npm run format
jj commit -m "feat(chat): waitForInbox (block until a message is addressed to me)"
```

---

## Task 5: Persist per-agent read cursor for `--unread`

**Files:**
- Modify: `packages/server/src/server/chat/chat-service.ts`
- Test: `chat-service.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
describe("read cursor", () => {
  let home: string;
  beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-chat-")); });
  afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

  it("markInboxRead advances; unreadOnly hides already-read messages", async () => {
    const svc = makeService(home);
    await svc.createRoom({ name: "general" });
    await svc.dispatchMessage({ room: "general", authorAgentId: "alpha", body: "@bravo one" });
    const all = await svc.listInbox({ agentId: "bravo" });
    await svc.markInboxRead({ agentId: "bravo", cursor: all[all.length - 1].createdAt });
    await svc.dispatchMessage({ room: "general", authorAgentId: "alpha", body: "@bravo two" });
    const unread = await svc.listInbox({ agentId: "bravo", unreadOnly: true });
    expect(unread.map((m) => m.body)).toEqual(["@bravo two"]);
  });

  it("persists cursors across reloads", async () => {
    const svc = makeService(home);
    await svc.createRoom({ name: "general" });
    await svc.dispatchMessage({ room: "general", authorAgentId: "alpha", body: "@bravo one" });
    const all = await svc.listInbox({ agentId: "bravo" });
    await svc.markInboxRead({ agentId: "bravo", cursor: all[0].createdAt });
    const reloaded = makeService(home);
    const unread = await reloaded.listInbox({ agentId: "bravo", unreadOnly: true });
    expect(unread).toEqual([]);
  });
});
```

- [ ] **Step 2: Run to verify it fails** → FAIL (`markInboxRead` missing; cursors not persisted/loaded).

- [ ] **Step 3: Implement**
  - Extend `ChatStorePayloadSchema` (line 16) to: `readCursors: z.record(z.string(), z.string()).optional().default({})` — optional with default keeps old `rooms.json` files parseable (back-compat).
  - In `load()` (line 324): after loading rooms/messages, `for (const [id, cursor] of Object.entries(parsed.readCursors ?? {})) this.readCursors.set(id, cursor);`
  - In `persist()` (line 359): add `readCursors: Object.fromEntries(this.readCursors)` to the payload.
  - Add the method:

```ts
async markInboxRead(input: { agentId: string; cursor?: string }): Promise<void> {
  await this.load();
  const agentId = input.agentId.trim();
  const cursor = trimToNull(input.cursor) ?? new Date().toISOString();
  this.readCursors.set(agentId, cursor);
  await this.enqueuePersist();
}
```

- [ ] **Step 4: Run to verify it passes** → PASS.

- [ ] **Step 5: Commit**

```bash
npm run typecheck && npm run lint -- packages/server/src/server/chat/chat-service.ts && npm run format
jj commit -m "feat(chat): persist per-agent read cursor for unread inbox"
```

---

## Task 6: Deferred (non-interrupting, next-turn) delivery coordinator

**Files:**
- Create: `packages/server/src/server/chat/deferred-delivery.ts`
- Test: `packages/server/src/server/chat/deferred-delivery.test.ts`

Dependency-injectable so it's unit-testable without a real agent manager. Reuses the idle-detection subscribe pattern from `setupFinishNotification`.

- [ ] **Step 1: Write the failing test**

```ts
// packages/server/src/server/chat/deferred-delivery.test.ts
import pino from "pino";
import { describe, expect, it } from "vitest";
import { createDeferredDeliveryCoordinator } from "./deferred-delivery.js";

type Lifecycle = "idle" | "running" | "closed" | "error" | "initializing";
function fakeAgentManager(initial: Record<string, Lifecycle>) {
  const lifecycles = new Map(Object.entries(initial));
  const subs: Array<{ agentId: string; cb: (e: { type: "agent_state"; agent: { lifecycle: Lifecycle } }) => void }> = [];
  return {
    getAgent: (id: string) => (lifecycles.has(id) ? { lifecycle: lifecycles.get(id)! } : undefined),
    subscribe: (cb: (e: { type: "agent_state"; agent: { lifecycle: Lifecycle } }) => void, opts: { agentId: string }) => {
      const entry = { agentId: opts.agentId, cb };
      subs.push(entry);
      return () => { const i = subs.indexOf(entry); if (i >= 0) subs.splice(i, 1); };
    },
    emit: (id: string, lifecycle: Lifecycle) => {
      lifecycles.set(id, lifecycle);
      for (const s of subs) if (s.agentId === id) s.cb({ type: "agent_state", agent: { lifecycle } });
    },
    subCount: () => subs.length,
  };
}

describe("deferred delivery", () => {
  it("injects immediately when the recipient is idle", async () => {
    const am = fakeAgentManager({ bravo: "idle" });
    const sent: Array<{ id: string; text: string }> = [];
    const coord = createDeferredDeliveryCoordinator({
      agentManager: am as never, agentStorage: {} as never, logger: pino({ level: "silent" }),
      sendPrompt: async (id, text) => { sent.push({ id, text }); },
    });
    await coord.deliver({ agentId: "bravo", text: "hello bravo" });
    expect(sent).toEqual([{ id: "bravo", text: "hello bravo" }]);
  });

  it("defers a busy recipient until its next idle, coalescing multiple into one nudge", async () => {
    const am = fakeAgentManager({ bravo: "running" });
    const sent: Array<{ id: string; text: string }> = [];
    const coord = createDeferredDeliveryCoordinator({
      agentManager: am as never, agentStorage: {} as never, logger: pino({ level: "silent" }),
      sendPrompt: async (id, text) => { sent.push({ id, text }); },
    });
    await coord.deliver({ agentId: "bravo", text: "first" });
    await coord.deliver({ agentId: "bravo", text: "second" });
    expect(sent).toEqual([]);            // nothing injected while running
    am.emit("bravo", "idle");
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
    expect(sent[0].id).toBe("bravo");
    expect(sent[0].text).toContain("2 new messages");
    expect(am.subCount()).toBe(0);       // watcher cleaned up
  });

  it("interrupt mode injects immediately even when running", async () => {
    const am = fakeAgentManager({ bravo: "running" });
    const sent: Array<{ id: string; text: string }> = [];
    const coord = createDeferredDeliveryCoordinator({
      agentManager: am as never, agentStorage: {} as never, logger: pino({ level: "silent" }),
      sendPrompt: async (id, text) => { sent.push({ id, text }); },
    });
    await coord.deliver({ agentId: "bravo", text: "urgent", mode: "interrupt" });
    expect(sent).toEqual([{ id: "bravo", text: "urgent" }]);
  });

  it("silent mode never injects", async () => {
    const am = fakeAgentManager({ bravo: "idle" });
    const sent: Array<{ id: string; text: string }> = [];
    const coord = createDeferredDeliveryCoordinator({
      agentManager: am as never, agentStorage: {} as never, logger: pino({ level: "silent" }),
      sendPrompt: async (id, text) => { sent.push({ id, text }); },
    });
    await coord.deliver({ agentId: "bravo", text: "fyi", mode: "silent" });
    expect(sent).toEqual([]);
  });
});
```

- [ ] **Step 2: Run to verify it fails** → FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
// packages/server/src/server/chat/deferred-delivery.ts
import type { Logger } from "pino";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { formatSystemNotificationPrompt, sendPromptToAgent } from "../agent/agent-prompt.js";

export type DeliveryMode = "deferred" | "interrupt" | "silent";

export interface DeferredDeliveryCoordinator {
  deliver(input: { agentId: string; text: string; mode?: DeliveryMode }): Promise<void>;
}

interface Pending {
  count: number;
  unsubscribe: () => void;
}

export interface CreateDeferredDeliveryCoordinatorParams {
  agentManager: Pick<AgentManager, "getAgent" | "subscribe">;
  agentStorage: AgentStorage;
  logger: Logger;
  /** Injectable for tests; defaults to the real system-prompt injection. */
  sendPrompt?: (agentId: string, text: string) => Promise<void>;
}

export function createDeferredDeliveryCoordinator(
  params: CreateDeferredDeliveryCoordinatorParams,
): DeferredDeliveryCoordinator {
  const { agentManager, agentStorage, logger } = params;
  const pending = new Map<string, Pending>();

  const sendPrompt =
    params.sendPrompt ??
    (async (agentId: string, text: string): Promise<void> => {
      await sendPromptToAgent({
        agentManager: agentManager as AgentManager,
        agentStorage,
        agentId,
        prompt: formatSystemNotificationPrompt(text),
        unarchive: false,
        logger,
      });
    });

  function flush(agentId: string): void {
    const entry = pending.get(agentId);
    if (!entry) {
      return;
    }
    entry.unsubscribe();
    pending.delete(agentId);
    const noun = entry.count === 1 ? "message" : "messages";
    const obj = entry.count === 1 ? "it" : "them";
    void sendPrompt(
      agentId,
      `You have ${entry.count} new ${noun} addressed to you. Run \`paseo chat inbox\` to read ${obj}.`,
    ).catch((error) => logger.warn({ err: error, agentId }, "deferred chat delivery failed"));
  }

  function scheduleOnIdle(agentId: string): void {
    const existing = pending.get(agentId);
    if (existing) {
      existing.count += 1;
      return;
    }
    const unsubscribe = agentManager.subscribe(
      (event) => {
        if (event.type !== "agent_state") {
          return;
        }
        if (event.agent.lifecycle === "idle") {
          flush(agentId);
        } else if (event.agent.lifecycle === "closed") {
          const entry = pending.get(agentId);
          entry?.unsubscribe();
          pending.delete(agentId);
        }
      },
      { agentId, replayState: false },
    );
    pending.set(agentId, { count: 1, unsubscribe });
  }

  return {
    async deliver({ agentId, text, mode = "deferred" }) {
      if (mode === "silent") {
        return;
      }
      if (mode === "interrupt") {
        await sendPrompt(agentId, text);
        return;
      }
      const snapshot = agentManager.getAgent(agentId);
      if (!snapshot || snapshot.lifecycle === "closed") {
        return; // not deliverable now; stays in the inbox to be pulled
      }
      if (snapshot.lifecycle === "running") {
        scheduleOnIdle(agentId);
        return;
      }
      await sendPrompt(agentId, text); // idle / initializing / error → deliver now
    },
  };
}
```

> NOTE: confirm `AgentManager.subscribe`'s event type and `getAgent().lifecycle` values against `agent-manager.ts` (the `AgentManagerEvent` union and `ManagedAgent.lifecycle`). The fake in the test mirrors what `setupFinishNotification` consumes; align names if they differ.

- [ ] **Step 4: Run to verify it passes** → `npx vitest run src/server/chat/deferred-delivery.test.ts --bail=1` → PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
npm run typecheck && npm run lint -- packages/server/src/server/chat/deferred-delivery.ts packages/server/src/server/chat/deferred-delivery.test.ts && npm run format
jj file track packages/server/src/server/chat/deferred-delivery.ts packages/server/src/server/chat/deferred-delivery.test.ts
jj commit -m "feat(chat): non-interrupting next-turn delivery coordinator"
```

---

## Task 7: Wire deferred delivery into the mention path

**Files:**
- Modify: `packages/server/src/server/bootstrap.ts` (construct the coordinator once, daemon-scoped — alongside where `FileBackedChatService` / agentManager are constructed)
- Modify: `packages/server/src/server/session.ts:8808` (the `sendAgentMessage` callback passed to `notifyChatMentions`)

- [ ] **Step 1: Construct the coordinator in bootstrap** — where the daemon builds `agentManager`, `agentStorage`, and the chat service, add:

```ts
import { createDeferredDeliveryCoordinator } from "./chat/deferred-delivery.js";
// ...
const deferredDelivery = createDeferredDeliveryCoordinator({ agentManager, agentStorage, logger });
```

Thread `deferredDelivery` to wherever sessions are constructed (the same place `chatService` is passed in). NOTE: read how `chatService` reaches a `Session` and follow the same path for `deferredDelivery`.

- [ ] **Step 2: Replace the `sendAgentMessage` body** at `session.ts:8808`. Read the current implementation first; it currently calls `sendPromptToAgent` directly (interrupting). Change it to:

```ts
        sendAgentMessage: async (agentId, text) => {
          await this.deferredDelivery.deliver({ agentId, text, mode: "deferred" });
        },
```

(Store the injected coordinator as `this.deferredDelivery` on the Session.) This makes the **default** mention delivery non-interrupting. The coordinator still supports `interrupt` and `silent` modes; wiring per-message CLI flags (`--interrupt` / `--no-notify`) and an RPC `mode` field is a deliberate follow-on, out of MVP scope per spec §5.5.

- [ ] **Step 3: Manual/integration check** — there is no cheap unit test for the full session path; verify via the existing chat-mentions tests still pass and add an integration assertion if a session test harness exists. Run any `session*.test.ts` that touches chat mentions:

Run: `cd packages/server && npx vitest run src/server/chat/chat-mentions.test.ts --bail=1`
Expected: PASS (the fanout logic is unchanged; only the delivery sink changed).

- [ ] **Step 4: Typecheck + commit**

```bash
npm run typecheck && npm run lint -- packages/server/src/server/bootstrap.ts packages/server/src/server/session.ts && npm run format
jj commit -m "feat(chat): route mention delivery through non-interrupting coordinator"
```

---

## Task 8: Inbox + DM WebSocket RPCs (protocol + server + client)

**Files:**
- Modify: `packages/protocol/src/chat/rpc-schemas.ts`
- Modify: `packages/server/src/server/session.ts` (chat RPC handler switch — find the `chat/read` / `chat/wait` handlers and add beside them)
- Modify: `packages/client/src/daemon-client.ts`

- [ ] **Step 1: Add request/response schemas** (match the existing `chat/<op>` style):

```ts
// packages/protocol/src/chat/rpc-schemas.ts (append)
export const ChatInboxReadRequestSchema = z.object({
  type: z.literal("chat/inbox/read"),
  requestId: z.string(),
  agentId: z.string(),
  limit: z.number().int().nonnegative().optional(),
  since: z.string().optional(),
  unreadOnly: z.boolean().optional(),
});
export const ChatInboxWaitRequestSchema = z.object({
  type: z.literal("chat/inbox/wait"),
  requestId: z.string(),
  agentId: z.string(),
  afterCursor: z.string().optional(),
  timeoutMs: z.number().int().nonnegative().optional(),
});
export const ChatDmRequestSchema = z.object({
  type: z.literal("chat/dm"),
  requestId: z.string(),
  fromAgentId: z.string(),
  toAgentId: z.string(),
  body: z.string(),
});
export const ChatInboxReadResponseSchema = z.object({
  type: z.literal("chat/inbox/read/response"),
  payload: z.object({
    requestId: z.string(),
    messages: z.array(ChatMessageSchema),
    error: z.string().nullable(),
  }),
});
export const ChatInboxWaitResponseSchema = z.object({
  type: z.literal("chat/inbox/wait/response"),
  payload: z.object({
    requestId: z.string(),
    messages: z.array(ChatMessageSchema),
    timedOut: z.boolean(),
    error: z.string().nullable(),
  }),
});
export const ChatDmResponseSchema = z.object({
  type: z.literal("chat/dm/response"),
  payload: z.object({
    requestId: z.string(),
    message: ChatMessageSchema.nullable(),
    error: z.string().nullable(),
  }),
});
```

Then add these to whatever discriminated unions/registries aggregate chat requests/responses (search `ChatReadRequestSchema` usages across `packages/protocol/src` and `packages/server` and `packages/client` and add the new ones everywhere `chat/read` is listed). NOTE: this is the most error-prone wiring — grep `chat/read` to find every union the existing op is a member of.

- [ ] **Step 2: Add server handlers** beside the `chat/read` / `chat/wait` cases in `session.ts`:
  - `chat/inbox/read` → `chatService.listInbox({ agentId, limit, since, unreadOnly })`; then `chatService.markInboxRead({ agentId, cursor: lastMessage.createdAt })` so reading advances unread state.
  - `chat/inbox/wait` → `chatService.waitForInbox({ agentId, afterCursor, timeoutMs })`; `timedOut = messages.length === 0`.
  - `chat/dm` → `room = await chatService.resolveDmRoom(fromAgentId, toAgentId)`; `message = await chatService.dispatchMessage({ room: room.id, authorAgentId: fromAgentId, body: appendMention(body, toAgentId) })` where `appendMention` ensures the recipient is `@`-mentioned so delivery fires. Model the response envelope on the existing `chat/post` handler.

- [ ] **Step 3: Add client methods** in `daemon-client.ts` (model on `readChatMessages`/`waitForChatMessages` at 4056-4071):

```ts
async readChatInbox(options: { agentId: string; limit?: number; since?: string; unreadOnly?: boolean }): Promise<ChatReadPayload>;
async waitForChatInbox(options: { agentId: string; afterCursor?: string; timeoutMs?: number }): Promise<ChatWaitPayload>;
async postChatDm(options: { fromAgentId: string; toAgentId: string; body: string }): Promise<ChatPostPayload>;
```

(Reuse `ChatReadPayload`/`ChatWaitPayload`/`ChatPostPayload` types; add new option interfaces near `ReadChatMessagesOptions` at line 525.)

- [ ] **Step 4: Build + typecheck**

```bash
npm run build:client
npm run typecheck
```

Expected: clean. If protocol union errors appear, you missed a registry in Step 1 — grep `chat/wait` and mirror.

- [ ] **Step 5: Commit**

```bash
npm run lint -- packages/protocol/src/chat/rpc-schemas.ts packages/server/src/server/session.ts packages/client/src/daemon-client.ts
npm run format
jj commit -m "feat(chat): inbox + dm WebSocket RPCs (protocol, server, client)"
```

---

## Task 9: CLI — `paseo chat dm` and `paseo chat inbox`

**Files:**
- Create: `packages/cli/src/commands/chat/dm.ts`, `packages/cli/src/commands/chat/inbox.ts`
- Modify: `packages/cli/src/commands/chat/index.ts`
- Test: `packages/cli/tests/` (model on existing chat CLI tests; search `tests/` for chat coverage)

- [ ] **Step 1: Write the failing CLI test** — model on the existing chat CLI test harness (find it: `rg -l "chat" packages/cli/tests`). Assert: `paseo chat dm <agent> <msg>` posts to the canonical DM room (recipient mentioned); `paseo chat inbox` lists messages addressed to `PASEO_AGENT_ID`; `paseo chat inbox --wait` resolves when a message arrives. If the CLI test harness is integration-style (spawns a daemon), gate appropriately per `docs/testing.md`.

- [ ] **Step 2: Run to verify it fails** → FAIL — commands not registered.

- [ ] **Step 3: Implement `dm.ts`** (model on `post.ts`):

```ts
// packages/cli/src/commands/chat/dm.ts
import type { Command } from "commander";
import type { SingleResult } from "../../output/index.js";
import { connectChatClient, resolveChatAuthorAgentId, toChatCommandError, type ChatCommandOptions } from "./shared.js";
import { chatMessageSchema, type ChatMessageRow, toChatMessageRow } from "./schema.js";

export async function runDmCommand(
  toAgent: string,
  body: string,
  options: ChatCommandOptions,
  _command: Command,
): Promise<SingleResult<ChatMessageRow>> {
  const { client } = await connectChatClient(options.host);
  try {
    const payload = await client.postChatDm({
      fromAgentId: resolveChatAuthorAgentId(),
      toAgentId: toAgent,
      body,
    });
    return { type: "single", data: toChatMessageRow(payload.message!), schema: chatMessageSchema };
  } catch (err) {
    throw toChatCommandError("CHAT_DM_FAILED", "send direct message", err);
  } finally {
    await client.close().catch(() => {});
  }
}
```

- [ ] **Step 4: Implement `inbox.ts`** (model on `read.ts` + `wait.ts`; one command with a `--wait` flag):

```ts
// packages/cli/src/commands/chat/inbox.ts
import type { Command } from "commander";
import type { ListResult } from "../../output/index.js";
import { attachAgentNamesToMessages, connectChatClient, parseSinceValue, parseTimeoutMs, resolveChatAuthorAgentId, toChatCommandError, type ChatCommandOptions } from "./shared.js";
import { chatMessageSchema, type ChatMessageRow, toChatMessageRow } from "./schema.js";

export interface ChatInboxOptions extends ChatCommandOptions {
  unread?: boolean;
  limit?: string;
  since?: string;
  wait?: boolean;
  timeout?: string;
}

export async function runInboxCommand(
  options: ChatInboxOptions,
  _command: Command,
): Promise<ListResult<ChatMessageRow>> {
  const { client } = await connectChatClient(options.host);
  const agentId = resolveChatAuthorAgentId();
  try {
    const payload = options.wait
      ? await client.waitForChatInbox({ agentId, timeoutMs: parseTimeoutMs(options.timeout) })
      : await client.readChatInbox({
          agentId,
          unreadOnly: options.unread,
          limit: options.limit ? Number.parseInt(options.limit, 10) : undefined,
          since: parseSinceValue(options.since),
        });
    const messages = await attachAgentNamesToMessages(client, payload.messages.map(toChatMessageRow));
    return { type: "list", data: messages, schema: chatMessageSchema };
  } catch (err) {
    throw toChatCommandError("CHAT_INBOX_FAILED", "read inbox", err);
  } finally {
    await client.close().catch(() => {});
  }
}
```

- [ ] **Step 5: Register both in `index.ts`** (alongside the existing `.command(...)` calls):

```ts
import { runDmCommand } from "./dm.js";
import { runInboxCommand } from "./inbox.js";

  addJsonAndDaemonHostOptions(
    chat
      .command("dm")
      .description("Send a direct message to another agent")
      .argument("<agent-id-or-name>", "Recipient agent ID or name")
      .argument("<message>", "Message body"),
  ).action(withOutput(runDmCommand));

  addJsonAndDaemonHostOptions(
    chat
      .command("inbox")
      .description("Read messages addressed to you across all rooms")
      .option("--unread", "Only show unread messages")
      .option("--limit <n>", "Maximum number of messages to return")
      .option("--since <duration-or-timestamp>", "Filter by relative duration or ISO timestamp")
      .option("--wait", "Block until a new message is addressed to you")
      .option("--timeout <duration>", "Max wait time when using --wait"),
  ).action(withOutput(runInboxCommand));
```

- [ ] **Step 6: Run to verify it passes** → run the CLI test file → PASS.

- [ ] **Step 7: Commit**

```bash
npm run typecheck && npm run lint -- packages/cli/src/commands/chat/dm.ts packages/cli/src/commands/chat/inbox.ts packages/cli/src/commands/chat/index.ts && npm run format
jj file track packages/cli/src/commands/chat/dm.ts packages/cli/src/commands/chat/inbox.ts
jj commit -m "feat(cli): paseo chat dm + paseo chat inbox (--unread/--wait)"
```

---

## Task 10: Documentation + seeding

**Files:**
- Create: `docs/agent-messaging.md`
- Modify: root `CLAUDE.md` docs table; `docs/architecture.md` (chat/delivery note)

- [ ] **Step 1: Write `docs/agent-messaging.md`** for a zero-context agent: the model (rooms + `@mentions` + DMs; inbox = messages addressed to me; `PASEO_AGENT_ID` identity); the commands (`paseo chat dm`, `paseo chat inbox [--unread|--wait]`, plus existing `post`/`read`/`wait`); delivery semantics (deferred next-turn default, `--interrupt` for urgent, `--no-notify`/silent for pull-only); and a paste-able "seed this so agents check their inbox each turn" block.

- [ ] **Step 2: Update tables/notes** — add the doc row to root `CLAUDE.md`; one paragraph in `docs/architecture.md` on non-interrupting delivery.

- [ ] **Step 3: Commit**

```bash
npm run format:files -- docs/agent-messaging.md docs/architecture.md CLAUDE.md
jj file track docs/agent-messaging.md
jj commit -m "docs: agent-to-agent messaging (DMs, inbox, delivery semantics)"
```

---

## Task 11: Branch bookmark + final verification

- [ ] **Step 1: Bookmark the branch tip**

```bash
jj bookmark create feat/agent-messaging -r @-
jj log -r 'main..@' --no-graph -T 'change_id.shortest(8) ++ " " ++ description.first_line() ++ "\n"'
```

- [ ] **Step 2: Full server build + cross-package typecheck**

```bash
npm run build:server
npm run typecheck
```

Expected: clean.

- [ ] **Step 3: Re-run changed test files**

```bash
cd packages/server
npx vitest run src/server/chat/dm-room.test.ts src/server/chat/chat-service.test.ts src/server/chat/deferred-delivery.test.ts --bail=1
```

Expected: PASS. Push the bookmark for CI to run the full suite (never run it locally).

---

## Self-review checklist (run before handing off)
- [ ] Every new file `jj file track`-ed.
- [ ] New protocol fields are `.optional()` / `.default()` — old clients/daemons still parse (`rooms.json` with no `readCursors` loads fine).
- [ ] New chat RPCs added to **every** union/registry the existing `chat/read` op belongs to (grep to confirm).
- [ ] Default mention delivery is now non-interrupting; `--interrupt` preserves the old behavior.
- [ ] Deferred watchers always unsubscribe on idle-flush and on `closed` (no leaks).
- [ ] No new MCP tools (spec §9).
