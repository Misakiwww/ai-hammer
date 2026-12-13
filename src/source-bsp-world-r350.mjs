#!/usr/bin/env node
/** R350: turn a compiled Source BSP into a world packet a browser can draw.
 *
 * The editor lost its visual layer: `preview/source-review-aperture-native-r41.html`
 * was produced by an earlier round whose generator is not in this tree, so every
 * viewport/capture script that injects into that page (and the local workbench
 * that serves it) now either reports a missing page or throws
 * WORKBENCH_UI_CONFLICT. Rebuilding the whole r41->r278 injection chain is not a
 * local change, so this module starts a new, self-contained visual path that
 * reads what the compiler actually wrote:
 *
 *   BSP v20 lumps -> world polygons -> flat packet -> one HTML page, no network.
 *
 * Scope, stated so the page cannot be mistaken for more than it is: this reads
 * geometry (vertices/edges/surfedges/faces/planes/texinfo), entity keyvalues and
 * lump sizes. It does not decode VTF/VMT textures, so faces are flat-shaded by
 * material name; it does not run a BSP tree query, so the page draws the world
 * model's polygons only (no leaf culling, no displacement tessellation).
 */
import {existsSync,readFileSync} from "node:fs";
import {digest,VmfError} from "./vmf-lossless.mjs";
import {provenancePanel} from "./source-bsp-provenance-badge-r353.mjs";

export const SOURCE1_BSP_WORLD_SCHEMA="source1-r350-bsp-world-v1";
export const BSP_LUMP=Object.freeze({
 ENTITIES:0,PLANES:1,TEXDATA:2,VERTICES:3,VISIBILITY:4,NODES:5,TEXINFO:6,
 FACES:7,LIGHTING:8,LEAVES:10,EDGES:12,SURFEDGES:13,MODELS:14,
 BRUSHES:18,BRUSHSIDES:19,PHYSICS:29,
 TEXDATA_STRING_DATA:43,TEXDATA_STRING_TABLE:44
});
const FACE_BYTES=56,TEXINFO_BYTES=72,PLANE_BYTES=20,MODEL_BYTES=48;

/** BSP header: ident, version, 64 * 16-byte lump entries, map revision.
 * Both released Source 1 revisions (v19 and v20) share this header and every
 * record this module slices, so the version is carried, not rejected. */
export function readBspLumpDirectory(bytes){
 if(!(bytes instanceof Uint8Array)||bytes.length<1036)
  throw new VmfError("R350_BSP_HEADER","A Source 1 BSP file is required");
 const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 const version=b.readInt32LE(4);
 if(b.toString("ascii",0,4)!=="VBSP"||!(version===19||version===20||version===21))
  throw new VmfError("R350_BSP_HEADER","Expected actual Source 1 BSP v19, v20 or v21");
 const lumps=[];
 for(let i=0;i<64;i++){
  const offset=b.readInt32LE(8+i*16),length=b.readInt32LE(12+i*16);
  if(offset<0||length<0||offset>b.length||length>b.length-offset)
   throw new VmfError("R350_BSP_LUMP","Invalid Source BSP lump boundary");
  lumps.push({index:i,offset,length});
 }
 return {version,revision:b.readInt32LE(1032),lumps};
}

/* Lump records stay absolute file offsets: numeric reads below use `b`, and a
 * Buffer view's own `.offset` is relative to the Node pool, not to the BSP. */
function slice(entry,stride,label){
 if(entry.length%stride!==0)
  throw new VmfError("R350_BSP_LUMP",label+" lump is not a multiple of "+stride+" bytes");
 return {offset:entry.offset,length:entry.length};
}
function floats(buf,offset,count){
 const out=new Array(count);
 for(let i=0;i<count;i++)out[i]=Number(buf.readFloatLE(offset+i*4).toFixed(4));
 return out;
}

