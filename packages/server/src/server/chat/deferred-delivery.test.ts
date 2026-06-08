import pino from "pino";
import { describe, expect, it } from "vitest";
import { createDeferredDeliveryCoordinator } from "./deferred-delivery.js";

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

describe("deferred delivery", () => {
  it("injects immediately when the recipient is idle", async () => {
    const am = fakeAgentManager({ bravo: "idle" });
    const sent: Array<{ id: string; text: string }> = [];
    const coord = createDeferredDeliveryCoordinator({
      agentManager: am as never,
      agentStorage: {} as never,
      logger: pino({ level: "silent" }),
      sendPrompt: async (id, text) => {
        sent.push({ id, text });
      },
    });
    await coord.deliver({ agentId: "bravo", text: "hello bravo" });
    expect(sent).toEqual([{ id: "bravo", text: "hello bravo" }]);
  });

  it("defers a busy recipient until its next idle, coalescing multiple into one nudge", async () => {
    const am = fakeAgentManager({ bravo: "running" });
    const sent: Array<{ id: string; text: string }> = [];
    const coord = createDeferredDeliveryCoordinator({
      agentManager: am as never,
      agentStorage: {} as never,
      logger: pino({ level: "silent" }),
      sendPrompt: async (id, text) => {
        sent.push({ id, text });
      },
    });
    await coord.deliver({ agentId: "bravo", text: "first" });
    await coord.deliver({ agentId: "bravo", text: "second" });
    expect(sent).toEqual([]); // nothing injected while running
    am.emit("bravo", "idle");
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
    expect(sent[0].id).toBe("bravo");
    expect(sent[0].text).toContain("2 new messages");
    expect(am.subCount()).toBe(0); // watcher cleaned up
  });

  it("interrupt mode injects immediately even when running", async () => {
    const am = fakeAgentManager({ bravo: "running" });
    const sent: Array<{ id: string; text: string }> = [];
    const coord = createDeferredDeliveryCoordinator({
      agentManager: am as never,
      agentStorage: {} as never,
      logger: pino({ level: "silent" }),
      sendPrompt: async (id, text) => {
        sent.push({ id, text });
      },
    });
    await coord.deliver({ agentId: "bravo", text: "urgent", mode: "interrupt" });
    expect(sent).toEqual([{ id: "bravo", text: "urgent" }]);
  });

  it("silent mode never injects", async () => {
    const am = fakeAgentManager({ bravo: "idle" });
    const sent: Array<{ id: string; text: string }> = [];
    const coord = createDeferredDeliveryCoordinator({
      agentManager: am as never,
      agentStorage: {} as never,
      logger: pino({ level: "silent" }),
      sendPrompt: async (id, text) => {
        sent.push({ id, text });
      },
    });
    await coord.deliver({ agentId: "bravo", text: "fyi", mode: "silent" });
    expect(sent).toEqual([]);
  });
});
