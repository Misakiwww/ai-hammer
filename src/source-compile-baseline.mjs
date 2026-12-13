#!/usr/bin/env node
/** R349 reproducible native compile baseline.
 *
 * The VMF baselines R348 can rebuild are only half of the chain: every native
 * review below them asserts against a *compiled* BSP. Those BSPs were recorded
 * in reports/native-build-*.json with a whole-file SHA, and that SHA is not
 * reproducible with the compiler binaries installed on this machine:
 *
 *  - two builds of the same candidate with default VRAD threading differ in
 *    lump 8 (lighting) and lump 40 (pakfile, which carries the cubemap VTFs
 *    VRAD writes). VBSP and VVIS output is stable; VRAD is the only stage whose
 *    bytes depend on thread scheduling;
 *  - with `vrad -threads 1` the same chain is byte-identical end to end,
 *    including the pakfile, and reproduces across different directories.
 *
 * So a compile baseline is only meaningful when it names *which compilers*
 * produced it. This module records `toolchainSha256` over vbsp/vvis/vrad and
 * pins the deterministic stage arguments, so a rebuild can distinguish three
 * genuinely different situations instead of failing on a bare SHA mismatch:
 *
 *   REPRODUCED       same compilers, same inputs, same bytes
 *   TOOLCHAIN_DRIFT  the installed compilers are not the recorded ones
 *   BSP_SHA_DRIFT    same compilers, different bytes (a real build regression)
 *
 * The historical records stay as provenance, never as an expectation this
 * module can satisfy: their compiler identity was never captured, and their
 * lightmap/cubemap lumps come from a nondeterministic stage.
 */
import {existsSync,mkdirSync,readFileSync,rmSync,statSync,writeFileSync} from "node:fs";
import {join,basename} from "node:path";
import {digest,VmfError} from "./vmf-lossless.mjs";
import {compileNativeCandidate,inspectNativeBsp} from "./source-native-compile.mjs";
import {resolveGameSubpath} from "./steam-paths.mjs";

export const SOURCE1_R349_COMPILE_SCHEMA="source1-r349-reproducible-compile-baseline-v1";
export const COMPILER_NAMES=Object.freeze(["vbsp","vvis","vrad"]);
export const DEFAULT_GAME_DIRECTORY=resolveGameSubpath("GarrysMod","garrysmod");
export const DEFAULT_COMPILER_DIRECTORY=resolveGameSubpath("GarrysMod","bin");

/** VRAD samples lightmaps and cubemaps in worker threads, so the thread count
 * changes the sampled bytes. Pinning one thread is what makes the chain
 * reproducible, and it is recorded as part of the build identity. */
export const DETERMINISTIC_STAGE_ARGS=Object.freeze({vrad:Object.freeze(["-threads","1"])});

export const DETERMINISM_CLAIM=
 "vbsp and vvis output does not depend on thread scheduling, but vrad default "+
 "threading changes lump 8 (lighting) and lump 40 (pakfile cubemaps). Recorded "+
 "builds pass vrad -threads 1 and are byte-identical across two runs in two "+
 "different working directories.";

const sha=/^[a-f0-9]{64}$/;
const lumpKeys=Object.freeze(["vertices","visibility","faces","lightingLdr","physics"]);
function must(code,message,condition){
 if(!condition)throw new VmfError(code,message);
}

/** Baseline entries whose inputs are tracked fixture-built artifacts.
 * `historical` is copied from the reviewed report of the retired build and is
 * used only for structural parity, never as a byte expectation. */
