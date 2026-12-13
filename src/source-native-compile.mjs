import {readFileSync,writeFileSync,existsSync,lstatSync,realpathSync,statSync} from "node:fs";
import {resolve,join,basename} from "node:path";
import {spawnSync} from "node:child_process";
import {digest,VmfError} from "./vmf-lossless.mjs";
import {GAME_PROFILES,inspectGameToolchain,SOURCE_STAGE_NAMES} from "./source-game-toolchain.mjs";
import {resolveGameSubpath} from "./steam-paths.mjs";

const baseName=/^candidate-[a-z0-9_-]{1,48}$/;
const sha=/^[a-f0-9]{64}$/;
const stageNames=SOURCE_STAGE_NAMES;
const requiredLumps={vbsp:[3,29],vvis:[3,4,29],vrad:[3,4,8,29]};
/** The markers the Garry's Mod binaries actually print. They are the default so
 * every historical caller keeps the reviewed behaviour; a caller that compiles
 * with another game's binaries passes that profile's markers instead, because a
 * string observed on one game's VRAD is not evidence about another's. */
export const DEFAULT_STAGE_MARKERS=Object.freeze({
 vbsp:Object.freeze({leak:/\*{4}\s*leaked\s*\*{4}/i,
  cubemap:/Error:\s*Skybox vtf files|Can't load skybox file/i,
  fatal:/\*\*\*\s*Error:/i}),
 vvis:Object.freeze({visData:/visdatasize:\s*\d+/i}),
 vrad:Object.freeze({lighting:/FinalLightFace Done/i})});
/** Merge one stage's markers over the error markers every stage prints.
 * VBSP, VVIS and VRAD all report leaks, cubemap failures and hard errors, so
 * those three follow every stage; a profile only has to add or replace the
 * stage-specific completion marker it actually observed. */
function markerSet(markers,stage){
 const table=markers??DEFAULT_STAGE_MARKERS;
 if(typeof table!=="object"||table===null||typeof table[stage]!=="object")
  throw new VmfError("NATIVE_BUILD_OPTIONS","Missing completion markers for stage "+stage);
 const merged={...DEFAULT_STAGE_MARKERS.vbsp,...table[stage]};
 for(const key of ["leak","cubemap","fatal"])
  if(!(merged[key] instanceof RegExp))
   throw new VmfError("NATIVE_BUILD_OPTIONS","Stage "+stage+" lost the "+key+" marker");
 return merged;
}
function safeDirectory(folder){
 if(!lstatSync(folder).isDirectory()||lstatSync(folder).isSymbolicLink()||
   resolve(realpathSync(folder)).toLowerCase()!==resolve(folder).toLowerCase())
  throw new VmfError("NATIVE_BUILD_DIRECTORY","A project output directory is redirected");
}
function exactFile(path){
 if(!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink()||
   statSync(path).size>128*1024*1024)
  throw new VmfError("NATIVE_BUILD_SOURCE","Only a regular bounded Source candidate is supported");
}
/** Parse the actual Source BSP v20 header and bounded known engine lumps. */
export function inspectNativeBsp(bytes){
 if(!(bytes instanceof Uint8Array)||bytes.length<1036||
   Buffer.from(bytes).toString("ascii",0,4)!=="VBSP"||
   Buffer.from(bytes).readInt32LE(4)!==20)
  throw new VmfError("NATIVE_BSP_VERSION","Expected actual Source BSP v20");
 const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 const lumps=[];
 for(let i=0;i<64;i++){
  const start=b.readInt32LE(8+i*16),length=b.readInt32LE(12+i*16);
  if(start<0||length<0||start>b.length||length>b.length-start)
   throw new VmfError("NATIVE_BSP_LUMP","Invalid Source BSP lump boundary");
  lumps.push(length);
 }
 return {version:20,sha256:digest(b),bytes:b.length,
  lumps:{vertices:lumps[3],visibility:lumps[4],faces:lumps[7],
    lightingLdr:lumps[8],physics:lumps[29]},
  lumpCount:64,lumpSizes:lumps};
}
const has=(text,re)=>re.test(text??"");
/** Grade the ordered compiler stages.
 *
 * `markers` selects the completion strings a stage must print. The default is
 * the Garry's Mod set every earlier report was produced with, so an old caller
 * and an old report stay byte-identical; a per-game caller passes its own set. */
