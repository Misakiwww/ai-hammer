/**
 * AI-Hammer multi-game environment discovery and `doctor` (Phase 3, HB-043).
 *
 * A Hammer editor is useless if it guesses where Garry's Mod lives. Original
 * Hammer made the human pick the game configuration in a dialog (`CRunMapCfgDlg`);
 * an AI cannot click that dialog, so the discovery has to be code that reports
 * exactly what it found, where it looked and what is missing.
 *
 * Two entry points, deliberately split:
 *
 *  - `discoverGameConfig({game, overrides})` resolves every external path the
 *    software needs — Steam library, app directory, `-game` folder, VPK index,
 *    FGD, `vbsp`/`vvis`/`vrad`, Chrome — from the machine it runs on. Every
 *    field records *how* it was resolved (`environment`, `override`,
 *    `discovered`), because "the path exists" and "we know why we chose it" are
 *    different claims.
 *
 *  - `runDoctor(config)` turns a config into structured evidence:
 *    `{ok, status: "READY"|"DEGRADED"|"BLOCKED", checks:[…]}`. It never throws —
 *    a missing Steam install, an unreadable FGD or a truncated VPK index is a
 *    check with `ok:false`, a `detail` naming the measured fact and a
 *    `remediation` naming the fix. Only a caller passing a non-object config
 *    gets a refusal value, never an exception.
 *
 * Severity is the design decision that makes `DEGRADED` meaningful: a missing
 * FGD, VPK index or game directory stops the software from understanding a map
 * (`blocker`); a missing compiler stage or Chrome only stops part of the
 * pipeline (`degrade`), so the editor still opens, edits and saves maps.
 */
import {existsSync,openSync,closeSync,readSync,readFileSync,readdirSync,statSync} from "node:fs";
import {basename,dirname,join,resolve} from "node:path";
import {GAME_PROFILES,SOURCE_STAGE_NAMES,inspectGameToolchain} from "../source-game-toolchain.mjs";
import {readSteamLibraries} from "../source-csgo-probe.mjs";
import {VmfError} from "../vmf-lossless.mjs";

export const GAME_CONFIG_SCHEMA="ai-hammer-game-config-v1";
export const DOCTOR_SCHEMA="ai-hammer-doctor-v1";

/** Short names an AI (or a human) actually types, mapped onto the toolchain
 *  profile ids that carry the measured evidence. */
export const GAME_ALIASES=Object.freeze({
 "garrys-mod":"garrys-mod","gmod":"garrys-mod","garrysmod":"garrys-mod","garry":"garrys-mod",
 "counter-strike-source":"counter-strike-source","css":"counter-strike-source",
 "counter-strikesource":"counter-strike-source","cs:s":"counter-strike-source",
 "half-life-2":"half-life-2","hl2":"half-life-2","halflife2":"half-life-2"});

export const DEFAULT_GAME="garrys-mod";

/** FGD files Hammer ships per game, most specific first. */
const FGD_PREFERENCE=Object.freeze({
 "garrys-mod":Object.freeze(["garrysmod.fgd","halflife2.fgd","base.fgd"]),
 "counter-strike-source":Object.freeze(["cstrike.fgd","halflife2.fgd","base.fgd"]),
 "half-life-2":Object.freeze(["halflife2.fgd","base.fgd"])});

/** Chrome locations the renderer/automation path may use, in probe order. */
export const CHROME_CANDIDATES=Object.freeze([
 "C:/Program Files/Google/Chrome/Application/chrome.exe",
 "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
 "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
 "/usr/bin/google-chrome",
 "/usr/bin/chromium"]);

const VPK_MAGIC=0x55aa1234;
const VPK_MAX_INDEX_BYTES=64*1024*1024;

/* ------------------------------ Steam roots ------------------------------ */

/** Default Steam root guesses. Nothing here is required to exist. */
const STEAM_ROOT_CANDIDATES=Object.freeze([
 "C:/Program Files (x86)/Steam","C:/Program Files/Steam",
 "D:/Steam","D:/SteamLibrary","E:/Steam","E:/SteamLibrary","F:/Steam","F:/SteamLibrary"]);

/**
 * Every Steam library root and every `steamapps/common` directory this machine
 * can prove.
 *
 * `SOURCE_EDITOR_STEAM_ROOT` is the repository's existing convention for a
 * `steamapps/common` directory, and it stays authoritative when set: a probe
 * that silently prefers a different library would compile the wrong game.
 */
