import { expect, test } from "bun:test";
import { QueryClient, onlineManager } from "@tanstack/react-query";
import type { ClientJumpDiagnostic, Row } from "../shared/sessionNav";
import { cancelChatNavigation, historyContainsRow, identityMatches, OUTLINE_RAIL_IDLE_FALLBACK_MS, parseRgb, scrollToMessageInChat, visibleChatValues } from "./chatNavigation";
import { readTimelineHistory } from "./timelineHistory";

class Element {
  children: Element[] = [];
  parent?: Element;
  style: Record<string, string> = {};
  scrolled = false;
  onClick?: () => void;
  onEvent?: (event: { type: string; deltaY?: number }) => void;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  constructor(public attrs: Record<string, string> = {}, public textContent = "") {}
  add(...nodes: Element[]) {
    for (const node of nodes) { node.parent = this; this.children.push(node); }
    return this;
  }
  getAttribute(name: string) { return this.attrs[name] ?? null; }
  matches(selector: string): boolean {
    return selector.split(",").some((part) =>
      [...part.matchAll(/\[([^=\]^]+)(?:(\^)?="([^"]*)")?\]/g)].every(([, name, prefix, value]) => {
        const actual = this.attrs[name];
        if (value === undefined) return actual !== undefined;
        return prefix === "^" ? actual?.startsWith(value) === true : actual === value;
      }));
  }
  querySelectorAll(selector: string): Element[] {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector: string): Element | null {
    return this.matches(selector) ? this : this.parent?.closest(selector) ?? null;
  }
  contains(other: Element): boolean {
    return other === this || this.children.some((child) => child === other || child.contains(other));
  }
  compareDocumentPosition(other: Element) {
    let root: Element = this;
    while (root.parent) root = root.parent;
    const nodes = [root, ...root.querySelectorAll("[data-history-row-id], [data-testid]")];
    return nodes.indexOf(other) > nodes.indexOf(this) ? 4 : 2;
  }
  listenerAdds = 0;
  listenerRemovals = 0;
  listeners = new Map<string, Set<(event: any) => void>>();
  addEventListener(type: string, listener: (event: any) => void, _options?: unknown) {
    let listeners = this.listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(type, listeners);
    }
    if (!listeners.has(listener)) {
      listeners.add(listener);
      this.listenerAdds++;
    }
  }
  removeEventListener(type: string, listener: (event: any) => void) {
    if (this.listeners.get(type)?.delete(listener)) this.listenerRemovals++;
  }
  listenerCount(type?: string): number {
    if (type !== undefined) return this.listeners.get(type)?.size ?? 0;
    return [...this.listeners.values()].reduce((count, listeners) => count + listeners.size, 0);
  }
  click() { this.onClick?.(); }
  dispatchEvent(event: { type: string; deltaY?: number; isTrusted?: boolean; key?: string; target?: any }) {
    this.onEvent?.(event);
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event);
    return true;
  }
  scrollTo({ top }: { top: number }) { this.scrollTop = top; }
  scrollIntoView() { this.scrolled = true; }
}

function outlineRailHarness(seqs: number[]) {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const rail = new Element({ "data-testid": "chat-outline-rail" });
  const clicked: number[] = [];
  const ticks = seqs.map((seq) => {
    const tick = new Element({ "data-testid": `chat-outline-tick-${seq}` });
    tick.onClick = () => { clicked.push(seq); };
    return tick;
  });
  rail.add(...ticks);
  const surface = new Element().add(root, rail);
  const doc = new Element().add(surface);
  return { root, rail, ticks, clicked, surface, doc };
}

function stalledAnimationFrameView() {
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
  let rafCalls = 0;
  const view = {
    requestAnimationFrame: (_callback: () => void) => {
      rafCalls++;
      return rafCalls;
    },
    setTimeout: (callback: () => void, ms = 0) => {
      const timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timers.length;
    },
    clearTimeout: (id: number) => {
      const timer = timers[id - 1];
      if (timer) timer.cleared = true;
    },
  };
  return { view, timers, rafCalls: () => rafCalls };
}

test("hidden retained chat root is unavailable and its rail or scroll is not touched", async () => {
  const target: Row = {
    ...row("hidden-prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Hidden prompt twenty unique long text",
    message_text: "Hidden prompt twenty unique long text",
  };
  const hiddenRoot = new Element({ "data-testid": "agent-chat-scroll" });
  hiddenRoot.scrollHeight = 1000;
  hiddenRoot.clientHeight = 100;
  hiddenRoot.scrollTop = 500;
  hiddenRoot.add(new Element({ "data-message-id": "hidden-prompt-20" }, "Hidden prompt twenty unique long text"));
  const hiddenRail = new Element({ "data-testid": "chat-outline-rail" });
  const hiddenTick = new Element({ "data-testid": "chat-outline-tick-20" });
  let clicks = 0;
  hiddenTick.onClick = () => { clicks++; };
  hiddenRail.add(hiddenTick);
  const hiddenPane = new Element({ "aria-hidden": "true" }).add(hiddenRoot, hiddenRail);
  const visibleRoot = new Element({ "data-testid": "agent-chat-scroll" });
  const visiblePane = new Element().add(visibleRoot);
  const doc = new Element().add(hiddenPane, visiblePane);
  expect(await scrollToMessageInChat(target, [target], {
    document: doc,
    targetSeq: 20,
    getHistory: async () => ({ entries: [], complete: true }),
  })).toBe(false);
  expect(clicks).toBe(0);
  expect(hiddenRoot.scrollTop).toBe(500);
});

test("outline rail fast path clicks the exact prompt tick and finishes without pagination movement", async () => {
  const target: Row = {
    ...row("prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Prompt twenty unique long text",
    message_text: "Prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  h.root.scrollHeight = 1000;
  h.root.clientHeight = 100;
  h.root.scrollTop = 500;
  const targetNode = new Element({ "data-message-id": "prompt-20" }, "Prompt twenty unique long text");
  h.ticks[1].onClick = () => {
    h.clicked.push(20);
    h.ticks[1].attrs["aria-selected"] = "true";
    h.root.add(targetNode);
  };
  let waits = 0;
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    afterLoad: async () => { waits++; },
  })).toBe(true);
  expect(h.clicked).toEqual([20]);
  expect(targetNode.scrolled).toBe(true);
  expect(h.root.scrollTop).toBe(500);
  expect(waits).toBe(1);
});

test("outline rail fast path records structural success timing diagnostics", async () => {
  const target: Row = {
    ...row("prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Prompt twenty unique long text",
    message_text: "Prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  const targetNode = new Element({ "data-message-id": "prompt-20" }, "Prompt twenty unique long text");
  h.ticks[1].onClick = () => {
    h.clicked.push(20);
    h.ticks[1].attrs["aria-selected"] = "true";
    h.root.add(targetNode);
  };
  let clock = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    now: () => clock,
    afterLoad: async () => { clock += 25; },
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(true);
  expect(reported).toHaveLength(1);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.ok).toBe(true);
  expect(entry.duration_ms).toBe(25);
  expect(entry.row_count).toBe(1);
  expect(entry.rail.target_seq).toBe(20);
  expect(entry.rail.tick_count).toBe(3);
  expect(entry.rail.tick_found).toBe(true);
  expect(entry.rail.tick_seq).toBe(20);
  expect(entry.rail.click_at_ms).toBe(0);
  expect(entry.rail.mount_detected).toBe(true);
  expect(entry.rail.mount_detected_at_ms).toBe(0);
  expect(entry.rail.mount_timed_out).toBe(false);
  expect(entry.rail.mount_timeout_ms).toBe(4000);
  expect(entry.rail.target_exact_tick).toBe(true);
  expect(entry.rail.tick_active_initially).toBe(false);
  expect(entry.rail.arrival_mode).toBe("active-tick");
  expect(entry.rail.arrival_detected).toBe(true);
  expect(entry.rail.arrival_detected_at_ms).toBe(0);
  expect(entry.rail.arrival_timed_out).toBe(false);
  expect(entry.rail.arrival_timeout_ms).toBe(4000);
  expect(entry.rail.settle_ms).toBe(25);
  expect(entry.rail.navigate_ms).toBe(0);
  expect(entry.rail.rail_phase_ms).toBe(25);
  expect(entry.rail.fallback_ms).toBeUndefined();
  expect(entry.rail.result).toBe("rail-success");
  expect(entry.rail.final_result).toBe("jump-success");
  expect(entry.rail.total_ms).toBe(25);
  expect(JSON.stringify(entry)).not.toContain("Prompt twenty");
  expect(JSON.stringify(entry)).not.toContain("prompt-20");
});

test("outline rail fast path chooses the preceding prompt on an exact distance tie", async () => {
  const target: Row = {
    ...row("assistant-25", "assistant"),
    timeline_index: 25,
    summary_line: "Assistant twenty five unique long text",
    message_text: "Assistant twenty five unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  const targetNode = new Element({ "data-message-id": "assistant-25" }, "Assistant twenty five unique long text");
  h.ticks[1].onClick = () => { h.clicked.push(20); h.root.add(targetNode); };
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 25,
    afterLoad: async () => {},
  })).toBe(true);
  expect(h.clicked).toEqual([20]);
  expect(targetNode.scrolled).toBe(true);
});

test("outline rail fast path chooses a nearer following prompt when it is closest", async () => {
  const target: Row = {
    ...row("assistant-27", "assistant"),
    timeline_index: 27,
    summary_line: "Assistant twenty seven unique long text",
    message_text: "Assistant twenty seven unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  const targetNode = new Element({ "data-message-id": "assistant-27" }, "Assistant twenty seven unique long text");
  h.ticks[2].onClick = () => { h.clicked.push(30); h.root.add(targetNode); };
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 27,
    afterLoad: async () => {},
  })).toBe(true);
  expect(h.clicked).toEqual([30]);
  expect(targetNode.scrolled).toBe(true);
});

test("exact prompt active tick without target DOM is not a successful arrival", async () => {
  const target: Row = {
    ...row("prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Prompt twenty unique long text",
    message_text: "Prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  h.ticks[1].onClick = () => {
    h.clicked.push(20);
    h.ticks[1].attrs["aria-selected"] = "true";
  };
  let clock = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    now: () => clock,
    afterLoad: async () => { clock += 100; },
    getHistory: async () => ({ entries: [], complete: true }),
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(false);
  expect(h.clicked).toEqual([20]);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.mount_detected).toBe(false);
  expect(entry.rail.arrival_detected).toBe(false);
  expect(entry.rail.idle_fallback).toBe(true);
  expect(entry.rail.idle_fallback_at_ms).toBe(OUTLINE_RAIL_IDLE_FALLBACK_MS);
  expect(entry.rail.result).toBe("rail-idle-fallback");
});

test("exact prompt target mount succeeds promptly even when the active tick never turns on", async () => {
  const target: Row = {
    ...row("inactive-tick-prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Inactive tick prompt twenty unique long text",
    message_text: "Inactive tick prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  const targetNode = new Element({ "data-message-id": "inactive-tick-prompt-20" }, "Inactive tick prompt twenty unique long text");
  let waits = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    afterLoad: async () => {
      waits++;
      if (waits === 1) h.root.add(targetNode);
    },
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(true);
  expect(h.clicked).toEqual([20]);
  expect(waits).toBe(2);
  expect(h.ticks[1].attrs["aria-selected"]).toBeUndefined();
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.active_tick_observed).toBeUndefined();
  expect(entry.rail.mount_detected).toBe(true);
  expect(entry.rail.arrival_detected).toBe(true);
  expect(entry.rail.result).toBe("rail-success");
});

test("exact prompt active arrival is rechecked after settling", async () => {
  const target: Row = {
    ...row("transient-prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Transient prompt twenty unique long text",
    message_text: "Transient prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  const targetNode = new Element({ "data-message-id": "transient-prompt-20" }, "Transient prompt twenty unique long text");
  let waits = 0;
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    afterLoad: async () => {
      waits++;
      if (waits === 1 || waits === 3) h.ticks[1].attrs["aria-selected"] = "true";
      if (waits === 2) delete h.ticks[1].attrs["aria-selected"];
      if (waits === 3) h.root.add(targetNode);
    },
  })).toBe(true);
  expect(h.clicked).toEqual([20]);
  expect(waits).toBe(4);
});

test("exact active tick settle is bounded when requestAnimationFrame never calls back", async () => {
  const target: Row = {
    ...row("stalled-raf-prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Stalled frame prompt twenty unique long text",
    message_text: "Stalled frame prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  const stalled = stalledAnimationFrameView();
  (h.doc as any).defaultView = stalled.view;
  const targetNode = new Element({ "data-message-id": "stalled-raf-prompt-20" }, "Stalled frame prompt twenty unique long text");
  h.ticks[1].onClick = () => {
    h.clicked.push(20);
    h.ticks[1].attrs["aria-selected"] = "true";
    h.root.add(targetNode);
  };
  const promise = scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
  });
  expect(stalled.rafCalls()).toBe(1);
  expect(stalled.timers).toHaveLength(1);
  expect(stalled.timers[0].ms).toBe(150);
  stalled.timers[0].callback();
  expect(await promise).toBe(true);
  expect(h.clicked).toEqual([20]);
});

test("active tick settle cannot carry success past the rail deadline", async () => {
  const target: Row = {
    ...row("deadline-prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Deadline prompt twenty unique long text",
    message_text: "Deadline prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  const stalled = stalledAnimationFrameView();
  (h.doc as any).defaultView = stalled.view;
  let clock = 0;
  const reported: ClientJumpDiagnostic[] = [];
  h.ticks[1].onClick = () => {
    h.clicked.push(20);
    clock = 3900;
    h.ticks[1].attrs["aria-selected"] = "true";
  };
  const promise = scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    now: () => clock,
    getHistory: async () => ({ entries: [], complete: true }),
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  });
  expect(stalled.timers).toHaveLength(1);
  expect(stalled.timers[0].ms).toBe(100);
  clock += stalled.timers[0].ms;
  stalled.timers[0].callback();
  expect(await promise).toBe(false);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.result).toBe("rail-timeout-fallback");
  expect(entry.rail.arrival_detected).toBe(false);
  expect(entry.rail.arrival_timed_out).toBe(true);
  expect(entry.rail.arrival_timeout_at_ms).toBe(4000);
});

test("row mount settle cannot carry success past the rail deadline", async () => {
  const target: Row = {
    ...row("deadline-assistant-25", "assistant"),
    timeline_index: 25,
    summary_line: "Deadline assistant twenty five unique long text",
    message_text: "Deadline assistant twenty five unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  const stalled = stalledAnimationFrameView();
  (h.doc as any).defaultView = stalled.view;
  const targetNode = new Element({ "data-message-id": "deadline-assistant-25" }, "Deadline assistant twenty five unique long text");
  let clock = 0;
  const reported: ClientJumpDiagnostic[] = [];
  h.ticks[1].onClick = () => {
    h.clicked.push(20);
    clock = 3900;
    h.root.add(targetNode);
  };
  const promise = scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 25,
    now: () => clock,
    getHistory: async () => ({ entries: [], complete: true }),
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  });
  expect(stalled.timers).toHaveLength(1);
  expect(stalled.timers[0].ms).toBe(100);
  clock += stalled.timers[0].ms;
  stalled.timers[0].callback();
  expect(await promise).toBe(false);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.result).toBe("rail-timeout-fallback");
  expect(entry.rail.mount_timed_out).toBe(true);
  expect(entry.rail.mount_timeout_at_ms).toBe(4000);
  expect(entry.rail.arrival_timed_out).toBe(true);
});

test("cancellation resolves a stalled animation frame settle without its timer", async () => {
  const target: Row = {
    ...row("cancel-stalled-raf-prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Cancel stalled frame prompt twenty unique long text",
    message_text: "Cancel stalled frame prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  const stalled = stalledAnimationFrameView();
  (h.doc as any).defaultView = stalled.view;
  h.ticks[1].onClick = () => {
    h.clicked.push(20);
    h.ticks[1].attrs["aria-selected"] = "true";
  };
  const reported: ClientJumpDiagnostic[] = [];
  const promise = scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  });
  expect(stalled.timers).toHaveLength(1);
  cancelChatNavigation();
  expect(await promise).toBe(false);
  stalled.timers[0].callback();
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.result).toBe("rail-cancelled");
  expect(entry.rail.final_result).toBe("jump-cancelled");
  expect(entry.rail.arrival_detected).toBe(false);
});

test("a nearby active tick is not arrival evidence for a non-exact prompt target", async () => {
  const target: Row = {
    ...row("prompt-20-missing", "user"),
    timeline_index: 20,
    summary_line: "Missing prompt twenty unique long text",
    message_text: "Missing prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 30]);
  h.ticks[0].onClick = () => {
    h.clicked.push(10);
    h.ticks[0].attrs["aria-selected"] = "true";
  };
  let clock = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    now: () => clock,
    afterLoad: async () => { clock += 100; },
    getHistory: async () => ({ entries: [], complete: true }),
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(false);
  expect(h.clicked).toEqual([10]);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.target_exact_tick).toBe(false);
  expect(entry.rail.arrival_mode).toBe("row-mount");
  expect(entry.rail.arrival_detected).toBe(false);
  expect(entry.rail.arrival_timed_out).toBe(false);
  expect(entry.rail.idle_fallback).toBe(true);
  expect(entry.rail.result).toBe("rail-idle-fallback");
});

test("an exact prompt tick active before the click is not stale arrival evidence", async () => {
  const target: Row = {
    ...row("stale-prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Stale prompt twenty unique long text",
    message_text: "Stale prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  h.ticks[1].attrs["aria-selected"] = "true";
  let clock = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    now: () => clock,
    afterLoad: async () => { clock += 100; },
    getHistory: async () => ({ entries: [], complete: true }),
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(false);
  expect(h.clicked).toEqual([20]);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.target_exact_tick).toBe(true);
  expect(entry.rail.tick_active_initially).toBe(true);
  expect(entry.rail.arrival_mode).toBe("row-mount");
  expect(entry.rail.arrival_detected).toBe(false);
  expect(entry.rail.mount_timed_out).toBe(false);
  expect(entry.rail.arrival_timed_out).toBe(false);
  expect(entry.rail.idle_fallback).toBe(true);
  expect(entry.rail.result).toBe("rail-idle-fallback");
});

test("cancelling while waiting for exact active tick arrival prevents stale success", async () => {
  const target: Row = {
    ...row("cancel-prompt-20", "user"),
    timeline_index: 20,
    summary_line: "Cancel prompt twenty unique long text",
    message_text: "Cancel prompt twenty unique long text",
  };
  const h = outlineRailHarness([10, 20, 30]);
  let waits = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    afterLoad: async () => {
      waits++;
      if (waits === 1) {
        h.ticks[1].attrs["aria-selected"] = "true";
        cancelChatNavigation();
      }
    },
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(false);
  expect(h.clicked).toEqual([20]);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.result).toBe("rail-cancelled");
  expect(entry.rail.final_result).toBe("jump-cancelled");
  expect(entry.rail.arrival_detected).toBe(false);
});

test("system row rail mount requires DOM evidence when the row is absent", async () => {
  const target: Row = {
    ...row("system-absent", "user"),
    timeline_index: 25,
    message_text: '<paseo-system message-id="sys-absent">Agent notice</paseo-system>',
    summary_line: "Agent notice",
  };
  const h = outlineRailHarness([10, 20]);
  let clock = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 25,
    now: () => clock,
    afterLoad: async () => { clock += 100; },
    getHistory: async () => ({ entries: [], complete: true }),
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(false);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.mount_detected).toBe(false);
  expect(entry.rail.arrival_detected).toBe(false);
  expect(entry.rail.idle_fallback).toBe(true);
  expect(entry.rail.result).toBe("rail-idle-fallback");
});

