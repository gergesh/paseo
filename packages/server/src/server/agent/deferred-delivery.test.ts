import pino from "pino";
import { describe, expect, it } from "vitest";
import {
  createDeferredDeliveryCoordinator,
  type DeferredDeliveryCoordinator,
} from "./deferred-delivery.js";
import type { AgentPromptInput } from "./agent-sdk-types.js";

type Lifecycle = "idle" | "running" | "closed" | "error" | "initializing";
function fakeAgentManager(initial: Record<string, Lifecycle>) {
  const lifecycles = new Map(Object.entries(initial));
  const subs: Array<{
    agentId: string;
    cb: (e: { type: "agent_state"; agent: { lifecycle: Lifecycle } }) => void;
  }> = [];
  return {
    getAgent: (id: string) => (lifecycles.has(id) ? { lifecycle: lifecycles.get(id)! } : undefined),
    subscribe: (
      cb: (e: { type: "agent_state"; agent: { lifecycle: Lifecycle } }) => void,
      opts: { agentId: string },
    ) => {
      const entry = { agentId: opts.agentId, cb };
      subs.push(entry);
      return () => {
        const i = subs.indexOf(entry);
        if (i >= 0) subs.splice(i, 1);
      };
    },
    emit: (id: string, lifecycle: Lifecycle) => {
      lifecycles.set(id, lifecycle);
      for (const s of subs)
        if (s.agentId === id) s.cb({ type: "agent_state", agent: { lifecycle } });
    },
    subCount: () => subs.length,
  };
}

interface SentRecord {
  id: string;
  kind: "chat" | "prompt";
  text?: string;
  prompt?: AgentPromptInput;
  sessionMode?: string;
}

function makeCoordinator(
  am: ReturnType<typeof fakeAgentManager>,
  storedIds: string[] = [],
): {
  coord: DeferredDeliveryCoordinator;
  sent: SentRecord[];
} {
  const sent: SentRecord[] = [];
  const records = new Set(storedIds);
  const coord = createDeferredDeliveryCoordinator({
    agentManager: am as never,
    agentStorage: {
      get: async (id: string) => (records.has(id) ? ({ id } as never) : null),
    } as never,
    logger: pino({ level: "silent" }),
    sendPrompt: async (input) => {
      sent.push(
        input.kind === "chat"
          ? { id: input.agentId, kind: "chat", text: input.text }
          : {
              id: input.agentId,
              kind: "prompt",
              prompt: input.prompt,
              sessionMode: input.sessionMode,
            },
      );
    },
  });
  return { coord, sent };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("deferred delivery — chat", () => {
  it("injects immediately when the recipient is idle", async () => {
    const am = fakeAgentManager({ bravo: "idle" });
    const { coord, sent } = makeCoordinator(am);
    await coord.deliver({ agentId: "bravo", text: "hello bravo" });
    expect(sent).toEqual([{ id: "bravo", kind: "chat", text: "hello bravo" }]);
  });

  it("defers a busy recipient until its next idle, coalescing multiple into one nudge", async () => {
    const am = fakeAgentManager({ bravo: "running" });
    const { coord, sent } = makeCoordinator(am);
    await coord.deliver({ agentId: "bravo", text: "first" });
    await coord.deliver({ agentId: "bravo", text: "second" });
    expect(sent).toEqual([]); // nothing injected while running
    am.emit("bravo", "idle");
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].id).toBe("bravo");
    expect(sent[0].text).toContain("2 new messages");
    expect(am.subCount()).toBe(0); // watcher cleaned up
  });

  it("interrupt mode injects immediately even when running", async () => {
    const am = fakeAgentManager({ bravo: "running" });
    const { coord, sent } = makeCoordinator(am);
    await coord.deliver({ agentId: "bravo", text: "urgent", mode: "interrupt" });
    await tick();
    expect(sent).toEqual([{ id: "bravo", kind: "chat", text: "urgent" }]);
  });

  it("silent mode never injects", async () => {
    const am = fakeAgentManager({ bravo: "idle" });
    const { coord, sent } = makeCoordinator(am);
    await coord.deliver({ agentId: "bravo", text: "fyi", mode: "silent" });
    expect(sent).toEqual([]);
  });
});

