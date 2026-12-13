import {existsSync,lstatSync,realpathSync,readdirSync,readFileSync,openSync,readSync,closeSync} from "node:fs";
import {join,resolve,relative,basename} from "node:path";
import {digest,VmfError} from "./vmf-lossless.mjs";
import {auditSourceAssetDependenciesR212} from "./source-imported-asset-manifest-r212.mjs";
import {locateAssetInValveVpk} from "./source-vpk-model.mjs";
import {auditInstalledSourceMounts} from "./source-mount-config-audit.mjs";
import {resolveGameSubpath,resolveWorkshopDir} from "./steam-paths.mjs";
const game=resolveGameSubpath("GarrysMod","garrysmod");
const css=resolveGameSubpath("Counter-Strike Source","cstrike");
const workshop=resolveWorkshopDir("4000");
const strict=/^[a-z0-9_./-]{1,180}$/;
const fail=(code)=>{throw new VmfError("R213_"+code,"Untrusted Source addon or asset path");};
function safeFile(path,limit=8*1024*1024){
 if(!existsSync(path))return null;
 const s=lstatSync(path);
 if(!s.isFile()||s.isSymbolicLink()||s.size>limit||s.size<1||
  resolve(realpathSync(path)).toLowerCase()!==resolve(path).toLowerCase())return null;
 return readFileSync(path);
}
function safeDir(path){
 if(!existsSync(path))return false;
 const s=lstatSync(path);
 return s.isDirectory()&&!s.isSymbolicLink()&&
  resolve(realpathSync(path)).toLowerCase()===resolve(path).toLowerCase();
}
function safeChildren(path,limit){
 if(!safeDir(path))return [];
 const names=readdirSync(path);
 if(names.length>limit)fail("DIRECTORY_BUDGET");
 return names.filter(n=>/^[a-z0-9_. \[\]()-]{1,100}$/i.test(n)&&n!=="."&&n!==".."&&!n.includes("..")).sort();
}
function safeAssetAt(root,path){
 if(!strict.test(path)||path.includes("..")||path.startsWith("/")||path.includes("//"))
  fail("ASSET_PATH");
 if(!safeDir(root))return null;
 let now=root,parts=path.split("/");
 for(let i=0;i<parts.length-1;i++){
  now=join(now,parts[i]);
  if(!safeDir(now))return null;
 }
 const bytes=safeFile(join(now,parts.at(-1)));
 return bytes?{assetSha256:digest(bytes),assetBytes:bytes.length,content:bytes}:null;
}
/** Inspect a bounded GMAD v3 file table, without mounting the addon or
 * executing addon Lua. Indexed asset contents are read separately and only
 * through size, offset and CRC validation.
 */
export function readGmaIndexR213(file,{maxPrefix=8*1024*1024}={}){
 if(typeof file!=="string"||!file.toLowerCase().endsWith(".gma")||
  !Number.isInteger(maxPrefix)||maxPrefix<128||maxPrefix>16*1024*1024)return {status:"invalid_options",paths:[]};
 if(!existsSync(file))return {status:"missing",paths:[]};
 const meta=lstatSync(file);
 if(!meta.isFile()||meta.isSymbolicLink()||meta.size<60||meta.size>3*1024*1024*1024)
  return {status:"file_rejected",paths:[]};
 const n=Math.min(meta.size,maxPrefix),buf=Buffer.alloc(n),fd=openSync(file,"r");
 try{let offset=0;while(offset<n){const count=readSync(fd,buf,offset,n-offset,offset);if(count<=0)break;offset+=count;}}
 finally{closeSync(fd)}
 if(buf.subarray(0,4).toString("ascii")!=="GMAD"||buf[4]!==3)
  return {status:"unsupported_gma_header",paths:[]};
 let pos=21;
 function str(max){
  if(pos>=n)throw Error("R213_GMA_BOUNDS");
  const end=buf.indexOf(0,pos);
  if(end<pos||end>=n||end-pos>max)throw Error("R213_GMA_STRING");
  const s=buf.toString("utf8",pos,end);pos=end+1;return s;
 }
 try{
  str(4096); // GMAD v3 required-content list, zero terminated
  for(let i=0;i<3;i++)str(32768); // title, description, author
  if(pos+4>n)throw Error("R213_GMA_META");
  pos+=4; // addon version
  const paths=[],seen=new Set();
  let relativeDataOffset=0n;
  for(let i=0;i<60000;i++){
   if(pos+4>n)throw Error("R213_GMA_PREFIX_INCOMPLETE");
   const index=buf.readUInt32LE(pos);pos+=4;
   if(index===0){
    if(BigInt(pos)+relativeDataOffset>BigInt(meta.size))
     return {status:"gma_index_unresolved",paths:[],issueCode:"R213_GMA_PAYLOAD_BOUNDS"};
    return {status:"gma_index_parsed",
     paths:paths.map(item=>({...item,absoluteOffset:pos+item.relativeOffset})),
     entryCount:paths.length,tableBytes:pos,packageBytes:meta.size};
   }
   const path=str(512).replaceAll("\\","/").toLowerCase();
   if(pos+12>n)throw Error("R213_GMA_ENTRY");
   const size=buf.readBigUInt64LE(pos),crc32=buf.readUInt32LE(pos+8);pos+=12;
   if(size>BigInt(meta.size)||relativeDataOffset+size>BigInt(meta.size))
    throw Error("R213_GMA_ENTRY_BYTES");
   if(strict.test(path)&&!path.includes("..")&&!path.startsWith("/")&&!seen.has(path)){
    seen.add(path);
    paths.push({path,bytes:Number(size),crc32,relativeOffset:Number(relativeDataOffset)});
   }
   relativeDataOffset+=size;
  }
  throw Error("R213_GMA_ENTRY_BUDGET");
 }catch(e){return {status:"gma_index_unresolved",paths:[],issueCode:String(e.message).slice(0,60)}}
}
function gmaCrc32(bytes){
 let crc=0xffffffff;
 for(const b of bytes){crc^=b;for(let i=0;i<8;i++)crc=crc&1?(crc>>>1)^0xedb88320:crc>>>1;}
 return (crc^0xffffffff)>>>0;
}
/** Only the actual indexed asset payload, read at its proved Source GMAD offset.
 * No user path, addon Lua code, archive extraction, or changes on disk.
 */
