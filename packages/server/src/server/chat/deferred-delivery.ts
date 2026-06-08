import type { Logger } from "pino";
import { formatSystemNotificationPrompt, sendPromptToAgent } from "../agent/agent-prompt.js";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";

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
      `You have ${entry.count} new ${noun} addressed to you in chat. Run \`paseo chat read <room>\` to read ${obj}.`,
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
        return; // not deliverable now; the message stays in its room to be read later
      }
      if (snapshot.lifecycle === "running") {
        scheduleOnIdle(agentId);
        return;
      }
      await sendPrompt(agentId, text); // idle / initializing / error → deliver now
    },
  };
}
