/** P8-3: what the Counter-Strike: Global Offensive install on this machine can
 * and cannot do, measured instead of asserted.
 *
 * The R365 manifest and the capability page both said one thing about CSGO:
 * "CS2 files are Source 2, and v21+ is a Source 2 packaging format". The first
 * half is true of CS2 and the second half is not: the eight v21 `.bsp` files
 * this repository's own sample directory ships are plain 64-lump directories
 * with a readable entity lump. A claim that outlives the bytes it describes is
 * exactly what the R355 pinned-input convention forbids, so this module turns
 * the question into three buckets measured on disk:
 *
 *  - MEASURED     the claim was reproduced here, with numbers;
 *  - ENV_BLOCKED  the machine lacks the input the claim needs, and `missing`
 *                 names what is absent;
 *  - UNSUPPORTED  the code deliberately refuses, and the reason is a decision
 *                 this repository took rather than a gap on this disk.
 *
 * Nothing here downloads, launches or installs anything. A missing directory is
 * a skip with a code, never a pass.
 */
import {existsSync,readFileSync,readdirSync,statSync} from "node:fs";
import {basename,extname,join,resolve} from "node:path";
import {decompileBspToVmf,parseBspEntityLump} from "./source-bsp-decompile.mjs";
import {GAME_PROFILES,inspectGameToolchain} from "./source-game-toolchain.mjs";

export const CSGO_PROBE_SCHEMA="source-csgo-probe-v1";

/** The only three verdicts a probed claim may carry. */
export const BUCKETS=Object.freeze({
  MEASURED:"MEASURED",
  ENV_BLOCKED:"ENV_BLOCKED",
  UNSUPPORTED:"UNSUPPORTED"});

/** One outcome per sampled `.bsp`, resolved from the bytes only. */
export const MAP_OUTCOMES=Object.freeze({
  DECOMPILED:"DECOMPILED",
  NO_WORLD_SOLIDS:"NO_WORLD_SOLIDS",
  COMPRESSED_UNSUPPORTED:"COMPRESSED_UNSUPPORTED",
  ENTITIES_ONLY:"ENTITIES_ONLY",
  BSP_ERROR:"BSP_ERROR",
  NOT_SAMPLED:"NOT_SAMPLED"});

export const CS2_APP_DIRECTORY="Counter-Strike Global Offensive";
export const CS2_APP_ID="730";
export const SOURCE1_COMPILERS=Object.freeze(["vbsp","vvis","vrad"]);
/** A Source 1 BSP header: a 4-byte magic, 4-byte version, then 64 lumps of
 * 16 bytes each. */
export const LUMPS=64;
export const HEADER_BYTES=8+LUMPS*16;
const MAX_WALK=4000;

/** Steam writes `libraryfolders.vdf` as nested key/value pairs; only `path`
 * matters here, and an unreadable file must not throw. */
export function readSteamLibraries(file){
  if(!file||!existsSync(file))return Object.freeze([]);
  let text;
  try{text=readFileSync(file,"utf8");}catch{return Object.freeze([]);}
  const roots=[];
  for(const match of text.matchAll(/"path"\s+"([^"]+)"/g)){
   const root=match[1].replace(/\\\\/g,"\\");
   if(!roots.includes(root))roots.push(root);
  }
  return Object.freeze(roots.map(root=>Object.freeze({root})));
}

function walk(dir,out,limit){
  if(out.length>=limit||!existsSync(dir))return;
  let entries;
  try{entries=readdirSync(dir,{withFileTypes:true});}catch{return;}
  for(const entry of entries){
   if(out.length>=limit)return;
   const file=join(dir,entry.name);
   if(entry.isDirectory())walk(file,out,limit);
   else if(entry.isFile())out.push(file);
  }
}

/** Count the files under one app directory and the extensions that decide
 * whether a Source 1 content pipeline could run at all. */
