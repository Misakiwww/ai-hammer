import {existsSync,lstatSync,realpathSync,readFileSync,statSync} from "node:fs";
import {resolve,join,dirname,basename} from "node:path";
import {digest,parseVmf,VmfError} from "./vmf-lossless.mjs";
import {indexValveVpkDirectory} from "./source-vpk-asset-audit.mjs";
import {locateAssetInValveVpk} from "./source-vpk-model.mjs";
import {resolveGameSubpath} from "./steam-paths.mjs";

const archives=Object.freeze([
 {id:"gmod-stock",index:resolveGameSubpath("GarrysMod","garrysmod","garrysmod_dir.vpk")},
 {id:"css-stock",index:resolveGameSubpath("Counter-Strike Source","cstrike","cstrike_pak_dir.vpk")}
]);
const pathPattern=/^[a-z0-9_./-]{1,180}$/;
const sha=/^[a-f0-9]{64}$/;
const key=(node,name)=>node.children?.filter(x=>x.kind==="pair"&&x.key.toLowerCase()===name).map(x=>x.value)??[];
const fail=(code,reason)=>{throw new VmfError("R212_"+code,reason)};
function normalized(text,kind){
 if(typeof text!=="string"||text.length>180)return {status:"invalid",raw:String(text).slice(0,180)};
 const v=text.replaceAll("\\","/").toLowerCase().trim();
 if(!pathPattern.test(v)||v.includes("..")||v.startsWith("/")||v.includes("//")||
    v.includes("/./")||v.startsWith("./")||v.includes(":"))
  return {status:"invalid",raw:text};
 if(kind==="model"&&(!v.startsWith("models/")||!v.endsWith(".mdl")))
  return {status:"invalid",raw:text};
 if(kind==="material"&&(!v.includes("/")||v.endsWith(".vmt")))
  return {status:"invalid",raw:text};
 return {status:"valid",path:v};
}
/** Exact dependency references from the current Source VMF. No filesystem or
 * claimed in-game mount comes from parsing a model/material string.
 */
export function extractVmfDirectDependenciesR212(bytes,{expectedSourceSha256}={}){
 if(!(bytes instanceof Uint8Array)||!sha.test(expectedSourceSha256??"")||
    digest(bytes)!==expectedSourceSha256)fail("SOURCE_SHA","Exact imported or persisted VMF byte identity required");
 const parsed=parseVmf(bytes),refs=new Map(),invalid=[];
 const add=(kind,raw,where,optional=false)=>{
  const value=normalized(raw,kind==="model"?"model":"material");
  if(value.status!=="valid"){invalid.push({kind,where,raw:value.raw});return;}
  const path=kind==="model"?value.path:
    "materials/"+value.path+".vmt";
  const ref=refs.get(path)??{path,kind,optional,referencedBy:[]};
  if(ref.kind!==kind)fail("COLLISION","Conflicting Source resource kinds for one exact path");
  ref.optional&&=optional;
  if(ref.referencedBy.length<80)ref.referencedBy.push(where);
  refs.set(path,ref);
 };
 const walk=(node,parent="root")=>{
  if(node.kind==="block"){
   if(node.name==="side"){
    const id=key(node,"id")[0]??"unknown";
    for(const value of key(node,"material"))add("material",value,"side:"+id);
   }else if(node.name==="entity"){
    const id=key(node,"id")[0]??"unknown",classname=key(node,"classname")[0]??"unknown";
    for(const value of key(node,"model"))if(value.toLowerCase().endsWith(".mdl")||
      value.toLowerCase().startsWith("models/"))
      add("model",value,"entity:"+id+":"+classname);
    if(classname==="infodecal")for(const value of key(node,"texture"))
      add("material",value,"decal:"+id);
   }
  }
  for(const child of node.children??[])walk(child,node.name??parent);
 };
 for(const node of parsed.nodes)walk(node);
 const raw=[...refs.values()].sort((a,b)=>a.path.localeCompare(b.path));
 const dependent=[];
 for(const ref of raw){
  dependent.push(ref);
  if(ref.kind==="model"){
   for(const suffix of [".vvd",".dx90.vtx",".phy"]){
    const suffixPath=ref.path.slice(0,-4)+suffix;
    dependent.push({kind:"model-sidecar",path:suffixPath,
      optional:suffix===".phy",referencedBy:[ref.path]});
   }
  }
 }
 if(dependent.length>160||invalid.length>160)
  fail("DEPENDENCY_BUDGET","Over 160 Source direct/sidecar dependencies");
 return {schema:"source1-direct-asset-dependency-collection-r212",
  sourceSha256:expectedSourceSha256,dependencies:dependent,
  invalidReferences:invalid,
  uniqueMaterialCount:raw.filter(x=>x.kind==="material").length,
  uniqueModelCount:raw.filter(x=>x.kind==="model").length,
  uniqueDirectReferences:raw.length,
  discoveryScope:"VMF side materials, infodecal textures and explicit entity MDL, plus fixed model sidecars",
  skyboxFacesNotInferred:true,mdlInternalMaterialDependenciesNotYetResolved:true};
}
function guardedIndex(path){
 if(!existsSync(path))return false;
 const s=lstatSync(path);
 if(!s.isFile()||s.isSymbolicLink()||
    resolve(realpathSync(path)).toLowerCase()!==resolve(path).toLowerCase()||
    s.size<12||s.size>12*1024*1024)
  fail("ARCHIVE_REDIRECT","Installed Source VPK directory is not a bounded ordinary file");
 return true;
}
function verifiedShard(index,entry){
 const basenameIndex=basename(index);
 const path=entry.archiveIndex===0x7fff?index:
   join(dirname(index),basenameIndex.slice(0,-8)+"_"+String(entry.archiveIndex).padStart(3,"0")+".vpk");
 if(!existsSync(path))return false;
 const stat=lstatSync(path);
 if(!stat.isFile()||stat.isSymbolicLink()||
    resolve(realpathSync(path)).toLowerCase()!==resolve(path).toLowerCase()||
    stat.size>2*1024*1024*1024)
  fail("SHARD_REDIRECT","Installed stock VPK segment is redirected");
 return true;
}
/** Read-only stock VPK proof: index once per installed archive, validate all
 * exact matches with the existing Valve CRC decoder, no user-supplied VPK path.
 */