export function assessCompileStages(stages,{sourceSha256=null,outputSha256=null,
 markers=DEFAULT_STAGE_MARKERS}={}){
 if(!Array.isArray(stages)||stages.length>3||
    stages.some((stage,i)=>stage.name!==stageNames[i]||
      (stage.exitCode!==null&&!Number.isInteger(stage.exitCode))))
  throw new VmfError("NATIVE_BUILD_EVIDENCE","Ordered Source compiler stages required");
 const issues=[];
 const add=(code,stage)=>{if(!issues.some(x=>x.code===code))issues.push({code,stage});};
 const summary=[];
 for(const stage of stages){
  const t=stage.log??"";
  const m=markerSet(markers,stage.name);
  if(stage.exitCode!==0)add("NONZERO_NATIVE_EXIT",stage.name);
  if(stage.timedOut)add("NATIVE_STAGE_TIMEOUT",stage.name);
  if(has(t,m.leak))add("WORLD_LEAK",stage.name);
  if(has(t,m.cubemap))add("SKYBOX_CUBEMAP_ASSET_ERROR",stage.name);
  if(has(t,m.fatal)&&!has(t,m.cubemap))add("UNCLASSIFIED_SOURCE_COMPILER_ERROR",stage.name);
  try{
   const inspected=inspectNativeBsp(stage.bspBytes);
   for(const id of requiredLumps[stage.name])
    if(inspected.lumpSizes[id]===0)add("REQUIRED_BSP_LUMP_MISSING",stage.name);
   if(stage.name==="vvis"&&!has(t,m.visData))
    add("SOURCE_VIS_OUTPUT_NOT_PROVEN",stage.name);
   if(stage.name==="vrad"&&!has(t,m.lighting))
    add("SOURCE_LIGHTING_OUTPUT_NOT_PROVEN",stage.name);
   summary.push({name:stage.name,exitCode:stage.exitCode,
     bspSha256:inspected.sha256,bspBytes:inspected.bytes,
     lumps:inspected.lumps,leakReported:has(t,m.leak),
     cubemapError:has(t,m.cubemap)});
  }catch(error){
   if(!(error instanceof VmfError))throw error;
   add(error.code,stage.name);
   summary.push({name:stage.name,exitCode:stage.exitCode,bspValid:false});
  }
 }
 const allStagesPassed=summary.length===3&&issues.length===0;
 return {schema:"source1-native-three-stage-compile-review-v1",
  sourceSha256,outputSha256,stages:summary,issues,
  status:issues.length?"NATIVE_BUILD_BLOCKED":
    allStagesPassed?"NATIVE_COMPILE_GATES_PASS":"NATIVE_BUILD_INCOMPLETE",
  nativeCompileAllStagesPassed:allStagesPassed,
  gameRuntimeVerified:false,modelsAndPhysicsRuntimeVerified:false,
  materialsRenderedAndArtisticApproval:false};
}
/** Independently sourced files, immutable output name; never access the game UI.
 * Stock binaries may read their game mount for assets; write only under project.
 *
 * `game` selects one of `GAME_PROFILES` and resolves its `-game` folder and
 * compiler directory from the installed Steam tree; an explicit
 * `gameDirectory`/`compilerDirectory` pair still wins, so every historical
 * caller and report is unaffected. The profile is echoed into the report so a
 * reader can never mistake a Counter-Strike: Source build for a Garry's Mod one.
 */