export const COMPILE_BASELINES_R349=Object.freeze([
 Object.freeze({
  id:"orphan-r97-baseline-fixed-built",
  vmf:"artifacts/candidate-orphan-r97-baseline-skyfixed.vmf",
  vmfSha256:"7ebb9664556dfee9ad0671e2a6a80572db6417c2af8954dc42a516441d6dd369",
  outputBase:"candidate-orphan-r97-baseline-fixed-built",
  historical:Object.freeze({
   report:"reports/native-build-candidate-orphan-r97-baseline-fixed-built.json",
   status:"NATIVE_COMPILE_GATES_PASS",
   outputSha256:"505920115749cd35b465b7337606ddd572b0dbeeba788fcd767bfc30261bc44c",
   stages:Object.freeze([
    Object.freeze({name:"vbsp",bspBytes:237232,
     lumps:Object.freeze({vertices:8664,visibility:0,faces:26768,lightingLdr:0,physics:29880})}),
    Object.freeze({name:"vvis",bspBytes:267880,
     lumps:Object.freeze({vertices:8664,visibility:9782,faces:26768,lightingLdr:0,physics:29880})}),
    Object.freeze({name:"vrad",bspBytes:378728,
     lumps:Object.freeze({vertices:8664,visibility:9782,faces:26768,lightingLdr:93712,physics:29880})})
   ])
  })
 }),
 Object.freeze({
  id:"orphan-r97-adopted-fixed-built",
  vmf:"artifacts/candidate-orphan-r97-adopted-skyfixed.vmf",
  vmfSha256:"30bd56f667c12ac52337d726df83db210e4b0df96488e9b4e5b22606233a1713",
  outputBase:"candidate-orphan-r97-adopted-fixed-built",
  historical:Object.freeze({
   report:"reports/native-build-candidate-orphan-r97-adopted-fixed-built.json",
   status:"NATIVE_COMPILE_GATES_PASS",
   outputSha256:"c6701c3ed16764aa2d67d4d15d0405e9232459d64cd22e6474eaa5af6094e679",
   stages:Object.freeze([
    Object.freeze({name:"vbsp",bspBytes:236148,
     lumps:Object.freeze({vertices:8748,visibility:0,faces:26376,lightingLdr:0,physics:30536})}),
    Object.freeze({name:"vvis",bspBytes:265656,
     lumps:Object.freeze({vertices:8748,visibility:9092,faces:26376,lightingLdr:0,physics:30536})}),
    Object.freeze({name:"vrad",bspBytes:377852,
     lumps:Object.freeze({vertices:8748,visibility:9092,faces:26376,lightingLdr:94556,physics:30536})})
   ])
  })
 }),
]);

/** A tracked candidate the chain must keep rejecting.
 *
 * `artifacts/candidate-native-door-aperture-r37.vmf` was reviewed only through
 * analysis and the preview page, never through a native build. Compiling it
 * shows why: VBSP reports the world is open (`Entity light_spot
 * (-260.00 35.00 92.00) leaked!`) and that its skybox VTFs do not match this
 * toolchain. Recording it as a PASS baseline would mean blessing a map the
 * chain cannot build, so it is kept as a negative control instead — if the
 * leak gate ever stops firing on this input, the manifest above is no longer
 * evidence of anything.
 */
export const NEGATIVE_CONTROL_R349=Object.freeze({
 id:"native-door-aperture-r37",
 vmf:"artifacts/candidate-native-door-aperture-r37.vmf",
 vmfSha256:"89bf31c9c43cdb95181306569f76bd844b3d3a9c4ddd9b8730e21d96f87b05cf",
 outputBase:"candidate-native-door-aperture-r37-built",
 expectedStatus:"NATIVE_BUILD_BLOCKED",
 expectedIssues:Object.freeze(["WORLD_LEAK","SKYBOX_CUBEMAP_ASSET_ERROR"]),
 observedLeak:"Entity light_spot (-260.00 35.00 92.00) leaked!"
});

/** SHA-256 of every compiler executable plus one aggregate identity. */
export function compilerIdentity({compilerDirectory=DEFAULT_COMPILER_DIRECTORY,
 readFile=readFileSync,stat=statSync}={}){
 const compilers=COMPILER_NAMES.map(name=>{
  const file=join(compilerDirectory,name+".exe");
  if(!existsSync(file))return {name,file,present:false};
  const st=stat(file);
  return {name,file,present:true,bytes:st.size,
   sha256:digest(readFile(file)),modified:new Date(st.mtimeMs).toISOString()};
 });
 const available=compilers.every(c=>c.present);
 return {compilerDirectory,available,compilers,
  toolchainSha256:available?
   digest(Buffer.from(compilers.map(c=>c.name+" "+c.sha256).join("\n"),"utf8")):null};
}

