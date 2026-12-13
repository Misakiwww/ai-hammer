#!/usr/bin/env node
/** R351 BSP compile provenance audit.
 *
 * A reviewed BSP is only evidence when the bytes on disk can be traced back to
 * the VMF and the compilers that produced them. This project already records
 * that chain, but in three different shapes that nothing reads as a group:
 *
 *  - reports/source-r349-compile-baselines.json pins two baselines with VMF
 *    bytes, compiler identities and deterministic argv;
 *  - reports/native-build-<outputBase>.json records every three-stage compile
 *    with the candidate SHA and the final BSP SHA;
 *  - reports/reviewed-build-<outputBase>.json binds a durable editor session
 *    and review receipt to one of those native reports.
 *
 * So "where did these BSP bytes come from?" had no answer for a file on disk.
 * This module builds an in-memory ledger from the three record shapes, audits
 * a BSP's bytes against it, and states the result with an explicit strength:
 *
 *   PROVEN_STRONG         one self-consistent record, the installed toolchain
 *                         matches the pinned one, and the recorded VMF is
 *                         present with its pinned bytes
 *   PROVEN_MODERATE       one self-consistent record, but either the toolchain
 *                         or the VMF bytes cannot be checked now
 *   PROVEN_WEAK           bytes are only claimed by a report: no VMF, no
 *                         toolchain identity
 *   AMBIGUOUS             two records with different VMF SHAs claim the bytes
 *   RECORD_INCONSISTENT   a record claims these bytes but contradicts itself
 *   UNKNOWN_NO_RECORD     no record claims these bytes
 *   NOT_A_SOURCE_BSP      not a Source BSP v20 header at all
 *
 * The boundary belongs to the compiler, not to this module: Source BSPs carry
 * no signature, so a BSP built elsewhere can never be *proven* here. It can
 * only be rebuilt from its VMF with the pinned toolchain and compared byte for
 * byte, which is what proveBspByRebuild() does when those compilers exist.
 * UNKNOWN_NO_RECORD for a foreign BSP is therefore a definitive answer, not a
 * missing feature.
 */
import {existsSync,readFileSync,readdirSync} from "node:fs";
import {join,relative} from "node:path";
import {digest,VmfError} from "./vmf-lossless.mjs";
import {inspectNativeBsp} from "./source-native-compile.mjs";
import {SOURCE1_R349_COMPILE_SCHEMA,DEFAULT_COMPILER_DIRECTORY,
 DEFAULT_GAME_DIRECTORY,compilerIdentity,entryById,runCompile} from
 "./source-compile-baseline-r349.mjs";

export const SOURCE1_R351_PROVENANCE_SCHEMA="source1-r351-bsp-provenance-audit-v1";
export const NATIVE_REPORT_SCHEMA="source1-native-three-stage-compile-review-v1";
export const R349_MANIFEST_FILE="reports/source-r349-compile-baselines.json";
export const PROVENANCE_VERDICTS=Object.freeze(["PROVEN_STRONG","PROVEN_MODERATE",
 "PROVEN_WEAK","AMBIGUOUS","RECORD_INCONSISTENT","UNKNOWN_NO_RECORD","NOT_A_SOURCE_BSP"]);

const shaRe=/^[a-f0-9]{64}$/;
const sessionRe=/^[a-f0-9]{32}$/;
const stageNames=Object.freeze(["vbsp","vvis","vrad"]);
const originRank=Object.freeze({"reviewed-build":3,"r349-baseline":2,"native-report":1});
const strengthRank=Object.freeze({STRONG:3,MODERATE:2,WEAK:1,REFUTED:0});
function must(code,message,condition){
 if(!condition)throw new VmfError(code,message);
}
function normalize(path){
 return String(path??"").replaceAll("\\","/");
}
function readJson(file){
 try{return JSON.parse(readFileSync(file,"utf8"));}
 catch{return null;}
}
function stageChainConsistent(stages,expectedSha){
 return Array.isArray(stages)&&stages.length===stageNames.length&&
  stages.every((stage,index)=>stage?.name===stageNames[index])&&
  stages[stageNames.length-1]?.bspSha256===expectedSha;
}
function fileState(root,relativePath,expectedSha){
 const path=normalize(relativePath);
 if(!path)return {state:"MISSING",path:null,sha256:null,verified:false};
 const file=join(root,relativePath);
 if(!existsSync(file))return {state:"MISSING",path,sha256:null,verified:false};
 const actual=digest(readFileSync(file));
 return {state:"PRESENT",path,sha256:actual,
  verified:shaRe.test(expectedSha??"")&&actual===expectedSha};
}
function listReports(root,directory,prefix){
 const folder=join(root,directory);
 if(!existsSync(folder))return [];
 return readdirSync(folder).filter(name=>name.startsWith(prefix)&&name.endsWith(".json")).sort();
}

