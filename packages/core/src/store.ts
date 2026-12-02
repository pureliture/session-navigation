import { EngineError, safeNumber, type Driver, type Row, type Value } from "./driver.ts";
import { adapterProtocol, engineProtocol, schema, schemaVersion } from "./schema.ts";
import {
  bytes,
  canonical,
  invocationDigest,
  itemId,
  parseCanonicalJson,
  scopeAliases,
  scopeKey,
  sha256,
  type Item,
  type Json,
  type RecordInput,
  type Result,
  type ScopeLike,
} from "./model.ts";
export const walSupported = (version: string): boolean => {
  const versionParts = version.split(".").map(Number);
  const minimumWalVersion = [3, 51, 3];
  for (let index = 0; index < 3; index++) {
    if (versionParts[index] > minimumWalVersion[index]) {
      return true;
    }
    if (versionParts[index] < minimumWalVersion[index]) {
      return ["3.44.6", "3.50.7"].includes(version);
    }
  }
  return true;
};
function decodeItem(row: Row): Item {
  const { scope_key: _scope, ...columns } = row;
  return {
    ...columns,
    result_position: safeNumber(row.result_position),
    version: safeNumber(row.version),
    excerpt_lines: JSON.parse(String(row.excerpt_lines)),
    invocation_snapshot:
      row.invocation_snapshot === null ? null : parseCanonicalJson(String(row.invocation_snapshot)),
    context_hint: row.context_hint === null ? null : parseCanonicalJson(String(row.context_hint)),
    invocation_options_omitted: !!row.invocation_options_omitted,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  } as unknown as Item;
}
export interface Registration {
  parent_scope?: string | null;
  tool_call_id?: string | null;
  subagent_id?: string | null;
  adapter_id: string;
  adapter_protocol: number;
  capabilities: {
    hide: boolean;
    summarize: boolean;
    unhide: boolean;
    protection_only?: boolean;
    bundle_fingerprint?: string;
  };
  enabled: boolean;
  instance_id: string;
  last_seen: number;
  scope_key?: string;
}
export interface AdapterControl {
  adapter_id: string;
  enabled: boolean;
  revision: number;
  updated_at: number;
}
export interface HiddenProjectionItem {
  item_id: string;
  compacted: string;
  compaction_source: string;
  version: number;
}
export interface ScopeSummaryStats {
  scopeKeys: string[];
  itemCounts: Map<string, { itemCount: number; hiddenItemCount: number }>;
  hiddenMessageCounts: Map<string, number>;
  registrations: Map<string, Registration>;
  controls: Map<string, AdapterControl>;
}
// B1.3: internal bookkeeping flag stored inside adapter_sessions.capabilities
// JSON. Marks rows whose enabled=false was written by setAdapterControl(false)
// so a later setAdapterControl(true) resurrects only those rows — never rows
// disabled for their own reasons (e.g. unsupported api_mode registers with
// enabled=false). Stripped from registration() output; never a capability.
// Writers on both sides of the shared DB must preserve it: register() carries
// it per the rules below, linkChildren() copies it, and control toggles own
// it. (Python adapter_registry.py mirrors this contract.)
const CONTROL_DISABLED_MARKER = "control_disabled";
export class Store {
  readonly sqliteVersion: string;
  readonly driver: Driver;
  readonly clock: () => number;

