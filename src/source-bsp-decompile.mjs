/** P9-A: turn a compiled Source BSP (v19 or v20) back into editable VMF text.
 *
 * The R365 capability manifest records `bsp-decompile` as a gap: every input
 * contract in this repository accepted VMF bytes, so a map that exists only as
 * a published `.bsp` could not be opened at all. This module closes that read
 * direction for the world model plus point and brush entities, using the same
 * primitives the rest of the product already trusts:
 *
 *  - the BSP tree decides which brushes belong to the world and to each inline
 *    model, instead of guessing from bounding boxes;
 *  - material names come from the string table (lumps 43/44), never from a
 *    fixed offset into the texdata lump, because the texdata record changed
 *    shape between engine branches;
 *  - VMF planes are re-derived from each brush's own vertices with the winding
 *    the VMF loader requires (the three-point normal points into the solid),
 *    which is the opposite of the BSP's outward normal. `BSP_DECOMPILE_PLANE_WINDING`
 *    is checked for every face before a byte is emitted.
 *
 * Deliberately not claimed: displacements, detail sprites, VTF/VMT decoding,
 * UV fidelity beyond the stored texture vectors, BSP v21 and later geometry,
 * and any runtime-derived state. Each of those is reported, never skipped
 * silently. (R367 measured that a v21 CS:GO map still carries a readable
 * Source 1 entity lump; that is a separate reader, not this geometry decoder.)
 *
 * v19 support means the leaf record is read at its own stride: v19 stores a
 * 56-byte leaf, v20 a 32-byte one, and every other record this decoder reads is
 * identical between the two revisions. A v19 leaf read at 32 bytes lands on
 * half-record boundaries, which is why a version check alone mis-parses the
 * brush index list instead of failing.
 */
import {createHash} from "node:crypto";
import {mkdirSync, writeFileSync} from "node:fs";
import {dirname, isAbsolute, join, relative, resolve} from "node:path";
import {inflateRawSync} from "node:zlib";
import {VmfError} from "./vmf-lossless.mjs";
import {displacementBaseSolid,displacementDispinfoLines,readBspDisplacements} from "./source-bsp-displacement-restore.mjs";
import {decompressBspBuffer,decompressSourceLzma,decompressZipLzmaEntry,extractLzmaZipArchiveToDir,isSafePakRelativePath} from "./formats/lzma.mjs";

export const SOURCE1_BSP_DECOMPILE_SCHEMA="source1-bsp-decompile-v1";

/** Source 1 BSP revisions this decoder can read: v19 (older CS:S), v20 (CS:S/GMod/HL2),
 * and v21 (CS:GO). Plane, texinfo, texdata, model, node, brush, brushside, and entity
 * records are layout-compatible across v19..v21 (only v19 leaf stride is 56 vs 32). */
export const SOURCE1_BSP_VERSIONS=Object.freeze([19,20,21]);

/** Lump indices this decoder reads. Record layouts follow Source 1 bspfile.h. */
export const BSP_DECOMPILE_LUMPS=Object.freeze({
 ENTITIES:0,PLANES:1,TEXDATA:2,NODES:5,TEXINFO:6,FACES:7,LEAVES:10,MODELS:14,
 LEAFBRUSHES:17,BRUSHES:18,BRUSHSIDES:19,DISPINFO:26,GAME_LUMP:35,PAKFILE:40,
 CUBEMAPS:42,TEXDATA_STRING_DATA:43,TEXDATA_STRING_TABLE:44});

const PLANE_BYTES=20, NODE_BYTES=32, LEAF_BYTES=32, LEAF_BYTES_V19=56, MODEL_BYTES=48;
const BRUSH_BYTES=12, BRUSHSIDE_BYTES=8, TEXINFO_BYTES=72, TEXDATA_BYTES=32;
const MAX_BSP_BYTES=512*1024*1024;
const MAX_VMF_OUTPUT_BYTES=128*1024*1024;
const MAX_MODEL_DEPTH=4096;
const MAX_BRUSHES=65536;
const SPRP_ID=0x73707270;
const E=0.0001;
const CONTENTS_SOLID=0x1, CONTENTS_WINDOW=0x2, CONTENTS_GRATE=0x8, CONTENTS_SLIME=0x10;
const CONTENTS_WATER=0x20, CONTENTS_BLOCKLOS=0x40, CONTENTS_OPAQUE=0x80;
const CONTENTS_AREAPORTAL=0x8000, CONTENTS_PLAYERCLIP=0x10000;
const CONTENTS_MONSTERCLIP=0x20000, CONTENTS_ORIGIN=0x1000000, CONTENTS_DETAIL=0x8000000;
const CONTENTS_TRANSLUCENT=0x10000000, CONTENTS_LADDER=0x20000000;
const SURF_SKY2D=0x0002, SURF_SKY=0x0004, SURF_NODRAW=0x0080, SURF_HINT=0x0100, SURF_SKIP=0x0200;
const VALID_WORLD_CONTENTS=CONTENTS_SOLID|CONTENTS_WINDOW|CONTENTS_GRATE|CONTENTS_SLIME|CONTENTS_WATER|CONTENTS_BLOCKLOS|CONTENTS_OPAQUE|CONTENTS_AREAPORTAL|CONTENTS_PLAYERCLIP|CONTENTS_MONSTERCLIP|CONTENTS_TRANSLUCENT|CONTENTS_LADDER;

/**
 * Declarative Source 1 / CS:GO tool-texture restoration table aligned with
 * BSPSource's ToolTextureMatcher (BrushFlag + SurfaceFlag semantics).
 * Every pure-invisible brush side is resolved from its compiled physical
 * contents & surface flags rather than relying on fragile shared clip texinfo names.
 */
export const SOURCE1_INVISIBLE_TOOL_TEXTURES=Object.freeze(new Set([
 "TOOLS/TOOLSNODRAW",
 "TOOLS/TOOLSPLAYERCLIP",
 "TOOLS/TOOLSCLIP",
 "TOOLS/TOOLSGRENADECLIP",
 "TOOLS/TOOLSNPCCLIP",
 "TOOLS/TOOLSINVISIBLE",
 "TOOLS/TOOLSINVISIBLELADDER",
 "TOOLS/TOOLSAREAPORTAL",
 "TOOLS/TOOLSBLOCKLIGHT",
 "TOOLS/TOOLSBLOCKBULLETS",
 "TOOLS/TOOLSBLOCKBULLETS_CS",
 "TOOLS/TOOLSBLOCK_LOS",
 "TOOLS/TOOLSOCCLUDER",
 "TOOLS/TOOLSDRONECLIP",
 "TOOLS/TOOLSHINT",
 "TOOLS/TOOLSSKIP",
]));

export const SOURCE1_TOOL_TEXTURE_RULES=Object.freeze([
 { id:"areaportal", material:"TOOLS/TOOLSAREAPORTAL", reqContents:CONTENTS_AREAPORTAL, forbidContents:0, overrideAnyInvisible:true },
 { id:"ladder", material:"TOOLS/TOOLSINVISIBLELADDER", reqContents:CONTENTS_LADDER, forbidContents:0, overrideAnyInvisible:true },
 { id:"clip_both", material:"TOOLS/TOOLSCLIP", reqContents:CONTENTS_PLAYERCLIP|CONTENTS_MONSTERCLIP, forbidContents:0, overrideAnyInvisible:false },
 { id:"playerclip", material:"TOOLS/TOOLSPLAYERCLIP", reqContents:CONTENTS_PLAYERCLIP, forbidContents:CONTENTS_MONSTERCLIP, overrideAnyInvisible:false },
 { id:"npcclip", material:"TOOLS/TOOLSNPCCLIP", reqContents:CONTENTS_MONSTERCLIP, forbidContents:CONTENTS_PLAYERCLIP, overrideAnyInvisible:false },
 { id:"block_los", material:"TOOLS/TOOLSBLOCK_LOS", reqContents:CONTENTS_BLOCKLOS, forbidContents:CONTENTS_SOLID, overrideAnyInvisible:false },
 { id:"blocklight", material:"TOOLS/TOOLSBLOCKLIGHT", reqContents:CONTENTS_OPAQUE, forbidContents:CONTENTS_SOLID|CONTENTS_TRANSLUCENT, overrideAnyInvisible:false },
 { id:"detail_solid_clip", material:"TOOLS/TOOLSPLAYERCLIP", reqContents:CONTENTS_DETAIL|CONTENTS_SOLID, forbidContents:0, overrideAnyInvisible:false },
]);

/**
 * Resolve the canonical Source 1 tool texture for a decompiled brushside from
 * compiled `(brushContents, surfFlags, resolvedName, allInvisible)`.
 */
export function resolveDecompiledToolTexture(brushContents,surfFlags,resolvedName,allInvisible=false){
 const raw=typeof resolvedName==="string"?resolvedName:"";
 const upper=raw.toUpperCase();

 // Per-side SURF_* restoration for missing/nodraw faces (works on both sky walls & hint/skip)
 if(!raw||upper==="TOOLS/TOOLSNODRAW"){
  if(surfFlags&SURF_SKY2D)return "TOOLS/TOOLSSKYBOX2D";
  if(surfFlags&SURF_SKY)return "TOOLS/TOOLSSKYBOX";
 }
 if(allInvisible&&(!raw||SOURCE1_INVISIBLE_TOOL_TEXTURES.has(upper))){
  if(surfFlags&SURF_HINT)return "TOOLS/TOOLSHINT";
  if(surfFlags&SURF_SKIP)return "TOOLS/TOOLSSKIP";
 }

 // Only apply brush-level invisible tool rules when the entire brush is invisible;
 // mixed visible+clip brushes (e.g. CS:GO func_physbox/func_rotating vehicle hulls)
 // keep TOOLS/TOOLSNODRAW on hidden backsides so VBSP never strips visible faces.
 if(!allInvisible)return raw||DEFAULT_MATERIAL;

 for(const rule of SOURCE1_TOOL_TEXTURE_RULES){
  if((brushContents&rule.reqContents)!==rule.reqContents)continue;
  if(rule.forbidContents&&((brushContents&rule.forbidContents)!==0))continue;
  if(!raw||upper==="TOOLS/TOOLSNODRAW")return rule.material;
  if(rule.overrideAnyInvisible&&SOURCE1_INVISIBLE_TOOL_TEXTURES.has(upper))return rule.material;
  return raw;
 }
 return raw||DEFAULT_MATERIAL;
}
/**
 * Strip VBSP-generated env_cubemap patch wrapper from a BSP texdata material name:
 *   `maps/<mapname>/<base_material>_<x>_<y>_<z>` -> `<base_material>`
 * Prevents recursive `maps/<new>/maps/<old>/...` path overflow (>128 chars) on recompile.
 */
