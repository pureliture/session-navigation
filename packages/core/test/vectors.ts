import { readFileSync } from "node:fs";
import {
  Engine,
  Store,
  canonical,
  invocationDigest,
  itemId,
  normalizeKeepLines,
  parseCanonicalJson,
  refusalReason,
  requiredEvidence,
  scopeAliases,
  selectRule,
  selectableText,
  sha256,
  splitLines,
  validateSummary,
  summarySource,
  summaryFeedback,
  verifiedFacts,
  isDestructive,
  type Json,
  type RecordInput,
} from "../src/index.ts";
import { makeDriver } from "./runtime.ts";
export interface TextVector {
  name: string;
  line: string;
  repeat: number;
  suffix: string;
  content?: string;
  envelope?: boolean;
  numbered?: boolean;
  keep?: Json[];
  summary?: string;
  allow_fallback?: boolean;
}
export interface FixtureVectors {
  linkage: { parent_scope: string; tool_call_id: string; subagent_id: string };
  scope: string;
  summary_upgrades: { name: string; early_hide: boolean; responses: string[]; race: boolean }[];
  canonical: string[];
  policies: TextVector[];
  summaries: {
    source: string;
    text: string;
  }[];
  summary_inputs: { unit: string; repeat: number; tail: string }[];
  commands: string[];
  engine: TextVector[];
}
export const fixtures: FixtureVectors = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/core.json", import.meta.url), "utf8"),
) as FixtureVectors;
const conformanceExtrasPath = process.env.CORE_CONFORMANCE_EXTRA_VECTORS;
const conformanceExtras: { policies: TextVector[]; engine: TextVector[] } = conformanceExtrasPath
  ? (JSON.parse(readFileSync(conformanceExtrasPath, "utf8")) as {
      policies: TextVector[];
      engine: TextVector[];
    })
  : { policies: [], engine: [] };

interface HostIdentityFixtures {
  version: number;
  omp: {
    scope: string;
    tools: {
      name: string;
      call_id: string;
      expected_text: string;
      expected_invocation_json: string;
      expected_content_sha256: string;
      expected_invocation_digest: string;
      expected_item_id: string;
    }[];
  };
  hermes: {
    invocations: {
      name: string;
      expected_invocation_json: string;
      expected_omitted_json: string;
      expected_invocation_digest: string;
    }[];
    multi_result: {
      scope: string;
      call_id: string;
      expected_invocation_digest: string;
      expected_results: {
        result_position: number;
        content: string;
        expected_item_id: string;
      }[];
    };
  };
}

const hostIdentityFixtures: HostIdentityFixtures = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/host_identity.json", import.meta.url), "utf8"),
) as HostIdentityFixtures;
export function body(vector: TextVector): string {
  if (typeof vector.content === "string") return vector.content;
  let content =
    Array(vector.repeat).fill(vector.line).join("\n") + (vector.suffix ? "\n" + vector.suffix : "");
  if (vector.numbered) {
    content = splitLines(content)
      .map((line, index) => `${index + 1}|${line}`)
      .join("\n");
  }
  return vector.envelope ? JSON.stringify({ content, exit_code: 0 }) : content;
}
export function record(content: string, itemIdentity = "call"): RecordInput {
  const invocation = { tool_name: "read_file", arguments: { path: "source.txt" } };
  return {
    call_id: itemIdentity,
    result_position: 0,
    content,
    content_sha256: sha256(content),
    invocation,
    invocation_digest: invocationDigest(invocation),
    status: "ok",
  };
}
export function snapshot(store: Store): unknown {
  return Object.fromEntries(
    ["meta", "items", "identities", "units", "calls", "adapter_sessions", "adapter_targets", "adapter_control"].map(
      (table) => [
        table,
        store.driver.all(`SELECT * FROM ${table} ORDER BY 1,2`).map((row) => {
          const result = { ...row };
          for (const key of ["created_at", "updated_at", "recorded_at", "last_seen"]) {
            if (key in result) {
              result[key] = 0;
            }
          }
          for (const key of [
            "excerpt_lines",
            "invocation_snapshot",
            "context_hint",
            "capabilities",
          ]) {
            if (typeof result[key] === "string") {
              result[key] = JSON.parse(String(result[key])) as never;
            }
          }
          return result;
        }),
      ],
    ),
  );
}
const summarizeResult = (result: Awaited<ReturnType<Engine["hide"]>>) => ({
  ok: result.ok,
  error: result.error ?? null,
  plan: result.plan ?? null,
  item: result.item ? { ...result.item, created_at: 0, updated_at: 0 } : null,
  keep_lines_ignored: result.keep_lines_ignored ?? [],
  keep_lines_normalized: result.keep_lines_normalized ?? [],
});
function policyVectors(): unknown[] {
  return [...fixtures.policies, ...conformanceExtras.policies].map((vector) => {
    const content = body(vector);
    const toolRecord = record(content);
    const retention = normalizeKeepLines(selectableText(content), vector.keep ?? []);
    return {
      name: vector.name,
      sha: sha256(content),
      digest: toolRecord.invocation_digest,
      id: itemId(
        fixtures.scope,
        toolRecord.call_id,
        toolRecord.content_sha256,
        toolRecord.invocation_digest,
      ),
      refusal: refusalReason(toolRecord) ?? null,
      source: selectableText(content),
      evidence: requiredEvidence(content),
      selected: selectRule(selectableText(content), retention.accepted) ?? null,
      retention,
      facts: verifiedFacts(content),
    };
  });
}