/** Source keyvalues are quoted pairs inside balanced braces; unknown escapes stay literal. */
export function parseBspEntities(text){
 const entities=[];let current=null,token=null,tokens=[];
 const flush=()=>{if(token!==null){tokens.push(token);token=null;}};
 for(let i=0;i<text.length;i++){
  const ch=text[i];
  if(ch==='"'){flush();let value="";i++;
   for(;i<text.length&&text[i]!=='"';i++){
    if(text[i]==="\\"&&(text[i+1]==='"'||text[i+1]==="\\")){value+=text[i+1];i++;}
    else value+=text[i];
   }
   tokens.push(value);continue;
  }
  if(ch==="{"){flush();
   if(current)throw new VmfError("R350_BSP_ENTITIES","Nested entity block");
   current={};continue;
  }
  if(ch==="}"){flush();
   if(!current)throw new VmfError("R350_BSP_ENTITIES","Unbalanced entity block");
   const keys={},retry=[];
   for(let k=0;k<tokens.length;k+=2){
    if(tokens[k+1]===undefined)retry.push(tokens[k]);
    else keys[tokens[k].toLowerCase()]=tokens[k+1];
   }
   entities.push({...keys,unpaired:retry});
   tokens=[];current=null;continue;
  }
  if(ch===" "||ch==="\n"||ch==="\r"||ch==="\t"){flush();continue;}
  if(current===null&&ch!=="{"){
   // Worldspawn is always the first block; stray text outside a block is the
   // engine's map title comment and is ignored rather than guessed at.
   continue;
  }
  token=(token??"")+ch;
 }
 flush();
 if(current)throw new VmfError("R350_BSP_ENTITIES","Unterminated entity block");
 return entities.map(entity=>{
  const keys={...entity};
  if(keys.unpaired)keys.unpaired=[...keys.unpaired];
  const origin=typeof keys.origin==="string"?keys.origin.trim().split(/\s+/).map(Number):null;
  return {
   classname:typeof keys.classname==="string"?keys.classname:null,
   targetname:typeof keys.targetname==="string"?keys.targetname:null,
   model:typeof keys.model==="string"?keys.model:null,
   origin:origin&&origin.length===3&&origin.every(Number.isFinite)?origin:null,
   keys
  };
 });
}

/** Deterministic pastel per material name: the page never decodes a texture,
 * so the colour has to come from the name and must not vary between runs. */
export function materialColor(name){
 const text=String(name??"");
 let h=2166136261;
 for(let i=0;i<text.length;i++){h^=text.charCodeAt(i);h=Math.imul(h,16777619);}
 const hue=(h>>>0)%360,s=0.42,v=0.66;
 const c=v*s,hp=hue/60,x=c*(1-Math.abs((hp%2)-1)),m=v-c;
 const rgb=hp<1?[c,x,0]:hp<2?[x,c,0]:hp<3?[0,c,x]:hp<4?[0,x,c]:hp<5?[x,0,c]:[c,0,x];
 return rgb.map(channel=>Math.round((channel+m)*255));
}

function textureNameLookup(b,lumps){
 const stringData=lumps[BSP_LUMP.TEXDATA_STRING_DATA];
 const stringTable=lumps[BSP_LUMP.TEXDATA_STRING_TABLE];
 if(stringData.length===0||stringTable.length===0||stringTable.length%4!==0)return [];
 const data=b.subarray(stringData.offset,stringData.offset+stringData.length);
 const names=[];
 for(let i=0;i<stringTable.length;i+=4){
  const start=b.readInt32LE(stringTable.offset+i);
  if(start<0||start>=data.length){names.push("");continue;}
  let end=start;
  while(end<data.length&&data[end]!==0)end++;
  names.push(data.toString("utf8",start,end));
 }
 return names;
}