/** The baseline VMFs are pinned build inputs under git-ignored `artifacts/`,
 * so a fresh clone cannot verify or rebuild the recorded entries. Tests that
 * need those bytes should skip with this reason instead of failing: a missing
 * input is not a code regression. Returns null when every input is present
 * and matches its recorded SHA.
 *
 * Callers must coerce: `{skip: compileBaselineInputSkipReason({root}) ?? false}`.
 * node:test treats `skip:null` as a skip, so a bare null silently hides the test. */
export function compileBaselineInputSkipReason({root,ids=null}={}){
 if(!root)throw new VmfError("R349_ROOT","project root is required");
 const missing=[];
 for(const entry of COMPILE_BASELINES_R349){
  if(ids&&!ids.includes(entry.id))continue;
  const absolute=join(root,entry.vmf);
  if(!existsSync(absolute)){missing.push(entry.vmf);continue;}
  if(digest(readFileSync(absolute))!==entry.vmfSha256)missing.push(entry.vmf+" (sha drift)");
 }
 return missing.length?"R349_BASELINE_INPUT_MISSING: "+missing.join(", "):null;
}

export function entryById(id){
 const entry=COMPILE_BASELINES_R349.find(x=>x.id===id);
 must("R349_BASELINE_ID","Unknown compile baseline "+String(id),Boolean(entry));
 return entry;
}

export function runCompile({entry,root,workRoot,run,compilerDirectory,gameDirectory,launch,
 expectBlocked=false}){
 const sandbox=join(workRoot,entry.id,"run"+run);
 rmSync(sandbox,{recursive:true,force:true});
 mkdirSync(join(sandbox,"artifacts"),{recursive:true});
 mkdirSync(join(sandbox,"reports"),{recursive:true});
 const source=join(root,entry.vmf);
 must("R349_BASELINE_INPUT_MISSING","Missing compile baseline input "+entry.vmf,
  existsSync(source));
 const input=readFileSync(source);
 must("R349_BASELINE_INPUT_DRIFT","Compile baseline input drifted: "+entry.vmf,
  digest(input)===entry.vmfSha256);
 const candidate=basename(entry.vmf);
 writeFileSync(join(sandbox,"artifacts",candidate),input,{flag:"wx"});
 const receipt=compileNativeCandidate({root:sandbox,candidate,
  expectedSourceSha256:entry.vmfSha256,outputBase:entry.outputBase,
  gameDirectory,compilerDirectory,extraArgs:DETERMINISTIC_STAGE_ARGS,
  ...(launch?{launch}:{})});
 const status=receipt?.status??"NATIVE_BUILD_INCOMPLETE";
 if(expectBlocked)
  must("R349_CONTROL_COMPILED",
   entry.id+" compiled cleanly, so it no longer proves the gates reject a "+
   "known-bad map: "+status,status!=="NATIVE_COMPILE_GATES_PASS");
 else
  must("R349_BASELINE_COMPILE_BLOCKED",
   entry.id+" did not pass the three-stage gates: "+JSON.stringify(receipt.issues),
   status==="NATIVE_COMPILE_GATES_PASS");
 const bspFile=join(sandbox,"artifacts",entry.outputBase+".bsp");
 const bsp=existsSync(bspFile)?readFileSync(bspFile):null;
 // The sandbox path is throwaway; recording it verbatim would make the tracked
 // manifest describe this machine's tmp directory instead of the build.
 const normalize=value=>String(value).split(sandbox).join("<sandbox>");
 const stageArgs=(receipt.stageArgs??[]).map(stage=>({stage:stage.stage,
  argv:stage.argv.map(normalize)}));
 return {sandbox,bsp,bspSha256:bsp?digest(bsp):null,receipt,stageArgs};
}

/** Compile the known-bad candidate twice: an open world must be rejected both
 * times with the same issue codes, or the manifest's PASS entries prove
 * nothing about the gate that produced them. */
