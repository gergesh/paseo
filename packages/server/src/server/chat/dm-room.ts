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
