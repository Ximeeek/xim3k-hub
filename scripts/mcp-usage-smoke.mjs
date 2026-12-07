/** Source/debug launcher + real JSON-RPC pipes. No personal configs or network. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publicReport } from "./privacy.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(work, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await work()) return; await pause(60); }
  throw new Error(`Timed out: ${label}`);
}

export async function createUsageFixture(executable) {
  executable = path.resolve(executable || "src-tauri/target/x86_64-pc-windows-msvc/debug/xim3k-hub.exe");
  assert.ok(executable.toLowerCase().includes(`${path.sep}debug${path.sep}`), "Only source-built debug executables may be used.");
  await access(executable);
  await mkdir(".test-data", { recursive: true });
  const root = await mkdtemp(path.resolve(".test-data/mcp-usage-"));
  const hub = path.join(root, "hub");
  const clients = path.join(root, "clients");
  const env = { ...process.env, XIM3K_HUB_DATA_DIR: hub, XIM3K_HUB_CLIENTS_ROOT: clients };
  const config = path.join(clients, "Home/.codex/config.toml");
  const peer = path.join(clients, "Home/.claude.json");
  await mkdir(path.dirname(config), { recursive: true });
  const original = "# byte-for-byte personal fixture\nmodel = 'keep-me'\n[mcp_servers.personal]\ncommand = 'untouched'\n";
  await writeFile(config, original);
  await writeFile(peer, '{"theme":"keep-peer","mcpServers":{}}\n');
  const peerOriginal = await readFile(peer);
  const state = { schemaVersion: 1, preferences: { autoUpdate: false }, installed: {}, latest: {}, errors: {}, activity: [], lastChecked: null };
  const script = `const readline=require('node:readline');
const fs=require('node:fs');
fs.writeFileSync('fixture-child.pid',String(process.pid));
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
const pending=new Map(); let reverse;
const input=readline.createInterface({input:process.stdin});
input.on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='notifications/fixture/finish'){send({id:m.params.requestId,result:{content:[{type:'text',text:'done'}]}});return;}
 if(m.method==='notifications/fixture/task-finish'){send({method:'notifications/tasks/status',params:{taskId:'opaque-task',status:'completed'}});return;}
 if(m.method==='notifications/fixture/close-stdout'){process.stdout.destroy();try{fs.closeSync(1);}catch{}setInterval(()=>{},1000);return;}
 if(m.method==='notifications/fixture/crash'){process.exit(7);}
 if(m.id==null)return;
 if(!m.method){if(reverse!==undefined){send({id:reverse,result:{content:[]}});reverse=undefined;}return;}
 if(m.method==='initialize'){send({id:m.id,result:{protocolVersion:'2024-11-05',serverInfo:{name:'controlled-fixture',version:'1.0.0'},capabilities:{tools:{}}}});return;}
 if(m.method==='tools/call'){
  if(m.params?.name==='hold')return;
  if(m.params?.name==='reverse'){reverse=m.id;send({id:m.id,method:'sampling/createMessage',params:{messages:[],maxTokens:1}});return;}
  if(m.params?.name==='task'){send({id:m.id,result:{task:{taskId:'opaque-task',status:'working'}}});return;}
  if(m.params?.name==='error'){send({id:m.id,error:{code:-32603,message:'controlled error'}});return;}
  if(m.params?.name==='large'){send({id:m.id,result:{content:[{type:'text',text:'x'.repeat(1024*1024)}]}});return;}
  if(m.params?.name==='duplex'){
   input.pause();
   for(let n=0;n<20;n++)send({method:'notifications/progress',params:{progressToken:m.id,progress:n,total:20,message:'x'.repeat(64*1024)}});
   process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{content:[]}})+'\\n',()=>input.resume());return;
  }
  if(m.params?.name==='delayed'){setTimeout(()=>send({id:m.id,result:{content:[]}}),25);return;}
 }
 send({id:m.id,result:m.method==='tools/list'?{tools:[{name:'hold',inputSchema:{type:'object'}}]}:{}});
}).on('close',()=>process.exit(0));
`;
  const revisions = {};
  async function seed(id, commit = "a".repeat(40)) {
    const manifest = { schemaVersion: 1, id, name: "Controlled MCP fixture", category: "hacking-mcp", runtime: { kind: "node", minimumMajor: 22 }, install: { packageManager: "npm", frozenLockfile: true, buildScript: "build" }, launch: { entrypoint: "dist/cli.js", args: [], env: {} }, health: { minimumTools: 1 } };
    const revision = { commit, version: "1.0.0", installedAt: 1, toolCount: 1, nodePath: process.execPath, sourceSha256: "0".repeat(64), manifest };
    const directory = path.join(hub, "packages", id, commit);
    await mkdir(path.join(directory, "dist"), { recursive: true });
    await mkdir(path.join(hub, "data", id), { recursive: true });
    await writeFile(path.join(directory, "dist/cli.js"), script);
    await writeFile(path.join(directory, "package.json"), '{"type":"commonjs"}');
    await writeFile(path.join(directory, ".hub-revision.json"), JSON.stringify(revision));
    state.installed[id] = { current: revision, previous: null, blocked_commit: null };
    revisions[id] = revision;
    await writeFile(path.join(hub, "state.json"), JSON.stringify(state));
  }
  await seed("reddit");
  await seed("elhacker");
  const live = new Set();
  async function cli(action, ...args) {
    return new Promise((resolve,reject) => {
      const child=spawn(executable,["--hub-cli",action,...args],{env,windowsHide:true});
      let out="",err="";
      const timer=setTimeout(()=>{child.kill();reject(new Error(`CLI timeout: ${action}`));},15000);
      child.stdout.on("data",c=>{out+=c;});child.stderr.on("data",c=>{err+=c;});
      child.once("error",e=>{clearTimeout(timer);reject(e);});
      child.once("close",code=>{clearTimeout(timer);if(code!==0)reject(new Error(err));else{try{resolve(JSON.parse(out));}catch(e){reject(e);}}});
    });
  }
  async function openClient(name="codex-mcp-client",id="reddit") {
    const child=spawn(executable,["--mcp",id],{env,windowsHide:true});
    live.add(child);
    const messages=[];let buffer="",errors="",exitCode;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data",chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf("\n"))>=0){messages.push(JSON.parse(buffer.slice(0,end)));buffer=buffer.slice(end+1);}});
    child.stderr.on("data",chunk=>{errors+=chunk;});
    child.on("close",code=>{exitCode=code;live.delete(child);});
    const send=(message)=>child.stdin.write(JSON.stringify({jsonrpc:"2.0",...message})+"\n");
    const reply=async(id)=>{await until(()=>messages.some(m=>Object.hasOwn(m,"result")||Object.hasOwn(m,"error") ? m.id===id : false),`reply ${id}`);return messages.find(m=>m.id===id&&(Object.hasOwn(m,"result")||Object.hasOwn(m,"error")));};
    send({id:1,method:"initialize",params:{protocolVersion:"2024-11-05",clientInfo:{name,version:"1.0.0"},capabilities:{}}});
    await reply(1);
    send({method:"notifications/initialized"});
    await until(async()=> (await usage(id)).sessions.some(s=>s.phase==="idle"),"idle after initialize");
    return {child,messages,send,reply,get errors(){return errors;},get exitCode(){return exitCode;},close:async()=>{child.stdin.end();await until(()=>!live.has(child),"client EOF cleanup");}};
  }
  async function usage(id="reddit") {return (await cli("usage")).find(m=>m.id===id);}
  return {executable,root,hub,clients,env,config,peer,original,peerOriginal,cli,seed,openClient,usage,revisions,live,
    async cleanup(){for(const child of live)child.stdin.end();await until(()=>!live.size,"owned fixture process cleanup");}};
}

async function main() {
  const fixture=await createUsageFixture(process.argv[2]);
  const {cli,usage,openClient}=fixture;
  const report={testedAt:new Date().toISOString(),sourceDebugBuild:true,isolatedClientHomes:true,network:false,releaseTouched:false,checks:[]};
  const check=async(name,work)=>{await work();report.checks.push(name);console.log(`PASS ${name}`);};
  let codex,claude,other,disconnectedConfig;
  try {
    await check("open idle clients and discovery are not active MCP work",async()=>{
      await cli("connect-client","codex","reddit");
      codex=await openClient();
      codex.send({id:2,method:"tools/list"});await codex.reply(2);
      const state=await usage();assert.equal(state.sessions.length,1);assert.equal(state.sessions[0].clientName,"Codex");assert.equal(state.sessions[0].activeRequests,0);assert.equal(state.untrackedSession,false);
    });
    await check("real call blocks uninstall before state, package or config mutation",async()=>{
      const before=await readFile(path.join(fixture.hub,"state.json"));
      const config=await readFile(fixture.config);
      codex.send({id:3,method:"tools/call",params:{name:"hold",arguments:{credential:"SYNTHETIC_PRIVATE_CANARY"}}});
      await until(async()=> (await usage()).sessions[0]?.activeRequests===1,"actual call activity");
      await assert.rejects(cli("uninstall","reddit"),/unfinished request/);
      assert.deepEqual(await readFile(path.join(fixture.hub,"state.json")),before);
      assert.deepEqual(await readFile(fixture.config),config);
      await access(path.join(fixture.hub,"packages/reddit",fixture.revisions.reddit.commit,"dist/cli.js"));
    });
    await check("disconnecting config cannot hide or terminate an unfinished call",async()=>{
      const result=await cli("disconnect-client","codex");assert.deepEqual(result.removed,["xim3k-reddit"]);
      disconnectedConfig=await readFile(fixture.config,"utf8");
      assert.ok(disconnectedConfig.startsWith(fixture.original));
      assert.equal(disconnectedConfig.slice(fixture.original.length).trim(),"");
      assert.deepEqual(await readFile(fixture.peer),fixture.peerOriginal);
      assert.equal((await usage()).sessions[0].activeRequests,1);
      await assert.rejects(cli("uninstall","reddit"),/unfinished request/);
    });
    await check("cancellation notification retains work until matching completion",async()=>{
      codex.send({method:"notifications/cancelled",params:{requestId:3}});
      await pause(120);assert.equal((await usage()).sessions[0].activeRequests,1);
      codex.send({method:"notifications/fixture/finish",params:{requestId:3}});await codex.reply(3);
      await until(async()=> (await usage()).sessions[0]?.activeRequests===0,"completion goes idle");
    });
    await check("concurrent clients are attributed separately and idle peers do not block",async()=>{
      claude=await openClient("claude-code");
      other=await openClient("gemini-cli","elhacker");
      claude.send({id:4,method:"tools/call",params:{name:"hold"}});
      await until(async()=> (await usage()).sessions.some(s=>s.clientName==="Claude Code"&&s.activeRequests===1),"Claude attribution");
      const state=await usage();assert.equal(state.sessions.find(s=>s.clientName==="Codex").activeRequests,0);
      assert.equal((await usage("elhacker")).sessions[0].activeRequests,0);
      await assert.rejects(cli("uninstall","reddit"),/unfinished request/);
      claude.send({method:"notifications/fixture/finish",params:{requestId:4}});await claude.reply(4);
    });
    await check("server initiated request IDs cannot complete client calls",async()=>{
      codex.send({id:"reverse",method:"tools/call",params:{name:"reverse"}});
      await until(()=>codex.messages.some(m=>m.id==="reverse"&&m.method==="sampling/createMessage"),"sampling request");
      assert.equal((await usage()).sessions.find(s=>s.clientName==="Codex").activeRequests,2);
      codex.send({id:"reverse",result:{role:"assistant",content:{type:"text",text:"fixture"},model:"fixture"}});
      await codex.reply("reverse");
      await until(async()=> (await usage()).sessions.every(s=>s.activeRequests===0),"reverse response completion");
    });
    await check("errors clear work and large payloads pass transparently",async()=>{
      codex.send({id:7,method:"tools/call",params:{name:"error"}});assert.ok((await codex.reply(7)).error);
      codex.send({id:8,method:"tools/call",params:{name:"large"}});assert.equal((await codex.reply(8)).result.content[0].text.length,1024*1024);
      await until(async()=> (await usage()).sessions.every(s=>s.activeRequests===0),"error completion");
    });
    await check("asynchronous MCP tasks remain active after initial response",async()=>{
      codex.send({id:9,method:"tools/call",params:{name:"task"}});await codex.reply(9);
      assert.equal((await usage()).sessions.find(s=>s.clientName==="Codex").activeRequests,1);
      await assert.rejects(cli("uninstall","reddit"),/unfinished request/);
      codex.send({method:"notifications/fixture/task-finish"});
      await until(async()=> (await usage()).sessions.every(s=>s.activeRequests===0),"async task completion");
      codex.send({id:10,method:"tools/call",params:{name:"task"}});await codex.reply(10);
      codex.send({id:11,method:"tasks/result",params:{taskId:"opaque-task"}});await codex.reply(11);
      await until(async()=> (await usage()).sessions.every(s=>s.activeRequests===0),"explicit task result completion");
    });
    await check("pipelined large requests and backpressured server progress cannot duplex deadlock",async()=>{
      const requests=Array.from({length:12},(_,n)=>100+n);
      for(const id of requests)codex.send({id,method:"tools/call",params:{name:"duplex",arguments:{padding:"p".repeat(1024*1024)}}});
      await Promise.all(requests.map(id=>codex.reply(id)));
      await until(async()=> (await usage()).sessions.every(s=>s.activeRequests===0),"duplex completion");
    });
    await check("blocked response delivery remains protected until the client resumes reading",async()=>{
      codex.child.stdout.pause();
      codex.send({id:200,method:"tools/call",params:{name:"large"}});
      await pause(200);
      await assert.rejects(cli("uninstall","reddit"),/unfinished request/);
      codex.child.stdout.resume();await codex.reply(200);
      await until(async()=> (await usage()).sessions.every(s=>s.activeRequests===0),"response delivered");
    });
    await check("session records never persist arguments, results, or unknown identities",async()=>{
      const unknown=await openClient("SYNTHETIC_PRIVATE_CANARY");
      const view=JSON.stringify(await usage());assert.ok(!view.includes("SYNTHETIC_PRIVATE_CANARY"));assert.ok(view.includes("Unidentified client"));
      const {readdir}=await import("node:fs/promises");
      for(const file of await readdir(path.join(fixture.hub,"sessions/reddit"))){if(!file.endsWith(".json"))continue;const text=await readFile(path.join(fixture.hub,"sessions/reddit",file),"utf8");assert.ok(!text.includes("SYNTHETIC_PRIVATE_CANARY"));assert.ok(!text.includes('"params"'));assert.ok(!text.includes('"result"'));}
      await unknown.close();
    });
    await check("idle cached clients retire on uninstall even after all configs disconnect",async()=>{
      const childPid=Number(await readFile(path.join(fixture.hub,"data/reddit/fixture-child.pid"),"utf8"));
      const saved=path.join(fixture.hub,"data/reddit/user-data.txt");await writeFile(saved,"keep research");
      const result=await cli("uninstall","reddit");assert.equal(result.catalog.find(m=>m.id==="reddit").installed,false);
      await until(()=>codex.exitCode!==undefined&&claude.exitCode!==undefined,"idle transports closed");
      assert.equal((await usage()).sessions.length,0);assert.equal(await readFile(saved,"utf8"),"keep research");
      assert.equal(await readFile(fixture.config,"utf8"),disconnectedConfig);
      assert.deepEqual(await readFile(fixture.peer),fixture.peerOriginal);
      assert.throws(()=>process.kill(childPid,0));
      other.send({id:22,method:"ping"});await other.reply(22);
    });
    await check("reinstall uses a fresh stop generation and EOF clears liveness",async()=>{
      await fixture.seed("reddit");
      const fresh=await openClient();assert.equal((await usage()).sessions[0].activeRequests,0);
      await fresh.close();assert.equal((await usage()).sessions.length,0);
    });
    await check("concurrent activity polling does not break sixteen new launcher startups",async()=>{
      let done=false;
      const polling=(async()=>{while(!done){await usage();await pause(5);}})();
      let clients;
      try{clients=await Promise.all(Array.from({length:16},()=>openClient()));}finally{done=true;await polling;}
      assert.equal((await usage()).sessions.length,16);
      assert.equal((await usage()).untrackedSession,false);
      await Promise.all(clients.map(client=>client.close()));
      assert.equal((await usage()).sessions.length,0);
    });
    await check("crashed server cannot leave a permanent uninstall lease",async()=>{
      const closed=await openClient();closed.send({method:"notifications/fixture/crash"});
      await until(()=>closed.exitCode!==undefined,"crashed child releases its lease");
      assert.equal((await usage()).sessions.length,0);
      await cli("uninstall","reddit");
    });
    report.passed=true;
  } catch(error){report.passed=false;report.error=String(error);process.exitCode=1;console.error(error);}
  finally {await fixture.cleanup();await mkdir("artifacts",{recursive:true});await writeFile("artifacts/mcp-usage-smoke.json",JSON.stringify(publicReport(report),null,2)+"\n");}
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) await main();
