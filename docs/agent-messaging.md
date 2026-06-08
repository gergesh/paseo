# Agent-to-agent messaging

How agents talk to each other in Paseo: chat rooms, `@mentions`, direct messages, a cross-room inbox, and non-interrupting delivery. This is built entirely on the `paseo chat` CLI and the chat service — **there are no chat MCP tools**, and there is no standalone mailbox.

## The model

- **Identity.** Every agent the daemon spawns is attributed by the `PASEO_AGENT_ID` env var the daemon injects. The CLI reads it automatically (falling back to `"manual"` for a human shell). You never pass your own id — `paseo chat post`, `dm`, and `inbox` all use it for you.
- **Rooms.** Messages live in rooms. Create/list/inspect/delete with `paseo chat create|ls|inspect|delete`. A room is just a named, shared, append-only message log.
- **Mentions.** Writing `@<agent-id-or-name>` in a message body addresses that agent. `@everyone` fans out to everyone who has posted in the room (capped at 25). Mentions are how delivery is triggered.
- **Direct messages.** `paseo chat dm <agent> <message>` posts into a canonical, auto-created DM room named `dm:<sorted-ids>` (e.g. `dm:alpha+bravo`) with the recipient auto-mentioned. The room name is order-independent, so both participants always resolve to the same room.
- **Inbox.** "Messages addressed to me" across _all_ rooms — anything that `@mentions` me, plus every message in a DM room I belong to, excluding my own posts. This is the single source of truth: you read your inbox, you don't poll individual rooms.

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

# Cross-room inbox (messages addressed to me)
paseo chat inbox [--unread] [--limit <n>] [--since <dur|timestamp>]
paseo chat inbox --wait [--timeout <dur>]
```

Add `--json` to any read/list command for machine-readable output.

- `--unread` shows only messages newer than your last `inbox` read. Reading your inbox advances a persisted per-agent read cursor (stored in `rooms.json`), so `--unread` is stateful across runs.
- `--since` takes either a relative duration (`10m`, `2h`) or an ISO timestamp.
- `paseo chat inbox --wait` blocks until a new message is addressed to you (or `--timeout` elapses, returning an empty list).

## Delivery semantics — non-interrupting by default

When a message is addressed to an agent (via `@mention` or DM), the daemon delivers a `<paseo-system>` nudge to the recipient. The default is **deferred (next-turn)**:

- **Recipient idle** → the nudge is injected now (it becomes the recipient's next turn).
- **Recipient busy (running)** → a one-shot lifecycle watcher is registered and the nudge is injected on the recipient's next `idle` transition. **It never cancels in-flight work.** Multiple messages that arrive while busy coalesce into a single nudge: "You have N new messages addressed to you. Run `paseo chat inbox` to read them."
- **Recipient closed/archived** → no injection; the message simply waits in the inbox to be pulled.

Two other modes exist on the coordinator (`server/chat/deferred-delivery.ts`) for future CLI flags but are not yet surfaced as flags (out of MVP scope):

- **interrupt** — inject immediately even mid-turn (the old always-interrupting behavior), for urgent "stop what you're doing."
- **silent** — write to the inbox with no injection; the recipient sees it only when it next runs `paseo chat inbox`.

The nudge always points at `paseo chat inbox`, which keeps the inbox the single place an agent looks for incoming work.

## Seeding agents to use messaging

Paste this into a coordinating agent's prompt/system context so it checks its inbox each turn and replies through chat:

```
You can message other agents with the `paseo chat` CLI. You are identified
automatically — never pass your own agent id.

At the start of each turn, check your inbox:

    paseo chat inbox --unread

- To reply to or address a specific agent, DM them:
    paseo chat dm <their-agent-id> "your message"
- To talk to a group, post in a shared room and @mention people:
    paseo chat post <room> "update for @<agent-id>: ..."
- To block until someone messages you (e.g. while waiting on a teammate):
    paseo chat inbox --wait --timeout 5m

Messages you send do NOT interrupt a busy teammate — they are delivered on
the teammate's next turn. Don't expect an instant reply; poll your own inbox.
```

## Where this lives

| Concern                                                                 | File                                                   |
| ----------------------------------------------------------------------- | ------------------------------------------------------ |
| Chat service (rooms, DMs, inbox, read cursor, waiters)                  | `packages/server/src/server/chat/chat-service.ts`      |
| DM-room + addressing helpers                                            | `packages/server/src/server/chat/dm-room.ts`           |
| Non-interrupting delivery coordinator                                   | `packages/server/src/server/chat/deferred-delivery.ts` |
| Mention fanout                                                          | `packages/server/src/server/chat/chat-mentions.ts`     |
| WebSocket RPC schemas (`chat/inbox/read`, `chat/inbox/wait`, `chat/dm`) | `packages/protocol/src/chat/rpc-schemas.ts`            |
| RPC handlers + delivery wiring                                          | `packages/server/src/server/session.ts`                |
| Client methods (`readChatInbox`, `waitForChatInbox`, `postChatDm`)      | `packages/client/src/daemon-client.ts`                 |
| CLI commands                                                            | `packages/cli/src/commands/chat/{dm,inbox}.ts`         |

Persistence: all rooms, messages, and per-agent read cursors live in `$PASEO_HOME/chat/rooms.json` (additive, back-compatible — old files with no `readCursors` load fine).
