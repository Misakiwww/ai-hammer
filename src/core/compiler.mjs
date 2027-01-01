import {readFileSync,readdirSync,existsSync,writeFileSync,mkdirSync,lstatSync,copyFileSync,symlinkSync,unlinkSync,rmdirSync} from "node:fs";
import {join,resolve,basename,relative} from "node:path";
import {spawnSync} from "node:child_process";
import {VmfError,digest} from "../vmf-lossless.mjs";
import {DEFAULT_STAGE_MARKERS,compileNativeCandidate,assessCompileStages}
 from "../source-native-compile.mjs";
import {GAME_PROFILES,inspectGameToolchain,SOURCE_STAGE_NAMES}
 from "../source-game-toolchain.mjs";
import {parsePointfile} from "./inspector.mjs";

/* ------------------------------------------------------------------ contract */

/** The `F9` presets. Each is a whole build, not an argv fragment: `draft` and
 * `standard` differ only in VIS/RAD cost, while `final-art` adds the static-prop
 * and ambient-occlusion passes actually present in `vrad.exe`. The flag spine
 * (`-StaticPropLighting -StaticPropPolys -textureshadows -ambientocclusion
 * -softsun -final`) comes from the `vrad` option strings recovered in
 * `compilers-vbsp-vvis-vrad-internals.txt` (lines 199–249) and the
 * `BuildStaticPropPatchlights` code path, not from recollection of the dialog.
 */
export const COMPILE_PRESETS=Object.freeze({
 draft:Object.freeze({
  id:"draft",
  label:"Draft preview",
  purpose:"Fast iteration: fast VIS and shallow RAD, so geometry errors surface in seconds.",
  stages:Object.freeze({
   vbsp:Object.freeze([]),
   vvis:Object.freeze(["-fast"]),
   vrad:Object.freeze(["-fast","-bounce","2"])
  }),
  quality:"preview"
 }),
 standard:Object.freeze({
  id:"standard",
  label:"Standard",
  purpose:"Balanced build: full VIS and four-bounce lighting, the normal shipping shape.",
  stages:Object.freeze({
   vbsp:Object.freeze([]),
   vvis:Object.freeze([]),
   vrad:Object.freeze(["-bounce","4"])
  }),
  quality:"playable"
 }),
 "final-art":Object.freeze({
  id:"final-art",
  label:"Final art bake",
  purpose:"Heavy art bake: HDR+LDR static-prop lighting and polys, texture shadows, ambient occlusion, soft sun and the final light pass.",
  stages:Object.freeze({
   vbsp:Object.freeze([]),
   vvis:Object.freeze([]),
   vrad:Object.freeze(["-both","-StaticPropLighting","-StaticPropPolys","-textureshadows",
    "-ambientocclusion","-softsun","-final","-bounce","4"])
  }),
  quality:"art-final"
 })
});

const PRESET_IDS=Object.freeze(Object.keys(COMPILE_PRESETS));
const COMPILE_SCHEMA="source1-hammer-f9-compile-v1";
const FLAG=/^--?[A-Za-z][A-Za-z0-9_-]{0,40}$/;
const NUMERIC=/^-?\d+(?:\.\d+)?$/;

/** Accept only argv the three stock compilers can take. Anything that is neither a
 * flag nor a numeric flag value is refused before a process exists, so no argument
 * can ever smuggle a command into the launch (which also runs with `shell:false`). */
function normaliseExtraArgs(extraArgs){
 const output={vbsp:[],vvis:[],vrad:[],observed:false};
 if(extraArgs===null||extraArgs===undefined)return output;
 if(typeof extraArgs!=="object"||Array.isArray(extraArgs))
  throw new VmfError("COMPILE_OPTIONS","extraArgs must map a stage to an argv array");
 for(const [stage,argv] of Object.entries(extraArgs)){
  if(!SOURCE_STAGE_NAMES.includes(stage))
   throw new VmfError("COMPILE_OPTIONS","Unknown compiler stage "+JSON.stringify(stage));
  if(!Array.isArray(argv)||argv.length>16)
   throw new VmfError("COMPILE_OPTIONS","extraArgs."+stage+" must be an argv array of at most 16 entries");
  for(const entry of argv){
   if(typeof entry!=="string"||!entry.length||entry.length>120||!/^[\x20-\x7e]+$/.test(entry))
    throw new VmfError("COMPILE_OPTIONS","extraArgs."+stage+" has a non-argv entry");
   if(!FLAG.test(entry)&&!NUMERIC.test(entry))
    throw new VmfError("COMPILE_OPTIONS","extraArgs."+stage+" entry "+JSON.stringify(entry)+
     " is not a compiler flag or numeric value");
  }
  output[stage]=[...argv];
  output.observed=true;
 }
 if(output.observed&&!SOURCE_STAGE_NAMES.some(stage=>output[stage].length))
  output.observed=false;
 return output;
}

/** Resolve a game selector to the toolchain this product can actually name. A bare
 * profile id is accepted; anything else must be a declared profile or an explicit
 * directory pair, so a typo cannot silently fall back to another install. */
function resolveGame(gameConfig){
 if(gameConfig===null||gameConfig===undefined)
  return {profile:null,toolchain:null,evidence:"UNSPECIFIED",
   gameDirectory:null,compilerDirectory:null};
 if(typeof gameConfig==="string"){
  const toolchain=inspectGameToolchain({profile:gameConfig});
  return {profile:gameConfig,toolchain,evidence:toolchain.evidence,
   gameDirectory:toolchain.gameDirectory,compilerDirectory:toolchain.compilerDirectory};
 }
 if(typeof gameConfig!=="object"||Array.isArray(gameConfig))
  throw new VmfError("COMPILE_GAME_CONFIG","gameConfig must be a profile id or an object");
 if(gameConfig.profile!==undefined){
  const toolchain=inspectGameToolchain({profile:gameConfig.profile,
   installRoot:gameConfig.installRoot??undefined});
  return {profile:gameConfig.profile,toolchain,evidence:toolchain.evidence,
   gameDirectory:gameConfig.gameDirectory??toolchain.gameDirectory,
   compilerDirectory:gameConfig.compilerDirectory??toolchain.compilerDirectory};
 }
 if(typeof gameConfig.gameDirectory!=="string"||typeof gameConfig.compilerDirectory!=="string")
  throw new VmfError("COMPILE_GAME_CONFIG",
   "gameConfig needs a profile id or an explicit gameDirectory/compilerDirectory pair");
 return {profile:null,toolchain:null,evidence:"EXPLICIT_PATHS",
  gameDirectory:gameConfig.gameDirectory,compilerDirectory:gameConfig.compilerDirectory};
}

function stageArgv(preset,extra){
 return SOURCE_STAGE_NAMES.map(stage=>({stage,exe:stage+".exe",
  argv:[...preset.stages[stage],...extra[stage]]}));
}

/** Pure planning: no filesystem read, no process, no clock. Everything a caller
 * needs to display, diff or assert is derived from the arguments alone. */
export function buildCompilePlan({vmfPath,gameConfig=null,preset="standard",extraArgs=null}={}){
 if(typeof vmfPath!=="string"||!vmfPath.trim())
  throw new VmfError("COMPILE_OPTIONS","vmfPath is required");
 if(!PRESET_IDS.includes(preset))
  throw new VmfError("COMPILE_PRESET","Unknown preset "+JSON.stringify(preset)+
   "; expected one of "+PRESET_IDS.join(", "));
 const chosen=COMPILE_PRESETS[preset];
 const extra=normaliseExtraArgs(extraArgs);
 const game=resolveGame(gameConfig);
 const stages=stageArgv(chosen,extra);
 const base=vmfPath.replace(/\.vmf$/i,"");
 return {
  schema:COMPILE_SCHEMA+"-plan",
  preset:{id:preset,label:chosen.label,purpose:chosen.purpose,quality:chosen.quality},
  vmfPath,
  game:{profile:game.profile,evidence:game.evidence,
   gameDirectory:game.gameDirectory,compilerDirectory:game.compilerDirectory,
   toolchainPresent:game.toolchain?game.toolchain.present:null,
   toolchainMissing:game.toolchain?[...game.toolchain.missing]:[]},
  stages:stages.map(stage=>({stage:stage.stage,exe:stage.exe,argv:stage.argv,
   input:stage.stage==="vbsp"?vmfPath:base})),
  expectedArtifacts:{bsp:base+".bsp",prt:base+".prt",lin:base+".lin",
   logs:stages.map(stage=>base+"-"+stage.stage+".log")},
  verification:{
   markers:{vvis:String(chosen.markers??/visdatasize:\s*\d+/i),
    vrad:String(/FinalLightFace Done/i)},
   logPatterns:[
    {code:"WORLD_LEAK",pattern:String(DEFAULT_STAGE_MARKERS.vbsp.leak)},
    {code:"MISSING_SKYBOX",pattern:String(DEFAULT_STAGE_MARKERS.vbsp.cubemap)},
    {code:"FATAL",pattern:String(DEFAULT_STAGE_MARKERS.vbsp.fatal)}
   ],
   pointfileParsedOnLeak:true
  },
  extraArgsApplied:extra.observed,
  assertions:{doesNotTouchDisk:true,runsNoCompiler:true,deterministic:true}
 };
}