export function readGmaAssetR213(file,entry){
 if(!entry||typeof entry.path!=="string"||!strict.test(entry.path)||
  !Number.isSafeInteger(entry.absoluteOffset)||!Number.isSafeInteger(entry.bytes)||
  entry.bytes<1||entry.bytes>32*1024*1024)
  return {status:"gma_payload_not_read"};
 if(!existsSync(file))return {status:"gma_archive_missing"};
 const s=lstatSync(file);
 if(!s.isFile()||s.isSymbolicLink()||
  resolve(realpathSync(file)).toLowerCase()!==resolve(file).toLowerCase()||
  entry.absoluteOffset+entry.bytes>s.size)
  return {status:"gma_asset_bounds_rejected"};
 const fd=openSync(file,"r"),body=Buffer.alloc(entry.bytes);
 try{
  let offset=0;
  while(offset<body.length){
   const n=readSync(fd,body,offset,body.length-offset,entry.absoluteOffset+offset);
   if(n<=0)return {status:"gma_payload_truncated"};
   offset+=n;
  }
 }finally{closeSync(fd)}
 if(gmaCrc32(body)!==entry.crc32)
  return {status:"gma_payload_crc_mismatch"};
 return {status:"gma_payload_crc_verified",sha256:digest(body),
  bytes:body.length,content:body};
}
const stock=[{id:"gmod-stock",index:join(game,"garrysmod_dir.vpk")},
 {id:"css-stock",index:join(css,"cstrike_pak_dir.vpk")}];
