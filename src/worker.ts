import { createServer } from "node:http";
import { createHmac,timingSafeEqual } from "node:crypto";
import { type Config } from "./config.js";
import { Notion, type Page, argumentsOf, belongs } from "./notion.js";
import { McpPool } from "./mcp.js";
import { Receipts } from "./receipts.js";
import { parseCommand, type Receipt, fail, propertyResult, Rejected, UUID, receiptJson } from "./protocol.js";

export function validSignature(body:Buffer,signature:unknown,secret:string){
  if(typeof signature!=="string"||!/^sha256=[0-9a-f]{64}$/.test(signature))return false;
  const expected="sha256="+createHmac("sha256",secret).update(body).digest("hex");
  return timingSafeEqual(Buffer.from(expected),Buffer.from(signature));
}
export class Worker {
  private jobs=new Set<string>();
  private queue=new Map<string,Page|undefined>();
  private active=new Set<Promise<void>>();
  private byRequest=new Map<string,Promise<string>>();
  private polling=false;
  private stopped=false;
  private timer?:NodeJS.Timeout;
  private http?:ReturnType<typeof createServer>;
  private source:string;
  private database:string;
  constructor(private config:Config,private notion:Notion,private pool:McpPool,private receipts:Receipts){
    const s=notion.state();this.source=s.dataSourceId;this.database=s.databaseId;
  }
  private enqueue(id:string,page?:Page){
    if(this.stopped||this.jobs.has(id)||!UUID.test(id)||this.queue.size>=1000)return;
    this.queue.set(id,page);this.drain();
  }
  private drain(){
    while(!this.stopped&&this.active.size<this.config.concurrency&&this.queue.size){
      const [id,page]=this.queue.entries().next().value!;
      this.queue.delete(id);this.jobs.add(id);
      const task=this.process(id,page).catch(()=>console.error("Command processing failed; polling will recover the receipt")).finally(()=>{
        this.jobs.delete(id);this.active.delete(task);this.drain();
      });
      this.active.add(task);
    }
  }
  private async process(id:string,page?:Page){
    // Re-fetch even when found by polling to avoid executing a stale/cancelled row.
    const row=await this.notion.get(id);
    if(!belongs(row,this.source,this.database)||!row.properties.Submitted?.checkbox)return;
    let c;
    try{c=parseCommand(argumentsOf(row));}
    catch(e){
      await this.notion.status(id,"Error",receiptJson(fail("",e instanceof Rejected?e.code:"INVALID_COMMAND",e instanceof Rejected?e.message:"Invalid command")));return;
    }
    const ongoing=this.byRequest.get(c.requestId);
    if(ongoing){await ongoing; }
    const claim=this.receipts.claim(c);
    let result:string;
    if(!claim.fresh)result=claim.receipt;
    else{
      const run=async()=>{
        let receipt:Receipt;
        try{
          await this.notion.status(id,"Running");
          const response=await this.pool.dispatch(c,this.receipts);
          receipt={requestId:c.requestId,status:response.isError?"error":"success",data:response.data};
        }catch(e){
          receipt=e instanceof Rejected?fail(c.requestId,e.code,e.message):fail(c.requestId,"UPSTREAM_FAILURE","Execution or transport failed. Inspect the upstream state before retrying.",c.method==="tools/call"?"unknown":"error");
        }
        return this.receipts.finish(receipt);
      };
      const promise=run();this.byRequest.set(c.requestId,promise);
      try{result=await promise;}finally{this.byRequest.delete(c.requestId);}
    }
    const status=(JSON.parse(result) as Receipt).status;
    await this.notion.status(id,status==="success"?"Success":status==="unknown"?"Unknown":"Error",propertyResult(result,c.requestId));
  }
  async poll(){
    if(this.polling||this.stopped)return;this.polling=true;
    try{for await(const row of this.notion.pending(this.source))this.enqueue(row.id,row);}
    catch{console.error("Notion polling failed; will try again on next interval");}
    finally{this.polling=false;}
  }
  start(){
    this.receipts.expire(this.config.retentionDays);
    void this.poll();
    this.timer=setInterval(()=>{this.receipts.expire(this.config.retentionDays);void this.poll();},this.config.pollMs);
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
          if(typeof event.type==="string"&&["page.created","page.properties_updated","page.content_updated"].includes(event.type)&&event.entity?.type==="page"&&typeof event.entity.id==="string")this.enqueue(event.entity.id);
          // Source membership and Submitted are always verified using Notion API.
          res.writeHead(204).end();
        }catch{res.writeHead(400).end();}
      });
      this.http.requestTimeout=10000;
      this.http.on("error",()=>console.error("Webhook listener failed; polling remains active"));
      this.http.listen(w.port,w.host);
    }
  }
  async stop(){
    this.stopped=true;if(this.timer)clearInterval(this.timer);
    this.http?.close();this.queue.clear();
    await Promise.allSettled([...this.active]);await this.pool.close();this.receipts.close();
  }
}
