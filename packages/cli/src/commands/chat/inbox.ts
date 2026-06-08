import type { Command } from "commander";
import type { ListResult } from "../../output/index.js";
import {
  attachAgentNamesToMessages,
  connectChatClient,
  parseSinceValue,
  parseTimeoutMs,
  resolveChatAuthorAgentId,
  toChatCommandError,
  type ChatCommandOptions,
} from "./shared.js";
import { chatMessageSchema, type ChatMessageRow, toChatMessageRow } from "./schema.js";

export interface ChatInboxOptions extends ChatCommandOptions {
  unread?: boolean;
  limit?: string;
  since?: string;
  wait?: boolean;
  timeout?: string;
}

function parseLimit(value?: string): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw {
      code: "INVALID_LIMIT",
      message: "Invalid --limit value",
      details: "Use a non-negative integer.",
    };
  }
  return parsed;
}

export async function runInboxCommand(
  options: ChatInboxOptions,
  _command: Command,
): Promise<ListResult<ChatMessageRow>> {
  const { client } = await connectChatClient(options.host);
  const agentId = resolveChatAuthorAgentId();
  try {
    // For --wait, establish a cursor at the current newest inbox message first,
    // so we only return messages that arrive AFTER the wait begins — not the
    // inbox that already exists. Mirrors how `chat wait` seeds afterMessageId.
    const rawMessages = options.wait
      ? await (async () => {
          const current = await client.readChatInbox({ agentId, limit: 1 });
          const afterCursor = current.messages[current.messages.length - 1]?.createdAt;
          const waited = await client.waitForChatInbox({
            agentId,
            afterCursor,
            timeoutMs: parseTimeoutMs(options.timeout),
          });
          return waited.messages;
        })()
      : (
          await client.readChatInbox({
            agentId,
            unreadOnly: options.unread,
            limit: parseLimit(options.limit),
            since: parseSinceValue(options.since),
          })
        ).messages;
    const messages = await attachAgentNamesToMessages(client, rawMessages.map(toChatMessageRow));
    return {
      type: "list",
      data: messages,
      schema: chatMessageSchema,
    };
  } catch (err) {
    throw toChatCommandError("CHAT_INBOX_FAILED", "read inbox", err);
  } finally {
    await client.close().catch(() => {});
  }
}
