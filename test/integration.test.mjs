import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtempSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID,randomBytes} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {McpPool} from "../dist/mcp.js";
import {Receipts} from "../dist/receipts.js";
import {Worker} from "../dist/worker.js";
import {LocalOAuth} from "../dist/oauth.js";
import {parseCommand} from "../dist/protocol.js";

const temp=()=>mkdtempSync(join(tmpdir(),"bridge-integration-"));
const command=(id=randomUUID())=>({requestId:id,server:"remote",method:"tools/call",params:{name:"echo",arguments:{message:"hello"}}});
async function until(predicate){
  const end=Date.now()+5000;
  while(!predicate()&&Date.now()<end)await sleep(20);
  assert.ok(predicate(),"Condition timed out");
}
test("HTTP MCP discovery and forwarding with configured Authorization header",async()=>{
  let toolCalls=0,authenticated=0;
  const server=createServer(async(req,res)=>{
    if(req.headers.authorization!=="Bearer fixture-token"){res.writeHead(401).end();return;}
    authenticated++;
    if(req.method!=="POST"){res.writeHead(405).end();return;}
    let body="";for await(const chunk of req)body+=chunk;
    const r=JSON.parse(body);
    if(r.id===undefined){res.writeHead(202).end();return;}
    let result,error;
    switch(r.method){
      case "initialize":result={protocolVersion:"2025-11-25",capabilities:{tools:{}},serverInfo:{name:"http-fixture",version:"1"}};break;
      case "tools/list":result=r.params?.cursor?{tools:[{name:"echo",inputSchema:{type:"object",properties:{message:{type:"string"}},required:["message"]}}]}:{tools:[{name:"hidden",inputSchema:{type:"object"}}],nextCursor:"second"};break;
      case "tools/call":toolCalls++;result={content:[{type:"text",text:r.params.arguments.message}]};break;
      default:error={code:-32601,message:"Method not found"};
    }
    res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({jsonrpc:"2.0",id:r.id,...(error?{error}:{result})}));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const dir=temp(),db=new Receipts(dir);
  const pool=new McpPool({stateDir:dir,timeoutMs:8000,servers:{remote:{url:"http://127.0.0.1:"+server.address().port+"/mcp",headers:{Authorization:"Bearer fixture-token"},allowTools:["echo"],allowResources:[],allowPrompts:[]}}});
  try{
    const list=await pool.dispatch({requestId:randomUUID(),server:"remote",method:"tools/list",params:{}},db);
    assert.deepEqual(list.data.tools.map(t=>t.name),["echo"]);
    const r=await pool.dispatch(command(),db);
    assert.equal(r.data.content[0].text,"hello");
    assert.equal(toolCalls,1);assert.ok(authenticated>=3);
  }finally{await pool.close();db.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});}
});
test("worker recovers a failed Notion acknowledgement, rejects foreign pages and deduplicates concurrent rows",async()=>{
  const dir=temp(),db=new Receipts(dir),source=randomUUID(),foreignSource=randomUUID(),original=command();
  const makePage=(c,ds=source)=>({id:randomUUID(),parent:{type:"data_source_id",data_source_id:ds},properties:{Submitted:{checkbox:true},Arguments:{rich_text:[{plain_text:JSON.stringify(c)}]}}});
  const first=makePage(original),duplicate=makePage(original),foreign=makePage(command(),foreignSource);
  const pages=new Map([first,duplicate,foreign].map(p=>[p.id,p]));
  let calls=0,patchFailed=false;
  const notion={
    state:()=>({dataSourceId:source,databaseId:""}),
    get:async id=>structuredClone(pages.get(id)),
    async *pending(){for(const p of pages.values())if(p.properties.Submitted.checkbox)yield structuredClone(p);},
    status:async(id,status,result)=>{
      if(id===first.id&&result&&!patchFailed){patchFailed=true;throw Error("Simulated Notion outage");}
      const p=pages.get(id);p.status=status;
      if(result){p.result=JSON.parse(result);p.properties.Submitted.checkbox=false;}
    }
  };
  const pool={dispatch:async()=>{calls++;await sleep(50);return {data:{content:[{type:"text",text:"saved"}]}};},close:async()=>{}};
  const worker=new Worker({concurrency:3,serverConcurrency:3,pollMs:3000,retentionDays:30},notion,pool,db);
  try{
    await worker.poll();await until(()=>patchFailed&&!!duplicate.result);
    assert.equal(calls,1);
    assert.equal(first.properties.Submitted.checkbox,true);
    await worker.poll();await until(()=>!!first.result);
    assert.equal(calls,1);
    assert.deepEqual(first.result,duplicate.result);
    assert.equal(foreign.result,undefined);
    assert.equal(first.result.status,"success");
  }finally{await worker.stop();rmSync(dir,{recursive:true,force:true});}
});
test("OAuth credentials are encrypted and round-trip without exposing the token",()=>{
  const dir=temp(),previous=process.env.BRIDGE_OAUTH_KEY;
  process.env.BRIDGE_OAUTH_KEY=randomBytes(32).toString("base64");
  try{
    const server={url:"https://example.test/mcp",oauth:{}};
    const provider=new LocalOAuth(dir,"remote",server,()=>{});
    provider.saveTokens({access_token:"private-access-token",token_type:"Bearer",refresh_token:"private-refresh-token"});
    provider.saveCodeVerifier("secret-verifier");
    assert.ok(!readFileSync(provider.path,"utf8").includes("private-access-token"));
    const reloaded=new LocalOAuth(dir,"remote",server,()=>{});
    assert.equal(reloaded.tokens().refresh_token,"private-refresh-token");
    assert.equal(reloaded.codeVerifier(),"secret-verifier");
    reloaded.invalidateCredentials("tokens");
    assert.equal(new LocalOAuth(dir,"remote",server,()=>{}).tokens(),undefined);
  }finally{
    if(previous===undefined)delete process.env.BRIDGE_OAUTH_KEY;else process.env.BRIDGE_OAUTH_KEY=previous;
    rmSync(dir,{recursive:true,force:true});
  }
});
test("deep JSON arguments are rejected before fingerprinting",()=>{
  const c=command();c.params.arguments={nested:[]};
  let nested=c.params.arguments.nested;
  for(let i=0;i<80;i++){nested.push([]);nested=nested[0];}
  assert.throws(()=>parseCommand(JSON.stringify(c)),/too complex/);
});