/* --------------------------------------------------------------- log grading */

/** Log signatures observed in this repository's own native build logs and in the
 * decompiled compiler strings. Each row is a finding about the build, not proof
 * that the map is broken, so grading keeps them separate from the hard gate. */
const LOG_SIGNATURES=Object.freeze([
 Object.freeze({code:"WORLD_LEAK",severity:"error",
  pattern:/\*{4}\s*leaked\s*\*{4}|---\s*MAP LEAKED\s*---/i,
  fixHint:"The world is not sealed; load the .lin pointfile and close the gap."}),
 Object.freeze({code:"LEAK_DETAIL",severity:"error",
  pattern:/Entity\s+\S+\s*\([^)]*\)\s*leaked!/i,
  fixHint:"An entity leaked to the void; move it inside the sealed world or delete it."}),
 Object.freeze({code:"MISSING_SKYBOX",severity:"error",
  pattern:/Can't load skybox file|Error:\s*Skybox vtf files/i,
  fixHint:"The worldspawn skyname has no matching skybox VMT/VTF in the mounted content."}),
 Object.freeze({code:"CUBEMAP_DEFAULT",severity:"info",
  pattern:/Run buildcubemaps in the engine/i,
  fixHint:"Default cubemaps were written; run buildcubemaps in-engine before shipping."}),
 Object.freeze({code:"MICROBRUSH",severity:"warning",
  pattern:/WARNING,\s*microbrush/i,
  fixHint:"A brush is too small to compile cleanly; enlarge or delete it."}),
 Object.freeze({code:"AREAPORTAL",severity:"warning",
  pattern:/areaportal brush doesn't touch two areas|areaportal entity \d+ \(brush \d+\) touches > 2 areas|Areaportal leak/i,
  fixHint:"An areaportal does not separate exactly two areas; re-fit it to the doorway."}),
 Object.freeze({code:"AREAPORTAL_LIMIT",severity:"error",
  pattern:/Probably too many areaportals|MAX_MAP_PORTALVERTS/i,
  fixHint:"The map exceeds the areaportal budget; merge or delete portals."}),
 Object.freeze({code:"LUXEL_ERROR",severity:"warning",
  pattern:/Error Building (?:Samples and )?Luxels/i,
  fixHint:"A face could not build lightmap samples; check its scale and UV axes."}),
 Object.freeze({code:"STATICPROP_ERROR",severity:"warning",
  pattern:/must be compiled with \$staticprop|Error loading studio model/i,
  fixHint:"A static prop's model is missing or was not built with $staticprop."}),
 Object.freeze({code:"FATAL",severity:"error",
  pattern:/\*\*\*\s*Error:/i,
  fixHint:"A compiler printed a fatal error; read that stage's log for the cause."})
]);

/** Grade every stage log and report each signature once per (code, stage). */
export function parseCompileLogs(stages){
 if(!Array.isArray(stages))throw new VmfError("COMPILE_LOGS","stages must be an array");
 const findings=[];
 for(const stage of stages){
  const log=String(stage.log??"");
  for(const signature of LOG_SIGNATURES){
   if(!signature.pattern.test(log))continue;
   // The cubemap notice is printed by every healthy build, so it is only worth
   // reporting when nothing has already explained the skybox.
   if(signature.code==="CUBEMAP_DEFAULT"&&findings.some(row=>row.code==="MISSING_SKYBOX"))
    continue;
   findings.push({code:signature.code,stage:stage.name,severity:signature.severity,
    fixHint:signature.fixHint});
  }
 }
 const counts=new Map();
 for(const row of findings)counts.set(row.code,(counts.get(row.code)??0)+1);
 return {schema:"source1-compile-log-findings-v1",findings,
  counts:[...counts.entries()].map(([code,count])=>({code,count}))
   .sort((left,right)=>left.code.localeCompare(right.code)),
  errorCount:findings.filter(row=>row.severity==="error").length,
  warningCount:findings.filter(row=>row.severity==="warning").length};
}

/* ---------------------------------------------------------------- compilation */

const MAX_VMF_BYTES=128*1024*1024;
const CANDIDATE_NAME=/^candidate-[a-z0-9_-]{1,48}$/;

function readVmf(vmfPath){
 if(typeof vmfPath!=="string"||!vmfPath.trim())
  throw new VmfError("COMPILE_OPTIONS","vmfPath is required");
 const absolute=resolve(vmfPath);
 if(!existsSync(absolute))throw new VmfError("COMPILE_SOURCE_MISSING","No VMF at "+absolute);
 const stat=lstatSync(absolute);
 if(!stat.isFile()||stat.isSymbolicLink())
  throw new VmfError("COMPILE_SOURCE","vmfPath must be a regular file");
 if(stat.size>MAX_VMF_BYTES)
  throw new VmfError("COMPILE_SOURCE","VMF exceeds the "+MAX_VMF_BYTES+"-byte bound");
 return {absolute,bytes:readFileSync(absolute)};
}

/** Run the reviewed native three-stage pipeline. The candidate is copied into
 * `<root>/artifacts` under the naming `compileNativeCandidate` accepts, so the
 * existing immutability, SHA pinning, lump checks and log capture all apply; this
 * module only adds the preset argv and the log/leak grading on top. */
const DEFAULT_STAGE_TIMEOUTS=Object.freeze({vbsp:300_000,vvis:900_000,vrad:1_200_000});

function runNative({root,vmfPath,bytes,preset,game,extra,stageTimeouts=null,maxBuffer=16*1024*1024,launch}){
 const artifacts=join(resolve(root),"artifacts"),reports=join(resolve(root),"reports");
 mkdirSync(artifacts,{recursive:true});
 mkdirSync(reports,{recursive:true});
 const slug=basename(vmfPath).replace(/\.vmf$/i,"").toLowerCase()
  .replace(/[^a-z0-9_-]/g,"-").slice(0,22)||"map";
 const candidateStem="candidate-"+slug;
 if(!CANDIDATE_NAME.test(candidateStem))
  throw new VmfError("COMPILE_SOURCE","Cannot derive a bounded candidate name from "+vmfPath);
 const candidateFile=candidateStem+".vmf";
 const staged=join(artifacts,candidateFile);
 copyFileSync(resolve(vmfPath),staged);
 const sourceSha256=digest(readFileSync(staged));
 const outputBase=(candidateStem+"-"+preset.id+"-"+sourceSha256.slice(0,10))
  .replace(/[^a-z0-9_-]/g,"-").slice(0,56);
 const mergedTimeouts={...DEFAULT_STAGE_TIMEOUTS,...(stageTimeouts&&typeof stageTimeouts==="object"?stageTimeouts:{})};
 const review=compileNativeCandidate({
  root, candidate:candidateFile, expectedSourceSha256:sourceSha256, outputBase,
  game:game.profile, gameDirectory:game.gameDirectory??undefined,
  compilerDirectory:game.compilerDirectory??undefined,
  extraArgs:extra.observed?{vbsp:extra.vbsp,vvis:extra.vvis,vrad:extra.vrad}:null,
  stageTimeouts:mergedTimeouts,
  maxBuffer,
  launch
 });
 const reviewStages=Array.isArray(review?.stages)?review.stages:[];
 const stages=SOURCE_STAGE_NAMES.map(stage=>{
  const file=join(reports,"native-build-"+outputBase+"-"+stage+".log");
  const matched=reviewStages.find(s=>s.name===stage);
  return {
   name:stage,
   exitCode:matched&&matched.exitCode!==undefined?matched.exitCode:null,
   timedOut:Boolean(matched?.timedOut),
   log:existsSync(file)?readFileSync(file,"utf8"):""
  };
 });
 const bspPath=join(artifacts,outputBase+".bsp");
 return {stages,review,outputBase,sourceSha256,
  outputBytes:existsSync(bspPath)?readFileSync(bspPath):null,
  pointfilePath:join(artifacts,outputBase+".lin"),
  prtPath:join(artifacts,outputBase+".prt"),realProcess:true};
}

