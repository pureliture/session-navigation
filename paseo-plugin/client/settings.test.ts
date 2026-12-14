import { afterEach, describe, expect, mock, test } from "bun:test";
import * as actualPaseoClient from "@getpaseo/plugin/client";
import * as actualReactQuery from "@tanstack/react-query";
import {
  DEFAULT_OUTLINE_SETTINGS,
  outlineSettings,
  outlineSettingsSchema,
} from "../shared/outlineSettings";
import {
  clientDiagnosticsRpc,
  getAdapterTogglesRpc,
  setAdapterToggleRpc,
  type AdapterTogglesResult,
  type ClientJumpDiagnostic,
} from "../shared/sessionNav";
import {
  outlineSettingsFromHostHook,
  resolveOutlineSettingsValues,
  setUseOutlineSettingsOverride,
  shouldOpenPreviewDrawerOnRowPress,
  useOutlineSettings,
  type OutlineSettingsState,
} from "./outlineSettingsHook";
import { resolveWorkspaceSessionState } from "./sessionFollowing";

const rpcCalls: Array<{ name: string; input: any }> = [];
let currentToggleData: AdapterTogglesResult = {
  ok: true,
  omp: { installed: true, enabled: true, statusText: "Active" },
  hermes: {
    installed: true,
    enabled: false,
    profileCount: 2,
    statusText: "2 profiles (paused)",
  },
};
let currentDiagnosticsData: { ok: boolean; entries: ClientJumpDiagnostic[]; error?: string } = {
  ok: true,
  entries: [],
};
const invalidatedKeys: any[] = [];
const setQueryDataCalls: Array<{ key: any; data: any }> = [];
let nextToggleResultOverride: AdapterTogglesResult | null = null;
let togglesQueryError: Error | null = null;

mock.module("react-native", () => ({
  // Superset shared with mobileScroll.test.ts and outlineRows.test.ts (see
  // note there): every mock for this specifier must satisfy every consumer.
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Switch: "Switch",
  TextInput: "TextInput",
  Linking: "Linking",
  Platform: "Platform",
}));

mock.module("@getpaseo/plugin/client/ui", () => ({
  // Superset shared with outlineRows.test.ts (see note there): every mock
  // for this specifier must satisfy every consumer regardless of scheduling.
  Icon: undefined,
  Loading: undefined,
  ScrollView: undefined,
  SettingsAction: undefined,
  SettingsCard: undefined,
  SettingsSection: undefined,
  SettingsSelect: undefined,
  SettingsSwitch: undefined,
  TextInput: undefined,
}));

mock.module("@getpaseo/plugin/client", () => ({
  ...actualPaseoClient,
  useRpc: (def: { name: string }) => async (input: any) => {
    rpcCalls.push({ name: def.name, input });
    if (def.name === getAdapterTogglesRpc.name) {
      return currentToggleData;
    }
    if (def.name === clientDiagnosticsRpc.name) {
      return currentDiagnosticsData;
    }
    if (def.name === setAdapterToggleRpc.name) {
      if (nextToggleResultOverride) {
        const override = nextToggleResultOverride;
        nextToggleResultOverride = null;
        return override;
      }
      const next: AdapterTogglesResult = {
        ...currentToggleData,
        ok: true,
        [input.adapter]: {
          ...currentToggleData[input.adapter as "omp" | "hermes"],
          enabled: input.enabled,
          ...(input.adapter === "hermes" ? { mixed: false } : {}),
        },
      };
      currentToggleData = next;
      return next;
    }
    return { ok: false, error: "unexpected_rpc" };
  },
}));

mock.module("@tanstack/react-query", () => ({
  ...actualReactQuery,
  useQueryClient: () => ({
    setQueryData: (key: any, data: any) => {
      setQueryDataCalls.push({ key, data });
    },
    invalidateQueries: async (filter: any) => {
      invalidatedKeys.push(filter?.queryKey);
    },
  }),
  useQuery: (opts: { queryKey: any; queryFn: () => Promise<any> }) => {
    void opts;
    if (Array.isArray(opts.queryKey) && opts.queryKey[1] === "client-diagnostics") {
      return {
        data: currentDiagnosticsData,
        isPending: false,
        error: null,
      };
    }
    if (togglesQueryError) {
      return {
        data: undefined,
        isPending: false,
        error: togglesQueryError,
      };
    }
    return {
      data: currentToggleData,
      isPending: false,
      error: null,
    };
  },
  useMutation: (opts: {
    mutationFn: (vars: any) => Promise<any>;
    onSuccess?: (data: any, vars: any) => void;
  }) => ({
    isPending: false,
    error: null,
    data: undefined,
    variables: undefined,
    mutate: (vars: any) => {
      void opts.mutationFn(vars).then((data) => {
        opts.onSuccess?.(data, vars);
      });
    },
  }),
}));

