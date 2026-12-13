#!/usr/bin/env node
/** R350 capture: open a generated world page in headless Chrome and screenshot it.
 *
 * Used by tests/source-bsp-world-r350.test.mjs and by hand for PR evidence, so
 * it reports the same viewport numbers the page exposes and refuses to call a
 * blank canvas a successful capture. No puppeteer/playwright dependency: the
 * repo already talks to Chrome through DevTools in checks/capture-source-selected-r278.mjs,
 * and Node 22 ships a global WebSocket.
 */
import {spawn} from "node:child_process";
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {fileURLToPath} from "node:url";

const CHROME_CANDIDATES=[
 process.env.CHROME_PATH,
 "C:/Program Files/Google/Chrome/Application/chrome.exe",
 "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"
].filter(Boolean);

export function findChrome(){
 for(const candidate of CHROME_CANDIDATES)
  if(existsSync(candidate))return candidate;
 throw new Error("R350_CHROME Chrome executable not found");
}

const sleep=milliseconds=>new Promise(done=>setTimeout(done,milliseconds));

async function waitForPort(profile,deadline){
 const file=join(profile,"DevToolsActivePort");
 while(Date.now()<deadline){
  if(existsSync(file)){
   const [port,path]=readFileSync(file,"utf8").trim().split(/\r?\n/);
   if(port&&path)return {port:Number(port),path};
  }
  await sleep(75);
 }
 throw new Error("R350_CHROME DevToolsActivePort did not appear");
}

async function pageTarget(port,deadline){
 while(Date.now()<deadline){
  try{
   const response=await fetch("http://127.0.0.1:"+port+"/json/list");
   const targets=await response.json();
   const page=targets.find(target=>target.type==="page"&&target.webSocketDebuggerUrl);
   if(page)return page;
  }catch{}
  await sleep(75);
 }
 throw new Error("R350_CHROME no page target became available");
}

class Cdp{
 constructor(url,deadline){
  this.next=1;this.pending=new Map();this.events=[];
  this.socket=new WebSocket(url);
  this.opened=new Promise((done,reject)=>{
   const timer=setTimeout(()=>reject(new Error("R350_CHROME WebSocket timeout")),
    Math.max(1,deadline-Date.now()));
   this.socket.addEventListener("open",()=>{clearTimeout(timer);done();});
   this.socket.addEventListener("error",()=>{clearTimeout(timer);
    reject(new Error("R350_CHROME WebSocket error"));});
  });
  this.socket.addEventListener("message",event=>{
   let message;
   try{message=JSON.parse(String(event.data));}catch{return;}
   if(message.id&&this.pending.has(message.id)){
    const {done,reject}=this.pending.get(message.id);
    this.pending.delete(message.id);
    if(message.error)reject(new Error(message.error.message??"CDP error"));
    else done(message.result??{});
    return;
   }
   if(message.method)this.events.push(message);
  });
 }
 async send(method,params={}){
  await this.opened;
  const id=this.next++;
  const answer=new Promise((done,reject)=>this.pending.set(id,{done,reject}));
  this.socket.send(JSON.stringify({id,method,params}));
  return answer;
 }
 close(){
  try{this.socket.close();}catch{}
 }
}

function consoleErrors(events){
 const errors=[];
 for(const event of events){
  if(event.method==="Runtime.exceptionThrown")
   errors.push(event.params?.exceptionDetails?.text??"uncaught exception");
  else if(event.method==="Runtime.consoleAPICalled"&&event.params?.type==="error")
   errors.push((event.params.args??[]).map(arg=>arg.value??arg.description??"").join(" "));
  else if(event.method==="Log.entryAdded"&&event.params?.level==="error")
   errors.push(event.params.text??"log error");
 }
 return errors;
}