/** Compile one map through the three-stage Source pipeline.
 *
 * @param {object} input
 * @param {string} input.vmfPath
 * @param {string|object|null} [input.gameConfig]
 * @param {"draft"|"standard"|"final-art"} [input.preset]
 * @param {string} [input.outputDir] when given, the produced BSP is copied there
 * @param {Function} [input.launcher] injected driver, `{root,vmfPath,bytes,preset,gameConfig,extraArgs}` → either a native-shaped run or `{stages:[{name,exitCode,log,bspBytes}]}`
 * @param {string} [input.root] repository root holding `artifacts/` and `reports/`
 */
export function compileMap({vmfPath,gameConfig=null,preset="standard",outputDir=undefined,
 launcher=undefined,callerExtraArgs=null,stageTimeouts=null,maxBuffer=16*1024*1024,root=process.cwd()}={}){
 if(!PRESET_IDS.includes(preset))
  throw new VmfError("COMPILE_PRESET","Unknown preset "+JSON.stringify(preset)+
   "; expected one of "+PRESET_IDS.join(", "));
 const plan=buildCompilePlan({vmfPath,gameConfig,preset,extraArgs:callerExtraArgs});
 const game=resolveGame(gameConfig);
 const extra=normaliseExtraArgs(callerExtraArgs);
 const source=readVmf(vmfPath);
 const startedAt=Date.now();

 let run;
 if(typeof launcher==="function"){
  // Injected: the caller owns the process boundary. A test passes a mock here and
  // no compiler binary is ever started.
  run=launcher({root,vmfPath:source.absolute,bytes:source.bytes,preset,gameConfig,
   extraArgs:callerExtraArgs,stageTimeouts,maxBuffer});
  if(!run||!Array.isArray(run.stages))
   throw new VmfError("COMPILE_LAUNCHER","launcher must resolve {stages:[...]}");
  run={realProcess:false,...run};
 }else{
  run=runNative({root,vmfPath:source.absolute,bytes:source.bytes,
   preset:COMPILE_PRESETS[preset],game,extra,stageTimeouts,maxBuffer,launch:spawnSync});
 }

 const stages=run.stages.map(stage=>({name:stage.name,exitCode:stage.exitCode??null,
  timedOut:Boolean(stage.timedOut),log:String(stage.log??""),
  bspBytes:stage.bspBytes??new Uint8Array()}));
 const ordered=SOURCE_STAGE_NAMES.map(name=>stages.find(stage=>stage.name===name))
  .filter(Boolean);
 const sourceSha256=run.sourceSha256??digest(source.bytes);
 const review=run.review??assessCompileStages(ordered,{sourceSha256,
  outputSha256:run.outputSha256??null});
 const logs=parseCompileLogs(ordered);

 // A leak is reported in the log and in words: the .lin pointfile is parsed and
 // its escape point attached, so a reader never has to open the file by hand.
 let leak=null;
 if(logs.findings.some(row=>row.code==="WORLD_LEAK"||row.code==="LEAK_DETAIL")){
  const beside=String(vmfPath).replace(/\.vmf$/i,"")+".lin";
  const candidates=[run.pointfilePath,beside,
   outputDir?join(outputDir,basename(String(vmfPath).replace(/\.vmf$/i,""))+".lin"):null]
   .filter(value=>typeof value==="string"&&existsSync(value));
  if(candidates.length){
   const path=candidates[0];
   try{
    const pointfile=parsePointfile(readFileSync(path,"utf8"));
    leak={detected:true,path,pointCount:pointfile.pointCount,
     escapePoint:pointfile.end,polylineLengthUnits:pointfile.polylineLengthUnits};
   }catch(error){
    leak={detected:true,path,parseError:
     error instanceof VmfError?error.code:String(error)};
   }
  }else{
   leak={detected:true,path:null,
    note:"the log reports a leak but no .lin pointfile was found beside the BSP"};
  }
 }

 const hardBlocked=review.issues.filter(row=>[
  "WORLD_LEAK","NONZERO_NATIVE_EXIT","NATIVE_STAGE_TIMEOUT","NATIVE_BSP_VERSION",
  "NATIVE_BSP_LUMP","REQUIRED_BSP_LUMP_MISSING","UNCLASSIFIED_SOURCE_COMPILER_ERROR"
 ].includes(row.code));
 const ok=hardBlocked.length===0&&logs.errorCount===0;

 const report={
  schema:COMPILE_SCHEMA,preset:plan.preset,vmfPath:source.absolute,sourceSha256,
  outputDir:outputDir??null,elapsedMs:Date.now()-startedAt,
  stages:ordered.map(stage=>({name:stage.name,exitCode:stage.exitCode,
   timedOut:stage.timedOut,logBytes:stage.log.length})),
  plan,review,logFindings:logs.findings,leak,ok,
  errorCount:logs.errorCount+hardBlocked.length,
  warningCount:logs.warningCount,
  blocked:!ok,
  boundary:{runsRealCompiler:Boolean(run.realProcess),artifactsVerified:false,
   runtimeVerified:false}
 };

 if(typeof outputDir==="string"&&outputDir.length&&run.outputBytes instanceof Uint8Array){
  mkdirSync(outputDir,{recursive:true});
  const target=join(outputDir,basename(String(vmfPath).replace(/\.vmf$/i,""))+".bsp");
  writeFileSync(target,Buffer.from(run.outputBytes));
  report.outputBsp={path:target,bytes:run.outputBytes.length,
   sha256:digest(run.outputBytes)};
 }
 return report;
}

/* ------------------------------------------- baseline BSP state conservation */

function parsePakStoreEntries(buf){
 const pakOff=buf.readInt32LE(8+40*16);
 const pakLen=buf.readInt32LE(8+40*16+4);
 if(pakOff<=0||pakLen<=0||pakOff+pakLen>buf.length)return [];
 const pak=buf.subarray(pakOff,pakOff+pakLen);
 const entries=[];
 let pos=0;
 while(pos+30<pak.length){
  if(pak.readUInt32LE(pos)!==0x04034b50)break;
  const method=pak.readUInt16LE(pos+8);
  const compSize=pak.readUInt32LE(pos+18);
  const nameLen=pak.readUInt16LE(pos+26);
  const extraLen=pak.readUInt16LE(pos+28);
  const name=pak.subarray(pos+30,pos+30+nameLen).toString("utf8");
  const dataOff=pos+30+nameLen+extraLen;
  if(dataOff+compSize>pak.length)break;
  entries.push({name,method,compSize,dataAbsOff:pakOff+dataOff});
  pos=dataOff+compSize;
 }
 return entries;
}

/**
 * Inspect any compiled Source v20 BSP to recover its conserved compile state
 * (LDR/HDR lightmaps, StaticPropLighting .vhv presence, env_cubemap coordinates
 * and packed cubemap VTFs) so derivative recompiles preserve visual fidelity.
 */
export function inspectBspCompileProfile(bspInput){
 const buf=Buffer.isBuffer(bspInput)
  ?bspInput
  :(typeof bspInput==="string"&&existsSync(bspInput)?readFileSync(bspInput):null);
 if(!buf||buf.length<1036||buf.toString("ascii",0,4)!=="VBSP"){
  throw new VmfError("COMPILE_BSP_INVALID","inspectBspCompileProfile requires a valid VBSP v20 file or buffer");
 }
 const lump=(id)=>({off:buf.readInt32LE(8+id*16),len:buf.readInt32LE(8+id*16+4)});
 const ldrLightLen=lump(8).len;
 const hdrLightLen=lump(53).len;
 const cmLump=lump(42);
 const cubemapSamples=[];
 for(let i=0;i<Math.floor(cmLump.len/16);i++){
  const o=cmLump.off+i*16;
  const x=buf.readInt32LE(o),y=buf.readInt32LE(o+4),z=buf.readInt32LE(o+8);
  cubemapSamples.push({key:`c${x}_${y}_${z}`,origin:[x,y,z]});
 }
 const pakEntries=parsePakStoreEntries(buf);
 const vhvCount=pakEntries.filter(e=>e.name.toLowerCase().endsWith(".vhv")).length;
 const cubemapVtfs=pakEntries.filter(e=>/\/c-?\d+_-?\d+_-?\d+(\.hdr)?\.vtf$/i.test(e.name));
 const hasLdr=ldrLightLen>0;
 const hasHdr=hdrLightLen>0;
 const hasStaticPropLighting=vhvCount>0;

 const recommendedVradFlags=[];
 if(hasLdr&&hasHdr)recommendedVradFlags.push("-both");
 else if(hasHdr)recommendedVradFlags.push("-hdr");
 else recommendedVradFlags.push("-ldr");
 if(hasStaticPropLighting)recommendedVradFlags.push("-StaticPropLighting");

 return {
  schema:"source1-bsp-compile-profile-v1",
  bspBytes:buf.length,
  hasLdr,
  hasHdr,
  hasStaticPropLighting,
  pakStaticPropVhvCount:vhvCount,
  worldlightsLdr:Math.floor(lump(15).len/88),
  worldlightsHdr:Math.floor(lump(54).len/88),
  areas:Math.floor(lump(20).len/8),
  occluderBytes:lump(9).len,
  cubemapSampleCount:cubemapSamples.length,
  cubemapSamples,
  pakCubemapVtfCount:cubemapVtfs.length,
  recommendedVradFlags
 };
}

