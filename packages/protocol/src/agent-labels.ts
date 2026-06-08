export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

/**
 * jj workspace name for an agent provisioned into a jj workspace. Lets the
 * megamerge orchestrator reference the workspace head as the revset `"<name>@"`
 * and surfaces the name in `list_agents` / `create_agent` output.
 */
export const JJ_WORKSPACE_LABEL = "paseo.jj-workspace";

export interface AgentLabelSource {
  labels?: Record<string, unknown> | null;
}

export function getParentAgentIdFromLabels(labels: Record<string, unknown> | null | undefined) {
  const parentAgentId = labels?.[PARENT_AGENT_ID_LABEL];
  return typeof parentAgentId === "string" && parentAgentId.trim().length > 0
    ? parentAgentId.trim()
    : null;
}

export function isDelegatedAgent(agent: AgentLabelSource): boolean {
  return getParentAgentIdFromLabels(agent.labels) !== null;
}
