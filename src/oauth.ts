import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { privateWrite, type ServerConfig } from "./config.js";

type Slot = Record<string, unknown>;
export class LocalOAuth implements OAuthClientProvider {
  readonly redirectUrl: string;
  readonly clientMetadata: OAuthClientProvider["clientMetadata"];
  readonly path: string;
  private key: Buffer;
  private store: Slot = {};
  lastState?: string;
  constructor(dir: string, name: string, config: ServerConfig, private onRedirect: (url: URL) => void) {
    const key = Buffer.from(process.env.BRIDGE_OAUTH_KEY ?? "", "base64");
    if (key.length !== 32) throw new Error("BRIDGE_OAUTH_KEY must contain a base64-encoded 32-byte key");
    this.key = key;
    this.redirectUrl = config.oauth?.redirectUrl ?? "http://127.0.0.1:8765/callback";
    const redirect = new URL(this.redirectUrl);
    if (redirect.protocol !== "http:" || !["127.0.0.1","localhost","[::1]"].includes(redirect.hostname)) throw new Error("OAuth callback must be a loopback HTTP URL");
    this.clientMetadata = {client_name:"Notion MCP Bridge",redirect_uris:[this.redirectUrl],token_endpoint_auth_method:"none",grant_types:["authorization_code","refresh_token"],response_types:["code"],application_type:"native",...(config.oauth?.scope ? {scope:config.oauth.scope} : {})};
    this.path = join(dir,"oauth-"+createHash("sha256").update(name+"\n"+config.url).digest("hex")+".enc");
    if (existsSync(this.path)) {
      const raw = Buffer.from(readFileSync(this.path,"utf8"),"base64");
      const decipher = createDecipheriv("aes-256-gcm",key,raw.subarray(0,12));
      decipher.setAuthTag(raw.subarray(12,28));
      this.store = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)),decipher.final()]).toString("utf8"));
    }
  }
  private persist() {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm",this.key,iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(this.store),"utf8"),cipher.final()]);
    const tmp = this.path+".tmp";
    privateWrite(tmp,Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString("base64"));
    renameSync(tmp,this.path);
  }
  private get<T>(key: string): T | undefined { return this.store[key] as T | undefined; }
  private set(key: string,value: unknown) { this.store[key]=value;this.persist(); }
  clientInformation(): Awaited<ReturnType<OAuthClientProvider["clientInformation"]>> { return this.get("client"); }
  saveClientInformation(value: Parameters<NonNullable<OAuthClientProvider["saveClientInformation"]>>[0]) { this.set("client",value); }
  tokens(): Awaited<ReturnType<OAuthClientProvider["tokens"]>> { return this.get("tokens"); }
  saveTokens(value: Parameters<OAuthClientProvider["saveTokens"]>[0]) { this.set("tokens",value); }
  state() { return this.lastState=randomUUID(); }
  redirectToAuthorization(url: URL) { this.onRedirect(url); }
  saveCodeVerifier(verifier: string) { this.set("verifier",verifier); }
  codeVerifier() { const v=this.get<string>("verifier");if(!v)throw new Error("Missing PKCE verifier");return v; }
  saveDiscoveryState(value: Parameters<NonNullable<OAuthClientProvider["saveDiscoveryState"]>>[0]) { this.set("discovery",value); }
  discoveryState(): Awaited<ReturnType<NonNullable<OAuthClientProvider["discoveryState"]>>> { return this.get("discovery"); }
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if(scope==="all"){this.store={};if(existsSync(this.path))unlinkSync(this.path);}
    else {delete this.store[scope];this.persist();}
  }
}
