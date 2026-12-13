import {readFileSync,openSync,readSync,closeSync,statSync} from "node:fs";
import {join,dirname,basename} from "node:path";
import {VmfError} from "./vmf-lossless.mjs";

const LIMIT=32*1024*1024,MAX_FILE=8*1024*1024;
const refuse=(code,msg)=>{throw new VmfError(code,msg);};
const cstr=(b,cursor,limit)=>{
 const start=cursor.pos;
 while(cursor.pos<limit&&b[cursor.pos]!==0&&cursor.pos-start<300)cursor.pos++;
 if(cursor.pos===limit||cursor.pos-start>=300)refuse("VPK_TREE_INVALID","Unterminated or too long path component");
 const result=b.toString("utf8",start,cursor.pos);
 cursor.pos++;
 return result;
};
const canonicalPath=s=>{
 if(!/^[a-z0-9_./-]{1,200}$/.test(s??"")||s.includes("..")||s.startsWith("/")||s.includes("//"))
  refuse("VPK_PATH_INVALID","No traversal or invalid VPK asset names");
 return s.toLowerCase().replaceAll("\\","/");
};
function crc32(bytes){
 let crc=0xffffffff;
 for(const b of bytes){crc^=b;for(let k=0;k<8;k++)crc=crc&1?(crc>>>1)^0xedb88320:crc>>>1;}
 return (crc^0xffffffff)>>>0;
}
function safeChunk(path,offset,length){
 if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(length)||offset<0||length<0||length>MAX_FILE)
  refuse("VPK_READ_BOUNDS","VPK asset region unsafe");
 const s=statSync(path);
 if(offset+length>s.size)refuse("VPK_READ_BOUNDS","Index references beyond archive file");
 const fd=openSync(path,"r"),result=Buffer.alloc(length);
 try{let pos=0;while(pos<length){const got=readSync(fd,result,pos,length-pos,offset+pos);if(got<=0)refuse("VPK_READ_EOF","Asset read incomplete");pos+=got;}}
 finally{closeSync(fd);}
 return result;
}
export function locateAssetInValveVpk(indexPath,requested){
 const path=canonicalPath(requested);
 const index=readFileSync(indexPath);
 if(index.length<12||index.length>LIMIT||index.readUInt32LE(0)!==0x55aa1234)
  refuse("VPK_INDEX_INVALID","Invalid VPK directory header");
 const version=index.readUInt32LE(4);
 if(version!==1&&version!==2)refuse("VPK_VERSION","Supported directory versions 1 and 2 only");
 const headerLen=version===2?28:12,treeSize=index.readUInt32LE(8);
 if(treeSize>LIMIT||headerLen+treeSize>index.length)
  refuse("VPK_TREE_BOUNDS","Index tree beyond available header");
 const treeEnd=headerLen+treeSize,cursor={pos:headerLen};
 let record=null;
 for(;;){
  const ext=cstr(index,cursor,treeEnd);
  if(!ext)break;
  for(;;){
   const folder=cstr(index,cursor,treeEnd);
   if(!folder)break;
   for(;;){
    const file=cstr(index,cursor,treeEnd);
    if(!file)break;
    if(cursor.pos+18>treeEnd)refuse("VPK_ENTRY_BOUNDS","Truncated index entry");
    const crc=index.readUInt32LE(cursor.pos),preloadBytes=index.readUInt16LE(cursor.pos+4),
          archiveIndex=index.readUInt16LE(cursor.pos+6),archiveOffset=index.readUInt32LE(cursor.pos+8),
          archiveLength=index.readUInt32LE(cursor.pos+12),terminator=index.readUInt16LE(cursor.pos+16);
    cursor.pos+=18;
    if(terminator!==0xffff||cursor.pos+preloadBytes>treeEnd)
      refuse("VPK_ENTRY_INVALID","Truncated preload or bad entry marker");
    const name=((folder===" "? "":folder+"/")+file+"."+ext).toLowerCase();
    if(name===path){
      if(record)refuse("VPK_DUPLICATE_ASSET","Ambiguous asset entry");
      record={name,crc32:crc,preloadBytes,archiveIndex,archiveOffset,archiveLength,
        preload:index.subarray(cursor.pos,cursor.pos+preloadBytes)};
    }
    cursor.pos+=preloadBytes;
   }
  }
 }
 if(!record)return {found:false,requested:path,vpkVersion:version};
 const suffix=basename(indexPath);
 if(!suffix.endsWith("_dir.vpk"))refuse("VPK_ARCHIVE_NAME","Must use a stock _dir.vpk");
 const archiveFile=record.archiveIndex===0x7fff?indexPath:
  join(dirname(indexPath),suffix.slice(0,-8)+"_"+String(record.archiveIndex).padStart(3,"0")+".vpk");
 const offset=record.archiveIndex===0x7fff?headerLen+treeSize+record.archiveOffset:record.archiveOffset;
 if(record.preloadBytes+record.archiveLength>MAX_FILE)
  refuse("VPK_ASSET_BUDGET","Asset too large for conservative header parser");
 const content=Buffer.concat([record.preload,safeChunk(archiveFile,offset,record.archiveLength)]);
 const computed=crc32(content);
 if(computed!==record.crc32)refuse("VPK_CRC_MISMATCH","Asset CRC does not match index");
 return {found:true,requested:path,vpkVersion:version,
   crc32:computed,archiveIndex:record.archiveIndex,assetBytes:content.length,
   content};
}
/** R270: one bounded VPK directory scan for an exact set of source assets.
 * Each result independently retains original CRC validation. No cross-request
 * cache, replacement path, or runtime-mount claim is introduced.
 */
