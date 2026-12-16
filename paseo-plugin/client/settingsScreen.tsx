import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import {
  Loading as UiLoading,
  ScrollView as UiScrollView,
  SettingsAction as UiSettingsAction,
  SettingsCard as UiSettingsCard,
  SettingsSection as UiSettingsSection,
  SettingsSelect as UiSettingsSelect,
  SettingsSwitch as UiSettingsSwitch,
  type SettingsActionProps,
  type SettingsSectionProps,
  type SettingsSelectProps,
  type SettingsSwitchProps,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Pressable, ScrollView as RnScrollView, Switch, Text, View } from "react-native";
import { DEFAULT_OUTLINE_SETTINGS, type OutlineSettingsValues } from "../shared/outlineSettings";
import {
  clientDiagnosticsRpc,
  getAdapterTogglesRpc,
  setAdapterToggleRpc,
  type AdapterTogglesResult,
  type ClientJumpDiagnostic,
} from "../shared/sessionNav";
import {
  resolveOutlineSettingsValues,
  useOutlineSettings,
  type OutlineSettingsState,
} from "./outlineSettingsHook";

const ScrollView = UiScrollView ?? RnScrollView;

function FallbackSection({ title, children }: SettingsSectionProps) {
  return (
    <View style={{ marginBottom: 20, gap: 8 }}>
      <Text style={{ fontSize: 13, fontWeight: "700" }}>{title}</Text>
      {children}
    </View>
  );
}

function FallbackCard({ children }: { children: ReactNode }) {
  return <View style={{ gap: 10 }}>{children}</View>;
}

function FallbackSwitch({ label, hint, error, value, onValueChange, disabled }: SettingsSwitchProps) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
      <View style={{ flex: 1 }}>
        <Text>{label}</Text>
        {hint ? <Text>{hint}</Text> : null}
        {error ? <Text>{error}</Text> : null}
      </View>
      <Switch value={value} onValueChange={onValueChange} disabled={disabled} accessibilityLabel={label} />
    </View>
  );
}

