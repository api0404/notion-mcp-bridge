import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {Receipts} from "../dist/receipts.js";
import {Worker} from "../dist/worker.js";
import {parseCommand,digest} from "../dist/protocol.js";
test("policy change protects receipts and preserves tombstones",()=>{
  const dir=mkdtempSync(join(tmpdir(),"bridge-policy-"));const db=new Receipts(dir);
  try{
    const c=parseCommand(JSON.stringify({requestId:randomUUID(),server:"x",method:"tools/call",params:{name:"write"}}));
    assert.equal(db.claim(c,"a").fresh,true);
    db.finish({requestId:c.requestId,status:"success",data:"secret"});
    assert.match(db.claim(c,"b").receipt,/POLICY_CHANGED/);
    assert.throws(()=>db.read(c.requestId,0,"b"),/policy changed/);
    assert.equal(db.claim(c,"a").fresh,false);
    assert.notEqual(db.policyRevision("a"),db.policyRevision("b"));
    const revision=db.policyRevision("a");assert.equal(db.policyRevision("a"),revision);
    const second={...c,requestId:randomUUID()};db.claim(second,"a",true);db.release(second.requestId,"a");assert.equal(db.claim(second,"a").fresh,true);
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test("diagnostics distinguish unacknowledged execution; cleanup only tracks acknowledged rows",()=>{
  const dir=mkdtempSync(join(tmpdir(),"bridge-diag-"));const db=new Receipts(dir);
  try{
    const a={page:randomUUID(),server:"x",action:"get",kind:"read",trigger:"webhook",started:Date.now(),execution:40,status:"success",replay:false,bytes:10,argsHash:digest("args"),resultHash:digest("result")};
    const id=db.attempt(a);assert.equal(db.diagnostics().unacknowledged,1);
    db.acknowledge(id,a.page,a.argsHash,a.resultHash,a.kind,a.status,100);
    assert.equal(db.diagnostics().success,1);assert.equal(db.diagnostics().ackP50,100);
    db.db.prepare("UPDATE acknowledgements SET acknowledged=0").run();
    assert.equal(db.cleanupCandidates({readDays:1,writeDays:7,errorDays:30})[0].page,a.page);
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test("pre-dispatch Notion failure does not consume request; changed row is not acknowledged",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"bridge-worker-"));const db=new Receipts(dir),source=randomUUID(),id=randomUUID(),requestId=randomUUID();
  const raw=JSON.stringify({requestId,server:"x",method:"tools/call",params:{name:"write"}});
  const row={id,parent:{type:"data_source_id",data_source_id:source},properties:{Submitted:{checkbox:true},Arguments:{rich_text:[{plain_text:raw}]}}};
  let calls=0,failed=false,ack=0;
  const notion={state:()=>({dataSourceId:source,databaseId:""}),get:async()=>structuredClone(row),async *pending(){yield structuredClone(row);},status:async(id,status,result)=>{
    if(status==="Running"&&!failed){failed=true;throw Error("Notion unavailable");}
    if(result){ack++;row.properties.Submitted.checkbox=false;}
  }};
  const pool={dispatch:async()=>{calls++;row.properties.Arguments.rich_text[0].plain_text=raw+" ";return {data:{ok:true}};},close:async()=>{}};
  const worker=new Worker({concurrency:2,pollMs:3000,retentionDays:30},notion,pool,db);
  try{
    await worker.poll();await sleep(50);assert.equal(failed,true);assert.equal(calls,0);
    await worker.poll();await sleep(50);assert.equal(calls,1);assert.equal(ack,0);
    await worker.poll();await sleep(50);assert.equal(calls,1);assert.equal(ack,1);
  }finally{await worker.stop();rmSync(dir,{recursive:true,force:true});}
});

test("crash recovery only reopens reservations that never crossed dispatch boundary",()=>{
  const dir=mkdtempSync(join(tmpdir(),"bridge-reserved-"));
  let db=new Receipts(dir);
  const c={requestId:randomUUID(),server:"x",method:"tools/call",params:{name:"write"}},dispatched={...c,requestId:randomUUID()};
  try{
    db.claim(c,"a",true);db.claim(dispatched,"a",true);db.beginDispatch(dispatched.requestId,"a");
    db.close();db=new Receipts(dir);
    assert.equal(db.claim(c,"a",true).fresh,true);
    assert.match(db.claim(dispatched,"a",true).receipt,/OUTCOME_UNKNOWN/);
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