function expandTree(node: any): any {
  if (node == null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expandTree);
  if (typeof node.type === "function") {
    return expandTree(node.type(node.props));
  }
  if (node.props && "children" in node.props) {
    return {
      ...node,
      props: {
        ...node.props,
        children: expandTree(node.props.children),
      },
    };
  }
  return node;
}

function findAll(node: any, predicate: (el: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props?.children) findAll(node.props.children, predicate, out);
  return out;
}

function collectText(node: any): string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(collectText);
  return collectText(node.props?.children);
}

const TEST_THEME: any = {
  colors: {
    surface0: "#111",
    surface1: "#222",
    border: "#333",
    foreground: "#eee",
    foregroundMuted: "#999",
    accent: "#4af",
    accentForeground: "#fff",
  },
};

afterEach(() => {
  setUseOutlineSettingsOverride(null);
  rpcCalls.length = 0;
  invalidatedKeys.length = 0;
  setQueryDataCalls.length = 0;
  nextToggleResultOverride = null;
  togglesQueryError = null;
  currentToggleData = {
    ok: true,
    omp: { installed: true, enabled: true, statusText: "Active" },
    hermes: {
      installed: true,
      enabled: false,
      profileCount: 2,
      statusText: "2 profiles (paused)",
    },
  };
  currentDiagnosticsData = { ok: true, entries: [] };
});