/** Read the world model's polygons plus the engine counts the page displays. */
export function buildBspWorld(bytes,{maxFaces=60000,maxBytes=512*1024*1024}={}){
 if(!(bytes instanceof Uint8Array))throw new VmfError("R350_BSP_HEADER","Raw BSP bytes required");
 if(bytes.length>maxBytes)throw new VmfError("R350_BSP_SCOPE","BSP exceeds the bounded preview size");
 const directory=readBspLumpDirectory(bytes);
 const lumps=directory.lumps;
 const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 const planes=slice(lumps[BSP_LUMP.PLANES],PLANE_BYTES,"plane");
 const vertices=slice(lumps[BSP_LUMP.VERTICES],12,"vertex");
 const edges=slice(lumps[BSP_LUMP.EDGES],4,"edge");
 const surfedges=slice(lumps[BSP_LUMP.SURFEDGES],4,"surfedge");
 const faces=slice(lumps[BSP_LUMP.FACES],FACE_BYTES,"face");
 const texinfos=slice(lumps[BSP_LUMP.TEXINFO],TEXINFO_BYTES,"texinfo");
 const models=lumps[BSP_LUMP.MODELS];
 const names=textureNameLookup(b,lumps);
 const faceCount=faces.length/FACE_BYTES;
 const vertexCount=vertices.length/12;
 const edgeCount=edges.length/4;
 const surfedgeCount=surfedges.length/4;
 const planeCount=planes.length/PLANE_BYTES;
 const texinfoCount=texinfos.length/TEXINFO_BYTES;

 const entityText=b.toString("utf8",lumps[BSP_LUMP.ENTITIES].offset,
  lumps[BSP_LUMP.ENTITIES].offset+lumps[BSP_LUMP.ENTITIES].length);
 const entities=parseBspEntities(entityText);
 const worldspawn=entities[0]?.classname==="worldspawn"?entities[0]:null;

 let firstFace=0,faceTotal=faceCount;
 if(models.length>=MODEL_BYTES){
  const candidateFirst=b.readInt32LE(models.offset+40);
  const candidateCount=b.readInt32LE(models.offset+44);
  if(candidateCount>0&&candidateFirst>=0&&candidateFirst+candidateCount<=faceCount){
   firstFace=candidateFirst;faceTotal=candidateCount;
  }
 }
 if(faceTotal>maxFaces)throw new VmfError("R350_BSP_SCOPE",
  "World model has "+faceTotal+" faces; the bounded page reads at most "+maxFaces);

 const flat=[],drawn=[],textureFaces=new Map();
 const mins=[Infinity,Infinity,Infinity],maxs=[-Infinity,-Infinity,-Infinity];
 let skipped=0;
 for(let f=0;f<faceTotal;f++){
  // The faces view starts at the lump offset, so face records are absolute reads.
  const base=faces.offset+(firstFace+f)*FACE_BYTES;
  const planeIndex=b.readUInt16LE(base);
  const side=b.readUInt8(base+2);
  const firstEdge=b.readInt32LE(base+4);
  const edgeTotal=b.readInt16LE(base+8);
  const texInfo=b.readInt16LE(base+10);
  if(planeIndex>=planeCount||edgeTotal<3||firstEdge<0||firstEdge+edgeTotal>surfedgeCount){
   skipped++;continue;
  }
  const polygon=[];
  for(let e=0;e<edgeTotal;e++){
   const surfedge=b.readInt32LE(surfedges.offset+(firstEdge+e)*4);
   const edgeIndex=Math.abs(surfedge);
   if(edgeIndex>=edgeCount){polygon.length=0;break;}
   const candidate=b.readUInt16LE(edges.offset+edgeIndex*4+(surfedge>=0?0:2));
   if(candidate>=vertexCount){polygon.length=0;break;}
   const at=vertices.offset+candidate*12;
   // `at` is absolute in the BSP, not relative to the vertices view.
   const point=[Number(b.readFloatLE(at).toFixed(3)),
    Number(b.readFloatLE(at+4).toFixed(3)),
    Number(b.readFloatLE(at+8).toFixed(3))];
   // Consecutive surfedges repeat the shared vertex; the polygon needs one.
   const last=polygon[polygon.length-1];
   if(last&&last[0]===point[0]&&last[1]===point[1]&&last[2]===point[2])continue;
   polygon.push(point);
  }
  if(polygon.length>1){
   const first=polygon[0],last=polygon[polygon.length-1];
   if(first[0]===last[0]&&first[1]===last[1]&&first[2]===last[2])polygon.pop();
  }
  if(polygon.length<3){skipped++;continue;}
  const textureIndex=texInfo>=0&&texInfo<texinfoCount?
   b.readInt32LE(texinfos.offset+texInfo*TEXINFO_BYTES+68):-1;
  const texture=textureIndex>=0&&textureIndex<names.length?names[textureIndex]:null;
  const key=texture??"<no material>";
  textureFaces.set(key,(textureFaces.get(key)??0)+1);
  const normal=floats(b,planes.offset+planeIndex*PLANE_BYTES,3);
  const norm=Math.hypot(...normal)||1;
  const oriented=normal.map(value=>(side? -value:value)/norm);
  const start=flat.length/3;
  for(const point of polygon){
   flat.push(point[0],point[1],point[2]);
   for(let axis=0;axis<3;axis++){
    if(point[axis]<mins[axis])mins[axis]=point[axis];
    if(point[axis]>maxs[axis])maxs[axis]=point[axis];
   }
  }
  drawn.push({first:start,count:polygon.length,normal:oriented,
   texture:texture??null,color:materialColor(texture??""),plane:planeIndex,
   center:[0,0,0]});
 }
 if(drawn.length===0)throw new VmfError("R350_BSP_WORLD_EMPTY","No world polygons could be read");
 for(const face of drawn){
  let x=0,y=0,z=0;
  for(let i=face.first;i<face.first+face.count;i++){
   x+=flat[i*3];y+=flat[i*3+1];z+=flat[i*3+2];
  }
  face.center=[Number((x/face.count).toFixed(2)),Number((y/face.count).toFixed(2)),
   Number((z/face.count).toFixed(2))];
 }

 const brushes=lumps[BSP_LUMP.BRUSHES].length/12;
 const brushSides=lumps[BSP_LUMP.BRUSHSIDES].length/8;
 const pointEntities=entities.filter(entity=>entity.origin&&entity.classname!=="worldspawn");
 const textures=[...textureFaces.entries()]
  .sort((left,right)=>right[1]-left[1]||left[0].localeCompare(right[0]))
  .map(([name,count])=>({name,count}));

 return {
  schema:SOURCE1_BSP_WORLD_SCHEMA,
  source:{sha256:digest(b),bytes:b.length,version:directory.version,revision:directory.revision},
  stats:{faces:faceCount,worldFaces:drawn.length,skippedWorldFaces:skipped,
   planes:planeCount,vertices:vertexCount,edges:edgeCount,surfedges:surfedgeCount,
   texinfos:texinfoCount,models:models.length/MODEL_BYTES,brushes,brushSides,
   entities:entities.length,pointEntities:pointEntities.length,
   visibilityBytes:lumps[BSP_LUMP.VISIBILITY].length,
   lightingBytes:lumps[BSP_LUMP.LIGHTING].length,
   physicsBytes:lumps[BSP_LUMP.PHYSICS].length},
  bounds:{mins:mins.map(value=>Number(value.toFixed(2))),
   maxs:maxs.map(value=>Number(value.toFixed(2)))},
  worldspawn:worldspawn?{skyname:worldspawn.keys.skyname??null,
   message:worldspawn.keys.message??null,classname:"worldspawn"}:null,
  textures,
  geometry:{positions:flat,faces:drawn.map(face=>({first:face.first,count:face.count,
   normal:face.normal,color:face.color,texture:face.texture,center:face.center}))},
  entities:entities.map(entity=>({classname:entity.classname,targetname:entity.targetname,
   model:entity.model,origin:entity.origin}))
 };
}