export function buildNegativeControl({root,workRoot,
 compilerDirectory=DEFAULT_COMPILER_DIRECTORY,gameDirectory=DEFAULT_GAME_DIRECTORY,
 launch=null}){
 const build=run=>runCompile({entry:NEGATIVE_CONTROL_R349,root,workRoot,run,
  compilerDirectory,gameDirectory,launch,expectBlocked:true});
 const first=build(1),second=build(2);
 const signature=result=>JSON.stringify((result.receipt.issues??[])
  .map(issue=>issue.code+":"+issue.stage).sort());
 const codes=[...new Set((first.receipt.issues??[]).map(issue=>issue.code))];
 must("R349_CONTROL_ISSUES",
  "Negative control lost its expected issues: "+JSON.stringify(codes),
  NEGATIVE_CONTROL_R349.expectedIssues.every(code=>codes.includes(code)));
 const bspInfo=first.bsp?inspectNativeBsp(first.bsp):null;
 return {id:NEGATIVE_CONTROL_R349.id,vmf:NEGATIVE_CONTROL_R349.vmf,
  vmfSha256:NEGATIVE_CONTROL_R349.vmfSha256,
  outputBase:NEGATIVE_CONTROL_R349.outputBase,
  status:first.receipt.status,issues:first.receipt.issues,
  expectedStatus:NEGATIVE_CONTROL_R349.expectedStatus,
  expectedIssues:[...NEGATIVE_CONTROL_R349.expectedIssues],
  repeatable:signature(first)===signature(second),
  compiledArtifact:Boolean(first.bsp),
  bspBytes:bspInfo?bspInfo.bytes:null,
  lumps:bspInfo?bspInfo.lumps:null,
  stageArgs:first.stageArgs,
  sandboxes:[first.sandbox,second.sandbox]};
}

/** Structural parity against the retired build: same stage order, same stage
 * byte sizes and the same five recorded engine lumps. Byte identity is
 * deliberately *not* part of this comparison. */
export function structuralParity(entry,built){
 if(!entry.historical)return {compared:false,ok:null,differences:[]};
 const differences=[];
 const info=inspectNativeBsp(built.bsp);
 if(built.receipt.status!==entry.historical.status)
  differences.push("status "+built.receipt.status+" != "+entry.historical.status);
 for(let i=0;i<entry.historical.stages.length;i++){
  const historical=entry.historical.stages[i];
  const actual=built.receipt.stages[i];
  if(!actual||actual.name!==historical.name){
   differences.push("stage "+(historical.name)+" missing or reordered");
   continue;
  }
  if(actual.bspBytes!==historical.bspBytes)
   differences.push(historical.name+" bytes "+actual.bspBytes+" != "+historical.bspBytes);
  for(const key of lumpKeys)
   if(historical.lumps[key]!==actual.lumps[key])
    differences.push(historical.name+" lump "+key+" "+actual.lumps[key]+
     " != "+historical.lumps[key]);
 }
 if(info.lumps.lightingLdr!==entry.historical.stages[2].lumps.lightingLdr&&
    !differences.length)
  differences.push("final lighting lump differs from the recorded size");
 return {compared:true,ok:differences.length===0,differences};
}

/** Two independent builds of one entry; reproducibility is a property of the
 * pair, not of a single recording. */
export function buildBaseline({entry,root,workRoot,
 compilerDirectory=DEFAULT_COMPILER_DIRECTORY,gameDirectory=DEFAULT_GAME_DIRECTORY,
 launch=null}){
 const first=runCompile({entry,root,workRoot,run:1,compilerDirectory,gameDirectory,launch});
 const second=runCompile({entry,root,workRoot,run:2,compilerDirectory,gameDirectory,launch});
 const info=inspectNativeBsp(first.bsp);
 const record={
  id:entry.id,vmf:entry.vmf,vmfSha256:entry.vmfSha256,outputBase:entry.outputBase,
  status:first.receipt.status,issues:first.receipt.issues,
  reproducible:first.bspSha256===second.bspSha256,
  secondBuildSha256:second.bspSha256,
  bspSha256:first.bspSha256,bspBytes:first.bsp.length,
  lumps:info.lumps,
  stages:first.receipt.stages.map(s=>({name:s.name,exitCode:s.exitCode,
   bspSha256:s.bspSha256,bspBytes:s.bspBytes,lumps:s.lumps})),
  stageArgs:first.stageArgs
 };
 return {...record,parity:structuralParity(entry,first),bsp:first.bsp,
  sandboxes:[first.sandbox,second.sandbox]};
}

