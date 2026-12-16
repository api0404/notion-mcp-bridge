import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { type Command, type Receipt, fail, fingerprint, receiptJson, reject } from "./protocol.js";

type Row = { fingerprint: string; state: string; result: string | null; updated: number; policy: string };
export class Receipts {
  readonly db: DatabaseSync;
  constructor(dir: string, recover = true) {
    mkdirSync(dir,{recursive:true,mode:0o700});
    const path = join(dir,"receipts.sqlite");
    this.db = new DatabaseSync(path);
    chmodSync(path,0o600);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL, result TEXT, updated INTEGER NOT NULL);");
    const columns=this.db.prepare("PRAGMA table_info(receipts)").all();
    if(!columns.some(c=>c.name==="policy"))this.db.exec("ALTER TABLE receipts ADD COLUMN policy TEXT NOT NULL DEFAULT ''");
    this.db.exec(`CREATE TABLE IF NOT EXISTS bridge_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (id INTEGER PRIMARY KEY, page TEXT NOT NULL, server TEXT NOT NULL, action TEXT NOT NULL, kind TEXT NOT NULL, trigger TEXT NOT NULL, started INTEGER NOT NULL, execution INTEGER NOT NULL, status TEXT NOT NULL, code TEXT, replay INTEGER NOT NULL, bytes INTEGER NOT NULL, ack INTEGER, args_hash TEXT NOT NULL, result_hash TEXT);
      CREATE INDEX IF NOT EXISTS attempts_started ON attempts(started);
      CREATE TABLE IF NOT EXISTS acknowledgements (page TEXT PRIMARY KEY, args_hash TEXT NOT NULL, result_hash TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, acknowledged INTEGER NOT NULL, checked INTEGER NOT NULL DEFAULT 0);`);
    if (recover) this.db.exec("DELETE FROM receipts WHERE state='reserved'; UPDATE receipts SET state='unknown', updated=unixepoch()*1000 WHERE state='running'");
  }
  claim(command: Command, policy = "", reserve = false): { fresh: true } | { fresh: false; receipt: string } {
    const fp = fingerprint(command);
    const changed = this.db.prepare("INSERT OR IGNORE INTO receipts (id,fingerprint,state,result,updated,policy) VALUES (?,?,?,NULL,?,?)").run(command.requestId,fp,reserve?"reserved":"running",Date.now(),policy).changes;
    if (changed) return {fresh:true};
    const row = this.db.prepare("SELECT * FROM receipts WHERE id=?").get(command.requestId) as Row;
    if (row.fingerprint !== fp) return {fresh:false,receipt:receiptJson(fail(command.requestId,"REQUEST_ID_CONFLICT","This request ID was already used with different arguments"))};
    if (row.policy !== policy) return {fresh:false,receipt:receiptJson(fail(command.requestId,"POLICY_CHANGED","Access policy changed; original receipt cannot be disclosed. Do not retry an uncertain write under a new ID."))};
    if (row.state === "running" || row.state === "reserved") return {fresh:false,receipt:receiptJson(fail(command.requestId,"IN_PROGRESS","The original request is still in progress","unknown"))};
    if (!row.result) return {fresh:false,receipt:receiptJson(fail(command.requestId,row.state === "unknown" ? "OUTCOME_UNKNOWN" : "RECEIPT_EXPIRED","Original response unavailable; the operation will not be executed again",row.state === "unknown" ? "unknown" : "error"))};
    return {fresh:false,receipt:row.result};
  }
  release(id:string, policy:string) { this.db.prepare("DELETE FROM receipts WHERE id=? AND policy=? AND state='reserved'").run(id,policy); }
  beginDispatch(id:string,policy:string){
    if(!this.db.prepare("UPDATE receipts SET state='running',updated=? WHERE id=? AND policy=? AND state='reserved'").run(Date.now(),id,policy).changes)throw Error("Dispatch reservation lost");
  }
  finish(receipt: Receipt): string {
    const result = receiptJson(receipt);
    const state = (JSON.parse(result) as Receipt).status;
    this.db.prepare("UPDATE receipts SET state=?, result=?, updated=? WHERE id=? AND state='running'").run(state,result,Date.now(),receipt.requestId);
    return result;
  }
  read(id: string, offset: number, policy = "") {
    const row = this.db.prepare("SELECT * FROM receipts WHERE id=?").get(id) as Row | undefined;
    if (!row?.result || row.state === "running") reject("RECEIPT_UNAVAILABLE","Receipt unavailable or expired");
    if(row.policy!==policy)reject("POLICY_CHANGED","Receipt access policy changed");
    const chars = Array.from(row.result);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > chars.length) reject("INVALID_ARGUMENT","Invalid offset");
    const end = Math.min(chars.length,offset+8000);
    return {receiptId:id,offset,chunk:chars.slice(offset,end).join(""),nextOffset:end < chars.length ? end : null,total:chars.length};
  }
  expire(days: number) {
    // Keep tombstones forever: expiry must never make a write executable again.
    this.db.prepare("UPDATE receipts SET result=NULL WHERE updated < ? AND state NOT IN ('running','reserved') AND result IS NOT NULL").run(Date.now()-days*86400000);
  }
  policyRevision(hash:string):string {
    const saved=this.state("policyHash");let revision=Number(this.state("policyRevision")??0);
    if(saved!==hash){revision++;this.db.exec("BEGIN IMMEDIATE");try{this.setState("policyHash",hash);this.setState("policyRevision",String(revision));this.db.exec("COMMIT");}catch(e){this.db.exec("ROLLBACK");throw e;}}
    return hash+":"+revision;
  }
  state(key:string):string|undefined { return (this.db.prepare("SELECT value FROM bridge_state WHERE key=?").get(key) as {value:string}|undefined)?.value; }
  setState(key:string,value:string){this.db.prepare("INSERT INTO bridge_state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key,value);}
  attempt(a:{page:string;server:string;action:string;kind:string;trigger:string;started:number;execution:number;status:string;code?:string;replay:boolean;bytes:number;argsHash:string;resultHash:string}){
    return Number(this.db.prepare("INSERT INTO attempts(page,server,action,kind,trigger,started,execution,status,code,replay,bytes,args_hash,result_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(a.page,a.server,a.action,a.kind,a.trigger,a.started,a.execution,a.status,a.code??null,+a.replay,a.bytes,a.argsHash,a.resultHash).lastInsertRowid);
  }
  acknowledge(id:number,page:string,argsHash:string,resultHash:string,kind:string,status:string,ms:number){
    this.db.exec("BEGIN IMMEDIATE");
    try{this.db.prepare("UPDATE attempts SET ack=? WHERE id=?").run(ms,id);
      this.db.prepare("INSERT INTO acknowledgements(page,args_hash,result_hash,kind,status,acknowledged,checked) VALUES (?,?,?,?,?,?,0) ON CONFLICT(page) DO UPDATE SET args_hash=excluded.args_hash,result_hash=excluded.result_hash,kind=excluded.kind,status=excluded.status,acknowledged=excluded.acknowledged,checked=0").run(page,argsHash,resultHash,kind,status,Date.now());
      this.db.exec("COMMIT");
    }catch(e){this.db.exec("ROLLBACK");throw e;}
  }
  diagnostics(days=7){
    const rows=this.db.prepare("SELECT server,action,kind,trigger,started,execution,status,code,replay,bytes,ack FROM attempts WHERE started>=? ORDER BY started").all(Date.now()-days*86400000);
    const percentile=(xs:number[],p:number)=>{xs.sort((a,b)=>a-b);return xs.length?xs[Math.ceil(xs.length*p)-1]:null;};
    const summarize=(rs:typeof rows)=>({attempts:rs.length,success:rs.filter(r=>r.status==="success"&&r.ack!==null).length,unacknowledged:rs.filter(r=>r.ack===null).length,errors:rs.filter(r=>r.status!=="success").length,replays:rs.filter(r=>r.replay===1).length,webhooks:rs.filter(r=>r.trigger==="webhook").length,executionP50:percentile(rs.map(r=>Number(r.execution)),.5),executionP95:percentile(rs.map(r=>Number(r.execution)),.95),executionP99:percentile(rs.map(r=>Number(r.execution)),.99),ackP50:percentile(rs.filter(r=>r.ack!==null).map(r=>Number(r.ack)),.5)});
    const groups=(key:"server"|"action"|"code")=>Object.fromEntries([...new Set(rows.map(r=>String(r[key]??"none")))].map(k=>[k,summarize(rows.filter(r=>String(r[key]??"none")===k))]));
    return {days,...summarize(rows),byServer:groups("server"),byAction:groups("action"),byError:groups("code"),daily:Object.fromEntries([...new Set(rows.map(r=>new Date(Number(r.started)).toISOString().slice(0,10)))].map(day=>[day,summarize(rows.filter(r=>new Date(Number(r.started)).toISOString().slice(0,10)===day))]))};
  }
  cleanupCandidates(policy:{readDays:number;writeDays:number;errorDays:number}){
    const now=Date.now();return this.db.prepare("SELECT * FROM acknowledgements WHERE acknowledged < ? - 86400000 * CASE WHEN status!='success' THEN ? WHEN kind='read' THEN ? ELSE ? END AND checked < ? ORDER BY acknowledged LIMIT 10").all(now,policy.errorDays,policy.readDays,policy.writeDays,now-86400000) as {page:string;args_hash:string;result_hash:string}[];
  }
  checked(page:string,removed:boolean){if(removed)this.db.prepare("DELETE FROM acknowledgements WHERE page=?").run(page);else this.db.prepare("UPDATE acknowledgements SET checked=? WHERE page=?").run(Date.now(),page);}
  pruneDiagnostics(){this.db.prepare("DELETE FROM attempts WHERE started<?").run(Date.now()-365*86400000);}
  close() { this.db.close(); }
}