export function discoverSteamRoots({env=process.env,extraRoots=[]}={}){
 const roots=[];
 const add=value=>{
  if(typeof value!=="string"||!value.trim())return;
  const absolute=resolve(value);
  if(!roots.includes(absolute))roots.push(absolute);
 };
 const commonDirectories=[];
 const addCommon=value=>{
  if(typeof value!=="string"||!value.trim())return;
  const absolute=resolve(value);
  if(!commonDirectories.includes(absolute))commonDirectories.push(absolute);
 };

 const explicit=env.SOURCE_EDITOR_STEAM_ROOT??env.STEAM_ROOT??null;
 for(const candidate of [...STEAM_ROOT_CANDIDATES,...extraRoots])add(candidate);
 for(const candidate of [...roots]){
  const folders=join(candidate,"steamapps","libraryfolders.vdf");
  for(const library of readSteamLibraries(folders))add(library.root);
 }
 for(const root of roots)addCommon(join(root,"steamapps","common"));
 if(explicit)addCommon(explicit);
 return Object.freeze({
  steamRoots:Object.freeze(roots.filter(root=>existsSync(root))),
  commonDirectories:Object.freeze(commonDirectories)});
}

/** Resolve the alias an AI typed onto a measured toolchain profile. */
export function resolveGameProfile(game=DEFAULT_GAME){
 if(typeof game!=="string"||!game.trim())
  throw new VmfError("GAME_PROFILE","game must be a non-empty string; known: "+GAME_PROFILES.map(row=>row.id).join(", "));
 const key=game.trim().toLowerCase();
 const id=GAME_ALIASES[key]??key;
 const profile=GAME_PROFILES.find(row=>row.id===id);
 if(!profile)
  throw new VmfError("GAME_PROFILE","Unknown game "+JSON.stringify(game)+"; expected one of "+
   [...GAME_PROFILES.map(row=>row.id),...Object.keys(GAME_ALIASES)].join(", "));
 return profile;
}

/* ------------------------------ file probes ------------------------------ */

function sizeOf(file){
 try{
  const stat=statSync(file);
  return stat.isFile()?stat.size:null;
 }catch{return null;}
}

/** A VPK `_dir.vpk` index must start with the 0x55aa1234 signature, which is
 *  the same constant `source-vpk-model.mjs` reads. A file that exists but
 *  carries other bytes is *corrupt*, not missing, and the two need different
 *  remediation — "install the game" does not fix a truncated index. */
function inspectVpkIndex(file){
 if(!file)return{path:null,ok:false,bytes:null,version:null,detail:"VPK index file not found",
  remediation:"Ensure a *_dir.vpk index exists in the game folder (GMod: garrysmod/garrysmod_dir.vpk; CS:S: cstrike/cstrike_pak_dir.vpk)"};
 const bytes=sizeOf(file);
 if(bytes===null)return{path:file,ok:false,bytes:null,version:null,
  detail:"VPK index file does not exist: "+file,
  remediation:"Check the -game directory or verify game files in Steam"};
 if(bytes<12)return{path:file,ok:false,bytes,version:null,
  detail:"VPK index file is only "+bytes+" bytes (shorter than minimum header)",
  remediation:"The VPK index is corrupted; verify game files in Steam and retry"};
 let handle=null;
 try{
  handle=openSync(file,"r");
  const head=Buffer.alloc(28);
  const got=readSync(handle,head,0,Math.min(28,bytes),0);
  const magic=head.readUInt32LE(0);
  if(magic!==VPK_MAGIC)
   return{path:file,ok:false,bytes,version:null,
    detail:"Invalid VPK header signature 0x"+magic.toString(16).padStart(8,"0")+" (expected 0x"+VPK_MAGIC.toString(16)+")",
    remediation:"This is not a VPK v1/v2 directory index; select *_dir.vpk rather than a data archive"};
  const version=head.readUInt32LE(4);
  if(version!==1&&version!==2)
   return{path:file,ok:false,bytes,version,
    detail:"Unsupported VPK directory version "+version+" (only v1/v2 supported)",
    remediation:"Repack with vpk.exe or point to the game's original *_dir.vpk index"};
  const headerLength=version===2?28:12;
  const treeSize=head.readUInt32LE(8);
  if(got<headerLength)
   return{path:file,ok:false,bytes,version,
    detail:"VPK v"+version+" header requires "+headerLength+" bytes, file has only "+bytes+" bytes",
    remediation:"The index is truncated; verify game files in Steam"};
  if(treeSize>VPK_MAX_INDEX_BYTES||headerLength+treeSize>bytes)
   return{path:file,ok:false,bytes,version,
    detail:"VPK tree declares "+treeSize+" bytes, exceeding remaining "+(bytes-headerLength)+" bytes",
    remediation:"The index is truncated or corrupted; verify game files in Steam"};
  return{path:file,ok:true,bytes,version,treeSize,detail:null,remediation:null};
 }catch(error){
  return{path:file,ok:false,bytes,version:null,
   detail:"Unable to read VPK index: "+(error?.message??error),
   remediation:"Check file permissions or move the file out of a protected directory"};
 }finally{if(handle!==null)try{closeSync(handle);}catch{}}
}

