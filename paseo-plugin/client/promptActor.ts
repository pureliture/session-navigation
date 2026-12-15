import type { Row } from "../shared/sessionNav";
import type { TimelineHistoryHandle } from "./timelineHistory";

export function agentPrompt(item: Record<string, unknown> | undefined): { callId: string; text: string } | null {
  if (item?.type !== "tool_call" || item.name !== "agent_message") return null;
  const message =
    typeof item.agentMessage === "object" && item.agentMessage !== null
      ? (item.agentMessage as Record<string, unknown>)
      : undefined;
  const sender =
    typeof message?.sender === "object" && message.sender !== null
      ? (message.sender as Record<string, unknown>)
      : undefined;
  if (
    typeof sender?.id !== "string" ||
    !sender.id.trim() ||
    typeof item.callId !== "string" ||
    !item.callId ||
    typeof message?.text !== "string"
  ) {
    return null;
  }
  return { callId: item.callId, text: message.text };
}

// This is Paseo's message role, not proof of authorship: unattributed API/CLI prompts are Human.
export function promptLabel(row: Row): "Human" | "Agent" {
  return row.agent_message_call_id ? "Agent" : "Human";
}

export function latestPromptCallId(entries: readonly { item?: unknown }[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i].item;
    if (!item || typeof item !== "object" || !("type" in item)) continue;
    if (item.type === "user_message") return null;
    const agent = agentPrompt(item as Record<string, unknown>);
    if (agent) return agent.callId;
  }
  return null;
}

export async function readLastPromptCallId(timeline: TimelineHistoryHandle): Promise<string | null> {
  const options = {
    direction: "tail",
    limit: 1,
    wholeTurns: true,
    projection: "canonical",
  } as const;
  const page = await timeline.refetch(options);
  if (page.error) throw new Error(page.error);
  return latestPromptCallId(page.entries);
}

export function withPromptActors(rows: Row[], actors: ReadonlyMap<string, string>): Row[] {
  if (!actors.size) return rows;
  return rows.map((row) => {
    const callId = row.kind === "user" && row.item_id ? actors.get(row.item_id) : undefined;
    return callId ? { ...row, agent_message_call_id: callId } : row;
  });
}