/**
 * Carry over pre-baked LDR/HDR env_cubemap VTFs from a baseline BSP into a freshly
 * compiled derivative BSP (remapping `materials/maps/<source>/` -> `materials/maps/<target>/`,
 * with optional nearest-neighbor matching for newly added env_cubemaps).
 */
export function carryOverBspCubemaps({
 sourceBspPath,
 targetBspPath,
 bspzipPath=null,
 workDir=null,
 nearestNeighborFallback=true,
 launch=spawnSync
}={}){
 if(!sourceBspPath||!existsSync(sourceBspPath))
  throw new VmfError("CUBEMAP_SOURCE_MISSING","sourceBspPath not found: "+String(sourceBspPath));
 if(!targetBspPath||!existsSync(targetBspPath))
  throw new VmfError("CUBEMAP_TARGET_MISSING","targetBspPath not found: "+String(targetBspPath));

 const srcBuf=readFileSync(sourceBspPath);
 const tgtBuf=readFileSync(targetBspPath);
 const srcProfile=inspectBspCompileProfile(srcBuf);
 const tgtProfile=inspectBspCompileProfile(tgtBuf);
 const tgtMapName=basename(targetBspPath).replace(/\.bsp$/i,"");

 // Index uncompressed cubemap VTFs by coordinate key in source BSP
 const srcPak=parsePakStoreEntries(srcBuf);
 const srcLdrByKey=new Map();
 const srcHdrByKey=new Map();
 for(const ent of srcPak){
  if(ent.method!==0)continue;
  const m=ent.name.match(/\/(c-?\d+_-?\d+_-?\d+)(\.hdr)?\.vtf$/i);
  if(!m)continue;
  const key=m[1].toLowerCase();
  const slice=srcBuf.subarray(ent.dataAbsOff,ent.dataAbsOff+ent.compSize);
  if(m[2])srcHdrByKey.set(key,slice);
  else srcLdrByKey.set(key,slice);
 }

 const srcCoords=srcProfile.cubemapSamples.filter(s=>srcLdrByKey.has(s.key.toLowerCase())||srcHdrByKey.has(s.key.toLowerCase()));
 const findNearest=(origin)=>{
  let best=null,bestD=Infinity;
  for(const c of srcCoords){
   const d=Math.hypot(origin[0]-c.origin[0],origin[1]-c.origin[1],origin[2]-c.origin[2]);
   if(d<bestD){bestD=d;best=c;}
  }
  return best;
 };

 const stageDir=resolve(workDir??join(resolve(targetBspPath,".."),"_cubemap_carryover"));
 const matDir=join(stageDir,"materials","maps",tgtMapName);
 mkdirSync(matDir,{recursive:true});

 const addListLines=[];
 let exactMatched=0,nearestMatched=0,unmatched=0,filesPrepared=0;
 for(const sample of tgtProfile.cubemapSamples){
  const k=sample.key.toLowerCase();
  let srcKey=null;
  if(srcLdrByKey.has(k)||srcHdrByKey.has(k)){
   srcKey=k;
   exactMatched++;
  }else if(nearestNeighborFallback&&srcCoords.length>0){
   const near=findNearest(sample.origin);
   if(near){srcKey=near.key.toLowerCase();nearestMatched++;}
  }
  if(!srcKey){unmatched++;continue;}
  if(srcLdrByKey.has(srcKey)){
   const disk=join(matDir,`${sample.key}.vtf`);
   writeFileSync(disk,srcLdrByKey.get(srcKey));
   addListLines.push(`materials/maps/${tgtMapName}/${sample.key}.vtf`,disk);
   filesPrepared++;
  }
  if(srcHdrByKey.has(srcKey)){
   const disk=join(matDir,`${sample.key}.hdr.vtf`);
   writeFileSync(disk,srcHdrByKey.get(srcKey));
   addListLines.push(`materials/maps/${tgtMapName}/${sample.key}.hdr.vtf`,disk);
   filesPrepared++;
  }
 }

 const addListPath=join(stageDir,"cubemaps_addlist.txt");
 writeFileSync(addListPath,addListLines.join("\r\n")+"\r\n","utf8");

 let packed=false,exitCode=null;
 if(bspzipPath&&existsSync(bspzipPath)&&filesPrepared>0){
  const packedOut=join(stageDir,`${tgtMapName}_packed.bsp`);
  const res=launch(bspzipPath,["-addlist",targetBspPath,addListPath,packedOut],
   {encoding:"utf8",windowsHide:true,shell:false});
  exitCode=res?.status??null;
  if(exitCode===0&&existsSync(packedOut)){
   copyFileSync(packedOut,targetBspPath);
   packed=true;
  }
 }

 return {
  schema:"source1-bsp-cubemap-carryover-v1",
  ok:filesPrepared>0&&(bspzipPath?packed:true),
  sourceBspPath,
  targetBspPath,
  targetCubemapSamples:tgtProfile.cubemapSampleCount,
  exactMatched,
  nearestMatched,
  unmatched,
  filesPrepared,
  addListPath,
  packed,
  exitCode
 };
}

const CRC32_TABLE=(()=>{
 const t=new Uint32Array(256);
 for(let i=0;i<256;i++){
  let c=i;
  for(let k=0;k<8;k++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);
  t[i]=c>>>0;
 }
 return t;
})();

function crc32(buf){
 let c=0xffffffff;
 for(let i=0;i<buf.length;i++)c=CRC32_TABLE[(c^buf[i])&0xff]^(c>>>8);
 return (c^0xffffffff)>>>0;
}

export function buildStoredZip(entries){
 const localParts=[];
 const centralParts=[];
 let offset=0;
 for(const {name,data} of entries){
  const nameBuf=Buffer.from(name,"utf8");
  const crc=crc32(data);
  const lh=Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50,0);
  lh.writeUInt16LE(20,4);
  lh.writeUInt16LE(0,6);
  lh.writeUInt16LE(0,8); // STORED
  lh.writeUInt32LE(crc,14);
  lh.writeUInt32LE(data.length,18);
  lh.writeUInt32LE(data.length,22);
  lh.writeUInt16LE(nameBuf.length,26);
  lh.writeUInt16LE(0,28);
  localParts.push(lh,nameBuf,data);

  const ch=Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50,0);
  ch.writeUInt16LE(20,4);
  ch.writeUInt16LE(20,6);
  ch.writeUInt16LE(0,8);
  ch.writeUInt16LE(0,10); // STORED
  ch.writeUInt32LE(crc,16);
  ch.writeUInt32LE(data.length,20);
  ch.writeUInt32LE(data.length,24);
  ch.writeUInt16LE(nameBuf.length,28);
  ch.writeUInt32LE(offset,42);
  centralParts.push(ch,nameBuf);
  offset+=30+nameBuf.length+data.length;
 }
 const cdBuf=Buffer.concat(centralParts);
 const eocd=Buffer.alloc(22);
 eocd.writeUInt32LE(0x06054b50,0);
 eocd.writeUInt16LE(entries.length,8);
 eocd.writeUInt16LE(entries.length,10);
 eocd.writeUInt32LE(cdBuf.length,12);
 eocd.writeUInt32LE(offset,16);
 return Buffer.concat([...localParts,cdBuf,eocd]);
}