test("system row rail mount rejects a group containing only another member", async () => {
  const target: Row = {
    ...row("system-present", "user"),
    timeline_index: 25,
    message_text: '<paseo-system message-id="sys-present">Agent notice</paseo-system>',
    summary_line: "Agent notice",
  };
  const member: Row = {
    ...row("system-tool-member", "tool"),
    item_id: "call-system-member",
    tool_call_id: "call-system-member",
    timeline_index: 26,
  };
  const rows = [target, member];
  const h = outlineRailHarness([10, 20]);
  h.ticks[1].onClick = () => {
    h.clicked.push(20);
    const group = new Element({ "data-testid": "tool-call-group" });
    group.add(new Element({ "data-message-id": "call-system-member" }, "member"));
    h.root.add(group);
  };
  let clock = 0;
  expect(await scrollToMessageInChat(target, rows, {
    document: h.doc,
    targetSeq: 25,
    now: () => clock,
    afterLoad: async () => { clock += 100; },
    getHistory: async () => ({ entries: [], complete: true }),
  })).toBe(false);
});

test("system row rail mount accepts target-specific identity inside its group", async () => {
  const target: Row = {
    ...row("system-present", "user"),
    timeline_index: 25,
    message_text: '<paseo-system message-id="sys-present">Agent notice</paseo-system>',
    summary_line: "Agent notice",
  };
  const h = outlineRailHarness([10, 20]);
  h.ticks[1].onClick = () => {
    h.clicked.push(20);
    const group = new Element({ "data-testid": "tool-call-group" });
    group.add(new Element({ "data-message-id": "paseo-agent-message:sys-present" }, "target"));
    h.root.add(group);
  };
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 25,
    afterLoad: async () => {},
  })).toBe(true);
});

test("outline rail fast path uses the first prompt when the target predates every tick", async () => {
  const target: Row = {
    ...row("prompt-5", "user"),
    timeline_index: 5,
    summary_line: "Prompt five unique long text",
    message_text: "Prompt five unique long text",
  };
  const h = outlineRailHarness([10, 20]);
  const targetNode = new Element({ "data-message-id": "prompt-5" }, "Prompt five unique long text");
  h.ticks[0].onClick = () => { h.clicked.push(10); h.root.add(targetNode); };
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 5,
    afterLoad: async () => {},
  })).toBe(true);
  expect(h.clicked).toEqual([10]);
  expect(targetNode.scrolled).toBe(true);
});

test("missing outline rail keeps the pagination seek path available", async () => {
  const target: Row = {
    ...row("seek-target", "user"),
    timeline_index: 20,
    summary_line: "Seek target unique long text",
    message_text: "Seek target unique long text",
  };
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 1000;
  root.clientHeight = 100;
  root.scrollTop = 500;
  const doc = new Element().add(root);
  const targetNode = new Element({ "data-message-id": "seek-target" }, "Seek target unique long text");
  let rounds = 0;
  expect(await scrollToMessageInChat(target, [target], {
    document: doc,
    targetSeq: 20,
    afterLoad: async () => {
      rounds++;
      if (rounds === 2) root.add(targetNode);
    },
  })).toBe(true);
  expect(rounds).toBe(2);
  expect(targetNode.scrolled).toBe(true);
});

test("outline rail without ticks records a no-tick fallback diagnostic", async () => {
  const target: Row = {
    ...row("no-tick-target", "user"),
    timeline_index: 20,
    summary_line: "No tick target unique long text",
    message_text: "No tick target unique long text",
  };
  const h = outlineRailHarness([]);
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    now: () => 0,
    getHistory: async () => ({ entries: [], complete: true }),
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(false);
  expect(h.clicked).toEqual([]);
  expect(reported).toHaveLength(1);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.ok).toBe(false);
  expect(entry.error_code).toBe("rail-no-tick-fallback");
  expect(entry.rail.target_seq).toBe(20);
  expect(entry.rail.tick_count).toBe(0);
  expect(entry.rail.tick_found).toBe(false);
  expect(entry.rail.tick_seq).toBeUndefined();
  expect(entry.rail.mount_detected).toBe(false);
  expect(entry.rail.mount_timed_out).toBe(false);
  expect(entry.rail.rail_phase_ms).toBe(0);
  expect(entry.rail.fallback_ms).toBe(0);
  expect(entry.rail.result).toBe("rail-no-tick-fallback");
  expect(entry.rail.final_result).toBe("jump-failure");
  expect(entry.rail.total_ms).toBe(0);
});

test("unproductive outline rail click falls back early and still reaches the target through pagination", async () => {
  const target: Row = {
    ...row("late-target", "user"),
    timeline_index: 20,
    summary_line: "Late target unique long text",
    message_text: "Late target unique long text",
  };
  const rows = [
    target,
    { ...row("later-user", "user"), timeline_index: 30, summary_line: "Later user unique long text", message_text: "Later user unique long text" },
    { ...row("later-assistant", "assistant"), timeline_index: 31, summary_line: "Later assistant unique long text", message_text: "Later assistant unique long text" },
  ];
  const h = outlineRailHarness([10, 20]);
  h.root.scrollHeight = 1000;
  h.root.clientHeight = 100;
  h.root.scrollTop = 500;
  const targetNode = new Element({ "data-message-id": "late-target" }, "Late target unique long text");
  let clock = 0;
  let rounds = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, rows, {
    document: h.doc,
    targetSeq: 20,
    now: () => clock,
    afterLoad: async () => {
      rounds++;
      clock += 100;
      if (rounds === 11) h.root.add(targetNode);
    },
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(true);
  expect(h.clicked).toEqual([20]);
  expect(rounds).toBeGreaterThanOrEqual(11);
  expect(targetNode.scrolled).toBe(true);
  expect(reported).toHaveLength(1);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.ok).toBe(true);
  expect(entry.error_code).toBeUndefined();
  expect(entry.duration_ms).toBe(1100);
  expect(entry.rail.target_seq).toBe(20);
  expect(entry.rail.tick_count).toBe(2);
  expect(entry.rail.tick_found).toBe(true);
  expect(entry.rail.tick_seq).toBe(20);
  expect(entry.rail.click_at_ms).toBe(0);
  expect(entry.rail.mount_detected).toBe(false);
  expect(entry.rail.mount_detected_at_ms).toBeUndefined();
  expect(entry.rail.mount_timed_out).toBe(false);
  expect(entry.rail.mount_timeout_at_ms).toBeUndefined();
  expect(entry.rail.mount_timeout_ms).toBe(4000);
  expect(entry.rail.target_exact_tick).toBe(true);
  expect(entry.rail.tick_active_initially).toBe(false);
  expect(entry.rail.arrival_mode).toBe("active-tick");
  expect(entry.rail.arrival_detected).toBe(false);
  expect(entry.rail.arrival_timed_out).toBe(false);
  expect(entry.rail.arrival_timeout_at_ms).toBeUndefined();
  expect(entry.rail.arrival_timeout_ms).toBe(4000);
  expect(entry.rail.idle_timeout_ms).toBe(OUTLINE_RAIL_IDLE_FALLBACK_MS);
  expect(entry.rail.idle_fallback).toBe(true);
  expect(entry.rail.idle_fallback_at_ms).toBe(OUTLINE_RAIL_IDLE_FALLBACK_MS);
  expect(entry.rail.progress_events).toBe(0);
  expect(entry.rail.rail_phase_ms).toBe(OUTLINE_RAIL_IDLE_FALLBACK_MS);
  expect(entry.rail.fallback_ms).toBe(1100 - OUTLINE_RAIL_IDLE_FALLBACK_MS);
  expect(entry.rail.result).toBe("rail-idle-fallback");
  expect(entry.rail.final_result).toBe("jump-success");
  expect(entry.rail.total_ms).toBe(1100);
});

test("sustained row identity progress prevents idle fallback before a target mount", async () => {
  const target: Row = {
    ...row("progress-target", "user"),
    timeline_index: 20,
    summary_line: "Progress target unique long text",
    message_text: "Progress target unique long text",
  };
  const h = outlineRailHarness([10, 20]);
  const progressNode = new Element({ "data-message-id": "rail-progress-0" }, "loading row");
  h.root.add(progressNode);
  const targetNode = new Element({ "data-message-id": "progress-target" }, "Progress target unique long text");
  let clock = 0;
  let progressNodes = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    now: () => clock,
    afterLoad: async () => {
      clock += 100;
      if (clock <= 800) {
        progressNodes++;
        progressNode.attrs["data-message-id"] = `rail-progress-${progressNodes}`;
      }
      if (clock === 900) h.root.add(targetNode);
    },
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(true);
  expect(h.clicked).toEqual([20]);
  expect(targetNode.scrolled).toBe(true);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.mount_detected).toBe(true);
  expect(entry.rail.mount_detected_at_ms).toBe(900);
  expect(entry.rail.idle_fallback).toBeUndefined();
  expect(entry.rail.progress_events).toBeGreaterThan(0);
  expect(entry.rail.result).toBe("rail-success");
  expect(entry.rail.rail_phase_ms).toBe(1000);
  expect(entry.rail.total_ms).toBe(1000);
});

test("continued scroll progress allows a late target mount within the hard cap", async () => {
  const target: Row = {
    ...row("late-scroll-target", "user"),
    timeline_index: 20,
    summary_line: "Late scroll target unique long text",
    message_text: "Late scroll target unique long text",
  };
  const h = outlineRailHarness([10, 20]);
  h.root.scrollHeight = 4000;
  h.root.clientHeight = 100;
  h.root.scrollTop = 0;
  const targetNode = new Element({ "data-message-id": "late-scroll-target" }, "Late scroll target unique long text");
  let clock = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 20,
    now: () => clock,
    afterLoad: async () => {
      clock += 100;
      if (clock < 2500) h.root.scrollTop += 10;
      if (clock === 2500) h.root.add(targetNode);
    },
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(true);
  expect(h.clicked).toEqual([20]);
  expect(targetNode.scrolled).toBe(true);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.mount_detected).toBe(true);
  expect(entry.rail.mount_detected_at_ms).toBe(2500);
  expect(entry.rail.idle_fallback).toBeUndefined();
  expect(entry.rail.progress_events).toBeGreaterThan(0);
  expect(entry.rail.result).toBe("rail-success");
  expect(entry.rail.rail_phase_ms).toBe(2600);
  expect(entry.rail.total_ms).toBe(2600);
});

test("continued rail progress does not extend the hard mount timeout", async () => {
  const target: Row = {
    ...row("never-mounting-target", "assistant"),
    timeline_index: 25,
    summary_line: "Never mounting target unique long text",
    message_text: "Never mounting target unique long text",
  };
  const h = outlineRailHarness([10, 20]);
  h.root.scrollHeight = 4000;
  h.root.clientHeight = 100;
  h.root.scrollTop = 0;
  let clock = 0;
  const reported: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(target, [target], {
    document: h.doc,
    targetSeq: 25,
    now: () => clock,
    afterLoad: async () => {
      if (clock < 3900) h.root.scrollTop += 10;
      clock += 100;
    },
    getHistory: async () => ({ entries: [], complete: true }),
    reportSeekDiagnostic: (entry) => { reported.push(entry); },
  })).toBe(false);
  expect(h.clicked).toEqual([20]);
  const entry = reported[0];
  if (entry.op !== "chatJump.outlineRail") throw new Error("expected outline rail diagnostic");
  expect(entry.rail.idle_fallback).toBeUndefined();
  expect(entry.rail.progress_events).toBeGreaterThan(0);
  expect(entry.rail.mount_detected).toBe(false);
  expect(entry.rail.mount_timed_out).toBe(true);
  expect(entry.rail.arrival_timed_out).toBe(true);
  expect(entry.rail.arrival_timeout_at_ms).toBe(4000);
  expect(entry.rail.result).toBe("rail-timeout-fallback");
  expect(entry.rail.rail_phase_ms).toBe(4000);
});

test("outline rail fast path scopes ticks to the selected chat pane", async () => {
  const target: Row = {
    ...row("pane-target", "assistant"),
    timeline_index: 25,
    summary_line: "Pane target unique long text",
    message_text: "Pane target unique long text",
  };
  const anchor: Row = {
    ...row("pane-anchor", "user"),
    timeline_index: 20,
    summary_line: "Pane anchor unique long text",
    message_text: "Pane anchor unique long text",
  };
  const rows = [anchor, target];
  const wrong = outlineRailHarness([20]);
  const right = outlineRailHarness([20]);
  wrong.surface.attrs["data-pane"] = "wrong";
  right.surface.attrs["data-pane"] = "right";
  right.root.add(new Element({ "data-message-id": "pane-anchor" }, "Pane anchor unique long text"));
  const targetNode = new Element({ "data-message-id": "pane-target" }, "Pane target unique long text");
  right.ticks[0].onClick = () => { right.clicked.push(20); right.root.add(targetNode); };
  const doc = new Element().add(wrong.surface, right.surface);
  expect(await scrollToMessageInChat(target, rows, {
    document: doc,
    targetSeq: 25,
    afterLoad: async () => {},
  })).toBe(true);
  expect(wrong.clicked).toEqual([]);
  expect(right.clicked).toEqual([20]);
  expect(targetNode.scrolled).toBe(true);
});

test("ignored tabs open the main agent before waiting for its chat and scrolling the row", async () => {
  const target = row("main-message", "user");
  const node = new Element({ "data-message-id": "main-message" });
  const root = new Element({ "data-testid": "agent-chat-scroll" }).add(node);
  let mounted = false, opened = false, waits = 0;
  const doc = { querySelectorAll: (selector: string) => selector.includes("aria-selected")
    ? [new Element({ "data-testid": mounted ? "workspace-tab-agent_main" : "workspace-tab-provider_subagent_4_main_5_child" })]
    : mounted ? [root] : [] };
  expect(await scrollToMessageInChat(target, [target], {
    document: doc,
    openAgent: { agentId: "main", open: () => { opened = true; expect(node.scrolled).toBe(false); } },
    afterLoad: async () => { expect(opened).toBe(true); waits++; mounted = true; },
  })).toBe(true);
  expect(waits).toBe(1);
  expect(node.scrolled).toBe(true);
});

test("failed or unavailable main navigation reports failure without scrolling the child", async () => {
  const f = fixture();
  let missing = 0;
  const options = { document: f.doc, onNotFound: () => { missing++; } };
  expect(await scrollToMessageInChat(f.rows[0], f.rows, {
    ...options, openAgent: { agentId: "main", open: () => { throw new Error("offline"); } },
  })).toBe(false);
  expect(await scrollToMessageInChat(f.rows[0], f.rows, {
    ...options, openAgent: { agentId: "main", open: () => {} }, timeoutMs: 5,
  })).toBe(false);
  expect(missing).toBe(2);
  expect(f.root.scrolled).toBe(false);
});

test("loads older history over multiple rounds in the chosen chat root", async () => {
  const f = fixture();
  const target = row("old-message", "user");
  let rounds = 0;
  const olderSlot = new Element({ "data-testid": "older-history-slot" });
  f.root.add(olderSlot);
  let notice = false;
  const targetNode = new Element({ "data-message-id": "old-message" });
  expect(await scrollToMessageInChat(target, [target, ...f.rows], {
    document: f.doc,
    afterLoad: async () => {
      rounds++;
      f.root.add(rounds === 3 ? targetNode : new Element({ "data-message-id": `older-${rounds}` }));
    },
    onNotFound: () => { notice = true; },
  })).toBe(true);
  expect(rounds).toBe(3);
  expect(olderSlot.scrolled).toBe(true);
  expect(targetNode.scrolled).toBe(true);
  expect(notice).toBe(false);
});

for (const entries of [[], [{ item: { type: "user_message", messageId: "unrelated", text: "Different prompt" } }]]) {
  test(`complete ${entries.length ? "unrelated" : "empty"} history rejects absent target without scrolling`, async () => {
    const f = fixture();
    let notice = false, waits = 0;
    expect(await scrollToMessageInChat(row("archived", "user"), f.rows, {
      document: f.doc, getHistory: async () => ({ entries, complete: true }),
      afterLoad: async () => { waits++; },
      onNotFound: () => { notice = true; },
    })).toBe(false);
    expect(notice).toBe(true);
    expect(waits).toBe(0);
    expect(f.anchor.scrolled).toBe(false);
    expect(f.root.scrollTop).toBe(0);
  });
}

test("A's actual empty projected timeline rejects its imported OMP outline immediately", async () => {
  const page = {
    agentId: "35a10cb4-b1d9-429e-8cfc-6066416dedf4", direction: "tail", projection: "projected",
    epoch: "594a7c66-e737-412a-95c3-cd9c3114c003", reset: false, staleCursor: false, gap: false,
    window: { minSeq: 0, maxSeq: 0, nextSeq: 1 }, startCursor: null, endCursor: null,
    hasOlder: false, hasNewer: false, entries: [], error: null,
  };
  const client = new QueryClient();
  const root = new Element({ "data-testid": "agent-chat-scroll" }, "Start chatting with this agent...");
  const doc = new Element().add(root);
  let notices = 0, waits = 0, requests = 0;
  const rows = Array.from({ length: 1011 }, (_, i) => row(`usr_${i}`, "user"));
  try {
    const getHistory = () => client.fetchQuery({ queryKey: ["paseo-agent-timeline-history", page.agentId],
      staleTime: 5000, queryFn: () => readTimelineHistory({ refetch: async (): Promise<any> => {
        requests++;
        return page;
      } }) });
    await getHistory();
    expect(await scrollToMessageInChat(rows[0], rows, {
      document: doc, getHistory, afterLoad: async () => { waits++; },
      onNotFound: () => { notices++; },
    })).toBe(false);
    expect([notices, waits, requests]).toEqual([1, 0, 1]);
    expect(root.scrolled).toBe(false);
  } finally { client.clear(); }
});

test("missing chat root reports failure without waiting on history", async () => {
  let notices = 0, requests = 0;
  expect(await scrollToMessageInChat(row("absent", "user"), [], {
    document: new Element(), getHistory: () => { requests++; return new Promise(() => {}); },
    onNotFound: () => { notices++; },
  })).toBe(false);
  expect([notices, requests]).toEqual([1, 0]);
});

test("an offline-paused history cache is bounded and reports failure", async () => {
  const client = new QueryClient();
  const f = fixture();
  let notices = 0;
  onlineManager.setOnline(false);
  try {
    const getHistory = () => client.fetchQuery({ queryKey: ["offline-history"],
      queryFn: async () => ({ entries: [], complete: true }) });
    const pending = getHistory();
    expect(client.getQueryState(["offline-history"])?.fetchStatus).toBe("paused");
    expect(await scrollToMessageInChat(row("absent", "user"), f.rows, {
      document: f.doc, getHistory: () => pending, historyTimeoutMs: 5,
      onNotFound: () => { notices++; },
    })).toBe(false);
    expect(notices).toBe(1);
    onlineManager.setOnline(true);
    client.clear();
    await pending.catch(() => {});
  } finally {
    onlineManager.setOnline(true);
    client.clear();
  }
});

test("history errors and unexpected DOM errors report failure once", async () => {
  const f = fixture();
  for (const options of [
    { document: f.doc, getHistory: async (): Promise<never> => { throw new Error("offline"); } },
    { document: { querySelectorAll: () => { throw new Error("detached document"); } } },
  ]) {
    let notices = 0;
    expect(await scrollToMessageInChat(row("absent", "user"), f.rows, {
      ...options, onNotFound: () => { notices++; },
    })).toBe(false);
    expect(notices).toBe(1);
  }
});

test("overall timeout covers a stalled load callback and still cleans listeners", async () => {
  const f = fixture();
  let notices = 0;
  const pending = scrollToMessageInChat(row("absent", "user"), f.rows, {
    document: f.doc, timeoutMs: 5, afterLoad: () => new Promise(() => {}),
    onNotFound: () => { notices++; },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.root.listenerCount()).toBeGreaterThan(0);
  expect(f.doc.listenerCount()).toBeGreaterThan(0);
  expect(await pending).toBe(false);
  expect(notices).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.root.listenerCount()).toBe(0);
  expect(f.doc.listenerCount()).toBe(0);
  expect(f.root.listenerRemovals).toBe(f.root.listenerAdds);
  expect(f.doc.listenerRemovals).toBe(f.doc.listenerAdds);
});

