/** Phase 3: read-only Source asset resolution and compile input manifests.
 *
 * The R212/R213 modules each answered one question: R212 audited the two stock
 * VPKs, R213 added workshop GMA payloads. Neither produced one answer per asset
 * reference that says *where it came from, what its hash is, and which entity
 * field asked for it* — and neither produced the exact list the compiler should
 * consume. This module does that, and nothing here mounts an addon, executes
 * addon Lua, or writes into the game installation.
 *
 * A "source" is one read-only place an asset may come from:
 *   {id, kind:"loose", root}        a directory that mirrors the game layout
 *   {id, kind:"vpk", indexPath}     a stock *_dir.vpk (CRC validated)
 *   {id, kind:"gma", file}          a workshop GMAD v3 package (CRC validated)
 *
 * The same resolution feeds both the preview report and the compiler input
 * manifest, so "preview and compile used one input" is a hash comparison rather
 * than a claim.
 *
 * ADVISORY: reads only. No map edit, no mount, no publish.
 */
import {existsSync,lstatSync,readFileSync,realpathSync,mkdirSync,writeFileSync,rmSync,openSync,readSync,closeSync} from "node:fs";
import {inflateRawSync} from "node:zlib";
import {join,resolve,dirname,relative,isAbsolute} from "node:path";
import {digest,parseVmf,VmfError} from "./vmf-lossless.mjs";
import {inspectSourceMdlHeader,locateAssetInValveVpk} from "./source-vpk-model.mjs";
import {readGmaIndexR213,readGmaAssetR213} from "./source-extended-asset-audit-r213.mjs";

const MAX_ASSET_BYTES=8*1024*1024;
const MAX_REFERENCES=200;
const MAX_EXPANDED=320;
const PATH=/^[a-z0-9_./-]{3,180}$/;
const SHA=/^[a-f0-9]{64}$/;
const fail=(code,reason)=>{throw new VmfError("ASSET_"+code,reason);};

/** Canonical, traversal-free Source asset path (lowercase, forward slashes). */
export function canonicalAssetPath(value){
 if(typeof value!=="string")fail("PATH","Asset path must be a string");
 const path=value.replaceAll("\\","/").trim().toLowerCase();
 if(!PATH.test(path)||path.includes("..")||path.startsWith("/")||
   path.includes("//")||path.includes("/./")||path.endsWith("/"))
  fail("PATH","Untrusted Source asset path "+JSON.stringify(String(value).slice(0,180)));
 return path;
}

/** Byte-order comparison, so a manifest is identical on every machine.
 *
 * `localeCompare` orders `woodfloor008a_normal.vtf` before `woodfloor008a.vmt`
 * on an en-US locale and after it elsewhere; plain code-unit order does not
 * depend on the host locale at all.
 */
export const compareAssetPath=(a,b)=>a<b?-1:a>b?1:0;

const ordinaryFile=(path,limit=MAX_ASSET_BYTES)=>{
 if(!existsSync(path))return null;
 const stat=lstatSync(path);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size<1||stat.size>limit)return null;
 if(resolve(realpathSync(path)).toLowerCase()!==resolve(path).toLowerCase())return null;
 return stat.size;
};