/** One self-contained page: packet JSON plus the tracked viewer source.
 *
 * `provenance` is an optional R353 badge. When present it becomes a fixed panel
 * on the page, so a reviewer sees what chain produced these bytes without
 * running a separate CLI. Omitting it leaves the page byte-identical to R350.
 */
export function buildBspWorldHtml({packet,viewerSource,title="Source BSP 世界预览",
 provenance=null}){
 if(!packet||packet.schema!==SOURCE1_BSP_WORLD_SCHEMA)
  throw new VmfError("R350_WORLD_PACKET","A verified world packet is required");
 if(typeof viewerSource!=="string"||viewerSource.length<500)
  throw new VmfError("R350_WORLD_VIEWER","Tracked viewer source required");
 if(/<\/script/i.test(viewerSource))
  throw new VmfError("R350_WORLD_VIEWER","Viewer source may not close its own script tag");
 const panel=provenancePanel(provenance);
 const json=JSON.stringify(packet).replace(/</g,"\\u003c");
 const escape=text=>String(text).replace(/[&<>"]/g,ch=>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[ch]));
 return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · ${packet.source.sha256.slice(0,12)}</title>
<style>
html,body{margin:0;height:100%;background:#12161c;color:#dfe7ef;
 font:13px/1.45 "Segoe UI",system-ui,sans-serif;overflow:hidden}
#view{display:block;width:100vw;height:100vh;cursor:grab}
#view.dragging{cursor:grabbing}
#hud{position:fixed;left:14px;top:12px;padding:10px 12px;border-radius:8px;
 background:rgba(10,14,19,.72);border:1px solid #27303a;max-width:360px;
 pointer-events:none;font-variant-numeric:tabular-nums}
#hud h1{margin:0 0 6px;font-size:13px;font-weight:600;color:#f2f6fa}
#hud dl{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;margin:0}
#hud dt{color:#8d9aa8}
#hud dd{margin:0;color:#d7e2ec}
#keys{position:fixed;right:14px;bottom:12px;color:#7d8b99;font-size:12px;
 text-align:right;pointer-events:none}
#notice{position:fixed;left:14px;bottom:12px;color:#f0b46a;font-size:12px;
 max-width:420px;pointer-events:none}