export function stripBspCubemapPatchMaterial(rawName){
 if(typeof rawName!=="string"||!rawName)return rawName;
 let cur=rawName.replaceAll("\\","/").trim();
 const re=/^maps\/[^/]+\/(.+)_-?\d+_-?\d+_-?\d+$/i;
 for(let guard=0;guard<4;guard++){
  const m=cur.match(re);
  if(!m)break;
  cur=m[1];
 }
 return cur;
}

const DEFAULT_MATERIAL="TOOLS/TOOLSNODRAW";

/** Bytes per leaf record. v20 stores a 32-byte record; v19 stores 56. The two
 * fields this decoder reads sit at the same offsets in both: +24 is the first
 * leafbrush index and +26 is how many follow. */
export const bspLeafStride=version=>version===19?LEAF_BYTES_V19:LEAF_BYTES;

const round=n=>{
 if(!Number.isFinite(n))throw new VmfError("BSP_DECOMPILE_NUMBER","Non-finite coordinate in BSP geometry");
 const v=Number(n.toFixed(6));
 return v===0?0:v;
};
/** VBSP's own VMF reader is stricter than the editor's: it rejects whitespace
 * between the parenthesis and the first coordinate, so the emitted form is the
 * compact `(x y z)` spelling every recorded candidate in this repository uses. */