/** Read every provenance record this repository already tracks.
 *
 * Records are normalized to one shape. Nothing here trusts a report: each
 * record carries `selfConsistent`, the result of checking that its own stages
 * terminate in the BSP SHA the record claims. A record that fails that check is
 * still listed (so an audit can say a claim exists and contradicts itself) but
 * can never support a PROVEN verdict.
 */
export function collectProvenanceRecords({root,reportsDirectory="reports"}={}){
 must("R351_LEDGER_ARGUMENT","A project root is required",typeof root==="string"&&root.length>0);
 const records=[],issues=[];
 const relFile=file=>normalize(relative(root,file));
 const push=record=>{records.push(record);};

 const manifestFile=join(root,reportsDirectory,"source-r349-compile-baselines.json");
 if(existsSync(manifestFile)){
  const manifest=readJson(manifestFile);
  if(manifest?.schema!==SOURCE1_R349_COMPILE_SCHEMA){
   issues.push({code:"R349_MANIFEST_UNREADABLE",file:relFile(manifestFile)});
  }else{
   for(const entry of manifest.entries??[]){
    push({origin:"r349-baseline",id:String(entry.id??""),
     outputBase:String(entry.outputBase??entry.id??""),
     vmf:normalize(entry.vmf),vmfSha256:entry.vmfSha256??null,
     bspSha256:entry.bspSha256??null,
     bspBytes:Number.isInteger(entry.bspBytes)?entry.bspBytes:null,
     toolchainSha256:manifest.toolchain?.toolchainSha256??null,
     status:entry.status??null,sessionId:null,receipt:null,transactionId:null,
     recordFile:relFile(manifestFile),
     selfConsistent:shaRe.test(entry.bspSha256??"")&&
      shaRe.test(entry.vmfSha256??"")&&stageChainConsistent(entry.stages,entry.bspSha256)});
   }
  }
 }

 for(const name of listReports(root,reportsDirectory,"native-build-")){
  const file=join(root,reportsDirectory,name);
  const report=readJson(file);
  if(report?.schema!==NATIVE_REPORT_SCHEMA){
   issues.push({code:"NATIVE_REPORT_UNREADABLE",file:relFile(file)});
   continue;
  }
  const outputBase=report.outputBase??name.replace(/^native-build-/,"").replace(/\.json$/,"");
  const candidate=report.candidateInput??outputBase+".vmf";
  if(!shaRe.test(report.outputSha256??"")||!shaRe.test(report.sourceSha256??"")){
   issues.push({code:"NATIVE_REPORT_INCOMPLETE",file:relFile(file)});
   continue;
  }
  push({origin:"native-report",id:String(outputBase),outputBase:String(outputBase),
   vmf:normalize(join("artifacts",candidate)),vmfSha256:report.sourceSha256,
   bspSha256:report.outputSha256,
   bspBytes:Number.isInteger(report.stages?.at(-1)?.bspBytes)?report.stages.at(-1).bspBytes:null,
   toolchainSha256:null,status:report.status??null,sessionId:null,receipt:null,
   transactionId:null,recordFile:relFile(file),
   selfConsistent:stageChainConsistent(report.stages,report.outputSha256)});
 }

 for(const name of listReports(root,reportsDirectory,"reviewed-build-")){
  const file=join(root,reportsDirectory,name);
  const manifest=readJson(file);
  if(!manifest){
   issues.push({code:"REVIEWED_REPORT_UNREADABLE",file:relFile(file)});
   continue;
  }
  const outputBase=manifest.outputBase??name.replace(/^reviewed-build-/,"").replace(/\.json$/,"");
  const nativeFile=manifest.nativeReport?join(root,reportsDirectory,manifest.nativeReport):null;
  const native=nativeFile&&existsSync(nativeFile)?readJson(nativeFile):null;
  const bspSha=manifest.nativeOutputBspSha256??null;
  if(!shaRe.test(manifest.candidateSha256??"")||!shaRe.test(bspSha??"")){
   issues.push({code:"REVIEWED_REPORT_INCOMPLETE",file:relFile(file)});
   continue;
  }
  push({origin:"reviewed-build",id:String(outputBase),outputBase:String(outputBase),
   vmf:normalize(join("artifacts",manifest.candidateName??outputBase+".vmf")),
   vmfSha256:manifest.candidateSha256,bspSha256:bspSha,bspBytes:null,
   toolchainSha256:null,status:manifest.nativeCompileStatus??null,
   sessionId:manifest.sessionId??null,receipt:manifest.receipt??null,
   transactionId:manifest.transactionId??null,recordFile:relFile(file),
   selfConsistent:shaRe.test(manifest.receipt??"")&&sessionRe.test(manifest.sessionId??"")&&
    Boolean(native)&&native.outputSha256===bspSha&&
    native.sourceSha256===manifest.candidateSha256});
 }

 return {schema:SOURCE1_R351_PROVENANCE_SCHEMA,
  records:records.sort((a,b)=>(originRank[b.origin]??0)-(originRank[a.origin]??0)||
   a.id.localeCompare(b.id)),
  issues,counts:{records:records.length,
   byOrigin:records.reduce((counts,record)=>{
    counts[record.origin]=(counts[record.origin]??0)+1;return counts;},{})}};
}

