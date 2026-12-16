import { Client, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type Config, type ServerConfig } from "./config.js";
import { LocalOAuth } from "./oauth.js";
import { type Command, type RecordValue, isRecord, onlyKeys, textField, reject, Rejected, UUID, digest } from "./protocol.js";
import type { Receipts } from "./receipts.js";

const permitted = (list: string[], name: string) => list.includes(name);
type Tool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
type Connected = { client: Client; tools: Tool[]; checkedAt: number };
export class McpPool {
  private sessions = new Map<string,Connected>();
  private connecting = new Map<string,Promise<Connected>>();
  private refreshing = new Map<string,Promise<Tool[]>>();
  constructor(private config: Config) {}
  policy(receipts?:Receipts){const hash=digest(this.config.servers);return receipts?receipts.policyRevision(hash):hash;}
  async classify(c:Command):Promise<"read"|"write"|"unknown">{
    if(c.method!=="tools/call")return "read";
    const name=c.params.name;
    if(typeof name!=="string"||!this.config.servers[c.server!]?.allowTools.includes(name))return "unknown";
    try{const t=(await this.inspect(c.server!)).tools.find(t=>t.name===name);return t?.annotations?.readOnlyHint===true?"read":t?"write":"unknown";}catch{return "unknown";}
  }
  private async listAllTools(client:Client):Promise<Tool[]> {
    if(!client.getServerCapabilities()?.tools)return [];
    const tools:Tool[]=[];const seen=new Set<string>();let cursor:string|undefined;
    do{
      const page=await client.listTools(cursor?{cursor}:undefined,{timeout:this.config.timeoutMs});
      tools.push(...page.tools);cursor=page.nextCursor??undefined;
      if(cursor){if(seen.has(cursor)||seen.size>=100)reject("CATALOG_LIMIT","Tool catalog pagination limit reached");seen.add(cursor);}
    }while(cursor);
    return tools;
  }
  private async open(name: string): Promise<Connected> {
    const server = this.config.servers[name];
    if (!server) reject("UNKNOWN_SERVER","Server not configured");
    const client = new Client({name:"notion-mcp-bridge",version:"0.2.0"},{versionNegotiation:{mode:"auto"}});
    const transport = server.command
      ? new StdioClientTransport({command:server.command,args:server.args,cwd:server.cwd,env:server.env,stderr:"ignore"})
      : new StreamableHTTPClientTransport(new URL(server.url!),{requestInit:{headers:server.headers},...(server.oauth ? {authProvider:new LocalOAuth(this.config.stateDir,name,server,()=>{})} : {})});
    try {
      await client.connect(transport,{timeout:this.config.timeoutMs});
      const tools = await this.listAllTools(client);
      const connected = {client,tools,checkedAt:Date.now()};
      this.sessions.set(name,connected);
      return connected;
    } catch (error) {
      await client.close().catch(()=>{});
      if(error instanceof UnauthorizedError) reject("AUTH_REQUIRED","Authorize this server locally with the auth command");
      throw error;
    }
  }
  private async get(name: string): Promise<Connected> {
    const old = this.sessions.get(name);
    if(old) return old;
    let pending = this.connecting.get(name);
    if(!pending){
      pending=this.open(name).finally(()=>this.connecting.delete(name));
      this.connecting.set(name,pending);
    }
    return pending;
  }
  async inspect(name: string, refresh = false) {
    const session=await this.get(name);
    if(refresh || Date.now()-session.checkedAt > 30_000){
      let pending=this.refreshing.get(name);
      if(!pending){pending=this.listAllTools(session.client).finally(()=>this.refreshing.delete(name));this.refreshing.set(name,pending);}
      session.tools=await pending;
      session.checkedAt=Date.now();
    }
    return session;
  }
  async drop(name: string) {
    const s=this.sessions.get(name);
    this.sessions.delete(name);
    if(s) await s.client.close().catch(()=>{});
  }
  async close() { await Promise.allSettled([...this.connecting.values(),...this.refreshing.values()]); await Promise.all([...this.sessions.keys()].map(n=>this.drop(n))); }
  async discovery() {
    return {servers: await Promise.all(Object.entries(this.config.servers).map(async ([name,conf])=>{
      try {
        const {client,tools}=await this.inspect(name,true);
        return {name,status:"connected",info:client.getServerVersion(),tools:tools.filter(t=>permitted(conf.allowTools,t.name)).map(t=>({name:t.name,description:t.description,annotations:t.annotations})),resources:conf.allowResources.length>0,prompts:conf.allowPrompts.length>0};
      } catch { return {name,status:"unavailable"}; }
    }))};
  }
  async dispatch(c: Command, receipts: Receipts): Promise<{data:unknown;isError?:boolean}> {
    const p=c.params;
    if(c.method==="bridge/list"){onlyKeys(p,[]);return {data:await this.discovery()};}
    if(c.method==="bridge/diagnostics"){onlyKeys(p,["days"]);const days=p.days??7;if(typeof days!=="number"||!Number.isInteger(days)||days<1||days>365)reject("INVALID_ARGUMENT","days must be 1–365");return {data:receipts.diagnostics(days)};}
    if(c.method==="bridge/status"){onlyKeys(p,[]);return {data:{version:"0.2.0",servers:await this.discovery(),notionCooldownUntil:Number(receipts.state("notionCooldown")??0)}};}
    if(c.method==="bridge/search"){
      onlyKeys(p,["query","limit"]);const q=textField(p.query,"query",200).toLowerCase();const limit=p.limit??30;
      if(typeof limit!=="number"||!Number.isInteger(limit)||limit<1||limit>100)reject("INVALID_ARGUMENT","limit must be 1–100");
      const catalog=await this.discovery();
      const tools=catalog.servers.flatMap(s=>(s.tools??[]).filter(t=>(s.name+" "+t.name+" "+(t.description??"")).toLowerCase().includes(q)).map(t=>({server:s.name,...t})));
      return {data:{tools:tools.slice(0,limit),total:tools.length,unavailable:catalog.servers.filter(s=>s.status!=="connected").map(s=>s.name)}};
    }
    if(c.method==="bridge/result"){
      onlyKeys(p,["receiptId","offset"]);
      const id=textField(p.receiptId,"receiptId",36).toLowerCase();
      if(!UUID.test(id))reject("INVALID_ARGUMENT","Invalid receipt ID");
      if(p.offset!==undefined && typeof p.offset!=="number")reject("INVALID_ARGUMENT","offset must be a number");
      return {data:receipts.read(id,(p.offset as number|undefined)??0,this.policy(receipts))};
    }
    const server=this.config.servers[c.server!];
    if(!server)reject("UNKNOWN_SERVER","Server not configured");
    const opts={timeout:this.config.timeoutMs};
    try {
      switch(c.method){
        case "tools/list":{
          onlyKeys(p,["names","compact"]);if(p.compact!==undefined&&typeof p.compact!=="boolean")reject("INVALID_ARGUMENT","compact must be boolean");
          if(p.names!==undefined && (!Array.isArray(p.names)||!p.names.every(n=>typeof n==="string"))) reject("INVALID_ARGUMENT","names must be a string array");
          const {tools}=await this.inspect(c.server!,true);
          const selected=tools.filter(t=>permitted(server.allowTools,t.name)&&(!p.names||(p.names as string[]).includes(t.name)));
          return {data:{catalogHash:digest(selected),tools:p.compact?selected.map(t=>({name:t.name,description:t.description,annotations:t.annotations,schemaHash:digest({input:t.inputSchema,output:t.outputSchema})})):selected}};
        }
        case "tools/call":{
          onlyKeys(p,["name","arguments"]);
          const name=textField(p.name,"name",256);
          if(!permitted(server.allowTools,name))reject("DENIED","Tool is not explicitly enabled");
          const args=p.arguments??{};
          if(!isRecord(args))reject("INVALID_ARGUMENT","arguments must be an object");
          const session=await this.inspect(c.server!);
          if(!session.tools.some(t=>t.name===name))reject("UNKNOWN_TOOL","Tool is not advertised");
          // SDK validates against discovered input/output schemas. Do not retry an uncertain call.
          const result=await session.client.callTool({name,arguments:args},opts);
          if(!isRecord(result))return {data:result};
          return {data:result,isError:result.isError===true};
        }
        case "resources/list":{
          onlyKeys(p,[]);
          if(!server.allowResources.length)reject("DENIED","No resources enabled");
          const {client}=await this.get(c.server!);
          const resources=[];let cursor:string|undefined;const seen=new Set<string>();
          do{const page=await client.listResources(cursor?{cursor}:undefined,opts);resources.push(...page.resources);cursor=page.nextCursor??undefined;if(cursor){if(seen.has(cursor)||seen.size>=100)reject("CATALOG_LIMIT","Resource catalog pagination limit reached");seen.add(cursor);}}while(cursor);
          return {data:{resources:resources.filter(r=>permitted(server.allowResources,r.uri))}};
        }
        case "resources/read":{
          onlyKeys(p,["uri"]);
          const uri=textField(p.uri,"uri");
          if(!permitted(server.allowResources,uri))reject("DENIED","Resource is not explicitly enabled");
          return {data:await (await this.get(c.server!)).client.readResource({uri},opts)};
        }
        case "prompts/list":{
          onlyKeys(p,[]);
          if(!server.allowPrompts.length)reject("DENIED","No prompts enabled");
          const {client}=await this.get(c.server!);
          const prompts=[];let cursor:string|undefined;const seen=new Set<string>();
          do{const page=await client.listPrompts(cursor?{cursor}:undefined,opts);prompts.push(...page.prompts);cursor=page.nextCursor??undefined;if(cursor){if(seen.has(cursor)||seen.size>=100)reject("CATALOG_LIMIT","Prompt catalog pagination limit reached");seen.add(cursor);}}while(cursor);
          return {data:{prompts:prompts.filter(r=>permitted(server.allowPrompts,r.name))}};
        }
        case "prompts/get":{
          onlyKeys(p,["name","arguments"]);
          const name=textField(p.name,"name",256);
          if(!permitted(server.allowPrompts,name))reject("DENIED","Prompt is not explicitly enabled");
          const args=p.arguments??{};
          if(!isRecord(args)||!Object.values(args).every(v=>typeof v==="string"))reject("INVALID_ARGUMENT","Prompt arguments must be strings");
          return {data:await (await this.get(c.server!)).client.getPrompt({name,arguments:args as Record<string,string>},opts)};
        }
      }
    } catch(error) {
      if(!(error instanceof Rejected)) await this.drop(c.server!);
      throw error;
    }
  }
}
export async function authorize(config: Config,name: string,ask:(question:string)=>Promise<string>) {
  const server:ServerConfig|undefined=config.servers[name];
  if(!server?.url||!server.oauth)reject("CONFIG","Select an HTTP server with oauth enabled");
  let redirect:URL|undefined;
  const provider=new LocalOAuth(config.stateDir,name,server,url=>{redirect=url;});
  let client=new Client({name:"notion-mcp-bridge",version:"0.2.0"},{versionNegotiation:{mode:"auto"}});
  const transport=new StreamableHTTPClientTransport(new URL(server.url),{authProvider:provider,requestInit:{headers:server.headers}});
  try{
    try{await client.connect(transport,{timeout:config.timeoutMs});return;}
    catch(error){if(!(error instanceof UnauthorizedError)||!redirect)throw error;}
    console.log("Open this URL in your browser:\n"+redirect.href);
    const callback=new URL(await ask("Paste the final loopback callback URL (even if the browser reports connection refused): "));
    const expected=new URL(provider.redirectUrl);
    if(callback.origin!==expected.origin||callback.pathname!==expected.pathname||!provider.lastState||callback.searchParams.get("state")!==provider.lastState||!callback.searchParams.has("code"))reject("AUTH_FAILED","Invalid OAuth callback or state");
    await transport.finishAuth(callback.searchParams);
    await client.close().catch(()=>{});
    client=new Client({name:"notion-mcp-bridge",version:"0.2.0"},{versionNegotiation:{mode:"auto"}});
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url),{authProvider:provider,requestInit:{headers:server.headers}}),{timeout:config.timeoutMs});
  }finally{await client.close().catch(()=>{});}
}