const pointText=p=>`(${round(p[0])} ${round(p[1])} ${round(p[2])})`;
const escapeVmf=text=>String(text).replace(/\\/g,"\\\\").replace(/"/g,'\\"');

const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const len=a=>Math.hypot(a[0],a[1],a[2]);

/* ---------------------------------------------------------------- reading */

/**
 * Detect and normalize a uniform positive lump-offset drift caused by third-party
 * BSP entity-lump editors that insert N padding bytes after LUMP_ENTITIES without
 * bumping fileofs of subsequent lumps (1..63). Strictly fail-closed: only repairs
 * when original tree/pakfile validation fails AND shifting all post-LUMP_0 lumps
 * by `buffer.length - maxLumpEnd` yields 0 out-of-range node/model indices and a
 * valid PK\x03\x04 pakfile signature (when LUMP_PAKFILE is present).
 */
export function repairShiftedBspLumpOffsets(buffer){
 if(!Buffer.isBuffer(buffer)||buffer.length<1036||buffer.toString("ascii",0,4)!=="VBSP")
  return {repaired:false,delta:0,shiftedCount:0,buffer};
 const version=buffer.readInt32LE(4);
 if(!SOURCE1_BSP_VERSIONS.includes(version))
  return {repaired:false,delta:0,shiftedCount:0,buffer};
 const lumps=[];
 let maxEnd=0;
 for(let i=0;i<64;i++){
  const start=buffer.readInt32LE(8+i*16),length=buffer.readInt32LE(12+i*16);
  if(start<0||length<0||start>buffer.length||length>buffer.length-start)
   return {repaired:false,delta:0,shiftedCount:0,buffer};
  lumps.push({start,length});
  if(length>0&&start+length>maxEnd)maxEnd=start+length;
 }
 const delta=buffer.length-maxEnd;
 if(delta<=0||delta>64)return {repaired:false,delta:0,shiftedCount:0,buffer};
 const leafStride=bspLeafStride(version);
 const countTreeErrors=(offsetFor)=>{
  const nl=lumps[5],ll=lumps[10],ml=lumps[14];
  const nNodes=Math.floor(nl.length/NODE_BYTES);
  const nLeaves=Math.floor(ll.length/leafStride);
  const nModels=Math.floor(ml.length/MODEL_BYTES);
  if(nNodes===0||nModels===0)return 0;
  let bad=0;
  const nStart=offsetFor(5);
  for(let i=0;i<nNodes;i++){
   const o=nStart+i*NODE_BYTES;
   for(const c of [buffer.readInt32LE(o+4),buffer.readInt32LE(o+8)])
    if(c>=nNodes||(c<0&&(-1-c)>=nLeaves))bad++;
  }
  const mStart=offsetFor(14);
  for(let i=0;i<nModels;i++){
   const h=buffer.readInt32LE(mStart+i*MODEL_BYTES+36);
   if(h>=nNodes||(h<0&&(-1-h)>=nLeaves))bad++;
  }
  return bad;
 };
 const pak=lumps[40];
 const hasValidPakAt=pos=>pak.length<22||(pos+4<=buffer.length&&buffer.readUInt32LE(pos)===0x04034b50);
 const badBefore=countTreeErrors(i=>lumps[i].start);
 const pakOkBefore=hasValidPakAt(pak.start);
 if(badBefore===0&&pakOkBefore)return {repaired:false,delta:0,shiftedCount:0,buffer};
 const splitOffset=lumps[0].length>0?lumps[0].start+lumps[0].length:1036;
 const shiftedStart=i=>(i>0&&lumps[i].length>0&&lumps[i].start>=splitOffset)?lumps[i].start+delta:lumps[i].start;
 for(let i=0;i<64;i++){
  const s=shiftedStart(i);
  if(s+lumps[i].length>buffer.length)return {repaired:false,delta:0,shiftedCount:0,buffer};
 }
 if(!hasValidPakAt(shiftedStart(40)))return {repaired:false,delta:0,shiftedCount:0,buffer};
 if(countTreeErrors(shiftedStart)!==0)return {repaired:false,delta:0,shiftedCount:0,buffer};
 const patched=Buffer.from(buffer);
 let shiftedCount=0;
 for(let i=1;i<64;i++){
  if(lumps[i].length>0&&lumps[i].start>=splitOffset){
   patched.writeInt32LE(lumps[i].start+delta,8+i*16);
   shiftedCount++;
  }
 }
 // LUMP_GAME_LUMP (lump 35) stores absolute file offsets inside each dgamelump_t entry;
 // shift those internal offsets by the same delta so sprp/dprp static props stay intact.
 const gl=lumps[35];
 if(gl&&gl.length>=4){
  const glStart=shiftedStart(35);
  const glCount=patched.readInt32LE(glStart);
  if(glCount>0&&glCount<64&&glStart+4+glCount*16<=patched.length){
   for(let j=0;j<glCount;j++){
    const entryPos=glStart+4+j*16;
    const subOfs=patched.readInt32LE(entryPos+8);
    const subLen=patched.readInt32LE(entryPos+12);
    if(subLen>0&&subOfs>=splitOffset&&subOfs+delta+subLen<=patched.length){
     patched.writeInt32LE(subOfs+delta,entryPos+8);
    }
   }
  }
 }
 return {repaired:true,delta,shiftedCount,buffer:patched};
}

function readLumps(buffer){
 if(buffer.length<1036)throw new VmfError("BSP_DECOMPILE_BSP_SIZE","Input is not a bounded Source BSP");
 if(buffer.toString("ascii",0,4)!=="VBSP")
  throw new VmfError("BSP_DECOMPILE_BSP_MAGIC","Expected a VBSP header");
 const version=buffer.readInt32LE(4);
 if(!SOURCE1_BSP_VERSIONS.includes(version))
  throw new VmfError("BSP_DECOMPILE_BSP_VERSION",
   "Only Source 1 BSP v19, v20 and v21 can be decompiled; got v"+version);
 const lumps=[];
 for(let i=0;i<64;i++){
  const start=buffer.readInt32LE(8+i*16),length=buffer.readInt32LE(12+i*16);
  if(start<0||length<0||start>buffer.length||length>buffer.length-start)
   throw new VmfError("BSP_DECOMPILE_BSP_LUMP","Lump "+i+" has an invalid boundary");
  lumps.push({start,length});
 }
 return {version,lumps};
}
const rowsOf=(lump,size)=>Math.floor(lump.length/size);

function readPlanes(buffer,lump){
 const n=rowsOf(lump,PLANE_BYTES),out=new Array(n);
 for(let i=0;i<n;i++){
  const o=lump.start+i*PLANE_BYTES;
  out[i]={normal:[buffer.readFloatLE(o),buffer.readFloatLE(o+4),buffer.readFloatLE(o+8)],
   dist:buffer.readFloatLE(o+12)};
 }
 return out;
}
function readTexinfo(buffer,lump){
 const n=rowsOf(lump,TEXINFO_BYTES),out=new Array(n);
 for(let i=0;i<n;i++){
  const o=lump.start+i*TEXINFO_BYTES;
  const lx=buffer.readFloatLE(o+32),ly=buffer.readFloatLE(o+36),lz=buffer.readFloatLE(o+40);
  const lLen=Math.hypot(lx,ly,lz);
  const lightmapScale=lLen>1e-6?Math.max(1,Math.min(128,Math.round(1/lLen))):16;
  out[i]={s:[buffer.readFloatLE(o),buffer.readFloatLE(o+4),buffer.readFloatLE(o+8),buffer.readFloatLE(o+12)],
   t:[buffer.readFloatLE(o+16),buffer.readFloatLE(o+20),buffer.readFloatLE(o+24),buffer.readFloatLE(o+28)],
   lightmapScale,
   flags:buffer.readInt32LE(o+64),texdata:buffer.readInt32LE(o+68)};
 }
 return out;
}

const OVERLAY_BYTES=352;
/** Read LUMP_OVERLAYS (lump 45, 352 bytes per doverlay_t) so all decals/signs/markers survive decompile. */
function readOverlays(buffer,lump){
 if(!lump||lump.length<OVERLAY_BYTES)return [];
 const n=rowsOf(lump,OVERLAY_BYTES),out=new Array(n);
 for(let i=0;i<n;i++){
  const o=lump.start+i*OVERLAY_BYTES;
  const id=buffer.readInt32LE(o);
  const texInfo=buffer.readInt16LE(o+4);
  const faceCountAndRenderOrder=buffer.readUInt16LE(o+6);
  const renderOrder=(faceCountAndRenderOrder>>14)&0x3;
  // ofaces[64] = 256 bytes at +8..+263
  const u0=buffer.readFloatLE(o+264),u1=buffer.readFloatLE(o+268);
  const v0=buffer.readFloatLE(o+272),v1=buffer.readFloatLE(o+276);
  const uvPoints=[];
  for(let k=0;k<4;k++){
   const po=o+280+k*12;
   uvPoints.push([buffer.readFloatLE(po),buffer.readFloatLE(po+4),buffer.readFloatLE(po+8)]);
  }
  const origin=[buffer.readFloatLE(o+328),buffer.readFloatLE(o+332),buffer.readFloatLE(o+336)];
  const basisNormal=[buffer.readFloatLE(o+340),buffer.readFloatLE(o+344),buffer.readFloatLE(o+348)];
  out[i]={id,texInfo,renderOrder,u:[u0,u1],v:[v0,v1],uvPoints,origin,basisNormal};
 }
 return out;
}
function readTexdata(buffer,lump){
 const n=rowsOf(lump,TEXDATA_BYTES),out=new Array(n);
 for(let i=0;i<n;i++){
  const o=lump.start+i*TEXDATA_BYTES;
  out[i]={nameStringTableID:buffer.readInt32LE(o+12),
   width:buffer.readInt32LE(o+16),height:buffer.readInt32LE(o+20)};
 }
 return out;
}
function readStringTable(buffer,dataLump,tableLump){
 if(!dataLump.length||!tableLump.length)return [];
 const bytes=buffer.subarray(dataLump.start,dataLump.start+dataLump.length);
 const names=[];
 for(let i=0;i<rowsOf(tableLump,4);i++){
  const offset=buffer.readInt32LE(tableLump.start+i*4);
  if(offset<0||offset>=bytes.length){names.push(null);continue;}
  let end=offset;
  while(end<bytes.length&&bytes[end]!==0)end++;
  names.push(bytes.toString("utf8",offset,end));
 }
 return names;
}
function readBrushes(buffer,lump){
 const n=rowsOf(lump,BRUSH_BYTES),out=new Array(n);
 for(let i=0;i<n;i++){
  const o=lump.start+i*BRUSH_BYTES;
  out[i]={firstside:buffer.readInt32LE(o),numsides:buffer.readInt32LE(o+4),
   contents:buffer.readInt32LE(o+8)};
 }
 return out;
}
function readBrushSides(buffer,lump){
 const n=rowsOf(lump,BRUSHSIDE_BYTES),out=new Array(n);
 for(let i=0;i<n;i++){
  const o=lump.start+i*BRUSHSIDE_BYTES;
  // Source 1 BSP v20/v21 dbrushside_t stores two uint8 flags at +6 and +7:
  // +6 = bevel (collision helper plane), +7 = thin (valid thin-brush face!).
  // Reading int16LE conflates thin=1 (256) with bevel!=0 and destroys thin walls.
  out[i]={planenum:buffer.readUInt16LE(o),texinfo:buffer.readInt16LE(o+2),
   dispinfo:buffer.readInt16LE(o+4),bevel:buffer.readUInt8(o+6),thin:buffer.readUInt8(o+7)};
 }
 return out;
}
function readModels(buffer,lump){
 const n=rowsOf(lump,MODEL_BYTES),out=new Array(n);
 for(let i=0;i<n;i++){
  const o=lump.start+i*MODEL_BYTES;
  out[i]={mins:[buffer.readFloatLE(o),buffer.readFloatLE(o+4),buffer.readFloatLE(o+8)],
   maxs:[buffer.readFloatLE(o+12),buffer.readFloatLE(o+16),buffer.readFloatLE(o+20)],
   headnode:buffer.readInt32LE(o+36)};
 }
 return out;
}
function readNodes(buffer,lump){
 const n=rowsOf(lump,NODE_BYTES),out=new Array(n);
 for(let i=0;i<n;i++){
  const o=lump.start+i*NODE_BYTES;
  // Source 1 stores both children as 32-bit indices even where the historical
  // layout drew them as shorts. Reading shorts here does not fail, it recurses
  // into nonsense, so the width is pinned here and asserted by the test.
  out[i]={planenum:buffer.readInt32LE(o),
   children:[buffer.readInt32LE(o+4),buffer.readInt32LE(o+8)]};
 }
 return out;
}
function readLeaves(buffer,lump,stride){
 const n=rowsOf(lump,stride),out=new Array(n);
 for(let i=0;i<n;i++){
  const o=lump.start+i*stride;
  out[i]={planenum:buffer.readInt32LE(o),
   firstleafbrush:buffer.readUInt16LE(o+24),
   numleafbrushes:buffer.readUInt16LE(o+26)};
 }
 return out;
}
function readLeafBrushes(buffer,lump){
 const n=rowsOf(lump,2),out=new Uint16Array(n);
 for(let i=0;i<n;i++)out[i]=buffer.readUInt16LE(lump.start+i*2);
 return out;
}

/** Read Game Lump 35 (`sprp` static props, v4..v11) from a Source 1 BSP buffer. */
export function readBspStaticProps(buffer,lumps){
 const gl=lumps[BSP_DECOMPILE_LUMPS.GAME_LUMP];
 if(!gl||gl.length<4)return {version:null,models:[],props:[],warnings:[]};
 const warnings=[];
 const base=gl.start,end=gl.start+gl.length;
 const lumpCount=buffer.readInt32LE(base);
 if(lumpCount<=0||lumpCount>128||base+4+lumpCount*16>end)
  return {version:null,models:[],props:[],warnings};
 let sprp=null;
 for(let i=0;i<lumpCount;i++){
  const o=base+4+i*16;
  const id=buffer.readInt32LE(o);
  if(id===SPRP_ID){
   sprp={flags:buffer.readUInt16LE(o+4),version:buffer.readUInt16LE(o+6),
    fileofs:buffer.readInt32LE(o+8),filelen:buffer.readInt32LE(o+12)};
   break;
  }
 }
 if(!sprp||sprp.filelen<=0)return {version:null,models:[],props:[],warnings};
 const isCompressed=(sprp.flags&0x1)!==0;
 const sliceEnd=isCompressed?end:(sprp.fileofs+sprp.filelen);
 if(sprp.fileofs<0||sprp.fileofs>buffer.length||sliceEnd>buffer.length||sliceEnd<sprp.fileofs){
  warnings.push({code:"BSP_DECOMPILE_SPRP_BOUNDS",detail:"sprp game lump lies outside BSP buffer"});
  return {version:sprp.version,models:[],props:[],warnings};
 }
 let data=buffer.subarray(sprp.fileofs,sliceEnd);
 if(isCompressed&&data.length>=4&&data.toString("ascii",0,4)==="LZMA"){
  const dec=decompressSourceLzma(data);
  if(dec.ok&&dec.data){
   data=dec.data;
  }else{
   warnings.push({code:"BSP_DECOMPILE_SPRP_LZMA",
    detail:`sprp v${sprp.version} LZMA decompress failed (${dec.error}); static props skipped`});
   return {version:sprp.version,models:[],props:[],warnings};
  }
 }
 let pos=0;
 if(pos+4>data.length)return {version:sprp.version,models:[],props:[],warnings};
 const dictCount=data.readInt32LE(pos);pos+=4;
 if(dictCount<0||dictCount>65536||pos+dictCount*128>data.length)
  return {version:sprp.version,models:[],props:[],warnings};
 const models=[];
 for(let i=0;i<dictCount;i++){
  const slice=data.subarray(pos+i*128,pos+(i+1)*128);
  const nul=slice.indexOf(0);
  models.push(slice.toString("utf8",0,nul>=0?nul:128).replaceAll("\\","/"));
 }
 pos+=dictCount*128;
 if(pos+4>data.length)return {version:sprp.version,models,props:[],warnings};
 const leafCount=data.readInt32LE(pos);pos+=4;
 if(leafCount<0||leafCount>2000000||pos+leafCount*2>data.length)
  return {version:sprp.version,models,props:[],warnings};
 pos+=leafCount*2;
 if(pos+4>data.length)return {version:sprp.version,models,props:[],warnings};
 const propCount=data.readInt32LE(pos);pos+=4;
 if(propCount<=0||propCount>100000)return {version:sprp.version,models,props:[],warnings};
 const remaining=data.length-pos;
 const stride=Math.floor(remaining/propCount);
 if(stride<56){
  warnings.push({code:"BSP_DECOMPILE_SPRP_STRIDE",detail:`Unexpected sprp stride ${stride}B`});
  return {version:sprp.version,models,props:[],warnings};
 }
 const props=[];
 const hasUniformScale=(sprp.version===11&&stride===80&&remaining===propCount*80);
 for(let i=0;i<propCount;i++){
  const o=pos+i*stride;
  const origin=[data.readFloatLE(o),data.readFloatLE(o+4),data.readFloatLE(o+8)];
  const angles=[data.readFloatLE(o+12),data.readFloatLE(o+16),data.readFloatLE(o+20)];
  const propType=data.readUInt16LE(o+24);
  const solid=data.readUInt8(o+30);
  const flags=data.readUInt8(o+31);
  const skin=data.readInt32LE(o+32);
  const fadeMinDist=data.readFloatLE(o+36);
  const fadeMaxDist=data.readFloatLE(o+40);
  const fadeScale=stride>=60?data.readFloatLE(o+56):1;
  const rawScale=hasUniformScale?data.readFloatLE(o+76):1;
  const uniformScale=(Number.isFinite(rawScale)&&rawScale>0.01&&rawScale<100)?rawScale:1;
  const model=models[propType]??null;
  if(!model||!origin.every(Number.isFinite)||!angles.every(Number.isFinite))continue;
  props.push({model,origin,angles,skin,solid,flags,fadeMinDist,fadeMaxDist,fadeScale,uniformScale});
 }
 return {version:sprp.version,models,props,warnings};
}

/** Extract LUMP_PAKFILE (Lump 40) ZIP entries with lowercase forward-slash paths. */
export function extractBspPakfile(bytes,outDir=null,{onlyPaths=null,includeData=false}={}){
 const filterSet=onlyPaths?new Set([...onlyPaths].map((p)=>String(p).replaceAll("\\","/").replace(/^\/+/,"").toLowerCase())):null;
 const buffer=Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes);
 if(buffer.length<1036||buffer.toString("ascii",0,4)!=="VBSP")
  throw new VmfError("BSP_DECOMPILE_BSP_MAGIC","Expected a VBSP header");
 const pakStart=buffer.readInt32LE(8+BSP_DECOMPILE_LUMPS.PAKFILE*16);
 const pakLen=buffer.readInt32LE(12+BSP_DECOMPILE_LUMPS.PAKFILE*16);
 if(pakLen<=0||pakStart<0||pakStart+pakLen>buffer.length)
  return {entryCount:0,writtenCount:0,entries:[],warnings:[]};
 const zip=buffer.subarray(pakStart,pakStart+pakLen);
 let eocd=-1;
 const minEocd=Math.max(0,zip.length-65557);
 for(let i=zip.length-22;i>=minEocd;i--){
  if(zip.readUInt32LE(i)===0x06054b50){eocd=i;break;}
 }
 if(eocd<0)return {entryCount:0,writtenCount:0,entries:[],warnings:[{code:"BSP_PAK_NO_EOCD",detail:"Pakfile lump has no ZIP EOCD"}]};
 const totalEntries=zip.readUInt16LE(eocd+10);
 const cdOffset=zip.readUInt32LE(eocd+16);
 const entries=[];
 const warnings=[];
 let writtenCount=0;
 const absOut=outDir?resolve(outDir):null;

 // Fast single-process path when extracting to disk and the pakfile contains
 // PKWARE LZMA (method 14) entries produced by `bspzip -repack -compress`.
 if(absOut&&!filterSet){
  let scan=cdOffset,hasMethod14=false;
  for(let i=0;i<totalEntries&&scan+46<=zip.length;i++){
   if(zip.readUInt32LE(scan)!==0x02014b50)break;
   if(zip.readUInt16LE(scan+10)===14){hasMethod14=true;break;}
   scan+=46+zip.readUInt16LE(scan+28)+zip.readUInt16LE(scan+30)+zip.readUInt16LE(scan+32);
  }
  if(hasMethod14){
   const batch=extractLzmaZipArchiveToDir(zip,absOut);
   if(batch.ok){
    return {entryCount:batch.entries.length,writtenCount:batch.writtenCount,entries:batch.entries,warnings};
   }
  }
 }

 let cursor=cdOffset;
 for(let i=0;i<totalEntries&&cursor+46<=zip.length;i++){
  if(zip.readUInt32LE(cursor)!==0x02014b50)break;
  const method=zip.readUInt16LE(cursor+10);
  const compSize=zip.readUInt32LE(cursor+20);
  const uncompSize=zip.readUInt32LE(cursor+24);
  const nameLen=zip.readUInt16LE(cursor+28);
  const extraLen=zip.readUInt16LE(cursor+30);
  const commentLen=zip.readUInt16LE(cursor+32);
  const localOff=zip.readUInt32LE(cursor+42);
  const rawName=zip.toString("utf8",cursor+46,cursor+46+nameLen);
  cursor+=46+nameLen+extraLen+commentLen;
  const norm=rawName.replaceAll("\\","/").replace(/^\/+/,"").toLowerCase();
  if(!norm||norm.endsWith("/"))continue;
  if(!isSafePakRelativePath(norm)){
   warnings.push({code:"BSP_PAK_UNSAFE_PATH",detail:norm});
   continue;
  }
  if(filterSet&&!filterSet.has(norm))continue;
  if(localOff+30>zip.length||zip.readUInt32LE(localOff)!==0x04034b50)continue;
  const lhNameLen=zip.readUInt16LE(localOff+26);
  const lhExtraLen=zip.readUInt16LE(localOff+28);
  const dataStart=localOff+30+lhNameLen+lhExtraLen;
  if(dataStart+compSize>zip.length)continue;
  const rawPayload=zip.subarray(dataStart,dataStart+compSize);
  let content=null;
  if(method===0)content=rawPayload;
  else if(method===8){
   try{content=inflateRawSync(rawPayload);}
   catch(err){warnings.push({code:"BSP_PAK_DEFLATE_FAIL",detail:`${norm}: ${err.message}`});continue;}
  }else if(method===14){
   const dec=decompressZipLzmaEntry(rawPayload,uncompSize);
   if(dec.ok&&dec.data)content=dec.data;
   else{warnings.push({code:"BSP_PAK_LZMA_FAIL",detail:`${norm}: ${dec.error}`});continue;}
  }else{
   warnings.push({code:"BSP_PAK_METHOD",detail:`${norm}: unsupported ZIP method ${method}`});
   continue;
  }
  entries.push(includeData?{path:norm,bytes:content.length,data:content}:{path:norm,bytes:content.length});
  if(absOut){
   const target=resolve(absOut,norm);
   const checkRel=relative(absOut,target);
   if(!checkRel||checkRel.startsWith("..")||isAbsolute(checkRel)){
    warnings.push({code:"BSP_PAK_UNSAFE_PATH",detail:norm});
    continue;
   }
   mkdirSync(dirname(target),{recursive:true});
   writeFileSync(target,content);
   writtenCount++;
  }
 }
 return {entryCount:entries.length,writtenCount,entries,warnings};
}

