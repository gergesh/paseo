import type { Logger } from "pino";
import { formatSystemNotificationPrompt, sendPromptToAgent } from "./agent-prompt.js";
import type { AgentManager } from "./agent-manager.js";
import type { AgentStorage } from "./agent-storage.js";
import type { AgentPromptInput } from "./agent-sdk-types.js";

export type DeliveryMode = "deferred" | "interrupt" | "silent";

export type DeliverOutcome = "now" | "queued" | "skipped";

export interface DeliverResult {
  delivered: DeliverOutcome;
}

export interface DeliverPromptInput {
  agentId: string;
  /** Raw prompt to dispatch verbatim — NOT system-wrapped. */
  prompt: AgentPromptInput;
  mode?: DeliveryMode;
  /** Mode to set on the run that actually executes this prompt. */
  sessionMode?: string;
  /** Revive an archived target before delivering. Default true. */
  unarchive?: boolean;
}

export interface DeferredDeliveryCoordinator {
  /**
   * Chat delivery: system-wraps `text` and coalesces multiple-while-busy into a
   * single "N new messages" nudge.
   */
  deliver(input: { agentId: string; text: string; mode?: DeliveryMode }): Promise<void>;
  /**
   * Raw-prompt delivery (e.g. the `send_agent_prompt` MCP tool): delivers the
   * prompt verbatim with no system wrap.
   *
   * - idle target → inject now, resolve `{ delivered: "now" }`.
   * - running target + `deferred` (default) → enqueue and inject at the agent's
   *   next idle transition (FIFO, one per idle), resolve `{ delivered: "queued" }`
   *   immediately without blocking.
   * - `interrupt` → inject now via the interrupting path, resolve `{ delivered: "now" }`.
   * - `silent` → drop, resolve `{ delivered: "skipped" }`.
   * - archived target → revived + run when `unarchive` (default true); else dropped.
   * - closed / genuinely-gone target → drop, resolve `{ delivered: "skipped" }`.
   */
  deliverPrompt(input: DeliverPromptInput): Promise<DeliverResult>;
}

/** Coalesced chat nudge: count of messages awaiting the agent's next idle. */
interface ChatPending {
  count: number;
}

/** A queued raw prompt awaiting injection at the agent's next idle. */
interface QueuedPrompt {
  prompt: AgentPromptInput;
  sessionMode?: string;
  unarchive: boolean;
}

/** Per-agent idle-watcher state, shared by chat nudges and queued prompts. */
interface Watcher {
  chat: ChatPending | null;
  prompts: QueuedPrompt[];
  unsubscribe: () => void;
}

/** A single injectable unit: either a chat nudge or a raw queued prompt. */
type InjectInput =
  | { kind: "chat"; text: string }
  | { kind: "prompt"; prompt: AgentPromptInput; sessionMode?: string; unarchive: boolean };

export interface CreateDeferredDeliveryCoordinatorParams {
  agentManager: Pick<AgentManager, "getAgent" | "subscribe">;
  agentStorage: AgentStorage;
  logger: Logger;
  /** Injectable for tests; defaults to the real prompt injection. */
  sendPrompt?: (input: InjectInput & { agentId: string }) => Promise<void>;
}

