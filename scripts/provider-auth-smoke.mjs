// Usage: node scripts/provider-auth-smoke.mjs <packaged exe> [screenshot directory] [--stale]
import { spawn } from "node:child_process";
import { writeFile, readFile, mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

await mkdir(".test-data", { recursive: true });
const root = await mkdtemp(resolve(".test-data/auth-smoke-"));

const probe = createServer();
await new Promise((r) => probe.listen(0, "127.0.0.1", r));
const port = probe.address().port;
await new Promise((r) => probe.close(r));
const isolated = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"),
);

const grok=crypto.randomUUID(), codex=crypto.randomUUID(), claude=crypto.randomUUID();
const bin=join(root,"bin"), trace=join(root,"trace"), home=join(root,"hub","agent");
await mkdir(bin);
await mkdir(home,{recursive:true});
await writeFile(trace,"");
await writeFile(join(home,"state.json"),JSON.stringify({providers:[
  {kind:"grok",id:grok,label:"Offline Grok",createdAt:Date.now()},
  {kind:"codex",id:codex,label:"Offline Codex",createdAt:Date.now()},
  {kind:"claude",id:claude,label:"Offline Claude",createdAt:Date.now()}
]}));
function fixture(){
  const fs=require("node:fs");
  const [, ,kind,cmd]=process.argv;
  const trace=action=>fs.appendFileSync(process.env.TEST_TRACE,action+" "+process.pid+"\n");
  if(cmd==="--version")console.log(kind+" "+(kind==="codex"?"0.180.0":"1.0.122"));
  else if(cmd==="--help")console.log("--permission-mode default acceptEdits auto");
  else if(cmd==="login"){trace(process.argv[4]==="--oauth"?"browser":"unexpected");setInterval(()=>{},1000);}
  else if(cmd==="auth")console.log(JSON.stringify({loggedIn:false}));
  else if(cmd==="acp" || cmd==="agent" || cmd==="app-server"){
    trace(kind==="grok" && process.argv.slice(3).join(" ")!=="agent --no-leader stdio"?"unexpected":cmd);
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const {id,method}=JSON.parse(line);
      if(id===undefined)return;
      if(method==="authenticate" || method==="auth/login") trace("browser");
      const result=method==="model/list"?{data:[{id:"fixture",model:"fixture",displayName:"Fixture"}]}:{authMethods:[{id:"browser"}]};
      console.log(JSON.stringify({id,jsonrpc:"2.0",...(method==="session/new"?{error:{code:-32000,message:"Authentication required"}}:{result})}));
    });
  }
}
await writeFile(join(bin,"fixture.cjs"),"("+fixture.toString()+")()");
for(const kind of ["grok","codex","claude"])await writeFile(join(bin,kind+".cmd"),
  '@echo off\r\n"'+process.execPath+'" "%~dp0fixture.cjs" '+kind+' %*\r\n');
