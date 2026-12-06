import type { RpcInput } from "@getpaseo/plugin";
import { ServiceClient } from "./client";
import {
  clientDiagnosticsRpc,
  getAdapterTogglesRpc,
  hideBatchRpc,
  unhideBatchRpc,
  dbChoiceRpc,
  forkScopeRpc,
  hideItemRpc,
  listItemsRpc,
  listScopesRpc,
  manageItemsRpc,
  reportClientDiagnosticRpc,
  setAdapterToggleRpc,
  summarizeItemRpc,
  unhideItemRpc,
} from "../shared/sessionNav";
import {
  recordClientSeekDiagnostic,
  recentClientSeekDiagnostics,
} from "./clientDiagnostics.ts";

let client: ServiceClient | undefined;
function request(method: string, input: object = {}) {
  return (client ??= new ServiceClient()).request(method, input);
}
export function closeService(): void {
  client?.close();
  client = undefined;
}
export function reportClientDiagnostic(input: RpcInput<typeof reportClientDiagnosticRpc>) {
  const accepted = recordClientSeekDiagnostic(input);
  return accepted ? { ok: true } : { ok: false, error: "invalid_diagnostic" };
}
export function listClientDiagnostics(input: RpcInput<typeof clientDiagnosticsRpc>) {
  return { ok: true, entries: recentClientSeekDiagnostics(input.limit) };
}
export async function listScopes(input: RpcInput<typeof listScopesRpc>) {
  const reply = await request("scopes", input);
  return { scopes: [], ...reply };
}
export async function listItems(input: RpcInput<typeof listItemsRpc>) {
  const reply = await request("list", input);
  return { items: [], ...reply };
}
export function hideItem(input: RpcInput<typeof hideItemRpc>) {
  return request("hide", input);
}
export function unhideItem(input: RpcInput<typeof unhideItemRpc>) {
  return request("unhide", input);
}
export function hideBatch(input: RpcInput<typeof hideBatchRpc>) {
  return request("hideBatch", input).then((reply) => ({
    applied: 0,
    failed: 0,
    items: [],
    ...reply,
  }));
}
export function unhideBatch(input: RpcInput<typeof unhideBatchRpc>) {
  return request("unhideBatch", input).then((reply) => ({
    applied: 0,
    failed: 0,
    items: [],
    ...reply,
  }));
}
export function summarizeItem(input: RpcInput<typeof summarizeItemRpc>) {
  return request("hide", { ...input, mode: "summarize" });
}
export function manageItems(input: RpcInput<typeof manageItemsRpc>) {
  return request("manage", input).then((reply) => ({
    applied: 0,
    failed: 0,
    items: [],
    ...reply,
  }));
}
export function forkScope(input: RpcInput<typeof forkScopeRpc>) {
  return request("fork", {
    scope_key: input.src_scope_key,
    dst_scope_key: input.dst_scope_key,
  });
}
export function dbChoice(input: RpcInput<typeof dbChoiceRpc>) {
  return request("dbChoice", input);
}
export async function getAdapterToggles(_input: RpcInput<typeof getAdapterTogglesRpc> = {}) {
  const reply = await request("getAdapterToggles", {});
  // P1-8: never fabricate healthy-looking omp/hermes defaults over a
  // worker/DB failure; surface the error with explicitly failed markers so
  // the Settings screen shows an error state instead of healthy toggles.
  if (!reply || reply.ok !== true) {
    const error = typeof reply?.error === "string" && reply.error ? reply.error : "engine_error";
    return {
      ...(reply ?? {}),
      ok: false,
      error,
      omp: { installed: false, enabled: false, error },
      hermes: { installed: false, enabled: false, profileCount: 0, stateUnknown: true, error },
    };
  }
  return {
    omp: { installed: true, enabled: true },
    hermes: { installed: false, enabled: false, profileCount: 0 },
    ...reply,
  };
}
export async function setAdapterToggle(input: RpcInput<typeof setAdapterToggleRpc>) {
  const reply = await request("setAdapterToggle", input);
  // P1-8: never fabricate healthy-looking omp/hermes defaults over a
  // worker/DB failure.
  if (!reply || reply.ok !== true) {
    const error = typeof reply?.error === "string" && reply.error ? reply.error : "engine_error";
    return {
      ...(reply ?? {}),
      ok: false,
      error,
      omp: { installed: false, enabled: false, error },
      hermes: { installed: false, enabled: false, profileCount: 0, stateUnknown: true, error },
    };
  }
  return {
    omp: { installed: true, enabled: true },
    hermes: { installed: false, enabled: false, profileCount: 0 },
    ...reply,
  };
}
