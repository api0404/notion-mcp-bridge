// Dependency-free legacy stdio MCP fixture; no real side effects.
import { createInterface } from "node:readline";
const rl=createInterface({input:process.stdin});
for await(const line of rl){
  let r;try{r=JSON.parse(line);}catch{continue;}
  if(r.id===undefined)continue;
  const send=result=>console.log(JSON.stringify({jsonrpc:"2.0",id:r.id,result}));
  if(r.method==="initialize")send({protocolVersion:"2025-11-25",capabilities:{tools:{},resources:{},prompts:{}},serverInfo:{name:"echo-fixture",version:"1.0.0"}});
  else if(r.method==="tools/list")send({tools:[{name:"echo",description:"Return the input message",inputSchema:{type:"object",properties:{message:{type:"string"}},required:["message"]},annotations:{readOnlyHint:true}},{name:"blocked",inputSchema:{type:"object",properties:{}}}]});
  else if(r.method==="tools/call")send({content:[{type:"text",text:r.params.arguments?.message??"invalid"}],isError:false});
  else if(r.method==="resources/list")send({resources:[{uri:"demo://hello",name:"Hello"}]});
  else if(r.method==="resources/read")send({contents:[{uri:r.params.uri,text:"Hello"}]});
  else if(r.method==="prompts/list")send({prompts:[{name:"hello",description:"Hello"}]});
  else if(r.method==="prompts/get")send({messages:[{role:"user",content:{type:"text",text:"Hello"}}]});
  else if(r.method==="ping")send({});
  else console.log(JSON.stringify({jsonrpc:"2.0",id:r.id,error:{code:-32601,message:"Method not found"}}));
}