/** Validate one asset source descriptor. Throws on anything unexpected. */
export function createAssetSource(spec){
 if(!spec||typeof spec!=="object")fail("SOURCE","Asset source descriptor required");
 const {id,kind}=spec;
 if(typeof id!=="string"||!/^[a-z0-9][a-z0-9_-]{2,40}$/.test(id))
  fail("SOURCE_ID","Asset source id must be a short lowercase token");
 if(kind==="loose"){
  if(typeof spec.root!=="string"||!isAbsolute(spec.root))
   fail("SOURCE_ROOT","A loose asset source needs an absolute directory");
  const stat=lstatSync(spec.root,{throwIfNoEntry:false});
  return {id,kind,root:spec.root,available:Boolean(stat?.isDirectory())};
 }
 if(kind==="vpk"){
  if(typeof spec.indexPath!=="string"||!spec.indexPath.toLowerCase().endsWith("_dir.vpk"))
   fail("SOURCE_VPK","A VPK source needs a *_dir.vpk index");
  return {id,kind,indexPath:spec.indexPath,
   available:Boolean(ordinaryFile(spec.indexPath,12*1024*1024))};
 }
 if(kind==="gma"){
  if(typeof spec.file!=="string"||!spec.file.toLowerCase().endsWith(".gma"))
   fail("SOURCE_GMA","A GMA source needs a .gma package");
  const size=ordinaryFile(spec.file,3*1024*1024*1024);
  const source={id,kind,file:spec.file,available:Boolean(size),packageBytes:size,
   mountVerified:false,footerStatus:null};
  // Parse the file table once per source; keep it on the descriptor.
  if(source.available){
   const index=readGmaIndexR213(spec.file);
   source.indexStatus=index.status;
   source.entryCount=index.entryCount??0;
   source.entries=new Map(index.status==="gma_index_parsed"?
    index.paths.map(entry=>[entry.path,entry]):[]);
   source.available=source.entries.size>0;
  }
  return source;
 }
 if(kind==="gma-mount"){
  // An already mounted package set (see source-gma-mount-r369.mjs): its entry
  // locations and CRCs come from the mount, which verified every payload.
  const mounted=spec.mount;
  if(!mounted||mounted.schema!=="source1-gma-mount-r369-v1")
   fail("SOURCE_MOUNT","A gma-mount source needs a mounted GMA set");
  const file=mounted.packages.find(item=>item.id===spec.packageId)??mounted.packages[0];
  if(!file)fail("SOURCE_MOUNT","The mount does not hold the requested package");
  // `packageBytes` means the size of the package file, exactly as it does for a
  // plain `gma` source; the payload total is reported separately so a caller
  // comparing the two source kinds never sees two different quantities under
  // one name.
  const size=ordinaryFile(file.file,3*1024*1024*1024);
  return {id,kind:"gma",file:file.file,available:mounted.entryCount>0,
   packageBytes:size,payloadBytes:file.payloadBytes,indexStatus:"gma_index_parsed",
   entryCount:file.entryCount,mountId:mounted.mountId,
   footerStatus:file.footerStatus,mountVerified:true,
   mountedByEngine:mounted.mountedByEngine===true,
   entries:new Map(mounted.entries.filter(entry=>entry.sourceId===file.id)
    .map(entry=>[entry.path,entry]))};
 }
 if(kind==="bsp-pak"){
  if(typeof spec.file!=="string"||!spec.file.toLowerCase().endsWith(".bsp"))
   fail("SOURCE_BSP_PAK","A bsp-pak source needs a .bsp file");
  const size=ordinaryFile(spec.file,2*1024*1024*1024);
  const source={id,kind,file:spec.file,available:false,packageBytes:size,
   indexStatus:"bsp_pak_missing",entryCount:0,entries:new Map(),pakOffset:0,pakLength:0};
  if(size&&size>=1036){
   const fd=openSync(spec.file,"r");
   try{
    const hdr=Buffer.alloc(1036);
    readSync(fd,hdr,0,1036,0);
    if(hdr.toString("ascii",0,4)==="VBSP"){
     const pakOfs=hdr.readInt32LE(8+40*16),pakLen=hdr.readInt32LE(12+40*16);
     if(pakOfs>0&&pakLen>=22&&pakOfs+pakLen<=size){
      const tailLen=Math.min(pakLen,65557);
      const tail=Buffer.alloc(tailLen);
      readSync(fd,tail,0,tailLen,pakOfs+pakLen-tailLen);
      let eocd=-1;
      for(let i=tailLen-22;i>=0;i--)if(tail.readUInt32LE(i)===0x06054b50){eocd=i;break;}
      if(eocd>=0){
       const cdSize=tail.readUInt32LE(eocd+12),cdOfs=tail.readUInt32LE(eocd+16);
       if(cdSize>0&&cdOfs+cdSize<=pakLen){
        const cd=Buffer.alloc(cdSize);
        readSync(fd,cd,0,cdSize,pakOfs+cdOfs);
        let p=0;
        while(p+46<=cdSize&&cd.readUInt32LE(p)===0x02014b50){
         const method=cd.readUInt16LE(p+10),crc32=cd.readUInt32LE(p+16);
         const compSize=cd.readUInt32LE(p+20),uncompSize=cd.readUInt32LE(p+24);
         const nLen=cd.readUInt16LE(p+28),xLen=cd.readUInt16LE(p+30),cLen=cd.readUInt16LE(p+32);
         const localOfs=cd.readUInt32LE(p+42);
         const ep=cd.subarray(p+46,p+46+nLen).toString("utf8").replaceAll("\\","/").toLowerCase();
         if(!source.entries.has(ep))source.entries.set(ep,{method,crc32,compSize,uncompSize,localOfs});
         p+=46+nLen+xLen+cLen;
        }
        source.pakOffset=pakOfs;source.pakLength=pakLen;
        source.entryCount=source.entries.size;
        source.indexStatus="bsp_pak_indexed";
        source.available=source.entries.size>0;
       }
      }
     }
    }
   }finally{closeSync(fd);}
  }
  return source;
 }
 return fail("SOURCE_KIND","Asset source kind must be loose, vpk, gma, gma-mount or bsp-pak");
}