test("overall timeout covers a stalled expansion callback and still cleans listeners", async () => {
  const f = fixture();
  const pending = scrollToMessageInChat(f.first, f.rows, {
    document: f.doc,
    timeoutMs: 5,
    afterExpand: () => new Promise(() => {}),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.clicks()).toBe(1);
  expect(f.root.listenerCount()).toBeGreaterThan(0);
  expect(await pending).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.root.listenerCount()).toBe(0);
  expect(f.doc.listenerCount()).toBe(0);
  expect(f.root.listenerRemovals).toBe(f.root.listenerAdds);
  expect(f.doc.listenerRemovals).toBe(f.doc.listenerAdds);
});

test("explicit cancellation unblocks a permanently stalled load callback", async () => {
  const f = fixture();
  const pending = scrollToMessageInChat(row("absent", "user"), f.rows, {
    document: f.doc, afterLoad: () => new Promise(() => {}),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.root.listenerCount()).toBeGreaterThan(0);
  cancelChatNavigation();
  expect(await pending).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.root.listenerCount()).toBe(0);
  expect(f.doc.listenerCount()).toBe(0);
  expect(f.root.listenerRemovals).toBe(f.root.listenerAdds);
  expect(f.doc.listenerRemovals).toBe(f.doc.listenerAdds);
});

test("a superseded history request cannot overwrite a later successful navigation", async () => {
  const f = fixture();
  let notices = 0;
  const pending = scrollToMessageInChat(row("absent", "user"), f.rows, {
    document: f.doc, getHistory: () => new Promise(() => {}), historyTimeoutMs: 5,
    onNotFound: () => { notices++; },
  });
  expect(await scrollToMessageInChat(f.previous, f.rows, { document: f.doc })).toBe(true);
  expect(await pending).toBe(false);
  expect(notices).toBe(0);
});

test("OMP message text and tool call identity/input/original output match native timeline rows", () => {
  const history = { complete: true, entries: [
    { item: { type: "user_message", messageId: "native-user", text: "Original user\n prompt here" } },
    { item: { type: "assistant_message", messageId: "native-assistant", text: "Assistant response here" } },
    { item: { type: "tool_call", callId: "native-call", detail: {
      type: "read", filePath: "/work/file.txt", content: "Full original output of read",
    } } },
    { item: { type: "tool_call", callId: "bash-native", args: { command: "echo one\necho two" } } },
  ] };
  expect(historyContainsRow(history, { ...row("usr_0", "user"), summary_line: "Original user prompt here" })).toBe(true);
  expect(historyContainsRow(history, { ...row("ast_1", "assistant"), summary_line: "Assistant response here" })).toBe(true);
  expect(historyContainsRow(history, { ...row("item-hash"), tool_call_id: "native-call" })).toBe(true);
  expect(historyContainsRow(history, { ...row("different-call"), tool_input: '{"path":"/work/file.txt"}' })).toBe(true);
  expect(historyContainsRow(history, { ...row("bash-cli"), tool_input: JSON.stringify({ command: "echo one\necho two" }) })).toBe(true);
  expect(historyContainsRow(history, { ...row("hidden-call"), summary_line: "Hidden summary",
    tool_output: "Full original output of read" })).toBe(true);
  expect(historyContainsRow(history, { ...row("missing"), tool_input: '{"path":"/work/missing.txt"}' })).toBe(false);
  expect(historyContainsRow(history, { ...row("usr_0", "user"), summary_line: "Assistant response here" })).toBe(false);
});

test("paseo-system notification rows match native history and scroll by title, raw text, or response body", async () => {
  const message_text = '<paseo-system version="1" kind="agent-notification" source-agent-id="sub-audit-01" source-agent-title="Audit pods" event="finished"><agent-response>\nAll pods healthy\n</agent-response></paseo-system>';
  const target: Row = { ...row("local-notice", "user"), summary_line: "[Subagent finished] Audit pods", message_text };
  const history = { complete: true, entries: [
    { item: { type: "user_message", messageId: "native-notice", text: message_text } },
  ] };
  expect(historyContainsRow(history, target)).toBe(true);
  expect(historyContainsRow(history, { ...target, message_text: undefined })).toBe(false);
  for (const rendered of ["[Subagent finished] Audit pods", message_text, "All pods healthy"]) {
    const root = new Element({ "data-testid": "agent-chat-scroll" });
    const doc = new Element().add(root);
    const node = new Element({ "data-history-row-id": "native-notice" }, rendered);
    root.add(node);
    expect(await scrollToMessageInChat(target, [target], { document: doc })).toBe(true);
    expect(node.scrolled).toBe(true);
  }
});

test("search_files and web_search tool inputs match native tool history via extended hints", () => {
  const history = { complete: true, entries: [
    { item: { type: "tool_call", callId: "native-search", args: { pattern: "RouterConfig" } } },
    { item: { type: "tool_call", callId: "native-web", args: { query: "k3s ingress" } } },
  ] };
  expect(historyContainsRow(history, { ...row("local-search"), tool_input: '{"pattern":"RouterConfig"}' })).toBe(true);
  expect(historyContainsRow(history, { ...row("local-web"), tool_input: '{"query":"k3s ingress"}' })).toBe(true);
  expect(historyContainsRow(history, { ...row("local-miss"), tool_input: '{"pattern":"NoSuchSymbol"}' })).toBe(false);
});

test("identityMatches accepts tool-prefixed and long suffix identities only", () => {
  expect(identityMatches("tool-abcdef1234", "abcdef1234")).toBe(true);
  expect(identityMatches("tool_call_abcdef1234", "abcdef1234")).toBe(true);
  expect(identityMatches("chat:abcdef1234", "abcdef1234")).toBe(true);
  expect(identityMatches("prefix_abcdef1234", "abcdef1234")).toBe(true);
  expect(identityMatches("call_12", "12")).toBe(false);
});

test("identityMatches extracts raw ids from rendered composite chat ids (beautiful-chat turn/call nesting)", () => {
  const turn = "agent_tool_turn:0df7e012-ed1c-430c-9f19-8dedd6a1cc5c";
  const callId = "call_LFavL5HAdjeWTHphJ5T2RXUy";
  expect(identityMatches(`${turn}/${callId}`, callId)).toBe(true);
  expect(identityMatches(`beautiful-chat/${turn}/${callId}/0`, callId)).toBe(true);
  const sysMsg = "8867c53e-f297-4f4b-9cd4-3b4ac2c42767";
  expect(identityMatches(`${turn}/paseo-agent-message%3A${sysMsg}`, `paseo-agent-message:${sysMsg}`)).toBe(true);
  expect(identityMatches(`${turn}/paseo-agent-message%3A${sysMsg}`, sysMsg)).toBe(true);
  // A different call in the same turn must not match.
  expect(identityMatches(`${turn}/${callId}`, "call_AAAAAAAAAAAAAAAAAAAAAA")).toBe(false);
});

test("mounted anchors preserve encoded ids and reject ambiguous identities and text ties", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc = new Element().add(root);
  const rows = [
    row("missing", "user"), row("same-id", "user"), row("user-same-id", "user"),
    row("call/one"), { ...row("text-id", "user"), summary_line: "unique anchor text" },
    { ...row("tie-a", "user"), summary_line: "duplicated text" },
    { ...row("tie-b", "user"), summary_line: "duplicated text" },
  ];
  root.add(
    new Element({ "data-history-row-id": "same-id", "data-index": "0" }),
    new Element({ "data-history-row-id": "bad%zz/call%2Fone/0", "data-index": "1" }),
    new Element({ "data-history-row-id": "other", "data-index": "2" }, "unique **anchor** text"),
    new Element({ "data-history-row-id": "third", "data-index": "3" }, "duplicated text"),
  );
  let clock = 0;
  const reports: ClientJumpDiagnostic[] = [];
  expect(await scrollToMessageInChat(rows[0], rows, {
    document: doc, now: () => clock, noProgressTimeoutMs: 800,
    afterLoad: async () => { clock += 100; },
    reportSeekDiagnostic: (entry) => { reports.push(entry); },
  })).toBe(false);
  expect(reports[0]?.seek?.mounted_min_order).toBe(3);
  expect(reports[0]?.seek?.mounted_max_order).toBe(4);
});

test("present target still navigates; incomplete or failed fetch cannot establish absence", async () => {
  const f = fixture();
  for (const getHistory of [
    async () => ({ entries: [{ item: { type: "assistant_message", messageId: "previous" } }], complete: true }),
    async () => ({ entries: [], complete: false }),
    async (): Promise<never> => { throw new Error("timeline offline"); },
  ]) {
    let notice = false;
    expect(await scrollToMessageInChat(f.previous, f.rows, {
      document: f.doc, getHistory, onNotFound: () => { notice = true; },
    })).toBe(true);
    expect(notice).toBe(false);
  }
});

test("complete history bounds stalled DOM paging to a few seconds", async () => {
  const f = fixture();
  // Freeze the scrollable away from its older edge: this covers the idle
  // no-progress cutoff, not the newer pagination-pending grace path.
  f.root.scrollHeight = 4000;
  f.root.clientHeight = 500;
  f.root.scrollTop = 2000;
  f.root.scrollTo = () => {};
  let clock = 0, notice = false;
  const target = row("known-but-unmounted", "user");
  expect(await scrollToMessageInChat(target, [target, ...f.rows], {
    document: f.doc, now: () => clock,
    getHistory: async () => ({ entries: [{ item: { type: "user_message", messageId: target.item_id } }], complete: true }),
    afterLoad: async () => { clock += 100; },
    onNotFound: () => { notice = true; },
  })).toBe(false);
  expect(clock).toBe(4000);
  expect(notice).toBe(true);
});

for (const advances of [true, false]) {
  test(`virtual travel only accelerates after the mounted gap shrinks (advances=${advances})`, async () => {
    const root = new Element({ "data-testid": "agent-chat-scroll" });
    const doc = new Element().add(root);
    const rows = Array.from({ length: 100 }, (_, i) => row(`prompt-${i}`, "user"));
    const mounted = new Element({ "data-history-row-id": "prompt-80", "data-index": "80" });
    root.add(mounted);
    root.scrollHeight = 10000;
    root.clientHeight = 300;
    root.scrollTop = 8000;
    let clock = 0;
    const moves: number[] = [];
    root.scrollTo = ({ top }) => {
      root.scrollTop = top;
      if (Math.abs(top - 8000) > 16 && !mounted.scrolled && mounted.attrs["data-history-row-id"] !== "prompt-10") moves.push(clock);
    };
    (doc as any).defaultView = {
      requestAnimationFrame: (callback: () => void) => {
        queueMicrotask(() => {
          clock += 16;
          if (clock >= 96) { cancelChatNavigation(); return; }
          const index = moves.length >= 2 ? 10 : advances ? 55 : 85;
          mounted.attrs["data-history-row-id"] = `prompt-${index}`;
          mounted.attrs["data-index"] = String(index);
          callback();
        });
      },
    };
    const result = scrollToMessageInChat(rows[10], rows, { document: doc, now: () => clock, timeoutMs: 600 });
    if (!advances) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      cancelChatNavigation();
    }
    expect(await result).toBe(advances);
    expect(moves).toEqual(advances ? [0, 32] : [0]);
    expect(mounted.scrolled).toBe(advances);
  });
}

for (const [start, targetIndex, inverted] of [[590, 300, false], [0, 300, false], [300, 500, false],
  [590, 300, true], [300, 500, true]] as const) {
  test(`virtualized window seeks ${start} -> ${targetIndex}, inverted=${inverted}, without paging`, async () => {
    const root = new Element({ "data-testid": "agent-chat-scroll" });
    const doc = new Element().add(root);
    (doc as any).defaultView = { getComputedStyle: () => ({ flexDirection: inverted ? "column-reverse" : "column" }) };
    const rows = Array.from({ length: 601 }, (_, i) => ({ ...row(`C_user_${i}`, "user"), summary_line: `Prompt ${i}` }));
    root.scrollHeight = 60100;
    root.clientHeight = 300;
    const extent = root.scrollHeight - root.clientHeight;
    root.scrollTop = inverted ? start * 100 - extent : start * 100;
    const slot = new Element({ "data-testid": "older-history-slot" });
    let paging = 0, steps = 0, clock = 0;
    slot.scrollIntoView = () => { paging++; };
    const render = () => {
      const logical = inverted ? root.scrollTop + extent : root.scrollTop;
      const first = Math.floor(logical / 100);
      root.children = [];
      root.add(slot);
      for (let i = first; i <= Math.min(600, first + 4); i++) {
        root.add(new Element({ "data-history-row-id": rows[i].item_id!, "data-index": String(i) }));
      }
      // The live head remains mounted regardless of the virtual window.
      root.add(new Element({ "data-message-id": "C_user_600" }));
    };
    render();
    expect(await scrollToMessageInChat(rows[targetIndex], rows, {
      document: doc, now: () => clock,
      getHistory: async () => ({ complete: true,
        entries: rows.map((row) => ({ item: { type: "user_message", messageId: row.item_id } })) }),
      afterLoad: async () => { clock += 100; steps++; render(); },
    })).toBe(true);
    expect(root.querySelector(`[data-history-row-id="C_user_${targetIndex}"]`)?.scrolled).toBe(true);
    expect(paging).toBe(0);
    expect(steps).toBeLessThan(50);
  });
}

test("virtual window text anchors seek when native and outline identities differ", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc = new Element().add(root);
  root.scrollHeight = 20000;
  root.clientHeight = 500;
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...row(`outline-${i}`, "user"), summary_line: `unique prompt ${i}` }));
  let clock = 0;
  const render = () => {
    const first = Math.floor(root.scrollTop / 200);
    root.children = [];
    for (let i = first; i <= Math.min(99, first + 5); i++) {
      root.add(new Element({ "data-history-row-id": `native-${i}`, "data-index": String(i) }, rows[i].summary_line));
    }
  };
  render();
  expect(await scrollToMessageInChat(rows[50], rows, {
    document: doc, now: () => clock, afterLoad: async () => { clock += 100; render(); },
  })).toBe(true);
});
test("latest-chunk target from a pre-compaction viewport sweeps down through an unmounted gap", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc = new Element().add(root);
  const label = (i: number) => `unique prompt ${String(i).padStart(3, "0")}`;
  const rows = Array.from({ length: 101 }, (_, i) => ({ ...row(`outline-${i}`, "user"), summary_line: label(i) }));
  root.scrollHeight = 10100;
  root.clientHeight = 500;
  const extent = root.scrollHeight - root.clientHeight;
  root.scrollTop = 0;
  let clock = 0;
  const target = rows[90];
  const targetNode = new Element({ "data-history-row-id": target.item_id!, "data-index": "90" }, target.summary_line);
  const render = () => {
    root.children = [];
    if (root.scrollTop < 1500) {
      // Pre-compaction viewport: older rows mounted with identities.
      const first = Math.floor(root.scrollTop / 100);
      for (let i = first; i <= Math.min(89, first + 4); i++) {
        root.add(new Element({ "data-history-row-id": rows[i].item_id!, "data-index": String(i) }, rows[i].summary_line));
      }
    } else if (root.scrollTop < extent - 500) {
      // Fast-scroll gap: the virtualizer shows skeletons without row identities.
      const first = Math.floor(root.scrollTop / 100);
      for (let i = 0; i < 5; i++) root.add(new Element({ "data-index": String(first + i) }));
    } else {
      // Latest chunk mounted: the target is on screen with its identity.
      for (let i = 86; i <= 89; i++) {
        root.add(new Element({ "data-history-row-id": rows[i].item_id!, "data-index": String(i) }, rows[i].summary_line));
      }
      root.add(targetNode);
    }
  };
  render();
  let notice = false;
  const tops: number[] = [root.scrollTop];
  expect(await scrollToMessageInChat(target, rows, {
    document: doc, now: () => clock,
    afterLoad: async () => { clock += 100; tops.push(root.scrollTop); render(); },
    onNotFound: () => { notice = true; },
  })).toBe(true);
  expect(notice).toBe(false);
  expect(targetNode.scrolled).toBe(true);
  // The sweep keeps moving toward the newer target and never retreats upward.
  expect(tops.every((top, i) => i === 0 || top >= tops[i - 1])).toBe(true);
  expect(tops[tops.length - 1]).toBeGreaterThanOrEqual(extent - 500);
});

test("no history progress waits for the generous timeout, not an idle two-second window", async () => {
  const f = fixture();
  let waits = 0;
  let notice = "";
  expect(await scrollToMessageInChat(row("not-loaded", "user"), f.rows, {
    document: f.doc,
    now: () => waits * 250,
    afterLoad: async () => { waits++; },
    onNotFound: () => { notice = "Not loaded in chat"; },
  })).toBe(false);
  expect(waits).toBe(120);
  expect(notice).toBe("Not loaded in chat");
});

test("scroll fallback handles a reversed scrollable descendant", async () => {
  const f = fixture();
  const scroller: any = new Element();
  scroller.scrollHeight = 1000;
  scroller.clientHeight = 100;
  scroller.scrollTop = -200;
  f.root.add(scroller);
  let clock = 0;
  await scrollToMessageInChat(row("missing", "user"), [], {
    document: f.doc, now: () => clock, afterLoad: async () => { clock += 1000; },
  });
  expect(scroller.scrollTop).toBe(-900);
});

test("pages rearm only after leaving the start and returning with scroll and wheel events", async () => {
  const f = fixture();
  class FakeEvent {
    deltaY?: number;
    constructor(public type: string, init?: { deltaY?: number }) { this.deltaY = init?.deltaY; }
  }
  (f.doc as any).defaultView = { Event: FakeEvent, WheelEvent: FakeEvent };
  f.root.scrollHeight = 4000;
  f.root.clientHeight = 500;
  let ready = false, intent = false, loading = false;
  let requests = 0, clock = 0, settleTicks = 0;
  const spinner = new Element({ "data-testid": "load-older-history-spinner" });
  const slot = new Element({ "data-testid": "older-history-slot" });
  slot.scrollIntoView = () => { f.root.scrollTop = 0; };
  f.root.add(slot);
  const target = row("old-prompt", "user");
  const targetNode = new Element({ "data-message-id": "old-prompt" });
  f.root.onEvent = (event) => {
    if (event.type === "wheel" && (event.deltaY ?? 0) < 0) intent = true;
    if (f.root.scrollTop > 96) ready = true;
    if (!ready || !intent || loading || f.root.scrollTop > 1) return;
    loading = true;
    ready = false;
    intent = false;
    settleTicks = 0;
    requests++;
    slot.add(spinner);
  };
  expect(await scrollToMessageInChat(target, [target, ...f.rows], {
    document: f.doc, now: () => clock,
    afterLoad: async () => {
      clock += 250;
      if (!loading || ++settleTicks < 12) return; // Slow page: the previous idle cutoff was two seconds.
      slot.children = [];
      f.root.add(requests === 4 ? targetNode : new Element({ "data-message-id": `page-${requests}` }));
      loading = false;
      f.root.scrollTop = 500; // Paseo restores the reading anchor after each prepend.
    },
  })).toBe(true);
  expect(requests).toBe(4);
  expect(targetNode.scrolled).toBe(true);
  expect(clock).toBeGreaterThanOrEqual(12000);
});