export function locateAssetsInValveVpkR270(indexPath,requestedPaths){
 if(!Array.isArray(requestedPaths)||requestedPaths.length<1||requestedPaths.length>128)
  refuse("R270_ASSET_BATCH_BUDGET","Require 1..128 exact Source VPK assets");
 const wanted=requestedPaths.map(canonicalPath);
 if(new Set(wanted).size!==wanted.length)
  refuse("R270_ASSET_BATCH_DUPLICATE","Batch paths must be unique");
 const index=readFileSync(indexPath);
 if(index.length<12||index.length>LIMIT||index.readUInt32LE(0)!==0x55aa1234)
  refuse("VPK_INDEX_INVALID","Invalid Source VPK directory header");
 const version=index.readUInt32LE(4);
 if(version!==1&&version!==2)refuse("VPK_VERSION","Unsupported directory version");
 const headerLen=version===2?28:12,treeSize=index.readUInt32LE(8);
 if(treeSize>LIMIT||headerLen+treeSize>index.length)
  refuse("VPK_TREE_BOUNDS","Directory outside index bytes");
 const treeEnd=headerLen+treeSize,cursor={pos:headerLen},need=new Set(wanted),records=new Map();
 let recordCount=0;
 for(;;){
  const ext=cstr(index,cursor,treeEnd);
  if(!ext)break;
  for(;;){
   const folder=cstr(index,cursor,treeEnd);
   if(!folder)break;
   for(;;){
    const file=cstr(index,cursor,treeEnd);
    if(!file)break;
    if(cursor.pos+18>treeEnd)refuse("VPK_ENTRY_BOUNDS","Truncated batch record");
    const crc=index.readUInt32LE(cursor.pos),preloadBytes=index.readUInt16LE(cursor.pos+4),
      archiveIndex=index.readUInt16LE(cursor.pos+6),archiveOffset=index.readUInt32LE(cursor.pos+8),
      archiveLength=index.readUInt32LE(cursor.pos+12),terminator=index.readUInt16LE(cursor.pos+16);
    cursor.pos+=18;
    if(terminator!==0xffff||cursor.pos+preloadBytes>treeEnd)
     refuse("VPK_ENTRY_INVALID","Malformed batch record");
    const name=((folder===" "?"":folder+"/")+file+"."+ext).toLowerCase();
    if(need.has(name)){
     if(records.has(name))refuse("VPK_DUPLICATE_ASSET","Ambiguous batch asset");
     records.set(name,{crc32:crc,preloadBytes,archiveIndex,archiveOffset,archiveLength,
      preload:index.subarray(cursor.pos,cursor.pos+preloadBytes)});
    }
    cursor.pos+=preloadBytes;
    if(++recordCount>400000)refuse("VPK_RECORD_BUDGET","Excessive VPK entries");
   }
  }
 }
 const suffix=basename(indexPath);
 if(!suffix.endsWith("_dir.vpk"))refuse("VPK_ARCHIVE_NAME","Expected stock directory archive");
 const result=new Map();
 let totalBytes=0;
 for(const name of wanted){
  const rec=records.get(name);
  if(!rec){result.set(name,{found:false,requested:name,vpkVersion:version});continue;}
  if(rec.preloadBytes+rec.archiveLength>MAX_FILE)
   refuse("VPK_ASSET_BUDGET","Batch component exceeds per-asset limit");
  totalBytes+=rec.preloadBytes+rec.archiveLength;
  if(totalBytes>96*1024*1024)
   refuse("R270_BATCH_BYTES","Batch Source content exceeds 96 MiB");
  const archiveFile=rec.archiveIndex===0x7fff?indexPath:
   join(dirname(indexPath),suffix.slice(0,-8)+"_"+String(rec.archiveIndex).padStart(3,"0")+".vpk");
  const offset=rec.archiveIndex===0x7fff?headerLen+treeSize+rec.archiveOffset:rec.archiveOffset;
  const content=Buffer.concat([rec.preload,safeChunk(archiveFile,offset,rec.archiveLength)]);
  const computed=crc32(content);
  if(computed!==rec.crc32)refuse("VPK_CRC_MISMATCH","Batch asset CRC does not match directory");
  result.set(name,{found:true,requested:name,vpkVersion:version,
   crc32:computed,archiveIndex:rec.archiveIndex,assetBytes:content.length,content});
 }
 return result;
}
const vector=(b,o)=>[0,4,8].map(i=>b.readFloatLE(o+i));
export function inspectSourceMdlHeader(bytes){
 if(!Buffer.isBuffer(bytes)||bytes.length<408||bytes.subarray(0,4).toString()!=="IDST")
  refuse("MDL_HEADER_INVALID","Studio model IDST 408-byte header expected");
 const version=bytes.readInt32LE(4),length=bytes.readInt32LE(76),checksum=bytes.readUInt32LE(8);
 if(version<35||version>55||length!==bytes.length)refuse("MDL_VERSION_OR_LENGTH","Unsupported MDL version/length");
 const name=bytes.subarray(12,76).toString("utf8").replace(/\0.*$/s,"");
 const hullMin=vector(bytes,104),hullMax=vector(bytes,116);
 const viewMin=vector(bytes,128),viewMax=vector(bytes,140);
 if([...hullMin,...hullMax,...viewMin,...viewMax].some(x=>!Number.isFinite(x)||Math.abs(x)>16384)||
    hullMin.some((x,i)=>x>hullMax[i])||viewMin.some((x,i)=>x>viewMax[i]))
   refuse("MDL_BOUNDS_INVALID","Header bounding vectors not finite or reversed");
 return {
  format:"source-studiohdr-32bit",version,checksum,modelName:name,
  mdlBytes:bytes.length,
  headerHullBounds:{min:hullMin,max:hullMax},
  headerViewBounds:{min:viewMin,max:viewMax},
  physicalCollisionMeshChecked:false,actualPlayerHullContactVerified:false,
  scope:"These are model header hull/view AABBs, NOT collision mesh nor rotation sweep"
 };
}
export function inspectSourcePhyHeader(phyBytes,{expectedMdlChecksum}={}){
 if(!Buffer.isBuffer(phyBytes)||phyBytes.length<32)
  refuse("PHY_HEADER_INVALID","Expected Source VPhysics file");
 const headerSize=phyBytes.readInt32LE(0),id=phyBytes.readInt32LE(4),
       solidCount=phyBytes.readInt32LE(8),checksum=phyBytes.readUInt32LE(12);
 if(headerSize!==16||id!==0||solidCount<1||solidCount>256)
  refuse("PHY_HEADER_UNSUPPORTED","Unexpected Source VPhysics header format");
 if(expectedMdlChecksum!==undefined&&checksum!==expectedMdlChecksum)
  refuse("PHY_CHECKSUM_MISMATCH","PHY collision resource does not match the paired MDL");
 return {
  format:"Source phyheader_t",headerSize,solidCount,checksum,
  bytes:phyBytes.length,pairedMdlChecksumMatched:expectedMdlChecksum===undefined?null:true,
  collisionSolidMeshesParsed:false,
  scope:"Only PHY solidCount and MDL checksum; physical collision mesh and door animation remain unverified"
 };
}