function toolchainStateOf(record,installed){
 if(!record.toolchainSha256)return "UNKNOWN";
 if(!installed?.available||!shaRe.test(installed?.toolchainSha256??""))return "UNVERIFIABLE";
 return installed.toolchainSha256===record.toolchainSha256?"MATCH":"DRIFT";
}

function enrichRecord(root,record,installed){
 const vmf=fileState(root,record.vmf,record.vmfSha256);
 const toolchainState=toolchainStateOf(record,installed);
 const reasons=[];
 if(!record.selfConsistent)reasons.push("RECORD_CONTRADICTS_ITSELF");
 if(vmf.state==="PRESENT"&&!vmf.verified)reasons.push("VMF_BYTES_CHANGED");
 if(toolchainState==="DRIFT")reasons.push("TOOLCHAIN_DRIFT");
 const strength=!record.selfConsistent?"REFUTED":
  record.toolchainSha256&&toolchainState==="MATCH"&&vmf.verified&&
   record.status==="NATIVE_COMPILE_GATES_PASS"?"STRONG":
  (record.toolchainSha256||vmf.verified)?"MODERATE":"WEAK";
 return {...record,vmfState:vmf.state,vmfPath:vmf.path,vmfVerified:vmf.verified,
  toolchainState,strength,reasons};
}

/** Audit one BSP's bytes against the recorded ledger.
 *
 * `bytes` or `bspPath` names the file to audit; `records` may supply a ledger
 * collected once. `installedToolchain` defaults to the compiler identity on
 * this machine when it exists: a pinned record whose compiler identity differs
 * is reported as DRIFT but still explains the recorded bytes, because the bytes
 * are what the record claims and the installed compiler cannot change them.
 */
export function auditBspProvenance({root,bytes,bspPath,records=null,
 installedToolchain=null}={}){
 const data=bytes??(bspPath?readFileSync(bspPath):null);
 must("R351_AUDIT_ARGUMENT","An audited BSP path or its bytes are required",
  Boolean(data)&&typeof root==="string");
 const base={schema:SOURCE1_R351_PROVENANCE_SCHEMA,bytes:data.length,
  sha256:digest(data)};
 let info=null;
 try{
  info=inspectNativeBsp(data);
 }catch(error){
  if(!(error instanceof VmfError))throw error;
  return {...base,verdict:"NOT_A_SOURCE_BSP",proven:false,ok:false,strength:null,
   bsp:null,records:[],bestRecord:null,toolchain:null,
   notes:[error.code+": "+error.message]};
 }
 const ledger=records??collectProvenanceRecords({root}).records;
 const installed=installedToolchain??compilerIdentity({});
 const matches=ledger.filter(record=>record.bspSha256===base.sha256&&
  (!record.bspBytes||record.bspBytes===base.bytes));
 const enriched=matches.map(record=>enrichRecord(root,record,installed));
 // A contradictory claim is bad data, not a licence to discard a good record:
 // it only decides the verdict when nothing consistent is left to speak for
 // these bytes.
 const consistent=enriched.filter(record=>record.selfConsistent);
 const distinctVmfs=new Set(consistent.map(record=>record.vmfSha256));

 let verdict,proven=false,strength=null,bestRecord=null;
 if(!enriched.length){
  verdict="UNKNOWN_NO_RECORD";
 }else if(!consistent.length){
  verdict="RECORD_INCONSISTENT";
 }else if(distinctVmfs.size>1){
  verdict="AMBIGUOUS";
 }else{
  bestRecord=[...consistent].sort((a,b)=>
   (strengthRank[b.strength]??0)-(strengthRank[a.strength]??0)||
   (originRank[b.origin]??0)-(originRank[a.origin]??0))[0];
  strength=bestRecord.strength;
  verdict="PROVEN_"+strength;
  proven=true;
 }
 const notes=[];
 if(verdict==="UNKNOWN_NO_RECORD")
  notes.push("no tracked record claims these bytes; a Source BSP carries no "+
   "compiler signature, so an out-of-tree build stays unprovable here");
 if(strength==="WEAK")
 notes.push("bytes are claimed by a report, but neither the VMF bytes nor the "+
   "compiler identity can be checked from this clone");
 if(bestRecord?.vmfState==="MISSING")
  notes.push("the recorded VMF is not present in this clone; only the report "+
   "claims the input bytes");
 return {...base,verdict,proven,strength,bestRecord,records:enriched,
  ok:verdict==="PROVEN_STRONG"&&bestRecord?.toolchainState!=="DRIFT",
  bsp:{version:info.version,lumps:info.lumps,bytes:info.bytes},
  toolchain:installed??null,notes};
}