test("loaded-window edge prods older pagination inside the host 96px threshold despite anchor settling", async () => {
  class FakeEvent {
    deltaY?: number;
    constructor(public type: string, init?: { deltaY?: number }) { this.deltaY = init?.deltaY; }
  }
  const rows: Row[] = Array.from({ length: 100 }, (_, idx) => ({
    ...row(`edge-row-${idx}`, "user"),
    timeline_index: idx,
    summary_line: `Edge row ${idx} unique long text`,
    message_text: `Edge row ${idx} unique long text`,
  }));
  const target = rows[0];
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 2000;
  root.clientHeight = 500;
  root.scrollTop = 1500;
  const doc = new Element().add(root);
  (doc as any).defaultView = { Event: FakeEvent, WheelEvent: FakeEvent };
  const slot = new Element({ "data-testid": "older-history-slot" });
  const targetNode = new Element(
    { "data-history-row-id": "edge-row-0" },
    "Edge row 0 unique long text",
  );
  let prods = 0;
  let firstProdAt = 0;
  let clock = 0;
  slot.scrollIntoView = () => {
    if (prods === 0) firstProdAt = clock;
    prods++;
    root.scrollTop = 0;
  };
  const render = () => {
    const firstLoaded = 80;
    const first = Math.min(99, firstLoaded + Math.max(0, Math.floor(root.scrollTop / 100)));
    root.children = [];
    root.add(slot);
    for (let i = first; i <= Math.min(99, first + 4); i++) {
      root.add(new Element(
        { "data-history-row-id": `edge-row-${i}`, "data-index": String(i - firstLoaded) },
        `Edge row ${i} unique long text`,
      ));
    }
  };
  render();
  const found = await scrollToMessageInChat(target, rows, {
    document: doc,
    now: () => clock,
    noProgressTimeoutMs: 1200,
    afterLoad: async () => {
      clock += 100;
      if (prods > 0 && clock - firstProdAt >= 300) {
        if (!root.children.includes(targetNode)) {
          root.children = [];
          root.add(slot, targetNode);
        }
        return;
      }
      // Measurement correction near the virtualized top restores the reading
      // anchor inside Paseo's 96px history-start threshold, but above the
      // plugin's former exact 1px edge test.
      if (root.scrollTop < 96) root.scrollTop = 48;
      render();
    },
  });
  expect(found).toBe(true);
  expect(prods).toBeGreaterThan(0);
  expect(targetNode.scrolled).toBe(true);
});

test("virtual edge without data-index zero still prods older pagination instead of freezing", async () => {
  class FakeEvent {
    deltaY?: number;
    constructor(public type: string, init?: { deltaY?: number }) { this.deltaY = init?.deltaY; }
  }
  const rows: Row[] = Array.from({ length: 100 }, (_, idx) => ({
    ...row(`stale-row-${idx}`, "user"),
    timeline_index: idx,
    summary_line: `Stale row ${idx} unique long text`,
    message_text: `Stale row ${idx} unique long text`,
  }));
  const target = rows[0];
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 5000;
  root.clientHeight = 500;
  root.scrollTop = 0;
  const doc = new Element().add(root);
  (doc as any).defaultView = { Event: FakeEvent, WheelEvent: FakeEvent };
  const slot = new Element({ "data-testid": "older-history-slot" });
  const targetNode = new Element(
    { "data-history-row-id": "stale-row-0" },
    "Stale row 0 unique long text",
  );
  root.add(slot);
  // Rows 81..85 are visible at the top while the virtualizer has not remounted
  // data-index=0 (row 80). Waiting for that stale measurement forever never
  // starts pagination for a target still older than the loaded window.
  for (let i = 81; i <= 85; i++) {
    root.add(new Element(
      { "data-history-row-id": `stale-row-${i}`, "data-index": String(i - 80) },
      `Stale row ${i} unique long text`,
    ));
  }
  let prods = 0;
  let firstProdAt = 0;
  let clock = 0;
  slot.scrollIntoView = () => {
    if (prods === 0) firstProdAt = clock;
    prods++;
    root.scrollTop = 0;
  };
  const found = await scrollToMessageInChat(target, rows, {
    document: doc,
    now: () => clock,
    noProgressTimeoutMs: 1200,
    afterLoad: async () => {
      clock += 100;
      if (prods > 0 && clock - firstProdAt >= 300 && !root.children.includes(targetNode)) {
        root.add(targetNode);
      }
    },
  });
  expect(found).toBe(true);
  expect(prods).toBeGreaterThan(0);
  expect(targetNode.scrolled).toBe(true);
});

test("travel through identity-sparse collapsed rows counts commanded upward movement as progress", async () => {
  class FakeEvent {
    type: string;
    deltaY?: number;
    constructor(type: string, init?: { deltaY?: number }) {
      this.type = type;
      this.deltaY = init?.deltaY;
    }
  }
  const rows: Row[] = Array.from({ length: 200 }, (_, i) =>
    row(`row-${i}`, i % 9 === 0 ? "user" : "tool"));
  const target = rows[40];
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 10000;
  root.clientHeight = 100;
  root.scrollTop = 8100;
  const doc = new Element().add(root);
  (doc as any).defaultView = { Event: FakeEvent, WheelEvent: FakeEvent };
  let targetMounted = false;
  const render = () => {
    const first = Math.max(0, Math.floor(root.scrollTop / 50));
    root.children = [];
    // Most collapsed historical rows expose only turn-summary identities that do
    // not correspond to outline rows. One sparse identified anchor is enough
    // to make the window "known-order" without providing any new anchors while
    // the seek travels through the collapsed region.
    root.add(new Element(
      { "data-history-row-id": "row-160" },
      "Row 160 unique long text",
    ));
    for (let i = first; i <= Math.min(199, first + 4); i++) {
      const isTarget = i === 40;
      targetMounted ||= isTarget;
      root.add(new Element(
        { "data-history-row-id": isTarget ? "row-40" : `turn-summary:hidden-${i}` },
        `Row ${i} unique long text`,
      ));
    }
  };
  root.scrollTo = ({ top }: { top: number }) => {
    const delta = top - root.scrollTop;
    root.scrollTop += Math.sign(delta) * Math.min(Math.abs(delta), 150);
    render();
  };
  render();
  let clock = 0;
  const found = await scrollToMessageInChat(target, rows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => { clock += 100; },
  });
  expect(found).toBe(true);
  expect(clock).toBeGreaterThan(2500);
  expect(targetMounted).toBe(true);
});

test("next navigation clears the old failure notice even when the recent target is already loaded", async () => {
  const f = fixture();
  let notice: string | null = null;
  let clock = 0;
  const options = {
    document: f.doc, now: () => clock,
    afterLoad: async () => { clock += 1000; },
    onStart: () => { if (notice === "Not loaded in chat") notice = null; },
    onNotFound: () => { notice = "Not loaded in chat"; },
  };
  await scrollToMessageInChat(row("missing", "user"), f.rows, options);
  expect(notice).toBe("Not loaded in chat");
  expect(await scrollToMessageInChat(f.previous, f.rows, options)).toBe(true);
  expect(notice).toBeNull();
  expect(f.anchor.scrolled).toBe(true);
});

function row(id: string, kind: Row["kind"] = "tool"): Row {
  return { item_id: id, tool_call_id: kind === "tool" ? id : "", kind,
    status: "visible", version: 1, tokens_display: "—" };
}
function fixture(hostId = "agent_tool_first") {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc = new Element().add(root);
  const previous = row("previous", "assistant");
  const first = row("first"), second = row("second");
  first.summary_line = "first command";
  second.summary_line = "second command";
  const anchor = new Element({ "data-history-row-id": "previous" });
  const host = new Element({ "data-history-row-id": hostId });
  const group = new Element({ "data-testid": "tool-call-group" }, "Ran 2 commands");
  const toggle = new Element({ role: "button", "aria-expanded": "false" });
  group.add(toggle);
  host.add(group);
  root.add(anchor, host);
  const badges = [new Element({ "data-testid": "tool-call-badge" }, "first command"),
    new Element({ "data-testid": "tool-call-badge" }, "second command")];
  let clicked = 0;
  toggle.onClick = () => { clicked++; toggle.attrs["aria-expanded"] = "true"; };
  const options = { document: doc, afterExpand: async () => { group.add(...badges); } };
  return { root, doc, previous, first, second, anchor, host, group, toggle, badges, options,
    rows: [previous, first, second], clicks: () => clicked };
}

test("expands group located by a member's native agent_tool identity, then scrolls child badge", async () => {
  const f = fixture();
  expect(await scrollToMessageInChat(f.second, f.rows, f.options)).toBe(true);
  expect(f.clicks()).toBe(1);
  expect(f.badges[1].scrolled).toBe(true);
  expect(f.badges[1].style.backgroundColor).toContain("rgba");
  expect(f.group.scrolled).toBe(false);
});

test("group header's first member expands and scrolls to same native block", async () => {
  const f = fixture();
  await scrollToMessageInChat(f.first, f.rows, f.options);
  expect(f.clicks()).toBe(1);
  expect(f.badges[0].scrolled).toBe(true);
});

test("nearest group following preceding message, including snippet anchor and unrelated earlier group", async () => {
  const f = fixture("unrelated-native-host");
  f.previous.summary_line = "preceding assistant message";
  f.anchor.attrs["data-history-row-id"] = "native-assistant-id";
  f.anchor.textContent = "preceding assistant\n message";
  const earlier = new Element({ "data-testid": "tool-call-group" });
  f.root.children.unshift(earlier);
  earlier.parent = f.root;
  await scrollToMessageInChat(f.second, f.rows, f.options);
  expect(f.clicks()).toBe(1);
  expect(f.badges[1].scrolled).toBe(true);
  expect(earlier.scrolled).toBe(false);
});

test("after expansion prefers exact tool identity over ordinal badge fallback", async () => {
  const f = fixture();
  const exact = new Element({ "data-call-id": "second" }).add(f.badges[1]);
  await scrollToMessageInChat(f.second, f.rows, {
    document: f.doc, afterExpand: async () => { f.group.add(exact); },
  });
  expect(f.badges[1].scrolled).toBe(true);
});

test("already expanded group is not toggled closed", async () => {
  const f = fixture();
  f.toggle.attrs["aria-expanded"] = "true";
  f.group.add(...f.badges);
  await scrollToMessageInChat(f.second, f.rows, f.options);
  expect(f.clicks()).toBe(0);
  expect(f.badges[1].scrolled).toBe(true);
});

test("missing tool after expansion fails instead of highlighting only the group", async () => {
  const f = fixture();
  const empty = new Element({ "data-message-id": "agent_tool_second" });
  f.root.add(empty);
  expect(await scrollToMessageInChat(f.second, f.rows, { document: f.doc, afterExpand: async () => {} })).toBe(false);
  expect(f.group.scrolled).toBe(false);
  expect(empty.scrolled).toBe(false);
});

test("failed expansion fails instead of highlighting only the native group", async () => {
  const f = fixture();
  f.toggle.onClick = () => { throw new Error("detached toggle"); };
  expect(await scrollToMessageInChat(f.second, f.rows, f.options)).toBe(false);
  expect(f.group.scrolled).toBe(false);
});

test("missing document/chat/target is safe, non-tool direct and snippet navigation still work", async () => {
  const f = fixture();
  expect(await scrollToMessageInChat(f.second, [], { document: new Element() })).toBe(false);
  let clock = 0;
  expect(await scrollToMessageInChat(row("missing"), [], {
    document: f.doc, now: () => clock, afterLoad: async () => { clock += 1000; },
  })).toBe(false);
  await scrollToMessageInChat(f.previous, f.rows, f.options);
  expect(f.anchor.scrolled).toBe(true);
  const unmatched = row("different-id", "user");
  unmatched.summary_line = "user prompt";
  f.anchor.textContent = "user prompt";
  expect(await scrollToMessageInChat(unmatched, [], f.options)).toBe(true);
});

test("a document-less host fails immediately without opening the agent or waiting", async () => {
  let opened = 0, waits = 0;
  const started = Date.now();
  expect(await scrollToMessageInChat(row("message", "user"), [row("message", "user")], {
    document: undefined,
    openAgent: { agentId: "a", open() { opened++; throw new Error("must not open"); } },
    afterLoad: async () => { waits++; },
    timeoutMs: 50,
  })).toBe(false);
  expect(opened).toBe(0);
  expect(waits).toBe(0);
  expect(Date.now() - started).toBeLessThan(1000);
});

test("expands Paseo's folded turn-summary after the user message, then highlights the tool badge", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc = new Element().add(root);
  const user = row("u1", "user");
  user.summary_line = "Use tools only for this check";
  const read = row("read-call");
  read.tool_input = JSON.stringify({ path: "README.md" });
  const userNode = new Element({ "data-history-row-id": "native-user" }, "Use tools only for this check please");
  const summary = new Element({ "data-testid": "turn-summary" }, "Ran 2 commands and read 1 file");
  const later = new Element({ "data-testid": "turn-summary" }, "Ran 1 command");
  root.add(userNode, summary, later);
  const badges = [new Element({ "data-testid": "tool-call-badge" }, "Shell pwd"),
    new Element({ "data-testid": "tool-call-badge" }, "Read README.md")];
  let clicks = 0;
  summary.onClick = () => {
    clicks++;
    root.children.splice(2, 0, ...badges);
    for (const badge of badges) badge.parent = root;
  };
  expect(await scrollToMessageInChat(read, [user, row("pwd"), read], { document: doc, afterExpand: async () => {} }))
    .toBe(true);
  expect(clicks).toBe(1);
  expect(badges[1].scrolled).toBe(true);
  expect(summary.scrolled).toBe(false);

  await scrollToMessageInChat(read, [user, row("pwd"), read], { document: doc, afterExpand: async () => {} });
  expect(clicks).toBe(1);
});

test("folded turn-summary without the target badge fails instead of highlighting the summary", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc = new Element().add(root);
  const user = row("u1", "user");
  user.summary_line = "Use tools only for this check";
  const read = row("read-call");
  read.tool_input = JSON.stringify({ path: "README.md" });
  const userNode = new Element({ "data-history-row-id": "native-user" }, "Use tools only for this check please");
  const summary = new Element({ "data-testid": "turn-summary" }, "Ran 1 file");
  root.add(userNode, summary);
  summary.onClick = () => {
    const unrelated = new Element({ "data-testid": "tool-call-badge" }, "Write unrelated.txt");
    root.add(unrelated);
  };
  expect(await scrollToMessageInChat(read, [user, read], { document: doc, afterExpand: async () => {} })).toBe(false);
  expect(summary.scrolled).toBe(false);
});

test("uses the chat root that contains this session and clicks the turn-summary's inner button", async () => {
  const doc = new Element();
  const other = new Element({ "data-testid": "agent-chat-scroll" }, "");
  other.add(new Element({ "data-history-row-id": "x" }, "unrelated claude prompt"));
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  doc.add(other, root);
  const user = row("u1", "user");
  user.summary_line = "Use tools only for this check";
  const read = row("read-call");
  read.tool_input = JSON.stringify({ path: "README.md" });
  const summary = new Element({ "data-testid": "turn-summary" }, "Ran 1 file");
  const button = new Element({ role: "button" });
  summary.add(button);
  root.add(new Element({ "data-history-row-id": "n" }, "Use tools only for this check"), summary);
  const badge = new Element({ "data-testid": "tool-call-badge" }, "Read README.md");
  summary.onClick = () => { throw new Error("outer div is not pressable"); };
  button.onClick = () => { root.add(badge); };
  expect(await scrollToMessageInChat(read, [user, read], { document: doc, afterExpand: async () => {} })).toBe(true);
  expect(badge.scrolled).toBe(true);
});

test("folded turn ends at the next user message, so a later live badge doesn't count as expanded", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc = new Element().add(root);
  const u1 = row("u1", "user"), u2 = row("u2", "user");
  u1.summary_line = "First prompt here";
  u2.summary_line = "Second prompt here";
  const read1 = row("read-1"), read2 = row("read-2");
  for (const r of [read1, read2]) r.tool_input = JSON.stringify({ path: "README.md" });
  const summary = new Element({ "data-testid": "turn-summary" }, "Read 1 file");
  const liveBadge = new Element({ "data-testid": "tool-call-badge" }, "Read README.md");
  root.add(new Element({ "data-history-row-id": "n1" }, "First prompt here"), summary,
    new Element({ "data-history-row-id": "n2" }, "Second prompt here"), liveBadge);
  const folded = new Element({ "data-testid": "tool-call-badge" }, "Read README.md");
  let clicks = 0;
  summary.onClick = () => {
    clicks++;
    root.children.splice(2, 0, folded);
    folded.parent = root;
  };
  await scrollToMessageInChat(read1, [u1, read1, u2, read2], { document: doc, afterExpand: async () => {} });
  expect(clicks).toBe(1);
  expect(folded.scrolled).toBe(true);
  expect(liveBadge.scrolled).toBe(false);
});

test("visible chat with the exact row identity beats a hidden chat with more snippet matches", async () => {
  const doc = new Element();
  const hidden = new Element({ "data-testid": "agent-chat-scroll" });
  hidden.add(new Element({ "data-history-row-id": "h1" }, "shared prompt one"),
    new Element({ "data-history-row-id": "h2" }, "shared prompt two"));
  (hidden as any).getClientRects = () => [];
  const active = new Element({ "data-testid": "agent-chat-scroll" });
  const target = new Element({ "data-history-row-id": "u1" }, "something else");
  active.add(target);
  (active as any).getClientRects = () => [{}];
  doc.add(hidden, active);
  const u1 = row("u1", "user"), a = row("a1", "assistant"), b = row("a2", "assistant");
  a.summary_line = "shared prompt one";
  b.summary_line = "shared prompt two";
  expect(await scrollToMessageInChat(u1, [u1, a, b], { document: doc })).toBe(true);
  expect(target.scrolled).toBe(true);
});

test("a later prompt with the same text doesn't end the folded turn at the current prompt", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc = new Element().add(root);
  const u1 = row("u1", "user"), u2 = row("u2", "user");
  u1.summary_line = u2.summary_line = "Repeat the same check";
  const read1 = row("read-1");
  read1.tool_input = JSON.stringify({ path: "README.md" });
  const summary = new Element({ "data-testid": "turn-summary" }, "Read 1 file");
  root.add(new Element({ "data-history-row-id": "n1" }, "Repeat the same check"), summary,
    new Element({ "data-history-row-id": "n2" }, "Repeat the same check"));
  const folded = new Element({ "data-testid": "tool-call-badge" }, "Read README.md");
  let clicks = 0;
  summary.onClick = () => { clicks++; root.children.splice(2, 0, folded); folded.parent = root; };
  await scrollToMessageInChat(read1, [u1, read1, u2], { document: doc, afterExpand: async () => {} });
  expect(clicks).toBe(1);
  expect(folded.scrolled).toBe(true);
});


test("visibleChatValues reports no session when no chat is on screen", () => {
  expect(visibleChatValues(new Element())).toBeNull();
  const doc = new Element().add(new Element({ "data-testid": "agent-chat-scroll" }).add(
    new Element({ "data-message-id": "m1" }), new Element({ "data-call-id": "agent_tool_c1" })));
  const values = visibleChatValues(doc)!;
  expect(values).toEqual(["m1", "agent_tool_c1"]);
  expect(values.some((v) => identityMatches(v, "c1"))).toBe(true);
});

test("child navigation never selects a hidden parent chat or guesses between visible panes", async () => {
  const doc = new Element();
  const hidden = new Element({ "data-testid": "agent-chat-scroll" });
  const target = new Element({ "data-message-id": "child-message" });
  hidden.add(target);
  (hidden as any).getClientRects = () => [];
  doc.add(hidden);
  const r = row("child-message", "user");
  expect(await scrollToMessageInChat(r, [r], { document: doc, visibleOnly: true })).toBe(false);
  expect(target.scrolled).toBe(false);
  const active = new Element({ "data-testid": "agent-chat-scroll" });
  const child = new Element({ "data-message-id": "child-message" });
  active.add(child); doc.add(active);
  expect(await scrollToMessageInChat(r, [r], { document: doc, visibleOnly: true })).toBe(true);
  doc.add(new Element({ "data-testid": "agent-chat-scroll" }));
  child.scrolled = false;
  expect(await scrollToMessageInChat(r, [r], { document: doc, visibleOnly: true })).toBe(false);
  expect(child.scrolled).toBe(false);
});