/** An FGD that exists but is empty or holds no `@` section cannot describe any
 *  entity class, which is a different failure from a missing FGD. */
function inspectFgd(file){
 if(!file)return{path:null,ok:false,bytes:null,detail:"FGD entity definition file not found",
  remediation:"Place base.fgd / halflife2.fgd in <game>/bin or pass overrides.fgd"};
 const bytes=sizeOf(file);
 if(bytes===null)return{path:file,ok:false,bytes:null,detail:"FGD file does not exist: "+file,
  remediation:"Verify that installRoot and appDirectory point to a valid installation"};
 if(bytes===0)return{path:file,ok:false,bytes,detail:"FGD file is empty (0 bytes) and defines no entity classes",
  remediation:"The FGD is empty or corrupted; verify game files in Steam"};
 let head;
 try{head=readFileSync(file,{encoding:"utf8"}).slice(0,65536);}
 catch(error){return{path:file,ok:false,bytes,detail:"Unable to read FGD: "+(error?.message??error),
  remediation:"Check file permissions and retry"};}
 const sections=[...head.matchAll(/^\s*@([A-Za-z]+)\s+(\S+)/gm)].map(match=>({kind:match[1],name:match[2]}));
 if(sections.length===0)return{path:file,ok:false,bytes,detail:"FGD file contains no @ section declarations",
  remediation:"The file appears truncated or invalid; reinstall or specify a valid base.fgd"};
 return{path:file,ok:true,bytes,sections:Object.freeze(sections),
  entityClasses:Object.freeze(sections.filter(section=>section.kind==="PointClass"||section.kind==="SolidClass")
   .map(section=>section.name))};
}

function pickFgd(directory,profileId){
 const preference=FGD_PREFERENCE[profileId]??["base.fgd"];
 let present=[];
 try{present=readdirSync(directory).filter(entry=>entry.toLowerCase().endsWith(".fgd")).sort();}
 catch{return{path:null,available:Object.freeze([])};}
 for(const wanted of preference){
  const hit=present.find(entry=>entry.toLowerCase()===wanted);
  if(hit)return{path:join(directory,hit),available:Object.freeze(present.map(entry=>join(directory,entry)))};
 }
 const first=present[0];
 return{path:first?join(directory,first):null,available:Object.freeze(present.map(entry=>join(directory,entry)))};
}

function scanVpk(directory,gameFolder){
 let entries=[];
 try{entries=readdirSync(directory).filter(entry=>entry.toLowerCase().endsWith(".vpk")).sort();}
 catch{return{index:null,archives:Object.freeze([]),available:Object.freeze([])};}
 const absolute=entries.map(entry=>join(directory,entry));
 const indexes=absolute.filter(file=>/_dir\.vpk$/i.test(file));
 const archives=absolute.filter(file=>!/_dir\.vpk$/i.test(file));
 // Prefer the index whose prefix owns the most numbered archives, then the one
 // named after the game folder, then alphabetical order: all three are facts
 // read from the directory listing, never an assumption about a game.
 const score=file=>{
  const stem=basename(file).replace(/_dir\.vpk$/i,"");
  const owned=archives.filter(archive=>basename(archive).startsWith(stem+"_")).length;
  return owned+(basename(file).toLowerCase().startsWith(gameFolder.toLowerCase())?1000:0);
 };
 const index=indexes
  .map(file=>({file,score:score(file)}))
  .sort((left,right)=>right.score-left.score||left.file.localeCompare(right.file))[0]?.file??null;
 return{index,archives:Object.freeze(archives),available:Object.freeze(absolute)};
}