export function probeAppDirectory(root,appDirectory){
  const path=join(root,"steamapps","common",appDirectory);
  if(!existsSync(path))return Object.freeze({appDirectory,path,present:false,
   files:0,bytes:0,exe:0,vpk:0,bsp:0});
  const files=[];
  walk(path,files,MAX_WALK);
  let bytes=0,exe=0,vpk=0,bsp=0;
  for(const file of files){
   try{bytes+=statSync(file).size;}catch{continue;}
   const extension=extname(file).toLowerCase();
   if(extension===".exe")exe+=1;
   else if(extension===".vpk")vpk+=1;
   else if(extension===".bsp")bsp+=1;
  }
  return Object.freeze({appDirectory,path,present:true,files:files.length,bytes,
   exe,vpk,bsp,capped:files.length>=MAX_WALK});
}

/** The compiler directory of a profile, with the three stage binaries a Source 1
 * build needs. Absent binaries stay absent; they are never substituted. */
export function probeCompilers({profile,installRoot}){
  const toolchain=inspectGameToolchain({profile,installRoot});
  const compilers=SOURCE1_COMPILERS.map(stage=>{
   const file=join(toolchain.compilerDirectory,stage+".exe");
   let bytes=null;
   try{bytes=statSync(file).size;}catch{}
   return Object.freeze({stage,file,present:bytes!==null,bytes});
  });
  return Object.freeze({profile,installRoot:resolve(installRoot),
   compilerDirectory:toolchain.compilerDirectory,gameDirectory:toolchain.gameDirectory,
   gameinfoFile:toolchain.gameinfoFile,compilers:Object.freeze(compilers),
   present:compilers.every(c=>c.present),
   missing:Object.freeze(toolchain.missing)});
}

/**
 * Why a CSGO compile cannot be measured here.
 *
 * The verdict is derived, never asserted: an app directory that exists but has
 * no Source 1 compiler is `INSTALL_STUB`; a directory that is absent everywhere
 * is `NOT_INSTALLED`. Both are ENV_BLOCKED, and a stub is never reported as a
 * working install.
 */
export function probeCsgoInstall({installRoots}){
  const installs=installRoots.map(root=>{
   const app=probeAppDirectory(root,CS2_APP_DIRECTORY);
   const manifest=join(root,"steamapps","appmanifest_"+CS2_APP_ID+".acf");
   const compilers=[];
   if(app.present)walk(join(app.path,"game","bin"),compilers,MAX_WALK);
   const stageBinaries=compilers.filter(file=>{
    // Compare the file name, not the full path: the walk hands back paths with
    // the platform separator, and a hardcoded backslash would miss every binary
    // on a machine that is not Windows.
    const name=basename(file).toLowerCase();
    return SOURCE1_COMPILERS.some(stage=>name===stage+".exe");
   });
   return Object.freeze({root,app,manifest,manifestPresent:existsSync(manifest),
    source1Compilers:Object.freeze(stageBinaries)});
  });
  const anyPresent=installs.some(row=>row.app.present);
  const anyManifest=installs.some(row=>row.manifestPresent);
  const compilers=installs.reduce((sum,row)=>sum+row.source1Compilers.length,0);
  const status=compilers>0?"SOURCE1_COMPILER_PRESENT"
   :anyPresent?"INSTALL_STUB"
   :anyManifest?"MANIFEST_ONLY"
   :"NOT_INSTALLED";
  return Object.freeze({schema:CSGO_PROBE_SCHEMA,appDirectory:CS2_APP_DIRECTORY,
   appId:CS2_APP_ID,installs:Object.freeze(installs),status,
   source1Compilers:compilers,
   // A machine that owns the three binaries is not blocked, and saying so is the
   // whole point of measuring instead of asserting: this bucket follows the probe.
   bucket:compilers>0?BUCKETS.MEASURED:BUCKETS.ENV_BLOCKED,
   missing:Object.freeze(compilers>0?[]:[
    "CS2 安装目录里的 Source 1 编译器（vbsp.exe / vvis.exe / vrad.exe），实测 "+
     compilers+" 个",
    "steamapps/appmanifest_"+CS2_APP_ID+".acf：探测的 "+installs.length+" 个 Steam 库里 "+
     installs.filter(row=>row.manifestPresent).length+" 个存在",
    "任何 CS2/CSGO 的 .bsp 或 .vpk 样本：已存在的 "+installs.filter(row=>row.app.present)
     .length+" 份目录逐个统计为 "+installs.filter(row=>row.app.present)
     .map(row=>"exe="+row.app.exe+" vpk="+row.app.vpk+" bsp="+row.app.bsp).join("、")])});
}