/** Compile every entry twice and return the tracking manifest. */
export function recordBaselines({root,workRoot,only=null,
 compilerDirectory=DEFAULT_COMPILER_DIRECTORY,gameDirectory=DEFAULT_GAME_DIRECTORY,
 launch=null,log=()=>{}}){
 const identity=compilerIdentity({compilerDirectory});
 must("R349_TOOLCHAIN_MISSING",
  "The recorded compiler identities need vbsp/vvis/vrad under "+compilerDirectory,
  identity.available);
 const picked=only?only.map(entryById):[...COMPILE_BASELINES_R349];
 const entries=[];
 for(const entry of picked){
  const built=buildBaseline({entry,root,workRoot,compilerDirectory,gameDirectory,launch});
  log("R349_COMPILE "+entry.id+" status="+built.status+
   " reproducible="+built.reproducible+" sha256="+built.bspSha256+
   " structuralParity="+(built.parity.compared?built.parity.ok:"not-recorded"));
  must("R349_NOT_REPRODUCIBLE",
   entry.id+" is not byte-reproducible across two builds",built.reproducible);
  entries.push({id:built.id,vmf:built.vmf,vmfSha256:built.vmfSha256,
   outputBase:built.outputBase,status:built.status,issues:built.issues,
   reproducible:built.reproducible,bspSha256:built.bspSha256,
   bspBytes:built.bspBytes,lumps:built.lumps,stages:built.stages,
   stageArgs:built.stageArgs,
   historical:entry.historical?{
    report:entry.historical.report,
    recordedOutputSha256:entry.historical.outputSha256,
    byteParity:"unestablished",
    structuralParity:built.parity.ok,
    differences:built.parity.differences
   }:null});
 }
 const control=buildNegativeControl({root,workRoot,compilerDirectory,gameDirectory,launch});
 log("R349_CONTROL "+control.id+" status="+control.status+" issues="+
  (control.issues??[]).map(issue=>issue.code).join(",")+
  " repeatable="+control.repeatable);
 must("R349_CONTROL_NOT_REPEATABLE",
  "Negative control is not rejected consistently",control.repeatable);
 const {sandboxes,...recordedControl}=control;
 return {schema:SOURCE1_R349_COMPILE_SCHEMA,
  determinism:{stageArgs:DETERMINISTIC_STAGE_ARGS,claim:DETERMINISM_CLAIM},
  toolchain:identity,entries,negativeControl:recordedControl};
}

/** Offline verification: the manifest may only restate what the tracked
 * evidence says, and every input it names must still hash to its pin. */
