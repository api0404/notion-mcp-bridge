import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,rmSync } from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID,createHmac} from "node:crypto";
import {parseCommand,fingerprint,propertyResult,receiptJson} from "../dist/protocol.js";
import {Receipts} from "../dist/receipts.js";
import {rich,belongs} from "../dist/notion.js";
import {validSignature} from "../dist/worker.js";
import {McpPool} from "../dist/mcp.js";

const command=(requestId=randomUUID(),params={name:"echo",arguments:{message:"hi"}})=>parseCommand(JSON.stringify({requestId,server:"fixture",method:"tools/call",params}));
test("strict envelope and stable fingerprint",()=>{
  const id=randomUUID(),a=command(id,{name:"echo",arguments:{a:1,b:2}}),b=command(id,{arguments:{b:2,a:1},name:"echo"});
  assert.equal(fingerprint(a),fingerprint(b));
  assert.throws(()=>parseCommand(JSON.stringify({...a,unexpected:true})));
  assert.throws(()=>parseCommand('{"requestId":"not-uuid","method":"bridge/list"}'));
});
test("durable receipts, collision, recovery, paging, expiration",()=>{
  const dir=mkdtempSync(join(tmpdir(),"bridge-"));
  try{
    let db=new Receipts(dir);const c=command();assert.equal(db.claim(c).fresh,true);
    const large="🟢".repeat(30000);
    const result=db.finish({requestId:c.requestId,status:"success",data:large});
    assert.equal(db.claim(c).receipt,result);
    assert.match(db.claim(command(c.requestId,{name:"different"})).receipt,/REQUEST_ID_CONFLICT/);
    assert.equal(JSON.parse(propertyResult(result,c.requestId)).paged,true);
    let offset=0,all="";
    do{const p=db.read(c.requestId,offset);all+=p.chunk;offset=p.nextOffset;}while(offset!==null);
    assert.equal(all,result);
    const interrupted=command();db.claim(interrupted);db.close();
    db=new Receipts(dir);assert.match(db.claim(interrupted).receipt,/OUTCOME_UNKNOWN/);
    db.db.prepare("UPDATE receipts SET updated=0").run();db.expire(1);
    assert.match(db.claim(c).receipt,/RECEIPT_EXPIRED/);db.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test("Notion rich text and authenticated webhook",()=>{
  const s="a".repeat(1899)+"😀"+"z".repeat(4000);
  const chunks=rich(s);assert.equal(chunks.map(x=>x.text.content).join(""),s);
  assert.ok(chunks.every(x=>x.text.content.length<=1900));
  const body=Buffer.from('{"type":"page.created"}'),secret="test";
  const sig="sha256="+createHmac("sha256",secret).update(body).digest("hex");
  assert.equal(validSignature(body,sig,secret),true);
  assert.equal(validSignature(Buffer.concat([body,Buffer.from(" ")]),sig,secret),false);
  assert.equal(validSignature(body,"bad",secret),false);
  assert.equal(belongs({id:"x",properties:{},parent:{type:"data_source_id",data_source_id:"one"}},"two"),false);
});
test("real stdio MCP discovery, tool forwarding and allowlist",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"bridge-"));
  const db=new Receipts(dir);
  const pool=new McpPool({stateDir:dir,timeoutMs:10000,servers:{fixture:{command:process.execPath,args:[join(process.cwd(),"examples/echo-server.mjs")],allowTools:["echo"],allowResources:["demo://hello"],allowPrompts:["hello"]}}});
  try{
    const tools=await pool.dispatch({requestId:randomUUID(),server:"fixture",method:"tools/list",params:{}},db);
    assert.deepEqual(tools.data.tools.map(t=>t.name),["echo"]);
    const r=await pool.dispatch(command(),db);assert.equal(r.data.content[0].text,"hi");
    await assert.rejects(pool.dispatch(command(randomUUID(),{name:"blocked"}),db),/not explicitly enabled/);
    const resource=await pool.dispatch({requestId:randomUUID(),server:"fixture",method:"resources/read",params:{uri:"demo://hello"}},db);assert.equal(resource.data.contents[0].text,"Hello");
    const prompt=await pool.dispatch({requestId:randomUUID(),server:"fixture",method:"prompts/get",params:{name:"hello"}},db);assert.equal(prompt.data.messages[0].content.text,"Hello");
  }finally{await pool.close();db.close();rmSync(dir,{recursive:true,force:true});}
});
