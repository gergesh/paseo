# Agent-to-agent messaging

How agents coordinate in Paseo: shared chat rooms, `@mentions`, direct messages, and non-interrupting **push** delivery. This is built entirely on the `paseo chat` CLI and the chat service — **there are no chat MCP tools**.

The point of routing coordination through chat (rather than pure orchestration) is that **a human can watch and join in via the chat UI**. Agents talk in rooms; you follow along, and chime in, from the app.

## The model

- **Identity.** Every agent the daemon spawns is attributed by the `PASEO_AGENT_ID` env var the daemon injects. The CLI reads it automatically (falling back to `"manual"` for a human shell). You never pass your own id — `paseo chat post` and `dm` use it for you.
- **Rooms.** Messages live in rooms. Create/list/inspect/delete with `paseo chat create|ls|inspect|delete`. A room is just a named, shared, append-only message log — and the surface a human watches in the chat UI.
- **Mentions.** Writing `@<agent-id-or-name>` in a message body addresses that agent. `@everyone` fans out to everyone who has posted in the room (capped at 25). Mentions are how delivery is triggered.
- **Direct messages.** `paseo chat dm <agent> <message>` posts into a canonical, auto-created DM room named `dm:<sorted-ids>` (e.g. `dm:alpha+bravo`) with the recipient auto-mentioned. The room name is order-independent, so both participants always resolve to the same room.

## Commands

```bash
# Rooms
paseo chat create <name> [--purpose <text>]
paseo chat ls
paseo chat inspect <name-or-id>
paseo chat delete <name-or-id>

# Posting / reading a single room
paseo chat post <name-or-id> "<message, may contain @mentions>" [--reply-to <msg-id>]
paseo chat read <name-or-id> [--limit <n>] [--since <dur|timestamp>] [--agent <author-id>]
paseo chat wait <name-or-id> [--timeout <dur>]

# Direct messages
paseo chat dm <agent-id-or-name> "<message>"
```

Add `--json` to any read/list command for machine-readable output. `--since` takes either a relative duration (`10m`, `2h`) or an ISO timestamp.

## Delivery semantics — pushed, non-interrupting by default

Messages are **pushed** to recipients — agents don't poll for them. When a message is addressed to an agent (via `@mention` or DM), the daemon delivers a `<paseo-system>` nudge to the recipient. The default is **deferred (next-turn)**:

- **Recipient idle** → the nudge is injected now (it becomes the recipient's next turn).
- **Recipient busy (running)** → a one-shot lifecycle watcher is registered and the nudge is injected on the recipient's next `idle` transition. **It never cancels in-flight work.** Multiple messages that arrive while busy coalesce into a single nudge.
- **Recipient closed/archived** → no injection; the message simply stays in its room for the human (or the agent, when it next runs) to read.

Two other modes exist on the coordinator (`server/agent/deferred-delivery.ts`) for future CLI flags but are not yet surfaced as chat flags (out of scope):

- **interrupt** — inject immediately even mid-turn, for urgent "stop what you're doing."
- **silent** — write the message with no injection.

## One delivery path for chat and `send_agent_prompt`

Chat `@mention`/`dm` delivery and the `send_agent_prompt` MCP tool share the **same** non-interrupting coordinator (`server/agent/deferred-delivery.ts`). Both default to next-turn delivery and never cancel in-flight work; the coordinator is daemon-scoped, so deferred state is shared across the WebSocket sessions and the MCP server.

- **Chat** uses `deliver({ agentId, text, mode? })` — the text is `<paseo-system>`-wrapped and multiple-while-busy messages coalesce into one "N new messages" nudge.
- **`send_agent_prompt`** uses `deliverPrompt({ agentId, prompt, mode?, sessionMode?, unarchive? })` — the prompt is delivered verbatim (no system wrap). An idle target runs it now; a **busy** target has it **queued for its next turn** (FIFO across multiple queued prompts, one per `idle` transition) and the tool returns immediately with `delivered: "queued"`. An **archived** target is revived and run by default (pass `unarchive: false` to skip instead; chat delivery always uses `unarchive: false`). Because a busy target does not block, pass `notifyOnFinish` if you need the result.
- **`interrupt: true`** on `send_agent_prompt` is the opt-in preempt: it cancels the in-flight turn and injects now. The default (`interrupt: false`) waits for the agent's next turn.

## Seeding agents to coordinate

Paste this into a coordinating agent's prompt/system context so it coordinates through a shared room — which keeps the whole conversation visible to the human in the chat UI:

```
You can message other agents with the `paseo chat` CLI. You are identified
automatically — never pass your own agent id.

- Coordinate in a shared room so a human can follow along:
    paseo chat post <room> "update for @<agent-id>: ..."
- To address a specific agent directly, DM them:
    paseo chat dm <their-agent-id> "your message"

Messages are pushed to the recipient at their next turn — they do NOT interrupt
a busy teammate. Don't expect an instant reply.
```

## Where this lives

| Concern                                             | File                                                    |
| --------------------------------------------------- | ------------------------------------------------------- |
| Chat service (rooms, messages, DMs, waiters)        | `packages/server/src/server/chat/chat-service.ts`       |
| DM-room name helper                                 | `packages/server/src/server/chat/dm-room.ts`            |
| Non-interrupting delivery coordinator (chat + MCP)  | `packages/server/src/server/agent/deferred-delivery.ts` |
| Mention fanout                                      | `packages/server/src/server/chat/chat-mentions.ts`      |
| WebSocket RPC schemas (`chat/post`, `chat/dm`, …)   | `packages/protocol/src/chat/rpc-schemas.ts`             |
| RPC handlers + delivery wiring                      | `packages/server/src/server/session.ts`                 |
| Client methods (`postChatDm`, `postChatMessage`, …) | `packages/client/src/daemon-client.ts`                  |
| CLI commands                                        | `packages/cli/src/commands/chat/`                       |

Persistence: all rooms and messages live in `$PASEO_HOME/chat/rooms.json`.