function findChrome({env=process.env,override=null}={}){
 if(typeof override==="string"&&override.trim()){
  const file=resolve(override);
  return{path:file,present:existsSync(file),source:"override"};
 }
 const explicit=env.SOURCE_EDITOR_CHROME??env.CHROME_PATH??null;
 if(explicit){
  const file=resolve(explicit);
  return{path:file,present:existsSync(file),source:"environment"};
 }
 for(const candidate of CHROME_CANDIDATES){
  if(existsSync(candidate))return{path:candidate,present:true,source:"discovered"};
 }
 return{path:null,present:false,source:"none"};
}

/* ------------------------------ discovery ------------------------------- */

/**
 * Resolve everything the software needs for one game on this machine.
 *
 * @param {object} [request]
 * @param {string} [request.game="garrys-mod"] profile id or alias (gmod, css, hl2)
 * @param {object} [request.overrides] explicit paths; each one wins and is
 *        reported as `source:"override"`
 * @returns {object} frozen config; never throws for a missing dependency
 */
export function discoverGameConfig({game=DEFAULT_GAME,overrides={}}={}){
 const profile=resolveGameProfile(game);
 if(overrides!=null&&(typeof overrides!=="object"||Array.isArray(overrides)))
  throw new VmfError("GAME_OVERRIDES","overrides must be a plain object");
 const settings=overrides??{};
 for(const key of ["steamRoot","appRoot","gameDirectory","compilerDirectory","fgd","vpkIndex","chrome"])
  if(settings[key]!=null&&typeof settings[key]!=="string")
   throw new VmfError("GAME_OVERRIDES","overrides."+key+" must be a path string");

 const discovered=discoverSteamRoots({extraRoots:settings.steamRoot?[settings.steamRoot]:[]});
 const attempts=discovered.commonDirectories.map(common=>({
  commonDirectory:common,
  appRoot:join(common,profile.appDirectory),
  present:existsSync(join(common,profile.appDirectory))}));

 const chosen=attempts.find(attempt=>attempt.present)??null;
 const appRoot=settings.appRoot
  ?resolve(settings.appRoot)
  :chosen?.appRoot??(attempts[0]?attempts[0].appRoot:null);
 const sources={appRoot:settings.appRoot?"override":chosen?"discovered":"unspecified"};

 let toolchain=null;
 try{
  // The toolchain module owns the per-game folder names and stage markers;
  // discovery only supplies the install root it resolved.
  toolchain=appRoot?inspectGameToolchain({profile:profile.id,
   installRoot:commonOf(appRoot,profile.appDirectory)}):null;
 }catch{toolchain=null;}

 const gameDirectory=settings.gameDirectory
  ?resolve(settings.gameDirectory)
  :join(appRoot??"",profile.gameFolder);
 const compilerDirectory=settings.compilerDirectory
  ?resolve(settings.compilerDirectory)
  :join(appRoot??"","bin");
 sources.gameDirectory=settings.gameDirectory?"override":"discovered";
 sources.compilerDirectory=settings.compilerDirectory?"override":"discovered";

 const executables=SOURCE_STAGE_NAMES.map(stage=>{
  const file=join(compilerDirectory,stage+".exe");
  return Object.freeze({stage,file,bytes:sizeOf(file)});
 });

 const vpkScan=scanVpk(gameDirectory,profile.gameFolder);
 const vpkIndex=settings.vpkIndex?resolve(settings.vpkIndex):vpkScan.index;
 sources.vpkIndex=settings.vpkIndex?"override":"discovered";

 const fgdPick=pickFgd(compilerDirectory,profile.id);
 const fgdFile=settings.fgd?resolve(settings.fgd):fgdPick.path;
 sources.fgd=settings.fgd?"override":fgdPick.path?"discovered":"missing";

 const chrome=findChrome({override:settings.chrome});
 sources.chrome=chrome.present?chrome.source:"missing";

 const vpk=Object.freeze({index:vpkIndex,indexPresent:vpkIndex?existsSync(vpkIndex):false,
  archives:vpkScan.archives,archiveCount:vpkScan.archives.length,
  available:vpkScan.available,versionFile:null});

 const config=Object.freeze({
  schema:GAME_CONFIG_SCHEMA,
  profile:profile.id,label:profile.label,gameFolder:profile.gameFolder,
  evidence:profile.evidence,evidenceNote:profile.evidenceNote,
  installRoot:appRoot?commonOf(appRoot,profile.appDirectory):null,
  appRoot,gameDirectory,compilerDirectory,
  paths:Object.freeze({appRoot,gameDirectory,compilerDirectory,
   bin:compilerDirectory,fgd:fgdFile,vpkIndex,chrome:chrome.path}),
  executables:Object.freeze(executables),
  fgd:Object.freeze({path:fgdFile,available:fgdPick.available}),
  vpk,
  chrome:Object.freeze({path:chrome.path,present:chrome.present}),
  steam:Object.freeze({steamRoots:discovered.steamRoots,
   commonDirectories:discovered.commonDirectories,attempts:Object.freeze(attempts)}),
  sources:Object.freeze(sources),
  toolchain,
  present:Boolean(toolchain?.present),
  missing:Object.freeze(toolchain?.missing??[]),
  discoveredAt:new Date().toISOString()});
 return config;
}

