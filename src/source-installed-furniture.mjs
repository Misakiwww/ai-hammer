import {existsSync,lstatSync,openSync,readSync,closeSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {VmfError} from "./vmf-lossless.mjs";
import {indexValveVpkDirectory} from "./source-vpk-asset-audit.mjs";
import {resolveGameSubpath} from "./steam-paths.mjs";

const sources=Object.freeze({
 gmod:{dir:resolveGameSubpath("GarrysMod","garrysmod"),base:"garrysmod",
        version:48,mount:"GAME_NATIVE"},
 css:{dir:resolveGameSubpath("Counter-Strike Source","cstrike"),base:"cstrike_pak",
      version:44,mount:"CSS_EXTERNAL_MOUNT_REQUIRED"}
});
const models=Object.freeze({
 "models/props/cs_office/sofa.mdl":{role:"sofa",source:"css"},
 "models/props/cs_office/table_coffee.mdl":{role:"table",source:"css"},
 "models/nova/chair_wood01.mdl":{role:"chair",source:"gmod"},
 "models/nova/chair_plastic01.mdl":{role:"chair",source:"gmod"}
});
const pathSafe=/^models\/[a-z0-9_/-]+\.mdl$/;
function component(src,path){
 const rel=path.slice(0,-4);
 const ref=src.dir+"/"+src.base+"_dir.vpk";
 const entries=[".mdl",".vvd",".dx90.vtx",".phy"];
 const result={};
 // One directory traversal per model, not per file.
 const matches=indexValveVpkDirectory(ref,{wanted:entries.map(ext=>rel+ext)});
 for(const suffix of entries){
  const entry=matches.found.find(x=>x.path===rel+suffix);
  if(!entry||entry.entryLength<48||entry.entryLength>16*1024*1024||
    entry.preloadBytes!==0||entry.archiveIndex===0x7fff||entry.archiveIndex>255)
   throw new VmfError("MODEL_COMPONENT_MISSING","Verified original game archive asset component missing: "+suffix);
  const filename=src.dir+"/"+src.base+"_"+String(entry.archiveIndex).padStart(3,"0")+".vpk";
  if(!existsSync(filename))throw new VmfError("MODEL_ARCHIVE_MISSING","A required original Steam archive is missing");
  const st=lstatSync(filename);
  if(!st.isFile()||st.isSymbolicLink()||
    entry.offset>st.size||entry.entryLength>st.size-entry.offset)
   throw new VmfError("MODEL_ARCHIVE_BOUNDS","Untrusted original VPK archive entry");
  const buf=Buffer.alloc(Math.min(entry.entryLength,176));
  const fd=openSync(filename,"r");
  try{
   if(readSync(fd,buf,0,buf.length,entry.offset)!==buf.length)
    throw new VmfError("MODEL_ARCHIVE_SHORT_READ","Failed to read Source component header");
  }finally{closeSync(fd);}
  result[suffix]={buffer:buf,entry,archiveFilename:src.base+"_"+
    String(entry.archiveIndex).padStart(3,"0")+".vpk"};
 }
 return result;
}
function mounting(source){
 if(source!=="css")return {source:"GARRYS_MOD_NATIVE_VPK",
  cssMountConfigured:false,actualRuntimeMountNotTested:true};
 const file=sources.gmod.dir+"/cfg/mount.cfg";
 let configured=false,commentedExample=false;
 if(existsSync(file)){
  const stat=lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink())
   throw new VmfError("MODEL_CSS_MOUNT_REDIRECT","Cannot trust redirected mount config");
  const text=readFileSync(file,"utf8");
  for(const line of text.split(/\r?\n/)){
   const clean=line.trim();
   if(/^\/\//.test(clean)){
    if(/"cstrike"/i.test(clean))commentedExample=true;
    continue;
   }
   if(/^"cstrike"\s*"[^"\r\n]{1,250}"\s*(?:\/\/.*)?$/i.test(clean))
    configured=true;
  }
 }
 // Commented sample line is NOT an active config; automatic mount is unknown.
 return {source:"COUNTER_STRIKE_SOURCE_EXTERNAL_VPK",
  cssMountConfigured:configured,commentedExamplePresent:commentedExample,
  automaticGameMountStatus:"UNVERIFIED",actualRuntimeMountNotTested:true};
}
/** Strictly fixed installed-GMod/CSS models, read only header bytes; never * claim that matched headers validate meshes, materials or full PHY solids.
 */
