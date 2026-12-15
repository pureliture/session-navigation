import { expect, test } from "bun:test";
import { buildFallbackTimelineRows, mergeHermesTimelineRows } from "./fallbackTimeline";
import { buildGroupedRows } from "./outlineGrouping";
import { stabilizeRows } from "./outlineWindow";
import { historyContainsRow } from "./chatNavigation";
import { previewContent } from "./previewContent";
import { promptLabel, latestPromptCallId, withPromptActors, readLastPromptCallId } from "./promptActor";

const callId = "paseo-agent-message:d1";
const peer = {
  seqStart: 4,
  item: {
    type: "tool_call",
    name: "agent_message",
    callId,
    agentMessage: { event: "message", sender: { id: "worker" }, text: "review" },
  },
};
const human = {
  seqStart: 5,
  item: { type: "user_message", messageId: "m", text: "agent_message <paseo-message kind=\"agent-message\"/>" },
};

test("peer prompt is a navigable, standalone read-only prompt", () => {
  const rows = buildFallbackTimelineRows([peer]);
  expect(buildGroupedRows(rows, {}, {}).map((x) => x.type)).toEqual(["user"]);
  expect(rows[0]).toMatchObject({ message_text: "review", item_id: callId, manageable: false, daemon_timeline_seq: 4 });
  expect(promptLabel(rows[0])).toBe("Agent");
  expect(previewContent(rows[0]).subtitle).toBe("Agent");
  expect(historyContainsRow({ entries: [peer], complete: true }, rows[0])).toBe(true);
});

test("user is Human regardless of ID or content", () => {
  for (const clientMessageId of [undefined, "msg_42", "other"]) {
    const [r] = buildFallbackTimelineRows([{ item: { ...human.item, clientMessageId } }]);
    expect(promptLabel(r)).toBe("Human");
    expect(previewContent(r).subtitle).toBe("Human");
  }
});

test("ordinary tools and lifecycle notifications are not prompts", () => {
  for (const item of [
    { ...peer.item, agentMessage: { text: "a" } },
    { ...peer.item, name: "agent_finished" },
    { ...peer.item, name: "read" },
  ]) {
    expect(buildFallbackTimelineRows([{ item }])[0].kind).toBe("tool");
  }
});

test("last delivery in the turn wins; ignore assistant and tools", async () => {
  expect(latestPromptCallId([peer, human])).toBeNull();
  expect(
    latestPromptCallId([human, peer, { item: { type: "assistant_message" } }, { item: { type: "tool_call", name: "read" } }]),
  ).toBe(callId);
  const result = await readLastPromptCallId({
    refetch: async (options) => {
      expect(options).toMatchObject({ direction: "tail", limit: 1, wholeTurns: true, projection: "canonical" });
      return { entries: [peer] };
    },
  } as any);
  expect(result).toBe(callId);
});

test("managed role changes preserve identity, cache and search isolation", () => {
  const [r] = buildFallbackTimelineRows([human]);
  const older = { ...r, item_id: "older" };
  const rows = [older, r];
  const actors = new Map([["m", callId]]);
  const next = withPromptActors(rows, actors);
  expect(next[0]).toBe(older);
  expect(next[1].item_id).toBe("m");
  expect(promptLabel(stabilizeRows(rows, next)[1])).toBe("Agent");
  expect(withPromptActors([older], actors)[0]).toBe(older);
  expect(promptLabel(r)).toBe("Human");
  const nextTurn = { ...r, item_id: "later" };
  const retained = withPromptActors([...rows, nextTurn], actors);
  expect(retained.map(promptLabel)).toEqual(["Human", "Agent", "Human"]);
});

test("Hermes matching prompt retains managed id and actor", () => {
  const [r] = buildFallbackTimelineRows([peer]);
  const managed = { ...r, agent_message_call_id: undefined, item_id: "managed", tool_call_id: "", manageable: true };
  const joined = mergeHermesTimelineRows([managed], [r], [], "hermes:s", true);
  expect(joined).toHaveLength(1);
  expect(joined[0].item_id).toBe("managed");
  expect(promptLabel(joined[0])).toBe("Agent");
});