  constructor(driver: Driver, clock = () => Date.now() / 1000) {
    this.driver = driver;
    this.clock = clock;
    try {
      driver.exec("PRAGMA busy_timeout=5000");
      this.checkProtocol();
      this.sqliteVersion = String(driver.get("SELECT sqlite_version() AS version")!.version);
      const mode = this.configureJournalMode();
      driver.exec(`PRAGMA synchronous=${mode === "wal" ? "NORMAL" : "FULL"}`);
      const meta = this.meta();
      if (
        meta.schema_version !== schemaVersion ||
        meta.engine_protocol_version !== String(engineProtocol) ||
        ![
          "meta",
          "items",
          "identities",
          "units",
          "calls",
          "adapter_sessions",
          "adapter_targets",
          "adapter_control",
        ].every((name) =>
          driver.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [name]),
        )
      ) {
        this.transaction(() => {
          for (const sql of schema) {
            driver.exec(sql);
          }
          for (const [key, value] of [
            ["schema_version", schemaVersion],
            ["engine_protocol_version", String(engineProtocol)],
          ]) {
            driver.run(
              "INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
              [key, value],
            );
          }
        });
      }
    } catch (error) {
      driver.close();
      throw error;
    }
  }

  private configureJournalMode(): string {
    try {
      this.driver.get("PRAGMA journal_mode=DELETE");
    } catch {
      // Python also permits a retained WAL only after verifying the runtime gate.
      return this.verifyJournalMode();
    }
    return this.verifyJournalMode();
  }

  private verifyJournalMode(): string {
    const mode = String(this.driver.get("PRAGMA journal_mode")!.journal_mode);
    if (mode === "wal" && !walSupported(this.sqliteVersion)) {
      throw new EngineError("unsafe_journal_mode");
    }
    if (!["delete", "wal", "memory"].includes(mode)) {
      throw new EngineError("db_error", "Unverified journal mode");
    }
    return mode;
  }

  private meta(): {
    [key: string]: string;
  } {
    return this.driver.get("SELECT name FROM sqlite_master WHERE name='meta'")
      ? Object.fromEntries(
          this.driver
            .all("SELECT key,value FROM meta")
            .map((row) => [String(row.key), String(row.value)]),
        )
      : {};
  }

  checkProtocol(): void {
    const metadata = this.meta();
    if (
      (metadata.engine_protocol_version !== undefined &&
        metadata.engine_protocol_version !== String(engineProtocol)) ||
      (metadata.schema_version !== undefined && !["1", "2", "3"].includes(metadata.schema_version))
    ) {
      throw new EngineError("engine_protocol_incompatible");
    }
  }

  private checkWrite(): void {
    this.checkProtocol();
    if (
      String(this.driver.get("PRAGMA journal_mode")!.journal_mode) === "wal" &&
      !walSupported(this.sqliteVersion)
    ) {
      throw new EngineError("unsafe_journal_mode");
    }
  }

  transaction<T>(operation: () => T): T {
    this.checkWrite();
    this.driver.exec("BEGIN IMMEDIATE");
    try {
      this.checkWrite();
      const result = operation();
      this.driver.exec("COMMIT");
      return result;
    } catch (error) {
      this.driver.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.driver.close();
  }

  get(scope: ScopeLike, id: string): Item | undefined {
    const row = this.driver.get("SELECT * FROM items WHERE scope_key=? AND item_id=?", [
      scopeKey(scope),
      id,
    ]);
    return row ? decodeItem(row) : undefined;
  }

  items(scope: ScopeLike): Item[] {
    return this.driver
      .all("SELECT * FROM items WHERE scope_key=? ORDER BY created_at,item_id", [scopeKey(scope)])
      .map(decodeItem);
  }

  hasHiddenItems(scope: ScopeLike): boolean {
    return Boolean(
      this.driver.get(
        "SELECT 1 FROM items WHERE scope_key=? AND visibility='hidden' LIMIT 1",
        [scopeKey(scope)],
      ),
    );
  }

  itemVisibilityMap(scope: ScopeLike): Map<string, string> {
    const out = new Map<string, string>();
    for (const row of this.driver.all(
      "SELECT item_id, visibility FROM items WHERE scope_key=?",
      [scopeKey(scope)],
    )) {
      out.set(String(row.item_id), String(row.visibility));
    }
    return out;
  }

  hiddenItemsForProjection(scope: ScopeLike): Map<string, HiddenProjectionItem> {
    const out = new Map<string, HiddenProjectionItem>();
    for (const row of this.driver.all(
      "SELECT item_id, compacted, compaction_source, version FROM items WHERE scope_key=? AND visibility='hidden'",
      [scopeKey(scope)],
    )) {
      out.set(String(row.item_id), {
        item_id: String(row.item_id),
        compacted: String(row.compacted ?? ""),
        compaction_source: String(row.compaction_source ?? "rule"),
        version: safeNumber(row.version),
      });
    }
    return out;
  }

  identitiesForScope(scope: ScopeLike): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const row of this.driver.all(
      "SELECT tool_call_id, content_sha256, result_position, invocation_digest FROM identities WHERE scope_key=?",
      [scopeKey(scope)],
    )) {
      const key = `${String(row.tool_call_id ?? "")}\0${String(row.content_sha256 ?? "")}\0${safeNumber(row.result_position)}`;
      let digests = out.get(key);
      if (!digests) {
        digests = new Set<string>();
        out.set(key, digests);
      }
      digests.add(String(row.invocation_digest ?? ""));
    }
    return out;
  }

  put(scope: ScopeLike, item: Item, expectedVersion?: number, createOnly = false): Result {
    return this.transaction(() => {
      const key = scopeKey(scope);
      const existing = this.get(scope, item.item_id);
      if (createOnly && existing) {
        return { ok: false, error: "version_conflict", item: existing };
      }
      if (expectedVersion !== undefined && (!existing || existing.version !== expectedVersion)) {
        return { ok: false, error: "version_conflict", item: existing };
      }
      const now = this.clock();
      const saved = {
        ...item,
        content_sha256: item.content_sha256 || sha256(item.original),
        created_at: existing?.created_at || item.created_at || now,
        updated_at: now,
      };
      const columns = [
        "tool_call_id",
        "result_position",
        "content_sha256",
        "invocation_digest",
        "original",
        "compacted",
        "excerpt_lines",
        "visibility",
        "version",
        "tool_name",
        "compaction_source",
        "invocation_snapshot",
        "context_hint",
        "invocation_options_omitted",
        "created_at",
        "updated_at",
      ] as const;
      const values = columns.map((column) =>
        column === "excerpt_lines" || column === "invocation_snapshot" || column === "context_hint"
          ? saved[column] === null
            ? null
            : canonical(saved[column] as Json)
          : column === "invocation_options_omitted"
            ? Number(saved[column])
            : saved[column],
      ) as Value[];
      const result = existing
        ? this.driver.run(
            `UPDATE items SET ${columns.map((column) => `${column}=?`).join(",")} WHERE scope_key=? AND item_id=? AND version=?`,
            [...values, key, item.item_id, existing.version],
          )
        : this.driver.run(
            `INSERT INTO items(scope_key,item_id,${columns.join(",")}) VALUES (${Array(18).fill("?").join(",")}) ON CONFLICT(scope_key,item_id) DO NOTHING`,
            [key, item.item_id, ...values],
          );
      if (result.changes !== 1) {
        return { ok: false, error: "version_conflict", item: this.get(scope, item.item_id) };
      }
      this.driver.run(
        `INSERT INTO
        identities
      VALUES
        (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope_key, tool_call_id, content_sha256, invocation_digest, result_position) DO UPDATE
      SET
        item_id = excluded.item_id,
        version = excluded.version,
        updated_at = excluded.updated_at`,
        [
          key,
          item.tool_call_id,
          saved.content_sha256,
          item.invocation_digest,
          item.result_position,
          item.item_id,
          item.version,
          now,
        ],
      );
      return { ok: true, item: saved };
    });
  }

  restore(scope: ScopeLike, id: string, expectedVersion?: number): Result {
    return this.transaction(() => {
      const item = this.get(scope, id);
      if (!item) {
        return { ok: false, error: "not_found" };
      }
      if (expectedVersion !== undefined && expectedVersion !== item.version) {
        return { ok: false, error: "version_conflict", item };
      }
      if (item.visibility === "visible") {
        return { ok: true, item };
      }
      const now = this.clock();
      const updateResult = this.driver.run(
        `UPDATE items
      SET
        visibility = 'visible',
        version = ?,
        updated_at = ?
      WHERE
        scope_key = ?
        AND item_id = ?
        AND version = ?`,
        [item.version + 1, now, scopeKey(scope), id, item.version],
      );
      return updateResult.changes === 1
        ? {
            ok: true,
            item: { ...item, visibility: "visible", version: item.version + 1, updated_at: now },
          }
        : { ok: false, error: "version_conflict", item };
    });
  }

  batch<T>(
    itemIdentities: string[],
    operation: (id: string) => T,
  ): {
    id: string;
    result: T | Result;
  }[] {
    return [...new Set(itemIdentities)].map((id) => {
      try {
        return { id, result: operation(id) };
      } catch (error) {
        if (error instanceof EngineError) {
          return { id, result: { ok: false, error: error.code } };
        }
        throw error;
      }
    });
  }

  private decodeRegistration(row: Row, resolvedScopeKey: string): Registration {
    const stored = JSON.parse(String(row.capabilities)) as Record<string, unknown>;
    const linkage = stored.linkage as Record<string, unknown> | undefined;
    // The control-disabled marker is store bookkeeping, not a capability.
    const { [CONTROL_DISABLED_MARKER]: _controlDisabled, ...capabilities } = stored;
    return {
      ...row,
      parent_scope: linkage?.parent_scope ?? null,
      tool_call_id: linkage?.tool_call_id ?? null,
      subagent_id: linkage?.subagent_id ?? null,
      scope_key: resolvedScopeKey,
      capabilities,
      enabled: !!row.enabled,
      adapter_protocol: safeNumber(row.adapter_protocol),
      last_seen: Number(row.last_seen),
    } as unknown as Registration;
  }

  registration(scope: ScopeLike): Registration | undefined {
    for (const key of scopeAliases(scopeKey(scope))) {
      const row = this.driver.get("SELECT * FROM adapter_sessions WHERE scope_key=?", [key]);
      if (row) return this.decodeRegistration(row, key);
    }
  }

  scopeSummaryStats(): ScopeSummaryStats {
    const scopeKeys = this.driver
      .all(
        "SELECT scope_key FROM adapter_sessions UNION SELECT scope_key FROM items UNION SELECT scope_key FROM units ORDER BY scope_key",
      )
      .map((row) => String(row.scope_key));
    const itemCounts = new Map<string, { itemCount: number; hiddenItemCount: number }>();
    for (const row of this.driver.all(
      "SELECT scope_key, COUNT(*) AS total, SUM(CASE WHEN visibility='hidden' THEN 1 ELSE 0 END) AS hidden FROM items GROUP BY scope_key",
    )) {
      itemCounts.set(String(row.scope_key), {
        itemCount: safeNumber(row.total),
        hiddenItemCount: safeNumber(row.hidden),
      });
    }
    const hiddenMessageCounts = new Map<string, number>();
    for (const row of this.driver.all(
      "SELECT scope_key, COUNT(*) AS hidden FROM units WHERE kind IN ('user', 'assistant') AND visibility='hidden' GROUP BY scope_key",
    )) {
      hiddenMessageCounts.set(String(row.scope_key), safeNumber(row.hidden));
    }
    const registrations = new Map<string, Registration>();
    for (const row of this.driver.all("SELECT * FROM adapter_sessions ORDER BY scope_key")) {
      const key = String(row.scope_key);
      registrations.set(key, this.decodeRegistration(row, key));
    }
    const controls = new Map<string, AdapterControl>();
    for (const row of this.driver.all("SELECT * FROM adapter_control")) {
      const adapterId = String(row.adapter_id);
      controls.set(adapterId, {
        adapter_id: adapterId,
        enabled: !!row.enabled,
        revision: safeNumber(row.revision),
        updated_at: Number(row.updated_at),
      });
    }
    return {
      scopeKeys,
      itemCounts,
      hiddenMessageCounts,
      registrations,
      controls,
    };
  }

  listScopes(parentScope?: string): Registration[] {
    return this.driver.all("SELECT scope_key FROM adapter_sessions ORDER BY scope_key")
      .map((row) => this.registration(String(row.scope_key))!)
      .filter((row) => parentScope === undefined || row.parent_scope === parentScope);
  }

  childScopes(parentScope: string): Registration[] {
    return this.listScopes(parentScope);
  }

  private rawCapabilities(scopeKeyValue: string): Record<string, any> {
    const row = this.driver.get("SELECT capabilities FROM adapter_sessions WHERE scope_key=?", [
      scopeKeyValue,
    ]);
    return row ? (JSON.parse(String(row.capabilities)) as Record<string, any>) : {};
  }

  linkChildren(parentScope: string, toolCallId: string, subagentIds: string[]): void {
    if (!toolCallId || subagentIds.some((id) => typeof id !== "string" || !id))
      throw new EngineError("invalid_adapter_registration");
    this.transaction(() => {
      const parent = this.registration(parentScope);
      if (!parent) throw new EngineError("adapter_not_detected");
      const caps = { ...parent.capabilities } as Record<string, any>;
      // registration() strips the control-disabled marker; carry it over so
      // linking never resurrects-or-orphans control-disabled rows (B1.3).
      if (this.rawCapabilities(parent.scope_key ?? parentScope)[CONTROL_DISABLED_MARKER] === true)
        caps[CONTROL_DISABLED_MARKER] = true;
      const pending = { ...caps.pending_children };
      for (const id of subagentIds) {
        const children = this.childScopes(parentScope).filter((row) => row.subagent_id === id);
        if (!children.length) pending[id] = toolCallId;
        for (const child of children) {
          const capabilities = { ...child.capabilities, linkage: {
            parent_scope: parentScope, subagent_id: id, tool_call_id: toolCallId,
          } };
          if (this.rawCapabilities(child.scope_key ?? "")[CONTROL_DISABLED_MARKER] === true)
            (capabilities as Record<string, any>)[CONTROL_DISABLED_MARKER] = true;
          this.driver.run("UPDATE adapter_sessions SET capabilities=? WHERE scope_key=?", [canonical(capabilities), child.scope_key!]);
        }
      }
      if (Object.keys(pending).length) caps.pending_children = pending;
      this.driver.run("UPDATE adapter_sessions SET capabilities=? WHERE scope_key=?", [canonical(caps), parentScope]);
    });
  }

  can(scope: ScopeLike, capability: "hide" | "summarize" | "unhide"): boolean {
    const registration = this.registration(scope);
    if (
      !registration ||
      !registration.enabled ||
      registration.adapter_protocol !== adapterProtocol ||
      registration.capabilities[capability] !== true
    ) {
      return false;
    }
    // B1.4: consult the control row on every check instead of trusting a
    // caller-side isAdapterEnabled() read; an absent row means enabled.
    return this.getAdapterControl(registration.adapter_id)?.enabled ?? true;
  }

  register(
    scope: ScopeLike,
    registration: Omit<Registration, "scope_key" | "last_seen">,
    now = this.clock(),
  ): boolean {
    const key = scopeKey(scope);
    const adapterRegistration = registration;
    // B1.1: ':' would create an unused control row shadowing real sessions
    // (e.g. "hermes:default" matching "hermes:default:*"); reject it here
    // instead of relying on the scope-prefix check below.
    if (
      typeof adapterRegistration.adapter_id !== "string" ||
      adapterRegistration.adapter_id.includes(":")
    ) {
      throw new EngineError("invalid_adapter_registration");
    }
    if (!adapterRegistration.instance_id || key.split(":")[0] !== adapterRegistration.adapter_id) {
      throw new EngineError("invalid_adapter_registration");
    }
    for (const field of ["parent_scope", "tool_call_id", "subagent_id"] as const) {
      const value = adapterRegistration[field];
      if (value != null && (typeof value !== "string" || !value || value.length > 1024))
        throw new EngineError("invalid_adapter_registration");
    }
    if (adapterRegistration.parent_scope === key ||
      (adapterRegistration.parent_scope && adapterRegistration.parent_scope.split(":").length !== 4))
      throw new EngineError("invalid_adapter_registration");
    const capabilitiesBase: { [key: string]: Json } = {
      hide: adapterRegistration.capabilities.hide === true,
      summarize: adapterRegistration.capabilities.summarize === true,
      unhide: adapterRegistration.capabilities.unhide === true,
    };
    if (adapterRegistration.capabilities.protection_only === true) {
      capabilitiesBase.protection_only = true;
    }
    const bundleFp = adapterRegistration.capabilities.bundle_fingerprint;
    // B1.6: length is UTF-16 code units (String.length), matching Python
    // adapter_registry._utf16_len. Real fingerprints are ASCII hex digests
    // where code points and code units coincide.
    if (typeof bundleFp === "string" && bundleFp && bundleFp.length <= 128) {
      capabilitiesBase.bundle_fingerprint = bundleFp;
    }
    return this.transaction(() => {
      // B1.4: re-read adapter_control inside the write transaction so a stale
      // caller-side isAdapterEnabled() cannot commit enabled=true after a
      // concurrent control-off (BEGIN IMMEDIATE serializes control writers).
      const controlRow = this.driver.get("SELECT enabled FROM adapter_control WHERE adapter_id=?", [
        adapterRegistration.adapter_id,
      ]);
      const controlOn = !controlRow || !!controlRow.enabled;
      const storedEnabled = Boolean(adapterRegistration.enabled) && controlOn;
      const previousRegistration = this.driver.get(
        "SELECT * FROM adapter_sessions WHERE scope_key=?",
        [key],
      );
      const priorCaps = previousRegistration ? JSON.parse(String(previousRegistration.capabilities)) : {};
      const prior = priorCaps.linkage;
      // B1.3: a disable while control is off keeps the existing marker (the
      // write mirrors control); a disable while control is on is self-caused
      // and clears it so a later control-on cannot resurrect the session.
      const nextMarker = !storedEnabled && !controlOn && priorCaps[CONTROL_DISABLED_MARKER] === true;
      const parent = adapterRegistration.parent_scope ?? prior?.parent_scope;
      const subagent = adapterRegistration.subagent_id ?? prior?.subagent_id ?? null;
      const parentRow = parent ? this.driver.get("SELECT capabilities FROM adapter_sessions WHERE scope_key=?", [parent]) : undefined;
      const parentCaps = parentRow ? JSON.parse(String(parentRow.capabilities)) : {};
      const pendingCall = subagent ? parentCaps.pending_children?.[subagent] : undefined;
      const capabilitiesJson = canonical({ ...capabilitiesBase,
        ...(priorCaps.pending_children ? { pending_children: priorCaps.pending_children } : {}),
        ...(nextMarker ? { [CONTROL_DISABLED_MARKER]: true } : {}),
        ...(parent ? { linkage: {
        parent_scope: parent,
        tool_call_id: adapterRegistration.tool_call_id ?? prior?.tool_call_id ?? pendingCall ?? null,
        subagent_id: subagent,
      } } : {}) });
      if (pendingCall) {
        delete parentCaps.pending_children[subagent!];
        if (!Object.keys(parentCaps.pending_children).length) delete parentCaps.pending_children;
        this.driver.run("UPDATE adapter_sessions SET capabilities=? WHERE scope_key=?", [canonical(parentCaps), parent]);
      }
      if (
        previousRegistration &&
        previousRegistration.adapter_id === adapterRegistration.adapter_id &&
        previousRegistration.adapter_protocol === adapterRegistration.adapter_protocol &&
        previousRegistration.capabilities === capabilitiesJson &&
        !!previousRegistration.enabled === storedEnabled &&
        previousRegistration.instance_id === adapterRegistration.instance_id &&
        now - Number(previousRegistration.last_seen) < 300
      ) {
        return false;
      }
      this.driver.run(
        `INSERT INTO
        adapter_sessions
      VALUES
        (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope_key) DO UPDATE
      SET
        adapter_id = excluded.adapter_id,
        adapter_protocol = excluded.adapter_protocol,
        capabilities = excluded.capabilities,
        enabled = excluded.enabled,
        instance_id = excluded.instance_id,
        last_seen = excluded.last_seen`,
        [
          key,
          adapterRegistration.adapter_id,
          adapterRegistration.adapter_protocol,
          capabilitiesJson,
          Number(storedEnabled),
          adapterRegistration.instance_id,
          now,
        ],
      );
      return true;
    });
  }

  publishTargets(
    scope: ScopeLike,
    targets: {
      record: RecordInput;
      omitted?: {
        [key: string]: Json;
      };
    }[],
  ): void {
    const key = scopeKey(scope);
    for (const { record: record, omitted = {} } of targets) {
      if (
        !record.call_id ||
        record.result_position < 0 ||
        !record.invocation.tool_name ||
        record.status !== "ok" ||
        sha256(record.content) !== record.content_sha256 ||
        invocationDigest(record.invocation, omitted) !== record.invocation_digest
      ) {
        throw new EngineError("invalid_target_identity");
      }
    }
    this.transaction(() => {
      const owner = this.driver.get("SELECT * FROM adapter_sessions WHERE scope_key=?", [key]);
      if (
        !owner ||
        !owner.enabled ||
        owner.adapter_protocol !== adapterProtocol ||
        JSON.parse(String(owner.capabilities)).hide !== true
      ) {
        throw new EngineError("adapter_unavailable");
      }
      // B1.4: couple the control check to the publishing transaction. The
      // owner row may carry a stale enabled=true committed before a
      // concurrent control-off; fail closed instead of publishing.
      const control = this.driver.get("SELECT enabled FROM adapter_control WHERE adapter_id=?", [
        String(owner.adapter_id),
      ]);
      if (control && !control.enabled) {
        throw new EngineError("adapter_disabled");
      }
      for (const { record: record, omitted = {} } of targets) {
        const invocationJson = canonical(record.invocation);
        if (bytes(record.content) + bytes(invocationJson) > 4 * 1024 * 1024) {
          continue;
        }
        const sequence = safeNumber(
          this.driver.get(
            "SELECT COALESCE(MAX(seq),0)+1 AS seq FROM adapter_targets WHERE scope_key=?",
            [key],
          )!.seq,
        );
        this.driver.run(
          `INSERT INTO
        adapter_targets
      VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope_key, item_id) DO NOTHING`,
          [
            key,
            itemId(
              key,
              record.call_id,
              record.content_sha256,
              record.invocation_digest,
              record.result_position,
            ),
            record.call_id,
            record.result_position,
            record.invocation_digest,
            invocationJson,
            record.content,
            record.content_sha256,
            String(record.invocation.tool_name),
            Number(Object.keys(omitted).length > 0),
            this.clock(),
            sequence,
          ],
        );
      }
      let size = 0;
      this.driver
        .all(
          `SELECT
        item_id,
        length(CAST(original AS BLOB)) + length(CAST(invocation_snapshot AS BLOB)) AS bytes
      FROM
        adapter_targets
      WHERE
        scope_key = ?
      ORDER BY
        seq DESC,
        item_id DESC`,
          [key],
        )
        .forEach((targetRow, index) => {
          size += safeNumber(targetRow.bytes);
          if (index >= 256 || size > 4 * 1024 * 1024) {
            this.driver.run("DELETE FROM adapter_targets WHERE scope_key=? AND item_id=?", [
              key,
              targetRow.item_id,
            ]);
          }
        });
    });
  }

  targets(scope: ScopeLike): Row[] {
    const owner = this.registration(scope);
    return owner
      ? this.driver.all("SELECT * FROM adapter_targets WHERE scope_key=? ORDER BY seq", [
          owner.scope_key!,
        ])
      : [];
  }

  ensureMessages(
    scope: ScopeLike,
    units: {
      unit_id: string;
      kind: string;
      content_sha256: string;
      char_count: number;
    }[],
  ): void {
    this.transaction(() => {
      for (const unit of units) {
        this.driver.run(
          `INSERT OR IGNORE INTO
        units (
          scope_key,
          unit_id,
          message_uid,
          kind,
          content_sha256,
          char_count,
          visibility,
          version,
          updated_at
        )
      VALUES
        (?, ?, ?, ?, ?, ?, 'visible', 1, ?)`,
          [
            scopeKey(scope),
            unit.unit_id,
            unit.unit_id,
            unit.kind,
            unit.content_sha256,
            unit.char_count,
            this.clock(),
          ],
        );
      }
    });
  }

  hiddenMessages(scope: ScopeLike): string[] {
    return this.driver
      .all(
        `SELECT
        unit_id
      FROM
        units
      WHERE
        scope_key = ?
        AND kind IN ('user', 'assistant')
        AND visibility = 'hidden'
      ORDER BY
        unit_id`,
        [scopeKey(scope)],
      )
      .map((row) => String(row.unit_id));
  }

  hasHiddenMessages(scope: ScopeLike): boolean {
    return Boolean(
      this.driver.get(
        `SELECT 1
      FROM
        units
      WHERE
        scope_key = ?
        AND kind IN ('user', 'assistant')
        AND visibility = 'hidden'
      LIMIT 1`,
        [scopeKey(scope)],
      ),
    );
  }

  listUnits(scope: ScopeLike, messageUid?: string): Row[] {
    return this.driver.all(
      `SELECT * FROM units WHERE scope_key=?${messageUid === undefined ? "" : " AND message_uid=?"}`,
      [scopeKey(scope), ...(messageUid === undefined ? [] : [messageUid])],
    );
  }

  upsertUnits(
    scope: ScopeLike,
    units: readonly (Row & {
      unit_id: string;
    })[],
  ): void {
    if (!units.length) return;
    const key = scopeKey(scope);
    const now = this.clock();
    const columns = [
      "scope_key",
      "unit_id",
      "message_uid",
      "kind",
      "parent_unit_id",
      "tool_call_id",
      "content_sha256",
      "char_count",
      "tokens_display",
      "visibility",
      "version",
      "updated_at",
    ] as const;
    const sql = `INSERT INTO units(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")}) ON CONFLICT(scope_key,unit_id) DO UPDATE SET ${columns
      .filter((column) => !["scope_key", "unit_id"].includes(column))
      .map((column) => `${column}=excluded.${column}`)
      .join(",")}`;
    this.transaction(() => {
      for (const unit of units) {
        const row: Row = {
          scope_key: key,
          unit_id: unit.unit_id,
          message_uid: null,
          kind: null,
          parent_unit_id: null,
          tool_call_id: null,
          content_sha256: null,
          char_count: 0,
          tokens_display: "—",
          visibility: "visible",
          version: 1,
          updated_at: now,
        };
        for (const col of columns) {
          if (!["scope_key", "unit_id"].includes(col) && unit[col] !== undefined) {
            row[col] = unit[col];
          }
        }
        this.driver.run(
          sql,
          columns.map((col) => row[col]),
        );
      }
    });
  }

  upsertUnit(
    scope: ScopeLike,
    unit: Row & {
      unit_id: string;
    },
  ): void {
    this.upsertUnits(scope, [unit]);
  }

  recordCall(
    scope: ScopeLike,
    key: string,
    prompt = 0,
    completion = 0,
    total = 0,
    cost: number | null = 0,
    recordedAt = this.clock(),
  ): void {
    this.transaction(() => {
      this.driver.run(
        `INSERT INTO
        calls
      VALUES
        (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope_key, call_key) DO UPDATE
      SET
        prompt_tokens = excluded.prompt_tokens,
        completion_tokens = excluded.completion_tokens,
        total_tokens = excluded.total_tokens,
        cost_usd = excluded.cost_usd,
        recorded_at = excluded.recorded_at`,
        [scopeKey(scope), key, prompt, completion, total, cost, recordedAt],
      );
    });
  }

  getCall(scope: ScopeLike, key: string): Row | undefined {
    return this.driver.get("SELECT * FROM calls WHERE scope_key=? AND call_key=?", [
      scopeKey(scope),
      key,
    ]);
  }

  fence(scope: ScopeLike, record: RecordInput): string | undefined {
    const row = this.driver.get(
      `SELECT
        item_id
      FROM
        identities
      WHERE
        scope_key = ?
        AND tool_call_id = ?
        AND content_sha256 = ?
        AND invocation_digest = ?
        AND result_position = ?`,
      [
        scopeKey(scope),
        record.call_id,
        record.content_sha256,
        record.invocation_digest,
        record.result_position,
      ],
    );
    return row ? String(row.item_id) : undefined;
  }

  setMessageVisibility(
    scope: ScopeLike,
    messageUid: string,
    kind: string,
    contentSha256: string,
    charCount: number,
    visibility: "hidden" | "visible",
    expectedVersion?: number,
  ): {
    ok: boolean;
    version: number;
    visibility: string;
    error?: string;
  } {
    return this.transaction(() => {
      const key = scopeKey(scope);
      const row = this.driver.get(
        "SELECT version,visibility FROM units WHERE scope_key=? AND unit_id=?",
        [key, messageUid],
      );
      const version = row ? safeNumber(row.version) : 1;
      const current = String(row?.visibility ?? "visible");
      if (expectedVersion !== undefined && expectedVersion !== version) {
        return { ok: false, error: "version_conflict", version, visibility: current };
      }
      if (current === visibility) {
        return { ok: true, version, visibility };
      }
      if (row) {
        this.driver.run(
          "UPDATE units SET visibility=?,version=?,updated_at=? WHERE scope_key=? AND unit_id=? AND version=?",
          [visibility, version + 1, this.clock(), key, messageUid, version],
        );
      } else {
        this.driver.run(
          `INSERT INTO
        units (
          scope_key,
          unit_id,
          message_uid,
          kind,
          content_sha256,
          char_count,
          visibility,
          version,
          updated_at
        )
      VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            key,
            messageUid,
            messageUid,
            kind,
            contentSha256,
            charCount,
            visibility,
            version + 1,
            this.clock(),
          ],
        );
      }
      return { ok: true, version: version + 1, visibility };
    });
  }

  fork(
    source: ScopeLike,
    destination: ScopeLike,
  ): {
    [key: string]: number;
  } {
    const sourceKey = scopeKey(source);
    const destinationKey = scopeKey(destination);
    return this.transaction(() => {
      const counts: {
        [key: string]: number;
      } = {};
      const itemIdentities = new Map<string, string>();
      for (const table of ["items", "identities", "units", "calls"]) {
        const rows = this.driver.all(`SELECT * FROM ${table} WHERE scope_key=?`, [sourceKey]);
        counts[table] = rows.length;
        for (const row of rows) {
          const copiedRow: Row = { ...row, scope_key: destinationKey };
          if (table === "items") {
            copiedRow.item_id = itemId(
              destinationKey,
              String(row.tool_call_id ?? ""),
              String(row.content_sha256 ?? ""),
              String(row.invocation_digest ?? ""),
              safeNumber(row.result_position),
            );
            itemIdentities.set(String(row.item_id), String(copiedRow.item_id));
          }
          if (table === "identities") {
            copiedRow.item_id = itemIdentities.get(String(row.item_id)) ?? row.item_id;
          }
          const columns = Object.keys(copiedRow);
          this.driver.run(
            `INSERT OR REPLACE INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
            Object.values(copiedRow),
          );
        }
      }
      return counts;
    });
  }

  getAdapterControl(adapterId: string): AdapterControl | null {
    if (typeof adapterId !== "string" || !adapterId.trim()) return null;
    const row = this.driver.get("SELECT * FROM adapter_control WHERE adapter_id=?", [
      adapterId.trim(),
    ]);
    if (!row) return null;
    return {
      adapter_id: String(row.adapter_id),
      enabled: !!row.enabled,
      revision: safeNumber(row.revision),
      updated_at: Number(row.updated_at),
    };
  }

  get_adapter_control(adapterId: string): AdapterControl | null {
    return this.getAdapterControl(adapterId);
  }

  setAdapterControl(adapterId: string, enabled: boolean, now = this.clock()): AdapterControl {
    // B1.1: ':' would create an unused row that shadows real sessions
    // (e.g. "hermes:default" matching "hermes:default:*" rows); reject it.
    if (typeof adapterId !== "string" || !adapterId.trim() || adapterId.includes(":")) {
      throw new EngineError("invalid_adapter_registration");
    }
    const id = adapterId.trim();
    const flag = Boolean(enabled);
    return this.transaction(() => {
      const existing = this.driver.get("SELECT revision FROM adapter_control WHERE adapter_id=?", [
        id,
      ]);
      const revision = existing ? safeNumber(existing.revision) + 1 : 1;
      this.driver.run(
        `INSERT INTO adapter_control(adapter_id, enabled, revision, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(adapter_id) DO UPDATE SET
           enabled=excluded.enabled,
           revision=excluded.revision,
           updated_at=excluded.updated_at`,
        [id, Number(flag), revision, now],
      );
      // B1.2: LIKE is ASCII case-insensitive ("OMP" would match "omp:*" rows).
      // instr() compares case-sensitively, so adapter_id=? matches exactly
      // and instr(scope_key, ?)=1 matches only the "<id>:" scope prefix.
      const match: [string, string] = [id, `${id}:`];
      if (!flag) {
        // B1.3: mark only the rows this call actually flips. Rows already
        // disabled for their own reasons (unsupported api_mode, pause) keep
        // no marker, so the next control-on leaves them disabled.
        const rows = this.driver.all(
          "SELECT scope_key, enabled, capabilities FROM adapter_sessions WHERE adapter_id=? OR instr(scope_key, ?)=1",
          match,
        );
        for (const row of rows) {
          if (!row.enabled) continue;
          const caps = JSON.parse(String(row.capabilities)) as { [key: string]: Json };
          caps[CONTROL_DISABLED_MARKER] = true;
          this.driver.run(
            "UPDATE adapter_sessions SET enabled=?, capabilities=? WHERE scope_key=?",
            [0, canonical(caps), String(row.scope_key)],
          );
        }
      } else {
        // B1.3: resurrect only rows the control-off path marked. Rows
        // disabled for their own reasons carry no marker and stay disabled.
        const rows = this.driver.all(
          "SELECT scope_key, capabilities FROM adapter_sessions WHERE adapter_id=? OR instr(scope_key, ?)=1",
          match,
        );
        for (const row of rows) {
          const caps = JSON.parse(String(row.capabilities)) as { [key: string]: Json };
          if (caps[CONTROL_DISABLED_MARKER] !== true) continue;
          delete caps[CONTROL_DISABLED_MARKER];
          this.driver.run(
            "UPDATE adapter_sessions SET enabled=?, capabilities=? WHERE scope_key=?",
            [1, canonical(caps), String(row.scope_key)],
          );
        }
      }
      return {
        adapter_id: id,
        enabled: flag,
        revision,
        updated_at: now,
      };
    });
  }

  set_adapter_control(adapterId: string, enabled: boolean, now = this.clock()): AdapterControl {
    return this.setAdapterControl(adapterId, enabled, now);
  }
}