/** Split the entity lump into ordered `{key,value}` pairs per block.
 * Nothing is lowercased: a VMF round-trip has to preserve key spelling, and the
 * BSP lump itself preserves it. */
export function parseBspEntityLump(text){
 const tokens=[];
 let i=0;
 while(i<text.length){
  const ch=text[i];
  if(ch==='"'){
   let j=i+1,value="";
   while(j<text.length&&text[j]!=='"'){
    if(text[j]==="\\"&&j+1<text.length){value+=text[j+1];j+=2;continue;}
    value+=text[j];j++;
   }
   if(j>=text.length)throw new VmfError("BSP_DECOMPILE_ENTITIES","Unterminated string in the BSP entity lump");
   tokens.push({kind:"string",value});
   i=j+1;continue;
  }
  if(ch==="{"){tokens.push({kind:"open"});i++;continue;}
  if(ch==="}"){tokens.push({kind:"close"});i++;continue;}
  i++;
 }
 const blocks=[];
 let current=null,pending=[];
 for(const token of tokens){
  if(token.kind==="open"){
   if(current)throw new VmfError("BSP_DECOMPILE_ENTITIES","Nested entity block in the BSP entity lump");
   current=[];pending=[];
   continue;
  }
  if(token.kind==="close"){
   if(!current)throw new VmfError("BSP_DECOMPILE_ENTITIES","Unbalanced entity block in the BSP entity lump");
   const pairs=[];
   for(let k=0;k+1<pending.length;k+=2)pairs.push({key:pending[k],value:pending[k+1]});
   const unpaired=pending.length%2?pending[pending.length-1]:null;
   const keys={};
   for(const pair of pairs)if(!Object.hasOwn(keys,pair.key))keys[pair.key]=pair.value;
   blocks.push({pairs,keys,unpaired});
   current=null;pending=[];
   continue;
  }
  if(!current)continue;
  pending.push(token.value);
 }
 if(current)throw new VmfError("BSP_DECOMPILE_ENTITIES","Unterminated entity block in the BSP entity lump");
 return blocks;
}

/* -------------------------------------------------------------- geometry */

function planeIntersect(a,b,c){
 const bc=cross(b.normal,c.normal),ca=cross(c.normal,a.normal),ab=cross(a.normal,b.normal);
 const denominator=dot(a.normal,bc);
 if(Math.abs(denominator)<1e-10)return null;
 return [0,1,2].map(i=>(bc[i]*a.dist+ca[i]*b.dist+ab[i]*c.dist)/denominator);
}

/** Rebuild one convex solid from its half-spaces. A BSP plane normal points
 * outward, so "inside" means behind every plane. */
function convexFromPlanes(planes){
 if(planes.length<4||planes.length>128)
  throw new VmfError("BSP_DECOMPILE_BRUSH_FACES","A BSP brush has an unsupported side count");
 const vertices=[];
 for(let i=0;i<planes.length;i++)
  for(let j=i+1;j<planes.length;j++)
   for(let k=j+1;k<planes.length;k++){
    const p=planeIntersect(planes[i],planes[j],planes[k]);
    if(!p)continue;
    if(planes.some(plane=>dot(plane.normal,p)-plane.dist>E))continue;
    if(Math.abs(p[0])>16384||Math.abs(p[1])>16384||Math.abs(p[2])>16384)continue;
    if(!vertices.some(v=>Math.abs(v[0]-p[0])<1e-4&&Math.abs(v[1]-p[1])<1e-4&&Math.abs(v[2]-p[2])<1e-4))
     vertices.push(p);
   }
 if(vertices.length<4)throw new VmfError("BSP_DECOMPILE_BRUSH_OPEN","A BSP brush did not close under its own planes");
 const facePolygons=planes.map((plane,index)=>{
  const on=vertices.filter(v=>Math.abs(dot(plane.normal,v)-plane.dist)<1e-3);
  if(on.length<3)return {index,plane,ring:[]};
  const centroid=[0,1,2].map(i=>on.reduce((s,v)=>s+v[i],0)/on.length);
  let u=sub(on[0],centroid);
  if(len(u)<1e-6)u=[1,0,0];
  const uu=len(u);
  u=u.map(x=>x/uu);
  const w=cross(plane.normal,u);
  const angle=v=>{const d=sub(v,centroid);return Math.atan2(dot(d,w),dot(d,u));};
  return {index,plane,ring:[...on].sort((a,b)=>angle(a)-angle(b))};
 });
 const solid={vertices,faces:facePolygons};
 solid.centroid=[0,1,2].map(i=>vertices.reduce((s,v)=>s+v[i],0)/vertices.length);
 solid.volume=Math.abs(signedVolume(solid));
 if(!(solid.volume>1e-6))throw new VmfError("BSP_DECOMPILE_BRUSH_VOLUME","A BSP brush encloses no volume");
 return solid;
}
function signedVolume(solid){
 let volume=0;
 for(const face of solid.faces){
  const vs=face.ring;
  for(let i=1;i+1<vs.length;i++)volume+=dot(vs[0],cross(vs[i],vs[i+1]))/6;
 }
 return volume;
}

/** Choose three ring points whose cross product points into the solid.
 * VMF stores a plane as three points and treats the half-space the normal
 * points away from as solid, so the winding must reverse the BSP's outward
 * normal. The result is verified against the solid centroid before emitting. */