#provenance{position:fixed;right:14px;top:12px;padding:9px 11px;border-radius:8px;
 background:rgba(10,14,19,.78);border:1px solid #27303a;max-width:330px;
 pointer-events:none;font-variant-numeric:tabular-nums}
#provenance.ok{border-color:#2f6f4f}
#provenance.warn{border-color:#7a6326}
#provenance.bad{border-color:#7a3a3a}
#provenance h2{margin:0 0 4px;font-size:12px;font-weight:600;color:#f2f6fa}
#provenance dl{display:grid;grid-template-columns:auto 1fr;gap:1px 8px;margin:0;
 font-size:11px}
#provenance dt{color:#8d9aa8}
#provenance dd{margin:0;color:#d7e2ec;word-break:break-all}
#provenance p{margin:5px 0 0;font-size:11px;line-height:1.35;color:#a9b6c4}
</style></head>
<body><canvas id="view"></canvas>
<div id="hud"><h1>Source BSP 世界预览 · 平面着色</h1><dl id="stats"></dl></div>
<div id="notice">纹理未解码（按材质名着色）；仅绘制 world model 多边形。</div>
${panel}
<div id="keys">拖拽旋转 · 滚轮缩放 · Shift+拖拽平移 · W 线框 · E 实体 · B 背面 · C 剖切 · R 复位</div>
<script type="application/json" id="bsp-world-data">${json}</script>
<script>${viewerSource}</script>
</body></html>`;
}

export function findWorldViewerSource({root,readFile=readFileSync}={}){
 const file=`${root}/checks/bsp-world-viewer-r350.js`;
 if(!existsSync(file))throw new VmfError("R350_WORLD_VIEWER","Tracked viewer is missing");
 return readFile(file,"utf8");
}

/** Summary written next to the page: never the whole polygon soup. */
export function worldReport(packet,{page=null,generatedFrom=null}={}){
 return {
  schema:SOURCE1_BSP_WORLD_SCHEMA,
  source:packet.source,
  generatedFrom,
  page,
  stats:packet.stats,
  bounds:packet.bounds,
  worldspawn:packet.worldspawn,
  textures:packet.textures.slice(0,24),
  textureTotal:packet.textures.length,
  entityClasses:[...new Set(packet.entities.map(x=>x.classname).filter(Boolean))]
   .sort()
 };
}



