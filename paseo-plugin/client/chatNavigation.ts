import type { ClientJumpDiagnostic, ClientJumpFinalResult, ClientRailJumpResult, Row } from "../shared/sessionNav";
import type { TimelineHistory } from "./timelineHistory";
import { fallbackToolPreview } from "./toolPreview";
import { focusedSessionTab } from "./hostCompat";
import {
  clientRailJumpDiagnosticReport,
  clientSeekDiagnosticReport,
  recordClientPerf,
  type ClientRailDiag,
} from "./diagnostics";

const GROUP = '[data-testid="tool-call-group"]';
const BADGE = '[data-testid="tool-call-badge"]';
const ROW = "[data-message-id], [data-history-row-id]";
const TURN_SUMMARY = '[data-testid="turn-summary"]';
const OUTLINE_RAIL = '[data-testid="chat-outline-rail"]';
const OUTLINE_TICK_PREFIX = "chat-outline-tick-";
const OUTLINE_RAIL_MOUNT_TIMEOUT_MS = 4000;
export const OUTLINE_RAIL_IDLE_FALLBACK_MS = 800;
const FOLLOWING = 4;

const SYSTEM_BLOCK_RE =
  /<system-reminder>[\s\S]*?<\/system-reminder>|<system-notice>[\s\S]*?<\/system-notice>/gu;

function stripSystemBlocks(text: string): string {
  return text.replace(SYSTEM_BLOCK_RE, "");
}

