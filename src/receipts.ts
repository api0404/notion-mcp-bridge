import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { type Command, type Receipt, fail, fingerprint, receiptJson, reject } from "./protocol.js";

type Row = { fingerprint: string; state: string; result: string | null; updated: number };
export class Receipts {
  readonly db: DatabaseSync;
  constructor(dir: string, recover = true) {
    mkdirSync(dir,{recursive:true,mode:0o700});
    const path = join(dir,"receipts.sqlite");
    this.db = new DatabaseSync(path);
    chmodSync(path,0o600);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL, result TEXT, updated INTEGER NOT NULL);");
    if (recover) this.db.exec("UPDATE receipts SET state='unknown', updated=unixepoch()*1000 WHERE state='running'");
  }
  claim(command: Command): { fresh: true } | { fresh: false; receipt: string } {
    const fp = fingerprint(command);
    const changed = this.db.prepare("INSERT OR IGNORE INTO receipts VALUES (?,?,'running',NULL,?)").run(command.requestId,fp,Date.now()).changes;
    if (changed) return {fresh:true};
    const row = this.db.prepare("SELECT * FROM receipts WHERE id=?").get(command.requestId) as Row;
    if (row.fingerprint !== fp) return {fresh:false,receipt:receiptJson(fail(command.requestId,"REQUEST_ID_CONFLICT","This request ID was already used with different arguments"))};
    if (row.state === "running") return {fresh:false,receipt:receiptJson(fail(command.requestId,"IN_PROGRESS","The original request is still in progress","unknown"))};
    if (!row.result) return {fresh:false,receipt:receiptJson(fail(command.requestId,row.state === "unknown" ? "OUTCOME_UNKNOWN" : "RECEIPT_EXPIRED","Original response unavailable; the operation will not be executed again",row.state === "unknown" ? "unknown" : "error"))};
    return {fresh:false,receipt:row.result};
  }
  finish(receipt: Receipt): string {
    const result = receiptJson(receipt);
    const state = (JSON.parse(result) as Receipt).status;
    this.db.prepare("UPDATE receipts SET state=?, result=?, updated=? WHERE id=? AND state='running'").run(state,result,Date.now(),receipt.requestId);
    return result;
  }
  read(id: string, offset: number) {
    const row = this.db.prepare("SELECT * FROM receipts WHERE id=?").get(id) as Row | undefined;
    if (!row?.result || row.state === "running") reject("RECEIPT_UNAVAILABLE","Receipt unavailable or expired");
    const chars = Array.from(row.result);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > chars.length) reject("INVALID_ARGUMENT","Invalid offset");
    const end = Math.min(chars.length,offset+8000);
    return {receiptId:id,offset,chunk:chars.slice(offset,end).join(""),nextOffset:end < chars.length ? end : null,total:chars.length};
  }
  expire(days: number) {
    // Keep tombstones forever: expiry must never make a write executable again.
    this.db.prepare("UPDATE receipts SET result=NULL WHERE updated < ? AND state!='running' AND result IS NOT NULL").run(Date.now()-days*86400000);
  }
  close() { this.db.close(); }
}