function facePlanePoints(face,centroid){
 const ring=face.ring;
 if(ring.length<3)throw new VmfError("BSP_DECOMPILE_FACE_DEGENERATE","A face lost its polygon");
 let triple=null,bestArea=0;
 for(let i=1;i+1<ring.length;i++){
  const [a,b,c]=[ring[0],ring[i],ring[i+1]];
  const area=len(cross(sub(b,a),sub(c,a)));
  if(area>bestArea){bestArea=area;triple=[a,b,c];}
 }
 // VBSP FloatPlane uses 32-bit float cross products and aborts on sliver/tiny
 // triangles (`FloatPlane: bad normal`). When the polygon triangle is small
 // (bestArea < 1.0), synthesize 3 wide orthogonal points (128u apart) directly
 // on the exact BSP plane so VBSP always recovers the exact normal cleanly.
 if(!triple||bestArea<1.0){
  const nLen=len(face.plane.normal);
  if(!(nLen>1e-6))throw new VmfError("BSP_DECOMPILE_FACE_DEGENERATE","Plane normal is degenerate");
  const n=face.plane.normal.map(v=>v/nLen);
  const d=face.plane.dist/nLen;
  const ref=Math.abs(n[2])<0.9?[0,0,1]:[1,0,0];
  let u=cross(ref,n);
  const uLen=len(u);
  u=u.map(v=>v/uLen);
  const v=cross(n,u);
  const p0=n.map(c=>c*d);
  const span=128;
  triple=[p0,[p0[0]+u[0]*span,p0[1]+u[1]*span,p0[2]+u[2]*span],[p0[0]+v[0]*span,p0[1]+v[1]*span,p0[2]+v[2]*span]];
 }
 let [a,b,c]=triple;
 if(dot(cross(sub(b,a),sub(c,a)),face.plane.normal)>0){const swap=b;b=c;c=swap;}
 // The VMF normal must point into the solid, so the solid's own centroid has
 // to sit on the positive side of the emitted plane, not the negative one.
 const check=cross(sub(b,a),sub(c,a));
 if(!(dot(check,sub(centroid,a))>0))
  throw new VmfError("BSP_DECOMPILE_PLANE_WINDING","A decompiled face points out of its solid");
 return [a,b,c];
}

/** BSP texture vectors already carry world-unit scale; VMF splits that into a
 * unit axis plus a scalar. Note that in Source 1 dtexinfo_t, vector[3] (shift)
 * is ALREADY in texels (u = dot(pos, vector[0..2]) + vector[3] = dot(pos, axis)/scale + shift),
 * so shift MUST NOT be multiplied by scale. When a brush entity has a non-zero
 * origin, its BSP planes are in local space so moving planes to world space
 * (+origin) requires subtracting dot(vector[0..2], origin) from shift. */
function axisText(vector,origin=null){
 const length=Math.hypot(vector[0],vector[1],vector[2]);
 if(!(length>1e-9))return "[1 0 0 0] 1";
 const scale=1/length;
 const axis=[vector[0]*scale,vector[1]*scale,vector[2]*scale].map(round);
 const originShift=origin?(vector[0]*origin[0]+vector[1]*origin[1]+vector[2]*origin[2]):0;
 return `[${axis[0]} ${axis[1]} ${axis[2]} ${round(vector[3]-originShift)}] ${round(scale)}`;
}

function parseOriginVec(raw){
 if(typeof raw!=="string")return null;
 const parts=raw.trim().split(/\s+/).map(Number);
 if(parts.length!==3||parts.some(n=>!Number.isFinite(n)))return null;
 if(parts[0]===0&&parts[1]===0&&parts[2]===0)return null;
 return parts;
}

/* -------------------------------------------------------------- emitting */

/**
 * Decompile one Source BSP v20 buffer into VMF text.
 *
 * @param {Uint8Array} bytes
 * @param {object} [options]
 * @param {string|null} [options.sourceName] echoed into the report only
 * @returns {{schema:string,vmf:Buffer,report:object}}
 */