/** Rebuild the recorded VMF and compare the compiler output to a BSP's bytes.
 *
 * This is the only route to provenance for a BSP the ledger does not claim.
 * It needs the pinned vbsp/vvis/vrad; when the installed identity differs from
 * the record there is no point compiling, because a different toolchain is not
 * the chain the record describes.
 */
export function proveBspByRebuild({root,entryId,bytes,bspPath,workRoot,
 compilerDirectory=DEFAULT_COMPILER_DIRECTORY,gameDirectory=DEFAULT_GAME_DIRECTORY,
 launch=null,log=()=>{}}={}){
 must("R351_REBUILD_ARGUMENT","entryId plus the audited BSP bytes are required",
  typeof entryId==="string"&&entryId.length>0&&Boolean(bytes??bspPath));
 const entry=entryById(entryId);
 const data=bytes??readFileSync(bspPath);
 const ledger=collectProvenanceRecords({root}).records;
 const record=ledger.find(item=>item.origin==="r349-baseline"&&item.id===entryId)??null;
 const identity=compilerIdentity({compilerDirectory});
 must("R351_TOOLCHAIN_MISSING",
  "Rebuild proof needs vbsp/vvis/vrad under "+compilerDirectory,identity.available);
 const toolchainState=record?toolchainStateOf(record,identity):"UNKNOWN";
 const actualSha256=digest(data);
 if(toolchainState==="DRIFT")
  return {schema:SOURCE1_R351_PROVENANCE_SCHEMA,entryId,verdict:"TOOLCHAIN_DRIFT",
   actualSha256,recordedSha256:record?.bspSha256??null,rebuiltSha256:null,
   toolchain:identity,record,note:"installed compilers are not the recorded chain"};
 const built=runCompile({entry,root,workRoot:workRoot??join(root,"tmp","r351-provenance"),
  run:1,compilerDirectory,gameDirectory,launch});
 const rebuiltSha256=built.bspSha256;
 log("R351_REBUILD "+entryId+" actual="+actualSha256.slice(0,16)+
  " rebuilt="+String(rebuiltSha256).slice(0,16)+" recorded="+
  String(record?.bspSha256).slice(0,16));
 const verdict=rebuiltSha256!==actualSha256?"REBUILD_MISMATCH":
  record?.bspSha256&&rebuiltSha256!==record.bspSha256?"RECORD_DRIFT":"REBUILD_MATCH";
 return {schema:SOURCE1_R351_PROVENANCE_SCHEMA,entryId,verdict,actualSha256,
  recordedSha256:record?.bspSha256??null,rebuiltSha256,rebuiltBytes:built.bsp.length,
  toolchain:identity,toolchainState,stageArgs:built.stageArgs,
  compileStatus:built.receipt?.status??null,record};
}

/** The CLI writes this shape; keeping it here makes the JSON a documented API
 * instead of an accident of the command line. */
export function provenanceReport({ledger,audit,rebuild=null}={}){
 return {schema:SOURCE1_R351_PROVENANCE_SCHEMA,
  generatedAt:new Date().toISOString(),
  ledger:ledger?{counts:ledger.counts,issues:ledger.issues}:null,
  audit:audit??null,rebuild:rebuild??null};
}