export function verifyManifest({root,manifest}={}){
 const checks=[];
 const check=(code,ok,detail)=>{checks.push({code,ok:Boolean(ok),detail});return ok;};
 const okShape=check("MANIFEST_SCHEMA",manifest?.schema===SOURCE1_R349_COMPILE_SCHEMA,
  "schema="+String(manifest?.schema));
 if(okShape){
  const toolchain=manifest.toolchain??{};
  const compilers=Array.isArray(toolchain.compilers)?toolchain.compilers:[];
  check("MANIFEST_TOOLCHAIN",
   toolchain.available===true&&compilers.length===3&&
   compilers.every(c=>COMPILER_NAMES.includes(c.name)&&c.present===true&&sha.test(c.sha256??""))&&
   sha.test(toolchain.toolchainSha256??"")&&
   toolchain.toolchainSha256===digest(Buffer.from(
    compilers.map(c=>c.name+" "+c.sha256).join("\n"),"utf8")),
   "compilers="+compilers.map(c=>c.name).join(",")+" toolchainSha256="+String(toolchain.toolchainSha256));
  check("MANIFEST_DETERMINISM",
   JSON.stringify(manifest.determinism?.stageArgs??null)===
    JSON.stringify(DETERMINISTIC_STAGE_ARGS)&&
   manifest.determinism?.claim===DETERMINISM_CLAIM,
   "stageArgs="+JSON.stringify(manifest.determinism?.stageArgs));
  const entries=Array.isArray(manifest.entries)?manifest.entries:[];
  check("MANIFEST_ENTRIES",
   entries.length===COMPILE_BASELINES_R349.length&&
   COMPILE_BASELINES_R349.every((frozen,i)=>entries[i]?.id===frozen.id&&
    entries[i]?.vmf===frozen.vmf&&entries[i]?.vmfSha256===frozen.vmfSha256&&
    entries[i]?.outputBase===frozen.outputBase),
   "entries="+entries.map(e=>e?.id).join(","));
  for(const entry of entries){
   const frozen=COMPILE_BASELINES_R349.find(x=>x.id===entry.id);
   if(!frozen)continue;
   check("ENTRY_"+entry.id+"_STATUS",
    entry.status==="NATIVE_COMPILE_GATES_PASS"&&Array.isArray(entry.issues)&&
    entry.issues.length===0,"status="+entry.status);
   check("ENTRY_"+entry.id+"_REPRODUCIBLE",entry.reproducible===true,
    "reproducible="+String(entry.reproducible)+
    " secondBuild="+String(entry.secondBuildSha256));
   check("ENTRY_"+entry.id+"_SHA",sha.test(entry.bspSha256??"")&&
    entry.bspSha256===entry.stages?.at(-1)?.bspSha256,
    "bspSha256="+String(entry.bspSha256));
   check("ENTRY_"+entry.id+"_ARGS",
    Array.isArray(entry.stageArgs)&&entry.stageArgs.length===3&&
    entry.stageArgs.every((s,i)=>s.stage===COMPILER_NAMES[i]&&
     Array.isArray(s.argv)&&s.argv.length>=3&&
     String(s.argv[0]).startsWith(COMPILER_NAMES[i]))&&
    JSON.stringify((entry.stageArgs[2].argv??[]).slice(-3,  -1))===
     JSON.stringify(DETERMINISTIC_STAGE_ARGS.vrad)&&
    String(entry.stageArgs[2].argv.at(-1)??"").endsWith(entry.outputBase)&&
    entry.stageArgs.slice(0,2).every(s=>!s.argv.includes("-threads")),
    "vrad="+JSON.stringify(entry.stageArgs?.[2]?.argv));
   const file=join(root,entry.vmf);
   check("ENTRY_"+entry.id+"_INPUT",
    existsSync(file)&&digest(readFileSync(file))===entry.vmfSha256,
    "input="+entry.vmf);
   if(frozen.historical){
    const report=join(root,frozen.historical.report);
    const present=existsSync(report);
    const recorded=present?JSON.parse(readFileSync(report,"utf8")):null;
    check("ENTRY_"+entry.id+"_HISTORY",
     present&&recorded.status===frozen.historical.status&&
     recorded.outputSha256===frozen.historical.outputSha256&&
     frozen.historical.stages.every((stage,i)=>
      recorded.stages[i]?.name===stage.name&&
      recorded.stages[i]?.bspBytes===stage.bspBytes&&
      lumpKeys.every(key=>recorded.stages[i]?.lumps?.[key]===stage.lumps[key])),
     "report="+frozen.historical.report);
    check("ENTRY_"+entry.id+"_PARITY",
     entry.historical?.structuralParity===true&&
     entry.historical?.byteParity==="unestablished",
     "structuralParity="+String(entry.historical?.structuralParity));
   }
  }
  const control=manifest.negativeControl??{};
  const controlCodes=(control.issues??[]).map(issue=>issue.code);
  const controlLumps=control.lumps??{};
  check("MANIFEST_NEGATIVE_CONTROL",
   control.id===NEGATIVE_CONTROL_R349.id&&
   control.vmf===NEGATIVE_CONTROL_R349.vmf&&
   control.vmfSha256===NEGATIVE_CONTROL_R349.vmfSha256&&
   control.status===NEGATIVE_CONTROL_R349.expectedStatus&&
   NEGATIVE_CONTROL_R349.expectedIssues.every(code=>controlCodes.includes(code))&&
   control.repeatable===true&&
   !entries.some(entry=>entry.id===NEGATIVE_CONTROL_R349.id),
   "control="+String(control.status)+" issues="+controlCodes.join(","));
  check("MANIFEST_CONTROL_ARTIFACT",
   control.compiledArtifact===true&&Number(control.bspBytes)>0&&
   controlLumps.visibility===0&&controlLumps.lightingLdr===0,
   "a rejected build may still emit a BSP, but never one with vis or lighting");
  const controlFile=join(root,NEGATIVE_CONTROL_R349.vmf);
  check("MANIFEST_CONTROL_INPUT",
   existsSync(controlFile)&&
   digest(readFileSync(controlFile))===NEGATIVE_CONTROL_R349.vmfSha256,
   "input="+NEGATIVE_CONTROL_R349.vmf);
 }else{
  for(const entry of COMPILE_BASELINES_R349)
   check("ENTRY_"+entry.id+"_MISSING",false,"manifest is not readable");
 }
 return {schema:SOURCE1_R349_COMPILE_SCHEMA,checks,
  ok:checks.length>0&&checks.every(c=>c.ok),
  failed:checks.filter(c=>!c.ok).map(c=>c.code)};
}