export function decompileBspToVmf(bytes,{sourceName=null,includeStaticProps=true,includeDisplacements=false,includeCubemaps=true,extractPakDir=null}={}){
 if(!(bytes instanceof Uint8Array))
  throw new VmfError("BSP_DECOMPILE_BSP_SIZE","A Source BSP byte buffer is required");
 if(bytes.length>MAX_BSP_BYTES)
  throw new VmfError("BSP_DECOMPILE_BSP_SIZE","BSP exceeds the decompile byte budget");
 const rawBuffer=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 const offsetRepair=repairShiftedBspLumpOffsets(rawBuffer);
 const bspUnpack=decompressBspBuffer(offsetRepair.buffer);
 if(!bspUnpack.ok||!bspUnpack.buffer)
  throw new VmfError("BSP_DECOMPILE_LZMA",bspUnpack.error||"Failed to decompress LZMA BSP lumps");
 const buffer=bspUnpack.buffer;
 const {version,lumps}=readLumps(buffer);
 const at=BSP_DECOMPILE_LUMPS;
 const planes=readPlanes(buffer,lumps[at.PLANES]);
 const texinfo=readTexinfo(buffer,lumps[at.TEXINFO]);
 const texdata=readTexdata(buffer,lumps[at.TEXDATA]);
 const strings=readStringTable(buffer,lumps[at.TEXDATA_STRING_DATA],lumps[at.TEXDATA_STRING_TABLE]);
 const brushes=readBrushes(buffer,lumps[at.BRUSHES]);
 const brushSides=readBrushSides(buffer,lumps[at.BRUSHSIDES]);
 const models=readModels(buffer,lumps[at.MODELS]);
 const nodes=readNodes(buffer,lumps[at.NODES]);
 const leaves=readLeaves(buffer,lumps[at.LEAVES],bspLeafStride(version));
 const leafBrushes=readLeafBrushes(buffer,lumps[at.LEAFBRUSHES]);
 let displacementRestore=null;
 const displacementSummary=(()=>{
  try{
   const restore=readBspDisplacements(buffer);
   displacementRestore=restore;
   const stats=restore.stats;
   return {declaredFaces:stats.declaredFaces,restoredFaces:stats.restoredFaces,
    failedFaces:stats.failedFaces,vertices:stats.displacementVertices,
    triangles:stats.displacementTriangles,standableTriangles:stats.standableTriangles,
    standableAreaSqUnits:stats.standableAreaSqUnits,
    surfaceAreaSqUnits:stats.surfaceAreaSqUnits,
    warningCodes:[...new Set(restore.warnings.map(row=>row.code))].sort(),
    writtenToVmf:false,emittedFaces:0,error:null};
  }catch(error){
   if(!(error instanceof VmfError))throw error;
   return {declaredFaces:null,restoredFaces:null,failedFaces:null,vertices:null,
    triangles:null,standableTriangles:null,standableAreaSqUnits:null,
    surfaceAreaSqUnits:null,warningCodes:[error.code],writtenToVmf:false,emittedFaces:0,
    error:{code:error.code,detail:error.message}};
  }
 })();
 if(!models.length)throw new VmfError("BSP_DECOMPILE_BSP_MODELS","BSP has no model lump");
 if(brushes.length>MAX_BRUSHES)
  throw new VmfError("BSP_DECOMPILE_BRUSH_BUDGET","BSP carries more brushes than this decoder accepts");

 const warnings=[];
 if(offsetRepair.repaired){
  warnings.push({code:"BSP_DECOMPILE_LUMP_OFFSET_SHIFT_REPAIRED",
   detail:`Repaired uniform +${offsetRepair.delta} byte lump-offset drift across ${offsetRepair.shiftedCount} post-entity lumps`});
 }
 if(displacementSummary.declaredFaces>0&&!includeDisplacements){
  const measured=displacementSummary.restoredFaces>0;
  warnings.push({code:"BSP_DECOMPILE_DISPLACEMENT",
   detail:measured
    ?`${displacementSummary.restoredFaces} of ${displacementSummary.declaredFaces} declared `+
     `displacement face(s) / ${displacementSummary.vertices} vertices are in the BSP but not `+
     "in this VMF: no dispinfo block is written, so the surfaces cannot be walked on after a recompile"
    :`${displacementSummary.declaredFaces} displacement face(s) are declared by the BSP but none `+
     `could be restored (${displacementSummary.failedFaces} failed); nothing in this VMF `+
     "stands for them and no dispinfo block is written"});
 }
 const materialOf=(sideIndex,origin=null,brushContents=0,allInvisible=false)=>{
  const side=brushSides[sideIndex];
  if(!side)throw new VmfError("BSP_DECOMPILE_BRUSH_SIDE","Brush side index out of range");
  if(side.texinfo<0){
   const mat=resolveDecompiledToolTexture(brushContents,0,"",allInvisible);
   return {material:mat,uaxis:"[1 0 0 0] 1",vaxis:"[0 -1 0 0] 1",lightmapScale:16};
  }
  const info=texinfo[side.texinfo];
  if(!info)throw new VmfError("BSP_DECOMPILE_TEXINFO","Brush side names a missing texinfo record");
  const data=texdata[info.texdata];
  const rawName=data?strings[data.nameStringTableID]:null;
  const name=rawName?stripBspCubemapPatchMaterial(rawName):null;
  const mat=resolveDecompiledToolTexture(brushContents,info.flags||0,name||"",allInvisible);
  return {material:mat,uaxis:axisText(info.s,origin),vaxis:axisText(info.t,origin),lightmapScale:info.lightmapScale||16};
 };

 const brushesOfModel=headnode=>{
  const found=new Set();
  const seenNodes=new Set();
  const stack=[[headnode,0]];
  while(stack.length>0){
   const [node,depth]=stack.pop();
   if(depth>MAX_MODEL_DEPTH)throw new VmfError("BSP_DECOMPILE_TREE_DEPTH","BSP tree exceeds the depth budget");
   if(node<0){
    const leaf=leaves[-1-node];
    if(!leaf)throw new VmfError("BSP_DECOMPILE_TREE_LEAF","BSP tree points at a missing leaf");
    for(let i=0;i<leaf.numleafbrushes;i++){
     const brushIndex=leafBrushes[leaf.firstleafbrush+i];
     if(brushIndex===undefined)throw new VmfError("BSP_DECOMPILE_LEAF_BRUSH","Leaf brush index out of range");
     found.add(brushIndex);
    }
    continue;
   }
   if(seenNodes.has(node))continue;
   seenNodes.add(node);
   const entry=nodes[node];
   if(!entry)throw new VmfError("BSP_DECOMPILE_TREE_NODE","BSP tree points at a missing node");
   stack.push([entry.children[1],depth+1],[entry.children[0],depth+1]);
  }
  return [...found].sort((a,b)=>a-b);
 };

 let nextId=1;
 const idsUsed=new Set();
 const allocate=()=>{while(idsUsed.has(nextId))nextId++;idsUsed.add(nextId);return nextId;};

 /** Append one `solid` block to `sink`; returns its identity for the report. */
 const emitSolid=(brushIndex,sink,{allowEmptyContents=false,origin=null}={})=>{
  const brush=brushes[brushIndex];
  if(!brush)throw new VmfError("BSP_DECOMPILE_BRUSH_INDEX","Brush index out of range");
  if(brush.firstside<0)throw new VmfError("BSP_DECOMPILE_BRUSH_SIDE","Brush side table offset is negative");
  const sides=[];
  for(let i=0;i<brush.numsides;i++){
   const sideIndex=brush.firstside+i;
   const side=brushSides[sideIndex];
   if(!side)throw new VmfError("BSP_DECOMPILE_BRUSH_SIDE","Brush side index out of range");
   // Source 1 VBSP inserts bevel!=0 axial collision planes into brushes; they are
   // NOT real Hammer brush sides and must be skipped on decompile so angled/detailed
   // brushes are not sliced by phantom TOOLSNODRAW faces.
   if(side.bevel!==0)continue;
   const plane=planes[side.planenum];
   if(!plane)throw new VmfError("BSP_DECOMPILE_BRUSH_SIDE","Brush side names a missing plane");
   const dist=origin?(plane.dist+dot(plane.normal,origin)):plane.dist;
   sides.push({sideIndex,plane:{normal:plane.normal,dist}});
  }
  const isOriginOnly=(brush.contents&CONTENTS_ORIGIN)!==0&&(brush.contents&~CONTENTS_ORIGIN)===0;
  if(isOriginOnly||(!allowEmptyContents&&!(brush.contents&VALID_WORLD_CONTENTS)))
   throw new VmfError("BSP_DECOMPILE_BRUSH_CONTENTS","A brush carrying only origin/empty contents has no world VMF form");
  const solid=convexFromPlanes(sides.map(s=>s.plane));
  const activeFaces=solid.faces.filter(f=>f.ring.length>=3);
  if(activeFaces.length<4)throw new VmfError("BSP_DECOMPILE_FACE_DEGENERATE","Brush has fewer than 4 polygon faces");
  const allInvisible=activeFaces.every(face=>{
   const s=brushSides[sides[face.index].sideIndex];
   if(!s||s.texinfo<0)return true;
   const info=texinfo[s.texinfo];
   const data=info?texdata[info.texdata]:null;
   const nm=(data?strings[data.nameStringTableID]:"")||"";
   return !nm||SOURCE1_INVISIBLE_TOOL_TEXTURES.has(nm.toUpperCase());
  });
  const solidId=allocate();
  sink.push("\tsolid");
  sink.push("\t{");
  sink.push(`\t\t"id" "${solidId}"`);
  for(const face of activeFaces){
   const [a,b,c]=facePlanePoints(face,solid.centroid);
   const {material,uaxis,vaxis,lightmapScale}=materialOf(sides[face.index].sideIndex,origin,brush.contents,allInvisible);
   sink.push("\t\tside");
   sink.push("\t\t{");
   sink.push(`\t\t\t"id" "${allocate()}"`);
   sink.push(`\t\t\t"plane" "${pointText(a)} ${pointText(b)} ${pointText(c)}"`);
   sink.push(`\t\t\t"material" "${escapeVmf(material)}"`);
   sink.push(`\t\t\t"uaxis" "${uaxis}"`);
   sink.push(`\t\t\t"vaxis" "${vaxis}"`);
   sink.push("\t\t\t\"rotation\" \"0\"");
   sink.push(`\t\t\t"lightmapscale" "${lightmapScale}"`);
   sink.push("\t\t\t\"smoothing_groups\" \"0\"");
   sink.push("\t\t}");
  }
  sink.push("\t}");
  return {solidId,sideCount:solid.faces.length,volume:solid.volume,
   bounds:[0,1,2].map(i=>[Math.min(...solid.vertices.map(v=>v[i])),
    Math.max(...solid.vertices.map(v=>v[i]))])};
 };

 const modelBrushes=models.map(model=>brushesOfModel(model.headnode));
 const claimed=new Set();
 for(const list of modelBrushes)for(const b of list)claimed.add(b);
 const orphanBrushes=[];
 for(let i=0;i<brushes.length;i++)
  if(!claimed.has(i)&&(brushes[i].contents&CONTENTS_SOLID))orphanBrushes.push(i);
 if(orphanBrushes.length)
  warnings.push({code:"BSP_DECOMPILE_ORPHAN_BRUSH",
   detail:`${orphanBrushes.length} solid brush(es) are in no model's tree and were not emitted`});

 const entities=parseBspEntityLump(buffer.toString("utf8",lumps[at.ENTITIES].start,
  lumps[at.ENTITIES].start+lumps[at.ENTITIES].length));
 const worldSpawn=entities.find(entity=>entity.keys.classname==="worldspawn")??null;
 if(!worldSpawn)
  warnings.push({code:"BSP_DECOMPILE_NO_WORLDSPAWN",
   detail:"The BSP entity lump has no worldspawn block; only geometry can be written."});

 const out=[];
 out.push("versioninfo");
 out.push("{");
 out.push('\t"editorversion" "400"');
 out.push('\t"editorbuild" "0"');
 out.push('\t"mapversion" "1"');
 out.push('\t"formatversion" "100"');
 out.push('\t"prefab" "0"');
 out.push("}");
 out.push("visgroups");
 out.push("{");
 out.push("}");
 out.push("world");
 out.push("{");
 out.push(`\t"id" "${allocate()}"`);
 out.push('\t"classname" "worldspawn"');
 const worldSkipKeys=new Set(["classname","id","world_mins","world_maxs"]);
 if(worldSpawn)for(const {key,value} of worldSpawn.pairs){
  if(worldSkipKeys.has(key))continue;
  out.push(`\t"${escapeVmf(key)}" "${escapeVmf(value)}"`);
 }
 // A world brush that carries neither solid nor water — CONTENTS_ORIGIN markers,
 // CONTENTS_DETAIL-only decoration, an empty contents word — has no VMF form.
 // Throwing here would refuse every real map (all 20 shipped CSS maps carry such
 // brushes), so the world loop degrades the way the inline-model loop already
 // does: drop the brush, roll the output back, and say so in `warnings`.
 const worldSolids=[];
 const detailSolids=[];
 const detailSink=[];
 const worldSkipped=[];
 for(const brushIndex of modelBrushes[0]){
  const brush=brushes[brushIndex];
  const isDetail=Boolean(brush&&(brush.contents&CONTENTS_DETAIL)!==0&&(brush.contents&(CONTENTS_WATER|CONTENTS_AREAPORTAL))===0);
  if(isDetail){
   const mark=detailSink.length;
   try{detailSolids.push(emitSolid(brushIndex,detailSink));}
   catch(error){
    if(!(error instanceof VmfError))throw error;
    detailSink.length=mark;
    worldSkipped.push(brushIndex);
    warnings.push({code:error.code,
     detail:`detail brush ${brushIndex} skipped: ${error.message}`});
   }
   continue;
  }
  const mark=out.length;
  try{worldSolids.push(emitSolid(brushIndex,out));}
  catch(error){
   if(!(error instanceof VmfError))throw error;
   out.length=mark;
   worldSkipped.push(brushIndex);
   warnings.push({code:error.code,
    detail:`world brush ${brushIndex} skipped: ${error.message}`});
  }
 }
 let emittedDisplacements=0;
 if(includeDisplacements&&displacementRestore?.faces?.length){
  const orientInward=(a,b,c,centroid)=>{
   const n=cross(sub(b,a),sub(c,a));
   return dot(n,sub(centroid,a))>0?[a,b,c]:[a,c,b];
  };
  const facesLump=lumps[at.FACES];
  for(const face of displacementRestore.faces){
   const mark=out.length;
   try{
    const base=displacementBaseSolid(face);
    const top=base.points.slice(0,4);
    const bot=base.points.slice(4,8);
    const centroid=[0,1,2].map(ax=>base.points.reduce((s,p)=>s+p[ax],0)/8);
    let mat=face.texture||DEFAULT_MATERIAL;
    let uaxis="[1 0 0 0] 0.25",vaxis="[0 -1 0 0] 0.25",lmScale=16;
    const fOff=facesLump.start+face.face*56;
    if(fOff+12<=facesLump.start+facesLump.length){
     const tiIdx=buffer.readInt16LE(fOff+10);
     const info=tiIdx>=0?texinfo[tiIdx]:null;
     if(info){
      const td=texdata[info.texdata];
      const nm=td?strings[td.nameStringTableID]:null;
      if(nm)mat=nm;
      uaxis=axisText(info.s);
      vaxis=axisText(info.t);
      lmScale=info.lightmapScale||16;
     }
    }
    const solidId=allocate();
    out.push("\tsolid");
    out.push("\t{");
    out.push(`\t\t"id" "${solidId}"`);
    const emitDispSide=(p0,p1,p2,sideMat,su,sv,slm,dispText)=>{
     const [a,b,c]=orientInward(p0,p1,p2,centroid);
     out.push("\t\tside");
     out.push("\t\t{");
     out.push(`\t\t\t"id" "${allocate()}"`);
     out.push(`\t\t\t"plane" "${pointText(a)} ${pointText(b)} ${pointText(c)}"`);
     out.push(`\t\t\t"material" "${escapeVmf(sideMat)}"`);
     out.push(`\t\t\t"uaxis" "${su}"`);
     out.push(`\t\t\t"vaxis" "${sv}"`);
     out.push('\t\t\t"rotation" "0"');
     out.push(`\t\t\t"lightmapscale" "${slm}"`);
     out.push('\t\t\t"smoothing_groups" "0"');
     if(dispText)out.push(dispText);
     out.push("\t\t}");
    };
    const dispText=displacementDispinfoLines(face,{indent:"\t\t\t"});
    emitDispSide(top[0],top[1],top[2],mat,uaxis,vaxis,lmScale,dispText);
    emitDispSide(bot[0],bot[2],bot[1],DEFAULT_MATERIAL,"[1 0 0 0] 0.25","[0 -1 0 0] 0.25",16,null);
    for(let k=0;k<4;k++){
     const k2=(k+1)%4;
     emitDispSide(top[k],top[k2],bot[k2],DEFAULT_MATERIAL,"[1 0 0 0] 0.25","[0 -1 0 0] 0.25",16,null);
    }
    out.push("\t}");
    emittedDisplacements++;
   }catch(error){
    out.length=mark;
    warnings.push({code:"BSP_DECOMPILE_DISP_EMIT_SKIP",
     detail:`displacement face ${face.face} skipped: ${error.message}`});
   }
  }
  if(emittedDisplacements>0){
   displacementSummary.writtenToVmf=true;
   displacementSummary.emittedFaces=emittedDisplacements;
  }
 }
 out.push("}");
 out.push("");
 if(detailSink.length){
  // Emit all CONTENTS_DETAIL world brushes inside a func_detail entity so VBSP/VVIS
  // never slices the world BSP tree with thousands of decorative brushes (preventing
  // portal explosion and PVS see-through glitches!).
  out.push("entity");
  out.push("{");
  out.push(`\t"id" "${allocate()}"`);
  out.push('\t"classname" "func_detail"');
  for(const line of detailSink)out.push(line);
  out.push("}");
  out.push("");
 }

 const entityRows=[];
 const inlineBrushesOf=modelIndex=>{
  const list=modelBrushes[modelIndex];
  if(!list)return null;
  return list;
 };
 for(const entity of entities){
  if(entity.keys.classname==="worldspawn")continue;
  const blockLines=[];
  blockLines.push(`\t"id" "${allocate()}"`);
  const inline=/^\*(\d+)$/.exec(entity.keys.model??"");
  const inlineIndex=inline?Number(inline[1]):null;
  const connectionLines=[];
  for(const {key,value} of entity.pairs){
   if(key==="id")continue;
   if(key==="model"&&inlineIndex!==null)continue;
   // BSP Lump 0 stores Entity I/O outputs as flat keyvalues (0x1B-separated in
   // CS:GO/OrangeBox, comma-separated in older builds). Match both 0x1B-delimited
   // values AND any 5-tuple `<target>,<input>,<param>,<delay>,<refire>` so ALL
   // outputs (On*, OutValue, PlayerOn/Off, Pressed*/Unpressed*, XAxis/YAxis) are
   // emitted inside `connections { ... }` and zero minigame I/O is ever dropped!
   const isIoKey=(()=>{
    if(value.includes("\x1b"))return true;
    const parts=value.split(",");
    if(parts.length<5)return false;
    const delay=parts[parts.length-2].trim();
    const refire=parts[parts.length-1].trim();
    return /^-?\d+(?:\.\d+)?$/.test(delay)&&/^-?\d+$/.test(refire);
   })();
   if(isIoKey){
    const vmfIo=value.replaceAll("\x1b",",");
    connectionLines.push(`\t\t"${escapeVmf(key)}" "${escapeVmf(vmfIo)}"`);
    continue;
   }
   blockLines.push(`\t"${escapeVmf(key)}" "${escapeVmf(value)}"`);
  }
  if(connectionLines.length){
   blockLines.push("\tconnections");
   blockLines.push("\t{");
   blockLines.push(...connectionLines);
   blockLines.push("\t}");
  }
  const inlineSolids=[];
  if(inlineIndex!==null){
   const list=inlineBrushesOf(inlineIndex);
   if(list===null){
    warnings.push({code:"BSP_DECOMPILE_INLINE_MODEL_MISSING",
     detail:`entity ${entity.keys.classname??"?"} points at model *${inlineIndex} with no BSP model record`});
   }else{
    const sink=[];
    const entityOrigin=parseOriginVec(entity.keys.origin);
    const isSingleBrushClass=(entity.keys.classname??"").toLowerCase()==="func_areaportal";
    for(const brushIndex of list){
     if(isSingleBrushClass&&inlineSolids.length>=1)break;
     const mark=sink.length;
     try{inlineSolids.push(emitSolid(brushIndex,sink,{allowEmptyContents:true,origin:entityOrigin}));}
     catch(error){
      if(!(error instanceof VmfError))throw error;
      sink.length=mark;
      warnings.push({code:error.code,
       detail:`inline model *${inlineIndex} brush ${brushIndex} skipped: ${error.message}`});
     }
    }
    for(const line of sink)blockLines.push(line);
   }
  }
  const entClsLower=(entity.keys.classname??"").toLowerCase();
  if((entClsLower==="func_areaportal"||entClsLower==="func_occluder")&&inlineSolids.length===0){
   warnings.push({code:"BSP_DECOMPILE_EMPTY_PORTAL",
    detail:`${entClsLower} has no inline brush in BSP entity lump; skipped so VBSP does not abort`});
   continue;
  }
  entityRows.push({classname:entity.keys.classname??null,
   inlineModel:inlineIndex,solids:inlineSolids.map(row=>row.solidId),
   skipped:inlineIndex===null?0:Math.max(0,inlineBrushesOf(inlineIndex)?.length??0)-inlineSolids.length});
  out.push("entity");
  out.push("{");
  for(const line of blockLines)out.push(line);
  out.push("}");
  out.push("");
 }

 const overlays=readOverlays(buffer,lumps[45]);
 let emittedOverlays=0;
 for(const ov of overlays){
  const info=ov.texInfo>=0?texinfo[ov.texInfo]:null;
  const data=info?texdata[info.texdata]:null;
  const matName=data?strings[data.nameStringTableID]:null;
  if(!matName)continue;
  // In Source 1 doverlay_t, BasisU is packed into uvPoints[0..2][2], and the sign of
  // BasisV = cross(BasisNormal, BasisU) is encoded by uvPoints[3][2] (bit 0 / sign).
  let bu=[ov.uvPoints[0][2],ov.uvPoints[1][2],ov.uvPoints[2][2]];
  const buLen=len(bu);
  const bnLen=len(ov.basisNormal);
  const bn=bnLen>1e-6?ov.basisNormal.map(c=>c/bnLen):[0,0,1];
  if(buLen>1e-6){
   bu=bu.map(c=>c/buLen);
  }else{
   const ref=Math.abs(bn[2])<0.9?[0,0,1]:[1,0,0];
   bu=cross(ref,bn);
   const l=len(bu)||1;
   bu=bu.map(c=>c/l);
  }
  let bv=cross(bn,bu);
  const bvLen=len(bv)||1;
  bv=bv.map(c=>c/bvLen);
  if(ov.uvPoints[3][2]<0)bv=bv.map(c=>-c);

  out.push("entity");
  out.push("{");
  out.push(`\t"id" "${allocate()}"`);
  out.push('\t"classname" "info_overlay"');
  out.push(`\t"material" "${escapeVmf(matName)}"`);
  out.push(`\t"BasisOrigin" "${round(ov.origin[0])} ${round(ov.origin[1])} ${round(ov.origin[2])}"`);
  out.push(`\t"origin" "${round(ov.origin[0])} ${round(ov.origin[1])} ${round(ov.origin[2])}"`);
  out.push(`\t"BasisNormal" "${round(bn[0])} ${round(bn[1])} ${round(bn[2])}"`);
  out.push(`\t"BasisU" "${round(bu[0])} ${round(bu[1])} ${round(bu[2])}"`);
  out.push(`\t"BasisV" "${round(bv[0])} ${round(bv[1])} ${round(bv[2])}"`);
  out.push(`\t"StartU" "${round(ov.u[0])}"`);
  out.push(`\t"EndU" "${round(ov.u[1])}"`);
  out.push(`\t"StartV" "${round(ov.v[0])}"`);
  out.push(`\t"EndV" "${round(ov.v[1])}"`);
  for(let k=0;k<4;k++){
   out.push(`\t"uv${k}" "${round(ov.uvPoints[k][0])} ${round(ov.uvPoints[k][1])} 0"`);
  }
  out.push(`\t"RenderOrder" "${ov.renderOrder}"`);
  out.push('\t"fademindist" "-1"');
  out.push('\t"fademaxdist" "0"');
  out.push("}");
  out.push("");
  emittedOverlays++;
 }

 let emittedCubemaps=0;
 if(includeCubemaps&&lumps[at.CUBEMAPS].length>=16&&!entities.some(e=>(e.keys.classname??"").toLowerCase()==="env_cubemap")){
  const cmLump=lumps[at.CUBEMAPS];
  const cmCount=Math.floor(cmLump.length/16);
  for(let i=0;i<cmCount;i++){
   const o=cmLump.start+i*16;
   const ox=buffer.readInt32LE(o),oy=buffer.readInt32LE(o+4),oz=buffer.readInt32LE(o+8);
   const size=buffer.readInt32LE(o+12);
   out.push("entity");
   out.push("{");
   out.push(`\t"id" "${allocate()}"`);
   out.push('\t"classname" "env_cubemap"');
   out.push(`\t"origin" "${ox} ${oy} ${oz}"`);
   if(size>0)out.push(`\t"cubemapsize" "${size}"`);
   out.push("}");
   out.push("");
   emittedCubemaps++;
  }
 }

 const sprpInfo=includeStaticProps?readBspStaticProps(buffer,lumps):{version:null,models:[],props:[],warnings:[]};
 warnings.push(...sprpInfo.warnings);
 for(const prop of sprpInfo.props){
  out.push("entity");
  out.push("{");
  out.push(`\t"id" "${allocate()}"`);
  out.push('\t"classname" "prop_static"');
  out.push(`\t"model" "${escapeVmf(prop.model)}"`);
  out.push(`\t"origin" "${round(prop.origin[0])} ${round(prop.origin[1])} ${round(prop.origin[2])}"`);
  out.push(`\t"angles" "${round(prop.angles[0])} ${round(prop.angles[1])} ${round(prop.angles[2])}"`);
  out.push(`\t"skin" "${prop.skin}"`);
  out.push(`\t"solid" "${prop.solid}"`);
  if(Number.isFinite(prop.fadeMinDist))out.push(`\t"fademindist" "${round(prop.fadeMinDist)}"`);
  if(Number.isFinite(prop.fadeMaxDist))out.push(`\t"fademaxdist" "${round(prop.fadeMaxDist)}"`);
  if(Number.isFinite(prop.fadeScale))out.push(`\t"fadescale" "${round(prop.fadeScale)}"`);
  if(Number.isFinite(prop.uniformScale)&&Math.abs(prop.uniformScale-1)>1e-3)out.push(`\t"uniformscale" "${round(prop.uniformScale)}"`);
  if((prop.flags&0x10)!==0)out.push('\t"disableshadows" "1"');
  out.push("}");
  out.push("");
 }
 const pakInfo=extractPakDir?extractBspPakfile(buffer,extractPakDir):null;
 if(pakInfo?.warnings?.length)warnings.push(...pakInfo.warnings);

 const text=bindInfoOverlaySidesInVmf(out.join("\n")).vmfText;
 const vmf=Buffer.from(text,"utf8");
 if(vmf.length>MAX_VMF_OUTPUT_BYTES)
  throw new VmfError("BSP_DECOMPILE_VMF_SIZE",`Decompiled VMF exceeds the ${MAX_VMF_OUTPUT_BYTES}-byte limit`);
 const report={schema:SOURCE1_BSP_DECOMPILE_SCHEMA,
  source:{name:sourceName,sha256:sha256(bytes),bytes:bytes.length,version},
  vmf:{sha256:sha256(vmf),bytes:vmf.length},
  counts:{models:models.length,brushes:brushes.length,planes:planes.length,
   texinfo:texinfo.length,texdata:texdata.length,materials:strings.filter(Boolean).length,
   entities:entities.length,worldSolids:worldSolids.length,detailSolids:detailSolids.length,
   brushEntities:entityRows.filter(row=>row.inlineModel!==null).length,
   pointEntities:entityRows.filter(row=>row.inlineModel===null).length,
   staticProps:sprpInfo.props.length,
   staticPropVersion:sprpInfo.version,
   emittedOverlays,
   emittedCubemaps,
   emittedDisplacements,
   emittedSolids:worldSolids.length+detailSolids.length+entityRows.reduce((s,row)=>s+row.solids.length,0),
   skippedSolids:worldSkipped.length+entityRows.reduce((s,row)=>s+row.skipped,0)},
  world:{solids:worldSolids.length,
   materials:[...new Set(worldSolids.flatMap(()=>[]))]},
  entities:entityRows.map(row=>({classname:row.classname,inlineModel:row.inlineModel,
   solids:row.solids.length})),
  ...(pakInfo?{pakfile:{entryCount:pakInfo.entryCount,writtenCount:pakInfo.writtenCount}}:{}),
  // The displacement surfaces the BSP carries, measured but deliberately not
  // written: this is the number a caller needs to know the VMF is not the whole
  // map, and `writtenToVmf:false` states that in the packet itself.
  displacements:displacementSummary,
  warnings,
  // Stated so no reader mistakes a VMF round-trip for a faithful map restore.
  fidelity:{displacements:emittedDisplacements>0?"RESTORED":"NOT_RESTORED",detailSprites:"NOT_RESTORED",
   cubemapsRestored:emittedCubemaps>0,
   staticPropsRestored:includeStaticProps,
   pakfileExtracted:Boolean(pakInfo),
   vtfVmtDecoded:false,uvBeyondTextureVectors:false,
   brushEntitiesRestored:true,pointEntitiesRestored:true,
   source2Bsp:"UNSUPPORTED",runtimeState:"NOT_VERIFIED"},
  verified:{vmfReadable:false}};
 return {schema:SOURCE1_BSP_DECOMPILE_SCHEMA,vmf,report};
}