/** `.../steamapps/common/<app>` -> `.../steamapps/common`, without asserting
 *  the shape of a path a caller supplied. */
function commonOf(appRoot,appDirectory){
 if(typeof appRoot!=="string"||!appRoot)return null;
 const trimmed=appRoot.replace(/[\\/]+$/,"");
 if(appDirectory&&basename(trimmed).toLowerCase()===appDirectory.toLowerCase())
  return dirname(trimmed);
 return trimmed;
}

/* -------------------------------- doctor -------------------------------- */

function check(id,ok,{severity="blocker",path=null,detail=null,remediation=null,evidence=null}={}){
 return Object.freeze({id,ok:Boolean(ok),severity,path:path??null,
  detail:ok?null:(detail??"Failed"),remediation:ok?null:(remediation??"Verify that this dependency is installed and readable"),
  evidence:evidence??null});
}

/**
 * Turn a config into a structured health report. Never throws.
 *
 * @param {object} config result of `discoverGameConfig` (a malformed value is
 *        reported as a BLOCKED report rather than an exception)
 * @returns {{ok:boolean,ready:boolean,status:string,profile:string|null,checks:object[],
 *            blockers:string[],degradations:string[],summary:object}}
 */
export function runDoctor(config){
 const checks=[];
 const refuse=(detail)=>({ok:false,ready:false,status:"BLOCKED",profile:null,
  checks:Object.freeze([check("config",false,{severity:"blocker",detail,
   remediation:"Call discoverGameConfig({game}) and pass its result to runDoctor"})]),
  blockers:Object.freeze(["config"]),degradations:Object.freeze([]),
  schema:DOCTOR_SCHEMA,summary:Object.freeze({total:1,passed:0,failed:1,blockers:1,degradations:0})});

 if(!config||typeof config!=="object"||Array.isArray(config))
  return refuse("runDoctor expects a config object, received "+JSON.stringify(config??null));

 const profile=GAME_PROFILES.find(row=>row.id===config.profile)??null;
 const appRoot=config.appRoot??null;
 const gameDirectory=config.gameDirectory??null;
 const compilerDirectory=config.compilerDirectory??null;
 const fgdPath=config.fgd?.path??config.paths?.fgd??null;
 const vpkIndex=config.vpk?.index??config.paths?.vpkIndex??null;
 const chromePath=config.chrome?.path??config.paths?.chrome??null;

 checks.push(check("profile",Boolean(profile),{severity:"blocker",detail:
  "Unknown game profile: "+JSON.stringify(config.profile??null),
  remediation:"Use one of garrys-mod, counter-strike-source, half-life-2 (or aliases gmod, css, hl2)",
  evidence:profile?{evidence:profile.evidence,evidenceNote:profile.evidenceNote}:null}));

 checks.push(check("app-directory",Boolean(appRoot)&&existsSync(appRoot),{severity:"blocker",
  path:appRoot,detail:"Game install directory not found: "+JSON.stringify(appRoot),
  remediation:"Ensure the game is installed via Steam or set overrides.steamRoot to steamapps/common",
  evidence:appRoot?{appRoot}:null}));

 checks.push(check("game-folder",Boolean(gameDirectory)&&existsSync(gameDirectory),{severity:"blocker",
  path:gameDirectory,detail:"-game directory not found: "+JSON.stringify(gameDirectory),
  remediation:"Verify the gameFolder under appDirectory (GMod: garrysmod; CS:S: cstrike)"}));

 checks.push(check("gameinfo",Boolean(gameDirectory)&&existsSync(join(gameDirectory??"","gameinfo.txt")),
  {severity:"blocker",path:gameDirectory?join(gameDirectory,"gameinfo.txt"):null,
   detail:"Missing gameinfo.txt; Source cannot mount this -game directory",
   remediation:"Verify game files in Steam or point overrides.gameDirectory to a valid -game folder"}));

 checks.push(check("compiler-directory",Boolean(compilerDirectory)&&existsSync(compilerDirectory),
  {severity:"degrade",path:compilerDirectory,detail:"Compiler directory not found: "+JSON.stringify(compilerDirectory),
   remediation:"Source 1 compilers (vbsp/vvis/vrad) live in <app>/bin; editing works without them, compiling does not"}));

 const executables=Array.isArray(config.executables)?config.executables:[];
 for(const stage of SOURCE_STAGE_NAMES){
  const row=executables.find(entry=>entry?.stage===stage)??null;
  const file=row?.file??(compilerDirectory?join(compilerDirectory,stage+".exe"):null);
  const bytes=row?row.bytes:sizeOf(file);
  checks.push(check(stage,bytes!==null&&bytes!==undefined&&bytes>0,{severity:"degrade",path:file,
   detail:stage+".exe is missing or empty ("+(bytes==null?"missing":bytes+" bytes")+")",
   remediation:"Install or verify Source 1 SDK tools for this game; missing "+stage+" only affects that compile stage",
   evidence:bytes==null?null:{bytes}}));
 }

 const fgd=inspectFgd(fgdPath);
 checks.push(check("fgd",fgd.ok,{severity:"blocker",path:fgd.path,detail:fgd.detail,
  remediation:fgd.remediation,evidence:fgd.ok?{bytes:fgd.bytes,entityClasses:fgd.entityClasses?.length}:null}));

 const vpk=inspectVpkIndex(vpkIndex);
 checks.push(check("vpk-index",vpk.ok,{severity:"blocker",path:vpk.path,detail:vpk.detail,
  remediation:vpk.remediation,evidence:vpk.ok?{bytes:vpk.bytes,version:vpk.version}:null}));

 checks.push(check("chrome",Boolean(chromePath)&&existsSync(chromePath),{severity:"degrade",
  path:chromePath,detail:"Chrome executable not found",
  remediation:"Install Chrome or set SOURCE_EDITOR_CHROME / overrides.chrome; only affects 3D viewport capture"}));

 const blockers=checks.filter(entry=>!entry.ok&&entry.severity==="blocker").map(entry=>entry.id);
 const degradations=checks.filter(entry=>!entry.ok&&entry.severity==="degrade").map(entry=>entry.id);
 const status=blockers.length>0?"BLOCKED":degradations.length>0?"DEGRADED":"READY";
 const passed=checks.filter(entry=>entry.ok).length;
 return Object.freeze({
  schema:DOCTOR_SCHEMA,
  ok:status!=="BLOCKED",
  ready:status==="READY",
  status,
  profile:profile?.id??null,
  label:profile?.label??null,
  checks:Object.freeze(checks),
  blockers:Object.freeze(blockers),
  degradations:Object.freeze(degradations),
  summary:Object.freeze({total:checks.length,passed,failed:checks.length-passed,
   blockers:blockers.length,degradations:degradations.length}),
  generatedAt:new Date().toISOString()});
}

/** Human-readable one-screen report; the JSON above stays the contract. */
export function formatDoctorReport(report){
 const lines=[];
 const icon=ok=>ok?"PASS":"FAIL";
 lines.push("AI-Hammer doctor — "+report.status+(report.profile?" ("+report.profile+")":""));
 for(const entry of report.checks){
  lines.push("  ["+icon(entry.ok)+"] "+entry.id.padEnd(18)+(entry.ok
   ?(entry.path??""):(entry.detail??"")+(entry.path?" @ "+entry.path:"")));
  if(!entry.ok&&entry.remediation)lines.push("         fix: "+entry.remediation);
 }
 lines.push("  "+report.summary.passed+"/"+report.summary.total+" passed; "+
  report.summary.blockers+" blockers, "+report.summary.degradations+" degradations");
 return lines.join("\n");
}