function normalized(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/`+/gu, "")
    .replace(/\*\*|__|~~/gu, "")
    .replace(/(?:^|\s)[#>*-]+\s+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function normalizedClean(text: string): string {
  return normalized(stripSystemBlocks(text));
}

function matchesNeedle(rawText: string, needle: string): boolean {
  if (!needle) return false;
  if (needle.length >= 4) {
    return normalizedClean(rawText).includes(needle) || normalized(rawText).includes(needle);
  }
  const cleaned = stripSystemBlocks(rawText);
  if (normalized(cleaned) === needle) return true;
  return cleaned.split(/\r?\n/u).some((line) => normalized(line) === needle);
}

const IDENTITY_ATTRIBUTES = [
  "data-message-id",
  "data-history-row-id",
  "data-tool-call-id",
  "data-call-id",
  "data-item-id",
  "data-turn-id",
  "id",
];

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&quot;/gu, '"')
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

function paseoSystemMessageId(row: Row): string | null {
  if (row.agent_message_call_id) {
    const prefix = "paseo-agent-message:";
    return row.agent_message_call_id.startsWith(prefix)
      ? row.agent_message_call_id.slice(prefix.length)
      : row.agent_message_call_id;
  }
  if (!row.message_text) return null;
  const decoded = decodeXmlEntities(stripSystemBlocks(row.message_text));
  if (!decoded.includes("<paseo-system")) return null;
  const tagMatch = /<paseo-system\b([^>]*)>/u.exec(decoded);
  const tagScope = tagMatch ? tagMatch[1] : decoded.slice(decoded.indexOf("<paseo-system"));
  return /\bmessage-id=["']([^"']+)["']/u.exec(tagScope)?.[1] ?? null;
}

function isPaseoSystemRow(row: Row): boolean {
  if (row.agent_message_call_id) return true;
  if (row.message_text) {
    const decoded = decodeXmlEntities(stripSystemBlocks(row.message_text));
    if (decoded.includes("<paseo-system")) return true;
  }
  return Boolean(
    row.summary_line?.startsWith("[Subagent ") ||
    row.summary_line?.startsWith("[Agent message"),
  );
}

function isToolLikeRow(row: Row): boolean {
  return row.kind === "tool" || Boolean(paseoSystemMessageId(row));
}

function rowIdentityIds(row: Row): string[] {
  const sysMsgId = paseoSystemMessageId(row);
  return [
    row.agent_message_call_id,
    row.tool_call_id,
    row.item_id,
    row.item_id?.startsWith("user-") ? row.item_id.slice(5) : undefined,
    row.item_id?.startsWith("ast-") ? row.item_id.slice(4) : undefined,
    sysMsgId ? `paseo-agent-message:${sysMsgId}` : undefined,
    sysMsgId ?? undefined,
  ].filter((v): v is string => Boolean(v));
}

const MESSAGE_TEXT_NEEDLE_MAX_LEN = 96;
const IDENTITY_SEGMENT_PREFIXES = ["agent_tool_", "tool_call_", "message-", "call-", "turn-", "tool-"];

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function decodedSlashParts(value: string): string[] {
  const decoded = safeDecodeURIComponent(value);
  return [...new Set([...value.split("/").map(safeDecodeURIComponent), ...decoded.split("/")])].filter(Boolean);
}

export function identityMatches(value: string, id: string): boolean {
  if (!value || !id) return false;
  const decoded = safeDecodeURIComponent(value);
  const slashParts = decodedSlashParts(value);
  // Rendered chats nest the raw id: `agent_tool_turn:<turn>/<callId>`,
  // `beautiful-chat/<mid>/<seq>`, `better-paseo/agent_tool_<callId>/0`, `paseo-agent-message:<uuid>`.
  const segments = slashParts.flatMap((part) => [part, ...part.split(":")]);
  if (
    segments.some(
      (seg) =>
        seg === id ||
        seg === `paseo-agent-message:${id}` ||
        IDENTITY_SEGMENT_PREFIXES.some((prefix) => seg === `${prefix}${id}`),
    )
  ) {
    return true;
  }
  if (value === id || value === `agent_tool_${id}` || value === `paseo-agent-message:${id}` ||
    value.endsWith(`/${encodeURIComponent(id)}`) ||
    value === `message-${id}` || value === `call-${id}` || value === `turn-${id}` ||
    value === `tool-${id}` || value === `tool_call_${id}`) return true;
  return id.length >= 6 && (value.endsWith(`_${id}`) || value.endsWith(`:${id}`) || decoded.endsWith(`:${id}`) || decoded.endsWith(`/${id}`));
}

function textNeedles(hints: (string | undefined)[], maxLen = 36): string[] {
  const all = hints
    .map((hint) =>
      normalizedClean(hint ?? "")
        .replace(/(?:…|\.{3})\s*$/u, "")
        .trim()
        .slice(0, maxLen)
        .trim(),
    )
    .filter((needle) => needle.length > 0);
  const long = all.filter((needle) => needle.length >= 4);
  if (long.length > 0) return [...new Set(long)];
  return [...new Set(all)];
}

/** Candidate needles for a user/assistant row across native, summarized, and rendered chat text. */
function messageHints(row: Row): string[] {
  const longHints: string[] = [];
  const shortHints: string[] = [];
  const push = (value?: string) => {
    if (!value) return;
    const norm = normalizedClean(value);
    if (!norm) return;
    if (norm.length >= 4) {
      if (!longHints.includes(value)) longHints.push(value);
    } else if (!shortHints.includes(value)) {
      shortHints.push(value);
    }
  };
  if (
    row.summary_line &&
    !row.summary_line.startsWith("[Subagent ") &&
    !row.summary_line.startsWith("[Agent message")
  ) {
    for (const line of row.summary_line.split(/\r?\n/u)) {
      push(line);
    }
  }
  if (!row.message_text) return longHints.length > 0 ? longHints : shortHints;
  const raw = stripSystemBlocks(row.message_text).trim();
  const decoded = decodeXmlEntities(raw);
  if (!decoded.startsWith("<paseo-system")) {
    for (const line of decoded.split(/\r?\n/u)) {
      const clean = line.replace(/<[^>]+>/gu, " ").trim();
      if (clean) {
        push(clean);
        if (longHints.length >= 4) break;
      }
    }
    push(decoded.replace(/<[^>]+>/gu, " ").trim());
    return longHints.length > 0 ? longHints : shortHints;
  }
  push(/source-agent-title="([^"]+)"/u.exec(decoded)?.[1]);
  push(/source-agent-id="([^"]+)"/u.exec(decoded)?.[1]);
  const responseMarker = "<agent-response>";
  const response = /<agent-response>([\s\S]*?)<\/agent-response>/u.exec(decoded)?.[1] ??
    (decoded.includes(responseMarker) ? decoded.slice(decoded.indexOf(responseMarker) + responseMarker.length) : undefined);
  const innerBody = response ?? decoded.replace(/^<paseo-system\b[^>]*(?:>|$)/u, "").replace(/<\/paseo-system>/gu, "");
  push(innerBody.replace(/<[^>]+>/gu, " ").split(/\r?\n/u).map((line) => line.trim()).find(Boolean));
  return longHints.length > 0 ? longHints : shortHints;
}

/** Identity attributes rendered in the chat currently on screen; null when no session chat is visible. */
export function visibleChatValues(doc: any): string[] | null {
  const roots = (Array.from(doc?.querySelectorAll?.('[data-testid="agent-chat-scroll"]') ?? []) as any[]).filter(visible);
  if (roots.length === 0) return null;
  const selector = IDENTITY_ATTRIBUTES.map((attr) => `[${attr}]`).join(", ");
  return roots.flatMap((root) => (Array.from(root.querySelectorAll(selector)) as any[]).flatMap((node) =>
    IDENTITY_ATTRIBUTES.map((attr) => node.getAttribute(attr)).filter((v): v is string => !!v)));
}

function nodeRowIdSegments(node: any): string[] {
  const attrs = ["data-message-id", "data-history-row-id", "data-call-id", "data-tool-call-id"];
  const out: string[] = [];
  for (const attr of attrs) {
    const val = node?.getAttribute?.(attr);
    if (!val) continue;
    for (const part of decodedSlashParts(val)) {
      out.push(part, ...part.split(":"));
    }
  }
  return out;
}

function domNodeHasPaseoAgentMessageId(node: any): boolean {
  return IDENTITY_ATTRIBUTES.some((attr) => {
    const val = node?.getAttribute?.(attr);
    return typeof val === "string" && safeDecodeURIComponent(val).includes("paseo-agent-message:");
  });
}

function domNodeIsToolCall(node: any): boolean {
  if (!node) return false;
  if (
    node.matches?.(`${BADGE}, ${GROUP}, [data-tool-call-id], [data-call-id]`) ||
    Boolean(node.querySelector?.(`${BADGE}, ${GROUP}, [data-tool-call-id], [data-call-id]`))
  ) {
    return true;
  }
  return nodeRowIdSegments(node).some(
    (seg) => seg.startsWith("agent_tool_") || seg.startsWith("tool_call_"),
  );
}

function domNodeIsThought(node: any): boolean {
  if (!node) return false;
  return nodeRowIdSegments(node).some((seg) => /^thought(?:[:_-]|$)/u.test(seg));
}

function isAgentNotificationRow(row: Row): boolean {
  if (isPaseoSystemRow(row)) return true;
  if (!row.message_text) return false;
  const decoded = decodeXmlEntities(stripSystemBlocks(row.message_text)).trim();
  return decoded.includes("<agent-response>") || /^Agent\s+[0-9a-f-]{8,}\b/u.test(decoded);
}

function domNodeOwnedByOtherRow(node: any, row: Row, rows: Row[], targetIdx: number): boolean {
  const values = IDENTITY_ATTRIBUTES.map((attr) => node?.getAttribute?.(attr)).filter(Boolean) as string[];
  if (values.length === 0) return false;
  const targetIds = rowIdentityIds(row);
  if (values.some((value) => targetIds.some((id) => identityMatches(value, id)))) return false;
  return rows.some(
    (candidate, idx) =>
      idx !== targetIdx &&
      values.some((value) => rowIdentityIds(candidate).some((id) => identityMatches(value, id))),
  );
}

function hasRoleMarker(node: any, testId: string): boolean {
  const sel = `[data-testid="${testId}"]`;
  return Boolean(node?.matches?.(sel) || node?.querySelector?.(sel));
}

function isEligibleMessageDomNodeWithoutOwner(node: any, row: Row): boolean {
  if (domNodeIsThought(node)) return false;
  if (domNodeIsToolCall(node)) {
    return domNodeHasPaseoAgentMessageId(node) && isAgentNotificationRow(row);
  }
  if (row.kind === "user" && hasRoleMarker(node, "assistant-message") && !hasRoleMarker(node, "user-message")) {
    return false;
  }
  if (
    (row.kind === "assistant" || row.kind === "agent") &&
    hasRoleMarker(node, "user-message") &&
    !hasRoleMarker(node, "assistant-message")
  ) {
    return false;
  }
  return true;
}

function isEligibleMessageDomNode(node: any, row: Row, rows: Row[], targetIdx: number): boolean {
  return (
    isEligibleMessageDomNodeWithoutOwner(node, row) &&
    !domNodeOwnedByOtherRow(node, row, rows, targetIdx)
  );
}

function findIdentity(root: any, row: Row): any {
  const ids = rowIdentityIds(row);
  if (ids.length === 0) return null;
  for (const node of Array.from(root.querySelectorAll(IDENTITY_ATTRIBUTES.map((attr) => `[${attr}]`).join(", "))) as any[]) {
    if (IDENTITY_ATTRIBUTES.some((attr) => {
      const value = node.getAttribute(attr);
      return value && ids.some((id) => identityMatches(value, id));
    })) return node;
  }
  return null;
}

function findTextMatches(
  root: any,
  snippet?: string | string[],
  selector = ROW,
  maxLen = 36,
  nodeFilter?: (node: any) => boolean,
): any[] {
  const needles = textNeedles(Array.isArray(snippet) ? snippet : [snippet], maxLen);
  if (needles.length === 0) return [];
  return (Array.from(root.querySelectorAll(selector)) as any[]).filter((node) => {
    const raw = node.textContent ?? "";
    return needles.some((needle) => matchesNeedle(raw, needle)) && (!nodeFilter || nodeFilter(node));
  });
}

function findText(
  root: any,
  snippet?: string | string[],
  selector = ROW,
  preferLast = false,
  maxLen = 36,
  nodeFilter?: (node: any) => boolean,
): any {
  const matches = findTextMatches(root, snippet, selector, maxLen, nodeFilter);
  if (matches.length === 0) return null;
  return preferLast ? matches[matches.length - 1] : matches[0];
}

function rowPositionIndex(rows: Row[], target: Row): number {
  return rows.findIndex(
    (candidate) =>
      candidate === target ||
      (!!target.item_id && candidate.item_id === target.item_id) ||
      (!!target.tool_call_id && candidate.tool_call_id === target.tool_call_id),
  );
}

function rowOrder(rows: Row[], idx: number): number {
  const candidate = rows[idx];
  return typeof candidate?.timeline_index === "number" ? candidate.timeline_index : idx;
}

function toolHint(row: Pick<Row, "tool_input">): string | undefined {
  try {
    const input = JSON.parse(row.tool_input ?? "null");
    return input?.command ?? input?.path ?? input?.CommandLine ?? input?.Path ??
      input?.pattern ?? input?.query ?? input?.url ?? input?.code ?? input?.image_path ??
      input?.name ?? input?.agentId ?? input?.terminalId ??
      (Array.isArray(input?.urls) ? input.urls[0] : undefined) ?? row.tool_input;
  } catch {
    return row.tool_input;
  }
}

export function historyContainsRow(history: TimelineHistory, row: Row): boolean {
  const kind = row.kind ?? "tool";
  const isSystemNotice = isPaseoSystemRow(row);
  const rowIds = rowIdentityIds(row);
  return history.entries.some(({ item }) => {
    if (!item) return false;
    const type = String(item.type ?? "");
    if (kind === "user") {
      if (type !== "user_message" && !(isSystemNotice && ["plugin", "notification", "tool_call", "command"].includes(type))) {
        return false;
      }
    } else if (kind === "assistant" || kind === "agent") {
      if (type !== "assistant_message" && type !== "error" && type !== "notification" &&
        type !== "plugin" && type !== "todo" && type !== "compaction") return false;
    } else if (!["tool_call", "command", "terminal", "bash", "shell", "todo"].includes(type)) {
      return false;
    }
    const detail = typeof item.detail === "object" && item.detail !== null
      ? item.detail as Record<string, unknown> : {};
    const ids = [item.messageId, item.clientMessageId, item.id, item.callId, detail.call_id];
    if (ids.some((value) => typeof value === "string" &&
      rowIds.some((id) => identityMatches(value, id)))) return true;
    const preview = fallbackToolPreview(item, detail);
    const todoText = Array.isArray(item.items)
      ? item.items.map((entry: any) => (typeof entry?.text === "string" ? entry.text : "")).join(" ")
      : undefined;
    const pluginText = item.data !== undefined ? JSON.stringify(item.data) : undefined;
    const texts = kind === "tool"
      ? [preview.tool_input, toolHint(preview), preview.tool_output, detail.text, detail.label, todoText]
      : [item.text, item.message, pluginText, todoText];
    const hints = kind === "tool" ? [row.summary_line, row.tool_output, toolHint(row)] : messageHints(row);
    const needleLimit = kind === "tool" ? 36 : MESSAGE_TEXT_NEEDLE_MAX_LEN;
    return textNeedles(hints, needleLimit).some((needle) =>
      texts.some((text) => typeof text === "string" && matchesNeedle(text, needle)),
    );
  });
}

const DEFAULT_ACCENT_RGB = { r: 94, g: 138, b: 117 };
const HIGHLIGHT_ENTER_TRANSITION =
  "background-color 180ms cubic-bezier(0.16, 1, 0.3, 1), box-shadow 180ms cubic-bezier(0.16, 1, 0.3, 1)";
const HIGHLIGHT_EXIT_TRANSITION =
  "background-color 420ms cubic-bezier(0.4, 0, 0.2, 1), box-shadow 420ms cubic-bezier(0.4, 0, 0.2, 1)";

type HighlightTimer = Parameters<typeof clearTimeout>[0];
type HighlightState = {
  bg: string;
  boxShadow: string;
  borderRadius: string;
  transition: string;
  fadeTimer: HighlightTimer;
  cleanupTimer?: HighlightTimer;
};
const highlightStates = new WeakMap<any, HighlightState>();
let activeHighlightedNode: any = null;

export function parseRgb(color?: string): { r: number; g: number; b: number } | null {
  if (typeof color !== "string") return null;
  const trimmed = color.trim();
  if (!trimmed) return null;
  const hexMatch = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      return {
        r: Number.parseInt(hex[0] + hex[0], 16),
        g: Number.parseInt(hex[1] + hex[1], 16),
        b: Number.parseInt(hex[2] + hex[2], 16),
      };
    }
    return {
      r: Number.parseInt(hex.slice(0, 2), 16),
      g: Number.parseInt(hex.slice(2, 4), 16),
      b: Number.parseInt(hex.slice(4, 6), 16),
    };
  }
  const rgbMatch =
    /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})(?:\s*[,/]\s*[\d.]+%?)?\s*\)$/iu.exec(
      trimmed,
    );
  if (rgbMatch) {
    const clamp = (v: string) => Math.max(0, Math.min(255, Number.parseInt(v, 10)));
    return {
      r: clamp(rgbMatch[1]),
      g: clamp(rgbMatch[2]),
      b: clamp(rgbMatch[3]),
    };
  }
  return null;
}

function parseAccentRgb(color?: string): { r: number; g: number; b: number } {
  return parseRgb(color) ?? DEFAULT_ACCENT_RGB;
}

function isInlineBadgeNode(node: any): boolean {
  return Boolean(node?.matches?.(`${BADGE}, ${GROUP}, [data-tool-call-id]`));
}

function clearHighlightNode(node: any): void {
  const state = node ? highlightStates.get(node) : undefined;
  if (!state) return;
  clearTimeout(state.fadeTimer);
  if (state.cleanupTimer !== undefined) clearTimeout(state.cleanupTimer);
  highlightStates.delete(node);
  if (activeHighlightedNode === node) activeHighlightedNode = null;
  if (node.style) {
    node.style.backgroundColor = state.bg;
    node.style.boxShadow = state.boxShadow;
    node.style.borderRadius = state.borderRadius;
    node.style.transition = state.transition;
  }
}

export function clearChatHighlight(): void {
  if (activeHighlightedNode) clearHighlightNode(activeHighlightedNode);
}

function highlightAndScroll(
  node: any,
  opts?: {
    tail?: boolean;
    releaseFollow?: boolean;
    root?: any;
    doc?: any;
    accentColor?: string;
    isDark?: boolean;
  },
): boolean {
  if (!node) return false;
  if (activeHighlightedNode && activeHighlightedNode !== node) {
    clearHighlightNode(activeHighlightedNode);
  }
  const isTail = Boolean(opts?.tail);
  if (!isTail && opts?.releaseFollow && opts?.root && opts?.doc) {
    const scrollable = chatScroller(opts.root);
    emitScroll(scrollable, opts.doc, "wheel", -24);
    if (typeof scrollable?.scrollTop === "number" && scrollable.scrollTop > 0) {
      const nudged = Math.max(0, scrollable.scrollTop - 16);
      if (typeof scrollable.scrollTo === "function") scrollable.scrollTo({ top: nudged, behavior: "instant" });
      else scrollable.scrollTop = nudged;
    }
    emitScroll(scrollable, opts.doc, "scroll", -24);
  }
  node.scrollIntoView?.({ behavior: isTail ? "instant" : "smooth", block: isTail ? "end" : "center" });
  if (isTail && opts?.root) {
    const scrollable = chatScroller(opts.root);
    const extent = Math.max(0, (scrollable.scrollHeight ?? 0) - (scrollable.clientHeight ?? 0));
    if (extent > 0) {
      const style = opts.doc?.defaultView?.getComputedStyle?.(scrollable);
      const negative = style?.flexDirection === "column-reverse" || scrollable.scrollTop < 0;
      const inverted =
        !negative &&
        (style?.transform === "scaleY(-1)" ||
          /^matrix\([^,]+,[^,]+,[^,]+,\s*-1,/.test(style?.transform ?? ""));
      const bottomTop = negative ? 0 : inverted ? 0 : extent;
      if (typeof scrollable.scrollTo === "function") scrollable.scrollTo({ top: bottomTop, behavior: "instant" });
      else scrollable.scrollTop = bottomTop;
      if (opts.doc) {
        emitScroll(scrollable, opts.doc, "wheel", 1);
        emitScroll(scrollable, opts.doc, "scroll", 1);
      }
    }
  }
  if (node.style) {
    const existing = highlightStates.get(node);
    if (existing) {
      clearTimeout(existing.fadeTimer);
      if (existing.cleanupTimer !== undefined) clearTimeout(existing.cleanupTimer);
    }
    const bg = existing ? existing.bg : (node.style.backgroundColor ?? "");
    const boxShadow = existing ? existing.boxShadow : (node.style.boxShadow ?? "");
    const borderRadius = existing ? existing.borderRadius : (node.style.borderRadius ?? "");
    const transition = existing ? existing.transition : (node.style.transition ?? "");

    const { r, g, b } = parseAccentRgb(opts?.accentColor);
    const isDark = Boolean(opts?.isDark);
    const isBadge = isInlineBadgeNode(node);

    let computedRadius = "";
    try {
      computedRadius = opts?.doc?.defaultView?.getComputedStyle?.(node)?.borderRadius ?? "";
    } catch {
      // Ignore mock DOMs without getComputedStyle.
    }
    const effectiveRadius = (borderRadius || computedRadius || "").trim();
    const hasRadius =
      effectiveRadius !== "" &&
      effectiveRadius !== "0" &&
      effectiveRadius !== "0px" &&
      !/^(?:0(?:px)?\s+)*0(?:px)?$/u.test(effectiveRadius);
    node.style.borderRadius = hasRadius ? borderRadius : (isBadge ? "8px" : "10px");

    node.style.transition = HIGHLIGHT_ENTER_TRANSITION;
    node.style.backgroundColor = isBadge
      ? `rgba(${r}, ${g}, ${b}, ${isDark ? "0.16" : "0.10"})`
      : `rgba(${r}, ${g}, ${b}, ${isDark ? "0.13" : "0.075"})`;
    node.style.boxShadow = isBadge
      ? `inset 0 0 0 1.5px rgba(${r}, ${g}, ${b}, 0.65), 0 0 0 3px rgba(${r}, ${g}, ${b}, 0.12)`
      : `inset 3px 0 0 0 rgba(${r}, ${g}, ${b}, 0.85), inset 0 0 0 1px rgba(${r}, ${g}, ${b}, 0.20)`;

    activeHighlightedNode = node;
    const state: HighlightState = {
      bg,
      boxShadow,
      borderRadius,
      transition,
      fadeTimer: undefined as unknown as HighlightTimer,
    };
    state.fadeTimer = setTimeout(() => {
      if (highlightStates.get(node) !== state) return;
      if (node.style) {
        node.style.transition = HIGHLIGHT_EXIT_TRANSITION;
        node.style.backgroundColor = state.bg || `rgba(${r}, ${g}, ${b}, 0)`;
        node.style.boxShadow =
          state.boxShadow ||
          (isBadge
            ? `inset 0 0 0 1.5px rgba(${r}, ${g}, ${b}, 0), 0 0 0 3px rgba(${r}, ${g}, ${b}, 0)`
            : `inset 3px 0 0 0 rgba(${r}, ${g}, ${b}, 0), inset 0 0 0 1px rgba(${r}, ${g}, ${b}, 0)`);
      }
    }, 850);
    state.cleanupTimer = setTimeout(() => {
      if (highlightStates.get(node) !== state) return;
      clearHighlightNode(node);
    }, 1300);
    highlightStates.set(node, state);
  }
  return true;
}

type Turn = { summary: any; boundary: any };

const before = (node: any, other: any) => !other || (node.compareDocumentPosition(other) & FOLLOWING) !== 0;
const after = (node: any, other: any) => (other.compareDocumentPosition(node) & FOLLOWING) !== 0;

function anchorOf(root: any, row: Row, from?: any, rows?: Row[], rowIdx?: number): any {
  const direct = findIdentity(root, row);
  if (direct && (!from || after(direct, from))) return direct;
  const needles = textNeedles(messageHints(row), MESSAGE_TEXT_NEEDLE_MAX_LEN);
  if (needles.length === 0) return null;
  return (Array.from(root.querySelectorAll(ROW)) as any[]).find((node) => {
    const raw = node.textContent ?? "";
    return (
      (!from || after(node, from)) &&
      needles.some((needle) => matchesNeedle(raw, needle)) &&
      isEligibleMessageDomNode(node, row, rows ?? [], rowIdx ?? -1)
    );
  }) ?? null;
}

function rowComparisonOrder(nodes: any[], node: any, anchor: any, direction: "after" | "before"): boolean {
  const nodeIdx = nodes.indexOf(node);
  const anchorIdx = nodes.indexOf(anchor);
  if (nodeIdx >= 0 && anchorIdx >= 0) {
    return direction === "after" ? nodeIdx > anchorIdx : nodeIdx < anchorIdx;
  }
  return direction === "after" ? after(node, anchor) : before(node, anchor);
}

function rowNeedles(candidate: Row): string[] {
  return candidate.kind === "tool"
    ? textNeedles([toolHint(candidate), candidate.summary_line], 36)
    : textNeedles(messageHints(candidate), MESSAGE_TEXT_NEEDLE_MAX_LEN);
}

function findUniqueRowAnchor(root: any, candidate: Row, rows?: Row[], candidateIdx?: number): any {
  const direct = findIdentity(root, candidate);
  if (direct) return direct;
  if (paseoSystemMessageId(candidate)) return null;
  const matches = findTextMatches(
    root,
    messageHints(candidate),
    ROW,
    MESSAGE_TEXT_NEEDLE_MAX_LEN,
    (node) => isEligibleMessageDomNode(node, candidate, rows ?? [], candidateIdx ?? -1),
  );
  return matches.length === 1 ? matches[0] : null;
}

function findRowMessageNode(
  root: any,
  rows: Row[],
  targetIdx: number,
  row: Row,
  mountedIndices?: number[],
): any {
  if (rowIdentityIds(row).length === 0) return null;
  const needles = rowNeedles(row);
  if (needles.length === 0) return null;
  const targetIsToolLike = isToolLikeRow(row);
  const domRows = Array.from(root.querySelectorAll(ROW)) as any[];
  const allMatches = domRows.filter((node) => {
    if (domNodeIsThought(node)) return false;
    if (!targetIsToolLike && !isEligibleMessageDomNodeWithoutOwner(node, row)) return false;
    const raw = node.textContent ?? "";
    if (!needles.some((needle) => matchesNeedle(raw, needle))) return false;
    return !domNodeOwnedByOtherRow(node, row, rows, targetIdx);
  });
  if (allMatches.length === 0) return null;
  if (mountedIndices && mountedIndices.length > 0 && targetIdx >= 0) {
    const targetOrder = rowOrder(rows, targetIdx);
    const mountedOrders = mountedIndices.map((idx) => rowOrder(rows, idx));
    const minOrder = Math.min(...mountedOrders);
    const maxOrder = Math.max(...mountedOrders);
    if (targetOrder < minOrder - 3 || targetOrder > maxOrder + 3) {
      return null;
    }
  }
  if (targetIdx < 0 || rows.length === 0) {
    return allMatches[0];
  }

  let lowerIdx = -1;
  let lowerNode: any = null;
  let lowerIsDirect = false;
  for (let i = targetIdx - 1; i >= 0; i--) {
    const candidateIsToolLike = isToolLikeRow(rows[i]);
    if (candidateIsToolLike && targetIsToolLike) continue;
    const directAnchor = findIdentity(root, rows[i]);
    if (candidateIsToolLike && !directAnchor) continue;
    const rawAnchor = directAnchor ?? findUniqueRowAnchor(root, rows[i], rows, i);
    const anchor = rawAnchor && !domRows.includes(rawAnchor) ? (rawAnchor.closest?.(ROW) ?? rawAnchor) : rawAnchor;
    if (
      anchor &&
      (allMatches.length > 1 || (domRows.includes(anchor) && (Boolean(directAnchor) || !allMatches.includes(anchor))))
    ) {
      lowerIdx = i;
      lowerNode = anchor;
      lowerIsDirect = Boolean(directAnchor);
      break;
    }
  }

  let upperIdx = rows.length;
  let upperNode: any = null;
  let upperIsDirect = false;
  for (let j = targetIdx + 1; j < rows.length; j++) {
    const candidateIsToolLike = isToolLikeRow(rows[j]);
    if (candidateIsToolLike && targetIsToolLike) continue;
    const directAnchor = findIdentity(root, rows[j]);
    if (candidateIsToolLike && !directAnchor) continue;
    const rawAnchor = directAnchor ?? findUniqueRowAnchor(root, rows[j], rows, j);
    const anchor = rawAnchor && !domRows.includes(rawAnchor) ? (rawAnchor.closest?.(ROW) ?? rawAnchor) : rawAnchor;
    if (
      anchor &&
      (allMatches.length > 1 || (domRows.includes(anchor) && (Boolean(directAnchor) || !allMatches.includes(anchor)))) &&
      (!lowerNode || rowComparisonOrder(domRows, anchor, lowerNode, "after"))
    ) {
      upperIdx = j;
      upperNode = anchor;
      upperIsDirect = Boolean(directAnchor);
      break;
    }
  }

  // Rendered chats nest ROW elements (parent + child share textContent). Dedupe
  // nested matches first so a single logical row is treated as unique.
  const deduped = allMatches.filter((node) =>
    !allMatches.some((other) => other !== node && typeof other.contains === "function" && other.contains(node)),
  );
  const boundedMatches = deduped.filter(
    (node) =>
      (!lowerNode || rowComparisonOrder(domRows, node, lowerNode, "after")) &&
      (!upperNode || rowComparisonOrder(domRows, node, upperNode, "before")),
  );
  // Heuristic text anchors can be misplaced; allow a unique text match to survive
  // unless an exact-ID neighbor anchor strictly excludes it.
  if (deduped.length === 1 && !lowerIsDirect && !upperIsDirect) return deduped[0];
  if (boundedMatches.length === 0) return null;
  if (boundedMatches.length === 1) return boundedMatches[0];

  const candidates = boundedMatches.length > 0 ? boundedMatches : deduped;
  const primaryNeedle = needles[0];
  const peerIndices: number[] = [];
  for (let k = lowerIdx + 1; k < upperIdx; k++) {
    const candidate = rows[k];
    if ((row.kind === "tool") !== (candidate.kind === "tool")) continue;
    const cNeedles = rowNeedles(candidate);
    if (cNeedles.includes(primaryNeedle) || needles.some((n) => cNeedles.includes(n))) {
      peerIndices.push(k);
    }
  }
  const ordFromStart = peerIndices.indexOf(targetIdx);
  if (ordFromStart < 0) {
    return targetIdx >= rows.length / 2
      ? candidates[candidates.length - 1]
      : candidates[0];
  }
  const ordFromEnd = peerIndices.length - 1 - ordFromStart;
  if (candidates.length === peerIndices.length) {
    return candidates[ordFromStart];
  }
  if (lowerNode && !upperNode) {
    return candidates[Math.min(ordFromStart, candidates.length - 1)];
  }
  if (upperNode && !lowerNode) {
    return candidates[Math.max(0, candidates.length - 1 - ordFromEnd)];
  }
  if (!lowerNode && !upperNode && mountedIndices && mountedIndices.length > 0) {
    const minMounted = Math.min(...mountedIndices);
    const maxMounted = Math.max(...mountedIndices);
    if (minMounted > 0 && maxMounted >= rows.length - 3) {
      return candidates[Math.max(0, candidates.length - 1 - ordFromEnd)];
    }
    if (maxMounted < rows.length - 1 && minMounted <= 2) {
      return candidates[Math.min(ordFromStart, candidates.length - 1)];
    }
  }
  return targetIdx < rows.length / 2
    ? candidates[Math.min(ordFromStart, candidates.length - 1)]
    : candidates[Math.max(0, candidates.length - 1 - ordFromEnd)];
}

// Paseo folds finished turns behind a "turn-summary" badge rendered after the user message.
// The turn ends at the next summary or the next user message, whichever comes first.
function findTurn(root: any, rows: Row[], start: number, end: number): Turn | null {
  const summaries = Array.from(root.querySelectorAll(TURN_SUMMARY)) as any[];
  if (summaries.length === 0) return null;
  let anchor: any = null;
  for (let i = start - 1; i >= 0 && !anchor; i--) {
    if (rows[i].kind !== "user") continue;
    if (isPaseoSystemRow(rows[i])) {
      const badge = findIdentity(root, rows[i]);
      if (badge) {
        anchor = badge;
        break;
      }
      continue;
    }
    anchor = anchorOf(root, rows[i], undefined, rows, i);
    if (!anchor) return null;
  }
  if (!anchor) return null;
  let userBoundary: any = null;
  for (let j = end; j < rows.length; j++) {
    if (rows[j].kind !== "user") continue;
    if (isPaseoSystemRow(rows[j])) {
      const badge = findIdentity(root, rows[j]);
      if (badge && after(badge, anchor)) {
        userBoundary = badge;
        break;
      }
      continue;
    }
    userBoundary = anchorOf(root, rows[j], anchor, rows, j);
    break;
  }
  const summary = summaries.find((candidate) => after(candidate, anchor));
  if (!summary || !before(summary, userBoundary)) return null;
  const nextSummary = summaries.find((candidate) => after(candidate, summary));
  const boundary = [nextSummary, userBoundary].filter(Boolean)
    .sort((x, y) => (before(x, y) ? -1 : 1))[0] ?? null;
  return { summary, boundary };
}

function turnNodes(root: any, turn: Turn, selector: string): any[] {
  return (Array.from(root.querySelectorAll(selector)) as any[]).filter((node) =>
    after(node, turn.summary) && before(node, turn.boundary));
}

function turnCollapsed(root: any, turn: Turn): boolean {
  const state = turn.summary.getAttribute?.("aria-expanded");
  if (state != null) return state === "false";
  return turnNodes(root, turn, `${BADGE}, ${GROUP}`).length === 0;
}

function visible(node: any): boolean {
  if (!node) return false;
  if (typeof node.getClientRects === "function" && node.getClientRects().length === 0) return false;
  if (typeof node.closest === "function" && node.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
  try {
    const style = node.ownerDocument?.defaultView?.getComputedStyle?.(node);
    if (style && (style.visibility === "hidden" || style.display === "none")) return false;
  } catch {
    // Ignore mock DOMs without getComputedStyle.
  }
  return true;
}

// Paseo keeps other agents' chats mounted (hidden); bind to the one showing this session.
// Exact identities outrank visibility, which outranks loose snippet matches.
function pickChatRoot(doc: any, rows: Row[], target: Row, visibleOnly = false): any {
  const roots = (Array.from(doc?.querySelectorAll?.('[data-testid="agent-chat-scroll"]') ?? []) as any[]).filter((root) => !visibleOnly || visible(root));
  if (visibleOnly && roots.length !== 1) return null;
  if (roots.length <= 1) return roots[0] ?? null;
  const messageEntries = rows
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => candidate.kind !== "tool");
  const ranked = roots.map((root) => [
    root,
    findIdentity(root, target) ? 1 : 0,
    messageEntries.filter(({ candidate }) => findIdentity(root, candidate)).length,
    visible(root) ? 1 : 0,
    messageEntries.filter(({ candidate, index }) =>
      findText(
        root,
        messageHints(candidate),
        ROW,
        false,
        MESSAGE_TEXT_NEEDLE_MAX_LEN,
        (node) => isEligibleMessageDomNode(node, candidate, rows, index),
      ),
    ).length,
  ] as const).sort((x, y) => (y[1] - x[1]) || (y[2] - x[2]) || (y[3] - x[3]) || (y[4] - x[4]));
  return ranked[0][0];
}

type OutlineTick = { node: any; seq: number };

function parentDomNode(node: any): any {
  return node?.parentElement ?? node?.parentNode ?? node?.parent ?? null;
}

function scopedOutlineRail(root: any): any {
  let scope = root;
  while (scope) {
    const rails = Array.from(scope.querySelectorAll?.(OUTLINE_RAIL) ?? []) as any[];
    if (rails.length > 0) {
      const visibleRails = rails.filter(visible);
      return visibleRails.length === 1 ? visibleRails[0] : null;
    }
    scope = parentDomNode(scope);
  }
  return null;
}

function outlineRailTicks(rail: any): OutlineTick[] {
  const selector = `[data-testid^="${OUTLINE_TICK_PREFIX}"]`;
  let nodes = Array.from(rail?.querySelectorAll?.(selector) ?? []) as any[];
  if (nodes.length === 0) {
    nodes = (Array.from(rail?.querySelectorAll?.("[data-testid]") ?? []) as any[]).filter((node) =>
      String(node?.getAttribute?.("data-testid") ?? "").startsWith(OUTLINE_TICK_PREFIX));
  }
  const bySeq = new Map<number, any>();
  for (const node of nodes) {
    const testId = node?.getAttribute?.("data-testid");
    if (typeof testId !== "string" || !testId.startsWith(OUTLINE_TICK_PREFIX)) continue;
    const suffix = testId.slice(OUTLINE_TICK_PREFIX.length);
    if (!/^\d+$/u.test(suffix)) continue;
    const seq = Number.parseInt(suffix, 10);
    if (Number.isSafeInteger(seq) && !bySeq.has(seq)) bySeq.set(seq, node);
  }
  return [...bySeq.entries()]
    .map(([seq, node]) => ({ seq, node }))
    .sort((a, b) => a.seq - b.seq);
}

function pickOutlineTick(ticks: OutlineTick[], targetSeq: number): OutlineTick | null {
  let nearest: OutlineTick | null = null;
  let nearestDistance = Infinity;
  for (const tick of ticks) {
    const distance = Math.abs(tick.seq - targetSeq);
    if (
      distance < nearestDistance ||
      (distance === nearestDistance && nearest !== null && tick.seq < nearest.seq)
    ) {
      nearest = tick;
      nearestDistance = distance;
    }
  }
  return nearest;
}

function outlineTickNodeIsActive(node: any): boolean {
  return node?.getAttribute?.("aria-selected") === "true";
}

function outlineRailTickIsActive(rail: any, seq: number): boolean {
  const tick = outlineRailTicks(rail).find((candidate) => candidate.seq === seq);
  return Boolean(tick && outlineTickNodeIsActive(tick.node));
}

function waitForAnimationFrames(doc: any, count: number, timeoutMs = count * 50, ready?: () => boolean): Promise<void> {
  const view = doc?.defaultView;
  const setTimer = typeof view?.setTimeout === "function" ? view.setTimeout.bind(view) : setTimeout;
  const clearTimer = typeof view?.clearTimeout === "function" ? view.clearTimeout.bind(view) : clearTimeout;
  const raf = typeof view?.requestAnimationFrame === "function"
    ? view.requestAnimationFrame.bind(view)
    : null;
  if (!raf) return new Promise<void>((resolve) => setTimer(resolve, 50));
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      resolve();
    };
    const timer = setTimer(finish, Math.max(0, timeoutMs));
    let remaining = count;
    const step = () => {
      if (settled) return;
      remaining -= 1;
      if (remaining <= 0 && (!ready || ready())) finish();
      else raf(step);
    };
    raf(step);
  });
}

function waitForMutationOrFrame(doc: any, root: any): Promise<void> {
  return new Promise<void>((resolve) => {
    const view = doc?.defaultView;
    let settled = false;
    let observer: any = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { observer?.disconnect?.(); } catch { }
      resolve();
    };
    const timer = setTimeout(finish, 100);
    try {
      const Observer = view?.MutationObserver;
      if (Observer && root) {
        observer = new Observer(finish);
        observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
      }
    } catch { }
    const raf = typeof view?.requestAnimationFrame === "function"
      ? view.requestAnimationFrame.bind(view)
      : null;
    if (raf) raf(() => raf(finish));
  });
}

function railTargetMounted(root: any, rows: Row[], row: Row, targetIdx: number): boolean {
  if (findIdentity(root, row)) return true;
  if (paseoSystemMessageId(row)) return false;
  const { indices: mounted } = mountedRowIndices(root, rows);
  return Boolean(findRowMessageNode(root, rows, targetIdx, row, mounted));
}

function finiteDomNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function railProgressSnapshot(root: any): {
  identityNodeCount: number;
  identityValues: string[];
  positionValues: string[];
  structuralNodeCount: number;
  scrollTop: number;
  scrollHeight: number;
} {
  const identitySelector = IDENTITY_ATTRIBUTES.map((attr) => `[${attr}]`).join(", ");
  const nodes = Array.from(root?.querySelectorAll?.(identitySelector) ?? []) as any[];
  const identityValues: string[] = [];
  for (const node of nodes) {
    for (const attr of IDENTITY_ATTRIBUTES) {
      const value = node?.getAttribute?.(attr);
      if (typeof value === "string" && value) identityValues.push(value);
    }
  }
  const structuralSelector = [
    ROW,
    TURN_SUMMARY,
    GROUP,
    BADGE,
    '[data-testid="user-message"]',
    '[data-testid="assistant-message"]',
  ].join(", ");
  const structuralNodes = new Set(Array.from(root?.querySelectorAll?.(structuralSelector) ?? []) as any[]);
  const positionValues = (Array.from(root?.querySelectorAll?.("[data-index]") ?? []) as any[])
    .map((node) => node?.getAttribute?.("data-index"))
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  return {
    identityNodeCount: nodes.length,
    identityValues,
    positionValues,
    structuralNodeCount: structuralNodes.size,
    scrollTop: finiteDomNumber(root?.scrollTop),
    scrollHeight: finiteDomNumber(root?.scrollHeight),
  };
}

function createRailProgressObserver(root: any): () => boolean {
  const initial = railProgressSnapshot(root);
  let maxIdentityNodeCount = initial.identityNodeCount;
  let maxStructuralNodeCount = initial.structuralNodeCount;
  let maxScrollHeight = initial.scrollHeight;
  let lastScrollTop = initial.scrollTop;
  const seenIdentityValues = new Set(initial.identityValues);
  const seenPositionValues = new Set(initial.positionValues);
  return () => {
    const next = railProgressSnapshot(root);
    let progressed = false;
    if (next.identityNodeCount > maxIdentityNodeCount) {
      maxIdentityNodeCount = next.identityNodeCount;
      progressed = true;
    }
    for (const value of next.identityValues) {
      if (seenIdentityValues.has(value)) continue;
      seenIdentityValues.add(value);
      progressed = true;
    }
    for (const value of next.positionValues) {
      if (seenPositionValues.has(value)) continue;
      seenPositionValues.add(value);
      progressed = true;
    }
    if (next.structuralNodeCount > maxStructuralNodeCount) {
      maxStructuralNodeCount = next.structuralNodeCount;
      progressed = true;
    }
    if (next.scrollHeight > maxScrollHeight) {
      maxScrollHeight = next.scrollHeight;
      progressed = true;
    }
    if (next.scrollTop !== lastScrollTop) {
      lastScrollTop = next.scrollTop;
      progressed = true;
    }
    return progressed;
  };
}

type OutlineRailTrace = {
  now?: () => number;
  startedAt?: number;
  diag?: ClientRailDiag & {
    result: ClientRailJumpResult;
    rail_phase_ms: number;
    total_ms: number;
  };
};

function emitOutlineRailDiagnostic(input: {
  rows: Row[];
  ok: boolean;
  rail: ClientRailDiag & {
    result: ClientRailJumpResult;
    final_result: ClientJumpFinalResult;
    rail_phase_ms: number;
    total_ms: number;
  };
  report?: (entry: ClientJumpDiagnostic) => void | Promise<unknown>;
}): void {
  try {
    const entry = recordClientPerf({
      op: "chatJump.outlineRail",
      duration_ms: input.rail.total_ms,
      ok: input.ok,
      error_code: input.ok ? undefined : input.rail.result,
      row_count: input.rows.length,
      rail: input.rail,
    });
    const report = clientRailJumpDiagnosticReport(entry);
    if (report && input.report) {
      try {
        void Promise.resolve(input.report(report)).catch(() => {});
      } catch {}
    }
  } catch {}
}

async function tryOutlineRailJump(
  row: Row,
  rows: Row[],
  root: any,
  version: number,
  options: NavigationOptions,
  targetIdx: number,
): Promise<"success" | "fallback" | "cancelled"> {
  const targetSeq = options.targetSeq;
  if (
    typeof targetSeq !== "number" ||
    !Number.isSafeInteger(targetSeq) ||
    targetSeq < 0
  ) return "fallback";
  const now = options.now ?? Date.now;
  const startedAt = now();
  if (options.outlineRailTrace) {
    options.outlineRailTrace.now = now;
    options.outlineRailTrace.startedAt = startedAt;
  }
  const elapsedSince = (since: number): number => Math.max(0, now() - since);
  const railDiag: ClientRailDiag = {
    target_seq: targetSeq,
    tick_count: 0,
    tick_found: false,
    mount_detected: false,
    mount_timed_out: false,
    mount_timeout_ms: OUTLINE_RAIL_MOUNT_TIMEOUT_MS,
    idle_timeout_ms: OUTLINE_RAIL_IDLE_FALLBACK_MS,
    progress_events: 0,
    arrival_detected: false,
    arrival_timed_out: false,
    arrival_timeout_ms: OUTLINE_RAIL_MOUNT_TIMEOUT_MS,
  };
  const finish = (
    result: ClientRailJumpResult,
    outcome: "success" | "fallback" | "cancelled",
  ): "success" | "fallback" | "cancelled" => {
    const railPhaseMs = elapsedSince(startedAt);
    if (options.outlineRailTrace) {
      options.outlineRailTrace.diag = {
        ...railDiag,
        result,
        rail_phase_ms: railPhaseMs,
        total_ms: railPhaseMs,
      };
    }
    return outcome;
  };

  const rail = scopedOutlineRail(root);
  if (!rail) return finish("rail-no-rail-fallback", "fallback");
  const ticks = outlineRailTicks(rail);
  railDiag.tick_count = ticks.length;
  const tick = pickOutlineTick(ticks, targetSeq);
  railDiag.tick_found = Boolean(tick);
  if (!tick) return finish("rail-no-tick-fallback", "fallback");
  railDiag.tick_seq = tick.seq;
  const exactPromptTick = row.kind === "user" && tick.seq === targetSeq;
  const tickActiveInitially = exactPromptTick && outlineTickNodeIsActive(tick.node);
  const useActiveTickArrival = exactPromptTick && !tickActiveInitially;
  railDiag.target_exact_tick = exactPromptTick;
  if (exactPromptTick) railDiag.tick_active_initially = tickActiveInitially;
  railDiag.arrival_mode = useActiveTickArrival ? "active-tick" : "row-mount";
  const doc = options.document ?? (globalThis as unknown as { document?: any }).document;
  const deadline = startedAt + OUTLINE_RAIL_MOUNT_TIMEOUT_MS;
  const wait = options.afterLoad ?? (() => waitForMutationOrFrame(doc, root));
  railDiag.click_at_ms = elapsedSince(startedAt);
  const observeRailProgress = createRailProgressObserver(root);
  try { tick.node.click(); } catch { return finish("rail-click-error-fallback", "fallback"); }
  let lastProgressAt = now();
  let activeTickSettled = false;
  for (;;) {
    if (version !== navigationVersion) return finish("rail-cancelled", "cancelled");

    const targetMounted = railTargetMounted(root, rows, row, targetIdx);
    if (useActiveTickArrival && !targetMounted && !activeTickSettled) {
      if (outlineRailTickIsActive(rail, targetSeq)) {
        const detectedAtMs = elapsedSince(startedAt);
        lastProgressAt = now();
        railDiag.progress_events = (railDiag.progress_events ?? 0) + 1;
        const settleStartedAt = now();
        const settle = options.afterLoad ?? (() => waitForAnimationFrames(doc, 3, Math.min(150, deadline - now())));
        if (!(await navigationDelay(settle, options.cancellation))) {
          railDiag.settle_ms = elapsedSince(settleStartedAt);
          return finish("rail-cancelled", "cancelled");
        }
        railDiag.settle_ms = elapsedSince(settleStartedAt);
        if (version !== navigationVersion) return finish("rail-cancelled", "cancelled");
        if (now() >= deadline) {
          railDiag.arrival_timed_out = true;
          railDiag.arrival_timeout_at_ms = elapsedSince(startedAt);
          return finish("rail-timeout-fallback", "fallback");
        }
        if (!outlineRailTickIsActive(rail, targetSeq)) continue;
        activeTickSettled = true;
        railDiag.active_tick_observed = true;
        railDiag.active_tick_observed_at_ms = detectedAtMs;
      }
    } else if (targetMounted) {
      const detectedAtMs = elapsedSince(startedAt);
      railDiag.mount_detected = true;
      railDiag.mount_detected_at_ms = detectedAtMs;
      railDiag.arrival_detected = true;
      railDiag.arrival_detected_at_ms = detectedAtMs;
      const settleStartedAt = now();
      const settle = options.afterLoad ?? (() => waitForAnimationFrames(doc, 3, Math.min(150, deadline - now())));
      if (!(await navigationDelay(settle, options.cancellation))) {
        railDiag.settle_ms = elapsedSince(settleStartedAt);
        return finish("rail-cancelled", "cancelled");
      }
      railDiag.settle_ms = elapsedSince(settleStartedAt);
      if (version !== navigationVersion) return finish("rail-cancelled", "cancelled");
      if (now() >= deadline) {
        const timeoutAtMs = elapsedSince(startedAt);
        railDiag.mount_timed_out = true;
        railDiag.mount_timeout_at_ms = timeoutAtMs;
        railDiag.arrival_timed_out = true;
        railDiag.arrival_timeout_at_ms = timeoutAtMs;
        return finish("rail-timeout-fallback", "fallback");
      }
      const navigateStartedAt = now();
      const navigated = await navigateLoaded(row, rows, root, version, options);
      railDiag.navigate_ms = elapsedSince(navigateStartedAt);
      return navigated
        ? finish("rail-success", "success")
        : finish("rail-navigate-fallback", "fallback");
    }

    if (now() >= deadline) {
      const timeoutAtMs = elapsedSince(startedAt);
      if (!useActiveTickArrival) {
        railDiag.mount_timed_out = true;
        railDiag.mount_timeout_at_ms = timeoutAtMs;
      }
      railDiag.arrival_timed_out = true;
      railDiag.arrival_timeout_at_ms = timeoutAtMs;
      return finish("rail-timeout-fallback", "fallback");
    }
    if (observeRailProgress()) {
      lastProgressAt = now();
      railDiag.progress_events = (railDiag.progress_events ?? 0) + 1;
    }
    if (elapsedSince(lastProgressAt) >= OUTLINE_RAIL_IDLE_FALLBACK_MS) {
      railDiag.idle_fallback = true;
      railDiag.idle_fallback_at_ms = elapsedSince(startedAt);
      return finish("rail-idle-fallback", "fallback");
    }
    if (!(await navigationDelay(wait, options.cancellation))) return finish("rail-cancelled", "cancelled");
  }
}

const CHAT_NAVIGATION_TIMEOUT_MS = 30000;
const SEEK_STEP_MS = 100;
const VIRTUAL_ROW = "[data-history-row-id][data-index]";
const CHAT_NAVIGATION_CANCEL_KEYS = new Set(["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "]);

let navigationVersion = 0;

type NavigationCancellation = {
  cancelled: boolean;
  promise: Promise<void>;
  cancel: () => void;
};

function createNavigationCancellation(): NavigationCancellation {
  let resolveCancel!: () => void;
  const promise = new Promise<void>((resolve) => { resolveCancel = resolve; });
  const cancellation: NavigationCancellation = {
    cancelled: false,
    promise,
    cancel: () => {
      if (cancellation.cancelled) return;
      cancellation.cancelled = true;
      resolveCancel();
    },
  };
  return cancellation;
}

let activeNavigationCancellation: NavigationCancellation | null = null;

async function navigationDelay(
  wait: () => Promise<void>,
  cancellation?: NavigationCancellation,
): Promise<boolean> {
  if (cancellation?.cancelled) return false;
  if (!cancellation) {
    await wait();
    return true;
  }
  return await Promise.race([
    wait().then(() => true),
    cancellation.promise.then(() => false),
  ]);
}

export function cancelChatNavigation(): void {
  activeNavigationCancellation?.cancel();
  navigationVersion++;
  clearChatHighlight();
}

export type ChatNavigationFailure = {
  kind: "unknown" | "unavailable" | "not_in_history" | "cutoff" | "timeout";
  cutoff?: string;
  deepSeek: boolean;
  paginationObserved: boolean;
};

type NavigationOptions = {
  visibleOnly?: boolean;
  openAgent?: { agentId: string; open: () => void };
  document?: any;
  afterExpand?: () => Promise<void>;
  afterLoad?: () => Promise<void>;
  now?: () => number;
  onStart?: () => void;
  onDeepSeekStart?: () => void;
  onNotFound?: (failure: ChatNavigationFailure) => void;
  reportSeekDiagnostic?: (entry: ClientJumpDiagnostic) => void | Promise<unknown>;
  getHistory?: () => Promise<TimelineHistory>;
  historyTimeoutMs?: number;
  noProgressTimeoutMs?: number;
  deepJumpTimeLimitMs?: number;
  timeoutMs?: number;
  turnExpanded?: boolean;
  accentColor?: string;
  isDark?: boolean;
  cancellation?: NavigationCancellation;
  targetSeq?: number;
  outlineRailTrace?: OutlineRailTrace;
};

function chatScroller(root: any): any {
  return [root, ...Array.from(root.querySelectorAll("*"))].find((node: any) =>
    node.scrollHeight > node.clientHeight) ?? root;
}

function emitScroll(scrollable: any, doc: any, type: "scroll" | "wheel", deltaY = -1): void {
  const Constructor = doc?.defaultView?.[type === "wheel" ? "WheelEvent" : "Event"];
  if (Constructor) scrollable.dispatchEvent?.(new Constructor(type, { bubbles: true, deltaY }));
}

function writeScrollPosition(scrollable: any, doc: any, top: number, deltaY: number): void {
  emitScroll(scrollable, doc, "wheel", deltaY);
  if (typeof scrollable.scrollTo === "function") scrollable.scrollTo({ top, behavior: "instant" });
  else scrollable.scrollTop = top;
  emitScroll(scrollable, doc, "scroll", deltaY);
}

type SearchBounds = {
  low?: number;
  high?: number;
  extent?: number;
  triedUpEdge?: boolean;
  triedDownEdge?: boolean;
  sweepDirection?: "up" | "down";
  // Set when needOlder fires: the next window is mid-pagination (row surge,
  // mixed old/new text). Force upward sweep for a few calls so a spurious
  // freshly-mounted text match cannot flip direction downward.
  forceUpCalls?: number;
  olderEdgeReached?: boolean;
};

type SeekOutcome = "moved" | "needOlder" | "atNewerEdge" | "unknown";

const HOST_HISTORY_START_THRESHOLD_PX = 96;

type MountedRowScan = {
  indices: number[];
  virtual: any[];
};

function createMountedRowLookup(rows: Row[]) {
  const ids = rows.map(rowIdentityIds);
  let hints: string[][] | undefined;
  return {
    uniqueId(value: string): number | null {
      // 일치하는 ID는 원문 또는 디코딩한 값에 반드시 포함된다. 세부 판정은 기존 규칙을 유지한다.
      const searchable = value.includes("%")
        ? [value, safeDecodeURIComponent(value), ...decodedSlashParts(value)].join("\n")
        : value;
      let hit: number | null = null;
      for (let i = 0; i < ids.length; i++) {
        for (const id of ids[i]) {
          if (!searchable.includes(id) || !identityMatches(value, id)) continue;
          if (hit !== null) return null;
          hit = i;
          break;
        }
      }
      return hit;
    },
    uniqueText(raw: string): number | null {
      if (!raw) return null;
      hints ??= rows.map((candidate) =>
        candidate.kind === "tool" || paseoSystemMessageId(candidate)
          ? []
          : textNeedles(messageHints(candidate), MESSAGE_TEXT_NEEDLE_MAX_LEN).filter((needle) => needle.length > 8),
      );
      const clean = normalizedClean(raw);
      const full = normalized(raw);
      let longest = 0;
      let hit: number | null = null;
      for (let i = 0; i < hints.length; i++) {
        for (const needle of hints[i]) {
          if (needle.length < longest || (!clean.includes(needle) && !full.includes(needle))) continue;
          if (needle.length > longest) {
            longest = needle.length;
            hit = i;
          } else if (hit !== i) {
            hit = null;
          }
        }
      }
      return hit;
    },
  };
}

// Identify the outline rows a single mounted node anchors to. Identity attributes
// (own, then tool-ish descendants) outrank text; a strong (>8 char) unique-longest
// text needle is the fallback. Returns every distinct id-matched row plus the
// unique text-matched row so callers can judge ambiguity themselves.
function scanMountedRowNode(node: any, lookup: ReturnType<typeof createMountedRowLookup>): { idRows: number[]; textRow: number | null } {
  const idRows: number[] = [];
  const collectUniqueIdMatch = (value: string): boolean => {
    const hit = lookup.uniqueId(value);
    if (hit === null) return false;
    if (!idRows.includes(hit)) idRows.push(hit);
    return true;
  };

  const ownValues = IDENTITY_ATTRIBUTES.map((attr) => node.getAttribute(attr)).filter(Boolean) as string[];
  let matchedById = false;
  for (const value of ownValues) {
    if (collectUniqueIdMatch(value)) matchedById = true;
  }
  if (!matchedById && typeof node.querySelectorAll === "function") {
    const descAttrs = ["data-tool-call-id", "data-call-id", "data-item-id"];
    for (const desc of Array.from(node.querySelectorAll(descAttrs.map((a) => `[${a}]`).join(", "))) as any[]) {
      for (const attr of descAttrs) {
        const val = desc.getAttribute?.(attr);
        if (val && collectUniqueIdMatch(val)) matchedById = true;
      }
    }
  }
  if (matchedById) return { idRows, textRow: null };
  if (domNodeIsToolCall(node) || domNodeIsThought(node)) return { idRows, textRow: null };
  // Never treat Paseo's 40-item virtualizer `data-index` as an index into Outline `rows`.
  // Short (<=8 char) needles like "수정 결과" false-match unrelated chats and
  // poison seek direction (older target misread as newer). Only long needles
  // may establish the mounted window; ID matches above are unaffected. The
  // length filter lives inside the scan-scoped lookup.
  return { idRows, textRow: lookup.uniqueText(node.textContent ?? "") };
}

function mountedRowIndices(root: any, rows: Row[]): MountedRowScan {
  const virtual = Array.from(root.querySelectorAll(VIRTUAL_ROW)) as any[];
  const nodes = virtual.length ? virtual : (Array.from(root.querySelectorAll(ROW)) as any[]);
  const collected = new Set<number>();

  const lookup = createMountedRowLookup(rows);

  for (const node of nodes) {
    const scan = scanMountedRowNode(node, lookup);
    for (const rowIdx of scan.idRows) collected.add(rowIdx);
    if (scan.textRow !== null) collected.add(scan.textRow);
  }

  if (virtual.length === 0 && typeof root.querySelectorAll === "function") {
    for (const toolNode of Array.from(root.querySelectorAll("[data-tool-call-id]")) as any[]) {
      const val = toolNode.getAttribute?.("data-tool-call-id");
      const hit = val ? lookup.uniqueId(val) : null;
      if (hit !== null) collected.add(hit);
    }
  }

  return { indices: [...collected], virtual };
}


function scrollPositionMetrics(scrollable: any, doc: any): {
  extent: number;
  position: number;
  negative: boolean;
  inverted: boolean;
} {
  const extent = Math.max(0, (scrollable?.scrollHeight ?? 0) - (scrollable?.clientHeight ?? 0));
  const scrollTop = typeof scrollable?.scrollTop === "number" ? scrollable.scrollTop : 0;
  const style = doc?.defaultView?.getComputedStyle?.(scrollable);
  const negative = style?.flexDirection === "column-reverse" || scrollTop < 0;
  const inverted =
    !negative &&
    (style?.transform === "scaleY(-1)" ||
      /^matrix\([^,]+,[^,]+,[^,]+,\s*-1,/.test(style?.transform ?? ""));
  const position = negative ? scrollTop + extent : inverted ? extent - scrollTop : scrollTop;
  return { extent, position, negative, inverted };
}

// Monotonic travel coordinate for commanded movement. Unlike the normalized
// edge distance, this excludes scrollExtent so streaming growth cannot create
// phantom movement in negative/inverted scrollers. Larger means newer; smaller
// means older. The inverted-transform axis is the one host layout whose raw
// coordinate runs the other way.
function scrollTravelCoordinate(scrollable: any, doc: any): number | null {
  const top = scrollable?.scrollTop;
  if (typeof top !== "number") return null;
  const { inverted } = scrollPositionMetrics(scrollable, doc);
  return inverted ? -top : top;
}

function seekMountedWindow(
  root: any,
  doc: any,
  rows: Row[],
  target: Row,
  bounds: SearchBounds,
): SeekOutcome {
  const targetIndex = rowPositionIndex(rows, target);
  if (targetIndex < 0) return "needOlder";
  const targetOrder = rowOrder(rows, targetIndex);
  const { indices: mounted } = mountedRowIndices(root, rows);
  const scrollable = chatScroller(root);
  const { extent, position, negative, inverted } = scrollPositionMetrics(scrollable, doc);
  if (!(extent > 0)) return targetIndex < rows.length / 2 ? "needOlder" : "unknown";
  if (bounds.extent !== extent) {
    bounds.low = undefined;
    bounds.high = undefined;
    bounds.extent = extent;
  }

  const mountedOrders = mounted.map((idx) => rowOrder(rows, idx));
  let older: boolean;
  if ((bounds.forceUpCalls ?? 0) > 0) {
    bounds.forceUpCalls = (bounds.forceUpCalls ?? 0) - 1;
    older = true;
    bounds.sweepDirection = "up";
  } else if (mountedOrders.length > 0) {
    const minMountedOrder = Math.min(...mountedOrders);
    const maxMountedOrder = Math.max(...mountedOrders);
    if (targetOrder < minMountedOrder) {
      older = true;
      bounds.sweepDirection = "up";
    } else if (targetOrder > maxMountedOrder) {
      // Remember a newer target so later seeks with an unrecognizable window
      // (virtualizer skeletons) keep sweeping down instead of defaulting up
      // and reporting "Not loaded in chat" for latest-chunk rows.
      older = false;
      bounds.sweepDirection = "down";
    } else {
      older = targetOrder < (minMountedOrder + maxMountedOrder) / 2;
      bounds.sweepDirection = older ? "up" : "down";
    }
  } else if (position >= extent - 4) {
    // At the bottom with nothing recognizable mounted, the target is older.
    // Never mark the down edge "tried" here: sweeping down from the bottom is a
    // no-op ("atNewerEdge") and must not let a later top-edge visit flip the
    // sweep downward (that strands pre-compression seeks at Not loaded).
    older = true;
    bounds.sweepDirection = "up";
  } else if (position <= 4) {
    // At the top with nothing recognizable mounted, the target direction is
    // unknown — but a target in the newer half of the outline sits below the
    // oldest edge, so sweep down instead of paging older forever.
    if (!bounds.sweepDirection) {
      bounds.sweepDirection =
        targetIndex >= 0 && targetIndex >= rows.length / 2 ? "down" : "up";
    }
    if (bounds.sweepDirection === "down" && bounds.triedUpEdge) {
      // The paginator proved the top edge exhausted while sweeping down.
      older = false;
    } else if (bounds.sweepDirection === "down") {
      older = false;
    } else {
      // At the top with nothing recognizable mounted: older history may still be
      // pageable (virtualizer + relay). Keep sweeping up so seekMountedWindow
      // returns needOlder; only flip down when the paginator proves the top edge
      // is exhausted (position stays 0 AND no spinner/progress follows).
      older = true;
      bounds.sweepDirection = "up";
    }
  } else {
    if (!bounds.sweepDirection) bounds.sweepDirection = "up";
    older = bounds.sweepDirection !== "down";
  }

  if (older && position <= HOST_HISTORY_START_THRESHOLD_PX) {
    bounds.olderEdgeReached = true;
    if (!bounds.triedUpEdge) {
      bounds.triedUpEdge = true;
    }
    bounds.forceUpCalls = 4;
    return "needOlder";
  }
  if (!older && position >= extent - 1) return "atNewerEdge";
  if (!mounted.length) {
    const step = Math.max(100, (scrollable.clientHeight || 400) * 2);
    const next = older
      ? Math.max(0, position - step)
      : targetIndex >= rows.length - 2
        ? extent
        : Math.min(extent, position + step);
    const top = negative ? next - extent : inverted ? extent - next : next;
    writeScrollPosition(scrollable, doc, top, older ? -1 : 1);
    return "moved";
  }
  const minMountedOrder = Math.min(...mountedOrders);
  const maxMountedOrder = Math.max(...mountedOrders);
  if (older) bounds.high = position;
  else bounds.low = position;
  if (bounds.low !== undefined && bounds.high !== undefined && bounds.low >= bounds.high) {
    bounds.low = undefined;
    bounds.high = undefined;
  }
  const gap = older
    ? Math.max(1, minMountedOrder - targetOrder)
    : Math.max(1, targetOrder - maxMountedOrder);
  const span = Math.max(1, maxMountedOrder - minMountedOrder + 1);
  const step =
    Math.max(1, scrollable.clientHeight || 400) * Math.max(0.8, Math.min(8, gap / span));
  const next =
    !older && targetIndex >= rows.length - 2
      ? extent
      : bounds.low !== undefined && bounds.high !== undefined
        ? (bounds.low + bounds.high) / 2
        : Math.max(0, Math.min(extent, position + (older ? -step : step)));
  const top = negative ? next - extent : inverted ? extent - next : next;
  writeScrollPosition(scrollable, doc, top, older ? -1 : 1);
  return "moved";
}

function loadOlder(root: any, doc: any): void {
  const scrollable = chatScroller(root);
  const emit = (type: "scroll" | "wheel") => {
    emitScroll(scrollable, doc, type);
  };
  const reversed = doc.defaultView?.getComputedStyle?.(scrollable)?.flexDirection === "column-reverse" ||
    scrollable.scrollTop < 0;
  const extent = Math.max(0, (scrollable.scrollHeight ?? 0) - (scrollable.clientHeight ?? 0));
  const top = reversed ? -extent : 0;
  const scroll = (position: number) => {
    if (typeof scrollable.scrollTo === "function") scrollable.scrollTo({ top: position, behavior: "instant" });
    else scrollable.scrollTop = position;
    emit("scroll");
  };
  // Paseo latches pagination at the edge. Leave its 96px threshold before re-entering.
  scroll(top + Math.min(extent, 192));
  emit("wheel");
  const slot = root.querySelector('[data-testid="older-history-slot"]');
  slot?.scrollIntoView?.({ behavior: "instant", block: "start" });
  scroll(top);
  // Upward wheel intent also rearms a latched/dormant paginator already at scrollTop=0.
  emit("wheel");
}

export async function scrollToMessageInChat(
  row: Row,
  rows: Row[],
  options: NavigationOptions = {},
): Promise<boolean> {
  activeNavigationCancellation?.cancel();
  const cancellation = createNavigationCancellation();
  activeNavigationCancellation = cancellation;
  const version = ++navigationVersion;
  let found = false;
  const restoreRef: { fn?: () => void } = {};
  const failure: ChatNavigationFailure = {
    kind: "unknown",
    deepSeek: false,
    paginationObserved: false,
  };
  let navigationPromise: Promise<boolean> | undefined;
  const outlineRailTrace: OutlineRailTrace = {};
  try {
    options.onStart?.();
    navigationPromise = navigate(row, rows, version, { ...options, cancellation, outlineRailTrace }, restoreRef, failure);
    found = await withTimeout(
      navigationPromise,
      options.timeoutMs ?? CHAT_NAVIGATION_TIMEOUT_MS,
    );
    return found;
  } catch (error) {
    if (error instanceof ChatNavigationTimeoutError && failure.kind === "unknown") {
      failure.kind = "timeout";
    }
    return false;
  } finally {
    const finalResult: ClientJumpFinalResult = found
      ? "jump-success"
      : cancellation.cancelled
        ? "jump-cancelled"
        : "jump-failure";
    cancellation.cancel();
    // Do not consider timeout/cancellation complete until the underlying
    // navigation has observed the cancellation and run its listener cleanup.
    // The cancellation races below make this settlement bounded even when the
    // host-supplied load/expand callback never resolves.
    if (navigationPromise) {
      try { await navigationPromise; } catch { /* The outer race already owns error reporting. */ }
    }
    const railDiag = outlineRailTrace.diag;
    if (
      railDiag &&
      outlineRailTrace.now &&
      typeof outlineRailTrace.startedAt === "number"
    ) {
      try {
        const totalMs = Math.max(0, outlineRailTrace.now() - outlineRailTrace.startedAt);
        const fallbackMs = railDiag.result.endsWith("-fallback")
          ? Math.max(0, totalMs - railDiag.rail_phase_ms)
          : undefined;
        emitOutlineRailDiagnostic({
          rows,
          ok: finalResult === "jump-success",
          rail: {
            ...railDiag,
            ...(fallbackMs !== undefined ? { fallback_ms: fallbackMs } : {}),
            final_result: finalResult,
            total_ms: totalMs,
          },
          report: options.reportSeekDiagnostic,
        });
      } catch {}
    }
    if (activeNavigationCancellation === cancellation) activeNavigationCancellation = null;
    if (!found && version === navigationVersion) {
      restoreRef.fn?.();
      navigationVersion++;
      options.onNotFound?.({ ...failure });
    }
  }
}

class ChatNavigationTimeoutError extends Error {}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ChatNavigationTimeoutError("Chat navigation timed out")), milliseconds);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function navigate(
  row: Row,
  rows: Row[],
  version: number,
  options: NavigationOptions,
  restoreRef?: { fn?: () => void },
  failure?: ChatNavigationFailure,
): Promise<boolean> {
  const doc = options.document ?? (globalThis as unknown as { document?: any }).document;
  if (!doc || typeof doc.querySelectorAll !== "function") {
    if (failure) failure.kind = "unavailable";
    return false;
  }
  if (options.openAgent) {
    options.openAgent.open();
    for (;;) {
      if (version !== navigationVersion) return false;
      const tab = focusedSessionTab(doc);
      if (tab?.kind === "agent" && tab.agentId === options.openAgent.agentId &&
        (Array.from(doc?.querySelectorAll?.('[data-testid="agent-chat-scroll"]') ?? []) as any[]).some(visible)) break;
      if (!(await navigationDelay(
        options.afterLoad ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 100))),
        options.cancellation,
      ))) return false;
    }
  }
  const root = pickChatRoot(doc, rows.length > 0 ? rows : [row], row, options.visibleOnly);
  if (!root || !visible(root)) {
    if (failure) failure.kind = "unavailable";
    return false;
  }
  const cancelForUserIntent = (event: any): void => {
    if (event?.isTrusted === true && version === navigationVersion) cancelChatNavigation();
  };
  const cancelForKeyIntent = (event: any): void => {
    if (!CHAT_NAVIGATION_CANCEL_KEYS.has(event?.key)) return;
    const target = event?.target;
    const tagName = typeof target?.tagName === "string" ? target.tagName.toUpperCase() : "";
    if (
      target?.isContentEditable === true ||
      tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT" ||
      (typeof target?.closest === "function" && target.closest("input, textarea, select, [contenteditable]"))
    ) return;
    cancelForUserIntent(event);
  };
  const removals: Array<() => void> = [];
  if (typeof root.addEventListener === "function") {
    for (const type of ["wheel", "touchstart", "pointerdown"]) {
      root.addEventListener(type, cancelForUserIntent, { passive: true });
      removals.push(() => root.removeEventListener(type, cancelForUserIntent));
    }
  }
  if (typeof doc.addEventListener === "function") {
    doc.addEventListener("keydown", cancelForKeyIntent);
    removals.push(() => doc.removeEventListener("keydown", cancelForKeyIntent));
  }
  try {
    const initialScroller = chatScroller(root);
    const initialScrollTop =
      typeof initialScroller?.scrollTop === "number" ? initialScroller.scrollTop : undefined;
    const restoreInitialScroll = () => {
      if (
        version === navigationVersion &&
        initialScrollTop !== undefined &&
        (rows.length > 0 || initialScrollTop >= 0)
      ) {
        const currentScroller = chatScroller(root);
        if (
          typeof currentScroller?.scrollTop === "number" &&
          currentScroller.scrollTop !== initialScrollTop
        ) {
          const deltaY = initialScrollTop < currentScroller.scrollTop ? -1 : 1;
          emitScroll(currentScroller, doc, "wheel", deltaY);
          if (typeof currentScroller.scrollTo === "function") {
            currentScroller.scrollTo({ top: initialScrollTop, behavior: "instant" });
          } else {
            currentScroller.scrollTop = initialScrollTop;
          }
          emitScroll(currentScroller, doc, "scroll", deltaY);
        }
      }
    };
    // Gap progress is tracked from the first known-order measurement: if the
    // seek ever closes the target gap below its initial value, a failure leaves
    // the scroll where the seek left it (the user is closer to the target than
    // when they clicked). With zero measurable progress the initial position is
    // restored exactly as before.
    const seekGap = { initial: null as number | null, best: Infinity };
    const restoreUnlessProgress = () => {
      const madeProgress = seekGap.initial !== null && seekGap.best < seekGap.initial;
      if (!madeProgress) restoreInitialScroll();
    };
    if (restoreRef) restoreRef.fn = restoreUnlessProgress;

    return await seekToRowInChat({
      root,
      doc,
      rows,
      row,
      version,
      options,
      failure,
      restoreRef,
      targetIdx: rowPositionIndex(rows, row),
      seekGap,
      restoreUnlessProgress,
    });
  } finally {
    for (const remove of removals.splice(0)) remove();
  }
}

async function seekToRowInChat(input: {
  root: any;
  doc: any;
  rows: Row[];
  row: Row;
  version: number;
  options: NavigationOptions;
  failure?: ChatNavigationFailure;
  restoreRef?: { fn?: () => void };
  targetIdx: number;
  seekGap: { initial: number | null; best: number };
  restoreUnlessProgress: () => void;
}): Promise<boolean> {
  const {
    root,
    doc,
    rows,
    row,
    version,
    options,
    failure,
    restoreRef,
    targetIdx,
    seekGap,
    restoreUnlessProgress,
  } = input;
    const targetOrder = targetIdx >= 0 ? rowOrder(rows, targetIdx) : -1;
    if (findIdentity(root, row)) {
      if (await navigateLoaded(row, rows, root, version, options)) return true;
    } else if (paseoSystemMessageId(row)) {
      if (await navigateLoaded(row, rows, root, version, options)) return true;
    } else {
      const { indices: mounted } = mountedRowIndices(root, rows);
      if (
        findRowMessageNode(root, rows, targetIdx, row, mounted) &&
        (await navigateLoaded(row, rows, root, version, options))
      ) {
        return true;
      }
    }
    const railOutcome = await tryOutlineRailJump(row, rows, root, version, options, targetIdx);
    if (railOutcome === "success") return true;
    if (railOutcome === "cancelled") return false;
    const history = options.getHistory
      ? await withTimeout(options.getHistory(), options.historyTimeoutMs ?? 3000) : undefined;
    if (version !== navigationVersion) return false;
    if (history?.complete && !historyContainsRow(history, row)) {
      if (failure) failure.kind = "not_in_history";
      return false;
    }
  const now = options.now ?? Date.now;
  const deadline = now() + CHAT_NAVIGATION_TIMEOUT_MS;
  const wait = options.afterLoad ?? (() => new Promise<void>((resolve) => setTimeout(resolve, SEEK_STEP_MS)));
  const previousSignature = rowKeySignatureOf(root);
  const lastProgress = now();
  const lastRowCount = Array.from(root.querySelectorAll(ROW)).length;
  let lastScrollHeight = 0;
  try {
    lastScrollHeight = chatScroller(root)?.scrollHeight ?? 0;
  } catch {
    lastScrollHeight = 0;
  }
  const noProgressCutoff = history?.complete
    ? 4000
    : (options.getHistory === undefined && targetIdx >= 0) || options.noProgressTimeoutMs !== undefined
      ? (options.noProgressTimeoutMs ?? 2500)
      : null;
  // Older-history pagination is slow (relay + virtualizer settle take seconds per
  // page). With a known mounted order, only a decreasing target gap refreshes
  // progress; streaming-tail DOM churn does not. Once loadOlder has been issued,
  // pagination remains pending for cutoff purposes even between spinner frames:
  // the relay can legitimately leave the DOM frozen for longer than the idle
  // cutoff before the first page arrives. A mounted spinner still marks
  // pagination in flight. Unknown-order windows use leading-edge signature
  // evidence plus bounded commanded movement below; tail growth is not progress.
  const paginationCutoff = noProgressCutoff === null ? null : Math.max(noProgressCutoff, 15000);
  const seekStartedAt = now();
  const deepJumpTimeLimitMs =
    typeof options.deepJumpTimeLimitMs === "number" &&
    Number.isFinite(options.deepJumpTimeLimitMs) &&
    options.deepJumpTimeLimitMs > 0
      ? options.deepJumpTimeLimitMs
      : null;
  const state = initialSeekProgress({
    previousSignature,
    lastProgress,
    lastRowCount,
    lastScrollHeight,
  });
  const ctx: SeekLoopContext = {
    root,
    doc,
    rows,
    row,
    version,
    options,
    failure,
    seekGap,
    targetIdx,
    targetOrder,
    now,
    deadline,
    wait,
    seekStartedAt,
    noProgressCutoff,
    paginationCutoff,
    deepJumpTimeLimitMs,
  };
  const markDeepSeek = () => {
    if (state.deepSeekStartedAt !== null) return;
    state.deepSeekStartedAt = now();
    if (failure) failure.deepSeek = true;
    options.onDeepSeekStart?.();
  };
  const outcome = await runSeekLoop(ctx, state, markDeepSeek);
  if (outcome === "found") return true;
  if (outcome === "cancelled") return false;
  restoreUnlessProgress();
  return false;
}

// One structural diagnostic entry per failed seek. Structural facts only —
// counts, positions, booleans — never message text, needles, or id values, so
// the entry is safe to keep in the client perf ring and stderr mirror.
function emitSeekFailureDiagnostic(input: {
  root: any;
  doc: any;
  row: Row;
  rows: Row[];
  targetOrder: number;
  bestGap: number;
  elapsedMs: number;
  cutoff: string;
  olderEdgeReached: boolean;
  olderRequests: number;
  paginationPending: boolean;
  paginationObserved: boolean;
  spinnerMounted: boolean;
  pagingInFlight: boolean;
  report?: (entry: ClientJumpDiagnostic) => void | Promise<unknown>;
}): void {
  try {
    const rowNodes = Array.from(input.root.querySelectorAll(ROW)) as any[];
    let withHistoryRowId = 0;
    let withMessageId = 0;
    for (const node of rowNodes) {
      if (node?.getAttribute?.("data-history-row-id")) withHistoryRowId++;
      if (node?.getAttribute?.("data-message-id")) withMessageId++;
    }
    // "Rendered but invisible to the matcher": needle text exists in a node that
    // is not inside any ROW candidate and does not merely wrap ROW descendants.
    let needleOutsideRows = false;
    const needles = rowNeedles(input.row);
    if (needles.length > 0 && typeof input.root.querySelectorAll === "function") {
      for (const node of Array.from(input.root.querySelectorAll("*")) as any[]) {
        if (!node || typeof node.closest !== "function") continue;
        if (node.closest(ROW)) continue;
        if (typeof node.querySelector === "function" && node.querySelector(ROW)) continue;
        const raw = node.textContent ?? "";
        if (raw && needles.some((needle) => matchesNeedle(raw, needle))) {
          needleOutsideRows = true;
          break;
        }
      }
    }
    let userInside = 0;
    let userOutside = 0;
    let assistantInside = 0;
    let assistantOutside = 0;
    for (const testId of ["user-message", "assistant-message"]) {
      for (const node of Array.from(input.root.querySelectorAll(`[data-testid="${testId}"]`)) as any[]) {
        const insideRow = typeof node?.closest === "function" && Boolean(node.closest(ROW));
        if (testId === "user-message") {
          if (insideRow) userInside++;
          else userOutside++;
        } else if (insideRow) assistantInside++;
        else assistantOutside++;
      }
    }
    const scanNow = mountedRowIndices(input.root, input.rows);
    const ordersNow = scanNow.indices.map((idx) => rowOrder(input.rows, idx));
    const scrollable = chatScroller(input.root);
    const scrollMetrics = scrollPositionMetrics(scrollable, input.doc);
    const virtualIndexZeroMounted = scanNow.virtual.length > 0
      ? scanNow.virtual.some((node) => node.getAttribute?.("data-index") === "0")
      : undefined;
    const entry = recordClientPerf({
      op: "chatJump.seek",
      duration_ms: Math.max(0, input.elapsedMs),
      ok: false,
      error_code: input.cutoff,
      row_count: input.rows.length,
      candidate_count: rowNodes.length,
      seek: {
        target_kind: typeof input.row.kind === "string" ? input.row.kind : undefined,
        target_order: input.targetOrder >= 0 ? input.targetOrder : undefined,
        row_candidates: rowNodes.length,
        with_history_row_id: withHistoryRowId,
        with_message_id: withMessageId,
        needle_outside_rows: needleOutsideRows,
        user_message_inside: userInside,
        user_message_outside: userOutside,
        assistant_message_inside: assistantInside,
        assistant_message_outside: assistantOutside,
        mounted_min_order: ordersNow.length > 0 ? Math.min(...ordersNow) : undefined,
        mounted_max_order: ordersNow.length > 0 ? Math.max(...ordersNow) : undefined,
        best_gap: Number.isFinite(input.bestGap) ? input.bestGap : undefined,
        scroll_position: scrollMetrics.position,
        scroll_extent: scrollMetrics.extent,
        older_edge_reached: input.olderEdgeReached,
        virtual_index_zero_mounted: virtualIndexZeroMounted,
        pagination_slot_mounted: Boolean(input.root.querySelector('[data-testid="older-history-slot"]')),
        older_requests: input.olderRequests,
        pagination_pending: input.paginationPending,
        pagination_observed: input.paginationObserved,
        spinner_mounted: input.spinnerMounted,
        paging_inflight: input.pagingInFlight,
        cutoff: input.cutoff,
      },
    });
    const report = clientSeekDiagnosticReport(entry);
    if (report && input.report) {
      try {
        void Promise.resolve(input.report(report)).catch(() => {
          // Diagnostics are best-effort and must never affect navigation.
        });
      } catch {
        // Diagnostics are best-effort and must never affect navigation.
      }
    }
  } catch {
    // Diagnostics must never break navigation.
  }
}

async function navigateLoaded(row: Row, rows: Row[], root: any, version: number, options: NavigationOptions): Promise<boolean> {
  const doc = options.document ?? (globalThis as unknown as { document?: any }).document;
  const targetIdx = rowPositionIndex(rows, row);
  const preferLast = targetIdx >= 0 && targetIdx >= rows.length / 2;
  const isTail = rows.length > 1 && targetIdx >= rows.length - 1;
  const hlOpts = {
    tail: isTail,
    releaseFollow: rows.length > 1 && !isTail,
    root,
    doc,
    accentColor: options.accentColor,
    isDark: options.isDark,
  };
  const direct = findIdentity(root, row);
  const sysMsgId = paseoSystemMessageId(row);
  const isToolTarget = row.kind === "tool" || Boolean(sysMsgId);
  if (!isToolTarget) {
    if (direct) return highlightAndScroll(direct, hlOpts);
    const { indices: mounted } = mountedRowIndices(root, rows);
    const targetOrder = targetIdx >= 0 ? rowOrder(rows, targetIdx) : -1;
    const mountedOrders = mounted.map((idx) => rowOrder(rows, idx));
    const outsideMountedWindow =
      mountedOrders.length > 0 &&
      targetIdx >= 0 &&
      (targetOrder < Math.min(...mountedOrders) - 3 ||
        targetOrder > Math.max(...mountedOrders) + 3);
    const matchedNode = outsideMountedWindow
      ? null
      : findRowMessageNode(root, rows, targetIdx, row, mounted);
    if (matchedNode) return highlightAndScroll(matchedNode, hlOpts);
    if ((row.kind === "assistant" || row.kind === "agent") && targetIdx >= 0 && !options.turnExpanded) {
      const turn = findTurn(root, rows, targetIdx, targetIdx + 1);
      if (turn) {
        const outcome = await expandTurnForNavigation(root, turn, version, options);
        if (outcome === "cancelled") return false;
        if (outcome === "click-failed") return highlightAndScroll(turn.summary, hlOpts);
        if (outcome !== "already-expanded") {
          return navigateLoaded(row, rows, root, version, { ...options, turnExpanded: true });
        }
      }
    }
    return false;
  }

  const directGroup = direct?.closest?.(GROUP) ?? direct?.querySelector?.(GROUP);
  const directGroupCollapsed =
    directGroup?.querySelector?.('[role="button"][aria-expanded]')?.getAttribute("aria-expanded") === "false";
  if (sysMsgId && direct && !direct.querySelector?.(GROUP) && !directGroupCollapsed) {
    return highlightAndScroll(direct, hlOpts);
  }

  const index = targetIdx;
  let start = index;
  while (start > 0 && isToolLikeRow(rows[start - 1])) start--;
  let end = index + 1;
  while (end < rows.length && isToolLikeRow(rows[end])) end++;
  const isTailGroup = rows.length > 1 && end >= rows.length;
  const groupHlOpts = {
    tail: isTail || isTailGroup,
    releaseFollow: rows.length > 1 && !(isTail || isTailGroup),
    root,
    doc,
    accentColor: options.accentColor,
    isDark: options.isDark,
  };
  const members = index < 0 ? [row] : rows.slice(start, end);
  let group = directGroup;
  if (!group && direct?.querySelector(BADGE)) return highlightAndScroll(direct.querySelector(BADGE), groupHlOpts);
  if (!group) {
    for (const member of members) {
      const host = findIdentity(root, member);
      group = host?.closest(GROUP) ?? host?.querySelector(GROUP);
      if (group) break;
    }
  }
  if (!group && start > 0) {
    group = findToolGroupBetweenAnchors(root, rows, start, end);
  }
  if (!group && !direct && !options.turnExpanded) {
    const turn = findTurn(root, rows, start, end);
    if (turn) {
      const outcome = await expandTurnForNavigation(root, turn, version, options);
      if (outcome === "cancelled") return false;
      if (outcome === "click-failed") return false;
      const nested = turnNodes(root, turn, GROUP);
      if (nested.length > 0) {
        return navigateLoaded(row, rows, root, version, { ...options, turnExpanded: true });
      }
      const expandedDirect = findIdentity(root, row);
      if (expandedDirect && !expandedDirect.querySelector?.(GROUP)) {
        return highlightAndScroll(expandedDirect, groupHlOpts);
      }
      const badges = turnNodes(root, turn, BADGE);
      const matched = pickMemberBadge({ row, members, badges, preferLast });
      if (matched) return highlightAndScroll(matched, groupHlOpts);
      return false;
    }
  }
  if (!group) {
    if (sysMsgId) return highlightAndScroll(direct, groupHlOpts);
    const { indices: mounted } = mountedRowIndices(root, rows);
    return highlightAndScroll(
      direct ?? findRowMessageNode(root, rows, targetIdx, row, mounted),
      groupHlOpts,
    );
  }

  return await arriveAtToolGroup({
    root,
    doc,
    row,
    group,
    members,
    preferLast,
    version,
    options,
    groupHlOpts,
  });
}

function pickMemberBadge(input: {
  row: Row;
  members: Row[];
  badges: any[];
  preferLast: boolean;
}): any {
  const { row, members, badges, preferLast } = input;
  const toolNeedles = textNeedles([toolHint(row), row.summary_line, ...messageHints(row)]);
  if (toolNeedles.length > 0) {
    const matchingBadges = badges.filter((node) => {
      const raw = node.textContent ?? "";
      return toolNeedles.some((needle) => matchesNeedle(raw, needle));
    });
    if (matchingBadges.length === 1) return matchingBadges[0];
    if (matchingBadges.length > 1) {
      const memberIndex = members.indexOf(row);
      if (memberIndex >= 0) {
        const matchingMembers = members.filter((m) => {
          const mNeedles = textNeedles([toolHint(m), m.summary_line]);
          return toolNeedles.some((n) => mNeedles.includes(n));
        });
        const ord = matchingMembers.indexOf(row);
        if (ord >= 0 && matchingBadges.length === matchingMembers.length) {
          return matchingBadges[ord];
        }
        if (badges.length === members.length && memberIndex < badges.length) {
          return matchingBadges.includes(badges[memberIndex]) ? badges[memberIndex] : matchingBadges[0];
        }
        if (ord >= 0) {
          return matchingBadges[Math.min(ord, matchingBadges.length - 1)];
        }
      }
      return preferLast ? matchingBadges[matchingBadges.length - 1] : matchingBadges[0];
    }
  }
  if (badges.length === members.length) {
    const corroborated = members.some((member, index) => {
      const needles = textNeedles([toolHint(member), member.summary_line, ...messageHints(member)]);
      const raw = badges[index]?.textContent ?? "";
      return needles.some((needle) => matchesNeedle(raw, needle));
    });
    if (corroborated) return badges[members.indexOf(row)] ?? null;
  }
  return null;
}

type TurnExpandOutcome =
  | "already-expanded"
  | "expanded"
  | "still-collapsed"
  | "cancelled"
  | "click-failed";

async function expandTurnForNavigation(
  root: any,
  turn: Turn,
  version: number,
  options: NavigationOptions,
): Promise<TurnExpandOutcome> {
  if (!turnCollapsed(root, turn)) return "already-expanded";
  const { summary } = turn;
  const button = summary.querySelector?.('button, [role="button"]') ?? summary;
  try {
    button.click();
  } catch {
    return "click-failed";
  }
  const wait = options.afterExpand ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!(await navigationDelay(wait, options.cancellation))) return "cancelled";
    if (version !== navigationVersion) return "cancelled";
    if (!turnCollapsed(root, turn)) return "expanded";
  }
  return "still-collapsed";
}

function findToolGroupBetweenAnchors(root: any, rows: Row[], start: number, end: number): any {
  let anchor: any = null;
  for (let i = start - 1; i >= 0; i--) {
    if (isToolLikeRow(rows[i])) continue;
    anchor = findIdentity(root, rows[i]) ?? findRowMessageNode(root, rows, i, rows[i]);
    if (anchor || !isPaseoSystemRow(rows[i])) break;
  }
  if (!anchor) return null;
  let nextAnchor: any = null;
  for (let j = end; j < rows.length; j++) {
    if (isToolLikeRow(rows[j])) continue;
    const candidateAnchor = anchorOf(root, rows[j], anchor, rows, j);
    if (candidateAnchor) {
      nextAnchor = candidateAnchor;
      break;
    }
    if (!isPaseoSystemRow(rows[j])) break;
  }
  return (Array.from(root.querySelectorAll(GROUP)) as any[]).find(
    (candidate) => after(candidate, anchor) && before(candidate, nextAnchor),
  );
}

type ChatHighlightOptions = {
  tail?: boolean;
  releaseFollow?: boolean;
  root?: any;
  doc?: any;
  accentColor?: string;
  isDark?: boolean;
};

async function arriveAtToolGroup(input: {
  root: any;
  doc: any;
  row: Row;
  group: any;
  members: Row[];
  preferLast: boolean;
  version: number;
  options: NavigationOptions;
  groupHlOpts: ChatHighlightOptions;
}): Promise<boolean> {
  const { root, doc, row, group, members, preferLast, version, options, groupHlOpts } = input;
  const toggle = group.querySelector('[role="button"][aria-expanded]');
  const collapsed = toggle?.getAttribute("aria-expanded") === "false";
  const viewportWidth = doc?.defaultView?.innerWidth;
  if (collapsed && typeof viewportWidth === "number" && viewportWidth < 600) return false;
  if (collapsed) {
    try { toggle.click(); } catch { return false; }
  }
  const afterExpand = options.afterExpand ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
  for (let attempt = 0; attempt < (collapsed ? 4 : 1); attempt++) {
    if (collapsed && !(await navigationDelay(afterExpand, options.cancellation))) return false;
    if (version !== navigationVersion) return false;
    const target = findIdentity(root, row);
    if (target && !target.querySelector?.(GROUP)) {
      const targetBadge = target.matches?.(BADGE) ? target : target.querySelector?.(BADGE);
      if (targetBadge) return highlightAndScroll(targetBadge, groupHlOpts);
      if (
        (target.getAttribute?.("data-tool-call-id") || target.getAttribute?.("data-call-id")) &&
        target.closest?.(GROUP) === group
      ) {
        return highlightAndScroll(target, groupHlOpts);
      }
    }
    // Paseo 0.15.3 only puts row IDs on the group's host, not its child badges.
    const badges = Array.from(group.querySelectorAll(BADGE)) as any[];
    const matched = pickMemberBadge({ row, members, badges, preferLast });
    if (matched) return highlightAndScroll(matched, groupHlOpts);
  }
  return false;
}

// Classify structural mutations by where the stable row-key sequence changed.
// Pure tail growth is streaming noise even when it increases row count or
// scrollHeight; only evidence of older rows entering at the leading edge is
// pagination progress. Virtualized windows can drop rows at the opposite end
// while sliding, so after the exact prefix/suffix cases fall back to a
// two-key overlap shift in either direction. Ambiguous or full replacements
// are deliberately not progress: host virtualization makes them impossible
// to distinguish from a rewrite, and a safe stall is preferable to a live
// stream masquerading as pagination.
function classifyRowMutation(
  beforeSignature: string,
  afterSignature: string,
): "prepend" | "append" | "replace" | null {
  if (beforeSignature === afterSignature) return null;
  let beforeRaw: unknown;
  let afterRaw: unknown;
  try {
    beforeRaw = JSON.parse(beforeSignature);
    afterRaw = JSON.parse(afterSignature);
  } catch {
    return "replace";
  }
  if (!Array.isArray(beforeRaw) || !Array.isArray(afterRaw)) return "replace";
  const keyOf = (parts: unknown) => Array.isArray(parts) ? parts.map((part) => String(part ?? "")).join("\u0000") : "";
  const before = beforeRaw.map(keyOf);
  const after = afterRaw.map(keyOf);
  if (after.length > before.length) {
    if (before.every((key, idx) => after[idx] === key)) return "append";
    if (before.every((key, idx) => after[after.length - before.length + idx] === key)) return "prepend";
  }
  const positions = new Map<string, number[]>();
  after.forEach((key, idx) => {
    const list = positions.get(key) ?? [];
    if (list.length < 4) list.push(idx);
    positions.set(key, list);
  });
  const shifts = new Map<number, number>();
  before.forEach((key, beforeIdx) => {
    for (const afterIdx of positions.get(key) ?? []) {
      const shift = afterIdx - beforeIdx;
      if (shift !== 0) shifts.set(shift, (shifts.get(shift) ?? 0) + 1);
    }
  });
  let prependScore = 0;
  let appendScore = 0;
  for (const [shift, count] of shifts) {
    if (shift > 0) prependScore = Math.max(prependScore, count);
    else appendScore = Math.max(appendScore, count);
  }
  if (prependScore >= 2 && prependScore > appendScore) return "prepend";
  if (appendScore >= 2 && appendScore > prependScore) return "append";
  return "replace";
}

function rowKeySignatureOf(root: any): string {
  return JSON.stringify((Array.from(root.querySelectorAll(ROW)) as any[]).map((node) =>
    [node.getAttribute("data-history-row-id"), node.getAttribute("data-message-id"), node.getAttribute("data-index")]));
}

type SeekProgressState = {
  lastAttempt: number;
  bounds: SearchBounds;
  previousSignature: string;
  lastProgress: number;
  lastRowCount: number;
  lastScrollHeight: number;
  lastOutcome: SeekOutcome | null;
  movementEvidencePending: boolean;
  pagingInFlight: boolean;
  paginationPending: boolean;
  paginationObserved: boolean;
  olderRequests: number;
  lastMovedTop: number | null;
  movedStreakDir: number;
  movedStreakCount: number;
  travelReference: number | null;
  travelDirection: "up" | "down" | null;
  failureCutoff: string | null;
  deepSeekStartedAt: number | null;
};

type SeekLoopContext = {
  root: any;
  doc: any;
  rows: Row[];
  row: Row;
  version: number;
  options: NavigationOptions;
  failure?: ChatNavigationFailure;
  seekGap: { initial: number | null; best: number };
  targetIdx: number;
  targetOrder: number;
  now: () => number;
  deadline: number;
  wait: () => Promise<void>;
  seekStartedAt: number;
  noProgressCutoff: number | null;
  paginationCutoff: number | null;
  deepJumpTimeLimitMs: number | null;
};

type SeekLoopOutcome = "found" | "cancelled" | "exhausted";

function deepJumpLimitReached(ctx: SeekLoopContext, state: SeekProgressState): boolean {
  return (
    state.deepSeekStartedAt !== null &&
    ctx.deepJumpTimeLimitMs !== null &&
    ctx.now() - state.deepSeekStartedAt >= ctx.deepJumpTimeLimitMs
  );
}

function trackTravelProgress(
  ctx: SeekLoopContext,
  state: SeekProgressState,
  direction: "up" | "down",
  movementEvidence: boolean,
): void {
  if (!movementEvidence) {
    state.travelReference = null;
    state.travelDirection = null;
    return;
  }
  const coordinate = scrollTravelCoordinate(chatScroller(ctx.root), ctx.doc);
  if (coordinate === null) return;
  if (state.travelReference === null || state.travelDirection !== direction) {
    state.travelReference = coordinate;
    state.travelDirection = direction;
    return;
  }
  const advance = direction === "up"
    ? state.travelReference - coordinate
    : coordinate - state.travelReference;
  if (advance >= 2) {
    state.travelReference = coordinate;
    state.lastProgress = ctx.now();
  }
}

function trackPaginationMutationProgress(ctx: SeekLoopContext, state: SeekProgressState): void {
  const spinnerMounted = Boolean(
    ctx.root.querySelector('[data-testid="load-older-history-spinner"]'),
  );
  if (!state.paginationPending && !spinnerMounted) return;
  let observed = false;
  const currentSignature = rowKeySignatureOf(ctx.root);
  if (currentSignature !== state.previousSignature) {
    const direction = classifyRowMutation(state.previousSignature, currentSignature);
    state.previousSignature = currentSignature;
    if (direction === "prepend") {
      // A real leading-edge page satisfies the request that armed the
      // latch. Without this reset every later tail append would look
      // like another page and keep the seek alive until the deadline.
      state.paginationPending = false;
      observed = true;
    }
  }
  const rowCount = Array.from(ctx.root.querySelectorAll(ROW)).length;
  if (rowCount !== state.lastRowCount) state.lastRowCount = rowCount;
  let scrollHeight = state.lastScrollHeight;
  try {
    scrollHeight = chatScroller(ctx.root)?.scrollHeight ?? state.lastScrollHeight;
  } catch {
    scrollHeight = state.lastScrollHeight;
  }
  if (scrollHeight !== state.lastScrollHeight) state.lastScrollHeight = scrollHeight;
  if (!observed) return;
  state.paginationObserved = true;
  if (ctx.failure) ctx.failure.paginationObserved = true;
  state.pagingInFlight = true;
  state.lastProgress = ctx.now();
}

function trackKnownOrderProgress(
  ctx: SeekLoopContext,
  state: SeekProgressState,
  mountedOrders: number[],
  movementEvidence: boolean,
): boolean {
  let gapImproved = false;
  const minMounted = Math.min(...mountedOrders);
  const maxMounted = Math.max(...mountedOrders);
  const gap = ctx.targetOrder < minMounted
    ? minMounted - ctx.targetOrder
    : ctx.targetOrder > maxMounted
      ? ctx.targetOrder - maxMounted
      : 0;
  if (ctx.seekGap.initial === null) ctx.seekGap.initial = gap;
  if (gap < ctx.seekGap.best) {
    ctx.seekGap.best = gap;
    state.lastProgress = ctx.now();
    state.pagingInFlight = true;
    gapImproved = true;
  }
  if (ctx.targetOrder < minMounted || ctx.targetOrder > maxMounted) {
    trackTravelProgress(
      ctx,
      state,
      ctx.targetOrder < minMounted ? "up" : "down",
      movementEvidence,
    );
    trackPaginationMutationProgress(ctx, state);
  } else {
    state.travelReference = null;
    state.travelDirection = null;
  }
  return gapImproved;
}

function trackVirtualizedMovement(ctx: SeekLoopContext, state: SeekProgressState): void {
  let top: number | null = null;
  try {
    const t = chatScroller(ctx.root)?.scrollTop;
    top = typeof t === "number" ? t : null;
  } catch {
    top = null;
  }
  if (top === null) {
    state.lastProgress = ctx.now();
    return;
  }
  if (state.lastMovedTop !== null && Math.abs(top - state.lastMovedTop) < 2) return;
  const dir = state.lastMovedTop === null ? 0 : Math.sign(top - state.lastMovedTop);
  if (dir !== 0 && dir !== state.movedStreakDir) {
    state.movedStreakDir = dir;
    state.movedStreakCount = 0;
  }
  if (state.movedStreakCount < 3) {
    state.movedStreakCount++;
    state.lastProgress = ctx.now();
  }
  state.lastMovedTop = top;
}

function trackUnorderedProgress(
  ctx: SeekLoopContext,
  state: SeekProgressState,
  movementEvidence: boolean,
): void {
  state.travelReference = null;
  state.travelDirection = null;
  const currentSignature = rowKeySignatureOf(ctx.root);
  if (currentSignature !== state.previousSignature) {
    const direction = classifyRowMutation(state.previousSignature, currentSignature);
    state.previousSignature = currentSignature;
    if (direction === "prepend") {
      state.lastProgress = ctx.now();
      state.pagingInFlight = true;
    }
  }
  const rowCount = Array.from(ctx.root.querySelectorAll(ROW)).length;
  if (rowCount !== state.lastRowCount) state.lastRowCount = rowCount;
  let scrollHeight = state.lastScrollHeight;
  try {
    scrollHeight = chatScroller(ctx.root)?.scrollHeight ?? state.lastScrollHeight;
  } catch {
    scrollHeight = state.lastScrollHeight;
  }
  if (scrollHeight !== state.lastScrollHeight) state.lastScrollHeight = scrollHeight;
  if (movementEvidence) trackVirtualizedMovement(ctx, state);
}

function updatePagingInFlight(
  ctx: SeekLoopContext,
  state: SeekProgressState,
  knownOrderWindow: boolean,
  gapImproved: boolean,
): void {
  if (ctx.root.querySelector('[data-testid="load-older-history-spinner"]')) {
    state.pagingInFlight = true;
    state.paginationObserved = true;
    if (ctx.failure) ctx.failure.paginationObserved = true;
    return;
  }
  if (!knownOrderWindow) {
    if (state.lastOutcome !== "needOlder" && state.lastOutcome !== "moved") {
      state.pagingInFlight = false;
    }
    return;
  }
  if (gapImproved) return;
  if (state.paginationObserved && (state.lastOutcome === "needOlder" || state.lastOutcome === "moved")) {
    return;
  }
  state.pagingInFlight = false;
}

function runSeekStep(
  ctx: SeekLoopContext,
  state: SeekProgressState,
  scan: MountedRowScan,
  knownOrderWindow: boolean,
  movementEvidence: boolean,
  gapImproved: boolean,
  markDeepSeek: () => void,
): () => Promise<void> {
  const spinnerMounted = Boolean(
    ctx.root.querySelector('[data-testid="load-older-history-spinner"]'),
  );
  const virtualTravel =
    knownOrderWindow &&
    scan.virtual.length > 0 &&
    state.deepSeekStartedAt === null &&
    !state.paginationObserved &&
    !ctx.options.afterLoad &&
    typeof ctx.doc.defaultView?.requestAnimationFrame === "function";
  const advanced = virtualTravel && movementEvidence && gapImproved;
  let nextWait = ctx.wait;
  if (spinnerMounted || (!advanced && ctx.now() - state.lastAttempt < SEEK_STEP_MS)) {
    return nextWait;
  }
  const firstId = virtualTravel ? scan.virtual[0].getAttribute("data-history-row-id") : null;
  state.lastOutcome = null;
  state.movementEvidencePending = false;
  const outcome = seekMountedWindow(ctx.root, ctx.doc, ctx.rows, ctx.row, state.bounds);
  state.lastOutcome = outcome;
  if (outcome === "moved") {
    state.movementEvidencePending = true;
    // 새 가상 행이 렌더되면 고정 대기를 끝낸다. 창이 그대로면 기존 간격을 지킨다.
    if (firstId) {
      nextWait = () => waitForAnimationFrames(ctx.doc, 2, SEEK_STEP_MS, () => {
        const current = ctx.root.querySelector(VIRTUAL_ROW)?.getAttribute("data-history-row-id");
        return Boolean(current && current !== firstId);
      });
    }
  }
  if (outcome === "needOlder") markDeepSeek();
  if (outcome === "moved" || outcome === "atNewerEdge") {
    state.lastAttempt = ctx.now();
  } else if (outcome === "needOlder" && ctx.now() - state.lastAttempt >= 250) {
    requestOlderPage(ctx, state);
  }
  return nextWait;
}

function seekCutoffReached(
  ctx: SeekLoopContext,
  state: SeekProgressState,
  paginationCutoffActive: boolean,
): boolean {
  const cutoff = paginationCutoffActive ? ctx.paginationCutoff : ctx.noProgressCutoff;
  return (
    cutoff !== null &&
    ctx.now() - state.lastProgress >= cutoff &&
    !ctx.root.querySelector('[data-testid="load-older-history-spinner"]')
  );
}

function reportSeekFailure(ctx: SeekLoopContext, state: SeekProgressState): void {
  if (ctx.failure) {
    ctx.failure.kind = "cutoff";
    ctx.failure.cutoff = state.failureCutoff ?? undefined;
    ctx.failure.deepSeek = ctx.failure.deepSeek || state.deepSeekStartedAt !== null;
    ctx.failure.paginationObserved = ctx.failure.paginationObserved || state.paginationObserved;
  }
  emitSeekFailureDiagnostic({
    root: ctx.root,
    doc: ctx.doc,
    row: ctx.row,
    rows: ctx.rows,
    targetOrder: ctx.targetOrder,
    bestGap: ctx.seekGap.best,
    elapsedMs: ctx.now() - ctx.seekStartedAt,
    cutoff: state.failureCutoff ?? "",
    olderEdgeReached: Boolean(state.bounds.olderEdgeReached),
    olderRequests: state.olderRequests,
    paginationPending: state.paginationPending,
    paginationObserved: state.paginationObserved,
    spinnerMounted: Boolean(ctx.root.querySelector('[data-testid="load-older-history-spinner"]')),
    pagingInFlight: state.pagingInFlight,
    report: ctx.options.reportSeekDiagnostic,
  });
}

async function runSeekLoop(
  ctx: SeekLoopContext,
  state: SeekProgressState,
  markDeepSeek: () => void,
): Promise<SeekLoopOutcome> {
  while (ctx.version === navigationVersion) {
    if (await navigateLoaded(ctx.row, ctx.rows, ctx.root, ctx.version, ctx.options)) return "found";
    if (ctx.version !== navigationVersion) return "cancelled";
    if (ctx.now() >= ctx.deadline) {
      state.failureCutoff = "deadline";
      break;
    }
    if (deepJumpLimitReached(ctx, state)) {
      state.failureCutoff = "deep_jump_time_limit";
      break;
    }
    const movementEvidence = state.movementEvidencePending;
    state.movementEvidencePending = false;
    const scan = mountedRowIndices(ctx.root, ctx.rows);
    const mountedOrders = scan.indices.map((idx) => rowOrder(ctx.rows, idx));
    const knownOrderWindow = ctx.targetOrder >= 0 && mountedOrders.length > 0;
    let gapImproved = false;
    if (knownOrderWindow) {
      gapImproved = trackKnownOrderProgress(ctx, state, mountedOrders, movementEvidence);
    } else {
      trackUnorderedProgress(ctx, state, movementEvidence);
    }
    updatePagingInFlight(ctx, state, knownOrderWindow, gapImproved);
    const nextWait = runSeekStep(
      ctx,
      state,
      scan,
      knownOrderWindow,
      movementEvidence,
      gapImproved,
      markDeepSeek,
    );
    // Evaluate cutoffs only after the edge transition above: the same pass
    // that first reaches the loaded window's older edge and issues loadOlder
    // must already use the pagination grace cutoff, even if the pre-edge
    // sweep consumed most of the shorter idle clock.
    const paginationCutoffActive = state.pagingInFlight || state.paginationPending;
    if (seekCutoffReached(ctx, state, paginationCutoffActive)) {
      state.failureCutoff = paginationCutoffActive ? "pagination_stall" : "no_progress";
      break;
    }
    if (!(await navigationDelay(nextWait, ctx.options.cancellation))) return "cancelled";
  }
  if (ctx.version === navigationVersion && state.failureCutoff !== null) {
    reportSeekFailure(ctx, state);
  }
  return "exhausted";
}

function initialSeekProgress(input: {
  previousSignature: string;
  lastProgress: number;
  lastRowCount: number;
  lastScrollHeight: number;
}): SeekProgressState {
  return {
    lastAttempt: -Infinity,
    bounds: {},
    previousSignature: input.previousSignature,
    lastProgress: input.lastProgress,
    lastRowCount: input.lastRowCount,
    lastScrollHeight: input.lastScrollHeight,
    lastOutcome: null,
    movementEvidencePending: false,
    pagingInFlight: false,
    paginationPending: false,
    paginationObserved: false,
    olderRequests: 0,
    lastMovedTop: null,
    movedStreakDir: 0,
    movedStreakCount: 0,
    travelReference: null,
    travelDirection: null,
    failureCutoff: null,
    deepSeekStartedAt: null,
  };
}

function requestOlderPage(ctx: SeekLoopContext, state: SeekProgressState): void {
  loadOlder(ctx.root, ctx.doc);
  state.olderRequests++;
  const scrollable = chatScroller(ctx.root);
  const scrollExtent = Math.max(0, (scrollable?.scrollHeight ?? 0) - (scrollable?.clientHeight ?? 0));
  // A non-scrollable chat cannot relay older pages. The long silent-page
  // grace belongs to Paseo's real pagination surface; without its slot the
  // prod is only a fallback and must not turn a missing row into a long wait.
  const paginationSlotMounted = Boolean(ctx.root.querySelector('[data-testid="older-history-slot"]'));
  if (scrollExtent > 0 && paginationSlotMounted) {
    state.paginationPending = true;
    // Start the mutation baseline at the request, not at seek start:
    // otherwise ordinary travel churn is misreported as a page arrival.
    state.previousSignature = rowKeySignatureOf(ctx.root);
    state.lastRowCount = Array.from(ctx.root.querySelectorAll(ROW)).length;
    try {
      state.lastScrollHeight = scrollable?.scrollHeight ?? state.lastScrollHeight;
    } catch {
      // Keep the previous baseline when the scroller is detached.
    }
  }
  state.lastAttempt = ctx.now();
}