describe("deferred delivery — deliverPrompt", () => {
  it("injects a raw prompt now (not system-wrapped) when idle", async () => {
    const am = fakeAgentManager({ bravo: "idle" });
    const { coord, sent } = makeCoordinator(am);
    const result = await coord.deliverPrompt({ agentId: "bravo", prompt: "do the thing" });
    await tick();
    expect(result).toEqual({ delivered: "now" });
    expect(sent).toEqual([
      { id: "bravo", kind: "prompt", prompt: "do the thing", sessionMode: undefined },
    ]);
  });

  it("queues a raw prompt for a running agent and injects it at the next idle", async () => {
    const am = fakeAgentManager({ bravo: "running" });
    const { coord, sent } = makeCoordinator(am);
    const result = await coord.deliverPrompt({ agentId: "bravo", prompt: "deferred task" });
    expect(result).toEqual({ delivered: "queued" });
    expect(sent).toEqual([]); // nothing injected while running
    am.emit("bravo", "idle");
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ id: "bravo", kind: "prompt", prompt: "deferred task" });
    expect(am.subCount()).toBe(0); // watcher cleaned up
  });

  it("delivers two queued prompts FIFO, one per idle transition", async () => {
    const am = fakeAgentManager({ bravo: "running" });
    const { coord, sent } = makeCoordinator(am);
    await coord.deliverPrompt({ agentId: "bravo", prompt: "first" });
    await coord.deliverPrompt({ agentId: "bravo", prompt: "second" });
    expect(sent).toEqual([]);

    am.emit("bravo", "idle");
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ prompt: "first" });
    expect(am.subCount()).toBe(1); // watcher re-armed for the second prompt

    am.emit("bravo", "running");
    am.emit("bravo", "idle");
    await tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ prompt: "second" });
    expect(am.subCount()).toBe(0); // watcher cleaned up after the queue drains
  });

  it("interrupt mode injects a raw prompt now even when running", async () => {
    const am = fakeAgentManager({ bravo: "running" });
    const { coord, sent } = makeCoordinator(am);
    const result = await coord.deliverPrompt({
      agentId: "bravo",
      prompt: "urgent",
      mode: "interrupt",
    });
    await tick();
    expect(result).toEqual({ delivered: "now" });
    expect(sent).toEqual([
      { id: "bravo", kind: "prompt", prompt: "urgent", sessionMode: undefined },
    ]);
  });

  it("silent mode drops the prompt and reports skipped", async () => {
    const am = fakeAgentManager({ bravo: "idle" });
    const { coord, sent } = makeCoordinator(am);
    const result = await coord.deliverPrompt({ agentId: "bravo", prompt: "fyi", mode: "silent" });
    expect(result).toEqual({ delivered: "skipped" });
    expect(sent).toEqual([]);
  });

  it("drops the prompt for a closed agent and reports skipped", async () => {
    const am = fakeAgentManager({ bravo: "closed" });
    const { coord, sent } = makeCoordinator(am);
    const result = await coord.deliverPrompt({ agentId: "bravo", prompt: "ping" });
    expect(result).toEqual({ delivered: "skipped" });
    expect(sent).toEqual([]);
  });

  it("carries sessionMode through to the inject call when delivering now", async () => {
    const am = fakeAgentManager({ bravo: "idle" });
    const { coord, sent } = makeCoordinator(am);
    await coord.deliverPrompt({ agentId: "bravo", prompt: "with mode", sessionMode: "plan" });
    await tick();
    expect(sent).toEqual([
      { id: "bravo", kind: "prompt", prompt: "with mode", sessionMode: "plan" },
    ]);
  });

  it("carries sessionMode through to the inject call for a queued prompt", async () => {
    const am = fakeAgentManager({ bravo: "running" });
    const { coord, sent } = makeCoordinator(am);
    await coord.deliverPrompt({ agentId: "bravo", prompt: "queued mode", sessionMode: "build" });
    am.emit("bravo", "idle");
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ prompt: "queued mode", sessionMode: "build" });
  });

  it("revives an archived (not-live) target by default", async () => {
    const am = fakeAgentManager({}); // bravo not live in the manager…
    const { coord, sent } = makeCoordinator(am, ["bravo"]); // …but has a stored record
    const result = await coord.deliverPrompt({ agentId: "bravo", prompt: "wake up" });
    await tick();
    expect(result).toEqual({ delivered: "now" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ id: "bravo", kind: "prompt", prompt: "wake up" });
  });

  it("skips an archived target when unarchive is false", async () => {
    const am = fakeAgentManager({});
    const { coord, sent } = makeCoordinator(am, ["bravo"]);
    const result = await coord.deliverPrompt({ agentId: "bravo", prompt: "x", unarchive: false });
    expect(result).toEqual({ delivered: "skipped" });
    expect(sent).toEqual([]);
  });

  it("skips a genuinely-missing target (no stored record)", async () => {
    const am = fakeAgentManager({});
    const { coord, sent } = makeCoordinator(am); // no record
    const result = await coord.deliverPrompt({ agentId: "ghost", prompt: "x" });
    expect(result).toEqual({ delivered: "skipped" });
    expect(sent).toEqual([]);
  });

  it("propagates injection errors on the now path instead of swallowing them", async () => {
    const am = fakeAgentManager({ bravo: "idle" });
    const coord = createDeferredDeliveryCoordinator({
      agentManager: am as never,
      agentStorage: {} as never,
      logger: pino({ level: "silent" }),
      sendPrompt: async () => {
        throw new Error("inject boom");
      },
    });
    await expect(coord.deliverPrompt({ agentId: "bravo", prompt: "x" })).rejects.toThrow(
      "inject boom",
    );
  });
});