function FallbackSelect<Value extends string>({
  label,
  hint,
  error,
  value,
  options,
  onValueChange,
  disabled,
}: SettingsSelectProps<Value>) {
  return (
    <View style={{ gap: 6 }}>
      <View>
        <Text>{label}</Text>
        {hint ? <Text>{hint}</Text> : null}
        {error ? <Text>{error}</Text> : null}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {options.map((option) => (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityLabel={`${label}: ${option.label}`}
            disabled={disabled}
            onPress={() => onValueChange(option.value)}
          >
            <Text style={{ fontWeight: option.value === value ? "700" : "400" }}>{option.label}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

function FallbackAction({ label, hint, error, actionLabel, onPress, disabled }: SettingsActionProps) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
      <View style={{ flex: 1 }}>
        <Text>{label}</Text>
        {hint ? <Text>{hint}</Text> : null}
        {error ? <Text>{error}</Text> : null}
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={actionLabel} disabled={disabled} onPress={onPress}>
        <Text>{actionLabel}</Text>
      </Pressable>
    </View>
  );
}

function FallbackLoading() {
  return <Text>Loading settings…</Text>;
}

const SettingsSection = UiSettingsSection ?? FallbackSection;
const SettingsCard = UiSettingsCard ?? FallbackCard;
const SettingsSwitch = UiSettingsSwitch ?? FallbackSwitch;
const SettingsSelect = UiSettingsSelect ?? FallbackSelect;
const SettingsAction = UiSettingsAction ?? FallbackAction;
const Loading = UiLoading ?? FallbackLoading;

const DEEP_JUMP_TIME_LIMIT_OPTIONS = [
  { label: "5 seconds", value: "5" },
  { label: "10 seconds", value: "10" },
  { label: "20 seconds", value: "20" },
  { label: "30 seconds", value: "30" },
] as const;

const OMP_HINT =
  "Manage tool results and cleanup hints in OMP sessions. Turning off stops new compaction while keeping existing hidden items protected.";
const HERMES_BASE_HINT =
  "Manage tool results and cleanup hints across Hermes profiles.";

export const MAX_DISPLAYED_UNVERIFIED_SCOPES = 3;

/** Format a capped summary of unverified Hermes scopes using the server total when provided. */
export function formatUnverifiedScopesHint(
  unverifiedScopes?: readonly string[],
  unverifiedScopeCount?: number,
): string | null {
  const scopes = unverifiedScopes ?? [];
  const totalCount = Math.max(unverifiedScopeCount ?? scopes.length, scopes.length);
  if (totalCount === 0) {
    return null;
  }
  const shown = scopes.slice(0, MAX_DISPLAYED_UNVERIFIED_SCOPES);
  if (shown.length === 0) {
    return `Unverified scopes: ${totalCount} unverified scope(s).`;
  }
  const remaining = totalCount - shown.length;
  if (remaining <= 0) {
    return `Unverified scopes: ${shown.join(", ")}.`;
  }
  const separator = shown.length === 1 ? " " : ", ";
  return `Unverified scopes: ${shown.join(", ")}${separator}and ${remaining} more unverified scope(s).`;
}

type AdapterToggles = AdapterTogglesResult;
type OmpToggleState = AdapterTogglesResult["omp"];
type HermesToggleState = AdapterTogglesResult["hermes"];

function adapterToggleStates(toggles: AdapterToggles | undefined): {
  omp: OmpToggleState;
  hermes: HermesToggleState;
} {
  return {
    omp: toggles?.omp ?? { installed: true, enabled: true },
    hermes: toggles?.hermes ?? { installed: false, enabled: false, profileCount: 0 },
  };
}

function hermesStateIsUnknown(hermes: HermesToggleState): boolean {
  return Boolean(
    hermes.stateUnknown ||
      (hermes.error && hermes.canDisable === false && !hermes.partialUpdate && !hermes.rolledBack),
  );
}

function resolveTogglesStatus(input: {
  loadError: string | null;
  isPending: boolean;
  hasToggles: boolean;
  missing: boolean;
}): { unavailable: boolean; message: string | null } {
  return {
    unavailable: Boolean(input.loadError) || input.missing,
    message:
      input.loadError ??
      (input.isPending && !input.hasToggles ? "Loading adapter settings…" : null) ??
      (input.missing ? "Adapter settings unavailable." : null),
  };
}

function buildHermesHint(input: {
  hermes: HermesToggleState;
  hintAvailable: boolean;
  stateUnknown: boolean;
}): string {
  const { hermes, stateUnknown } = input;
  if (!input.hintAvailable) return HERMES_BASE_HINT;
  const parts: string[] = [HERMES_BASE_HINT];
  if (!hermes.installed) {
    parts.push("Not installed on this host.");
    return parts.join(" ");
  }
  if (hermes.statusText) {
    parts.push(hermes.statusText);
  } else {
    parts.push(
      `(${hermes.profileCount} ${hermes.profileCount === 1 ? "profile" : "profiles"}${hermes.mixed ? ", mixed state" : ""})`,
    );
  }
  if (stateUnknown && !hermes.statusText?.toLowerCase().includes("unknown")) {
    parts.push("State unknown — resolve the configuration error before toggling.");
  }
  if (hermes.profiles && hermes.profiles.length > 0 && (hermes.mixed || hermes.partialUpdate)) {
    parts.push(
      `Profiles: ${hermes.profiles.map((p) => `${p.profile}=${p.enabled ? "on" : "off"}`).join(", ")}.`,
    );
  }
  const unverifiedScopesHint = formatUnverifiedScopesHint(
    hermes.unverifiedScopes,
    hermes.unverifiedScopeCount,
  );
  if (unverifiedScopesHint) parts.push(unverifiedScopesHint);
  if (hermes.partialUpdate && hermes.rollbackFailedFiles && hermes.rollbackFailedFiles.length > 0) {
    parts.push(`Partial update: rollback failed for ${hermes.rollbackFailedFiles.join(", ")}.`);
  } else if (hermes.rolledBack && hermes.rolledBackFiles && hermes.rolledBackFiles.length > 0) {
    parts.push(`Rolled back ${hermes.rolledBackFiles.length} config file(s).`);
  }
  if (
    hermes.warning &&
    (stateUnknown || !hermes.protectionVerified || hermes.mixed || hermes.partialUpdate)
  ) {
    parts.push(hermes.warning);
  }
  // Remediation is actionable on its own: a warning must never hide it,
  // even for non-mixed/partial states.
  if (hermes.remediation) parts.push(hermes.remediation);
  return parts.join(" ");
}

function resolveToggleError(input: {
  queryError: unknown;
  mutationError: unknown;
  toggles: AdapterToggles | undefined;
  mutationData: AdapterToggles | undefined;
}): string | null {
  if (input.queryError instanceof Error) return input.queryError.message;
  if (input.mutationError instanceof Error) return input.mutationError.message;
  if (input.toggles && !input.toggles.ok) return input.toggles.error ?? null;
  if (input.mutationData && !input.mutationData.ok) return input.mutationData.error ?? null;
  return null;
}

function resolveHermesError(input: {
  hermes: HermesToggleState;
  mutationData: AdapterToggles | undefined;
  mutationAdapter: "omp" | "hermes" | undefined;
  toggleError: string | null;
}): string | null {
  return (
    input.hermes.error ??
    (input.mutationData && !input.mutationData.ok && input.mutationAdapter === "hermes"
      ? input.mutationData.hermes?.error ?? input.mutationData.error ?? null
      : input.mutationAdapter === "hermes"
        ? input.toggleError
        : null)
  );
}

function outlineSettingsModified(values: OutlineSettingsValues): boolean {
  return (
    values.followVisibleSession !== DEFAULT_OUTLINE_SETTINGS.followVisibleSession ||
    values.openPreviewOnRowClick !== DEFAULT_OUTLINE_SETTINGS.openPreviewOnRowClick ||
    values.deepJumpTimeLimitSeconds !== DEFAULT_OUTLINE_SETTINGS.deepJumpTimeLimitSeconds
  );
}

function outlineSettingsError(settings: OutlineSettingsState): string | null {
  return settings.status === "error" || settings.status === "invalid"
    ? settings.error
    : settings.saveError;
}

function diagnosticsStatusMessage(input: {
  error: unknown;
  isPending: boolean;
  entries: readonly unknown[];
}): string | null {
  if (input.error instanceof Error) return input.error.message;
  if (input.isPending) return "Loading diagnostics…";
  if (input.entries.length === 0) return "No jump diagnostics recorded.";
  return null;
}

function useAdapterToggleSettings() {
  const queryClient = useQueryClient();
  const getTogglesRpc = useRpc(getAdapterTogglesRpc);
  const setToggleRpc = useRpc(setAdapterToggleRpc);

  const togglesQuery = useQuery({
    queryKey: ["session-nav", "adapter-toggles"],
    queryFn: async () => {
      const result = await getTogglesRpc({});
      if (!result.ok) throw new Error(result.error ?? "toggles_failed");
      return result;
    },
  });

  const toggleMutation = useMutation({
    mutationFn: (vars: { adapter: "omp" | "hermes"; enabled: boolean }) => setToggleRpc(vars),
    onSuccess: (data) => {
      if (data && typeof data === "object" && "omp" in data && "hermes" in data) {
        queryClient.setQueryData<AdapterTogglesResult>(["session-nav", "adapter-toggles"], data);
      } else {
        void queryClient.invalidateQueries({ queryKey: ["session-nav", "adapter-toggles"] });
      }
      void queryClient.invalidateQueries({ queryKey: ["session-nav", "scopes"] });
      void queryClient.invalidateQueries({ queryKey: ["session-nav", "list"] });
    },
  });

  return { togglesQuery, toggleMutation };
}

function useClientDiagnostics() {
  const getDiagnosticsRpc = useRpc(clientDiagnosticsRpc);
  return useQuery({
    queryKey: ["session-nav", "client-diagnostics"],
    queryFn: async () => {
      const result = await getDiagnosticsRpc({ limit: 5 });
      if (!result.ok) throw new Error(result.error ?? "diagnostics_failed");
      return result;
    },
  });
}

function AgentIntegrationSection({
  theme,
  togglesStatusMessage,
  togglesUnavailable,
  togglesPending,
  mutationPending,
  omp,
  hermes,
  hermesHint,
  hermesStateUnknown,
  ompError,
  hermesError,
  onToggle,
}: {
  theme: PluginSurfaceProps["theme"];
  togglesStatusMessage: string | null;
  togglesUnavailable: boolean;
  togglesPending: boolean;
  mutationPending: boolean;
  omp: OmpToggleState;
  hermes: HermesToggleState;
  hermesHint: string;
  hermesStateUnknown: boolean;
  ompError: string | null;
  hermesError: string | null;
  onToggle: (adapter: "omp" | "hermes", enabled: boolean) => void;
}) {
  return (
    <SettingsSection title="Agent Integration">
      <SettingsCard>
        {togglesStatusMessage ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>{togglesStatusMessage}</Text>
        ) : null}
        <SettingsSwitch
          label="OMP"
          hint={omp.error ? `${OMP_HINT} (${omp.error})` : omp.statusText ? `${OMP_HINT} (${omp.statusText})` : OMP_HINT}
          value={togglesUnavailable ? false : omp.enabled}
          disabled={togglesPending || togglesUnavailable || !omp.installed || mutationPending}
          error={togglesStatusMessage ?? omp.error ?? (ompError ? ompError : null)}
          onValueChange={(enabled) => onToggle("omp", enabled)}
        />
        <SettingsSwitch
          label="Hermes"
          hint={hermesHint}
          value={togglesUnavailable ? false : hermesStateUnknown ? false : hermes.enabled}
          disabled={togglesPending || togglesUnavailable || !hermes.installed || mutationPending || hermesStateUnknown}
          error={togglesStatusMessage ?? hermesError}
          onValueChange={(enabled) => onToggle("hermes", enabled)}
        />
        {hermes.installed && (hermes.mixed || hermes.partialUpdate) ? (
          <SettingsAction
            label="Reconcile Hermes profiles"
            hint={
              hermes.rollbackFailedFiles?.length
                ? `Rollback failed for ${hermes.rollbackFailedFiles.join(", ")}. Enable all profiles to align Hermes config.yaml files and SQLite state.`
                : "Align all Hermes profile config.yaml files and SQLite adapter_control to enabled."
            }
            actionLabel="Enable all profiles"
            disabled={togglesPending || togglesUnavailable || mutationPending}
            onPress={() => onToggle("hermes", true)}
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function OutlineSection({
  settings,
  values,
  isModified,
  outlineError,
}: {
  settings: OutlineSettingsState;
  values: OutlineSettingsValues;
  isModified: boolean;
  outlineError: string | null;
}) {
  return (
    <SettingsSection title="Outline">
      <SettingsCard>
        <SettingsSwitch
          label="Follow visible session"
          hint="Automatically follow whichever session is active in the workspace."
          value={values.followVisibleSession}
          disabled={settings.status !== "ready" || settings.saving}
          error={outlineError}
          onValueChange={(followVisibleSession) => {
            if (settings.status === "ready") {
              void settings.save({ ...values, followVisibleSession }, settings.revision);
            }
          }}
        />
        <SettingsSwitch
          label="Open preview on row click"
          hint="Also open the bottom raw-content preview drawer when clicking an outline row."
          value={values.openPreviewOnRowClick}
          disabled={settings.status !== "ready" || settings.saving}
          error={outlineError}
          onValueChange={(openPreviewOnRowClick) => {
            if (settings.status === "ready") {
              void settings.save({ ...values, openPreviewOnRowClick }, settings.revision);
            }
          }}
        />
        <SettingsSelect
          label="Deep jump time limit"
          hint="Stop loading older history after this long during a row jump. Larger values wait longer but cannot reach rows hidden inside collapsed host summaries."
          value={String(values.deepJumpTimeLimitSeconds)}
          options={DEEP_JUMP_TIME_LIMIT_OPTIONS}
          disabled={settings.status !== "ready" || settings.saving}
          error={outlineError}
          onValueChange={(value) => {
            if (settings.status === "ready") {
              void settings.save(
                { ...values, deepJumpTimeLimitSeconds: Number(value) },
                settings.revision,
              );
            }
          }}
        />
        {settings.status === "error" ? (
          <SettingsAction
            label="Outline settings unavailable"
            hint={settings.error}
            actionLabel="Reload settings"
            disabled={settings.saving}
            onPress={() => {
              void settings.reload();
            }}
          />
        ) : null}
        {isModified || settings.status === "invalid" ? (
          <SettingsAction
            label="Reset to defaults"
            hint="Restore default outline settings."
            actionLabel="Reset to defaults"
            disabled={(settings.status !== "ready" && settings.status !== "invalid") || settings.saving}
            onPress={() => {
              void settings.reset();
            }}
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function DiagnosticsSection({
  theme,
  message,
  entries,
}: {
  theme: PluginSurfaceProps["theme"];
  message: string | null;
  entries: readonly ClientJumpDiagnostic[];
}) {
  const visibleDiagnostics = entries.slice(-5).reverse();
  return (
    <SettingsSection title="Diagnostics">
      <SettingsCard>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          Jump diagnostic entries are structural only: counts, positions, booleans, timing fields and outcome/cutoff reasons — never message text, needles, ids, or scopes. The durable bounded copy is seek-diagnostics.jsonl in the session-navigation data directory.
        </Text>
        {message ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{message}</Text>
        ) : null}
        {visibleDiagnostics.map((entry, index) => (
          <Text
            key={`${entry.ts}-${index}`}
            style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}
          >
            {JSON.stringify(entry)}
          </Text>
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useOutlineSettings();
  const { togglesQuery, toggleMutation } = useAdapterToggleSettings();
  const diagnosticsQuery = useClientDiagnostics();

  if (settings.status === "loading" && togglesQuery.isPending) {
    return <Loading />;
  }

  const values = resolveOutlineSettingsValues(settings);
  const toggles = togglesQuery.data;
  const { omp, hermes } = adapterToggleStates(toggles);
  // Worker/DB failures must surface instead of rendering fabricated healthy
  // defaults: while the fetch is pending or failed there is no verified state.
  const togglesLoadError = togglesQuery.error instanceof Error ? togglesQuery.error.message : null;
  const togglesMissing = !togglesQuery.isPending && !toggles;
  const togglesStatus = resolveTogglesStatus({
    loadError: togglesLoadError,
    isPending: togglesQuery.isPending,
    hasToggles: Boolean(toggles),
    missing: togglesMissing,
  });
  const hermesStateUnknown = hermesStateIsUnknown(hermes);
  const hermesHint = buildHermesHint({
    hermes,
    hintAvailable: Boolean(toggles) || !togglesQuery.isPending,
    stateUnknown: hermesStateUnknown,
  });
  const toggleError = resolveToggleError({
    queryError: togglesQuery.error,
    mutationError: toggleMutation.error,
    toggles,
    mutationData: toggleMutation.data,
  });
  const hermesError = resolveHermesError({
    hermes,
    mutationData: toggleMutation.data,
    mutationAdapter: toggleMutation.variables?.adapter,
    toggleError,
  });
  const isModified = outlineSettingsModified(values);
  const outlineError = outlineSettingsError(settings);
  const diagnosticsEntries = diagnosticsQuery.data?.entries ?? [];
  const diagnosticsMessage = diagnosticsStatusMessage({
    error: diagnosticsQuery.error,
    isPending: diagnosticsQuery.isPending,
    entries: diagnosticsEntries,
  });

  const onToggle = (adapter: "omp" | "hermes", enabled: boolean) =>
    toggleMutation.mutate({ adapter, enabled });

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 16 }}
    >
      <AgentIntegrationSection
        theme={theme}
        togglesStatusMessage={togglesStatus.message}
        togglesUnavailable={togglesStatus.unavailable}
        togglesPending={togglesQuery.isPending}
        mutationPending={toggleMutation.isPending}
        omp={omp}
        hermes={hermes}
        hermesHint={hermesHint}
        hermesStateUnknown={hermesStateUnknown}
        ompError={toggleMutation.variables?.adapter === "omp" ? toggleError : null}
        hermesError={hermesError}
        onToggle={onToggle}
      />
      <OutlineSection
        settings={settings}
        values={values}
        isModified={isModified}
        outlineError={outlineError}
      />
      <DiagnosticsSection
        theme={theme}
        message={diagnosticsMessage}
        entries={diagnosticsEntries}
      />
    </ScrollView>
  );
}
