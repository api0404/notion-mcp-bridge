#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { existsSync, readFileSync, mkdirSync, openSync, writeFileSync, closeSync, unlinkSync } from "node:fs";
import { resolve,join } from "node:path";
import { readConfig,makeConfig,privateWrite } from "./config.js";
import { Notion } from "./notion.js";
import { McpPool,authorize } from "./mcp.js";
import { Receipts } from "./receipts.js";
import { Worker } from "./worker.js";
import { Rejected } from "./protocol.js";

const args=process.argv.slice(2);
const configFlag=args.indexOf("--config");
let path=resolve("bridge.json");
if(configFlag>=0){if(!args[configFlag+1])throw new Error("--config requires a path");path=resolve(args[configFlag+1]);args.splice(configFlag,2);}
const cmd=args.shift()??"help";
function lock(dir:string){
  mkdirSync(dir,{recursive:true,mode:0o700});
  const file=join(dir,"worker.lock");
  let fd:number;
  try{fd=openSync(file,"wx",0o600);}catch{throw new Error("Worker lock exists. Stop the other worker or, after verifying it is dead, remove worker.lock manually.");}
  writeFileSync(fd,String(process.pid));closeSync(fd);
  return ()=>{try{unlinkSync(file);}catch{}};
}
async function main(){
  if(cmd==="help"||cmd==="--help"){
    console.log("notion-mcp-bridge [--config bridge.json] init | provision | inspect | diagnostics | auth <server> | start");
    return;
  }
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{
    if(cmd==="init"){
      if(!existsSync(path)){
        const source=resolve(await rl.question("Existing MCP JSON config path: "));
        const parent=(await rl.question("Notion parent page ID (share it with your integration first): ")).trim();
        makeConfig(path,source,parent);
      }
      const c=readConfig(path,false),release=lock(c.stateDir),pool=new McpPool(c);
      try{
        try{
        const raw=JSON.parse(readFileSync(path,"utf8"));
        for(const name of Object.keys(c.servers)){
          try{
            const {tools}=await pool.inspect(name,true);
            console.log("\n"+name+" available tools:");
            for(const t of tools)console.log("  "+t.name+(t.annotations?.destructiveHint?" [destructive]":""));
            const selected=(await rl.question("Exact tool names to enable (comma-separated; blank keeps current): ")).split(",").map(x=>x.trim()).filter(Boolean);
            if(selected.some(n=>!tools.some(t=>t.name===n)))throw new Error("Unknown tool name");
            if(selected.length)raw.mcpServers[name].allowTools=selected;
          }catch{console.error("Could not inspect "+name+". For OAuth, set oauth: {} and run auth "+name+"; use inspect after authorization.");}
        }
        privateWrite(path,JSON.stringify(raw,null,2)+"\n");
        }finally{await pool.close();}
        const config=readConfig(path);
        const state=await new Notion(config).provision();console.log("Provisioned Notion root: https://notion.so/"+state.rootId.replace(/-/g,""));
      }finally{release();}
      return;
    }
    if(cmd==="inspect"){
      const c=readConfig(path,false),release=lock(c.stateDir),p=new McpPool(c);
      try{
        for(const name of args.length?args:Object.keys(c.servers)){
          try{
            const s=await p.inspect(name,true),caps=s.client.getServerCapabilities();
            const resources=caps?.resources?(await s.client.listResources()).resources:[];
            const prompts=caps?.prompts?(await s.client.listPrompts()).prompts:[];
            console.log(JSON.stringify({server:name,tools:s.tools,resources,prompts},null,2));
          }catch{console.error("Cannot connect to or inspect "+name);process.exitCode=1;}
        }
      }finally{await p.close();release();}return;
    }
    if(cmd==="auth"){
      const config=readConfig(path,false);const release=lock(config.stateDir);
      try{await authorize(config,args[0]??"",q=>rl.question(q));console.log("MCP authorization successful");}finally{release();}return;
    }
    if(cmd==="diagnostics"){const c=readConfig(path,false),db=new Receipts(c.stateDir,false);try{console.log(JSON.stringify(db.diagnostics(),null,2));}finally{db.close();}return;}
    const config=readConfig(path);
    if(cmd==="provision"){
      const release=lock(config.stateDir);
      try{console.log(await new Notion(config).provision());}finally{release();}return;
    }
    if(cmd!=="start")throw new Error("Unknown command");
    rl.close();
    const release=lock(config.stateDir);
    let worker:Worker;
    try{const db=new Receipts(config.stateDir);worker=new Worker(config,new Notion(config,db),new McpPool(config),db);worker.start();}
    catch(error){release();throw error;}
    console.log("Bridge running; private Notion inbox is being monitored.");
    await new Promise<void>(resolve=>{
      let stopping=false;
      const stop=()=>{if(stopping)return;stopping=true;void worker.stop().finally(()=>{release();resolve();});};
      process.on("SIGHUP",()=>{try{worker.reload(readConfig(path));console.log("Allowlists reloaded");}catch{console.error("Allowlist reload rejected; retry when idle or restart for other changes");}});
      process.once("SIGINT",stop);process.once("SIGTERM",stop);
    });
  }finally{rl.close();}
}
main().catch(error=>{console.error(error instanceof Rejected?error.message:"Bridge failed: "+(error instanceof Error?error.name:"unknown error")+". Check configuration, credentials and connectivity.");process.exitCode=1;});