export function createDeferredDeliveryCoordinator(
  params: CreateDeferredDeliveryCoordinatorParams,
): DeferredDeliveryCoordinator {
  const { agentManager, agentStorage, logger } = params;
  const watchers = new Map<string, Watcher>();

  const sendPrompt =
    params.sendPrompt ??
    (async (input: InjectInput & { agentId: string }): Promise<void> => {
      const prompt: AgentPromptInput =
        input.kind === "chat" ? formatSystemNotificationPrompt(input.text) : input.prompt;
      await sendPromptToAgent({
        agentManager: agentManager as AgentManager,
        agentStorage,
        agentId: input.agentId,
        prompt,
        // Chat nudges never revive an archived agent; raw prompts honor the
        // caller's `unarchive` (default true) so send_agent_prompt can wake one.
        unarchive: input.kind === "prompt" ? input.unarchive : false,
        ...(input.kind === "prompt" && input.sessionMode !== undefined
          ? { sessionMode: input.sessionMode }
          : {}),
        logger,
      });
    });

  /** Await the injection and let errors propagate (for synchronous "now" delivery). */
  function injectAwait(agentId: string, input: InjectInput): Promise<void> {
    return sendPrompt({ agentId, ...input });
  }

  /** Fire-and-forget injection: best-effort, errors logged. For chat + queued (next-idle) delivery. */
  function inject(agentId: string, input: InjectInput): void {
    void injectAwait(agentId, input).catch((error) =>
      logger.warn({ err: error, agentId }, "deferred agent delivery failed"),
    );
  }

  function hasQueuedWork(watcher: Watcher): boolean {
    return watcher.chat !== null || watcher.prompts.length > 0;
  }

  /**
   * Drain one unit of queued work for the agent on an idle transition. Prompts
   * are FIFO (one per idle); a coalesced chat nudge fires alongside the first
   * available idle. The watcher re-arms itself while work remains.
   */
  function onIdle(agentId: string): void {
    const watcher = watchers.get(agentId);
    if (!watcher) {
      return;
    }

    const chat = watcher.chat;
    if (chat) {
      watcher.chat = null;
      const noun = chat.count === 1 ? "message" : "messages";
      const obj = chat.count === 1 ? "it" : "them";
      inject(agentId, {
        kind: "chat",
        text: `You have ${chat.count} new ${noun} addressed to you in chat. Run \`paseo chat read <room>\` to read ${obj}.`,
      });
    }

    const next = watcher.prompts.shift();
    if (next) {
      inject(agentId, {
        kind: "prompt",
        prompt: next.prompt,
        sessionMode: next.sessionMode,
        unarchive: next.unarchive,
      });
    }

    if (!hasQueuedWork(watcher)) {
      watcher.unsubscribe();
      watchers.delete(agentId);
    }
  }

  function ensureWatcher(agentId: string): Watcher {
    const existing = watchers.get(agentId);
    if (existing) {
      return existing;
    }
    const unsubscribe = agentManager.subscribe(
      (event) => {
        if (event.type !== "agent_state") {
          return;
        }
        if (event.agent.lifecycle === "idle") {
          onIdle(agentId);
        } else if (event.agent.lifecycle === "closed") {
          const watcher = watchers.get(agentId);
          watcher?.unsubscribe();
          watchers.delete(agentId);
        }
      },
      { agentId, replayState: false },
    );
    const watcher: Watcher = { chat: null, prompts: [], unsubscribe };
    watchers.set(agentId, watcher);
    return watcher;
  }

  function scheduleChatOnIdle(agentId: string): void {
    const watcher = ensureWatcher(agentId);
    if (watcher.chat) {
      watcher.chat.count += 1;
    } else {
      watcher.chat = { count: 1 };
    }
  }

  function queuePromptOnIdle(agentId: string, queued: QueuedPrompt): void {
    const watcher = ensureWatcher(agentId);
    watcher.prompts.push(queued);
  }

  return {
    async deliver({ agentId, text, mode = "deferred" }) {
      if (mode === "silent") {
        return;
      }
      if (mode === "interrupt") {
        inject(agentId, { kind: "chat", text });
        return;
      }
      const snapshot = agentManager.getAgent(agentId);
      if (!snapshot || snapshot.lifecycle === "closed") {
        return; // not deliverable now; the message stays in its room to be read later
      }
      if (snapshot.lifecycle === "running") {
        scheduleChatOnIdle(agentId);
        return;
      }
      inject(agentId, { kind: "chat", text }); // idle / initializing / error → deliver now
    },

    async deliverPrompt({ agentId, prompt, mode = "deferred", sessionMode, unarchive = true }) {
      if (mode === "silent") {
        return { delivered: "skipped" };
      }
      const snapshot = agentManager.getAgent(agentId);
      if (!snapshot) {
        // Not live: an archived agent is revived + run now (default); anything
        // genuinely gone is dropped rather than hanging a waiting caller.
        const record = await agentStorage.get(agentId);
        if (record && unarchive) {
          await injectAwait(agentId, { kind: "prompt", prompt, sessionMode, unarchive });
          return { delivered: "now" };
        }
        return { delivered: "skipped" };
      }
      if (snapshot.lifecycle === "closed") {
        return { delivered: "skipped" };
      }
      if (mode === "interrupt") {
        await injectAwait(agentId, { kind: "prompt", prompt, sessionMode, unarchive });
        return { delivered: "now" };
      }
      if (snapshot.lifecycle === "running") {
        queuePromptOnIdle(agentId, { prompt, sessionMode, unarchive });
        return { delivered: "queued" };
      }
      await injectAwait(agentId, { kind: "prompt", prompt, sessionMode, unarchive }); // idle / init / error
      return { delivered: "now" };
    },
  };
}