function vmtChildren(buffer){
 if(!buffer||buffer.length>512*1024)return [];
 const text=buffer.toString("utf8");
 // Conservative Source VMT token matching. Does not execute proxies/patches.
 const clean=text.replace(/\/\/[^\r\n]*/g,"");
 const refs=new Set();
 for(const match of clean.matchAll(/"\$(basetexture|bumpmap|detail|envmapmask|selfillummask|phongexponenttexture|blendmodulatetexture)"\s+"([^"]{1,160})"/gi)){
  const raw=match[2].trim().replaceAll("\\","/").toLowerCase();
  if(!strict.test(raw)||raw.includes("..")||raw.startsWith("/"))continue;
  if(raw==="env_cubemap")continue;
  refs.add("materials/"+raw.replace(/^materials\//,"").replace(/\.vtf$/,"")+".vtf");
 }
 return [...refs].sort().slice(0,20);
}
export function auditExtendedSourceDependenciesR213(bytes,{expectedSourceSha256}={}){
 const baseline=auditSourceAssetDependenciesR212(bytes,{expectedSourceSha256});
 const deps=baseline.dependencies;
 const addonDirs=safeChildren(join(game,"addons"),128)
  .map(n=>join(game,"addons",n)).filter(safeDir);
 const loose=[{id:"gmod-loose",root:game},{id:"gmod-download",root:join(game,"download")},
  {id:"css-custom",root:join(css,"custom")},...addonDirs.map((root,i)=>({id:"gmod-addon-"+String(i+1).padStart(2,"0"),root}))];
 const dir=workshop,workshopDirs=safeChildren(dir,200).filter(n=>/^\d{4,12}$/.test(n));
 let gmaFiles=[],unsupportedPackages=0;
 for(const child of workshopDirs){
  const path=join(dir,child);
  const files=safeChildren(path,40);
  for(const name of files.filter(n=>n.toLowerCase().endsWith(".gma"))){
   const file=join(path,name),idx=readGmaIndexR213(file);
   if(idx.status!=="gma_index_parsed"){unsupportedPackages++;continue}
   gmaFiles.push({workshopId:child,file,entryCount:idx.entryCount,
    entries:new Map(idx.paths.map(x=>[x.path,x])),packageBytes:idx.packageBytes});
  }
 }
 let resolved=0,looseProof=0,payloadProof=0,indexProof=0;
 const lookup=(path)=>{
  const found=[];
  for(const item of loose){
   const data=safeAssetAt(item.root,path);
   if(data){found.push({sourceId:item.id,status:"loose_file_sha_verified",sha256:data.assetSha256,
     bytes:data.assetBytes,content:data.content});}
  }
  for(const item of gmaFiles){
   const entry=item.entries.get(path);
   if(entry){
    const proof=readGmaAssetR213(item.file,entry);
    found.push({sourceId:"workshop-"+item.workshopId,
     status:proof.status,entryCrc32:entry.crc32,bytes:entry.bytes,
     ...(proof.sha256?{sha256:proof.sha256,content:proof.content}:{})});
   }
  }
  return found;
 };
 const extended=deps.map(dep=>{
  const hits=lookup(dep.path);
  const evidence=hits.map(({content,...safe})=>safe);
  if(hits.some(x=>x.status==="loose_file_sha_verified"))looseProof++;
  else if(hits.some(x=>x.status==="gma_payload_crc_verified"))payloadProof++;
  else if(hits.some(x=>x.status==="gma_file_table_only"))indexProof++;
  const originalStock=dep.status==="original_vpk_crc_verified";
  let status=originalStock?"original_vpk_crc_verified":
   hits.some(x=>x.status==="loose_file_sha_verified")?"loose_file_sha_verified":
   hits.some(x=>x.status==="gma_payload_crc_verified")?"gma_payload_crc_verified":
   hits.some(x=>x.status==="gma_file_table_only")?"gma_file_table_only":
   hits.some(x=>x.status==="gma_payload_crc_mismatch")?"gma_payload_crc_mismatch":
   dep.status;
  if(status!=="not_indexed_in_checked_vpks")resolved++;
  return {...dep,extendedStatus:status,extraCandidates:evidence};
 });
 const transitive=[],seen=new Set();
 for(const dep of extended.filter(x=>x.kind==="material")){
  const looseHits=lookup(dep.path).filter(x=>x.content);
  let contents=looseHits.map(x=>({source:x.sourceId,body:x.content}));
  for(const item of stock){
   if(!dep.stockCandidates.some(x=>x.archiveId===item.id&&x.status==="original_vpk_crc_verified"))continue;
   try{const x=locateAssetInValveVpk(item.index,dep.path);if(x.found&&x.content)
    contents.push({source:item.id,body:x.content});}catch{}
  }
  for(const content of contents.slice(0,4))for(const texture of vmtChildren(content.body)){
   const identifier=dep.path+"|"+texture;if(seen.has(identifier))continue;seen.add(identifier);
   const looseFound=lookup(texture);
   let stocks=[];
   for(const item of stock)try{
    const asset=locateAssetInValveVpk(item.index,texture);
    if(asset.found&&asset.content)stocks.push({sourceId:item.id,
      status:"original_vpk_crc_verified",sha256:digest(asset.content)});
   }catch{}
   transitive.push({fromVmt:dep.path,texture,parsedFrom:content.source,
    status:looseFound.some(x=>x.status==="loose_file_sha_verified")?"loose_file_sha_verified":
      stocks.length?"original_vpk_crc_verified":
      looseFound.some(x=>x.status==="gma_payload_crc_verified")?"gma_payload_crc_verified":
      looseFound.some(x=>x.status==="gma_file_table_only")?"gma_file_table_only":
      looseFound.some(x=>x.status==="gma_payload_crc_mismatch")?"gma_payload_crc_mismatch":"unresolved_checked_sources",
    evidence:[...looseFound.map(({content,...x})=>x),...stocks]});
  }
 }
 return {schema:"source1-extended-installed-source-dependencies-r213",
  sourceSha256:expectedSourceSha256,
  summary:{...baseline.summary,sourceDependencyCount:deps.length,
   looseVerified:looseProof,gmaPayloadCrcVerified:payloadProof,gmaIndexOnly:indexProof,
   stillUnresolved:extended.filter(x=>x.extendedStatus==="not_indexed_in_checked_vpks").length,
   gmaPayloadCrcMismatched:extended.filter(x=>x.extendedStatus==="gma_payload_crc_mismatch").length,
   eligibleTracked:resolved,transitiveTextureRefs:transitive.length,
   looseRootsExamined:loose.length,workshopPackageIndexesParsed:gmaFiles.length,
   workshopPackagesSkipped:unsupportedPackages},
  dependencies:extended,transitiveTextures:transitive,
  coverage:{stockVpks:["gmod-stock","css-stock"],looseRoots:loose.map(x=>x.id),
   workshopGmaIndexOnly:false,workshopPackagesParsed:gmaFiles.length,
   workshopPackagesSkipped:unsupportedPackages,
   workshopPayloadCrcVerified:true,fullWorkshopMounted:false,
   gmodActualMountUnknown:true,mdlInternalTextureReferencesUnknown:true,
   vmtShaderProxiesNotExecuted:true},
  initialR212Counts:baseline.summary,gameRuntimeVerified:false,
  staticMountConfig:auditInstalledSourceMounts(),
  automaticPublishAllowed:false};
}