/** Total reading: a v21 map still has a plain entity lump, and a brush entity is
 * the one whose `model` names an inline `*N` brush model. */
function asBuffer(bytes){
  if(Buffer.isBuffer(bytes))return bytes;
  return Buffer.from(bytes.buffer??bytes,bytes.byteOffset??0,bytes.byteLength??bytes.length);
}

/** Every lump header whose bytes carry the LZMA marker, by index.
 *
 * A BSP may be compressed per lump rather than as a whole, so the marker is
 * checked on every non-empty lump instead of being assumed from one of them.
 * Reading only lump 1 happened to be enough for the five maps in this round's
 * sample — they pack nearly every lump — but it neither named which lump it
 * found nor noticed an entity lump that is packed while the geometry is not. */
export function compressedLumpIndexes(bytes){
 const buffer=asBuffer(bytes);
 const found=[];
 for(let index=0;index<LUMPS;index+=1){
  const offset=buffer.readInt32LE(8+index*16);
  const length=buffer.readInt32LE(12+index*16);
  if(offset<=0||length<4||offset+4>buffer.length)continue;
  if(buffer.toString("latin1",offset,offset+4)==="LZMA")found.push(index);
 }
 return Object.freeze(found);
}

/** Version and lump compression, read from the header only. */
export function classifyBsp(bytes){
 const buffer=asBuffer(bytes);
 if(buffer.length<HEADER_BYTES||buffer.toString("ascii",0,4)!=="VBSP")
  throw new Error("NOT_VBSP");
 const version=buffer.readInt32LE(4);
 const compressedLumps=compressedLumpIndexes(buffer);
 return Object.freeze({version,compressed:compressedLumps.length>0,compressedLumps});
}

/** Read the entity lump without going through the geometry reader, so a v21 map
 * that the decompiler refuses is still measured for what it can prove. */
function readEntities(bytes){
  try{
   const buffer=asBuffer(bytes);
   const offset=buffer.readInt32LE(8);
   const length=buffer.readInt32LE(12);
   const blocks=parseBspEntityLump(buffer.toString("utf8",offset,offset+length));
   const worldspawn=blocks.find(block=>block.keys?.classname==="worldspawn")??null;
   const brushEntities=blocks.filter(block=>/^\*\d+$/.test(block.keys?.model??"")).length;
   return Object.freeze({ok:true,blocks:blocks.length,worldspawn:worldspawn!==null,
    brushEntities});
  }catch(error){return Object.freeze({ok:false,error:String(error.message).slice(0,160)});}
}

/** One row per `.bsp`: the version, the compression, the entity evidence, and
 * whichever geometry outcome the current reader can actually produce. */
