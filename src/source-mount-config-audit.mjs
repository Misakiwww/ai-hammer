import {readFileSync,lstatSync} from "node:fs";
import {VmfError,digest} from "./vmf-lossless.mjs";
import {resolveGameSubpath} from "./steam-paths.mjs";
const configs=Object.freeze({
 client:resolveGameSubpath("GarrysMod","garrysmod","cfg","mount.cfg"),
 isolatedServer:"artifacts/isolated-gmod-ds/server/garrysmod/cfg/mount.cfg",
 isolatedDepots:"artifacts/isolated-gmod-ds/server/garrysmod/cfg/mountdepots.txt"
});
const fail=(code,message)=>{throw new VmfError(code,message)};
export function parseSourceMountKeyValues(text,expectedRoot){
 if(typeof text!=="string"||text.length>8192)
  fail("MOUNT_KV_SIZE","Bounded Source configuration required");
 let i=0;const tokens=[];
 while(i<text.length){
  const c=text[i];
  if(/\s/.test(c)){i++;continue;}
  if(c==="/"&&text[i+1]==="/"){
   while(i<text.length&&text[i]!=="\n")i++;
   continue;
  }
  if(c==="{"||c==="}"){tokens.push(c);i++;continue;}
  if(c!=='"')fail("MOUNT_KV_TOKEN","Unexpected unquoted Valve KeyValues token");
  let value="";i++;
  let closed=false;
  while(i<text.length){
   const ch=text[i++];
   if(ch==='"'){closed=true;break;}
   if(ch==="\n"||ch==="\r")fail("MOUNT_KV_QUOTE","Unterminated configuration string");
   if(ch==="\\"){
    if(i>=text.length)fail("MOUNT_KV_ESCAPE","Trailing backslash");
    const next=text[i++];
    if(next==='"'||next==="\\")value+=next;
    else value+="\\"+next; // Preserve Windows game path escapes.
   }else value+=ch;
   if(value.length>512)fail("MOUNT_KV_SIZE","Overlong KeyValues string");
  }
  if(!closed)fail("MOUNT_KV_QUOTE","Unterminated configuration string");
  tokens.push(value);
  if(tokens.length>128)fail("MOUNT_KV_SIZE","Too many KeyValues tokens");
 }
 if(tokens.length<3||tokens[0].toLowerCase()!==expectedRoot||tokens[1]!=="{"||
    tokens.at(-1)!=="}"||(tokens.length-3)%2!==0)
  fail("MOUNT_KV_LAYOUT","Wrong Source config root or object shape");
 const entries=new Map();
 for(let k=2;k<tokens.length-1;k+=2){
  const key=tokens[k],value=tokens[k+1];
  if(!key||key==="{"||key==="}"||value==="{"||value==="}"||
     entries.has(key.toLowerCase()))
   fail("MOUNT_KV_LAYOUT","Nested or duplicate Source mount field");
  entries.set(key.toLowerCase(),value);
 }
 return entries;
}
function view(path,root){
 const st=lstatSync(path);
 if(!st.isFile()||st.isSymbolicLink()||st.size>8192)
  fail("MOUNT_KV_REDIRECT","Refuse unexpected or redirected game config");
 const bytes=readFileSync(path),text=bytes.toString("utf8"),
  parsed=parseSourceMountKeyValues(text,root);
 return {sha256:digest(bytes),declaredEntries:parsed.size,
  cstrikeValuePresent:parsed.has("cstrike"),
  cstrikeFlagEnabled:parsed.get("cstrike")==="1"};
}
/** Only compares on-disk Steam and isolated server configuration. Neither
 * auto-mount behavior nor an actual running GMod resource path is observed. */
export function auditInstalledSourceMounts(){
 const actual=view(configs.client,"mountcfg"),
  isolated=view(configs.isolatedServer,"mountcfg"),
  depots=view(configs.isolatedDepots,"gamedepotsystem");
 return {schema:"source1-static-gmod-css-mount-audit-r53",
  actualClientMount:actual,isolatedServerMount:isolated,isolatedDepotFlags:depots,
  actualClientExplicitCstrikeMount:actual.cstrikeValuePresent,
  isolatedServerExplicitCstrikeMount:isolated.cstrikeValuePresent,
  isolatedServerCstrikeDepotOptIn:depots.cstrikeFlagEnabled,
  cssAutomaticMountMechanismUnverified:true,gameRuntimeNotInspected:true,
  noGameConfigChanges:true};
}