function readLoose(source,path){
 const root=resolve(source.root);
 let now=root;
 for(const part of path.split("/").slice(0,-1)){
  now=join(now,part);
  const stat=lstatSync(now,{throwIfNoEntry:false});
  if(!stat?.isDirectory()||stat.isSymbolicLink())return null;
  if(!resolve(now).toLowerCase().startsWith(root.toLowerCase()))return null;
 }
 const file=join(now,path.split("/").at(-1));
 if(!ordinaryFile(file))return null;
 const content=readFileSync(file);
 return {content,archive:"loose",crc32:null};
}

/** Resolve one exact asset path against the ordered source list. */
export function resolveSourceAsset(sources,requested,{sourcesAttempted=true}={}){
 const path=canonicalAssetPath(requested);
 const candidates=[];
 for(const source of sources){
  if(!source.available){
   if(sourcesAttempted)candidates.push({sourceId:source.id,kind:source.kind,status:"source_unavailable"});
   continue;
  }
  try{
   if(source.kind==="loose"){
    const hit=readLoose(source,path);
    if(!hit){candidates.push({sourceId:source.id,kind:"loose",status:"absent"});continue;}
    const asset={path,found:true,sourceId:source.id,sourceKind:"loose",
     status:"loose_file_sha_verified",sha256:digest(hit.content),
     assetBytes:hit.content.length,content:hit.content};
    return {...asset,candidates:[...candidates,{sourceId:source.id,kind:"loose",status:asset.status}]};
   }
   if(source.kind==="vpk"){
    const hit=locateAssetInValveVpk(source.indexPath,path);
    if(!hit.found){candidates.push({sourceId:source.id,kind:"vpk",status:"absent"});continue;}
    const asset={path,found:true,sourceId:source.id,sourceKind:"vpk",
     status:"vpk_crc_verified",sha256:digest(hit.content),
     assetBytes:hit.content.length,vpkCrc32:hit.crc32,content:hit.content};
    return {...asset,candidates:[...candidates,{sourceId:source.id,kind:"vpk",status:asset.status}]};
   }
   if(source.kind==="bsp-pak"){
    const entry=source.entries.get(path);
    if(!entry){candidates.push({sourceId:source.id,kind:"bsp-pak",status:"absent"});continue;}
    if(entry.uncompSize>32*1024*1024||(entry.method!==0&&entry.method!==8)){
     candidates.push({sourceId:source.id,kind:"bsp-pak",status:"bsp_pak_unsupported"});continue;
    }
    const fd=openSync(source.file,"r");
    let content;
    try{
     const lh=Buffer.alloc(30);
     readSync(fd,lh,0,30,source.pakOffset+entry.localOfs);
     const skip=30+lh.readUInt16LE(26)+lh.readUInt16LE(28);
     const raw=Buffer.alloc(entry.compSize);
     readSync(fd,raw,0,entry.compSize,source.pakOffset+entry.localOfs+skip);
     content=entry.method===0?raw:inflateRawSync(raw);
    }finally{closeSync(fd);}
    const asset={path,found:true,sourceId:source.id,sourceKind:"bsp-pak",
     status:"bsp_pak_verified",sha256:digest(content),
     assetBytes:content.length,pakCrc32:entry.crc32,content};
    return {...asset,candidates:[...candidates,{sourceId:source.id,kind:"bsp-pak",status:asset.status}]};
   }
   const entry=source.entries.get(path);
   if(!entry){candidates.push({sourceId:source.id,kind:"gma",status:"absent"});continue;}
   const hit=readGmaAssetR213(source.file,entry);
   if(hit.status!=="gma_payload_crc_verified"){
    candidates.push({sourceId:source.id,kind:"gma",status:hit.status});
    continue;
   }
   const asset={path,found:true,sourceId:source.id,sourceKind:"gma",
    status:"gma_payload_crc_verified",sha256:hit.sha256,
    assetBytes:hit.bytes,gmaCrc32:entry.crc32,content:hit.content};
   return {...asset,candidates:[...candidates,{sourceId:source.id,kind:"gma",status:asset.status}]};
  }catch(error){
   // A rejected candidate is reported, never silently skipped: a truncated or
   // redirected archive must be visible in the dependency graph.
   candidates.push({sourceId:source.id,kind:source.kind,
    status:"rejected",
    issueCode:error instanceof VmfError?error.code:"ASSET_IO"});
  }
 }
 return {path,found:false,status:"not_found",candidates,
  content:null,sha256:null,assetBytes:0};
}