async function mutationVectors(): Promise<unknown[]> {
  const operations = [];
  for (const vector of [...fixtures.engine, ...conformanceExtras.engine]) {
    const store = new Store(makeDriver(":memory:"));
    const engine = new Engine(store);
    const toolRecord = record(body(vector));
    const hide = await engine.hide(
      fixtures.scope,
      toolRecord,
      { ...(vector.summary ? { summarizer: async () => ({ summary: vector.summary }) } : {}),
        ...(vector.keep ? { keep_lines: vector.keep } : {}),
        allow_fallback: vector.allow_fallback ?? true },
    );
    const itemIdentity = itemId(
      fixtures.scope,
      toolRecord.call_id,
      toolRecord.content_sha256,
      toolRecord.invocation_digest,
    );
    const conflict = engine.unhide(fixtures.scope, itemIdentity, 99);
    const unhide = engine.unhide(fixtures.scope, itemIdentity, 1);
    const rehide = await engine.hide(fixtures.scope, toolRecord);
    const fork = store.fork(fixtures.scope, "hermes:default:child:unknown");
    operations.push({
      name: vector.name,
      hide: summarizeResult(hide),
      conflict: summarizeResult(conflict),
      unhide: summarizeResult(unhide),
      rehide: summarizeResult(rehide),
      fork,
      rows: snapshot(store),
    });
    store.close();
  }
  return operations;
}

async function sharedStoreVectors(): Promise<{ shared: unknown; pending: unknown[] }> {
  const store = new Store(makeDriver(":memory:"));
  const scope = fixtures.scope;
  const registration = {
    ...fixtures.linkage,
    tool_call_id: null,
    adapter_id: "hermes",
    adapter_protocol: 1,
    capabilities: { hide: true, summarize: false, unhide: true },
    enabled: true,
    instance_id: "fixture",
  };
  store.register(fixtures.linkage.parent_scope, { ...registration, parent_scope: null, tool_call_id: null, subagent_id: null }, 100);
  store.linkChildren(fixtures.linkage.parent_scope, fixtures.linkage.tool_call_id, [fixtures.linkage.subagent_id]);
  const registered = [
    store.register(scope, registration, 100),
    store.register(scope, registration, 101),
    store.register(scope, registration, 400),
  ];
  const capability = [
    store.can(scope, "hide"),
    store.can(scope, "summarize"),
    store.can(scope.replace(/unknown$/, "default"), "hide"),
  ];
  const targets = Array.from({ length: 258 }, (_, index) => ({
    record: record(`original ${index}`, String(index)),
  }));
  store.publishTargets(scope, targets);
  const targetCalls = store.targets(scope).map((row) => row.tool_call_id);
  store.ensureMessages(scope, [
    { unit_id: "message", kind: "user", content_sha256: sha256("hi"), char_count: 2 },
  ]);
  const messages = [
    store.setMessageVisibility(scope, "message", "user", sha256("hi"), 2, "hidden", 1),
    store.setMessageVisibility(scope, "message", "user", sha256("hi"), 2, "visible", 1),
  ];
  store.recordCall(scope, "usage", 10, 20, 30, 0.25, 100);
  const schemaInfo = Object.fromEntries(
    ["meta", "items", "identities", "units", "calls", "adapter_sessions", "adapter_targets", "adapter_control"].map(
      (table) => [table, store.driver.all(`PRAGMA table_info(${table})`)],
    ),
  );
  const shared = {
    children: store.childScopes(fixtures.linkage.parent_scope).map((row) => ({
      scope_key: row.scope_key, parent_scope: row.parent_scope,
      tool_call_id: row.tool_call_id, subagent_id: row.subagent_id,
    })),
    registered,
    capability,
    targetCalls,
    messages,
    hidden: store.hiddenMessages(scope),
    rows: snapshot(store),
    schemaInfo,
  };
  const engine = new Engine(store);
  const toolRecord = record(body(fixtures.engine[0]), "pending");
  const item = (await engine.hide(scope, toolRecord)).item!;
  store.put(scope, { ...item, compaction_source: "summarize_pending", version: 2 }, 1);
  const pending = [
    summarizeResult(
      engine.settlePending(
        scope,
        item.item_id,
        2,
        "Routine catalog annotation with no special facts.",
      ),
    ),
    summarizeResult(engine.settlePending(scope, item.item_id, 2, "Routine catalog annotation.")),
  ];
  store.close();
  return { shared, pending };
}