describe("Outline settings & Session Navigation SettingsScreen", () => {
  test("outlineSettings schema defaults match specification", () => {
    expect(outlineSettings.id).toBe("outline");
    expect(outlineSettings.scope).toBe("host");
    expect(outlineSettings.version).toBe(1);
    expect(DEFAULT_OUTLINE_SETTINGS).toEqual({
      followVisibleSession: true,
      openPreviewOnRowClick: false,
      deepJumpTimeLimitSeconds: 10,
    });
    expect(outlineSettingsSchema.parse({})).toEqual({
      followVisibleSession: true,
      openPreviewOnRowClick: false,
      deepJumpTimeLimitSeconds: 10,
    });
    expect(resolveOutlineSettingsValues({ status: "loading" } as any)).toEqual(
      DEFAULT_OUTLINE_SETTINGS,
    );
    expect(
      resolveOutlineSettingsValues({
        status: "ready",
        values: { followVisibleSession: false, openPreviewOnRowClick: true },
      }),
    ).toEqual({
      followVisibleSession: false,
      openPreviewOnRowClick: true,
      deepJumpTimeLimitSeconds: 10,
    });
    expect(
      resolveOutlineSettingsValues({
        status: "ready",
        values: {
          followVisibleSession: false,
          openPreviewOnRowClick: true,
          deepJumpTimeLimitSeconds: 20,
        },
      }),
    ).toEqual({
      followVisibleSession: false,
      openPreviewOnRowClick: true,
      deepJumpTimeLimitSeconds: 20,
    });
    for (const invalid of [4, 31, 10.5, "20"]) {
      expect(
        resolveOutlineSettingsValues({
          status: "ready",
          values: { deepJumpTimeLimitSeconds: invalid },
        } as any).deepJumpTimeLimitSeconds,
      ).toBe(10);
    }
  });

  test("shouldOpenPreviewDrawerOnRowPress respects desktop vs mobile and openPreviewOnRowClick", () => {
    expect(shouldOpenPreviewDrawerOnRowPress({ hasDocument: true, openPreviewOnRowClick: false })).toBe(
      false,
    );
    expect(shouldOpenPreviewDrawerOnRowPress({ hasDocument: true, openPreviewOnRowClick: true })).toBe(
      true,
    );
    expect(shouldOpenPreviewDrawerOnRowPress({ hasDocument: false, openPreviewOnRowClick: false })).toBe(
      true,
    );
  });

  test("resolveWorkspaceSessionState with followVisible=false ignores tracked session switching when unpinned", () => {
    const multiple = resolveWorkspaceSessionState({
      pinnedAgentId: null,
      trackedAgentId: "agent-2",
      hasTrackerSignal: true,
      trackerSupported: true,
      hasDocument: true,
      demandedAgentIds: ["agent-2"],
      boundSessions: [
        { agentId: "agent-1", adapter: "omp", items: 5 },
        { agentId: "agent-2", adapter: "hermes", items: 8 },
      ],
      workspaceAgentIds: ["agent-1", "agent-2"],
      followVisible: false,
    });
    expect(multiple).toEqual({ mode: "chooser", effectiveAgentId: null, unavailablePin: false });

    const single = resolveWorkspaceSessionState({
      pinnedAgentId: null,
      trackedAgentId: "agent-2",
      hasTrackerSignal: true,
      trackerSupported: true,
      hasDocument: true,
      demandedAgentIds: ["agent-2"],
      boundSessions: [{ agentId: "agent-1", adapter: "omp", items: 5 }],
      workspaceAgentIds: ["agent-1", "agent-2"],
      followVisible: false,
    });
    expect(single).toEqual({ mode: "single-auto", effectiveAgentId: "agent-1", unavailablePin: false });
  });

  test("SettingsScreen renders Agent Integration & Outline sections and dispatches toggles, saves, and reset", async () => {
    const { SettingsScreen } = await import("./settingsScreen");
    const saved: Array<{ values: any; revision: string }> = [];
    let resetCalls = 0;

    let outlineState: OutlineSettingsState = {
      status: "ready",
      revision: "rev-1",
      values: { followVisibleSession: true, openPreviewOnRowClick: false, deepJumpTimeLimitSeconds: 10 },
      saving: false,
      saveError: null,
      save: async (values, revision) => {
        saved.push({ values, revision });
        return true;
      },
      reset: async () => {
        resetCalls++;
        return true;
      },
      reload: async () => {},
    };
    setUseOutlineSettingsOverride(() => outlineState);

    const defaultTree = expandTree(SettingsScreen({ theme: TEST_THEME }));
    const defaultTexts = collectText(defaultTree);
    expect(defaultTexts).toContain("Agent Integration");
    expect(defaultTexts).toContain("OMP");
    expect(defaultTexts).toContain("Hermes");
    expect(defaultTexts).toContain("Outline");
    expect(defaultTexts).toContain("Follow visible session");
    expect(defaultTexts).toContain("Open preview on row click");
    expect(defaultTexts).toContain("Deep jump time limit");
    // Reset button hidden when values match defaults
    expect(defaultTexts).not.toContain("Reset to defaults");

    const switches = findAll(defaultTree, (el) => el.type === "Switch");
    expect(switches.map((sw) => sw.props.accessibilityLabel)).toEqual([
      "OMP",
      "Hermes",
      "Follow visible session",
      "Open preview on row click",
    ]);

    const ompSwitch = switches[0];
    const hermesSwitch = switches[1];
    const followSwitch = switches[2];
    const previewSwitch = switches[3];

    expect(ompSwitch.props.value).toBe(true);
    expect(hermesSwitch.props.value).toBe(false);
    expect(followSwitch.props.value).toBe(true);
    expect(previewSwitch.props.value).toBe(false);

    // Trigger OMP & Hermes toggles
    ompSwitch.props.onValueChange(false);
    hermesSwitch.props.onValueChange(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(rpcCalls).toEqual([
      { name: "session-nav.set-adapter-toggle", input: { adapter: "omp", enabled: false } },
      { name: "session-nav.set-adapter-toggle", input: { adapter: "hermes", enabled: true } },
    ]);
    expect(setQueryDataCalls).toHaveLength(2);
    expect(invalidatedKeys).toContainEqual(["session-nav", "scopes"]);
    expect(invalidatedKeys).toContainEqual(["session-nav", "list"]);

    // Trigger Outline switch changes
    followSwitch.props.onValueChange(false);
    previewSwitch.props.onValueChange(true);
    expect(saved).toEqual([
      { values: { followVisibleSession: false, openPreviewOnRowClick: false, deepJumpTimeLimitSeconds: 10 }, revision: "rev-1" },
      { values: { followVisibleSession: true, openPreviewOnRowClick: true, deepJumpTimeLimitSeconds: 10 }, revision: "rev-1" },
    ]);

    const twentySecondOption = findAll(
      defaultTree,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Deep jump time limit: 20 seconds",
    )[0];
    expect(twentySecondOption).toBeDefined();
    twentySecondOption.props.onPress();
    expect(saved[2]).toEqual({
      values: { followVisibleSession: true, openPreviewOnRowClick: false, deepJumpTimeLimitSeconds: 20 },
      revision: "rev-1",
    });

    // When modified from defaults, Reset to defaults button renders and triggers settings.reset()
    outlineState = {
      ...outlineState,
      values: { followVisibleSession: false, openPreviewOnRowClick: true, deepJumpTimeLimitSeconds: 10 },
    };
    const modifiedTree = expandTree(SettingsScreen({ theme: TEST_THEME }));
    const resetButtons = findAll(
      modifiedTree,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Reset to defaults",
    );
    expect(resetButtons).toHaveLength(1);
    resetButtons[0].props.onPress();
    expect(resetCalls).toBe(1);
  });

  test("SettingsScreen exposes recent structural jump diagnostics including rail arrival timeouts", async () => {
    const { SettingsScreen } = await import("./settingsScreen");
    setUseOutlineSettingsOverride(() => ({
      status: "ready",
      revision: "rev-1",
      values: { followVisibleSession: true, openPreviewOnRowClick: false, deepJumpTimeLimitSeconds: 10 },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    }));
    currentDiagnosticsData = {
      ok: true,
      entries: [{
        plugin: "paseo-client",
        op: "chatJump.seek",
        ts: 1700000000000,
        duration_ms: 15000,
        ok: false,
        error_code: "pagination_stall",
        row_count: 774,
        candidate_count: 40,
        seek: {
          target_kind: "user",
          target_order: 0,
          row_candidates: 40,
          with_history_row_id: 35,
          with_message_id: 5,
          needle_outside_rows: false,
          user_message_inside: 12,
          user_message_outside: 0,
          assistant_message_inside: 20,
          assistant_message_outside: 0,
          mounted_min_order: 730,
          mounted_max_order: 773,
          best_gap: 730,
          cutoff: "pagination_stall",
        },
      }, {
        plugin: "paseo-client",
        op: "chatJump.outlineRail",
        ts: 1700000001000,
        duration_ms: 37.5,
        ok: true,
        row_count: 774,
        rail: {
          target_seq: 20,
          tick_count: 3,
          tick_found: true,
          tick_seq: 20,
          click_at_ms: 0,
          mount_detected: true,
          mount_detected_at_ms: 20,
          mount_timed_out: false,
          mount_timeout_ms: 4000,
          settle_ms: 12.5,
          navigate_ms: 5,
          rail_phase_ms: 37.5,
          result: "rail-success",
          final_result: "jump-success",
          total_ms: 37.5,
        },
      }, {
        plugin: "paseo-client",
        op: "chatJump.outlineRail",
        ts: 1700000001500,
        duration_ms: 25,
        ok: true,
        row_count: 1,
        rail: {
          target_seq: 20,
          tick_count: 3,
          tick_found: true,
          tick_seq: 20,
          click_at_ms: 0,
          mount_detected: false,
          mount_timed_out: false,
          mount_timeout_ms: 4000,
          target_exact_tick: true,
          tick_active_initially: false,
          arrival_mode: "active-tick",
          arrival_detected: true,
          arrival_detected_at_ms: 0,
          arrival_timed_out: false,
          arrival_timeout_ms: 4000,
          settle_ms: 25,
          rail_phase_ms: 25,
          result: "rail-success",
          final_result: "jump-success",
          total_ms: 25,
        },
      }, {
        plugin: "paseo-client",
        op: "chatJump.outlineRail",
        ts: 1700000002000,
        duration_ms: 4300,
        ok: false,
        error_code: "rail-timeout-fallback",
        row_count: 3,
        rail: {
          target_seq: 20,
          tick_count: 2,
          tick_found: true,
          tick_seq: 10,
          click_at_ms: 0,
          mount_detected: false,
          mount_timed_out: true,
          mount_timeout_at_ms: 4000,
          mount_timeout_ms: 4000,
          target_exact_tick: false,
          arrival_mode: "row-mount",
          arrival_detected: false,
          arrival_timed_out: true,
          arrival_timeout_at_ms: 4000,
          arrival_timeout_ms: 4000,
          rail_phase_ms: 4000,
          fallback_ms: 300,
          result: "rail-timeout-fallback",
          final_result: "jump-failure",
          total_ms: 4300,
        },
      }],
    };

    const tree = expandTree(SettingsScreen({ theme: TEST_THEME }));
    const joined = collectText(tree).join("\n");
    expect(joined).toContain("Diagnostics");
    expect(joined).toContain("seek-diagnostics.jsonl");
    expect(joined).toContain("pagination_stall");
    expect(joined).toContain('"target_order":0');
    expect(joined).toContain('"best_gap":730');
    expect(joined).toContain('"result":"rail-success"');
    expect(joined).toContain('"final_result":"jump-success"');
    expect(joined).toContain('"mount_detected_at_ms":20');
    expect(joined).toContain('"target_exact_tick":true');
    expect(joined).toContain('"tick_active_initially":false');
    expect(joined).toContain('"arrival_mode":"active-tick"');
    expect(joined).toContain('"arrival_detected":true');
    expect(joined).toContain('"arrival_timed_out":false');
    expect(joined).toContain('"target_exact_tick":false');
    expect(joined).toContain('"arrival_mode":"row-mount"');
    expect(joined).toContain('"mount_timed_out":true');
    expect(joined).toContain('"mount_timeout_at_ms":4000');
    expect(joined).toContain('"arrival_detected":false');
    expect(joined).toContain('"arrival_timed_out":true');
    expect(joined).toContain('"arrival_timeout_at_ms":4000');
    expect(joined).toContain('"arrival_timeout_ms":4000');
    expect(joined).toContain('"result":"rail-timeout-fallback"');
    expect(joined).toContain('"final_result":"jump-failure"');
    expect(joined).not.toContain("message_text");
    expect(joined).not.toContain("secret user prompt");
  });

  test("SettingsScreen displays unverified warning/remediation, preserves fail-closed or partial-update responses via setQueryData, and offers profile reconciliation", async () => {
    const { SettingsScreen } = await import("./settingsScreen");
    setUseOutlineSettingsOverride(() => ({
      status: "ready",
      revision: "rev-1",
      values: { followVisibleSession: true, openPreviewOnRowClick: false, deepJumpTimeLimitSeconds: 10 },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    }));

    currentToggleData = {
      ok: true,
      omp: { installed: true, enabled: true, statusText: "Active" },
      hermes: {
        installed: true,
        enabled: true,
        profileCount: 2,
        mixed: true,
        protectionVerified: false,
        canDisable: false,
        profiles: [
          { profile: "default", configPath: "/tmp/.hermes/config.yaml", enabled: true },
          { profile: "atlas", configPath: "/tmp/.hermes/profiles/atlas/config.yaml", enabled: false },
        ],
        partialUpdate: true,
        rollbackFailedFiles: ["/tmp/.hermes/profiles/atlas/config.yaml"],
        statusText: "1/2 profiles enabled (mixed) — protection unverified (D9: DB errors fail open)",
        warning: "Protection-only mode cannot be confirmed for active/running or hidden scopes.",
        remediation: "Restart Hermes and its gateway completely and run a turn in each enabled/active profile.",
        error: "Partial config update (disk_io_fail): rollback failed for /tmp/.hermes/profiles/atlas/config.yaml.",
      },
    };

    const tree = expandTree(SettingsScreen({ theme: TEST_THEME }));
    const joined = collectText(tree).join("\n");
    expect(joined).toContain("Manage tool results and cleanup hints across Hermes profiles.");
    expect(joined).toContain("Protection-only mode cannot be confirmed");
    expect(joined).toContain("Restart Hermes and its gateway completely");
    expect(joined).toContain("Profiles: default=on, atlas=off.");
    expect(joined).toContain("Partial update: rollback failed for /tmp/.hermes/profiles/atlas/config.yaml.");
    expect(joined).toContain("Partial config update (disk_io_fail)");

    // Failed fail-closed / partial-update RPC reply is retained via setQueryData instead of being invalidated away
    const hermesSwitch = findAll(
      tree,
      (el) => el.type === "Switch" && el.props?.accessibilityLabel === "Hermes",
    )[0];
    nextToggleResultOverride = {
      ok: false,
      error: "hermes_protection_unverified",
      omp: currentToggleData.omp,
      hermes: {
        ...currentToggleData.hermes,
        error: "Restart Hermes and its gateway before pausing.",
      },
    };
    hermesSwitch.props.onValueChange(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(setQueryDataCalls).toHaveLength(1);
    expect(setQueryDataCalls[0].key).toEqual(["session-nav", "adapter-toggles"]);
    expect(setQueryDataCalls[0].data.ok).toBe(false);
    expect(setQueryDataCalls[0].data.hermes.error).toBe("Restart Hermes and its gateway before pausing.");
    expect(invalidatedKeys).not.toContainEqual(["session-nav", "adapter-toggles"]);

    // Reconcile action renders for mixed/partial states and enables all profiles
    const reconcileButtons = findAll(
      tree,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Enable all profiles",
    );
    expect(reconcileButtons).toHaveLength(1);
    reconcileButtons[0].props.onPress();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rpcCalls.at(-1)).toEqual({
      name: "session-nav.set-adapter-toggle",
      input: { adapter: "hermes", enabled: true },
    });
  });

  test("SettingsScreen disables Hermes switch with false value when state is unknown, while keeping recoverable actions enabled", async () => {
    const { SettingsScreen } = await import("./settingsScreen");
    setUseOutlineSettingsOverride(() => ({
      status: "ready",
      revision: "rev-1",
      values: { followVisibleSession: true, openPreviewOnRowClick: false, deepJumpTimeLimitSeconds: 10 },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    }));

    // Even if enabled were erroneously true on the wire, stateUnknown MUST force value=false and disabled=true
    currentToggleData = {
      ok: true,
      omp: { installed: true, enabled: true, statusText: "Active" },
      hermes: {
        installed: true,
        enabled: true,
        stateUnknown: true,
        canDisable: false,
        profileCount: 2,
        statusText: "Config YAML error (state unknown).",
        warning: "One or more Hermes config.yaml files contain invalid or unsupported YAML; state cannot be determined.",
        error: "hermes_invalid_config_yaml",
      },
    };

    const yamlErrTree = expandTree(SettingsScreen({ theme: TEST_THEME }));
    const yamlSwitch = findAll(
      yamlErrTree,
      (el) => el.type === "Switch" && el.props?.accessibilityLabel === "Hermes",
    )[0];
    expect(yamlSwitch.props.value).toBe(false);
    expect(yamlSwitch.props.disabled).toBe(true);
    expect(collectText(yamlErrTree).join("\n")).toContain("state unknown");
    expect(
      findAll(yamlErrTree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Enable all profiles"),
    ).toHaveLength(0);

    // Recoverable journal error keeps the switch disabled+false while leaving Reconcile action clickable
    currentToggleData = {
      ok: true,
      omp: { installed: true, enabled: true, statusText: "Active" },
      hermes: {
        installed: true,
        enabled: false,
        stateUnknown: true,
        canDisable: false,
        partialUpdate: true,
        mixed: true,
        profileCount: 2,
        statusText: "Journal error (state unknown).",
        error: "hermes_corrupt_toggle_journal",
      },
    };
    const journalErrTree = expandTree(SettingsScreen({ theme: TEST_THEME }));
    const journalSwitch = findAll(
      journalErrTree,
      (el) => el.type === "Switch" && el.props?.accessibilityLabel === "Hermes",
    )[0];
    expect(journalSwitch.props.value).toBe(false);
    expect(journalSwitch.props.disabled).toBe(true);
    expect(collectText(journalErrTree).join("\n")).toContain("state unknown");
    const recoverButtons = findAll(
      journalErrTree,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Enable all profiles",
    );
    expect(recoverButtons).toHaveLength(1);
    expect(recoverButtons[0].props.disabled).toBe(false);
  });
  test("SettingsScreen surfaces adapter fetch failures instead of fabricating healthy defaults", async () => {
    // Dynamic import: mock.module registrations above must apply before the
    // screen module loads (same pattern as the other SettingsScreen tests).
    const { SettingsScreen } = await import("./settingsScreen");
    setUseOutlineSettingsOverride(() => ({
      status: "ready",
      revision: "rev-1",
      values: { followVisibleSession: true, openPreviewOnRowClick: false, deepJumpTimeLimitSeconds: 10 },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    }));

    // Simulate a worker/DB failure on the initial toggles fetch.
    togglesQueryError = new Error("db_error");
    try {
      const tree = expandTree(SettingsScreen({ theme: TEST_THEME }));
      const joined = collectText(tree).join("\n");
      // The failure is surfaced, not swallowed…
      expect(joined).toContain("db_error");
      // …and no fabricated healthy state is shown: both toggles render
      // disabled with a forced-off value.
      const switches = findAll(tree, (el) => el.type === "Switch");
      expect(switches).toHaveLength(4);
      for (const sw of switches.slice(0, 2)) {
        expect(sw.props.value).toBe(false);
        expect(sw.props.disabled).toBe(true);
      }
    } finally {
      togglesQueryError = null;
    }

    // A recovered fetch renders verified state again.
    const recoveredTree = expandTree(SettingsScreen({ theme: TEST_THEME }));
    expect(collectText(recoveredTree).join("\n")).not.toContain("db_error");
    const recoveredSwitches = findAll(recoveredTree, (el) => el.type === "Switch");
    expect(recoveredSwitches[0].props.value).toBe(true);
    expect(recoveredSwitches[0].props.disabled).toBe(false);
  });
  test("SettingsScreen shows omp statusText and hermes unverifiedScopes, and remediation survives a lone warning", async () => {
    const { SettingsScreen } = await import("./settingsScreen");
    setUseOutlineSettingsOverride(() => ({
      status: "ready",
      revision: "rev-1",
      values: { followVisibleSession: true, openPreviewOnRowClick: false, deepJumpTimeLimitSeconds: 10 },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    }));

    currentToggleData = {
      ok: true,
      omp: { installed: true, enabled: false, statusText: "Paused (existing hidden items protected)" },
      hermes: {
        installed: true,
        enabled: true,
        profileCount: 2,
        statusText: "2/2 profiles enabled",
        unverifiedScopes: ["hermes:default:stale-session:unknown"],
        warning: "One scope failed verification.",
        remediation: "Re-run a turn in the unverified scope.",
      },
    };

    const tree = expandTree(SettingsScreen({ theme: TEST_THEME }));
    const joined = collectText(tree).join("\n");
    expect(joined).toContain("Paused (existing hidden items protected)");
    expect(joined).toContain("Unverified scopes: hermes:default:stale-session:unknown.");
    // A lone warning (non-mixed, non-partial) must not hide remediation.
    expect(joined).toContain("One scope failed verification.");
    expect(joined).toContain("Re-run a turn in the unverified scope.");
  });

  test("SettingsScreen caps rendered hermes unverifiedScopes to 3 and summarizes total from unverifiedScopeCount", async () => {
    const { SettingsScreen, formatUnverifiedScopesHint } = await import("./settingsScreen");
    setUseOutlineSettingsOverride(() => ({
      status: "ready",
      revision: "rev-1",
      values: { followVisibleSession: true, openPreviewOnRowClick: false, deepJumpTimeLimitSeconds: 10 },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    }));

    const fiftyScopes = Array.from(
      { length: 50 },
      (_, i) => `hermes:atlas:2026-${String(i + 1).padStart(3, "0")}:unknown`,
    );

    // Server-capped 20 items with total unverifiedScopeCount=50 must report 47 remaining, not 17.
    currentToggleData = {
      ok: true,
      omp: { installed: true, enabled: true, statusText: "Active" },
      hermes: {
        installed: true,
        enabled: true,
        profileCount: 1,
        statusText: "1 profile (enabled).",
        unverifiedScopes: fiftyScopes.slice(0, 20),
        unverifiedScopeCount: 50,
      },
    };
    const cappedText = collectText(expandTree(SettingsScreen({ theme: TEST_THEME }))).join("\n");
    expect(cappedText).toContain(
      "Unverified scopes: hermes:atlas:2026-001:unknown, hermes:atlas:2026-002:unknown, hermes:atlas:2026-003:unknown, and 47 more unverified scope(s).",
    );
    expect(cappedText).not.toContain("hermes:atlas:2026-004:unknown");
    expect(cappedText).not.toContain("hermes:atlas:2026-020:unknown");

    // Raw 50-element fallback without unverifiedScopeCount still caps display at 3 and computes 47 more.
    currentToggleData = {
      ok: true,
      omp: { installed: true, enabled: true, statusText: "Active" },
      hermes: {
        installed: true,
        enabled: true,
        profileCount: 1,
        statusText: "1 profile (enabled).",
        unverifiedScopes: fiftyScopes,
      },
    };
    const fallbackText = collectText(expandTree(SettingsScreen({ theme: TEST_THEME }))).join("\n");
    expect(fallbackText).toContain(
      "Unverified scopes: hermes:atlas:2026-001:unknown, hermes:atlas:2026-002:unknown, hermes:atlas:2026-003:unknown, and 47 more unverified scope(s).",
    );
    expect(fallbackText).not.toContain("hermes:atlas:2026-004:unknown");
    expect(fallbackText).not.toContain("hermes:atlas:2026-050:unknown");

    // Boundary and count-only formatting cases.
    expect(formatUnverifiedScopesHint(fiftyScopes.slice(0, 3), 3)).toBe(
      "Unverified scopes: hermes:atlas:2026-001:unknown, hermes:atlas:2026-002:unknown, hermes:atlas:2026-003:unknown.",
    );
    expect(formatUnverifiedScopesHint(fiftyScopes.slice(0, 4), 4)).toBe(
      "Unverified scopes: hermes:atlas:2026-001:unknown, hermes:atlas:2026-002:unknown, hermes:atlas:2026-003:unknown, and 1 more unverified scope(s).",
    );
    expect(formatUnverifiedScopesHint([], 5)).toBe("Unverified scopes: 5 unverified scope(s).");
    expect(formatUnverifiedScopesHint([], 0)).toBeNull();
  });

  test("SettingsScreen surfaces outline errors on all outline controls and offers reload on settings error", async () => {
    const { SettingsScreen } = await import("./settingsScreen");

    // saveError while ready: the Outline switches and deep-jump select carry the error.
    setUseOutlineSettingsOverride(() => ({
      status: "ready",
      revision: "rev-1",
      values: { followVisibleSession: true, openPreviewOnRowClick: false, deepJumpTimeLimitSeconds: 10 },
      saving: false,
      saveError: "save_failed",
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    }));
    const saveErrTree = expandTree(SettingsScreen({ theme: TEST_THEME }));
    const saveErrSwitches = findAll(
      saveErrTree,
      (el) => el.type === "Switch" && (el.props?.accessibilityLabel === "Follow visible session" || el.props?.accessibilityLabel === "Open preview on row click"),
    );
    expect(saveErrSwitches).toHaveLength(2);
    // FallbackSwitch/Select render the error as text (the inner Switch only takes
    // value/disabled): the error must appear once per Outline control.
    const saveErrOccurrences = collectText(saveErrTree).join("\n").split("save_failed").length - 1;
    expect(saveErrOccurrences).toBe(3);

    // settings.status === "error": all Outline controls surface the host error
    // and a Reload settings action recovers through settings.reload().
    let reloadCalls = 0;
    setUseOutlineSettingsOverride(() => ({
      status: "error",
      error: "host_settings_down",
      saving: false,
      saveError: "host_settings_down",
      save: async () => false,
      reset: async () => false,
      reload: async () => {
        reloadCalls++;
      },
    }));
    const errTree = expandTree(SettingsScreen({ theme: TEST_THEME }));
    const errSwitches = findAll(
      errTree,
      (el) => el.type === "Switch" && (el.props?.accessibilityLabel === "Follow visible session" || el.props?.accessibilityLabel === "Open preview on row click"),
    );
    expect(errSwitches).toHaveLength(2);
    for (const sw of errSwitches) {
      expect(sw.props.disabled).toBe(true);
    }
    // The host error renders once per Outline control plus once on the reload action.
    const errOccurrences = collectText(errTree).join("\n").split("host_settings_down").length - 1;
    expect(errOccurrences).toBe(4);
    const reloadButtons = findAll(
      errTree,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Reload settings",
    );
    expect(reloadButtons).toHaveLength(1);
    expect(collectText(errTree).join("\n")).toContain("host_settings_down");
    reloadButtons[0].props.onPress();
    // The reload spy increments synchronously inside the async stub, so no
    // timer flush is needed to observe the call.
    expect(reloadCalls).toBe(1);
  });

  test("useOutlineSettings reports an unsupported host API as an explicit error, never silent ready", () => {
    // The real client module exposes no useSettings (older hosts predate the
    // settings API), so the hook must surface an explicit error state.
    const state = useOutlineSettings();
    expect(state.status).toBe("error");
    if (state.status !== "error") throw new Error("expected error state");
    expect(state.error).toBe("outline_settings_unsupported");
    expect(state.saveError).toBe("outline_settings_unsupported");
    expect(resolveOutlineSettingsValues(state)).toEqual(DEFAULT_OUTLINE_SETTINGS);
    // No-op saves must report failure instead of pretending success.
    return state.save(DEFAULT_OUTLINE_SETTINGS, "rev").then((ok) => {
      expect(ok).toBe(false);
    });
  });

  test("outlineSettingsFromHostHook surfaces throwing hooks instead of fabricated defaults", () => {
    const throwing = outlineSettingsFromHostHook(() => {
      throw new Error("host_boom");
    });
    expect(throwing.status).toBe("error");
    if (throwing.status !== "error") throw new Error("expected error state");
    expect(throwing.error).toBe("host_boom");

    const missing = outlineSettingsFromHostHook(() => undefined);
    expect(missing.status).toBe("error");
    if (missing.status !== "error") throw new Error("expected error state");
    expect(missing.error).toBe("outline_settings_unsupported");

    const readyValues = { followVisibleSession: false, openPreviewOnRowClick: true, deepJumpTimeLimitSeconds: 10 };
    const ready = outlineSettingsFromHostHook(() => () => ({
      status: "ready",
      revision: "rev-9",
      values: readyValues,
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    }));
    expect(ready).toMatchObject({ status: "ready", revision: "rev-9", values: readyValues });
    expect(resolveOutlineSettingsValues(ready)).toEqual(readyValues);
  });
});