test("modern highlight adapts to theme accentColor/isDark, separates message bar vs badge ring, preserves original styles on double-click/switch, and fades in 2 phases", async () => {
  expect(parseRgb("#1a2")).toEqual({ r: 17, g: 170, b: 34 });
  expect(parseRgb("#3b82f6")).toEqual({ r: 59, g: 130, b: 246 });
  expect(parseRgb("#3b82f680")).toEqual({ r: 59, g: 130, b: 246 });
  expect(parseRgb("rgb(94, 138, 117)")).toEqual({ r: 94, g: 138, b: 117 });
  expect(parseRgb("rgba(16, 185, 129, 0.9)")).toEqual({ r: 16, g: 185, b: 129 });
  expect(parseRgb("not-a-color")).toBeNull();

  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const first = new Element({ "data-message-id": "m1" }, "first row");
  const second = new Element({ "data-message-id": "m2" }, "second row");
  const badge = new Element({ "data-testid": "tool-call-badge", "data-tool-call-id": "call-b1" }, "bash");
  first.style.backgroundColor = "transparent";
  first.style.boxShadow = "none";
  first.style.borderRadius = "";
  first.style.transition = "opacity 100ms linear";
  badge.style.borderRadius = "999px";
  root.add(first, second, badge);
  const doc = new Element().add(root);
  const r1 = row("m1", "user");
  const r2 = row("m2", "user");
  const rBadge = row("call-b1", "tool");

  // 1. Default sage accent in light mode on message row
  await scrollToMessageInChat(r1, [r1, r2, rBadge], { document: doc });
  expect(first.style.backgroundColor).toBe("rgba(94, 138, 117, 0.075)");
  expect(first.style.boxShadow).toBe(
    "inset 3px 0 0 0 rgba(94, 138, 117, 0.85), inset 0 0 0 1px rgba(94, 138, 117, 0.20)",
  );
  expect(first.style.borderRadius).toBe("10px");
  expect(first.style.transition).toBe(
    "background-color 180ms cubic-bezier(0.16, 1, 0.3, 1), box-shadow 180ms cubic-bezier(0.16, 1, 0.3, 1)",
  );

  // 2. Double-clicking the same row must NOT capture highlight style as original!
  await scrollToMessageInChat(r1, [r1, r2, rBadge], { document: doc, accentColor: "#10b981", isDark: true });
  expect(first.style.backgroundColor).toBe("rgba(16, 185, 129, 0.13)");

  // 3. Clicking a tool badge immediately restores first row's original styles at 0ms and applies ring + halo preserving existing borderRadius
  await scrollToMessageInChat(rBadge, [r1, r2, rBadge], { document: doc, accentColor: "#10b981", isDark: true });
  expect(first.style.backgroundColor).toBe("transparent");
  expect(first.style.boxShadow).toBe("none");
  expect(first.style.borderRadius).toBe("");
  expect(first.style.transition).toBe("opacity 100ms linear");

  expect(badge.style.backgroundColor).toBe("rgba(16, 185, 129, 0.16)");
  expect(badge.style.boxShadow).toBe(
    "inset 0 0 0 1.5px rgba(16, 185, 129, 0.65), 0 0 0 3px rgba(16, 185, 129, 0.12)",
  );
  expect(badge.style.borderRadius).toBe("999px");

  // 4. Switching to second row (light theme custom rgba) -> two-phase fadeout:
  //    850ms starts 420ms exit transition on bg/boxShadow; 1300ms restores transition/borderRadius completely.
  await scrollToMessageInChat(r2, [r1, r2, rBadge], { document: doc, accentColor: "rgba(34, 197, 94, 1)", isDark: false });
  expect(badge.style.backgroundColor).toBe("");
  expect(badge.style.boxShadow).toBe("");
  expect(badge.style.borderRadius).toBe("999px");

  await new Promise((resolve) => setTimeout(resolve, 920));
  expect(second.style.backgroundColor).toBe("rgba(34, 197, 94, 0)");
  expect(second.style.boxShadow).toBe(
    "inset 3px 0 0 0 rgba(34, 197, 94, 0), inset 0 0 0 1px rgba(34, 197, 94, 0)",
  );
  expect(second.style.transition).toBe(
    "background-color 420ms cubic-bezier(0.4, 0, 0.2, 1), box-shadow 420ms cubic-bezier(0.4, 0, 0.2, 1)",
  );

  await new Promise((resolve) => setTimeout(resolve, 450));
  expect(second.style.backgroundColor).toBe("");
  expect(second.style.boxShadow).toBe("");
  expect(second.style.transition).toBe("");
  expect(second.style.borderRadius).toBe("");
});

test("jumping from an old virtualized slice back to the newest row scrolls down with positive wheel delta and never calls loadOlder", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 10_000;
  root.clientHeight = 800;
  root.scrollTop = 0;
  const wheelDeltas: number[] = [];
  root.onEvent = (ev) => {
    if (ev.type === "wheel" && typeof ev.deltaY === "number") wheelDeltas.push(ev.deltaY);
  };
  const oldNode = new Element({ "data-history-row-id": "r0", "data-index": "0" }, "Repeat status check");
  const newNode = new Element({ "data-history-row-id": "r9", "data-index": "9" }, "Repeat status check");
  root.add(oldNode);
  const doc = {
    defaultView: {
      WheelEvent: class {
        type: string;
        deltaY?: number;
        constructor(type: string, init?: { deltaY?: number }) {
          this.type = type;
          this.deltaY = init?.deltaY;
        }
      },
      Event: class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
    },
    querySelectorAll: (sel: string) => (sel.includes("agent-chat-scroll") ? [root] : root.querySelectorAll(sel)),
  };
  const allRows = Array.from({ length: 10 }, (_, idx) => {
    const r = row(`msg:user:${idx}`, "user");
    r.summary_line = idx === 0 || idx === 9 ? "Repeat status check" : `Unique turn ${idx}`;
    return r;
  });
  allRows[0].item_id = "r0";
  // Target is newest row (index 9, OMP-style msg:user:9 not matching DOM id directly, same text prefix as old row 0!).
  let clock = 0;
  expect(
    await scrollToMessageInChat(allRows[9], allRows, {
      document: doc,
      now: () => (clock += 200),
      afterLoad: async () => {
        if (root.scrollTop >= 9000 && !root.children.includes(newNode)) {
          root.children = [newNode];
          newNode.parent = root;
        }
      },
    }),
  ).toBe(true);
  expect(oldNode.scrolled).toBe(false);
  expect(newNode.scrolled).toBe(true);
  expect(root.scrollTop).toBe(9200);
  expect(wheelDeltas.every((d) => d > 0)).toBe(true);
});

test("clicking an older mounted row dispatches upward wheel intent to release Paseo followOutput, and cancelChatNavigation aborts in-flight loops without onNotFound", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 4000;
  root.clientHeight = 800;
  root.scrollTop = 3200;
  const wheelDeltas: number[] = [];
  root.onEvent = (ev) => {
    if (ev.type === "wheel" && typeof ev.deltaY === "number") wheelDeltas.push(ev.deltaY);
  };
  const oldNode = new Element({ "data-history-row-id": "r0" }, "Older prompt");
  const latestNode = new Element({ "data-history-row-id": "r1" }, "Latest reply");
  root.add(oldNode, latestNode);
  const doc = {
    defaultView: {
      WheelEvent: class {
        type: string;
        deltaY?: number;
        constructor(type: string, init?: { deltaY?: number }) {
          this.type = type;
          this.deltaY = init?.deltaY;
        }
      },
      Event: class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
    },
    querySelectorAll: (sel: string) => (sel.includes("agent-chat-scroll") ? [root] : root.querySelectorAll(sel)),
  };
  const r0 = { ...row("r0", "user"), summary_line: "Older prompt" };
  const r1 = { ...row("r1", "assistant"), summary_line: "Latest reply" };
  expect(await scrollToMessageInChat(r0, [r0, r1], { document: doc })).toBe(true);
  expect(oldNode.scrolled).toBe(true);
  expect(wheelDeltas.some((d) => d < 0)).toBe(true);

  // Now start an in-flight search for an unmounted row and cancel via cancelChatNavigation() (e.g. session switch)
  let notFoundFired = false;
  const missing = { ...row("missing_old", "user"), summary_line: "Never arrives" };
  const pending = scrollToMessageInChat(missing, [missing, r0, r1], {
    document: doc,
    onNotFound: () => {
      notFoundFired = true;
    },
    afterLoad: async () => {
      cancelChatNavigation();
    },
  });
  expect(await pending).toBe(false);
  expect(notFoundFired).toBe(false);
});

test("followOutput re-pinning freezes a mounted-window seek unless upward wheel intent precedes scroll writes", async () => {
  class FakeEvent {
    type: string;
    deltaY?: number;
    constructor(type: string, init?: { deltaY?: number }) {
      this.type = type;
      this.deltaY = init?.deltaY;
    }
  }
  const rows: Row[] = Array.from({ length: 940 }, (_, idx) => ({
    ...row(`follow-row-${idx}`, "user"),
    timeline_index: idx,
  }));
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 94_000;
  root.clientHeight = 500;
  const extent = root.scrollHeight - root.clientHeight;
  root.scrollTop = extent;
  const doc = new Element().add(root);
  (doc as any).defaultView = {
    Event: FakeEvent,
    WheelEvent: FakeEvent,
    getComputedStyle: () => ({ flexDirection: "column" }),
  };
  let followOutput = true;
  let userIntentUntil = -1;
  let upwardWheelIntents = 0;
  let clock = 0;
  let lastTop = root.scrollTop;
  const render = () => {
    if (followOutput) {
      root.scrollTop = extent;
      lastTop = extent;
    }
    const first = Math.max(0, Math.min(rows.length - 1, Math.floor(root.scrollTop / 100)));
    root.children = [];
    for (let idx = first; idx <= Math.min(rows.length - 1, first + 4); idx++) {
      root.add(new Element({
        "data-history-row-id": `follow-row-${idx}`,
        "data-index": String(idx),
      }));
    }
  };
  root.addEventListener("wheel", (event) => {
    if ((event.deltaY ?? 0) < 0) {
      upwardWheelIntents++;
      userIntentUntil = clock + 100;
    }
  });
  root.addEventListener("scroll", () => {
    const top = root.scrollTop;
    const upward = top < lastTop - 1;
    const downward = top > lastTop + 1;
    if (followOutput && upward && clock < userIntentUntil) followOutput = false;
    if (!followOutput && downward && top >= extent - 1) followOutput = true;
    lastTop = top;
  });
  render();
  let reported: any = null;
  const found = await scrollToMessageInChat(rows[1], rows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => {
      clock += 100;
      render();
    },
    reportSeekDiagnostic: (entry) => { reported = entry; },
  });
  expect(found).toBe(true);
  expect(followOutput).toBe(false);
  expect(upwardWheelIntents).toBeGreaterThan(0);
  expect(root.querySelector('[data-history-row-id="follow-row-1"]')?.scrolled).toBe(true);
  expect(reported).toBeNull();
});

test("Markdown bold/code messages match HTML-rendered chat DOM, two <paseo-system> notices never collide on XML header, and Paseo virtualizer data-index=38 scrolls UP to row 1085", async () => {
  // 1. Markdown-formatted Outline row matches rendered HTML textContent (without ** or `)
  const mdRow: Row = {
    ...row("msg:assistant:100:abc", "assistant"),
    summary_line: "지시하신 대로 **코드는 일절 수정하지 않고**, **`OMP Free`** 에이전트로 조사했습니다.",
    message_text: "지시하신 대로 **코드는 일절 수정하지 않고**, **`OMP Free`** 에이전트로 조사했습니다.",
  };
  const mdRoot = new Element({ "data-testid": "agent-chat-scroll" });
  const mdNode = new Element(
    { "data-history-row-id": "native-md" },
    "지시하신 대로 코드는 일절 수정하지 않고, OMP Free 에이전트로 조사했습니다.",
  );
  mdRoot.add(mdNode);
  expect(await scrollToMessageInChat(mdRow, [mdRow], { document: new Element().add(mdRoot) })).toBe(true);
  expect(mdNode.scrolled).toBe(true);

  // 2. Two distinct <paseo-system> subagent notifications never collide on '<paseo-system version="1"...'
  const noticeA = '<paseo-system version="1" kind="agent-notification" source-agent-id="sub-aaa111" source-agent-title="Audit Alpha" event="finished"><agent-response>Alpha result</agent-response></paseo-system>';
  const noticeB = '<paseo-system version="1" kind="agent-notification" source-agent-id="sub-bbb222" source-agent-title="Audit Beta" event="finished"><agent-response>Beta result</agent-response></paseo-system>';
  const rowB: Row = { ...row("msg:user:2:b", "user"), summary_line: "[Subagent finished] Audit Beta", message_text: noticeB };
  expect(historyContainsRow({ complete: true, entries: [{ item: { type: "user_message", text: noticeA } }] }, rowB)).toBe(false);
  expect(historyContainsRow({ complete: true, entries: [{ item: { type: "plugin", data: { title: "Audit Beta" } } }] }, rowB)).toBe(true);

  // 3. Long 1150-row session at bottom of Paseo 40-item virtualizer (data-index="38" at scrollTop=9200):
  // Clicking row 1085 MUST scroll UPWARD and find row 1085 instead of confusing data-index=38 with row 38!
  const vRoot = new Element({ "data-testid": "agent-chat-scroll" });
  vRoot.scrollHeight = 10_000;
  vRoot.clientHeight = 800;
  vRoot.scrollTop = 9_200;
  const tailNode = new Element({ "data-history-row-id": "stream-38", "data-index": "38" }, "Checklist Progress OMP TODO");
  vRoot.add(tailNode);
  const allRows = Array.from({ length: 1150 }, (_, idx) => ({
    ...row(`r_${idx}`, idx % 2 === 0 ? "user" : "assistant"),
    summary_line: idx === 1085 ? "이건수정바로하지말고 검토만해 세션이 그렇게 길지않은데" : `Turn item ${idx}`,
    message_text: idx === 1085 ? "이건수정바로하지말고 검토만해 세션이 그렇게 길지않은데" : `Turn item ${idx}`,
  }));
  const vDoc = {
    defaultView: {
      WheelEvent: class {
        type: string;
        deltaY?: number;
        constructor(type: string, init?: { deltaY?: number }) {
          this.type = type;
          this.deltaY = init?.deltaY;
        }
      },
      Event: class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
    },
    querySelectorAll: (sel: string) => (sel.includes("agent-chat-scroll") ? [vRoot] : vRoot.querySelectorAll(sel)),
  };
  let targetMounted: any = null;
  let clock = 1000;
  const found = await scrollToMessageInChat(allRows[1085], allRows, {
    document: vDoc,
    now: () => (clock += 120),
    afterLoad: async () => {
      if (vRoot.scrollTop < 9_000 && !targetMounted) {
        targetMounted = new Element(
          { "data-history-row-id": "stream-32", "data-index": "32" },
          "이건수정바로하지말고 검토만해 세션이 그렇게 길지않은데",
        );
        vRoot.children = [targetMounted];
        targetMounted.parent = vRoot;
      }
    },
  });
  expect(found).toBe(true);
  expect(targetMounted?.scrolled).toBe(true);
});

test("short messages (<4 chars) match exact text/lines without substring false positives like ok in token", async () => {
  const shortMsgs = ["진행해", "ㅇㅇ", "ok", "고쳐"];
  for (const phrase of shortMsgs) {
    const root = new Element({ "data-testid": "agent-chat-scroll" });
    const falseMatch = new Element({ "data-history-row-id": "n-false" }, `token book ${phrase} extra words`);
    const targetNode = new Element({ "data-history-row-id": "n-exact" }, phrase);
    root.add(falseMatch, targetNode);
    const doc = new Element().add(root);
    const r = { ...row("short-id", "user"), summary_line: phrase, message_text: `<system-reminder>long block</system-reminder>\n${phrase}` };

    expect(await scrollToMessageInChat(r, [r], { document: doc })).toBe(true);
    expect(falseMatch.scrolled).toBe(false);
    expect(targetNode.scrolled).toBe(true);

    expect(historyContainsRow({ complete: true, entries: [{ item: { type: "user_message", text: `token book ${phrase} longer` } }] }, r)).toBe(false);
    expect(
      historyContainsRow(
        { complete: true, entries: [{ item: { type: "user_message", text: `<system-notice>notice</system-notice>\n${phrase}` } }] },
        r,
      ),
    ).toBe(true);
  }
});

test("duplicate phrase in middle turn jumps to exact ordinal node using adjacent unique boundaries", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc = new Element().add(root);
  const rows: Row[] = [
    { ...row("u0", "user"), summary_line: "npm test", message_text: "npm test" },
    { ...row("a1", "assistant"), summary_line: "Unique milestone alpha", message_text: "Unique milestone alpha" },
    { ...row("u2", "user"), summary_line: "npm test", message_text: "npm test" },
    { ...row("u3", "user"), summary_line: "npm test", message_text: "npm test" },
    { ...row("a4", "assistant"), summary_line: "Unique milestone beta", message_text: "Unique milestone beta" },
    { ...row("u5", "user"), summary_line: "npm test", message_text: "npm test" },
  ];
  const domNodes = rows.map((r, i) => new Element({ "data-history-row-id": `dom-${i}` }, r.summary_line));
  root.add(...domNodes);

  // Target index 3 (second "npm test" between milestone alpha and beta)
  expect(await scrollToMessageInChat(rows[3], rows, { document: doc })).toBe(true);
  expect(domNodes[0].scrolled).toBe(false);
  expect(domNodes[2].scrolled).toBe(false);
  expect(domNodes[3].scrolled).toBe(true);
  expect(domNodes[5].scrolled).toBe(false);
});

test("narrow viewport (<600px) does not click collapsed tool-call-group toggle to avoid opening ToolCallSheetModal", async () => {
  const f = fixture();
  (f.doc as any).defaultView = { innerWidth: 390 };
  expect(await scrollToMessageInChat(f.second, f.rows, f.options)).toBe(false);
  expect(f.clicks()).toBe(0);
  expect(f.group.scrolled).toBe(false);
});

test("Scenario 1 (A-1 & A-3): 0ms immediate jump to overscan row without getHistory, and missing row restores initialScrollTop promptly", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 30_000;
  root.clientHeight = 500;
  root.scrollTop = 18_240;
  (root as any).getBoundingClientRect = () => ({ top: 500, bottom: 1000 });
  const doc = new Element().add(root);
  class FakeNavigationEvent {
    type: string;
    deltaY?: number;
    constructor(type: string, init?: { deltaY?: number }) {
      this.type = type;
      this.deltaY = init?.deltaY;
    }
  }
  (doc as any).defaultView = { WheelEvent: FakeNavigationEvent, Event: FakeNavigationEvent };

  const rows: Row[] = Array.from({ length: 1850 }, (_, idx) => ({
    ...row(`msg-${idx}`, idx % 2 === 0 ? "user" : "assistant"),
    timeline_index: idx,
    summary_line: `Turn message ${idx}`,
    message_text: `Turn message ${idx}`,
  }));

  // Mount overscan 1816..1828 where 1816..1823 are outside viewport pixels and 1824..1828 are inside viewport.
  const domNodes = new Map<number, Element>();
  for (let i = 1816; i <= 1828; i++) {
    const node = new Element(
      { "data-history-row-id": `native-${i}`, "data-index": String(i - 1800) },
      `Turn message ${i}`,
    );
    (node as any).getBoundingClientRect = () =>
      i < 1824 ? { top: -200, bottom: -50 } : { top: 520, bottom: 980 };
    root.add(node);
    domNodes.set(i, node);
  }

  let waits = 0;
  const foundOverscan = await scrollToMessageInChat(rows[1819], rows, {
    document: doc,
    afterLoad: async () => {
      waits++;
    },
  });
  expect(foundOverscan).toBe(true);
  expect(waits).toBe(0);
  expect(domNodes.get(1819)?.scrolled).toBe(true);

  // Missing older row without getHistory cuts off via noProgressTimeoutMs (not 60s) and restores initialScrollTop
  root.scrollTop = 18_240;
  let clock = 0;
  let notFound = 0;
  const missingTarget: Row = {
    ...row("missing-old", "user"),
    timeline_index: 5,
    summary_line: "Archived prompt 5",
    message_text: "Archived prompt 5",
  };
  const wheelDeltas: Array<number | undefined> = [];
  root.addEventListener("wheel", (event) => { wheelDeltas.push(event?.deltaY); });
  const foundMissing = await scrollToMessageInChat(missingTarget, [missingTarget, ...rows], {
    document: doc,
    now: () => clock,
    afterLoad: async () => {
      clock += 500;
    },
    onNotFound: () => {
      notFound++;
    },
  });
  expect(foundMissing).toBe(false);
  expect(notFound).toBe(1);
  expect(clock).toBeLessThan(10_000);
  expect(root.scrollTop).toBe(18_240);
  // Restoration moves downward back to the original position, so it must first
  // dispatch downward wheel intent just like writeScrollPosition does.
  expect(wheelDeltas[wheelDeltas.length - 1]).toBeGreaterThan(0);
}, 20_000);