function sha256(bytes){
 return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Bind missing `"sides"` keyvalues on `info_overlay` entities to matching world / `func_detail`
 * brush face IDs using exact plane normal + coplanar distance + world-space UV AABB overlap.
 * Without `"sides"`, Source 1 `vbsp.exe` silently drops every `info_overlay` during compile.
 */
export function bindInfoOverlaySidesInVmf(vmfText, { maxPlaneDist = 4.0, maxFallbackPlaneDist = 32.0, aabbPad = 4.0 } = {}) {
 if (typeof vmfText !== "string" || !vmfText.includes("info_overlay")) {
  return { vmfText, totalOverlays: 0, boundOverlays: 0, alreadyBound: 0, totalSideBindings: 0 };
 }
 const sides = [];
 const worldEnd = vmfText.search(/\r?\nentity\r?\n\{/);
 const worldPart = worldEnd > 0 ? vmfText.slice(0, worldEnd) : vmfText;
 const candidateChunks = [worldPart];
 const entRe = /entity\r?\n\{[\s\S]*?\r?\n\}(?=\r?\n|$)/g;
 // Collect func_detail chunks via lightweight block scan
 const entSplits = vmfText.split(/(?=\bentity\r?\n\{)/);
 for (let i = 1; i < entSplits.length; i++) {
  if (/"classname"\s+"func_detail"/i.test(entSplits[i])) candidateChunks.push(entSplits[i]);
 }
 for (const chunk of candidateChunks) {
  const solids = chunk.split(/\bsolid\r?\n\t*\{/).slice(1);
  for (const s of solids) {
   const pts = [...s.matchAll(/\((-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\)/g)]
    .map((m) => [+m[1], +m[2], +m[3]]);
   if (!pts.length) continue;
   let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
   for (const p of pts) {
    if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
    if (p[2] < minZ) minZ = p[2]; if (p[2] > maxZ) maxZ = p[2];
   }
   const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5;
   const sideBlocks = s.split(/\bside\r?\n\t*\{/).slice(1);
   for (const sb of sideBlocks) {
    const idm = sb.match(/"id"\s+"(\d+)"/);
    const pm = sb.match(/"plane"\s+"\(([^)]+)\)\s+\(([^)]+)\)\s+\(([^)]+)\)"/);
    if (!idm || !pm) continue;
    const p1 = pm[1].trim().split(/\s+/).map(Number);
    const p2 = pm[2].trim().split(/\s+/).map(Number);
    const p3 = pm[3].trim().split(/\s+/).map(Number);
    const ux = p2[0] - p1[0], uy = p2[1] - p1[1], uz = p2[2] - p1[2];
    const vx = p3[0] - p1[0], vy = p3[1] - p1[1], vz = p3[2] - p1[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    if (l < 1e-6) continue;
    nx /= l; ny /= l; nz /= l;
    if (nx * (p1[0] - cx) + ny * (p1[1] - cy) + nz * (p1[2] - cz) < 0) {
     nx = -nx; ny = -ny; nz = -nz;
    }
    const d = nx * p1[0] + ny * p1[1] + nz * p1[2];
    sides.push({ id: idm[1], nx, ny, nz, d, minX, maxX, minY, maxY, minZ, maxZ });
   }
  }
 }

 let totalOverlays = 0, boundOverlays = 0, alreadyBound = 0, totalSideBindings = 0;
 const outParts = [entSplits[0]];
 for (let i = 1; i < entSplits.length; i++) {
  const block = entSplits[i];
  if (!/"classname"\s+"info_overlay"/i.test(block)) {
   outParts.push(block);
   continue;
  }
  totalOverlays++;
  const existingSides = block.match(/"sides"\s+"([^"]*)"/i);
  if (existingSides && existingSides[1].trim().length > 0) {
   alreadyBound++;
   outParts.push(block);
   continue;
  }
  const ori = (block.match(/"BasisOrigin"\s+"([^"]+)"/i) || [])[1]?.trim().split(/\s+/).map(Number);
  const bn = (block.match(/"BasisNormal"\s+"([^"]+)"/i) || [])[1]?.trim().split(/\s+/).map(Number);
  const bu = (block.match(/"BasisU"\s+"([^"]+)"/i) || [])[1]?.trim().split(/\s+/).map(Number);
  const bv = (block.match(/"BasisV"\s+"([^"]+)"/i) || [])[1]?.trim().split(/\s+/).map(Number);
  if (!ori || !bn || ori.length < 3 || bn.length < 3) {
   outParts.push(block);
   continue;
  }
  const corners = [ori];
  for (let k = 0; k < 4; k++) {
   const uvm = block.match(new RegExp(`"uv${k}"\\s+"([^"]+)"`, "i"));
   if (uvm && bu && bv && bu.length >= 3 && bv.length >= 3) {
    const [u, v] = uvm[1].trim().split(/\s+/).map(Number);
    if (Number.isFinite(u) && Number.isFinite(v)) {
     corners.push([ori[0] + u * bu[0] + v * bv[0], ori[1] + u * bu[1] + v * bv[1], ori[2] + u * bu[2] + v * bv[2]]);
    }
   }
  }
  let oMinX = Infinity, oMaxX = -Infinity, oMinY = Infinity, oMaxY = -Infinity, oMinZ = Infinity, oMaxZ = -Infinity;
  for (const p of corners) {
   if (p[0] < oMinX) oMinX = p[0]; if (p[0] > oMaxX) oMaxX = p[0];
   if (p[1] < oMinY) oMinY = p[1]; if (p[1] > oMaxY) oMaxY = p[1];
   if (p[2] < oMinZ) oMinZ = p[2]; if (p[2] > oMaxZ) oMaxZ = p[2];
  }
  oMinX -= aabbPad; oMaxX += aabbPad; oMinY -= aabbPad; oMaxY += aabbPad; oMinZ -= aabbPad; oMaxZ += aabbPad;
  const matched = [];
  for (const s of sides) {
   if (s.nx * bn[0] + s.ny * bn[1] + s.nz * bn[2] < 0.95) continue;
   const dist = Math.abs(s.nx * ori[0] + s.ny * ori[1] + s.nz * ori[2] - s.d);
   if (dist > maxPlaneDist) continue;
   if (s.maxX < oMinX || s.minX > oMaxX || s.maxY < oMinY || s.minY > oMaxY || s.maxZ < oMinZ || s.minZ > oMaxZ) continue;
   matched.push(s.id);
   if (matched.length >= 64) break;
  }
  if (matched.length === 0 && maxFallbackPlaneDist > maxPlaneDist) {
   // Pass 2: Some CS:GO BSPs store BasisOrigin offset 8-24u along BasisNormal from the bound face
   // (e.g., floating rails/signs in front of func_detail boards). Pick the single closest same-facing
   // brush face whose tangent footprint overlaps the overlay UV box.
   const pMinX = oMinX - Math.abs(bn[0]) * maxFallbackPlaneDist;
   const pMaxX = oMaxX + Math.abs(bn[0]) * maxFallbackPlaneDist;
   const pMinY = oMinY - Math.abs(bn[1]) * maxFallbackPlaneDist;
   const pMaxY = oMaxY + Math.abs(bn[1]) * maxFallbackPlaneDist;
   const pMinZ = oMinZ - Math.abs(bn[2]) * maxFallbackPlaneDist;
   const pMaxZ = oMaxZ + Math.abs(bn[2]) * maxFallbackPlaneDist;
   let best = null;
   for (const s of sides) {
    if (s.nx * bn[0] + s.ny * bn[1] + s.nz * bn[2] < 0.95) continue;
    const dist = Math.abs(s.nx * ori[0] + s.ny * ori[1] + s.nz * ori[2] - s.d);
    if (dist > maxFallbackPlaneDist) continue;
    if (s.maxX < pMinX || s.minX > pMaxX || s.maxY < pMinY || s.minY > pMaxY || s.maxZ < pMinZ || s.minZ > pMaxZ) continue;
    if (!best || dist < best.dist) best = { id: s.id, dist };
   }
   if (best) matched.push(best.id);
  }
  if (matched.length > 0) {
   boundOverlays++;
   totalSideBindings += matched.length;
   const eol = block.includes("\r\n") ? "\r\n" : "\n";
   const replaced = existingSides
    ? block.replace(/"sides"\s+"[^"]*"/i, `"sides" "${matched.join(" ")}"`)
    : block.replace(/("classname"\s+"info_overlay")/i, `$1${eol}\t"sides" "${matched.join(" ")}"`);
   outParts.push(replaced);
  } else {
   outParts.push(block);
  }
 }
 return { vmfText: outParts.join(""), totalOverlays, boundOverlays, alreadyBound, totalSideBindings };
}
