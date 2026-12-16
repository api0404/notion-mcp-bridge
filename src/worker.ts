import { createServer } from "node:http";
import { createHmac,timingSafeEqual } from "node:crypto";
import { type Config } from "./config.js";
import { Notion, argumentsOf, belongs } from "./notion.js";
import { McpPool } from "./mcp.js";
import { Receipts } from "./receipts.js";
import { parseCommand, type Receipt, type Command, fail, propertyResult, Rejected, UUID, receiptJson, digest } from "./protocol.js";

export function validSignature(body:Buffer,signature:unknown,secret:string){
  if(typeof signature!=="string"||!/^sha256=[0-9a-f]{64}$/.test(signature))return false;
  const expected="sha256="+createHmac("sha256",secret).update(body).digest("hex");
  return timingSafeEqual(Buffer.from(expected),Buffer.from(signature));
}
type Job={id:string;trigger:string;lane?:string};
export class Worker {
  private jobs=new Set<string>();
  private queue=new Map<string,Job>();
  private active=new Set<Promise<void>>();
  private lanes=new Map<string,number>();
  private byRequest=new Map<string,Promise<string>>();
  private polling=false;private followUp=false;private stopped=false;
  private timer?:NodeJS.Timeout;private maintenanceTimer?:NodeJS.Timeout;private maintenance?:Promise<void>;
  private pollTask?:Promise<void>;private http?:ReturnType<typeof createServer>;
  private source:string;private database:string;
  constructor(private config:Config,private notion:Notion,private pool:McpPool,private receipts:Receipts){
    const s=notion.state();this.source=s.dataSourceId;this.database=s.databaseId;
  }
  reload(next:Config){
    if(this.active.size||this.byRequest.size||this.queue.size)throw Error("Worker busy; retry reload when idle");
    const strip=(c:Config)=>({...c,servers:Object.fromEntries(Object.entries(c.servers).map(([name,s])=>[name,{...s,allowTools:[],allowResources:[],allowPrompts:[]}]))});
    if(digest(strip(next))!==digest(strip(this.config)))throw Error("Only allowlists can be reloaded; restart for other changes");
    this.config.servers=next.servers;this.pool.policy?.(this.receipts);
  }
  private enqueue(id:string,trigger:string,raw?:string){
    if(this.stopped||this.jobs.has(id)||!UUID.test(id)||this.queue.size>=1000)return;
    const job:Job={id,trigger};
    if(raw!==undefined){try{job.lane=parseCommand(raw).server??"@bridge";}catch{job.lane="@invalid";}}
    const old=this.queue.get(id);if(!old||raw!==undefined)this.queue.set(id,job);
    this.drain();
  }
  private drain(){
    while(!this.stopped&&this.active.size<this.config.concurrency&&this.queue.size){
      const job=[...this.queue.values()].find(j=>!j.lane||(this.lanes.get(j.lane)??0)<(this.config.serverConcurrency??1));
      if(!job)return;
      this.queue.delete(job.id);this.jobs.add(job.id);
      if(job.lane)this.lanes.set(job.lane,(this.lanes.get(job.lane)??0)+1);
      const task=this.process(job).catch(()=>console.error("Command processing failed; polling will reconcile")).finally(()=>{
        if(job.lane)this.lanes.set(job.lane,(this.lanes.get(job.lane)??1)-1);
        this.jobs.delete(job.id);this.active.delete(task);this.drain();
      });this.active.add(task);
    }
  }
  private async unchanged(id:string,raw:string){
    const row=await this.notion.get(id);
    return belongs(row,this.source,this.database)&&row.properties.Submitted?.checkbox===true&&argumentsOf(row)===raw;
  }
  private async process(job:Job){
    const {id}=job;
    const row=await this.notion.get(id);
    if(!belongs(row,this.source,this.database)||!row.properties.Submitted?.checkbox)return;
    const raw=argumentsOf(row);
    let c:Command;
    try{c=parseCommand(raw);}catch(e){
      if(await this.unchanged(id,raw))await this.notion.status(id,"Error",receiptJson(fail("",e instanceof Rejected?e.code:"INVALID_COMMAND",e instanceof Rejected?e.message:"Invalid command")));
      return;
    }
    const lane=c.server??"@bridge";
    if(job.lane!==lane){this.queue.set(id,{id,trigger:job.trigger,lane});return;}
    const started=Date.now(),policy=this.pool.policy?.(this.receipts)??"";
    if(!await this.unchanged(id,raw))return;
    const kind=await (this.pool.classify?.(c)??Promise.resolve("unknown" as const));
    const pending=this.byRequest.get(c.requestId);if(pending)await pending.catch(()=>{});
    if(!await this.unchanged(id,raw))return;
    // Re-check the in-flight map after asynchronous page I/O.
    const concurrent=this.byRequest.get(c.requestId);if(concurrent)await concurrent.catch(()=>{});
    const claim=this.receipts.claim(c,policy,true);
    let result:string;
    if(!claim.fresh)result=claim.receipt;
    else{
      const run=async()=>{
        try{
          await this.notion.status(id,"Running");
          if(!await this.unchanged(id,raw)){this.receipts.release(c.requestId,policy);throw new Rejected("SUBMISSION_CHANGED","Submission changed before dispatch");}
        }
        catch(e){this.receipts.release(c.requestId,policy);this.receipts.attempt({page:id,server:c.server??"bridge",action:c.method,kind,trigger:job.trigger,started,execution:Date.now()-started,status:"transport_error",code:"NOTION_PRE_DISPATCH",replay:false,bytes:0,argsHash:digest(raw),resultHash:""});throw e;}
        this.receipts.beginDispatch(c.requestId,policy);
        let receipt:Receipt;
        try{
          const response=await this.pool.dispatch(c,this.receipts);
          receipt={requestId:c.requestId,status:response.isError?"error":"success",data:response.data};
        }catch(e){
          receipt=e instanceof Rejected?fail(c.requestId,e.code,e.message):fail(c.requestId,"UPSTREAM_FAILURE","Execution or transport failed. Inspect upstream state before retrying.",c.method==="tools/call"?"unknown":"error");
        }
        return this.receipts.finish(receipt);
      };
      const promise=run();this.byRequest.set(c.requestId,promise);
      try{result=await promise;}finally{this.byRequest.delete(c.requestId);}
    }
    const receipt=JSON.parse(result) as Receipt;
    const published=propertyResult(result,c.requestId);
    const attempt=this.receipts.attempt({page:id,server:c.server??"bridge",action:c.method==="tools/call"?(typeof c.params.name==="string"&&/^[a-zA-Z0-9_.-]{1,256}$/.test(c.params.name)?c.params.name:"invalid_tool"):c.method,kind,trigger:job.trigger,started,execution:Date.now()-started,status:receipt.status,code:receipt.error?.code,replay:!claim.fresh,bytes:Buffer.byteLength(published),argsHash:digest(raw),resultHash:digest(published)});
    const ackStart=Date.now();
    if(!await this.unchanged(id,raw))return;
    await this.notion.status(id,receipt.status==="success"?"Success":receipt.status==="unknown"?"Unknown":"Error",published);
    this.receipts.acknowledge(attempt,id,digest(raw),digest(published),kind,receipt.status,Date.now()-ackStart);
  }
  async poll(){
    if(this.stopped)return;
    if(this.polling){this.followUp=true;return;}
    this.polling=true;
    const task=(async()=>{try{for await(const row of this.notion.pending(this.source))this.enqueue(row.id,"poll",argumentsOf(row));}
      catch{console.error("Notion polling failed; will try again on next interval");}
      finally{this.polling=false;}})();
    this.pollTask=task;await task;
    if(this.followUp&&!this.stopped){this.followUp=false;await this.poll();}
  }
  private async maintain(){
    this.receipts.expire(this.config.retentionDays);this.receipts.pruneDiagnostics();
    if(this.config.cleanup)for(const item of this.receipts.cleanupCandidates(this.config.cleanup)){
      if(this.stopped)break;
      try{
        const page=await this.notion.get(item.page);
        if(!belongs(page,this.source,this.database)||page.properties.Submitted?.checkbox!==false||digest(argumentsOf(page))!==item.args_hash){this.receipts.checked(item.page,false);continue;}
        const result=(page.properties.Result?.rich_text??[]).map(r=>r.plain_text??r.text?.content??"").join("");
        if(digest(result)!==item.result_hash){this.receipts.checked(item.page,false);continue;}
        await this.notion.trash(item.page);this.receipts.checked(item.page,true);
      }catch{this.receipts.checked(item.page,false);}
    }
    if(this.config.diagnosticsPage)await this.notion.updateDiagnostics(this.receipts.diagnostics()).catch(()=>console.error("Diagnostics publication failed"));
  }
  start(){
    const maintenance=()=>{if(!this.maintenance)this.maintenance=this.maintain().catch(()=>console.error("Maintenance failed")).finally(()=>{this.maintenance=undefined;});};
    maintenance();void this.poll();
    this.timer=setInterval(()=>void this.poll(),this.config.pollMs);
    this.maintenanceTimer=setInterval(maintenance,15*60_000);
    const w=this.config.webhook;
    if(w){
      this.http=createServer(async(req,res)=>{
        if(req.method!=="POST"||req.url!=="/webhook"){res.writeHead(404).end();return;}
        try{
          const chunks:Buffer[]=[];let size=0;
          for await(const chunk of req){const b=Buffer.from(chunk);size+=b.length;if(size>65536){res.writeHead(413).end();return;}chunks.push(b);}
          const body=Buffer.concat(chunks);
          if(!validSignature(body,req.headers["x-notion-signature"],w.secret)){res.writeHead(401).end();return;}
          const event=JSON.parse(body.toString("utf8"));
          if(["page.created","page.properties_updated","page.content_updated"].includes(event.type)&&event.entity?.type==="page"&&typeof event.entity.id==="string")this.enqueue(event.entity.id,"webhook");
          else if(event.type==="data_source.content_updated"&&event.entity?.type==="data_source"&&typeof event.entity.id==="string"&&event.entity.id.replace(/-/g,"")===this.source.replace(/-/g,""))void this.poll();
          res.writeHead(204).end();
        }catch{res.writeHead(400).end();}
      });
      this.http.requestTimeout=10000;
      this.http.on("error",()=>console.error("Webhook listener failed; polling remains active"));
      this.http.listen(w.port,w.host);
    }
  }
  async stop(){
    this.stopped=true;if(this.timer)clearInterval(this.timer);if(this.maintenanceTimer)clearInterval(this.maintenanceTimer);
    this.http?.close();this.queue.clear();
    await Promise.allSettled([...this.active,...(this.pollTask?[this.pollTask]:[]),...(this.maintenance?[this.maintenance]:[])]);await this.pool.close();this.receipts.close();
  }
}
