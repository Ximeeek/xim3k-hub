/** Actual source/debug WebView and native IPC, with isolated controlled MCPs. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import path from "node:path";
import { chromium } from "playwright-core";
import { createUsageFixture, until } from "./mcp-usage-smoke.mjs";
import { privateScreenshot, publicReport } from "./privacy.mjs";

const fixture=await createUsageFixture(process.argv[2]);
const production=path.resolve("../realse/xim3k-hub/App/xim3k-hub.exe");
const hash=async(file)=>createHash("sha256").update(await readFile(file)).digest("hex");
const before=await hash(production).catch(()=>null);
const listener=createServer();
await new Promise(resolve=>listener.listen(0,"127.0.0.1",resolve));
const port=listener.address().port;
await new Promise(resolve=>listener.close(resolve));
let vite,app,browser,catalogLease;
const report={testedAt:new Date().toISOString(),sourceDebugBuild:true,mockedIpc:false,isolatedMcpFixtures:true,releaseLaunched:false,automaticCatalogCheckBlockedByFixtureLease:true,checks:[],pageErrors:[]};
const screenshots=path.resolve("artifacts/screenshots-mcp-usage");
await mkdir(screenshots,{recursive:true});
const check=async(name,work)=>{await work();report.checks.push(name);console.log(`PASS ${name}`);};
try {
  let running=false;
  try{running=(await fetch("http://127.0.0.1:1420",{signal:AbortSignal.timeout(1000)})).ok;}catch{}
  if(!running) {
    vite=spawn(process.execPath,["node_modules/vite/bin/vite.js","--host","127.0.0.1","--port","1420","--strictPort"],{windowsHide:true,stdio:["ignore","pipe","pipe"]});
    let output="";
    vite.stdout.on("data",chunk=>{output=(output+chunk).slice(-4000);});
    vite.stderr.on("data",chunk=>{output=(output+chunk).slice(-4000);});
    vite.once("exit",code=>{report.devServerExit=code;if(code)console.error(output);});
  }
  await until(async()=>{try{return(await fetch("http://127.0.0.1:1420",{signal:AbortSignal.timeout(1000)})).ok;}catch{return false;}},"source dev server");
  await fixture.cli("connect-client","codex","reddit");
  const codex=await fixture.openClient();
  const claude=await fixture.openClient("claude-code");
  // Block only the fixture's automatic catalog scan using the real native lock.
  // This avoids GitHub requests/rate limits while exercising unmodified IPC.
  const catalogLock=path.join(fixture.hub,"locks/operations/catalog.lock");
  await mkdir(path.dirname(catalogLock),{recursive:true});
  catalogLease=spawn("powershell.exe",["-NoProfile","-Command","$lease=[IO.File]::Open($env:XIM3K_USAGE_CATALOG_LEASE,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::ReadWrite);try{$lease.Lock(0,1);[Console]::Out.WriteLine('ready');[Console]::In.ReadLine()|Out-Null}finally{$lease.Dispose()}"],{env:{...fixture.env,XIM3K_USAGE_CATALOG_LEASE:catalogLock},windowsHide:true});
  let leaseReady=false;catalogLease.stdout.on("data",chunk=>{if(String(chunk).includes("ready"))leaseReady=true;});
  await until(()=>leaseReady,"isolated catalog lease");
  app=spawn(fixture.executable,[],{env:{...fixture.env,WEBVIEW2_USER_DATA_FOLDER:path.join(fixture.root,"WebView"),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`},windowsHide:true,stdio:"ignore"});
  await until(async()=>{try{browser=await chromium.connectOverCDP(`http://127.0.0.1:${port}`,{timeout:400});return true;}catch{return false;}},"debug WebView CDP",15000);
  let page;
  await until(()=>{page=browser.contexts().flatMap(context=>context.pages()).find(page=>page.url().startsWith("http://127.0.0.1:1420"));return Boolean(page);},"source frontend page");
  await page.evaluate(()=>localStorage.setItem("xim3k-hub:app-updates","off"));
  await page.reload();
  page.setDefaultTimeout(10000);
  page.on("pageerror",error=>report.pageErrors.push(error.message));
  const card=page.locator('.mcp-card[data-mcp-id="reddit"]');
  await check("source artwork loads in the source-built WebView",async()=>{
    const artwork=await page.locator('.source-logo img').evaluateAll(images=>images.map(image=>({src:image.getAttribute('src'),width:image.naturalWidth,complete:image.complete})));
    assert.ok(artwork.every(image=>image.complete&&image.width>0),JSON.stringify(artwork));
  });
  await check("idle native clients are labelled No active calls",async()=>{
    await card.getByText("No active calls",{exact:true}).waitFor();
    assert.equal(await card.locator('[data-usage="working"]').count(),0);
    await privateScreenshot(page,{path:path.join(screenshots,"01-idle-dev.png")});
  });
  let idleHeight;
  await check("real request lights up the correct client without moving the card",async()=>{
    idleHeight=(await card.boundingBox()).height;
    codex.send({id:3,method:"tools/call",params:{name:"hold"}});
    await card.getByText("Using now · Codex",{exact:true}).waitFor();
    assert.equal((await card.boundingBox()).height,idleHeight);
  });
  await check("details distinguish working Codex from idle Claude Code",async()=>{
    await card.getByRole("button",{name:"View Reddit Research details",exact:true}).click();
    const details=page.locator(".mcp-usage-expanded");
    await details.locator('.mcp-usage-client[data-client-active="true"]').filter({hasText:"Codex"}).waitFor();
    await details.locator('.mcp-usage-client[data-client-active="false"]').filter({hasText:"Claude Code"}).waitFor();
    assert.match(await details.innerText(),/1 call in progress/);
    assert.match(await details.innerText(),/Connected · idle/);
    await page.locator('.modal .source-logo img').evaluate(image=>image.decode());
    await privateScreenshot(page,{path:path.join(screenshots,"02-active-clients-dev.png")});
    await page.getByRole("button",{name:"Close dialog",exact:true}).click();
  });
  await check("disconnecting the real isolated Codex config preserves active-call visibility",async()=>{
    await fixture.cli("disconnect-client","codex");
    await card.getByText("Using now · Codex",{exact:true}).waitFor();
    assert.ok((await readFile(fixture.config,"utf8")).startsWith(fixture.original));
    await assert.rejects(fixture.cli("uninstall","reddit"),/unfinished request/);
    codex.send({method:"notifications/fixture/finish",params:{requestId:3}});await codex.reply(3);
    await card.getByText("No active calls",{exact:true}).waitFor();
  });
  await check("UI uninstall retires idle cached sessions and preserves the other MCP",async()=>{
    await card.getByRole("button",{name:"Uninstall Reddit Research",exact:true}).click();
    await page.getByRole("dialog").getByRole("button",{name:"Uninstall MCP",exact:true}).click();
    await card.getByRole("button",{name:"Install",exact:true}).waitFor();
    await until(()=>codex.exitCode!==undefined&&claude.exitCode!==undefined,"idle session retirement");
    assert.equal((await fixture.usage()).sessions.length,0);
    assert.equal((await fixture.cli("dashboard")).catalog.find(m=>m.id==="elhacker").installed,true);
    await privateScreenshot(page,{path:path.join(screenshots,"03-uninstalled-dev.png")});
  });
  assert.deepEqual(report.pageErrors,[]);
  if(before)assert.equal(await hash(production),before);
  report.productionExecutableUnchanged=Boolean(before);
  report.passed=true;
} catch(error){report.passed=false;report.error=String(error);process.exitCode=1;console.error(error);}
finally {
  // Only the debug process created above is closed. User production processes
  // are never selected by name or terminated.
  await browser?.close();
  app?.kill();vite?.kill();
  catalogLease?.stdin.end();
  await fixture.cleanup();
  await writeFile("artifacts/mcp-usage-ui-smoke.json",JSON.stringify(publicReport(report),null,2)+"\n");
}