/**
 * Pure-JS, lump-offset-safe BSP LUMP_PAKFILE (Lump 40) packer.
 *
 * Appends the new uncompressed STORED ZIP at a 4-byte-aligned offset at the end of
 * the BSP (never shifting any other lump or Game Lump 35 internal offsets!), updates
 * only Lump 40's header entry, and validates all 64 lump bounds before writing.
 */
/**
 * Pure-JS, lump-offset-safe BSP LUMP_PAKFILE (Lump 40) packer from a bspzip -addlist file.
 * Preserves existing pakfile entries (e.g. VBSP-generated cubemap patches) and overlays
 * every (relPath, absPath) pair from packListPath without 32-bit bspzip.exe entry limits.
 */
export function packListIntoBsp({bspPath,packListPath,outBspPath=null,existingEntries=[]}={}){
 if(!bspPath||!existsSync(bspPath))
  throw new VmfError("PACK_BSP_MISSING","Target BSP not found: "+String(bspPath));
 if(!packListPath||!existsSync(packListPath))
  throw new VmfError("PACK_LIST_MISSING","Pack list not found: "+String(packListPath));
 const bspBuf=readFileSync(bspPath);
 if(bspBuf.length<1036||bspBuf.toString("ascii",0,4)!=="VBSP")
  throw new VmfError("PACK_BSP_MAGIC","Target file is not a valid VBSP binary");
 const fileMap=new Map();
 for(const e of existingEntries){
  if(e&&e.name&&Buffer.isBuffer(e.data))fileMap.set(String(e.name).replaceAll("\\","/").replace(/^\/+/,"").toLowerCase(),e.data);
 }
 const lines=readFileSync(packListPath,"utf8").split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
 for(let i=0;i+1<lines.length;i+=2){
  const rel=lines[i].replaceAll("\\","/").replace(/^\/+/,"").toLowerCase();
  const abs=lines[i+1];
  if(!rel||!existsSync(abs))continue;
  fileMap.set(rel,readFileSync(abs));
 }
 const sortedEntries=[...fileMap.entries()]
  .sort((a,b)=>a[0].localeCompare(b[0]))
  .map(([name,data])=>({name,data}));
 const zipBuf=buildStoredZip(sortedEntries);
 const oldPakOff=bspBuf.readInt32LE(8+40*16);
 const oldPakLen=bspBuf.readInt32LE(12+40*16);
 let maxOtherEnd=1036;
 for(let i=0;i<64;i++){
  if(i===40)continue;
  const lo=bspBuf.readInt32LE(8+i*16);
  const ll=bspBuf.readInt32LE(12+i*16);
  if(ll>0&&lo+ll>maxOtherEnd)maxOtherEnd=lo+ll;
 }
 let baseBuf=bspBuf;
 if(oldPakLen>0&&oldPakOff>=maxOtherEnd&&oldPakOff+oldPakLen<=bspBuf.length){
  let tailAllZero=true;
  for(let k=oldPakOff+oldPakLen;k<bspBuf.length;k++){
   if(bspBuf[k]!==0){tailAllZero=false;break;}
  }
  if(tailAllZero)baseBuf=bspBuf.subarray(0,oldPakOff);
 }
 const pad=(4-(baseBuf.length%4))%4;
 const newPakOff=baseBuf.length+pad;
 const outBuf=Buffer.concat([baseBuf,Buffer.alloc(pad,0),zipBuf]);
 outBuf.writeInt32LE(newPakOff,8+40*16);
 outBuf.writeInt32LE(zipBuf.length,12+40*16);
 for(let i=0;i<64;i++){
  const lo=outBuf.readInt32LE(8+i*16);
  const ll=outBuf.readInt32LE(12+i*16);
  if(lo<0||ll<0||lo+ll>outBuf.length)
   throw new VmfError("PACK_LUMP_BOUNDS",`Lump ${i} out of bounds after pakfile pack`);
 }
 const dest=outBspPath?resolve(outBspPath):resolve(bspPath);
 writeFileSync(dest,outBuf);
 return {ok:true,bspPath:dest,entryCount:sortedEntries.length,pakfileBytes:zipBuf.length,outputBspBytes:outBuf.length};
}