/** Render the page, wait for the first frame, screenshot, and report the stats. */
export async function captureWorldPage({page,out,width=1440,height=900,timeoutMs=60000,
 evaluate=null}){
 const pagePath=resolve(page);
 if(!existsSync(pagePath))throw new Error("R350_CAPTURE missing page "+page);
 const outPath=resolve(out);
 const deadline=Date.now()+timeoutMs;
 const profile=mkdtempSync(join(tmpdir(),"r350-chrome-"));
 const chrome=spawn(findChrome(),[
  "--headless=new","--disable-gpu","--hide-scrollbars","--mute-audio",
  "--no-first-run","--no-default-browser-check","--disable-extensions",
  "--disable-background-networking","--disable-sync","--disable-default-apps",
  "--allow-file-access-from-files","--remote-debugging-port=0",
  "--user-data-dir="+profile,"--window-size="+width+","+height,"about:blank"
 ],{stdio:"ignore",windowsHide:true});
 let cdp=null;
 try{
  const {port}=await waitForPort(profile,deadline);
  const target=await pageTarget(port,deadline);
  cdp=new Cdp(target.webSocketDebuggerUrl,deadline);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride",
   {width,height,deviceScaleFactor:1,mobile:false});
  const navigation=await cdp.send("Page.navigate",{url:pathToFileURL(pagePath).href});
  if(navigation.errorText)throw new Error("R350_CAPTURE navigation "+navigation.errorText);
  let stats=null;
  while(Date.now()<deadline){
   const probe=await cdp.send("Runtime.evaluate",{expression:
    "JSON.stringify(window.__bspWorldStats||null)",returnByValue:true});
   const raw=probe?.result?.value;
   if(raw&&raw!=="null"){
    const candidate=JSON.parse(raw);
    if(candidate&&candidate.frames>0){stats=candidate;break;}
   }
   await sleep(100);
  }
  if(!stats)throw new Error("R350_CAPTURE page never rendered a frame");
  let evaluateResult=null;
  if(evaluate){
   const applied=await cdp.send("Runtime.evaluate",
    {expression:evaluate,returnByValue:true,awaitPromise:true});
   if(applied?.exceptionDetails)
    throw new Error("R350_CAPTURE evaluate failed: "+
     (applied.exceptionDetails.text??"exception"));
   evaluateResult=applied?.result?.value??null;
   /* The evaluate can toggle a view mode; report the state after it, not before. */
   await cdp.send("Runtime.evaluate",{expression:
    "window.__bspWorldMeasure&&window.__bspWorldMeasure()",returnByValue:true});
   const refreshed=await cdp.send("Runtime.evaluate",{expression:
    "JSON.stringify(window.__bspWorldStats||null)",returnByValue:true});
   const raw=refreshed?.result?.value;
   if(raw)stats={...stats,...JSON.parse(raw)};
   await sleep(160);
  }
  /* Let the compositor present the frame the evaluate just drew. */
  await cdp.send("Runtime.evaluate",{expression:
   "new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))",
   awaitPromise:true}).catch(()=>{});
  await sleep(80);
  const shot=await cdp.send("Page.captureScreenshot",{format:"png",captureBeyondViewport:false});
  if(!shot?.data)throw new Error("R350_CAPTURE empty screenshot");
  writeFileSync(outPath,Buffer.from(shot.data,"base64"));
  const errors=consoleErrors(cdp.events);
  return {page:pagePath,out:outPath,bytes:Buffer.from(shot.data,"base64").length,
   stats,errors,evaluateResult,chrome:findChrome()};
 }finally{
  try{await cdp?.send("Browser.close");}catch{}
  cdp?.close();
  await sleep(100);
  if(!chrome.killed)chrome.kill();
  try{rmSync(profile,{recursive:true,force:true,maxRetries:3,retryDelay:100});}catch{}
 }
}

function parseArgs(argv){
 const options={page:null,out:"tmp/r350-capture.png",width:1440,height:900,evaluate:null};
 for(let index=0;index<argv.length;index++){
  const flag=argv[index],value=argv[index+1];
  if(["--page","--out","--width","--height","--evaluate"].includes(flag)&&value===undefined)
   throw new Error("R350_CAPTURE missing value for "+flag);
  if(flag==="--page")options.page=value;
  else if(flag==="--out")options.out=value;
  else if(flag==="--width")options.width=Number(value);
  else if(flag==="--height")options.height=Number(value);
  else if(flag==="--evaluate")options.evaluate=value;
  else throw new Error("R350_CAPTURE unknown argument "+flag);
  index++;
 }
 if(!options.page)throw new Error("R350_CAPTURE --page is required");
 return options;
}

if(process.argv[1]&&resolve(process.argv[1])===resolve(fileURLToPath(import.meta.url))){
 const options=parseArgs(process.argv.slice(2));
 captureWorldPage(options).then(result=>{
  console.log("R350_CAPTURE png="+result.out+" bytes="+result.bytes+
   " faces="+result.stats.drawn+" colors="+result.stats.colors+
   " coverage="+result.stats.coverage+" errors="+result.errors.length);
  if(result.stats.coverage<0.02)
   throw new Error("R350_CAPTURE canvas looks empty (coverage "+
    result.stats.coverage+")");
  if(result.errors.length)throw new Error("R350_CAPTURE console errors: "+
   result.errors.join(" | "));
 }).catch(error=>{
  console.error("R350_CAPTURE_FAILED "+(error?.message??String(error)));
  process.exitCode=1;
 });
}