export function probeOneBsp(file,{bytes=null}={}){
  const content=bytes??readFileSync(file);
  let header;
  try{header=classifyBsp(content);}
  catch(error){return Object.freeze({name:file.split(/[\\/]/).pop(),bytes:content.length,
   outcome:MAP_OUTCOMES.BSP_ERROR,error:String(error.message).slice(0,160)});}
  const entities=readEntities(content);
  const row={name:file.split(/[\\/]/).pop(),bytes:content.length,
   version:header.version,compressed:header.compressed,
   compressedLumps:header.compressedLumps,
   entities:entities.ok?entities:null,entityError:entities.ok?null:entities.error};
  if(header.compressed){
   // Name the lumps instead of asserting which one it was: the marker can sit on
   // the entity lump alone, on the geometry alone, or (as in this round's
   // samples) on nearly every lump at once.
   const packed=header.compressedLumps;
   return Object.freeze({...row,outcome:MAP_OUTCOMES.COMPRESSED_UNSUPPORTED,
    error:"BSP_DECOMPILE_LZMA: "+packed.length+" lump(s) carry an LZMA payload ["+
     packed.join(",")+"]"+(packed.includes(0)
      ?" including the entity lump":"; the entity lump is plain")});
  }
  if(header.version!==20)
   return Object.freeze({...row,outcome:entities.ok?MAP_OUTCOMES.ENTITIES_ONLY:MAP_OUTCOMES.BSP_ERROR,
    error:entities.ok?null:entities.error});
  let result;
  try{result=decompileBspToVmf(content,{sourceName:row.name});}
  catch(error){return Object.freeze({...row,outcome:MAP_OUTCOMES.BSP_ERROR,
   error:String(error.message).slice(0,160)});}
  const counts=result.report?.counts;
  return Object.freeze({...row,outcome:counts&&counts.emittedSolids>0
    ?MAP_OUTCOMES.DECOMPILED:MAP_OUTCOMES.NO_WORLD_SOLIDS,
   counts:counts??null,vmfBytes:result.vmf?.length??null,
   warnings:Object.freeze((result.report?.warnings??[]).reduce((acc,w)=>{
    acc[w.code]=(acc[w.code]??0)+1;return acc;},{}))});
}

/** Every `.bsp` under one directory, one file at a time so a 376 MB map never
 * sits in memory beside another. Absent directory is NOT_SAMPLED, not an error. */
export function probeSamples(dir,{list=null,maxBytes=512*1024*1024}={}){
  if(!dir||!existsSync(dir))
   return Object.freeze({dir:dir?resolve(dir):null,present:false,
    rows:Object.freeze([]),byOutcome:Object.freeze({})});
  const names=list??readdirSync(dir).filter(name=>name.toLowerCase().endsWith(".bsp")).sort();
  const rows=[];
  for(const name of names){
   const file=join(dir,name);
   let size=0;
   try{size=statSync(file).size;}catch{continue;}
   if(size>maxBytes){
    rows.push(Object.freeze({name,bytes:size,outcome:MAP_OUTCOMES.BSP_ERROR,
     error:"BSP_DECOMPILE_BSP_SIZE: sample exceeds the "+maxBytes+" byte reader limit"}));
    continue;
   }
   rows.push(probeOneBsp(file));
  }
  const byOutcome={};
  for(const outcome of Object.values(MAP_OUTCOMES))byOutcome[outcome]=0;
  for(const row of rows)byOutcome[row.outcome]+=1;
  return Object.freeze({dir:resolve(dir),present:true,rows:Object.freeze(rows),
   byOutcome:Object.freeze(byOutcome)});
}

/** The supported Source 1 path this machine can actually run today: the game
 * profiles whose three stage binaries exist. Absent profiles are listed with the
 * reason instead of being dropped, so a reader sees what is missing. */
export function probeSource1Paths({installRoots}){
  return Object.freeze(GAME_PROFILES.map(profile=>{
   const resolved=installRoots.map(root=>{
    // Steam library roots come from `libraryfolders.vdf`; the toolchain wants
    // the directory that holds the app directories, one level further in.
    const installRoot=join(root,"steamapps","common");
    try{return probeCompilers({profile:profile.id,installRoot});}
    catch(error){return Object.freeze({profile:profile.id,installRoot,present:false,
     compilers:Object.freeze([]),missing:Object.freeze([String(error.message)])});}
   });
   const present=resolved.filter(row=>row.present);
   return Object.freeze({profile:profile.id,label:profile.label,
    evidence:profile.evidence,installRoots:Object.freeze(resolved),
    present:present.length>0,
    missing:present.length?Object.freeze([]):Object.freeze(
     [...new Set(resolved.flatMap(row=>row.missing??[]))])});
  }));
}