export function packAssetDirectoryIntoBsp({bspPath,assetDir,outBspPath=null,dryRun=false}={}){
 if(!bspPath||!existsSync(bspPath))
  throw new VmfError("PACK_BSP_MISSING","Target BSP not found: "+String(bspPath));
 if(!assetDir||!existsSync(assetDir))
  throw new VmfError("PACK_ASSET_DIR_MISSING","Asset directory not found: "+String(assetDir));
 const absAssetDir=resolve(assetDir);
 const bspBuf=readFileSync(bspPath);
 if(bspBuf.length<1036||bspBuf.toString("ascii",0,4)!=="VBSP")
  throw new VmfError("PACK_BSP_MAGIC","Target file is not a valid VBSP binary");

 const fileMap=new Map();
 const walk=dir=>{
  for(const ent of readdirSync(dir,{withFileTypes:true})){
   const full=join(dir,ent.name);
   if(ent.isDirectory())walk(full);
   else if(ent.isFile()){
    const rel=relative(absAssetDir,full).replaceAll("\\","/").replace(/^\/+/,"").toLowerCase();
    // Skip CS:GO-only / compiler-only / temp / non-whitelisted files rejected in GMod BSP pakfile
    if(!rel||rel.includes("..")||rel.includes(".gmodtmp.")||rel==="gameinfo.txt"||rel==="detail.vbsp"||rel.endsWith(".vbsp")||/^maps\/.*\.kv$/.test(rel)||/^resource\/overviews\/.*\.dds$/.test(rel)||(/^materials\//.test(rel)&&!rel.endsWith(".vmt")&&!rel.endsWith(".vtf")))continue;
    fileMap.set(rel,readFileSync(full));
   }
  }
 };
 walk(absAssetDir);
 const sortedEntries=[...fileMap.entries()]
  .sort((a,b)=>a[0].localeCompare(b[0]))
  .map(([name,data])=>({name,data}));
 const zipBuf=buildStoredZip(sortedEntries);

 const pad=(4-(bspBuf.length%4))%4;
 const newPakOff=bspBuf.length+pad;
 const outBuf=Buffer.concat([bspBuf,Buffer.alloc(pad,0),zipBuf]);
 // Update Lump 40 (LUMP_PAKFILE) fileofs & filelen only; preserve all other 63 lumps verbatim!
 outBuf.writeInt32LE(newPakOff,8+40*16);
 outBuf.writeInt32LE(zipBuf.length,12+40*16);

 // Sanity guard: verify all 64 lumps stay strictly within output bounds
 for(let i=0;i<64;i++){
  const lo=outBuf.readInt32LE(8+i*16);
  const ll=outBuf.readInt32LE(12+i*16);
  if(lo<0||ll<0||lo+ll>outBuf.length)
   throw new VmfError("PACK_LUMP_BOUNDS",`Lump ${i} out of bounds after pakfile pack`);
 }

 const dest=outBspPath?resolve(outBspPath):resolve(bspPath);
 if(!dryRun)writeFileSync(dest,outBuf);
 return {
  schema:"source1-bsp-pakfile-pack-v1",
  ok:true,
  dryRun,
  bspPath:dest,
  entryCount:sortedEntries.length,
  pakfileBytes:zipBuf.length,
  outputBspBytes:outBuf.length,
  lump40Offset:newPakOff
 };
}

/**
 * Create a temporary compiler overlay gameinfo.txt that mounts custom asset
 * directories (materials/, models/, sound/) ahead of the base game content.
 *
 * Without mounting custom materials BEFORE vbsp.exe runs, vbsp cannot read
 * custom .vmt files, marks their texinfo entries with SURF_NOLIGHT (0x0400),
 * and causes vrad.exe to skip lightmap baking (producing fullbright/unlit maps).
 */
export function createCompilerGameOverlay({baseGameDirectory,assetDirs=[],outDir}={}){
 if(!baseGameDirectory||!existsSync(join(baseGameDirectory,"gameinfo.txt")))
  throw new VmfError("OVERLAY_BASE_MISSING","No gameinfo.txt in "+String(baseGameDirectory));
 if(!outDir)throw new VmfError("OVERLAY_OUT_MISSING","outDir is required");
 const absBase=resolve(baseGameDirectory);
 const absParent=resolve(absBase,"..");
 const baseFolderName=basename(absBase);
 const absOut=resolve(outDir);
 mkdirSync(absOut,{recursive:true});

 let text=readFileSync(join(absBase,"gameinfo.txt"),"utf8");
 // Resolve relative game paths (e.g. `garrysmod/addons/*`, `|all_source_engine_paths|...`)
 // so vbsp/vvis/vrad still find base game VPKs & sourceengine content when `-game` points to outDir.
 text=text.replace(/\|all_source_engine_paths\|/gi,absParent.replaceAll("\\","/")+"/");
 text=text.replace(new RegExp(`(^|[\\t ])${baseFolderName.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")}(?=[/\\\\\\r\\n\\t ]|$)`,"gim"),
  (_,lead)=>lead+absBase.replaceAll("\\","/"));

 const mountLines=["\t\t\tgame+mod\t\t\t|gameinfo_path|."];
 const validAssetDirs=[];
 for(const dir of assetDirs){
  if(!dir||!existsSync(dir))continue;
  const absAsset=resolve(dir);
  validAssetDirs.push(absAsset);
  mountLines.push(`\t\t\tgame+mod\t\t\t"${absAsset}"`);
 }
 mountLines.push(`\t\t\tgame+mod\t\t\t"${absBase}"`);

 // Source 1 vbsp/vrad on Windows reliably searches `|gameinfo_path|.` (the -game
 // overlay directory itself) even when cross-drive SearchPaths entries are ignored.
 // Link standard asset subdirectories directly into outDir via directory junctions.
 const linkedSubdirs=[];
 const ASSET_SUBDIRS=["materials","models","sound","scripts","particles","resource"];
 if(validAssetDirs.length>0){
  const primaryAssetDir=validAssetDirs[0];
  for(const sub of ASSET_SUBDIRS){
   const srcSub=join(primaryAssetDir,sub);
   if(!existsSync(srcSub))continue;
   const dstSub=join(absOut,sub);
   try{
    const st=lstatSync(dstSub);
    if(st.isSymbolicLink()){
     if(process.platform==="win32")rmdirSync(dstSub);
     else unlinkSync(dstSub);
    }else{
     continue;
    }
   }catch{}
   symlinkSync(srcSub,dstSub,process.platform==="win32"?"junction":"dir");
   linkedSubdirs.push(sub);
  }
 }

 const searchPathsRe=/(SearchPaths\s*\{)/i;
 if(!searchPathsRe.test(text))
  throw new VmfError("OVERLAY_GAMEINFO_PARSE","Could not locate SearchPaths block in gameinfo.txt");
 text=text.replace(searchPathsRe,`$1\n${mountLines.join("\n")}`);

 const gameinfoPath=join(absOut,"gameinfo.txt");
 writeFileSync(gameinfoPath,text,"utf8");
 return {
  schema:"source1-compiler-overlay-v1",
  overlayDir:absOut,
  gameinfoPath,
  mountedAssetDirs:validAssetDirs,
  linkedSubdirs
 };
}

/**
 * Verify compiled BSP lighting lumps (LDR LUMP_LIGHTING=8, HDR LUMP_LIGHTING_HDR=53)
 * and texinfo SURF_NOLIGHT ratio so unlit/fullbright compiles never silently pass.
 */
export function verifyBspLighting(bspPath,{requireHdr=true,maxNolightTexRatio=0.8}={}){
 if(!bspPath||!existsSync(bspPath))
  throw new VmfError("LIGHTING_BSP_MISSING","BSP not found: "+String(bspPath));
 const buf=readFileSync(bspPath);
 if(buf.length<1036||buf.toString("ascii",0,4)!=="VBSP")
  throw new VmfError("LIGHTING_BSP_MAGIC","Not a valid VBSP binary");
 const lumpLen=i=>buf.readInt32LE(12+i*16);
 const ldrBytes=lumpLen(8);
 const hdrBytes=lumpLen(53);
 const facesBytes=lumpLen(7);
 const facesHdrBytes=lumpLen(58);
 const visBytes=lumpLen(4);

 const tOff=buf.readInt32LE(8+6*16);
 const tLen=lumpLen(6);
 const nTex=Math.floor(tLen/72);
 let nolightTex=0;
 for(let i=0;i<nTex;i++){
  if(buf.readInt32LE(tOff+i*72+64)&0x0400)nolightTex++;
 }
 const nolightTexRatio=nTex>0?nolightTex/nTex:0;
 const issues=[];
 if(ldrBytes<=0&&hdrBytes<=0)issues.push("NO_LIGHTING_DATA");
 if(requireHdr&&hdrBytes<=0)issues.push("MISSING_HDR_LIGHTING");
 if(nolightTexRatio>maxNolightTexRatio)issues.push("EXCESSIVE_SURF_NOLIGHT_TEXINFO");
 return {
  schema:"source1-bsp-lighting-verify-v1",
  ok:issues.length===0,
  ldrBytes,
  hdrBytes,
  facesBytes,
  facesHdrBytes,
  visBytes,
  texinfoCount:nTex,
  nolightTexCount:nolightTex,
  nolightTexRatio:Number(nolightTexRatio.toFixed(4)),
  issues
 };
}

/**
 * Universal 6-Gate BSP Port Fidelity Verifier.
 *
 * Compares a compiled output BSP against its source BSP (and inspects internal
 * lumps + pakfile) so structural holes, PVS portal explosion / see-through bugs,
 * brush-entity origin drift, missing/unlit materials, dropped Entity I/O, and
 * GMod pakfile whitelist violations are caught automatically BEFORE delivery.
 */
export function verifyBspPortFidelity({
 sourceBspPath,
 compiledBspPath,
 requireHdr=true,
 maxModelBoundsDelta=1.0,
 maxVisInflationRatio=2.5,
 maxNolightTexRatio=0.8,
 maxMaterialAreaDropRatio=0.30,
 maxMaterialFaceDropRatio=0.10,
 minTrackedMaterialFaces=100,
 maxLightingDeltaRatio=0.15,
 minTrackedMaterialArea=4096
}={}){
 if(!sourceBspPath||!existsSync(sourceBspPath))
  throw new VmfError("FIDELITY_SOURCE_MISSING","Source BSP not found: "+String(sourceBspPath));
 if(!compiledBspPath||!existsSync(compiledBspPath))
  throw new VmfError("FIDELITY_COMPILED_MISSING","Compiled BSP not found: "+String(compiledBspPath));

 const srcBuf=readFileSync(sourceBspPath);
 const dstBuf=readFileSync(compiledBspPath);
 const lumpOf=(buf,i)=>({off:buf.readInt32LE(8+i*16),len:buf.readInt32LE(12+i*16)});

 const parseFaceMaterials=buf=>{
  const sd=lumpOf(buf,43),st=lumpOf(buf,44),td=lumpOf(buf,2),ti=lumpOf(buf,6),fc=lumpOf(buf,7);
  const sBytes=buf.subarray(sd.off,sd.off+sd.len);
  const strings=[];
  for(let i=0;i<Math.floor(st.len/4);i++){
   const o=buf.readInt32LE(st.off+i*4);
   let e=o;while(e<sBytes.length&&sBytes[e]!==0)e++;
   strings.push(sBytes.toString("utf8",o,e).toLowerCase());
  }
  const texdata=[];
  for(let i=0;i<Math.floor(td.len/32);i++)
   texdata.push(strings[buf.readInt32LE(td.off+i*32+12)]||"");
  const texinfo=[];
  for(let i=0;i<Math.floor(ti.len/72);i++)
   texinfo.push(texdata[buf.readInt32LE(ti.off+i*72+68)]||"");

  const areaByMat=new Map();
  const countByMat=new Map();
  const nFaces=Math.floor(fc.len/56);
  for(let i=0;i<nFaces;i++){
   const o=fc.off+i*56;
   const tiIdx=buf.readInt16LE(o+10);
   const area=buf.readFloatLE(o+24);
   const mat=(tiIdx>=0&&texinfo[tiIdx])?texinfo[tiIdx]:"";
   if(!mat||mat.startsWith("tools/"))continue;
   areaByMat.set(mat,(areaByMat.get(mat)||0)+(Number.isFinite(area)?area:0));
   countByMat.set(mat,(countByMat.get(mat)||0)+1);
  }
  return {nFaces,areaByMat,countByMat};
 };

 const countTrueBlackFaces=buf=>{
  const fc=lumpOf(buf,58).len>0?lumpOf(buf,58):lumpOf(buf,7);
  const lg=lumpOf(buf,53).len>0?lumpOf(buf,53):lumpOf(buf,8);
  const nFaces=Math.floor(fc.len/56);
  let lit=0,trulyBlack=0,sumR=0,sumG=0,sumB=0;
  const tm=lin=>Math.pow(Math.max(0,lin/(1+lin*0.18)),1/2.2)*255;
  for(let i=0;i<nFaces;i++){
   const o=fc.off+i*56;
   const lightofs=buf.readInt32LE(o+20);
   const lw=buf.readInt32LE(o+36)+1;
   const lh=buf.readInt32LE(o+40)+1;
   if(lightofs<0||lw<=0||lh<=0||lightofs+lw*lh*4>lg.len)continue;
   lit++;
   const s0=lg.off+lightofs;
   const sc0=Math.pow(2,buf.readInt8(s0+3))/255;
   sumR+=tm(buf[s0]*sc0*2.0);sumG+=tm(buf[s0+1]*sc0*2.0);sumB+=tm(buf[s0+2]*sc0*2.0);
   let maxLum=0;
   for(let s=0;s<lw*lh;s++){
    const so=lg.off+lightofs+s*4;
    const lum=Math.max(buf[so],buf[so+1],buf[so+2])*Math.pow(2,buf.readInt8(so+3));
    if(lum>maxLum)maxLum=lum;
   }
   if(maxLum<0.05)trulyBlack++;
  }
  const avgRgb=lit>0?[sumR/lit,sumG/lit,sumB/lit].map(v=>Number(v.toFixed(1))):[0,0,0];
  const avgLuma=Number((0.299*avgRgb[0]+0.587*avgRgb[1]+0.114*avgRgb[2]).toFixed(1));
  return {lit,trulyBlack,blackPct:lit>0?Number((100*trulyBlack/lit).toFixed(2)):0,avgRgb,avgLuma};
 };

 const mapNamedBrushModels=buf=>{
  const e=lumpOf(buf,0),md=lumpOf(buf,14);
  const text=buf.toString("utf8",e.off,e.off+e.len);
  const blocks=text.split(/\r?\n\}\r?\n\{/).map(x=>x.replace(/^\{|\}$/g,""));
  const map=new Map();
  const nModels=Math.floor(md.len/48);
  for(const b of blocks){
   const mm=/"model"\s+"\*(\d+)"/.exec(b);
   if(!mm)continue;
   const idx=Number(mm[1]);
   if(idx<=0||idx>=nModels)continue;
   const cls=(/"classname"\s+"([^"]+)"/.exec(b)||["",""])[1];
   const hid=(/"hammerid"\s+"([^"]+)"/.exec(b)||["",""])[1];
   const tn=(/"targetname"\s+"([^"]+)"/.exec(b)||["",""])[1];
   const key=hid?`${cls}#${hid}`:(tn?`${cls}@${tn}`:`${cls}*${idx}`);
   const mo=md.off+idx*48;
   const bounds=[0,1,2,3,4,5].map(k=>buf.readFloatLE(mo+k*4));
   map.set(key,{idx,bounds});
  }
  return map;
 };

 const countIo=buf=>{
  const e=lumpOf(buf,0);
  const text=buf.toString("utf8",e.off,e.off+e.len);
  let count=0;
  for(const line of text.split(/\r?\n/)){
   const m=/^\s*"([^"]+)"\s+"([^"]*)"\s*$/.exec(line);
   if(!m)continue;
   const [,k,v]=m;
   const parts=v.split(",");
   const isFiveTuple=parts.length>=5&&/^-?\d+(?:\.\d+)?$/.test(parts[parts.length-2].trim())&&/^-?\d+$/.test(parts[parts.length-1].trim());
   if(v.includes("\x1b")||isFiveTuple||(/^(?:On[A-Z][A-Za-z0-9]*|OutValue|PressedAttack2?)$/.test(k)&&parts.length>=4))
    count++;
  }
  return count;
 };

 const scanPakfileHygiene=buf=>{
  const pak=lumpOf(buf,40);
  const violations=[];
  if(pak.len<22)return {entryCount:0,violations:["EMPTY_PAKFILE"]};
  const slice=buf.subarray(pak.off,pak.off+pak.len);
  let eocd=-1;
  for(let i=slice.length-22;i>=Math.max(0,slice.length-65558);i--){
   if(slice.readUInt32LE(i)===0x06054b50){eocd=i;break;}
  }
  if(eocd<0)return {entryCount:0,violations:["INVALID_PAKFILE_ZIP"]};
  const cdCount=slice.readUInt16LE(eocd+10);
  let pos=slice.readUInt32LE(eocd+16);
  let vtf75Count=0;
  for(let i=0;i<cdCount&&pos+46<=slice.length;i++){
   if(slice.readUInt32LE(pos)!==0x02014b50)break;
   const comp=slice.readUInt16LE(pos+10);
   const nLen=slice.readUInt16LE(pos+28);
   const eLen=slice.readUInt16LE(pos+30);
   const cLen=slice.readUInt16LE(pos+32);
   const lhOff=slice.readUInt32LE(pos+42);
   const name=slice.toString("utf8",pos+46,pos+46+nLen).replaceAll("\\","/").toLowerCase();
   if(name==="gameinfo.txt"||name==="detail.vbsp"||name.endsWith(".vbsp")||/^maps\/.*\.kv$/.test(name)||/^resource\/overviews\/.*\.dds$/.test(name))
    violations.push("WHITELIST_FORBIDDEN:"+name);
   // Inspect uncompressed STORED VTF headers directly for GMod-incompatible non-envmap VTF >= 7.5
   // (6-face VTF 7.5 cubemaps/envmaps with TEXTUREFLAGS_ENVMAP=0x4000 are natively loaded by GMod)
   if(comp===0&&name.endsWith(".vtf")&&lhOff+30<=slice.length){
    const lhN=slice.readUInt16LE(lhOff+26),lhE=slice.readUInt16LE(lhOff+28);
    const dataOff=lhOff+30+lhN+lhE;
    if(dataOff+24<=slice.length&&slice.toString("ascii",dataOff,dataOff+4)==="VTF\0"){
     const maj=slice.readUInt32LE(dataOff+4),min=slice.readUInt32LE(dataOff+8);
     const flags=slice.readUInt32LE(dataOff+20);
     const isEnvmapV75=maj===7&&min===5&&(flags&0x4000)!==0;
     if(!isEnvmapV75&&(maj>7||(maj===7&&min>=5))){
      vtf75Count++;
      if(vtf75Count<=5)violations.push(`VTF_${maj}_${min}:${name}`);
     }
    }
   }
   pos+=46+nLen+eLen+cLen;
  }
  return {entryCount:cdCount,vtf75Count,violations};
 };

 // Gate 1: Brush-entity origin drift matched by entity identity (hammerid / targetname)
 const srcModelMap=mapNamedBrushModels(srcBuf);
 const dstModelMap=mapNamedBrushModels(dstBuf);
 let checkedModels=0,maxBoundsDelta=0,worstModelKey=null;
 for(const [key,dstRow] of dstModelMap.entries()){
  const srcRow=srcModelMap.get(key);
  if(!srcRow)continue;
  checkedModels++;
  for(let k=0;k<6;k++){
   const d=Math.abs(srcRow.bounds[k]-dstRow.bounds[k]);
   if(d>maxBoundsDelta){maxBoundsDelta=d;worstModelKey=key;}
  }
 }
 const gate1Pass=maxBoundsDelta<=maxModelBoundsDelta;

 // Gate 2: VIS / PVS portal inflation check (catches missing func_detail -> see-through PVS glitches)
 const srcVisBytes=lumpOf(srcBuf,4).len;
 const dstVisBytes=lumpOf(dstBuf,4).len;
 const visInflationRatio=srcVisBytes>0?dstVisBytes/srcVisBytes:1;
 const gate2Pass=dstVisBytes>0&&visInflationRatio<=maxVisInflationRatio;

 // Gate 3: Per-material visible surface area preservation (catches missing walls/holes/dropped brushes)
 const srcMats=parseFaceMaterials(srcBuf);
 const dstMats=parseFaceMaterials(dstBuf);
 const materialDrops=[];
 for(const [mat,srcArea] of srcMats.areaByMat.entries()){
  if(srcArea<minTrackedMaterialArea)continue;
  const dstArea=dstMats.areaByMat.get(mat)||0;
  const dropRatio=(srcArea-dstArea)/srcArea;
  if(dropRatio>maxMaterialAreaDropRatio){
   materialDrops.push({material:mat,srcArea:Math.round(srcArea),dstArea:Math.round(dstArea),
    dropRatio:Number(dropRatio.toFixed(3))});
  }
 }
 materialDrops.sort((a,b)=>b.dropRatio-a.dropRatio);
 const faceCountDrops=[];
 for(const [mat,srcCount] of srcMats.countByMat.entries()){
  if(srcCount<minTrackedMaterialFaces)continue;
  const dstCount=dstMats.countByMat.get(mat)||0;
  const dropRatio=(srcCount-dstCount)/srcCount;
  const srcArea=srcMats.areaByMat.get(mat)||0;
  const dstArea=dstMats.areaByMat.get(mat)||0;
  const areaDropRatio=srcArea>0?(srcArea-dstArea)/srcArea:dropRatio;
  if(dropRatio>maxMaterialFaceDropRatio&&areaDropRatio>maxMaterialFaceDropRatio){
   faceCountDrops.push({material:mat,srcCount,dstCount,dropRatio:Number(dropRatio.toFixed(3)),areaDropRatio:Number(areaDropRatio.toFixed(3))});
  }
 }
 faceCountDrops.sort((a,b)=>b.dropRatio-a.dropRatio);
 const gate3Pass=materialDrops.length===0&&faceCountDrops.length===0;

 // Gate 4: Lighting HDR + LDR + SURF_NOLIGHT + average RGB brightness parity
 const lighting=verifyBspLighting(compiledBspPath,{requireHdr,maxNolightTexRatio});
 const srcBlack=countTrueBlackFaces(srcBuf);
 const dstBlack=countTrueBlackFaces(dstBuf);
 const lumaDeltaRatio=srcBlack.avgLuma>1?Math.abs(dstBlack.avgLuma-srcBlack.avgLuma)/srcBlack.avgLuma:0;
 const lightingBrightnessPass=srcBlack.avgLuma<=1||lumaDeltaRatio<=maxLightingDeltaRatio;
 const gate4Pass=lighting.ok&&lightingBrightnessPass;

 // Gate 5: Entity I/O 100% preservation
 const srcIoCount=countIo(srcBuf);
 const dstIoCount=countIo(dstBuf);
 const gate5Pass=dstIoCount>=srcIoCount;

 // Gate 6: Pakfile whitelist & VTF <= 7.4 hygiene
 const pakHygiene=scanPakfileHygiene(dstBuf);
 const gate6Pass=pakHygiene.violations.length===0;

 // Gate 7: Black-face lighting regression (catches self-shadowed pitch-black fences/brushes)
 const addedBlackFaces=Math.max(0,dstBlack.trulyBlack-srcBlack.trulyBlack);
 const addedBlackPct=Number(Math.max(0,dstBlack.blackPct-srcBlack.blackPct).toFixed(2));
 const gate7Pass=addedBlackFaces<=50&&addedBlackPct<=2.0;

 // Gate 8: LUMP_OVERLAYS (45) preservation (catches dropped decals/signs/markers)
 const srcOverlays=Math.floor(lumpOf(srcBuf,45).len/352);
 const dstOverlays=Math.floor(lumpOf(dstBuf,45).len/352);
 const gate8Pass=srcOverlays===0||dstOverlays>=Math.floor(srcOverlays*0.95);

 // Gate 9: LUMP_DISPINFO (26) preservation (catches dropped terrain displacements)
 const srcDisps=Math.floor(lumpOf(srcBuf,26).len/176);
 const dstDisps=Math.floor(lumpOf(dstBuf,26).len/176);
 const gate9Pass=srcDisps===0||dstDisps>=Math.floor(srcDisps*0.95);

 // Gate 10: LUMP_CUBEMAPS (42) preservation (catches missing reflection probes)
 const srcCubemaps=Math.floor(lumpOf(srcBuf,42).len/16);
 const dstCubemaps=Math.floor(lumpOf(dstBuf,42).len/16);
 const gate10Pass=srcCubemaps===0||dstCubemaps>=Math.floor(srcCubemaps*0.95);

 const gates={
  brushEntityOriginDrift:{pass:gate1Pass,checkedModels,
   maxBoundsDelta:Number(maxBoundsDelta.toFixed(3)),worstModelKey},
  visPortalInflation:{pass:gate2Pass,srcVisBytes,dstVisBytes,
   inflationRatio:Number(visInflationRatio.toFixed(3)),limit:maxVisInflationRatio},
  materialVisibility:{pass:gate3Pass,srcFaces:srcMats.nFaces,dstFaces:dstMats.nFaces,
   droppedMaterials:materialDrops.slice(0,20),faceCountDrops:faceCountDrops.slice(0,20)},
  lightingIntegrity:{pass:gate4Pass,...lighting,
   srcAvgRgb:srcBlack.avgRgb,dstAvgRgb:dstBlack.avgRgb,
   srcAvgLuma:srcBlack.avgLuma,dstAvgLuma:dstBlack.avgLuma,
   lumaDeltaRatio:Number(lumaDeltaRatio.toFixed(3)),maxLightingDeltaRatio},
  entityIoCompleteness:{pass:gate5Pass,srcIoCount,dstIoCount,droppedIo:Math.max(0,srcIoCount-dstIoCount)},
  pakfileHygiene:{pass:gate6Pass,...pakHygiene},
  blackFaceRegression:{pass:gate7Pass,srcBlack:srcBlack.trulyBlack,dstBlack:dstBlack.trulyBlack,
   addedBlackFaces,srcBlackPct:srcBlack.blackPct,dstBlackPct:dstBlack.blackPct},
  overlayPreservation:{pass:gate8Pass,srcOverlays,dstOverlays},
  displacementPreservation:{pass:gate9Pass,srcDisps,dstDisps},
  cubemapPreservation:{pass:gate10Pass,srcCubemaps,dstCubemaps}
 };
 const failedGates=Object.entries(gates).filter(([,g])=>!g.pass).map(([k])=>k);
 return {
  schema:"source1-bsp-port-fidelity-v1",
  ok:failedGates.length===0,
  failedGates,
  gates
 };
}