test("Scenario 2 (A-2): <paseo-system> message-id matches paseo-agent-message badge inside collapsed group and findTurn skips unmounted <paseo-system> for following Agent reply", async () => {
  const msgId = "74c63d4c-1111-2222-3333-444455556666";
  const sysXml = `<paseo-system version="1" kind="agent-notification" source-agent-id="sub-1" source-agent-title="Worker" message-id="${msgId}"><agent-response>Checked all files</agent-response></paseo-system>`;
  const uPrev: Row = { ...row("u-prev", "user"), timeline_index: 1775, summary_line: "Inspect the logs", message_text: "Inspect the logs" };
  const sysRow: Row = { ...row("u-sys", "user"), timeline_index: 1778, summary_line: "[Subagent notification] Worker", message_text: sysXml };
  const agentReply: Row = { ...row("ast-1779", "assistant"), timeline_index: 1779, summary_line: "Final diagnosis complete", message_text: "Final diagnosis complete" };
  const rows = [uPrev, sysRow, agentReply];

  expect(historyContainsRow({ complete: true, entries: [{ item: { type: "tool_call", callId: `paseo-agent-message:${msgId}` } }] }, sysRow)).toBe(true);
  expect(historyContainsRow({ complete: true, entries: [{ item: { type: "command", callId: `paseo-agent-message:${msgId}` } }] }, sysRow)).toBe(true);

  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc: any = new Element().add(root);
  doc.defaultView = { innerWidth: 1200 };

  const userNode = new Element({ "data-history-row-id": "native-u-prev" }, "Inspect the logs");
  const group = new Element({ "data-testid": "tool-call-group" }, "1 subagent message");
  const toggle = new Element({ role: "button", "aria-expanded": "false" });
  group.add(toggle);
  const msgBadge = new Element({ "data-tool-call-id": `paseo-agent-message:${msgId}` }, "Agent notification");
  let groupClicks = 0;
  toggle.onClick = () => {
    groupClicks++;
    toggle.attrs["aria-expanded"] = "true";
    group.add(msgBadge);
  };

  const turnSummary = new Element({ "data-testid": "turn-summary", "aria-expanded": "false" }, "Completed turn");
  const replyNode = new Element({ "data-history-row-id": "native-ast-1779" }, "Final diagnosis complete");
  let turnClicks = 0;
  turnSummary.onClick = () => {
    turnClicks++;
    turnSummary.attrs["aria-expanded"] = "true";
    root.add(replyNode);
  };

  root.add(userNode, group, turnSummary);

  // 1. Clicking <paseo-system> row expands tool-call-group and highlights paseo-agent-message:<id> badge
  expect(await scrollToMessageInChat(sysRow, rows, { document: doc, afterExpand: async () => {} })).toBe(true);
  expect(groupClicks).toBe(1);
  expect(msgBadge.scrolled).toBe(true);

  // 2. Narrow viewport (<600px) cannot confirm the collapsed target and fails closed
  msgBadge.scrolled = false;
  group.scrolled = false;
  toggle.attrs["aria-expanded"] = "false";
  group.children = [toggle];
  doc.defaultView.innerWidth = 390;
  expect(await scrollToMessageInChat(sysRow, rows, { document: doc, afterExpand: async () => {} })).toBe(false);
  expect(groupClicks).toBe(1);
  expect(group.scrolled).toBe(false);

  // 3. Clicking following Agent reply (row[1779]) skips unmounted <paseo-system> in findTurn, anchors on uPrev, expands turnSummary, and jumps to replyNode
  group.children = [toggle];
  expect(await scrollToMessageInChat(agentReply, rows, { document: doc, afterExpand: async () => {} })).toBe(true);
  expect(turnClicks).toBe(1);
  expect(replyNode.scrolled).toBe(true);
});

test("Scenario 3 (A-3 & A-4): duplicate tools (75x get_agent_activity/wait) and Compacted context ratio distortion never reverse scroll direction", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 100_000;
  root.clientHeight = 800;
  // Scroll position is 0.40 of extent even though mounted content is at row 1650 (compacted context distortion)
  root.scrollTop = 40_000;
  const wheelDeltas: number[] = [];
  root.onEvent = (ev) => {
    if (ev.type === "wheel" && typeof ev.deltaY === "number") wheelDeltas.push(ev.deltaY);
  };
  const doc: any = {
    defaultView: {
      WheelEvent: class {
        type: string;
        deltaY?: number;
        constructor(type: string, init?: { deltaY?: number }) {
          this.type = type;
          this.deltaY = init?.deltaY;
        }
      },
      Event: class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
    },
    querySelectorAll: (sel: string) => (sel.includes("agent-chat-scroll") ? [root] : root.querySelectorAll(sel)),
  };

  // Build 1861-row session with 75 repeated get_agent_activity & wait tools spanning 61..1851
  const rows: Row[] = Array.from({ length: 1861 }, (_, idx) => {
    if (idx % 24 === 13 && idx >= 61 && idx <= 1851) {
      return {
        ...row(`call_dup_${idx}`, "tool"),
        timeline_index: idx,
        tool_name: idx % 48 === 13 ? "get_agent_activity" : "wait",
        summary_line: idx % 48 === 13 ? "get_agent_activity" : "wait",
      };
    }
    return {
      ...row(`msg_${idx}`, idx % 2 === 0 ? "user" : "assistant"),
      timeline_index: idx,
      summary_line: idx === 1779 ? "Target summary ready" : `Unique turn content ${idx}`,
      message_text: idx === 1779 ? "Target summary ready" : `Unique turn content ${idx}`,
    };
  });

  // Currently mounted at scrollTop=40000: row 1650 + repeated duplicate tools + accidental partial mention of target phrase
  const compactBanner = new Element({ "data-testid": "compaction-banner" }, "Compacted context");
  const node1650 = new Element({ "data-history-row-id": "dom-1650", "data-index": "10" }, "Unique turn content 1650");
  const dupBadge = new Element({ "data-testid": "tool-call-badge" }, "get_agent_activity");
  const dupWait = new Element({ "data-testid": "tool-call-badge" }, "wait");
  const falsePremature = new Element({ "data-history-row-id": "dom-1651", "data-index": "11" }, "Unique turn content 1651 (Target summary ready)");
  const targetNode = new Element({ "data-history-row-id": "dom-1779", "data-index": "35" }, "Target summary ready");
  root.add(compactBanner, node1650, dupBadge, dupWait, falsePremature);

  const observedScrollTops: number[] = [];
  let clock = 0;
  const found = await scrollToMessageInChat(rows[1779], rows, {
    document: doc,
    now: () => (clock += 120),
    afterLoad: async () => {
      observedScrollTops.push(root.scrollTop);
      if (root.scrollTop > 40_000 && !root.children.includes(targetNode)) {
        root.children = [targetNode];
        targetNode.parent = root;
      }
    },
  });

  expect(found).toBe(true);
  expect(falsePremature.scrolled).toBe(false);
  expect(targetNode.scrolled).toBe(true);
  // Must have scrolled DOWNWARD (> 40_000), never upward!
  expect(observedScrollTops.every((top) => top > 40_000)).toBe(true);
});

test("streaming tail DOM churn does not keep an older unmounted seek alive", async () => {
  const rows: Row[] = Array.from({ length: 30 }, (_, idx) => ({
    ...row(idx === 5 ? "stream-target" : `stream-row-${idx}`, idx % 2 === 0 ? "user" : "assistant"),
    timeline_index: idx,
    summary_line: `Stream row ${idx} unique long text`,
    message_text: `Stream row ${idx} unique long text`,
  }));
  const target = rows[5];
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 5000;
  root.clientHeight = 500;
  root.scrollTop = 4500;
  root.add(
    new Element({ "data-history-row-id": "stream-row-25" }, "Stream row 25 unique long text"),
    new Element({ "data-history-row-id": "stream-row-26" }, "Stream row 26 unique long text"),
  );
  const doc = new Element().add(root);
  let clock = 0;
  let appended = 0;
  let notices = 0;
  const found = await scrollToMessageInChat(target, rows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => {
      clock += 100;
      appended++;
      root.add(new Element(
        { "data-history-row-id": `live-tail-${appended}` },
        `Live streaming tail ${appended} with unique long text`,
      ));
      root.scrollHeight += 120;
      root.scrollTop = root.scrollHeight - root.clientHeight;
    },
    onNotFound: () => { notices++; },
  });
  expect(found).toBe(false);
  expect(notices).toBe(1);
  expect(clock).toBeLessThanOrEqual(5000);
  expect(root.scrollTop).toBe(4500);
});

test("pagination pending without a spinner survives a slow first older page", async () => {
  const rows: Row[] = Array.from({ length: 100 }, (_, idx) => ({
    ...row(`pending-row-${idx}`, idx % 2 === 0 ? "user" : "assistant"),
    timeline_index: idx,
    summary_line: `Pending row ${idx} unique long text`,
    message_text: `Pending row ${idx} unique long text`,
  }));
  const target = rows[0];
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 10000;
  root.clientHeight = 500;
  root.scrollTop = 0;
  root.add(new Element({ "data-testid": "older-history-slot" }));
  for (let i = 80; i <= 89; i++) {
    root.add(new Element(
      { "data-history-row-id": `pending-row-${i}` },
      `Pending row ${i} unique long text`,
    ));
  }
  const doc = new Element().add(root);
  const targetNode = new Element(
    { "data-history-row-id": "pending-row-0" },
    "Pending row 0 unique long text",
  );
  let clock = 0;
  const found = await scrollToMessageInChat(target, rows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => {
      clock += 100;
      if (clock !== 3000 || root.children.includes(targetNode)) return;
      root.add(targetNode);
      for (let i = 1; i <= 79; i++) {
        root.add(new Element(
          { "data-history-row-id": `pending-row-${i}` },
          `Pending row ${i} unique long text`,
        ));
      }
    },
  });
  expect(found).toBe(true);
  expect(clock).toBeGreaterThanOrEqual(3000);
  expect(targetNode.scrolled).toBe(true);
});

test("deep jump time limit stops older-history pagination with a distinct cutoff", async () => {
  const rows: Row[] = Array.from({ length: 100 }, (_, idx) => ({
    ...row(`capped-row-${idx}`, idx % 2 === 0 ? "user" : "assistant"),
    timeline_index: idx,
    summary_line: `Capped row ${idx} unique long text`,
    message_text: `Capped row ${idx} unique long text`,
  }));
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 10000;
  root.clientHeight = 500;
  root.scrollTop = 0;
  root.add(new Element({ "data-testid": "older-history-slot" }));
  for (let i = 80; i <= 89; i++) {
    root.add(new Element(
      { "data-history-row-id": `capped-row-${i}` },
      `Capped row ${i} unique long text`,
    ));
  }
  const doc = new Element().add(root);
  let clock = 0;
  let deepStarts = 0;
  let failure: any = null;
  let reported: any = null;
  const found = await scrollToMessageInChat(rows[0], rows, {
    document: doc,
    now: () => clock,
    deepJumpTimeLimitMs: 1000,
    afterLoad: async () => { clock += 100; },
    onDeepSeekStart: () => { deepStarts++; },
    onNotFound: (entry) => { failure = entry; },
    reportSeekDiagnostic: (entry) => { reported = entry; },
  });
  expect(found).toBe(false);
  expect(clock).toBe(1000);
  expect(deepStarts).toBe(1);
  expect(failure).toMatchObject({
    kind: "cutoff",
    cutoff: "deep_jump_time_limit",
    deepSeek: true,
  });
  expect(reported?.error_code).toBe("deep_jump_time_limit");
  expect(reported?.seek?.cutoff).toBe("deep_jump_time_limit");
  expect(reported?.seek?.older_requests).toBeGreaterThan(0);
});

test("stalled pending older pagination without a spinner fails at the pagination cutoff", async () => {
  const rows: Row[] = Array.from({ length: 100 }, (_, idx) => ({
    ...row(`stalled-row-${idx}`, idx % 2 === 0 ? "user" : "assistant"),
    timeline_index: idx,
    summary_line: `Stalled row ${idx} unique long text`,
    message_text: `Stalled row ${idx} unique long text`,
  }));
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 10000;
  root.clientHeight = 500;
  root.scrollTop = 0;
  root.add(new Element({ "data-testid": "older-history-slot" }));
  for (let i = 80; i <= 89; i++) {
    root.add(new Element(
      { "data-history-row-id": `stalled-row-${i}` },
      `Stalled row ${i} unique long text`,
    ));
  }
  const doc = new Element().add(root);
  let clock = 0;
  let notices = 0;
  let failure: any = null;
  let reported: any = null;
  const found = await scrollToMessageInChat(rows[0], rows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => { clock += 100; },
    onNotFound: (entry) => { notices++; failure = entry; },
    reportSeekDiagnostic: (entry) => { reported = entry; },
  });
  expect(found).toBe(false);
  expect(notices).toBe(1);
  expect(clock).toBe(15000);
  expect(failure).toMatchObject({
    kind: "cutoff",
    cutoff: "pagination_stall",
    deepSeek: true,
    paginationObserved: false,
  });
  expect(reported?.seek?.cutoff).toBe("pagination_stall");
  expect(reported?.seek?.pagination_pending).toBe(true);
  expect(reported?.seek?.spinner_mounted).toBe(false);
  expect(reported?.seek?.older_requests).toBeGreaterThan(0);
});

test("older page arrival releases the pending latch so live-tail growth cannot reach the deadline", async () => {
  const rows: Row[] = Array.from({ length: 100 }, (_, idx) => ({
    ...row(`latch-row-${idx}`, idx % 2 === 0 ? "user" : "assistant"),
    timeline_index: idx,
    summary_line: `Latch row ${idx} unique long text`,
    message_text: `Latch row ${idx} unique long text`,
  }));
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 10000;
  root.clientHeight = 500;
  root.scrollTop = 0;
  root.add(new Element({ "data-testid": "older-history-slot" }));
  for (let i = 80; i <= 89; i++) {
    root.add(new Element(
      { "data-history-row-id": `latch-row-${i}` },
      `Latch row ${i} unique long text`,
    ));
  }
  const doc = new Element().add(root);
  let clock = 0;
  let prepended = false;
  let tail = 0;
  let failure: any = null;
  const found = await scrollToMessageInChat(rows[0], rows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => {
      clock += 100;
      if (!prepended) {
        prepended = true;
        const olderNodes: Element[] = [];
        for (let i = 70; i <= 79; i++) {
          olderNodes.push(new Element(
            { "data-history-row-id": `latch-row-${i}` },
            `Latch row ${i} unique long text`,
          ));
        }
        root.children.unshift(...olderNodes);
        for (const node of olderNodes) node.parent = root;
        root.scrollHeight += 1000;
        return;
      }
      tail++;
      if (tail <= 5) {
        root.add(new Element(
          { "data-history-row-id": `latch-live-tail-${tail}` },
          `Unrelated live tail row ${tail} with unique long text`,
        ));
      }
      // Streaming can keep growing the scroll extent even after the virtualizer
      // stops adding row nodes; extent growth alone must not look like a page.
      root.scrollHeight += 120;
    },
    onNotFound: (entry) => { failure = entry; },
  });
  expect(found).toBe(false);
  expect(failure).toMatchObject({ kind: "cutoff", cutoff: "pagination_stall" });
  expect(clock).toBeLessThan(20000);
});

test("unknown-order windows do not count live-tail growth as progress", async () => {
  const rows: Row[] = Array.from({ length: 30 }, (_, idx) => ({
    ...row(idx === 5 ? "unknown-target" : `unknown-row-${idx}`, idx % 2 === 0 ? "user" : "assistant"),
    timeline_index: idx,
    summary_line: `Unknown row ${idx} unique long text`,
    message_text: `Unknown row ${idx} unique long text`,
  }));
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 5000;
  root.clientHeight = 500;
  root.scrollTop = 4500;
  root.add(
    new Element({ "data-history-row-id": "skeleton-0", "data-index": "0" }),
    new Element({ "data-history-row-id": "skeleton-1", "data-index": "1" }),
  );
  const doc = new Element().add(root);
  let clock = 0;
  let tail = 0;
  let failure: any = null;
  const found = await scrollToMessageInChat(rows[5], rows, {
    document: doc,
    now: () => clock,
    noProgressTimeoutMs: 600,
    afterLoad: async () => {
      clock += 100;
      tail++;
      root.add(new Element(
        { "data-history-row-id": `unknown-live-tail-${tail}` },
        `Unrelated streaming tail ${tail}`,
      ));
      root.scrollHeight += 120;
      root.scrollTop = root.scrollHeight - root.clientHeight;
    },
    onNotFound: (entry) => { failure = entry; },
  });
  expect(found).toBe(false);
  expect(failure).toMatchObject({ kind: "cutoff", cutoff: "no_progress" });
  expect(clock).toBeLessThan(5000);
});

test("stale moved outcomes do not count layout drift while the spinner suppresses commands", async () => {
  const rows: Row[] = Array.from({ length: 100 }, (_, idx) => ({
    ...row(`stale-row-${idx}`, idx % 2 === 0 ? "user" : "assistant"),
    timeline_index: idx,
    summary_line: `Stale row ${idx} unique long text`,
    message_text: `Stale row ${idx} unique long text`,
  }));
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 100000;
  root.clientHeight = 500;
  root.scrollTop = 20000;
  for (let i = 80; i <= 89; i++) {
    root.add(new Element(
      { "data-history-row-id": `stale-row-${i}` },
      `Stale row ${i} unique long text`,
    ));
  }
  const doc = new Element().add(root);
  const spinner = new Element({ "data-testid": "load-older-history-spinner" });
  let freezeWrites = false;
  let currentTop = root.scrollTop;
  Object.defineProperty(root, "scrollTop", {
    get: () => currentTop,
    set: (value: number) => {
      if (!freezeWrites) currentTop = value;
    },
  });
  let clock = 0;
  let iteration = 0;
  let failure: any = null;
  const found = await scrollToMessageInChat(rows[0], rows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => {
      iteration++;
      clock += 100;
      if (iteration === 1) root.add(spinner);
      if (iteration >= 1 && iteration < 50) {
        root.scrollTop = Math.max(0, root.scrollTop - 100);
      }
      if (iteration === 50) {
        root.children = root.children.filter((node) => node !== spinner);
        freezeWrites = true;
      }
    },
    onNotFound: (entry) => { failure = entry; },
  });
  expect(found).toBe(false);
  expect(failure).toMatchObject({ kind: "cutoff", cutoff: "pagination_stall" });
  expect(clock).toBeLessThan(18000);
});

