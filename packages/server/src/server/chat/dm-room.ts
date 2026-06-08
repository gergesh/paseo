const DM_PREFIX = "dm:";

export function dmRoomName(agentA: string, agentB: string): string {
  return `${DM_PREFIX}${[agentA.trim(), agentB.trim()].sort().join("+")}`;
}
