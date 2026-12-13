import {readFileSync,existsSync,lstatSync,realpathSync,statSync} from "node:fs";
import {resolve,join} from "node:path";
import {VmfError} from "./vmf-lossless.mjs";
import {resolveGameSubpath} from "./steam-paths.mjs";
const modelPattern=/^models\/[a-z0-9_/-]+\.mdl$/;
const allowedRoots=[
 resolveGameSubpath("GarrysMod","garrysmod"),
 resolveGameSubpath("Counter-Strike Source","cstrike"),
 resolveGameSubpath("Half-Life 2","hl2")
];
function cstr(buf,start,bound){
 const end=buf.indexOf(0,start);
 if(end<start||end>=bound||end-start>240)
  throw new VmfError("VPK_DIRECTORY_SYNTAX","Unbounded Source VPK path token");
 return {value:buf.toString("utf8",start,end),next:end+1};
}
function guardedFile(filepath){
 if(!existsSync(filepath))return null;
 const s=lstatSync(filepath);
 if(!s.isFile()||s.isSymbolicLink()||resolve(realpathSync(filepath)).toLowerCase()!==resolve(filepath).toLowerCase())
  throw new VmfError("MODEL_ASSET_REDIRECT","Refuse a redirected game asset input");
 if(s.size<12||s.size>12*1024*1024)
  throw new VmfError("VPK_DIRECTORY_SIZE","Untrusted Source VPK directory size");
 return readFileSync(filepath);
}
/** VPK _dir directory records only. This verifies that the game content
 * contains a named asset, NOT a valid MDL mesh, PHY collision or runtime mount.
 */
export function indexValveVpkDirectory(filepath,{wanted=[],modelFragment=null}={}){
 if(typeof filepath!=="string"||!filepath.toLowerCase().endsWith("_dir.vpk")||
    !Array.isArray(wanted)||wanted.length>64||
    wanted.some(x=>typeof x!=="string"||x.length>240||!/^[a-z0-9_./-]+$/.test(x)||x.includes("..")))
  throw new VmfError("VPK_DIRECTORY_OPTIONS","Bounded VPK directory and exact relative lookup required");
 const buf=guardedFile(filepath);
 if(!buf)return {available:false,found:[],treeRecords:0};
 if(buf.readUInt32LE(0)!==0x55aa1234)
  throw new VmfError("VPK_SIGNATURE","Not a Source VPK archive header");
 const version=buf.readUInt32LE(4),size=buf.readUInt32LE(8);
 if(![1,2].includes(version)||size<1||size>8*1024*1024)
  throw new VmfError("VPK_HEADER","Unsupported VPK tree size/version");
 const begin=version===1?12:28,end=begin+size;
 if(end>buf.length)throw new VmfError("VPK_TRUNCATED","VPK directory tree beyond disk bytes");
 const want=new Set(wanted),found=new Map(),matchingModels=[];
 let modelCount=0;
 let at=begin,records=0;
 while(at<end){
  const ext=cstr(buf,at,end);at=ext.next;
  if(!ext.value)break;
  while(at<end){
   const folder=cstr(buf,at,end);at=folder.next;
   if(!folder.value)break;
   while(at<end){
    const entry=cstr(buf,at,end);at=entry.next;
    if(!entry.value)break;
    if(at+18>end)throw new VmfError("VPK_RECORD_TRUNCATED","Missing full Valve VPK record");
    const crc=buf.readUInt32LE(at),preload=buf.readUInt16LE(at+4),
     archive=buf.readUInt16LE(at+6),offset=buf.readUInt32LE(at+8),
     length=buf.readUInt32LE(at+12),delimiter=buf.readUInt16LE(at+16);
    at+=18;
    if(delimiter!==0xffff||at+preload>end)
     throw new VmfError("VPK_RECORD_INVALID","Bad Valve VPK record footer or preload");
    const path=(folder.value===" "?"" :folder.value+"/")+
      entry.value+(ext.value===" "?"" :"."+ext.value);
    const key=path.replaceAll("\\","/").toLowerCase();
    if(ext.value==="mdl"){
     modelCount++;
     if(modelFragment!==null&&key.includes(modelFragment)&&matchingModels.length<40)
      matchingModels.push(key);
    }
    if(want.has(key))found.set(key,{path:key,crc32:crc,
      archiveIndex:archive,entryLength:length,preloadBytes:preload,
      hasReference:archive===0x7fff||archive<4096,offset});
    records++;if(records>400000)throw new VmfError("VPK_RECORD_BUDGET","Too many archive entries");
    at+=preload;
   }
  }
 }
 return {available:true,version,treeRecords:records,
  found:[...found.values()],requested:wanted,
  modelCount,matchingModels,
  directoryOnlyNoArchiveDataRead:true};
}
export function auditExistingPropAsset(modelPath,{
 roots=allowedRoots
}={}){
 if(typeof modelPath!=="string"||!modelPattern.test(modelPath)||
    modelPath.includes("..")||modelPath.includes("//"))
  throw new VmfError("MODEL_ASSET_PATH","Source-relative .mdl path required");
 if(!Array.isArray(roots)||roots.length<1||roots.length>3||
    roots.some(root=>!allowedRoots.includes(root)))
  throw new VmfError("MODEL_ASSET_ROOT","Fixed trusted read-only Steam content roots only");
 const stem=modelPath.slice(0,-4),extensions=[".mdl",".vvd",".dx90.vtx",".phy"],
  wanted=extensions.map(ext=>stem+ext);
 const locations=[],available=new Set();
 for(const root of roots){
  if(!existsSync(root))continue;
  for(const file of wanted){
   const absolute=join(root,...file.split("/"));
   if(!existsSync(absolute))continue;
   const stat=lstatSync(absolute);
   if(!stat.isFile()||stat.isSymbolicLink())
    throw new VmfError("MODEL_ASSET_REDIRECT","Do not follow game content links");
   available.add(file);
   locations.push({asset:file,source:"REGULAR_LOOSE_GAME_FILE",
     bytes:stat.size,root});
  }
  const dirs=["garrysmod_dir.vpk","cstrike_pak_dir.vpk","hl2_pak_dir.vpk"];
  for(const dir of dirs){
   const location=join(root,dir);
   if(!existsSync(location))continue;
   const index=indexValveVpkDirectory(location,{wanted});
   for(const entry of index.found){
    if(!entry.hasReference||entry.entryLength===0&&entry.preloadBytes===0)continue;
    available.add(entry.path);
    locations.push({asset:entry.path,source:"VALVE_VPK_DIRECTORY_ENTRY",
     archive:dir,archiveIndex:entry.archiveIndex,
     bytes:entry.entryLength+entry.preloadBytes,root});
   }
  }
 }
 const files=Object.fromEntries(extensions.map(ext=>[ext,available.has(stem+ext)]));
 return {schema:"source1-prop-game-assets-directory-audit-v1",modelPath,
  contentRootsInspected:roots,components:files,
  modelFilePresent:files[".mdl"],renderDataReferencesPresent:
    files[".mdl"]&&files[".vvd"]&&files[".dx90.vtx"],
  phyFilePresent:files[".phy"],locations,
  contentAssetBytesNotParsed:true,actualVpkArchivesNotOpened:true,
  gameMountBehaviorNotVerified:true,
  mdlGeometryBoundsUnverified:true,phyCollisionGeometryUnverified:true,
  actualSourceRuntimeVerified:false};
}