test("trusted user wheel cancels an unmounted seek while untrusted synthetic wheel does not", async () => {
  const rows: Row[] = Array.from({ length: 30 }, (_, idx) => ({
    ...row(idx === 5 ? "cancel-target" : `cancel-row-${idx}`, idx % 2 === 0 ? "user" : "assistant"),
    timeline_index: idx,
    summary_line: `Cancel row ${idx} unique long text`,
    message_text: `Cancel row ${idx} unique long text`,
  }));
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 5000;
  root.clientHeight = 500;
  root.scrollTop = 4500;
  root.add(
    new Element({ "data-history-row-id": "cancel-row-25" }, "Cancel row 25 unique long text"),
    new Element({ "data-history-row-id": "cancel-row-26" }, "Cancel row 26 unique long text"),
  );
  const doc = new Element().add(root);
  let clock = 0;
  let iterations = 0;
  let untrustedAt = 0;
  let trustedAt = 0;
  let notices = 0;
  const pending = scrollToMessageInChat(rows[5], rows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => {
      iterations++;
      clock += 100;
      if (iterations === 2) {
        untrustedAt = iterations;
        root.dispatchEvent({ type: "wheel", isTrusted: false });
      }
      if (iterations === 5) {
        trustedAt = iterations;
        root.scrollTop = 1234;
        root.dispatchEvent({ type: "wheel", isTrusted: true });
      }
    },
    onNotFound: () => { notices++; },
  });
  expect(await pending).toBe(false);
  expect(untrustedAt).toBe(2);
  expect(trustedAt).toBe(5);
  expect(iterations).toBeLessThanOrEqual(6);
  expect(notices).toBe(0);
  expect(root.scrollTop).toBe(1234);
});

test("user-intent listeners are cleaned up after found and not-found navigation", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const doc = new Element().add(root);
  const target = row("listener-target", "user");
  target.summary_line = "Listener target unique long text";
  target.message_text = "Listener target unique long text";
  root.add(new Element({ "data-history-row-id": "listener-target" }, "Listener target unique long text"));
  expect(await scrollToMessageInChat(target, [target], { document: doc })).toBe(true);
  expect(root.listenerCount()).toBe(0);
  expect(doc.listenerCount()).toBe(0);
  expect(root.listenerAdds).toBeGreaterThan(0);
  expect(doc.listenerAdds).toBeGreaterThan(0);
  expect(root.listenerRemovals).toBe(root.listenerAdds);
  expect(doc.listenerRemovals).toBe(doc.listenerAdds);

  const missing = row("listener-missing", "user");
  let notices = 0;
  let listenersSeenDuringNavigation = false;
  expect(await scrollToMessageInChat(missing, [missing, target], {
    document: doc,
    getHistory: async () => {
      listenersSeenDuringNavigation = root.listenerCount() > 0 && doc.listenerCount() > 0;
      return { entries: [], complete: true };
    },
    onNotFound: () => { notices++; },
  })).toBe(false);
  expect(notices).toBe(1);
  expect(listenersSeenDuringNavigation).toBe(true);
  expect(root.listenerCount()).toBe(0);
  expect(doc.listenerCount()).toBe(0);
  expect(root.listenerRemovals).toBe(root.listenerAdds);
  expect(doc.listenerRemovals).toBe(doc.listenerAdds);
});

test("long pre-compression seek survives slow older-history pagination (rendered chat, unmounted target)", async () => {
  // Beautiful-chat rendered DOM: composite turn/call ids, no native badges.
  // Target is 400+ entries above the mounted tail; each older page is slow.
  const turn = "agent_tool_turn:bd0497dd-5c4b-438f-a0af-7f523f912a6e";
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 8000;
  root.clientHeight = 700;
  root.scrollTop = 7300;
  const doc = new Element().add(root);
  const rows: Row[] = Array.from({ length: 800 }, (_, idx) => ({
    ...row(idx < 700 ? `outline-${idx}` : `tail-${idx}`, "assistant"),
    timeline_index: idx,
    summary_line: `Outline message ${idx}`,
    message_text: `Outline message ${idx}`,
  }));
  const tailNodes = [
    new Element({ "data-message-id": `${turn}/call_LFavL5HAdjeWTHphJ5T2RXUy` }, "readRead some-file.py"),
    new Element({ "data-message-id": "052b4947-7af9-4a69-a00f-5fb17a5cc414" }, "Tail reply text"),
  ];
  root.add(...tailNodes);
  const targetNode = new Element(
    { "data-message-id": `${turn}/call_00_sfrmago9exbschabupzaix7x` },
    "manage_context result ok False applied 0 failed 1 verification_failed",
  );
  const target: Row = {
    ...row("display_hermes_298396", "tool"),
    tool_call_id: "call_00_sfrmago9exbschabupzaix7x",
    tool_name: "manage_context",
    timeline_index: 753,
    summary_line: "0 managed, 1 failed",
    tool_output: '{"ok": false, "applied": 0, "failed": 1, "error": "verification_failed"}',
  };
  const allRows = [...rows.slice(0, 753), target, ...rows.slice(753)];
  let clock = 0;
  let pages = 0;
  const spinner = new Element({ "data-testid": "load-older-history-spinner" });
  root.add(spinner);
  const found = await scrollToMessageInChat(target, allRows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => {
      // Each older page takes 3s (relay + virtualizer settle); 5 pages to reach target.
      clock += 3000;
      pages++;
      if (pages >= 5) {
        root.children = root.children.filter((node) => node !== spinner);
        if (!root.children.includes(targetNode)) root.add(targetNode);
      }
    },
  });
  expect(found).toBe(true);
  expect(pages).toBeGreaterThanOrEqual(5);
  expect(targetNode.scrolled).toBe(true);
});

test("short (<=8 char) text needles never establish the mounted window (seek direction poison)", async () => {
  // Outline row 669 summary starts with "수정 결과 ..." (4-char needle "수정 결과").
  // Mounted chat "수정 결과를 보고서뿐 아니라 ..." must NOT bind to it: the only
  // honest answer is mounted=[] -> sweep up -> page older.
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 8000;
  root.clientHeight = 700;
  root.scrollTop = 7300;
  const doc = new Element().add(root);
  const rows: Row[] = Array.from({ length: 100 }, (_, idx) => ({
    ...row(`outline-${idx}`, "assistant"),
    timeline_index: idx,
    summary_line: idx === 69 ? "수정 결과 보고서 초안" : `Outline message ${idx}`,
    message_text: idx === 69 ? "수정 결과 보고서 초안" : `Outline message ${idx}`,
  }));
  root.add(new Element(
    { "data-message-id": "some-post-compression-message-id" },
    "수정 결과를 보고서뿐 아니라 실제 bulk 실행 경로와 시험 코드에서 대조하겠습니다",
  ));
  const target: Row = {
    ...row("outline-5-tool", "tool"),
    tool_call_id: "call_00_target0000000000000000000000",
    tool_name: "terminal",
    timeline_index: 5,
    summary_line: "terminal output",
  };
  const allRows = [target, ...rows];
  let clock = 0;
  const seenTops: number[] = [];
  const found = await scrollToMessageInChat(target, allRows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => { seenTops.push(root.scrollTop); clock += 500; },
  });
  // Target unreachable in this fixture, but seek must go UP (older), never tail-jump.
  expect(found).toBe(false);
  expect(Math.min(...seenTops)).toBeLessThan(7300);
  expect(root.scrollTop).toBe(7300);
});

test("nested rendered rows (parent + child share text) dedupe to a unique match despite faulty anchors", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 4000;
  root.clientHeight = 800;
  root.scrollTop = 3200;
  const doc = new Element().add(root);
  const rows: Row[] = Array.from({ length: 20 }, (_, idx) => ({
    ...row(`outline-${idx}`, "assistant"),
    timeline_index: idx,
    summary_line: `Outline message ${idx}`,
    message_text: `Outline message ${idx}`,
  }));
  const target: Row = {
    ...row("msg:user:1794996946812:902a43a2f331", "user"),
    timeline_index: 10,
    summary_line: "우선 커밋하고 PR생성해줘",
    message_text: "우선 커밋하고 PR생성해줘",
  };
  const allRows = [...rows.slice(0, 10), target, ...rows.slice(10)];
  // beautiful-chat nesting: outer ROW wraps inner ROW with identical text.
  const inner = new Element({ "data-history-row-id": "msg_1794996946726_975decyxg" }, "You19:15:46우선 커밋하고 PR생성해줘");
  const outer = new Element({ "data-message-id": "msg_1794996946726_975decyxg" }, "").add(inner);
  outer.textContent = "You19:15:46우선 커밋하고 PR생성해줘";
  root.add(outer);
  // A faulty lower anchor before the target (wrong boundary guess).
  root.add(new Element({ "data-message-id": "outline-anchor" }, "Outline message 3"));
  const found = await scrollToMessageInChat(target, allRows, { document: doc });
  expect(found).toBe(true);
  expect(outer.scrolled).toBe(true);
});

test("seek keeps sweeping up right after older pagination despite spurious fresh text match", async () => {
  // Trace: top=65 at extent, needOlder fires once (49->92 rows), then a fresh
  // text match flips direction downward and the seek dies at restore.
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 9282;
  root.clientHeight = 709;
  root.scrollTop = 65;
  const doc = new Element().add(root);
  const rows: Row[] = Array.from({ length: 150 }, (_, idx) => ({
    ...row(`outline-${idx}`, "assistant"),
    timeline_index: 605 + idx,
    summary_line: `Outline message ${605 + idx}`,
    message_text: `Outline message ${605 + idx}`,
  }));
  const target: Row = {
    ...row("display_hermes_298396", "tool"),
    tool_call_id: "call_00_sfrmago9exbschabupzaix7x",
    tool_name: "manage_context",
    timeline_index: 753,
    summary_line: "0 managed, 1 failed",
  };
  const allRows = [...rows.slice(0, 148), target, ...rows.slice(148)];
  // Freshly paged chat text that spuriously matches a NEWER outline row.
  root.add(new Element({ "data-message-id": "fresh-assistant-mid" }, "Outline message 754 plus unrelated paged suffix text here"));
  const targetNode = new Element(
    { "data-message-id": "agent_tool_turn:t/call_00_sfrmago9exbschabupzaix7x" },
    "manage_context result verification_failed",
  );
  let clock = 0;
  let pages = 0;
  const seenTops: number[] = [];
  const found = await scrollToMessageInChat(target, allRows, {
    document: doc,
    now: () => clock,
    afterLoad: async () => {
      seenTops.push(root.scrollTop);
      clock += 500;
      pages++;
      if (pages >= 3 && !root.children.includes(targetNode)) root.add(targetNode);
    },
  });
  expect(found).toBe(true);
  // Must keep paging upward, never jump back down past the start.
  expect(Math.max(...seenTops)).toBeLessThanOrEqual(65 + 709 * 2);
});

test("UUID-prefixed user prompt ignores better-paseo tool/thought rows that embed UUID or full prompt", async () => {
  const promptText = "1d347bc9-0164-4593-93a4-4dbf3119a9ae 세션에서 세션압축이안되네 왜이러는거지?";
  const userRow: Row = {
    ...row("msg:user:1796133698033:aaa111", "user"),
    timeline_index: 0,
    summary_line: promptText,
    message_text: promptText,
  };
  const evalTool: Row = {
    ...row("display_1", "tool"),
    tool_call_id: "call_eval_1|fc_1",
    tool_name: "eval",
    timeline_index: 1,
    summary_line: "sessions 100",
  };
  const bashTool: Row = {
    ...row("display_2", "tool"),
    tool_call_id: "call_bash_2|fc_2",
    tool_name: "bash",
    timeline_index: 2,
    summary_line: "daemon logs",
  };
  const assistantRow: Row = {
    ...row("msg:assistant:1796134000000:bbb222", "assistant"),
    timeline_index: 3,
    summary_line: "확인했습니다",
    message_text: "확인했습니다",
  };
  const rows = [userRow, evalTool, bashTool, assistantRow];

  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 10000;
  root.clientHeight = 700;
  root.scrollTop = 7000;
  const doc = new Element().add(root);

  const userNode = new Element(
    {
      "data-index": "0",
      "data-history-row-id": "better-paseo/draft_msg_1796133697854:initial-message/0",
      "data-message-id": "draft_msg_1796133697854:initial-message",
      "data-plugin-row": "true",
    },
    promptText,
  );
  const thoughtNode = new Element(
    {
      "data-index": "1",
      "data-history-row-id": "better-paseo/thought_1/0",
      "data-message-id": "thought_1",
    },
    `Checking ${promptText}`,
  );
  const evalNode = new Element(
    {
      "data-index": "2",
      "data-history-row-id": "better-paseo/agent_tool_call_eval_1|fc_1/0",
      "data-message-id": "agent_tool_call_eval_1|fc_1",
    },
    `eval\nsessions 100\n01a231e9 ${promptText}`,
  );
  const bashNode = new Element(
    {
      "data-index": "3",
      "data-history-row-id": "better-paseo/agent_tool_call_bash_2|fc_2/0",
      "data-message-id": "agent_tool_call_bash_2|fc_2",
    },
    `bash\nrg 1d347bc9-0164-4593-93a4-4dbf3119a9ae daemon.log\nws_slow_request`,
  );
  const astNode = new Element(
    {
      "data-index": "4",
      "data-history-row-id": "better-paseo/ast-msg-1/0",
      "data-message-id": "ast-msg-1",
    },
    "확인했습니다",
  );
  root.add(userNode, thoughtNode, evalNode, bashNode, astNode);

  const found = await scrollToMessageInChat(userRow, rows, { document: doc });
  expect(found).toBe(true);
  expect(userNode.scrolled).toBe(true);
  expect(thoughtNode.scrolled).toBe(false);
  expect(evalNode.scrolled).toBe(false);
  expect(bashNode.scrolled).toBe(false);
});

test("unmounted UUID-prefixed prompt never false-matches mounted tool logs and paginates older to load target", async () => {
  const promptText = "1d347bc9-0164-4593-93a4-4dbf3119a9ae 세션에서 세션압축이안되네 왜이러는거지?";
  const userRow: Row = {
    ...row("msg:user:1796133698033:aaa111", "user"),
    timeline_index: 0,
    summary_line: promptText,
    message_text: promptText,
  };
  const bashTool: Row = {
    ...row("display_1", "tool"),
    tool_call_id: "call_bash_log|fc_1",
    tool_name: "bash",
    timeline_index: 1,
    summary_line: "rg daemon logs",
  };
  const sendTool: Row = {
    ...row("display_2", "tool"),
    tool_call_id: "call_send_prompt|fc_2",
    tool_name: "send_agent_prompt",
    timeline_index: 2,
    summary_line: "send_agent_prompt",
  };
  const rows = [userRow, bashTool, sendTool];

  const makeTailRoot = () => {
    const root = new Element({ "data-testid": "agent-chat-scroll" });
    root.scrollHeight = 8000;
    root.clientHeight = 700;
    root.scrollTop = 7300;
    const bashNode = new Element(
      {
        "data-index": "0",
        "data-history-row-id": "better-paseo/agent_tool_call_bash_log|fc_1/0",
        "data-message-id": "agent_tool_call_bash_log|fc_1",
      },
      `bash\nrg 1d347bc9-0164-4593-93a4-4dbf3119a9ae\n${promptText}`,
    );
    const sendNode = new Element(
      {
        "data-index": "1",
        "data-history-row-id": "better-paseo/agent_tool_call_send_prompt|fc_2/0",
        "data-message-id": "agent_tool_call_send_prompt|fc_2",
      },
      "send_agent_prompt queued",
    );
    root.add(bashNode, sendNode);
    return { root, bashNode, sendNode, doc: new Element().add(root) };
  };

  // Case 1: older history loads after seeking up to top edge -> scrolls to real user message.
  const f1 = makeTailRoot();
  const userNode = new Element(
    {
      "data-index": "0",
      "data-history-row-id": "better-paseo/draft_msg_1796133697854:initial-message/0",
      "data-message-id": "draft_msg_1796133697854:initial-message",
    },
    promptText,
  );
  let loaded = false;
  let clock1 = 0;
  const found1 = await scrollToMessageInChat(userRow, rows, {
    document: f1.doc,
    now: () => clock1,
    afterLoad: async () => {
      clock1 += 120;
      if (f1.root.scrollTop <= 2 && !loaded) {
        loaded = true;
        f1.root.children = [userNode, f1.bashNode, f1.sendNode];
        userNode.parent = f1.root;
      }
    },
  });
  expect(found1).toBe(true);
  expect(loaded).toBe(true);
  expect(userNode.scrolled).toBe(true);
  expect(f1.bashNode.scrolled).toBe(false);

  // Case 2: target never loads -> must return false and fire onNotFound instead of jumping to bashNode.
  const f2 = makeTailRoot();
  let notFound = false;
  let clock2 = 0;
  const found2 = await scrollToMessageInChat(userRow, rows, {
    document: f2.doc,
    now: () => clock2,
    noProgressTimeoutMs: 600,
    afterLoad: async () => { clock2 += 200; },
    onNotFound: () => { notFound = true; },
  });
  expect(found2).toBe(false);
  expect(notFound).toBe(true);
  expect(f2.bashNode.scrolled).toBe(false);
  expect(f2.root.scrollTop).toBe(7300);
});

test("exact-ID neighbor boundary blocks false quote match even at scrollTop=0, and virtual/spinner edges guard atOlderEdge", async () => {
  const userRow: Row = {
    ...row("msg:user:100:first", "user"),
    timeline_index: 0,
    summary_line: "Check daemon logs for compaction error in session",
    message_text: "Check daemon logs for compaction error in session",
  };
  const midTool: Row = {
    ...row("display_1", "tool"),
    tool_call_id: "call_mid_1",
    tool_name: "read",
    timeline_index: 1,
    summary_line: "read",
  };
  const laterAst: Row = {
    ...row("msg:assistant:200:later", "assistant"),
    timeline_index: 2,
    summary_line: "Quoted summary",
    message_text: "Quoted: Check daemon logs for compaction error in session",
  };
  const rows = [userRow, midTool, laterAst];

  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 5000;
  root.clientHeight = 700;
  root.scrollTop = 0;
  const spinner = new Element({ "data-testid": "load-older-history-spinner" });
  const midNode = new Element({ "data-index": "5", "data-message-id": "agent_tool_call_mid_1" }, "read output");
  const laterAstNode = new Element(
    { "data-index": "6", "data-message-id": "later-ast-id" },
    "Quoted: Check daemon logs for compaction error in session",
  );
  root.add(spinner, midNode, laterAstNode);
  const doc = new Element().add(root);

  const realUserNode = new Element({ "data-index": "0", "data-message-id": "real-user-id" }, userRow.message_text!);
  let clock = 0;
  let polls = 0;
  const found = await scrollToMessageInChat(userRow, rows, {
    document: doc,
    now: () => (clock += 150),
    afterLoad: async () => {
      polls++;
      if (polls === 3) {
        root.children = [realUserNode, midNode, laterAstNode];
        realUserNode.parent = root;
      }
    },
  });
  expect(found).toBe(true);
  expect(polls).toBeGreaterThanOrEqual(3);
  expect(realUserNode.scrolled).toBe(true);
  expect(laterAstNode.scrolled).toBe(false);
});