/** Live verification: rebuild and compare against the recorded manifest. */
export function verifyLive({root,manifest,workRoot,compilerDirectory,gameDirectory,
 launch=null,log=()=>{}}){
 const identity=compilerIdentity({compilerDirectory});
 const entries=[];
 const drift=identity.available&&manifest.toolchain?.toolchainSha256!==identity.toolchainSha256;
 if(!identity.available)
  return {toolchain:identity,toolchainMatches:null,entries,
   ok:false,reason:"TOOLCHAIN_MISSING"};
 if(drift)
  return {toolchain:identity,toolchainMatches:false,entries,
   ok:false,reason:"TOOLCHAIN_DRIFT"};
 for(const recorded of manifest.entries??[]){
  const entry=entryById(recorded.id);
  const built=buildBaseline({entry,root,workRoot,compilerDirectory,gameDirectory,launch});
  const verdict=!built.reproducible?"NOT_REPRODUCIBLE":
   built.bspSha256!==recorded.bspSha256?"BSP_SHA_DRIFT":"REPRODUCED";
  log("R349_VERIFY "+entry.id+" "+verdict+" sha256="+built.bspSha256);
  entries.push({id:entry.id,verdict,reproducible:built.reproducible,
   expectedSha256:recorded.bspSha256,actualSha256:built.bspSha256,
   structuralParity:built.parity.ok,bsp:built.bsp});
 }
 const control=buildNegativeControl({root,workRoot,compilerDirectory,gameDirectory,launch});
 const controlCodes=(control.issues??[]).map(issue=>issue.code);
 const controlOk=control.status===NEGATIVE_CONTROL_R349.expectedStatus&&
  NEGATIVE_CONTROL_R349.expectedIssues.every(code=>controlCodes.includes(code))&&
  control.repeatable===true;
 log("R349_VERIFY "+control.id+" "+(controlOk?"BLOCKED_AS_EXPECTED":"NOT_BLOCKED")+
  " issues="+controlCodes.join(","));
 return {toolchain:identity,toolchainMatches:true,entries,
  control:{id:control.id,status:control.status,issues:control.issues,ok:controlOk},
  ok:entries.every(e=>e.verdict==="REPRODUCED")&&controlOk,
  ...(controlOk?{}:{reason:"CONTROL_NOT_BLOCKED"})};
}

/** Write the tracking manifest; refuses to overwrite unless forced. */
export function writeManifest({root,manifest,file="reports/source-r349-compile-baselines.json",
 force=false}={}){
 const target=join(root,file);
 if(existsSync(target)&&!force)
  throw new VmfError("R349_MANIFEST_EXISTS",
   "Refusing to overwrite "+file+" without --force");
 mkdirSync(join(root,"reports"),{recursive:true});
 writeFileSync(target,JSON.stringify(manifest,null,2)+"\n",{flag:force?"w":"wx"});
 const readback=JSON.parse(readFileSync(target,"utf8"));
 must("R349_MANIFEST_READBACK","Manifest readback differs",
  JSON.stringify(readback)===JSON.stringify(manifest));
 return {file,sha256:digest(readFileSync(target))};
}

export function copyCompiled({root,entries,directory="artifacts/compile-baselines-r349"}){
 const target=join(root,directory);
 mkdirSync(target,{recursive:true});
 const copied=[];
 for(const entry of entries){
  const file=join(target,entry.id+".bsp");
  writeFileSync(file,entry.bsp,{flag:"w"});
  copied.push({id:entry.id,file:directory+"/"+entry.id+".bsp",
   sha256:digest(readFileSync(file))});
 }
 return copied;
}