const launches=async()=> (await readFile(trace,"utf8")).split("\n").filter(l=>l.startsWith("browser "));
const alive=pid=>{try{process.kill(Number(pid),0);return true;}catch{return false;}};
const until=async fn=>{for(let i=0;i<100;i++){if(await fn())return;await wait(100);}throw Error("Fixture deadline exceeded");};
const out=resolve(process.argv[3] || "artifacts/private/auth-smoke");
await mkdir(out,{recursive:true});
for(const phase of [0,1]){
  // A saved authentication failure suppresses discovery across restarts.
  if (!phase && process.argv.includes("--stale")) {
    await mkdir(join(root,"grok"), {recursive:true});
    await writeFile(join(root,"grok","auth.json"), JSON.stringify({expired:true}));
  }
  const child = spawn(resolve(process.argv[2]), [], {
    stdio: "ignore",
    env: {
      ...isolated,
      PATH: bin+";"+join(process.env.SystemRoot, "System32"),
      LOCALAPPDATA:join(root,"local"), APPDATA:join(root,"roaming"),
      GROK_HOME:join(root,"grok"), XAI_API_KEY:"",TEST_TRACE:trace,
      XIM3K_HUB_DATA_DIR: join(root, "hub"),
      XIM3K_HUB_CLIENTS_ROOT: join(root, "clients"),
      WEBVIEW2_USER_DATA_FOLDER: join(root, "webview"),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        "--remote-debugging-address=127.0.0.1 --remote-debugging-port=" + port,
    },
  });
  let browser;
  try {
    for (let i = 0; i < 80; i++) {
      try {
        browser = await chromium.connectOverCDP("http://127.0.0.1:" + port, {
          timeout: 800,
        });
        break;
      } catch {
        await wait(150);
      }
    }
    assert(browser);
    let page;
    for (let i = 0; i < 350 && !page; i++) {
      page = browser
        .contexts()
        .flatMap((c) => c.pages())
        .find((item) => item.url().startsWith("http://tauri.localhost/"));
      if (!page) await wait(150);
    }
    assert(page);
    page.setDefaultTimeout(30000);
    await page.locator(".mcp-card").first().waitFor();
    assert(page.url().startsWith("http://tauri.localhost/"));


    const invoke=(name,args)=>page.evaluate(([cmd,input])=>window.__TAURI_INTERNALS__.invoke(cmd,input),[name,args]);
    for(let i=0;i<2;i++){
      if(i)await page.reload();
      await page.getByRole("button",{name:"Agent",exact:true}).first().click();
      const f=page.frameLocator('iframe[title="LibreChat"]');
      const responses=await Promise.all(Array.from({length:8},()=>invoke("agent_models",{providerInstanceId:grok})));
      assert.equal((await launches()).length,phase,"passive discovery initiated browser login");
      assert(responses.every(r=>r.authenticationRequired));
      if(!phase && i===0) {
        const shield=f.locator(".hub-shield").first();
        await shield.waitFor({timeout:15000}).catch(async e=>{
          await page.screenshot({path:join(out,"missing.png")}); throw e;
        });
        await shield.click();
        await f.locator(".hub-choices:popover-open").waitFor();
        await page.screenshot({path:join(out,"shield.png")});
        const menu=f.locator(".hub-choices:popover-open");
        const choices=menu.getByRole("menuitemradio");
        const count=await choices.count();
        assert(count>=2);
        for(let index=0;index<count;index++){
          if(index) await shield.click();
          const item=choices.nth(index);
          const title=(await item.innerText()).split("\n")[0];
          await item.click();
          if(title==="Full access"){
            await f.getByText("Allow full access",{exact:true}).waitFor();
            await page.screenshot({path:join(out,"confirmation.png")});
            await f.getByText("Allow full access",{exact:true}).click();
          }
          await until(async()=> (await shield.getAttribute("title"))?.startsWith(title));
        }
        console.log("Composer choices selected",count);
        for (const id of [codex,claude,grok]) {
          const projectId="00000000-0000-4000-8000-000000000001";
          const args={projectId,providerId:id};
          const {modes}=await invoke("agent_access_options",args);
          assert(modes.includes("ask") && modes.includes("full"));
          for (const policy of modes) {
            const chat=await invoke("agent_create_session",{projectId,providerInstanceId:id,policy,title:"Access fixture"});
            assert.equal(await invoke("agent_access",{sessionId:chat.id,providerId:id}),policy);
          }
          console.log("Verified native policy choices",modes);
        }
      }
      await f.getByTestId("nav-settings").first().click();
      await f.getByRole("tab",{name:"Providers",exact:true}).click();
      await f.getByText("Connect Provider",{exact:true}).first().waitFor();
      assert.equal((await launches()).length,phase);
      if(!phase && i===0){
        await f.getByText("New chats in this workspace",{exact:false}).first().waitFor();
        await page.screenshot({path:join(out,"providers.png")});
        const entry=f.getByRole("button",{name:/^Antigravity.*Install/i}).first();
        if(await entry.count()){
          await entry.click();
          await f.getByText("Install manually",{exact:true}).waitFor();
          await f.getByText("Install automatically",{exact:true}).waitFor();
          await page.screenshot({path:join(out,"install.png")});
          await page.keyboard.press("Escape");
        }
      }
    }
    const sign=await invoke("agent_sign_in",{kind:"grok"});
    await until(async()=> (await launches()).length===phase+1);
    await assert.rejects(invoke("agent_sign_in",{kind:"grok"}));
    await invoke("agent_sign_in_close",{attemptId:sign.attemptId});
    await until(async()=>!(await launches()).some(line=>alive(line.split(" ")[1])));
    assert.equal((await launches()).length,phase+1);
    console.log("Verified background discovery, explicit flow and cancellation",phase);
  } finally {
    await browser?.close();
    child.kill();
    await wait(500);
  }
}
const events = await readFile(trace,"utf8");
assert.equal(events.match(/^agent /gm)?.length ?? 0, process.argv.includes("--stale") ? 1 : 0, "unexpected Grok ACP launch count across restart");
assert.doesNotMatch(events,/^unexpected /m,"unexpected Grok CLI arguments");
assert.equal((await launches()).length,2);
assert(!(await readFile(trace,"utf8")).trim().split("\n").some(l=>alive(l.split(" ")[1])));
console.log("PASS across restart");
