import type { Command } from "commander";
import type { SingleResult } from "../../output/index.js";
import {
  attachAgentNamesToMessages,
  connectChatClient,
  resolveChatAuthorAgentId,
  toChatCommandError,
  type ChatCommandOptions,
} from "./shared.js";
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
    const [message] = await attachAgentNamesToMessages(client, [
      toChatMessageRow(payload.message!),
    ]);
    return {
      type: "single",
      data: message,
      schema: chatMessageSchema,
    };
  } catch (err) {
    throw toChatCommandError("CHAT_DM_FAILED", "send direct message", err);
  } finally {
    await client.close().catch(() => {});
  }
}