export function verifyInstalledFurnitureModel(modelPath,{expectedRole=null}={}){
 if(typeof modelPath!=="string"||!pathSafe.test(modelPath)||modelPath.includes("..")||
  !Object.hasOwn(models,modelPath))
  throw new VmfError("FURNITURE_ASSET_NOT_ALLOWED","Use an explicitly reviewed game furniture model path");
 const model=models[modelPath];
 if(expectedRole!==null&&expectedRole!==model.role)
  throw new VmfError("FURNITURE_ASSET_ROLE","Model category does not match furniture role");
 const src=sources[model.source],parts=component(src,modelPath);
 const mdl=parts[".mdl"].buffer,vvd=parts[".vvd"].buffer,
   vtx=parts[".dx90.vtx"].buffer,phy=parts[".phy"].buffer;
 const checksum=mdl.readUInt32LE(8);
 if(mdl.toString("ascii",0,4)!=="IDST"||mdl.readInt32LE(4)!==src.version||
   mdl.readInt32LE(76)!==parts[".mdl"].entry.entryLength)
  throw new VmfError("FURNITURE_MDL_HEADER","Unexpected real Source studio MDL");
 if(vvd.toString("ascii",0,4)!=="IDSV"||vvd.readInt32LE(4)!==4||
   vtx.readInt32LE(0)!==7||phy.readInt32LE(0)!==16||
   phy.readInt32LE(8)<1||phy.readInt32LE(8)>16)
  throw new VmfError("FURNITURE_COMPONENT_HEADER","Unexpected real Source VTX/VVD/PHY version");
 if([vvd.readUInt32LE(8),vtx.readUInt32LE(16),phy.readUInt32LE(12)]
    .some(c=>c!==checksum))
  throw new VmfError("FURNITURE_CHECKSUM","Actual installed model and sidecars do not agree");
 const min=[0,1,2].map(i=>mdl.readFloatLE(104+4*i)),
  max=[0,1,2].map(i=>mdl.readFloatLE(116+4*i));
 if(min.some((x,i)=>!Number.isFinite(x)||!Number.isFinite(max[i])||
    x<-512||max[i]>512||max[i]-x<1||max[i]-x>256))
  throw new VmfError("FURNITURE_INVALID_HULL","Untrusted MDL studiohull bounds");
 const mount=mounting(model.source);
 return {schema:"source1-installed-furniture-headers-r50",modelPath,
  furnitureRole:model.role,gameSource:model.source,
  installedArchiveRoot:src.dir,mount,
  mdlVersion:src.version,
  actualSourceHull:{min,max},
  componentChecksumsMatch:true,phyHeaderChecked:true,
  archiveEntries:Object.fromEntries(Object.entries(parts).map(([key,value])=>
    [key,{archive:value.archiveFilename,archiveIndex:value.entry.archiveIndex,
     offset:value.entry.offset,bytes:value.entry.entryLength}])),
  fileHeadersOnly:true,fullModelMeshUnverified:true,fullPhyCollisionUnverified:true,
  actualGameRuntimeMountUnverified:true,visualAcceptance:false};
}
export const vettedReplacementRoles=Object.freeze({
 res_sofa:"sofa",res_table:"table",res_chair:"chair"
});
export const preferredAssetForRole=Object.freeze({
 sofa:"models/props/cs_office/sofa.mdl",
 table:"models/props/cs_office/table_coffee.mdl",
 chair:"models/nova/chair_wood01.mdl"
});