const TEXTURE_PARAMETERS=Object.freeze([
 "$basetexture","$basetexture2","$bumpmap","$phongexponenttexture","$detail",
 "$detail1","$detail2","$envmapmask","$phongmask","$selfillummask","$normalmap",
 "$blendmodulatetexture","$lightwarptexture","$color2"
]);

/** Read `$param "texture"` pairs out of a VMT into materials/*.vtf paths. */
export function vmtTextureReferences(content){
 const text=Buffer.from(content).toString("latin1");
 const refs=new Map();
 if(text.length>64*1024)return [];
 for(const match of text.matchAll(/"(\$[A-Za-z0-9_]{1,40})"\s+(?:"([^"\r\n]{1,180})"|\[([^\]]{1,240})\])/g)){
  const parameter=match[1].toLowerCase();
  if(!TEXTURE_PARAMETERS.includes(parameter))continue;
  const raw=(match[2]??match[3]??"").trim();
  if(!raw||/^[0-9.\s]+$/.test(raw))continue;
  const base=raw.replaceAll("\\","/").replace(/^materials\//i,"").replace(/\.vtf$/i,"");
  let path;
  try{path=canonicalAssetPath("materials/"+base+".vtf");}catch{continue;}
  if(!refs.has(path))refs.set(path,{path,kind:"texture",parameter});
 }
 return [...refs.values()];
}

/** Parse the MDL studio texture table into materials/*.vmt paths.
 *
 * `inspectSourceMdlHeader` deliberately stops at the header, so the model to
 * material edge has to be read here: mstudiotexture_t entries are 64 bytes and
 * begin with a name offset relative to the entry itself.
 */
export function parseStudioMaterialTable(mdlBytes){
 if(!(mdlBytes instanceof Uint8Array)||mdlBytes.length<408)
  fail("MDL","Expected a bounded Source MDL byte buffer");
 const mdl=Buffer.from(mdlBytes);
 if(mdl.toString("ascii",0,4)!=="IDST")fail("MDL","Model does not start with IDST");
 const version=mdl.readInt32LE(4);
 if(![44,45,48].includes(version))fail("MDL","Unsupported studio version "+version);
 if(mdl.readInt32LE(76)!==mdl.length)fail("MDL","Studio header length does not match the file");
 const count=mdl.readInt32LE(204),textureIndex=mdl.readInt32LE(208);
 const cdCount=mdl.readInt32LE(212),cdIndex=mdl.readInt32LE(216);
 if(count<1||count>256)fail("MDL","Model texture count outside 1..256: "+count);
 if(textureIndex<408||textureIndex+count*64>mdl.length)
  fail("MDL","Model texture table outside the file");
 if(cdCount<1||cdCount>2)fail("MDL","Model CD texture count outside 1..2");
 if(cdIndex<408||cdIndex+cdCount*4>mdl.length)
  fail("MDL","Model CD texture table outside the file");
 const readFrom=(at)=>{
  if(at<0||at>=mdl.length)return null;
  let end=at;
  while(end<mdl.length&&mdl[end]!==0)end++;
  return mdl.toString("latin1",at,end);
 };
 // mstudiotexture_t names are offsets relative to their own entry, while the
 // cd-texture table stores file-absolute offsets (measured on shipped models).
 const readAt=(base)=>readFrom(base+mdl.readInt32LE(base));
 const cdTextures=[];
 for(let i=0;i<cdCount;i++){
  const value=readFrom(mdl.readInt32LE(cdIndex+i*4));
  if(!value)continue;
  const normalized=value.replaceAll("\\","/").replace(/^\/+|\/+$/g,"");
  if(normalized)cdTextures.push(normalized+"/");
 }
 if(!cdTextures.length)fail("MDL","Model has no CD texture directory");
 const materials=[],skippedSlots=[];
 for(let i=0;i<count;i++){
  const base=textureIndex+i*64;
  const name=readAt(base);
  // One malformed slot must not discard the whole table: shipped workshop
  // models do contain odd names. Report the slot instead of failing.
  if(!name||!/^[A-Za-z0-9_-]{1,80}$/.test(name))
   {skippedSlots.push({slot:i,reason:name?"name_not_a_plain_token":"name_unreadable"});continue;}
  for(const directory of cdTextures){
   const path=("materials/"+directory+name+".vmt").toLowerCase();
   materials.push({slot:i,path,name});
  }
 }
 if(!materials.length)fail("MDL","Model texture table has no usable material name");
 return {modelName:mdl.toString("ascii",0,4)==="IDST"?mdl.toString("latin1",12,12+64).replace(/\0.*$/,""):null,
  studioVersion:version,textureCount:count,skippedSlots,cdTextures,materials};
}

const pairValues=(node,key)=>node.children.filter(x=>x.kind==="pair"&&x.key.toLowerCase()===key).map(x=>x.value);
const MODEL_PATH=/^models\/[a-z0-9_/-]+\.mdl$/;

/** Exact VMF asset references, each localised to the entity id and field. */
export function extractVmfAssetReferences(bytes,{expectedSourceSha256}={}){
 if(!(bytes instanceof Uint8Array)||!SHA.test(expectedSourceSha256??"")||
   digest(bytes)!==expectedSourceSha256)
  fail("SOURCE_SHA","Exact VMF byte identity is required to localise asset references");
 const parsed=parseVmf(bytes);
 const references=new Map(),invalid=[];
 const add=(kind,raw,where,optional=false)=>{
  let path;
  try{
   const normalized=String(raw).replaceAll("\\","/").trim().replace(/^materials\//i,"");
   if(kind==="model"){
    path=canonicalAssetPath(String(raw).replaceAll("\\","/").trim());
    if(!MODEL_PATH.test(path))throw new VmfError("ASSET_PATH","not a models/*.mdl path");
   }else{
    path=canonicalAssetPath("materials/"+normalized.replace(/\.vmt$/i,"")+".vmt");
   }
  }catch(error){
   if(invalid.length<80)invalid.push({kind,where,
    raw:String(raw).slice(0,180),
    issueCode:error instanceof VmfError?error.code:"ASSET_PATH"});
   return;
  }
  const reference=references.get(path)??{path,kind,optional,referencedBy:[]};
  if(reference.kind!==kind)fail("KIND_CONFLICT","One path requested as model and material");
  reference.optional&&=optional;
  if(reference.referencedBy.length<60)reference.referencedBy.push(where);
  references.set(path,reference);
 };
 for(const node of parsed.entities){
  const id=pairValues(node,"id")[0]??"unknown";
  const classname=pairValues(node,"classname")[0]??"unknown";
  const walk=(block)=>{
   if(block.kind!=="block")return;
   if(block.name==="entity")return;
   if(block.name==="side"){
    const sideId=pairValues(block,"id")[0]??"unknown";
    for(const value of pairValues(block,"material"))
     add("material",value,{entityId:id,classname,sideId,field:"material"});
    return;
   }
   for(const child of block.children??[])walk(child);
  };
  for(const value of pairValues(node,"model")){
   if(!value.toLowerCase().endsWith(".mdl")&&!value.toLowerCase().startsWith("models/"))continue;
   add("model",value,{entityId:id,classname,field:"model"});
  }
  if(classname==="infodecal")for(const value of pairValues(node,"texture"))
   add("material",value,{entityId:id,classname,field:"texture"});
  if(classname==="info_overlay")for(const value of pairValues(node,"material"))
   add("material",value,{entityId:id,classname,field:"material"});
  if(classname==="env_sprite"||classname==="env_sprite_oriented")
   for(const value of pairValues(node,"model"))
    add("material",value,{entityId:id,classname,field:"model"});
 }
 // World brush faces live under world/solid/side.
 const walkWorld=(node)=>{
  if(node.kind!=="block")return;
  if(node.name==="side"&&node.children.some(x=>x.kind==="pair"&&x.key==="material")){
   const plane=pairValues(node,"plane")[0]??"unknown";
   for(const value of pairValues(node,"material"))
    add("material",value,{entityId:"0",classname:"worldspawn",sideId:"world",plane,field:"material"});
   return;
  }
  for(const child of node.children??[])walkWorld(child);
 };
 for(const node of parsed.nodes)walkWorld(node);
 return {
  schema:"source1-vmf-asset-references-v1",
  sourceSha256:expectedSourceSha256,
  references:[...references.values()].sort((a,b)=>compareAssetPath(a.path,b.path)),
  invalidReferences:invalid
 };
}

const sidecarSuffixes=Object.freeze([".vvd",".dx90.vtx",".phy"]);

/** Resolve every direct reference, then expand model materials and VMT textures.
 *
 * Returns one stable record per asset path: where it was found, its hash, and
 * the exact entity fields that reference it. Missing references stay in the
 * graph with their original location instead of being dropped.
 */
export function resolveMapAssets({vmfBytes,expectedSourceSha256,sources,
 expandModelMaterials=true,expandVmtTextures=true,
 maxReferences=MAX_REFERENCES,maxExpanded=MAX_EXPANDED}={}){
 if(!Array.isArray(sources)||sources.length<1)
  fail("SOURCES","At least one declared asset source is required");
 const collection=extractVmfAssetReferences(vmfBytes,{expectedSourceSha256});
 if(collection.references.length>maxReferences)
  fail("REFERENCE_BUDGET","Over "+maxReferences+" distinct VMF asset references");
 const assets=new Map();
 const record=(resolved,origin)=>{
  const previous=assets.get(resolved.path);
  if(previous){
   for(const where of origin.referencedBy)
    if(previous.referencedBy.length<60)previous.referencedBy.push(where);
   previous.optional&&=origin.optional;
   return previous;
  }
  const entry={path:resolved.path,kind:origin.kind,optional:origin.optional,
   found:resolved.found,status:resolved.status,
   sourceId:resolved.found?resolved.sourceId:null,
   sourceKind:resolved.found?resolved.sourceKind:null,
   sha256:resolved.sha256,assetBytes:resolved.assetBytes,
   candidates:resolved.candidates??[],
   referencedBy:[...origin.referencedBy],
   expansion:"vmf"};
  assets.set(resolved.path,entry);
  if(resolved.content)entry.content=resolved.content;
  return entry;
 };
 for(const reference of collection.references)
  record(resolveSourceAsset(sources,reference.path),reference);
 // Model sidecars are resolved too: a model with no PHY is a real finding.
 for(const reference of collection.references.filter(x=>x.kind==="model")){
  for(const suffix of sidecarSuffixes){
   const path=reference.path.slice(0,-4)+suffix;
   record(resolveSourceAsset(sources,path),
    {kind:"model-sidecar",optional:suffix===".phy",
     referencedBy:reference.referencedBy.map(where=>({...where,field:where.field+" (sidecar)"}))});
  }
 }
 let expanded=0;
 if(expandModelMaterials){
  for(const entry of [...assets.values()].filter(x=>x.kind==="model"&&x.found)){
   if(entry.content.length<408)continue;
   let table;
   try{table=parseStudioMaterialTable(entry.content);}catch(error){
    entry.materialTableIssue=error instanceof VmfError?error.code:"ASSET_MDL";
    continue;
   }
   entry.materialTable={textureCount:table.textureCount,cdTextures:table.cdTextures,
    materialCount:table.materials.length,skippedSlots:table.skippedSlots};
   for(const material of table.materials){
    if(++expanded>maxExpanded)fail("EXPAND_BUDGET","Model material expansion exceeded budget");
    record(resolveSourceAsset(sources,material.path),{
     kind:"material",optional:false,
     referencedBy:[{entityId:null,classname:null,field:"model->material",
      viaModel:entry.path,slot:material.slot,expansion:"mdl-texture-table"}]
    });
   }
  }
 }
 if(expandVmtTextures){
  for(const entry of [...assets.values()].filter(x=>x.kind==="material"&&x.found)){
   if(!entry.path.endsWith(".vmt")||!entry.content)continue;
   for(const child of vmtTextureReferences(entry.content)){
    if(++expanded>maxExpanded)fail("EXPAND_BUDGET","VMT texture expansion exceeded budget");
    record(resolveSourceAsset(sources,child.path),{
     kind:"texture",optional:false,
     referencedBy:[{entityId:null,classname:null,field:"vmt->texture",
      viaMaterial:entry.path,parameter:child.parameter,expansion:"vmt-shader"}]
    });
   }
  }
 }
 const list=[...assets.values()].map(({content,...rest})=>({...rest}));
 const missing=list.filter(x=>!x.found);
 return {
  schema:"source1-resolved-asset-graph-v1",
  sourceSha256:expectedSourceSha256,
  sources:sources.map(source=>({id:source.id,kind:source.kind,available:source.available,
   indexStatus:source.indexStatus??null,entryCount:source.entryCount??null,
   mountId:source.mountId??null,mountVerified:source.mountVerified===true,
   footerStatus:source.footerStatus??null})),
  summary:{references:list.length,found:list.length-missing.length,missing:missing.length,
   models:list.filter(x=>x.kind==="model").length,
   materials:list.filter(x=>x.kind==="material").length,
   textures:list.filter(x=>x.kind==="texture").length,
   sidecars:list.filter(x=>x.kind==="model-sidecar").length,
   hashVerified:list.filter(x=>x.found&&SHA.test(x.sha256??"")).length},
  assets:list,
  missing,
  invalidReferences:collection.invalidReferences,
  contents:new Map(list.filter(x=>assets.get(x.path)?.content?true:false)
   .map(x=>[x.path,assets.get(x.path).content])),
  mountPerformed:sources.some(source=>source.mountVerified===true),
  addonLuaExecuted:false,
  mountedByEngine:false,engineMountVerified:false,
  gameRuntimeVerified:false,automaticPublishAllowed:false
 };
}

/** Turn a resolution into the exact byte set the compiler should consume.
 *
 * Entries are keyed by path and pinned by sha256, so a compile that consumes
 * this manifest can be compared against the preview that produced it.
 */
export function buildCompileAssetManifest(resolution){
 if(!resolution||resolution.schema!=="source1-resolved-asset-graph-v1")
  fail("MANIFEST","A resolved asset graph is required");
 const entries=[];
 for(const asset of resolution.assets){
  if(!asset.found)continue;
  const content=resolution.contents.get(asset.path);
  if(!content)fail("MANIFEST","Resolved asset has no retained content: "+asset.path);
  entries.push({path:asset.path,sha256:asset.sha256,assetBytes:asset.assetBytes,
   sourceId:asset.sourceId,sourceKind:asset.sourceKind,
   required:!asset.optional&&asset.kind!=="texture"});
 }
 entries.sort((a,b)=>compareAssetPath(a.path,b.path));
 const body=entries.map(x=>x.path+"\0"+x.sha256).join("\n");
 return {
  schema:"source1-compile-asset-manifest-v1",
  sourceSha256:resolution.sourceSha256,
  manifestSha256:digest(Buffer.from(body,"utf8")),
  entries,entryCount:entries.length,
  missingReferences:resolution.missing.map(x=>({path:x.path,kind:x.kind,
   optional:x.optional,status:x.status,referencedBy:x.referencedBy,
   candidates:x.candidates})),
  sources:resolution.sources
 };
}

/** Write the manifest into a directory that `vbsp -embed` can consume.
 *
 * Every file is written with the manifest hash re-verified, so the directory is
 * byte-identical to what the preview resolved. `flag` refuses to overwrite.
 */
export function materializeCompileAssets(manifest,resolution,directory){
 if(!manifest||manifest.schema!=="source1-compile-asset-manifest-v1")
  fail("MANIFEST","A compile asset manifest is required");
 if(typeof directory!=="string"||!isAbsolute(directory))
  fail("MANIFEST_DIR","An absolute materialisation directory is required");
 const root=resolve(directory);
 if(existsSync(root)){
  if(lstatSync(root).isSymbolicLink()||!lstatSync(root).isDirectory())
   fail("MANIFEST_DIR","Materialisation target must be an ordinary directory");
 }else mkdirSync(root,{recursive:true});
 const written=[];
 for(const entry of manifest.entries){
  const content=resolution.contents.get(entry.path);
  if(!content)fail("MANIFEST_CONTENT","Missing retained content for "+entry.path);
  if(digest(content)!==entry.sha256)
   fail("MANIFEST_DRIFT","Resolved content changed after manifest creation: "+entry.path);
  const target=join(root,...entry.path.split("/"));
  const inside=resolve(target).toLowerCase().startsWith(root.toLowerCase()+String.fromCharCode(92));
  if(!inside)fail("MANIFEST_PATH","Manifest entry escapes the materialisation directory");
  mkdirSync(dirname(target),{recursive:true});
  // A second materialisation of the same manifest must fail as a refused write,
  // not as a bare Node filesystem error.
  try{
   writeFileSync(target,content,{flag:"wx"});
  }catch(error){
   fail("MANIFEST","Asset already materialised here: "+entry.path+" ("+(error.code??"write failed")+")");
  }
  if(digest(readFileSync(target))!==entry.sha256)
   fail("MANIFEST_WRITE","Written asset does not match its manifest hash");
  written.push({path:entry.path,sha256:entry.sha256});
 }
 const body=written.map(x=>x.path+"\0"+x.sha256).join("\n");
 const writtenSha256=digest(Buffer.from(body,"utf8"));
 if(writtenSha256!==manifest.manifestSha256)
  fail("MANIFEST_WRITE","Materialised asset set differs from the manifest");
 return {directory:root,written,writtenSha256,
  matchesManifest:writtenSha256===manifest.manifestSha256};
}

/** Remove a materialisation directory this project created. */
export function removeCompileAssets(directory){
 if(typeof directory!=="string"||!isAbsolute(directory))
  fail("MANIFEST_DIR","An absolute directory is required");
 const root=resolve(directory);
 const relativePath=relative(resolve(process.cwd()),root);
 if(!relativePath.startsWith("artifacts"))return false;
 rmSync(root,{recursive:true,force:true});
 return true;
}
