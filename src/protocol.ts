import { createHash } from "node:crypto";

export type RecordValue = Record<string, unknown>;
export const isRecord = (x: unknown): x is RecordValue => !!x && typeof x === "object" && !Array.isArray(x);
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const methods = ["bridge/list", "bridge/result", "bridge/status", "bridge/diagnostics", "bridge/search", "tools/list", "tools/call", "resources/list", "resources/read", "prompts/list", "prompts/get"] as const;
export type Method = typeof methods[number];
export type Command = { requestId: string; server?: string; method: Method; params: RecordValue };
export type Receipt = { requestId: string; status: "success" | "error" | "unknown"; data?: unknown; error?: { code: string; message: string }; replayed?: boolean };
export class Rejected extends Error {
  constructor(public code: string, message: string) { super(message); }
}
export function reject(code: string, message: string): never { throw new Rejected(code, message); }
export function textField(x: unknown, name: string, max = 2048): string {
  if (typeof x !== "string" || !x.trim() || x.length > max) reject("INVALID_ARGUMENT", "Invalid " + name);
  return x;
}
export function onlyKeys(x: RecordValue, keys: string[]) {
  if (Object.keys(x).some(k => !keys.includes(k))) reject("INVALID_ARGUMENT", "Unexpected parameter");
}
export function parseCommand(raw: string): Command {
  if (Buffer.byteLength(raw) > 160_000) reject("INVALID_COMMAND", "Arguments exceed size limit");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { reject("INVALID_COMMAND", "Arguments must be JSON"); }
  if (!isRecord(value)) reject("INVALID_COMMAND", "Arguments must be an object");
  const stack: { value: unknown; depth: number }[] = [{value,depth:0}];
  let nodes=0;
  while(stack.length){
    const item=stack.pop()!;
    if(++nodes>50_000 || item.depth>64) reject("INVALID_COMMAND","Arguments are too complex");
    if(Array.isArray(item.value)||isRecord(item.value)) for(const child of Object.values(item.value)) stack.push({value:child,depth:item.depth+1});
  }
  onlyKeys(value, ["requestId", "server", "method", "params"]);
  const requestId = textField(value.requestId, "requestId", 36).toLowerCase();
  if (!UUID.test(requestId)) reject("INVALID_COMMAND", "requestId must be a UUID");
  const method = value.method as Method;
  if (!methods.includes(method)) reject("INVALID_COMMAND", "Unsupported method");
  const bridge = method.startsWith("bridge/");
  const server = bridge ? undefined : textField(value.server, "server", 100);
  if (bridge && value.server !== undefined) reject("INVALID_COMMAND", "Bridge methods do not accept a server");
  const params = value.params === undefined ? {} : value.params;
  if (!isRecord(params)) reject("INVALID_COMMAND", "params must be an object");
  return { requestId, server, method, params };
}
function canonical(x: unknown): string {
  if (Array.isArray(x)) return "[" + x.map(canonical).join(",") + "]";
  if (isRecord(x)) return "{" + Object.keys(x).sort().map(k => JSON.stringify(k) + ":" + canonical(x[k])).join(",") + "}";
  return JSON.stringify(x) ?? "null";
}
export const digest = (value:unknown) => createHash("sha256").update(canonical(value)).digest("hex");
export function fingerprint(command: Command) {
  return createHash("sha256").update(canonical({ server: command.server ?? null, method: command.method, params: command.params })).digest("hex");
}
export const fail = (id: string, code: string, message: string, status: Receipt["status"] = "error"): Receipt =>
  ({ requestId: id, status, error: { code, message } });
export function receiptJson(receipt: Receipt): string {
  const serialized = JSON.stringify(receipt);
  return Buffer.byteLength(serialized) <= 2_000_000 ? serialized : JSON.stringify(fail(receipt.requestId, "RESULT_TOO_LARGE", "Response exceeds the 2 MB local limit. The upstream operation may already have executed.", "unknown"));
}
export function propertyResult(serialized: string, id: string): string {
  if (serialized.length <= 48_000 && Buffer.byteLength(serialized) <= 120_000) return serialized;
  const r = JSON.parse(serialized) as Receipt;
  return JSON.stringify({ requestId: id, status: r.status, paged: true, length: Array.from(serialized).length, nextOffset: 0, instruction: "Use bridge/result with a fresh requestId and params.receiptId set to this requestId. Concatenate chunks before parsing." });
}