test("identityMatches handles plugin-projected tool/colon IDs and scrolls tool & collapsed group rows", async () => {
  expect(identityMatches("better-paseo/agent_tool_call_abc|fc_def/0", "call_abc|fc_def")).toBe(true);
  expect(identityMatches("beautiful-chat/agent_tool_call_abc/0", "call_abc")).toBe(true);
  expect(identityMatches("better-paseo/draft_msg_1796:initial-message/0", "draft_msg_1796:initial-message")).toBe(true);

  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 4000;
  root.clientHeight = 700;
  const doc = new Element().add(root);

  const toolRow: Row = {
    ...row("display_1", "tool"),
    tool_call_id: "call_abc|fc_def",
    tool_name: "bash",
    timeline_index: 0,
    summary_line: "echo ok",
  };
  const toolNode = new Element(
    { "data-index": "0", "data-history-row-id": "better-paseo/agent_tool_call_abc|fc_def/0" },
    "bash\necho ok",
  );
  root.add(toolNode);
  expect(await scrollToMessageInChat(toolRow, [toolRow], { document: doc })).toBe(true);
  expect(toolNode.scrolled).toBe(true);

  // Collapsed native group row (Outline group click passes group.children[0])
  const g1: Row = { ...row("display_g1", "tool"), tool_call_id: "call_g1", tool_name: "read", timeline_index: 0, summary_line: "read a.ts" };
  const g2: Row = { ...row("display_g2", "tool"), tool_call_id: "call_g2", tool_name: "read", timeline_index: 1, summary_line: "read b.ts" };
  const gRoot = new Element({ "data-testid": "agent-chat-scroll" });
  const host = new Element({ "data-history-row-id": "agent_tool_call_g1" });
  const group = new Element({ "data-testid": "tool-call-group" }, "2 tool calls");
  const toggle = new Element({ role: "button", "aria-expanded": "false" });
  const b1 = new Element({ "data-testid": "tool-call-badge" }, "read a.ts");
  const b2 = new Element({ "data-testid": "tool-call-badge" }, "read b.ts");
  toggle.onClick = () => {
    toggle.attrs["aria-expanded"] = "true";
    group.add(b1, b2);
  };
  group.add(toggle);
  host.add(group);
  gRoot.add(host);
  expect(await scrollToMessageInChat(g1, [g1, g2], {
    document: new Element().add(gRoot),
    afterExpand: async () => {},
  })).toBe(true);
  expect(b1.scrolled).toBe(true);
});

test("agent-notification user row without <paseo-system> tag matches paseo-agent-message node and ignores normal tools", async () => {
  const notifText =
    "Agent 1d347bc9-0164-4593-93a4-4dbf3119a9ae (opencode 현재 무료모델만쓰는걸로아는데) errored.\n\nServer: srv_1\n\n<agent-response>\nGateway disconnected";
  const notifRow: Row = {
    ...row("msg:user:300:notif", "user"),
    timeline_index: 1,
    summary_line: notifText.slice(0, 120),
    message_text: notifText,
  };
  const listTool: Row = {
    ...row("display_0", "tool"),
    tool_call_id: "call_list_agents",
    tool_name: "list_agents",
    timeline_index: 0,
    summary_line: "agents_count=21",
  };
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const listNode = new Element(
    {
      "data-index": "0",
      "data-history-row-id": "better-paseo/agent_tool_call_list_agents/0",
      "data-message-id": "agent_tool_call_list_agents",
    },
    `list_agents\nAgent 1d347bc9-0164-4593-93a4-4dbf3119a9ae (opencode 현재 무료모델만쓰는걸로아는데)`,
  );
  const notifNode = new Element(
    {
      "data-index": "1",
      "data-history-row-id": "better-paseo/agent_tool_paseo-agent-message:3a18d6ea-f0a0-43c5-9721-64862b2dc5eb/0",
      "data-message-id": "agent_tool_paseo-agent-message:3a18d6ea-f0a0-43c5-9721-64862b2dc5eb",
    },
    `agent_errored\n${notifText}`,
  );
  root.add(listNode, notifNode);
  const doc = new Element().add(root);

  expect(await scrollToMessageInChat(notifRow, [listTool, notifRow], { document: doc })).toBe(true);
  expect(notifNode.scrolled).toBe(true);
  expect(listNode.scrolled).toBe(false);
});

test("native role guard prevents user rows from matching assistant-message nodes and vice versa", async () => {
  const userRow: Row = {
    ...row("msg:user:10:u1", "user"),
    timeline_index: 0,
    summary_line: "Please inspect the failing compaction state",
    message_text: "Please inspect the failing compaction state",
  };
  const astRow: Row = {
    ...row("msg:assistant:20:a1", "assistant"),
    timeline_index: 1,
    summary_line: "Compaction failed with code -32603",
    message_text: "Compaction failed with code -32603",
  };
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  const userDom = new Element({ "data-history-row-id": "native-u1" }).add(
    new Element({ "data-testid": "user-message" }, "Compaction failed with code -32603"),
  );
  userDom.textContent = "Compaction failed with code -32603";
  const astDom = new Element({ "data-history-row-id": "native-a1" }).add(
    new Element({ "data-testid": "assistant-message" }, "Please inspect the failing compaction state"),
  );
  astDom.textContent = "Please inspect the failing compaction state";
  root.add(
    new Element({ "data-testid": "older-history-slot" }),
    userDom,
    astDom,
  );
  const doc = new Element().add(root);

  expect(await scrollToMessageInChat(userRow, [userRow, astRow], {
    document: doc,
    noProgressTimeoutMs: 250,
  })).toBe(false);
  expect(astDom.scrolled).toBe(false);

  expect(await scrollToMessageInChat(astRow, [userRow, astRow], {
    document: doc,
    noProgressTimeoutMs: 250,
  })).toBe(false);
  expect(userDom.scrolled).toBe(false);
});

test("positionally aligned but unidentifiable user rows are not jumped", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 2000;
  root.clientHeight = 500;
  root.scrollTop = 0;
  const doc = new Element().add(root);
  const toolBefore: Row = {
    ...row("display_before", "tool"),
    tool_call_id: "call_anchor_before",
    timeline_index: 0,
    summary_line: "anchor before",
  };
  const target: Row = {
    ...row("msg:user:1700000000000:aabbccdd", "user"),
    timeline_index: 1,
    summary_line: "the original prompt text",
    message_text: "the original prompt text",
  };
  const toolAfter: Row = {
    ...row("display_after", "tool"),
    tool_call_id: "call_anchor_after",
    timeline_index: 2,
    summary_line: "anchor after",
  };
  const rows = [toolBefore, target, toolAfter];
  // Worst case: the host synthesized an unguessable positional id for the
  // first user message AND the rendered text does not match the outline needle.
  const beforeNode = new Element(
    { "data-history-row-id": "agent_tool_call_anchor_before", "data-message-id": "agent_tool_call_anchor_before" },
    "anchor before output",
  );
  const targetNode = new Element(
    { "data-history-row-id": "user_1700000000000_ab12cd_3", "data-message-id": "user_1700000000000_ab12cd_3" },
    "rewritten rendered decoration",
  );
  const afterNode = new Element(
    { "data-history-row-id": "agent_tool_call_anchor_after", "data-message-id": "agent_tool_call_anchor_after" },
    "anchor after output",
  );
  root.add(beforeNode, targetNode, afterNode);
  let clock = 0;
  let notices = 0;
  const found = await scrollToMessageInChat(target, rows, {
    document: doc,
    now: () => clock,
    noProgressTimeoutMs: 500,
    afterLoad: async () => { clock += 250; },
    onNotFound: () => { notices++; },
  });
  expect(found).toBe(false);
  expect(notices).toBe(1);
  expect(targetNode.scrolled).toBe(false);
  expect(beforeNode.scrolled).toBe(false);
  expect(afterNode.scrolled).toBe(false);
});

test("identifier-less rows do not jump even when their exact text is mounted", async () => {
  const target: Row = {
    ...row("outline-only-id", "user"),
    item_id: null,
    timeline_index: 0,
    summary_line: "first session prompt exact text",
    message_text: "first session prompt exact text",
  };
  const anchor: Row = {
    ...row("anchor-after", "assistant"),
    timeline_index: 1,
    summary_line: "assistant anchor unique long text",
    message_text: "assistant anchor unique long text",
  };
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 1000;
  root.clientHeight = 500;
  root.scrollTop = 0;
  const targetNode = new Element(
    { "data-history-row-id": "user_1700000000000_deadbeef_3" },
    "first session prompt exact text",
  );
  root.add(
    targetNode,
    new Element({ "data-history-row-id": "anchor-after" }, "assistant anchor unique long text"),
  );
  const doc = new Element().add(root);
  let clock = 0;
  let notices = 0;
  const found = await scrollToMessageInChat(target, [target, anchor], {
    document: doc,
    now: () => clock,
    noProgressTimeoutMs: 250,
    afterLoad: async () => { clock += 250; },
    onNotFound: () => { notices++; },
  });
  expect(found).toBe(false);
  expect(notices).toBe(1);
  expect(targetNode.scrolled).toBe(false);
});

test("fallback timeline row identity prefers clientMessageId over messageId (host stream id precedence)", async () => {
  const { buildFallbackTimelineRows } = await import("./fallbackTimeline");
  const rows = buildFallbackTimelineRows([{
    seqStart: 7,
    item: { type: "user_message", messageId: "server-mid", clientMessageId: "client-mid", text: "hello world" },
  }]);
  expect(rows).toHaveLength(1);
  expect(rows[0].item_id).toBe("client-mid");
  // Host order is clientMessageId || messageId || synthesized; item.id stays last.
  const onlyServer = buildFallbackTimelineRows([{
    seqStart: 8,
    item: { type: "user_message", messageId: "server-mid", text: "hello world" },
  }]);
  expect(onlyServer[0].item_id).toBe("server-mid");
  const onlyId = buildFallbackTimelineRows([{
    seqStart: 9,
    item: { type: "user_message", id: "item-id", text: "hello world" },
  }]);
  expect(onlyId[0].item_id).toBe("item-id");
});

test("a failed seek that closed the order gap leaves the scroll where it is; zero-progress failure still restores", async () => {
  const build = () => {
    const root = new Element({ "data-testid": "agent-chat-scroll" });
    root.scrollHeight = 20000;
    root.clientHeight = 500;
    root.scrollTop = 6000;
    const doc = new Element().add(root);
    const rows: Row[] = Array.from({ length: 100 }, (_, idx) => ({
      ...row(`prow_${idx}`, idx % 2 === 0 ? "user" : "assistant"),
      timeline_index: idx,
      summary_line: `Progress row ${idx} unique long text`,
      message_text: `Progress row ${idx} unique long text`,
    }));
    return { root, doc, rows };
  };

  // Progress variant: the window follows the scroll but the host never renders
  // the target stream item, so the gap closes to zero without a match.
  {
    const { root, doc, rows } = build();
    const target = rows[10];
    const render = () => {
      const first = Math.max(0, Math.floor(root.scrollTop / 100));
      root.children = [];
      for (let i = first; i <= Math.min(99, first + 4); i++) {
        if (i === 10) continue;
        root.add(new Element(
          { "data-history-row-id": `prow_${i}`, "data-index": String(i - first) },
          rows[i].summary_line,
        ));
      }
    };
    render();
    let clock = 0;
    let notices = 0;
    const found = await scrollToMessageInChat(target, rows, {
      document: doc,
      now: () => clock,
      noProgressTimeoutMs: 800,
      afterLoad: async () => { clock += 100; render(); },
      onNotFound: () => { notices++; },
    });
    expect(found).toBe(false);
    expect(notices).toBe(1);
    expect(root.scrollTop).toBeLessThan(6000);
  }

  // Zero-progress variant: the mounted window never changes, so the initial
  // scroll position is restored exactly as before.
  {
    const { root, doc, rows } = build();
    const target = rows[10];
    for (let i = 60; i <= 64; i++) {
      root.add(new Element(
        { "data-history-row-id": `prow_${i}`, "data-index": String(i - 60) },
        rows[i].summary_line,
      ));
    }
    let clock = 0;
    const found = await scrollToMessageInChat(target, rows, {
      document: doc,
      now: () => clock,
      noProgressTimeoutMs: 800,
      afterLoad: async () => { clock += 100; },
    });
    expect(found).toBe(false);
    expect(root.scrollTop).toBe(6000);
  }
});

test("a failed seek emits one structural diagnostic entry without message text", async () => {
  const { clearClientPerf, recentClientPerf } = await import("./diagnostics");
  const {
    recentClientSeekDiagnostics,
    recordClientSeekDiagnostic,
    resetClientSeekDiagnosticsForTest,
  } = await import("../server/clientDiagnostics.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const diagnosticsDir = mkdtempSync(join(tmpdir(), "session-nav-client-diag-"));
  const diagnosticsFile = join(diagnosticsDir, "seek-diagnostics.jsonl");
  const previousDiagnosticsFile = process.env.SESSION_NAVIGATION_SEEK_DIAGNOSTICS_FILE;
  const globalMode = globalThis as { __sessionNavPerfDiagMode?: unknown };
  const previousMode = globalMode.__sessionNavPerfDiagMode;
  process.env.SESSION_NAVIGATION_SEEK_DIAGNOSTICS_FILE = diagnosticsFile;
  globalMode.__sessionNavPerfDiagMode = "off";
  resetClientSeekDiagnosticsForTest();
  clearClientPerf();
  try {
    const root = new Element({ "data-testid": "agent-chat-scroll" });
    root.scrollHeight = 20000;
    root.clientHeight = 500;
    root.scrollTop = 6000;
    // Freeze the window away from the older edge so this diagnostic covers the
    // idle no-progress cutoff rather than the pagination-pending stall cutoff.
    root.scrollTo = () => {};
    const doc = new Element().add(root);
    const rows: Row[] = Array.from({ length: 100 }, (_, idx) => ({
      ...row(`drow_${idx}`, idx % 2 === 0 ? "user" : "assistant"),
      timeline_index: idx,
      summary_line: `Diagnostic row ${idx} unique long text`,
      message_text: `Diagnostic row ${idx} unique long text`,
    }));
    const target = rows[10];
    for (let i = 60; i <= 64; i++) {
      const node = new Element(
        { "data-history-row-id": `drow_${i}`, "data-index": String(i - 60) },
        rows[i].summary_line,
      );
      if (i % 2 === 0) node.add(new Element({ "data-testid": "user-message" }, rows[i].summary_line));
      else node.add(new Element({ "data-testid": "assistant-message" }, rows[i].summary_line));
      root.add(node);
    }
    // A stray role marker outside any ROW candidate must be counted separately.
    root.add(new Element({ "data-testid": "user-message" }, "stray compositor artifact"));
    let clock = 0;
    const found = await scrollToMessageInChat(target, rows, {
      document: doc,
      now: () => clock,
      noProgressTimeoutMs: 800,
      afterLoad: async () => { clock += 100; },
      reportSeekDiagnostic: (entry) => {
        recordClientSeekDiagnostic(entry);
      },
    });
    expect(found).toBe(false);
    const entries = recentClientPerf().filter((entry) => entry.op === "chatJump.seek");
    expect(entries).toHaveLength(1);
    const seek = entries[0].seek;
    expect(seek).toBeDefined();
    expect(typeof seek?.row_candidates).toBe("number");
    expect(typeof seek?.with_history_row_id).toBe("number");
    expect(typeof seek?.with_message_id).toBe("number");
    expect(typeof seek?.needle_outside_rows).toBe("boolean");
    expect(typeof seek?.user_message_inside).toBe("number");
    expect(typeof seek?.user_message_outside).toBe("number");
    expect(typeof seek?.assistant_message_inside).toBe("number");
    expect(typeof seek?.assistant_message_outside).toBe("number");
    expect(seek?.user_message_inside).toBeGreaterThanOrEqual(2);
    expect(seek?.user_message_outside).toBe(1);
    expect(seek?.target_kind).toBe("user");
    expect(seek?.target_order).toBe(10);
    expect(seek?.mounted_min_order).toBe(60);
    expect(seek?.mounted_max_order).toBe(64);
    expect(seek?.cutoff).toBe("no_progress");
    expect(entries[0].ok).toBe(false);
    // Structural facts only: no message text or needle content may leak.
    expect(JSON.stringify(entries[0])).not.toContain("Diagnostic row");
    expect(JSON.stringify(entries[0])).not.toContain("unique long text");

    // Even with perf diagnostics explicitly off, the failure reaches the
    // server-side persistent surface through the strict diagnostic report path.
    const persistentEntries = recentClientSeekDiagnostics();
    expect(persistentEntries).toHaveLength(1);
    expect(persistentEntries[0].op).toBe("chatJump.seek");
    expect(persistentEntries[0].seek.cutoff).toBe("no_progress");
    expect(persistentEntries[0].seek.target_order).toBe(10);
    expect(persistentEntries[0].seek.older_requests).toBe(0);
    expect(persistentEntries[0].seek.scroll_position).toBe(6000);
    expect(persistentEntries[0].seek.scroll_extent).toBe(19500);
    expect(persistentEntries[0].seek.older_edge_reached).toBe(false);
    expect(persistentEntries[0].seek.virtual_index_zero_mounted).toBe(true);
    expect(persistentEntries[0].seek.pagination_slot_mounted).toBe(false);
    expect(persistentEntries[0].seek.pagination_pending).toBe(false);
    expect(persistentEntries[0].seek.spinner_mounted).toBe(false);
    expect(JSON.stringify(persistentEntries[0])).not.toContain("Diagnostic row");
    expect(JSON.stringify(persistentEntries[0])).not.toContain("unique long text");

    // Clearing only process memory simulates a daemon restart; the bounded
    // JSONL backing file repopulates the inspectable ring on the next read.
    resetClientSeekDiagnosticsForTest();
    expect(recentClientSeekDiagnostics()).toHaveLength(1);
  } finally {
    if (previousDiagnosticsFile === undefined) delete process.env.SESSION_NAVIGATION_SEEK_DIAGNOSTICS_FILE;
    else process.env.SESSION_NAVIGATION_SEEK_DIAGNOSTICS_FILE = previousDiagnosticsFile;
    if (previousMode === undefined) delete globalMode.__sessionNavPerfDiagMode;
    else globalMode.__sessionNavPerfDiagMode = previousMode;
    resetClientSeekDiagnosticsForTest();
    rmSync(diagnosticsDir, { recursive: true, force: true });
    clearClientPerf();
  }
});

test("timeline-edge position alone does not make an unidentifiable first user row jumpable", async () => {
  const root = new Element({ "data-testid": "agent-chat-scroll" });
  root.scrollHeight = 6000;
  root.clientHeight = 500;
  root.scrollTop = 0;
  const doc = new Element().add(root);
  // `:initial-message` carries no messageId/clientMessageId, so the host id is
  // an unguessable positional synthesis; tool rows anchor the window by stable ids.
  const target: Row = {
    ...row("msg:user:1700000000000:initial00", "user"),
    timeline_index: 0,
    summary_line: "first session prompt text",
    message_text: "first session prompt text",
  };
  const toolA: Row = { ...row("display_ta", "tool"), tool_call_id: "call_edge_a", timeline_index: 1, summary_line: "edge tool a" };
  const toolB: Row = { ...row("display_tb", "tool"), tool_call_id: "call_edge_b", timeline_index: 2, summary_line: "edge tool b" };
  const rows = [target, toolA, toolB];
  const targetNode = new Element(
    { "data-history-row-id": "user_1700000000000_deadbeef_3", "data-message-id": "user_1700000000000_deadbeef_3" },
    "rendered host decoration",
  );
  root.add(
    targetNode,
    new Element(
      { "data-history-row-id": "agent_tool_call_edge_a", "data-message-id": "agent_tool_call_edge_a" },
      "edge tool a output",
    ),
    new Element(
      { "data-history-row-id": "agent_tool_call_edge_b", "data-message-id": "agent_tool_call_edge_b" },
      "edge tool b output",
    ),
  );

  let clock = 0;
  let notices = 0;
  const found = await scrollToMessageInChat(target, rows, {
    document: doc,
    now: () => clock,
    noProgressTimeoutMs: 500,
    afterLoad: async () => { clock += 250; },
    onNotFound: () => { notices++; },
  });
  expect(found).toBe(false);
  expect(notices).toBe(1);
  expect(targetNode.scrolled).toBe(false);
});