export function auditSourceAssetDependenciesR212(bytes,{expectedSourceSha256}={}){
 const collection=extractVmfDirectDependenciesR212(bytes,{expectedSourceSha256});
 const requested=collection.dependencies.map(d=>d.path),catalog=archives.map(a=>{
  const available=guardedIndex(a.index);
  if(!available)return {id:a.id,available:false,indexSha256:null,entries:new Map(),treeRecords:0};
  const indexBytes=readFileSync(a.index);
  const entries=new Map();
  for(let i=0;i<requested.length;i+=64){
   const found=indexValveVpkDirectory(a.index,{wanted:requested.slice(i,i+64)});
   for(const entry of found.found)entries.set(entry.path,entry);
  }
  return {id:a.id,index:a.index,available:true,indexSha256:digest(indexBytes),
   entries,treeRecords:indexValveVpkDirectory(a.index,{wanted:[]}).treeRecords};
 });
 const statuses=collection.dependencies.map(ref=>{
  if(ref.kind==="material"&&ref.path.startsWith("materials/tools/"))
   return {...ref,status:"engine_tool_material_not_asserted",stockCandidates:[],
    renderAvailabilityNotVerified:true};
  const stockCandidates=[];
  for(const archive of catalog){
   const entry=archive.entries.get(ref.path);
   if(!entry)continue;
   if(!verifiedShard(archive.index,entry)){
    stockCandidates.push({archiveId:archive.id,status:"vpk_shard_not_available"});
    continue;
   }
   try{
    const asset=locateAssetInValveVpk(archive.index,ref.path);
    if(asset.found&&asset.content&&asset.crc32===entry.crc32){
     stockCandidates.push({archiveId:archive.id,status:"original_vpk_crc_verified",
      assetSha256:digest(asset.content),assetBytes:asset.content.length,
      vpkCrc32:asset.crc32});
    }else stockCandidates.push({archiveId:archive.id,status:"vpk_index_only"});
   }catch(error){
    stockCandidates.push({archiveId:archive.id,status:"vpk_index_only",
     issueCode:error instanceof VmfError?error.code:"R212_VPK_IO"});
   }
  }
  return {...ref,stockCandidates,
   status:stockCandidates.some(c=>c.status==="original_vpk_crc_verified")?
    "original_vpk_crc_verified":
    stockCandidates.length?"vpk_index_only":"not_indexed_in_checked_vpks",
   renderAvailabilityNotVerified:true};
 });
 const available=catalog.filter(c=>c.available).length;
 return {schema:"source1-imported-source-direct-asset-proof-r212",
  sourceSha256:expectedSourceSha256,
  summary:{directReferences:collection.uniqueDirectReferences,
   uniqueWorldAndDecalMaterials:collection.uniqueMaterialCount,
   uniqueSourceModels:collection.uniqueModelCount,
   checkedArchiveCount:available,
   crcVerified:statuses.filter(x=>x.status==="original_vpk_crc_verified").length,
   indexOnly:statuses.filter(x=>x.status==="vpk_index_only").length,
   notIndexedInCheckedArchives:statuses.filter(x=>x.status==="not_indexed_in_checked_vpks").length,
   engineToolMaterials:statuses.filter(x=>x.status==="engine_tool_material_not_asserted").length,
   invalidSourceReferences:collection.invalidReferences.length},
  archives:catalog.map(c=>({id:c.id,available:c.available,
   indexSha256:c.indexSha256,treeRecords:c.treeRecords,
   selectedStockArchiveOnly:true})),
  dependencies:statuses,invalidReferences:collection.invalidReferences,
  inspectedLooseAddons:false,inspectedWorkshopGma:false,
  runtimeMountConfirmed:false,sourceShaderValidated:false,
  mdlInternalMaterialAndVmtBaseTextureNotResolved:true,
  gameRuntimeVerified:false,automaticPublishAllowed:false};
}