export function compileNativeCandidate({root,candidate,expectedSourceSha256,outputBase,
 game=null,installRoot=undefined,requireGameEvidence=false,
 gameDirectory=undefined,compilerDirectory=undefined,
 extraArgs=null,stageTimeouts=null,maxBuffer=3*1024*1024,
 stagesToRun=null,launch=spawnSync}={}){
 if(game!==null&&typeof game!=="string")
  throw new VmfError("NATIVE_BUILD_OPTIONS","game must be a Source game profile id");
 let toolchain=null;
 if(game!==null){
  toolchain=inspectGameToolchain({profile:game,installRoot:installRoot??undefined});
  if(requireGameEvidence&&toolchain.evidence==="DECLARED_UNVERIFIED")
   throw new VmfError("NATIVE_BUILD_TOOLCHAIN_UNVERIFIED",
    "Profile "+game+" has no build evidence in this repository");
  if(gameDirectory===undefined)gameDirectory=toolchain.gameDirectory;
  if(compilerDirectory===undefined)compilerDirectory=toolchain.compilerDirectory;
 }
 if(gameDirectory===undefined)gameDirectory=resolveGameSubpath("GarrysMod","garrysmod");
 if(compilerDirectory===undefined)compilerDirectory=resolveGameSubpath("GarrysMod","bin");
 if(typeof root!=="string"||typeof candidate!=="string"||
    !baseName.test(candidate.replace(/\.vmf$/,""))||!candidate.endsWith(".vmf")||
    typeof outputBase!=="string"||!baseName.test(outputBase)||
    !sha.test(expectedSourceSha256??""))
  throw new VmfError("NATIVE_BUILD_OPTIONS","Exact output basename, candidate and source SHA required");
 if(typeof launch!=="function")throw new VmfError("NATIVE_BUILD_OPTIONS","Invalid Source process launcher");
 const markers=toolchain?.markers??DEFAULT_STAGE_MARKERS;
 // Explicit per-stage arguments keep a build reproducible without changing what
 // every historical caller compiles: omitted stages keep the reviewed argv.
 const stageExtra=stageNames.map(()=>[]);
 if(extraArgs!==null){
  if(typeof extraArgs!=="object"||Array.isArray(extraArgs))
   throw new VmfError("NATIVE_BUILD_OPTIONS","extraArgs must map a compiler stage to argv");
  for(const [stage,argv] of Object.entries(extraArgs)){
   if(!stageNames.includes(stage)||!Array.isArray(argv)||argv.length>8||
      argv.some(a=>typeof a!=="string"||!a.length||a.length>200||!/^[\x20-\x7e]+$/.test(a)))
    throw new VmfError("NATIVE_BUILD_OPTIONS","Invalid extraArgs entry for "+stage);
   stageExtra[stageNames.indexOf(stage)]=[...argv];
  }
 }
 const folder=join(resolve(root),"artifacts"),reports=join(resolve(root),"reports");
 safeDirectory(folder);safeDirectory(reports);
 const source=join(folder,candidate);
 exactFile(source);
 const input=readFileSync(source);
 if(digest(input)!==expectedSourceSha256)
  throw new VmfError("SOURCE_CONFLICT","Input Source candidate changed since review");
 const target=join(folder,outputBase+".vmf");
 const reportFile=join(reports,"native-build-"+outputBase+".json");
 const logPaths=stageNames.map(n=>join(reports,"native-build-"+outputBase+"-"+n+".log"));
 if([target,reportFile,...logPaths].some(existsSync))
  throw new VmfError("NATIVE_BUILD_OUTPUT_EXISTS","Never reuse or overwrite a native compiler build identity");
 // VBSP writes its .bsp / .prt / .lin adjacent to the new VMF basename.
 if([".bsp",".prt",".lin",".log",".pts"].some(ext=>existsSync(join(folder,outputBase+ext))))
  throw new VmfError("NATIVE_BUILD_OUTPUT_EXISTS","Compiler-side output already exists");
 writeFileSync(target,input,{flag:"wx"});
 if(!readFileSync(target).equals(input))
  throw new VmfError("NATIVE_BUILD_READBACK","The isolated VMF candidate differs after writing");
 const pathBsp=join(folder,outputBase+".bsp");
 const activeStageNames = Array.isArray(stagesToRun) && stagesToRun.length > 0
  ? stagesToRun.filter(s => stageNames.includes(s))
  : stageNames;
 const stages=[];
 for(let i=0;i<activeStageNames.length;i++){
  const name=activeStageNames[i],stageIdx=stageNames.indexOf(name),command=join(compilerDirectory,name+".exe");
  const args=["-game",gameDirectory,...stageExtra[stageIdx],stageIdx===0?target:join(folder,outputBase)];
  const stageTimeout=Number.isInteger(stageTimeouts?.[name])&&stageTimeouts[name]>0?stageTimeouts[name]:120000;
  let result;
  try{result=launch(command,args,{
   cwd:resolve(root),encoding:"utf8",timeout:stageTimeout,maxBuffer,
   windowsHide:true,shell:false
  });}catch(error){result={status:null,error,stdout:"",stderr:""};}
  const log=String(result.stdout??"")+"\n"+String(result.stderr??"")+
   (result.error?"\n[runner error "+String(result.error.code??"NATIVE_EXECUTION_ERROR")+"]":"");
  writeFileSync(logPaths[stageIdx],log.replace(/(?:\r?\n)+$/,"\n"),{flag:"wx"});
  stages.push({name,exitCode:result.status??null,
   timedOut:result.error?.code==="ETIMEDOUT",
   argv:[basename(command),...args],log,
   bspBytes:existsSync(pathBsp)?readFileSync(pathBsp):new Uint8Array()});
  // Native VBSP leak/exit/error is a hard stop: never fake later Vis/Light stages.
  const stageReview=assessCompileStages(stages,{sourceSha256:expectedSourceSha256,
   outputSha256:existsSync(pathBsp)?digest(readFileSync(pathBsp)):null,markers});
  const hard=stageReview.issues.some(x=>
    ["WORLD_LEAK","NONZERO_NATIVE_EXIT","NATIVE_STAGE_TIMEOUT",
     "NATIVE_BSP_VERSION","NATIVE_BSP_LUMP","REQUIRED_BSP_LUMP_MISSING",
     "UNCLASSIFIED_SOURCE_COMPILER_ERROR"].includes(x.code));
  if(hard)break;
 }
 const review=assessCompileStages(stages,{
  sourceSha256:expectedSourceSha256,outputSha256:existsSync(pathBsp)?
    digest(readFileSync(pathBsp)):null,markers});
 const safe={...review,candidateInput:candidate,outputBase,
  nativeLogs:stages.map(x=>basename(logPaths[stageNames.indexOf(x.name)])),
  stageArgs:stages.map(x=>({stage:x.name,argv:x.argv})),
  isolatedVmfsUnchanged:readFileSync(target).equals(input),
  skippedLaterStages:stageNames.slice(stages.length),
  nativeBspWritten:existsSync(pathBsp),sandboxOnly:true,
  // Which game produced these bytes. A build for Counter-Strike: Source is not
  // evidence for Garry's Mod and must never be reported as if it were.
  gameProfile:game??"garrys-mod-legacy-default",
  gameDirectory,compilerDirectory,
  toolchainEvidence:toolchain?toolchain.evidence:"LEGACY_EXPLICIT_PATHS"};
 writeFileSync(reportFile,JSON.stringify(safe,null,2)+"\n",{flag:"wx"});
 if(JSON.stringify(JSON.parse(readFileSync(reportFile,"utf8")))!==JSON.stringify(safe))
  throw new VmfError("NATIVE_BUILD_REPORT_READBACK","Immutable compile report differs");
 return safe;
}