export async function runVectors(): Promise<unknown> {
  const policies = policyVectors();
  const operations = await mutationVectors();
  const { shared, pending } = await sharedStoreVectors();
  return {
    canonical: fixtures.canonical.map((raw) => canonical(parseCanonicalJson(raw))),
    aliases: scopeAliases(fixtures.scope),
    policies,
    summaries: fixtures.summaries.map(
      (vector) => validateSummary(vector.source, { summary: vector.text }, []) ?? null,
    ),
    summary_inputs: fixtures.summary_inputs.map((vector) => {
      const source = vector.unit.repeat(vector.repeat) + vector.tail;
      try { return { sha: sha256(summarySource(source)) }; }
      catch (error) { return { error: (error as { reason: string }).reason }; }
    }),
    summary_feedback: fixtures.summaries.map(vector => summaryFeedback(vector.source, { summary: vector.text }, [])),
    summary_upgrades: await upgradeVectors(),
    commands: fixtures.commands.map((command) => isDestructive("bash", { command })),
    operations,
    shared,
    pending,
    host_identity: hostIdentityVectors(),
  };
}

function hostIdentityVectors(): unknown {
  const ompTools = hostIdentityFixtures.omp.tools.map((entry) => {
    const invocation = parseCanonicalJson(entry.expected_invocation_json) as { [key: string]: Json };
    const contentSha = sha256(entry.expected_text);
    const digest = invocationDigest(invocation);
    const id = itemId(hostIdentityFixtures.omp.scope, entry.call_id, contentSha, digest, 0);
    return {
      name: entry.name,
      canonical_invocation: canonical(invocation),
      content_sha256: contentSha,
      invocation_digest: digest,
      item_id: id,
    };
  });
  const hermesInvocations = hostIdentityFixtures.hermes.invocations.map((entry) => {
    const invocation = parseCanonicalJson(entry.expected_invocation_json) as { [key: string]: Json };
    const omitted = parseCanonicalJson(entry.expected_omitted_json) as { [key: string]: Json };
    return {
      name: entry.name,
      canonical_invocation: canonical(invocation),
      canonical_omitted: canonical(omitted),
      invocation_digest: invocationDigest(invocation, omitted),
    };
  });
  const multi = hostIdentityFixtures.hermes.multi_result;
  const multiInv = { tool_name: "read_file", arguments: { path: "multi.txt" } };
  const multiDigest = invocationDigest(multiInv);
  const hermesMultiResult = multi.expected_results.map((res) => ({
    result_position: res.result_position,
    item_id: itemId(multi.scope, multi.call_id, sha256(res.content), multiDigest, res.result_position),
  }));
  return {
    version: hostIdentityFixtures.version,
    omp_tools: ompTools,
    hermes_invocations: hermesInvocations,
    hermes_multi_result: hermesMultiResult,
  };
}

export async function upgradeVectors() {
  const out = [];
  for (const vector of fixtures.summary_upgrades) {
    const store = new Store(makeDriver(":memory:")), engine = new Engine(store);
    const source = "Routine annotation details.\n".repeat(100) + "Count 42.";
    const input = record(source);
    const hidden = vector.early_hide ? await engine.hide(fixtures.scope, input) : undefined;
    const feedback: (string | undefined)[] = [];
    const request = async (_source: string, _evidence: string[], _invocation: Json, correction?: string) => {
      feedback.push(correction);
      if (vector.race) engine.unhide(fixtures.scope, hidden!.item!.item_id);
      return { summary: vector.responses[Math.min(feedback.length - 1, vector.responses.length - 1)] };
    };
    const result = await engine.summarize(fixtures.scope, input, request);
    const calls = feedback.length;
    if (result.ok) await engine.summarize(fixtures.scope, input, request);
    const item = store.items(fixtures.scope)[0];
    out.push({ name: vector.name, ok: result.ok, error: result.error ?? null,
      source: item?.compaction_source ?? null, version: item?.version ?? null,
      calls, cached_calls: feedback.length - calls, feedback: feedback[1] ?? null,
      original: !item || item.original === source,
      restored: !item || engine.unhide(fixtures.scope, item.item_id).ok });
    store.close();
  }
  return out;
}
