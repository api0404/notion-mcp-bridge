import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isRecord, textField, reject } from "./protocol.js";

export type ServerConfig = {
  command?: string; args?: string[]; cwd?: string; env?: Record<string, string>;
  url?: string; headers?: Record<string, string>; oauth?: { redirectUrl?: string; scope?: string };
  allowTools: string[]; allowResources: string[]; allowPrompts: string[];
};
export type Config = {
  stateDir: string; parentPageId: string; notionToken: string; dataSourceId?: string;
  pollMs: number; timeoutMs: number; retentionDays: number; concurrency: number;
  serverConcurrency?: number; cleanup?: {readDays:number;writeDays:number;errorDays:number}; diagnosticsPage?: boolean;
  webhook?: { port: number; host: string; secret: string };
  servers: Record<string, ServerConfig>;
};
export function privateWrite(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, value, { mode: 0o600 });
  chmodSync(path, 0o600);
}
function expand(x: string): string {
  return x.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => {
    const value = process.env[key];
    if (value === undefined) reject("CONFIG", "Missing environment variable " + key);
    return value;
  });
}
function strings(x: unknown, key: string): string[] {
  if (x === undefined) return [];
  if (!Array.isArray(x) || !x.every(v => typeof v === "string" && v.length > 0)) reject("CONFIG", key + " must be a string array");
  return [...new Set(x)];
}
function values(x: unknown, key: string): Record<string, string> {
  if (x === undefined) return {};
  if (!isRecord(x) || !Object.values(x).every(v => typeof v === "string")) reject("CONFIG", key + " must be a string map");
  return Object.fromEntries(Object.entries(x).map(([k,v]) => [k, expand(v as string)]));
}
function number(x: unknown, fallback: number, min: number, max: number) {
  const n = x === undefined ? fallback : x;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) reject("CONFIG", "Numeric configuration out of range");
  return n;
}
export function readConfig(path: string, requireNotion = true): Config {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(raw) || !isRecord(raw.mcpServers)) reject("CONFIG", "Expected mcpServers object");
  const stateDir = resolve(dirname(path), typeof raw.stateDir === "string" ? raw.stateDir : ".bridge");
  const servers: Record<string, ServerConfig> = Object.create(null);
  for (const [name, s] of Object.entries(raw.mcpServers)) {
    if (!/^[a-zA-Z0-9_.-]{1,100}$/.test(name) || !isRecord(s)) reject("CONFIG", "Invalid server configuration");
    if (Boolean(s.command) === Boolean(s.url)) reject("CONFIG", "Server " + name + " requires exactly one command or URL");
    const conf: ServerConfig = { allowTools: strings(s.allowTools,"allowTools"), allowResources: strings(s.allowResources,"allowResources"), allowPrompts: strings(s.allowPrompts,"allowPrompts") };
    if (s.command) {
      conf.command = expand(textField(s.command,"command"));
      // Preserve exact order, repeated flags and empty argument values.
      if(s.args!==undefined && (!Array.isArray(s.args)||!s.args.every(a=>typeof a==="string"&&a.length<=16000))) reject("CONFIG","args must be an ordered string array");
      conf.args = (s.args as string[]|undefined)?.map(expand)??[];
      conf.cwd = typeof s.cwd === "string" ? resolve(dirname(path),expand(s.cwd)) : dirname(resolve(path));
      conf.env = values(s.env,"env");
    } else {
      const url = new URL(expand(textField(s.url,"url")));
      if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(url.hostname)))) reject("CONFIG","Remote URLs must use HTTPS (HTTP only for loopback)");
      conf.url = url.href;
      conf.headers = values(s.headers,"headers");
      if (s.oauth) {
        if (!isRecord(s.oauth)) reject("CONFIG","oauth must be an object");
        if (Object.keys(conf.headers).some(k => k.toLowerCase() === "authorization")) reject("CONFIG","Choose OAuth or an Authorization header, not both");
        conf.oauth = { redirectUrl: typeof s.oauth.redirectUrl === "string" ? s.oauth.redirectUrl : undefined, scope: typeof s.oauth.scope === "string" ? s.oauth.scope : undefined };
      }
    }
    servers[name] = conf;
  }
  if (!Object.keys(servers).length) reject("CONFIG","No MCP servers configured");
  const notion = isRecord(raw.notion) ? raw.notion : {};
  const notionToken = requireNotion ? expand(typeof notion.token === "string" ? notion.token : "\${NOTION_TOKEN}") : "";
  const parentPageId = typeof notion.parentPageId === "string" ? notion.parentPageId.replace(/-/g,"") : "";
  if (requireNotion && !/^[0-9a-f]{32}$/i.test(parentPageId)) reject("CONFIG","notion.parentPageId must be a page ID");
  const w = isRecord(raw.webhook) ? raw.webhook : undefined;
  const webhook = w && requireNotion ? { port: number(w.port,8787,1,65535), host: typeof w.host === "string" ? w.host : "127.0.0.1", secret: expand(typeof w.secret === "string" ? w.secret : "\${NOTION_WEBHOOK_SECRET}") } : undefined;
  if (webhook && !webhook.secret) reject("CONFIG","Webhook secret is required");
  const cleanup = isRecord(raw.cleanup) && raw.cleanup.enabled === true ? {readDays:number(raw.cleanup.readDays,1,1,365),writeDays:number(raw.cleanup.writeDays,7,1,365),errorDays:number(raw.cleanup.errorDays,30,1,365)} : undefined;
  return { serverConcurrency:number(raw.serverConcurrency,1,1,8), cleanup, diagnosticsPage:raw.diagnosticsPage===true, stateDir, parentPageId, notionToken, dataSourceId: typeof notion.dataSourceId === "string" ? notion.dataSourceId : undefined, pollMs:number(raw.pollMs,webhook ? 60_000 : 3_000,1000,600_000), timeoutMs:number(raw.timeoutMs,30_000,1000,300_000), retentionDays:number(raw.retentionDays,30,1,3650), concurrency:number(raw.concurrency,3,1,8), webhook, servers };
}
export function makeConfig(path: string, source: string, parent: string) {
  if (existsSync(path)) reject("CONFIG","Configuration already exists; edit it or run provision");
  if(!/^[0-9a-f]{32}$/i.test(parent.replace(/-/g,""))) reject("CONFIG","Notion parent page ID is invalid");
  const imported: unknown = JSON.parse(readFileSync(source,"utf8"));
  if (!isRecord(imported) || !isRecord(imported.mcpServers)) reject("CONFIG","Expected a standard mcpServers object");
  const servers = Object.fromEntries(Object.entries(imported.mcpServers).map(([name,s]) => {
    if (!isRecord(s)) reject("CONFIG","Invalid MCP server");
    return [name,{...s,allowTools:[],allowResources:[],allowPrompts:[]}];
  }));
  privateWrite(path,JSON.stringify({notion:{parentPageId:parent,token:"\${NOTION_TOKEN}"},mcpServers:servers},null,2)+"\n");
}
