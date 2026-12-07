/** Production frontend with mocked updater IPC. Never installs or restarts. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { chromium } from "playwright-core";
import { publicReport } from "./privacy.mjs";

const version=JSON.parse(await readFile("package.json","utf8")).version;
const chrome=process.env.XIM3K_TEST_BROWSER||["C:/Program Files/Google/Chrome/Application/chrome.exe","C:/Program Files/Microsoft/Edge/Application/msedge.exe","C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
assert.ok(chrome);
const listener=createServer();await new Promise(resolve=>listener.listen(0,"127.0.0.1",resolve));
const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
const server=spawn(process.execPath,["node_modules/vite/bin/vite.js","preview","--host","127.0.0.1","--port",String(port),"--strictPort"],{windowsHide:true,stdio:"ignore"});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const report={version,testedAt:new Date().toISOString(),mockedUpdaterIpc:true,installationApplied:false,checks:[],pageErrors:[]};
let browser;
async function check(name,work){await work();report.checks.push(name);console.log(`PASS ${name}`);}
try{
  for(let n=0;n<80;n++){try{if((await fetch(`http://127.0.0.1:${port}`,{signal:AbortSignal.timeout(1000)})).ok)break;}catch{}if(n===79)throw new Error("Frontend did not start");await pause(100);}
  browser=await chromium.launch({executablePath:chrome,headless:true});
  const page=await browser.newPage({viewport:{width:1100,height:760}});
  page.on("pageerror",error=>report.pageErrors.push(error.message));
  await page.addInitScript(({version})=>{
    localStorage.setItem("xim3k-hub:app-updates","off");
    const calls=[];let callback=0;
    window.__updateCalls=calls;
    window.isTauri=true;
    window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:()=>{}};
    window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:"main"},currentWebview:{label:"main"}},transformCallback:()=>++callback,unregisterCallback:()=>{},invoke:async(command,args)=>{
      calls.push(command);
      if(command==="get_dashboard")return{catalog:[],preferences:{autoUpdate:false},runtime:{ready:true},activity:[],busy:[]};
      if(command==="get_mcp_usage")return[];
      if(command==="plugin:updater|check")return{rid:10,currentVersion:version,version:"9.9.9",body:"Controlled test"};
      if(command==="plugin:updater|download"){
        args.onEvent.onmessage({event:"Started",data:{contentLength:100}});
        args.onEvent.onmessage({event:"Progress",data:{chunkLength:40}});
        window.__finishUpdateDownload=()=>args.onEvent.onmessage({event:"Finished"});
        return new Promise(resolve=>{window.__verifyUpdateDownload=()=>resolve(11);});
      }
      if(command==="prepare_app_update")throw "Controlled unfinished MCP session";
      if(command==="plugin:window|is_focused")return true;
      if(command.startsWith("plugin:event|"))return++callback;
      return null;
    }};
  },{version});
  await page.goto(`http://127.0.0.1:${port}`,{waitUntil:"load"});
  await check("Updates exposes the application updater separately from MCP updates",async()=>{
    await page.getByRole("button",{name:"Updates",exact:true}).click();
    const panel=page.getByRole("region",{name:"Application updates",exact:true});
    await panel.getByRole("button",{name:"Check app updates",exact:true}).waitFor();
    assert.match(await panel.innerText(),new RegExp(`Installed v${version.replaceAll(".","\\.")}`));
    assert.ok(await page.getByRole("button",{name:"Check MCP updates",exact:true}).count());
    assert.equal(await panel.getByRole("switch").count(),0);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  });
  await check("download remains discoverable outside Settings and across navigation",async()=>{
    await page.getByRole("button",{name:"Check app updates",exact:true}).click();
    await page.getByText("Downloading v9.9.9 · 40%",{exact:true}).waitFor();
    await page.getByRole("button",{name:"Discover",exact:true}).click();
    const notice=page.getByRole("button",{name:"Review application update",exact:true});
    assert.match(await notice.innerText(),/Downloading app update/);
    await notice.click();
    await page.getByRole("region",{name:"Application updates",exact:true}).waitFor();
    assert.equal((await page.evaluate(()=>window.__updateCalls)).filter(c=>c==="plugin:updater|download").length,1);
  });
  await check("download completion cannot expose Restart before verification resolves",async()=>{
    await page.evaluate(()=>window.__finishUpdateDownload());
    await page.getByText("Verifying the update signature…",{exact:true}).waitFor();
    assert.equal(await page.getByRole("button",{name:"Restart and update",exact:true}).count(),0);
    await page.evaluate(()=>window.__verifyUpdateDownload());
    await page.getByRole("button",{name:"Restart and update",exact:true}).waitFor();
    assert.match(await page.getByRole("button",{name:"Review application update",exact:true}).innerText(),/App v9.9.9 ready/);
    assert.match(await page.locator('.nav-item').filter({hasText:"Updates"}).innerText(),/1/);
  });
  await check("Settings shares the verified candidate and native refusal never runs an installer",async()=>{
    await page.getByRole("button",{name:"Settings",exact:true}).click();
    await page.getByRole("switch",{name:"Automatic app updates",exact:true}).waitFor();
    await page.getByRole("button",{name:"Restart and update",exact:true}).click();
    await page.getByRole("alert").filter({hasText:"Update paused"}).waitFor();
    const calls=await page.evaluate(()=>window.__updateCalls);
    assert.equal(calls.filter(c=>c==="plugin:updater|check").length,1);
    assert.ok(!calls.includes("plugin:updater|install"));
    assert.ok(!calls.includes("plugin:process|restart"));
    await page.getByRole("button",{name:"Review application update",exact:true}).click();
    await page.getByRole("button",{name:"Restart and update",exact:true}).waitFor();
  });
  assert.deepEqual(report.pageErrors,[]);report.passed=true;
}catch(error){report.passed=false;report.error=String(error);console.error(error);process.exitCode=1;}
finally{await browser?.close();server.kill();await mkdir("artifacts",{recursive:true});await writeFile("artifacts/app-update-visibility-smoke.json",JSON.stringify(publicReport(report),null,2)+"\n");}