/**
 * Auto-generate a standard VRAD `lights.rad` file from emissive custom textures
 * (glowstone, lava, torch, lamp, etc.) present under `assetsDir/materials/`.
 */
export function generateEmissiveLightsRad(assetsDir,outRadPath){
 // Only gently emit from dedicated lamp/glow blocks; avoid large liquid surfaces like lava
 // which already carry explicit hand-placed light entities and would blow out red channel.
 const rules=[
  {re:/glowstone/i,rgb:"255 220 155 45"},
  {re:/redstone_lamp_on|sea_lantern|jack_o_lantern|pumpkin_face_on/i,rgb:"255 220 150 40"},
 ];
 const lines=[];
 const matRoot=join(resolve(assetsDir),"materials");
 if(existsSync(matRoot)){
  const walk=dir=>{
   for(const ent of readdirSync(dir,{withFileTypes:true})){
    const full=join(dir,ent.name);
    if(ent.isDirectory())walk(full);
    else if(ent.isFile()&&ent.name.toLowerCase().endsWith(".vmt")){
     const rel=relative(matRoot,full).replaceAll("\\","/").replace(/\.vmt$/i,"").toLowerCase();
     for(const r of rules){
      if(r.re.test(rel)){lines.push(`${rel} ${r.rgb}`);break;}
     }
    }
   }
  };
  walk(matRoot);
 }
 writeFileSync(resolve(outRadPath),lines.join("\n")+"\n","utf8");
 return {radPath:resolve(outRadPath),entryCount:lines.length,entries:lines};
}

/**
 * Gently calibrate `light_environment` _light and _ambient brightness (4th scalar)
 * by `factor` (clamped to [0.75, 1.85]) when VRAD brightness falls outside ±15% of source.
 */
export function calibrateVmfLightEnvironment(vmfText,factor){
 const clamped=Math.max(0.75,Math.min(1.85,Number(factor)||1));
 const scaleColorVal=raw=>{
  const parts=raw.trim().split(/\s+/);
  if(parts.length<4)return raw;
  const br=Number(parts[3]);
  if(!Number.isFinite(br)||br<=0)return raw;
  parts[3]=String(Math.round(br*clamped));
  return parts.join(" ");
 };
 let changed=false;
 const updated=vmfText.replace(/entity\s*\{[^{}]*"classname"\s+"light_environment"[^{}]*\}/g,block=>{
  changed=true;
  return block.replace(/"(_light|_ambient)"\s+"([^"]+)"/g,(_,k,v)=>`"${k}" "${scaleColorVal(v)}"`);
 });
 return {changed,factor:Number(clamped.toFixed(3)),vmfText:updated};
}

export {GAME_PROFILES,SOURCE_STAGE_NAMES};
