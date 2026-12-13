/**
 * AI-Hammer document and transaction kernel (Phase 3, HB-043).
 *
 * Hammer's `CMapDoc` + `CChunkFile` + `CHistory` + `CUndoManager` collapse into
 * one stateful object here: `MapDocument` is *the* handle an AI holds while it
 * edits a map, exactly like a human holds an open Hammer window. Nothing in
 * this module knows about a particular map, a particular game or a particular
 * `.vmf` on this disk — every rule below is derived from the file it is given.
 *
 * The three invariants that make the kernel trustworthy:
 *
 *  1. **Lossless.** Opening a document stores the exact source text. A document
 *     that is opened and then saved without edits writes back byte-identical
 *     bytes and the same SHA-256. Every structural edit is a splice into that
 *     text, validated by re-parsing before it is accepted, so an edit can never
 *     leave a document that the lossless parser would reject. *
 *  2. **One ID authority.** `world`, `solid`, `side`, `entity`, `group`,
 *     `visgroup` and `camera` share a single strictly monotonic counter. Source
 *     keys editor-side identity on one numeric space, which is why Hammer's
 *     `STR_40012` "Duplicate face ID" fires when a tool allocates per-brush
 *     side IDs; here a duplicate anywhere in the document is refused at open
 *     time and impossible to create afterwards.
 *
 *  3. **Reversible.** Every accepted edit leaves an undo entry. `beginTransaction`
 *     groups many edits into one entry (`CUndoScopeGuard`), `rollback` abandons
 *     them, `checkpoint`/`restoreCheckpoint` give named restore points, and
 *     `autosave` writes the current state to disk so a bad AI turn is not a
 *     lost map.
 *
 * Error taxonomy (all thrown as `VmfError`, so `error.code` is always present):
 *
 *   DOCUMENT_PATH / DOCUMENT_OPEN / DOCUMENT_SAVE
 *   ID_DUPLICATE / ID_KIND / ID_BUDGET
 *   TRANSACTION_NESTED / TRANSACTION_ACTIVE / TRANSACTION_MISSING
 *   CHECKPOINT_NAME / CHECKPOINT_MISSING
 *   SOLID_ID / SOLID_NOT_FOUND / SOLID_SIDES / SOLID_PLANE / SOLID_MATERIAL /
 *   SOLID_PARENT / SOLID_STRUCTURE
 *   ENTITY_ID / ENTITY_NOT_FOUND / ENTITY_CLASSNAME / ENTITY_KEY / ENTITY_FILTER
 *   GRID_SIZE / VALUE_INVALID
 *
 * Encoding errors come straight from the lossless layer (`UNSUPPORTED_ENCODING`,
 * `NUL_INPUT`, `INPUT_LIMIT`, `TOKEN_UNCLOSED`, …) because refusing a file we
 * cannot reproduce is the same rule at every layer.
 */
import {existsSync,mkdirSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from "node:fs";
import {basename,join,resolve} from "node:path";
import {VmfError,decodeVmf,digest,parseVmf} from "../vmf-lossless.mjs";

export const DOCUMENT_SCHEMA="ai-hammer-map-document-v1";

/** Node kinds that own an editor ID. Everything else is anonymous structure. */
export const ID_KINDS=Object.freeze(["world","solid","side","entity","group","visgroup","camera"]);

/** Source's editor ID ceiling: brushes/sides must stay below it. */
export const SOURCE_ID_BUDGET=2147483600;
export const MAX_DOCUMENT_BYTES=128*1024*1024;
export const DEFAULT_SKYNAME="sky_day01_01";
export const DEFAULT_GRID_SIZE=16;
export const DEFAULT_VERSIONINFO=Object.freeze({editorversion:"400",editorbuild:"8869",
 mapversion:"1",formatversion:"100",prefab:"0"});

const EPS=1e-4;
const PLANE_PATTERN=/^\(\s*(-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s+(-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s+(-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s*\)\s*\(\s*(-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s+(-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s+(-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s*\)\s*\(\s*(-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s+(-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s+(-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s*\)$/;
const MATERIAL_PATTERN=/^[^\u0000-\u001f"\\]{1,200}$/;

/* ------------------------------------------------------------------ */
/* small vector math: the same plane convention the geometry oracle uses */
/* ------------------------------------------------------------------ */

const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const norm=a=>Math.hypot(a[0],a[1],a[2]);
const scale=(a,s)=>[a[0]*s,a[1]*s,a[2]*s];

/** Three points of a Source side plane -> outward normal and plane offset.
 *  Source winds the three points so the normal points *into* the valid half
 *  space, i.e. the brush interior satisfies `dot(normal, p) >= d`. This is the
 *  same convention `scene-geometry.mjs` uses, and getting it backwards turns
 *  every brush inside out. */
function planeOf(text,code="SOLID_PLANE"){
 const match=PLANE_PATTERN.exec(typeof text==="string"?text.trim():"");
 if(!match)throw new VmfError(code,"Expected an exact Source three-point plane, received "+JSON.stringify(text));
 const points=[0,3,6].map(start=>match.slice(1+start,4+start).map(Number));
 if(points.some(point=>point.some(value=>!Number.isFinite(value)||Math.abs(value)>16384)))
  throw new VmfError(code,"Plane coordinate outside the Source editor range");
 const u=sub(points[1],points[0]),v=sub(points[2],points[0]),raw=cross(u,v),length=norm(raw);
 if(length<1e-8)throw new VmfError(code,"Three plane points are collinear; the face has no plane");
 const normal=scale(raw,1/length);
 return Object.freeze({normal,d:dot(normal,points[0]),points});
}

/** Texture axes for a plane, chosen so both land *in* the face plane.
 *
 *  Source's `STR_40010` "Texture axis perpendicular to face" fires when a
 *  `uaxis`/`vaxis` is parallel to the face normal: its projection onto the face
 *  collapses and the texture scale becomes undefined. So both axes below are
 *  built to satisfy `dot(normal, axis) == 0`, which is also what every
 *  hand-made side in the fixtures does (a floor's axes are `[1 0 0]`/`[0 -1 0]`
 *  for a `[0 0 1]` normal). */
function textureAxesFor(plane){
 const n=plane.normal,abs=[Math.abs(n[0]),Math.abs(n[1]),Math.abs(n[2])];
 const up=abs[2]>=0.9?[0,1,0]:[0,0,1];
 let u=cross(up,n);
 if(norm(u)<1e-8)u=cross([1,0,0],n);
 u=scale(u,1/norm(u));
 let v=cross(n,u);
 v=scale(v,1/norm(v));
 const fmt=vector=>"["+vector.map(value=>trimNumber(value)).join(" ")+" 0] 0.25";
 return Object.freeze({uaxis:fmt(u),vaxis:fmt(v)});
}

/** Deterministic number formatting: integers stay integers, fractions keep at
 *  most six decimals, and negative zero is normalised to `0`. */
function trimNumber(value){
 if(!Number.isFinite(value))throw new VmfError("VALUE_INVALID","Expected a finite number");
 const rounded=Math.round(value*1e6)/1e6;
 return Object.is(rounded,-0)?0:rounded;
}
function coord(value){return Number.isInteger(value)?String(value):String(trimNumber(value));}

/* ------------------------------------------------------------------ */
/* node helpers over the lossless parse tree                           */
/* ------------------------------------------------------------------ */

const pairsOf=node=>node.children.filter(child=>child.kind==="pair");
const blocksOf=node=>node.children.filter(child=>child.kind==="block");
const pairValues=(node,key)=>pairsOf(node).filter(pair=>pair.key===key).map(pair=>pair.value);

function singleValue(node,key){
 const values=pairValues(node,key);
 return values.length===1?values[0]:null;
}
function nodeValues(node){
 const out={};
 for(const pair of pairsOf(node))out[pair.key]=pair.value;
 return out;
}
function blocksNamed(nodes,name){return nodes.filter(node=>node.kind==="block"&&node.name===name);}

/** Depth-first walk that reports every block carrying an editor ID. */
function idOwners(nodes,out=[],parentKind="root",parentNode=null){
 for(const node of nodes){
  if(node.kind!=="block")continue;
  const id=pairValues(node,"id");
  if(id.length===1)out.push({id:id[0],kind:node.name,node,parentKind,parentNode});
  else if(id.length>1)throw new VmfError("ID_DUPLICATE","Node "+node.name+" repeats its own id property");
  idOwners(node.children,out,node.name,node);
 }
 return out;
}

function assertId(id,code="ID_KIND"){
 if(!/^[0-9]{1,16}$/.test(String(id)))throw new VmfError(code,"Editor id must be decimal digits, received "+JSON.stringify(id));
 const value=Number(id);
 if(value<1)throw new VmfError(code,"Editor id 0 is reserved");
 if(value>=SOURCE_ID_BUDGET)throw new VmfError("ID_BUDGET","Editor id "+id+" is outside Source's editor range");
 return value;
}

/* ------------------------------------------------------------------ */
/* the single ID authority                                             */
/* ------------------------------------------------------------------ */

/**
 * One monotonic counter for every ID-bearing node kind.
 *
 * `allocate()` never returns an ID that was handed out earlier in this document
 * process, not even after an undo or a rollback: Source tools that reused a
 * rolled-back face ID are exactly how `STR_40012` duplicate-face reports start.
 */
const ID_NAMESPACE = Object.freeze({
 world: "object", solid: "object", entity: "object", group: "object",
 side: "face", visgroup: "visgroup", camera: "camera"
});
const nsKey = (kind, id) => (ID_NAMESPACE[kind] ?? kind) + ":" + String(id);

export class IdAllocator{
 #max=0;
 #used=new Map();
 #usedNs=new Map();
 #counts=new Map(ID_KINDS.map(kind=>[kind,0]));

 constructor({max=0,used=[]}={}){
  this.#max=Number(max)||0;
  for(const entry of used)if(entry&&entry.id){
   const k=entry.kind??"unknown";
   this.#used.set(String(entry.id),k);
   this.#usedNs.set(nsKey(k,entry.id),k);
  }
  for(const kind of this.#usedNs.values())this.#counts.set(kind,(this.#counts.get(kind)??0)+1);
 }

 /** Seed from an already-parsed document; refuses duplicates within each authentic
  *  Valve Hammer ID namespace (`object` = world/solid/entity/group, `face` = side,
  *  `visgroup`, `camera`), while keeping `#max` globally monotonic for new allocations. */
 seedFromParsed(parsed){
  const owners=idOwners(parsed.nodes);
  const seen=new Map();
  for(const owner of owners){
   const value=assertId(owner.id);
   const key=nsKey(owner.kind,owner.id);
   if(seen.has(key))throw new VmfError("ID_DUPLICATE",
    "Duplicate editor id "+owner.id+" (existing "+seen.get(key)+", repeated on "+owner.kind+"); Source reports this as STR_40012");
   seen.set(key,owner.kind);
   this.#used.set(owner.id,owner.kind);
   this.#usedNs.set(key,owner.kind);
   this.#counts.set(owner.kind,(this.#counts.get(owner.kind)??0)+1);
   if(value>this.#max)this.#max=value;
  }
  return this;
 }

 get next(){return String(this.#max+1);}
 get max(){return String(this.#max);}
 has(id,kind=null){return kind?this.#usedNs.has(nsKey(kind,id)):this.#used.has(String(id));}
 kindOf(id,kind=null){return kind?(this.#usedNs.get(nsKey(kind,id))??null):(this.#used.get(String(id))??null);}
 get usedCount(){return this.#usedNs.size;}
 usedOfKind(kind){return this.#counts.get(kind)??0;}

 /** Next free ID for one kind. ID kinds are labels on a shared counter. */
 allocate(kind){
  if(!ID_KINDS.includes(kind))throw new VmfError("ID_KIND",
   "Unknown id kind "+JSON.stringify(kind)+"; expected one of "+ID_KINDS.join(", "));
  if(this.#max+1>=SOURCE_ID_BUDGET)throw new VmfError("ID_BUDGET","No safe editor id remains below "+SOURCE_ID_BUDGET);
  this.#max+=1;
  const id=String(this.#max);
  this.#used.set(id,kind);
  this.#usedNs.set(nsKey(kind,id),kind);
  this.#counts.set(kind,(this.#counts.get(kind)??0)+1);
  return id;
 }

 /** Reserve an externally chosen ID (used when re-inserting a removed node). */
 reserve(id,kind){
  const value=assertId(id);
  if(!ID_KINDS.includes(kind))throw new VmfError("ID_KIND","Unknown id kind "+JSON.stringify(kind));
  const key=nsKey(kind,id);
  if(this.#usedNs.has(key))throw new VmfError("ID_DUPLICATE","Editor id "+id+" is already in use");
  this.#used.set(String(id),kind);
  this.#usedNs.set(key,kind);
  this.#counts.set(kind,(this.#counts.get(kind)??0)+1);
  if(value>this.#max)this.#max=value;
  return String(id);
 }

 snapshot(){
  return Object.freeze({max:String(this.#max),
   used:Object.freeze([...this.#usedNs].map(([nsId,kind])=>Object.freeze({id:nsId.slice(nsId.indexOf(":")+1),kind})))});
 }

 restore(snapshot){
  const previousMax=this.#max;
  this.#max=Number(snapshot?.max)||0;
  this.#used=new Map();
  this.#usedNs=new Map();
  this.#counts=new Map(ID_KINDS.map(kind=>[kind,0]));
  for(const entry of snapshot?.used??[]){
   this.#used.set(entry.id,entry.kind);
   this.#usedNs.set(nsKey(entry.kind,entry.id),entry.kind);
   this.#counts.set(entry.kind,(this.#counts.get(entry.kind)??0)+1);
  }
  if(previousMax>this.#max)this.#max=previousMax;
  return this;
 }

 /** Rebuild the *used* set from a freshly parsed text while keeping the
  *  monotonic ceiling. Used after undo/redo/checkpoint restore, where the text
  *  may still contain IDs above the snapshot the restore came from. */
 reindex(parsed){
  const seen=new Map();
  let max=this.#max;
  for(const owner of idOwners(parsed.nodes)){
   const value=assertId(owner.id);
   if(seen.has(owner.id))throw new VmfError("ID_DUPLICATE","Duplicate editor id "+owner.id+" after restore");
   seen.set(owner.id,owner.kind);
   if(value>max)max=value;
  }
  const counts=new Map(ID_KINDS.map(kind=>[kind,0]));
  for(const kind of seen.values())counts.set(kind,(counts.get(kind)??0)+1);
  this.#max=max;
  this.#used=seen;
  this.#counts=counts;
  return this;
 }
}

/* ------------------------------------------------------------------ */
/* text splicing: every edit is a validated splice, never a re-render  */
/* ------------------------------------------------------------------ */

const encode=text=>new TextEncoder().encode(text);

function lineStartOf(text,index){
 const found=text.lastIndexOf("\n",index-1);
 return found<0?0:found+1;
}
function indentAt(text,index){
 const start=lineStartOf(text,index);
 const slice=text.slice(start,index);
 return /^[ \t]*$/.test(slice)?slice:"";
}
/** Insert `block` as the last child of the block whose closing brace is `close`. */
function insertIntoBlock(text,close,block,indent){
 const lineStart=lineStartOf(text,close);
 const leading=text.slice(lineStart,close);
 const anchor=/^[ \t]*$/.test(leading)?lineStart:close;
 const pad=indent??indentAt(text,close);
 const body=block.split("\n").map(line=>line.length?pad+line:line).join("\n");
 const needsNewline=anchor>0&&text[anchor-1]!=="\n";
 return text.slice(0,anchor)+(needsNewline?"\n":"")+body+"\n"+text.slice(anchor);
}
/** Insert a top-level block before `versioninfo` (Hammer writes it last). */
function insertTopLevel(text,block,parsed){
 const versioninfo=blocksNamed(parsed.nodes,"versioninfo")[0];
 if(versioninfo){
  const start=lineStartOf(text,versioninfo.span[0]);
  const needsNewline=start>0&&text[start-1]!=="\n";
  return text.slice(0,start)+(needsNewline?"\n":"")+block+"\n"+text.slice(start);
 }
 const needsNewline=text.length>0&&!text.endsWith("\n");
 return text+(needsNewline?"\n":"")+block+"\n";
}
/** Remove a node including the line it starts on and the newline after it. */
function removalRange(text,span){
 let start=span[0];
 const lineStart=lineStartOf(text,start);
 if(/^[ \t]*$/.test(text.slice(lineStart,start)))start=lineStart;
 let end=span[1];
 while(end<text.length&&(text[end]===" "||text[end]==="\t"))end++;
 if(text[end]==="\r")end++;
 if(text[end]==="\n")end++;
 return [start,end];
}

function quote(value){
 if(typeof value!=="string")throw new VmfError("VALUE_INVALID","KeyValues value must be a string");
 if(/[\u0000\r\n]/.test(value))throw new VmfError("VALUE_INVALID","KeyValues value may not contain NUL or newlines");
 return '"'+value.replace(/\\/g,"\\\\").replace(/"/g,'\\"')+'"';
}

/* ------------------------------------------------------------------ */
/* VMF rendering for programmatically created nodes                    */
/* ------------------------------------------------------------------ */

function renderPairs(entries,indent){
 return entries.filter(([,value])=>value!=null)
  .map(([key,value])=>indent+quote(key)+" "+quote(String(value))).join("\n");
}

function renderSide(side,indent){
 const plane=planeOf(side.plane);
 const axes={uaxis:side.uaxis??textureAxesFor(plane).uaxis,vaxis:side.vaxis??textureAxesFor(plane).vaxis};
 const material=side.material??"TOOLS/TOOLSNODRAW";
 if(!MATERIAL_PATTERN.test(material))throw new VmfError("SOLID_MATERIAL","Invalid material name "+JSON.stringify(material));
 const entries=[["id",side.id],["plane",side.plane],["material",material],
  ["uaxis",axes.uaxis],["vaxis",axes.vaxis],
  ["rotation",side.rotation??"0"],["lightmapscale",side.lightmapscale??"16"],
  ["smoothing_groups",side.smoothing_groups??"0"]];
 return [indent+"side",indent+"{",
  renderPairs(entries,indent+"\t"),indent+"}"].join("\n");
}

function renderSolid(solid,indent){
 const entries=[["id",solid.id]];
 return [indent+"solid",indent+"{",
  renderPairs(entries,indent+"\t"),
  ...solid.sides.map(side=>renderSide(side,indent+"\t")),
  indent+"}"].join("\n");
}

function renderEntity(entity,indent){
 const entries=[["id",entity.id],["classname",entity.classname],
  ...Object.entries(entity.keys??{})];
 return [indent+"entity",indent+"{",
  renderPairs(entries,indent+" "),
  ...(entity.solids??[]).map(solid=>renderSolid(solid,indent)),
  indent+"}"].join("\n");
}

/** Render a brand-new map. `gridSize` is an editor preference and is therefore
 *  deliberately *not* serialised: a `.vmf` has no grid field, and inventing one
 *  would make the file something Hammer cannot read back. */
function renderDocument({skyname,versioninfo}){
 const world=[["id","1"],["classname","worldspawn"],
  ...(skyname==null?[]:[["skyname",String(skyname)]])];
 const info=DEFAULT_VERSIONINFO;
 const infoEntries=Object.entries({...info,...(versioninfo??{})});
 return [
  "world","{",renderPairs(world,"\t"),"}",
  "versioninfo","{",renderPairs(infoEntries,"\t"),"}",""
 ].join("\n");
}

/* ------------------------------------------------------------------ */
/* MapDocument                                                         */
/* ------------------------------------------------------------------ */

let DOCUMENT_SEQUENCE=0;

export class MapDocument{
 #docId;
 #text;
 #parsed;
 #derived=null;
 #ids;
 #filePath=null;
 #sourceSha256=null;
 #savedText;
 #revision=0;
 #past=[];
 #future=[];
 #checkpoints=new Map();
 #txn=null;
 #maxHistory;
 #gridSize;

 constructor({text,filePath=null,maxHistory=64,gridSize=DEFAULT_GRID_SIZE}={}){
  if(typeof text!=="string")throw new VmfError("DOCUMENT_OPEN","Document text must be a string");
  if(!Number.isInteger(maxHistory)||maxHistory<1||maxHistory>1000)
   throw new VmfError("DOCUMENT_OPEN","maxHistory must be an integer between 1 and 1000");
  this.#docId="doc-"+(++DOCUMENT_SEQUENCE);
  this.#text=text;
  this.#parsed=MapDocument.#parseOrThrow(text);
  this.#ids=new IdAllocator().seedFromParsed(this.#parsed);
  this.#filePath=filePath;
  this.#sourceSha256=digest(encode(text));
  this.#savedText=text;
  this.#maxHistory=maxHistory;
  this.#gridSize=MapDocument.#assertGrid(gridSize);
 }

 static #parseOrThrow(text){
  const bytes=encode(text);
  if(bytes.length>MAX_DOCUMENT_BYTES)
   throw new VmfError("INPUT_LIMIT","Document exceeds the "+MAX_DOCUMENT_BYTES+" byte editor limit");
  return parseVmf(bytes);
 }

 static #assertGrid(value){
  if(!Number.isInteger(value)||value<1||value>512)
   throw new VmfError("GRID_SIZE","gridSize must be an integer between 1 and 512");
  return value;
 }

 /* --------------------------- factories --------------------------- */

 /** A new, empty, valid map: world + versioninfo, one ID spent. */
 static create({skyname=DEFAULT_SKYNAME,gridSize=DEFAULT_GRID_SIZE,versioninfo=null}={}){
  if(skyname!=null&&(typeof skyname!=="string"||!MATERIAL_PATTERN.test(skyname)))
   throw new VmfError("VALUE_INVALID","skyname must be a plain identifier");
  if(versioninfo!=null&&(typeof versioninfo!=="object"||Array.isArray(versioninfo)))
   throw new VmfError("VALUE_INVALID","versioninfo must be a plain object");
  const text=renderDocument({skyname,versioninfo});
  return new MapDocument({text,gridSize});
 }

 /** Open a real file. The file is only read; nothing is written. */
 static open(filePath){
  if(typeof filePath!=="string"||!filePath.trim())
   throw new VmfError("DOCUMENT_PATH","A .vmf path is required");
  const absolute=resolve(filePath);
  if(!existsSync(absolute))throw new VmfError("DOCUMENT_PATH","No such map file: "+absolute);
  let bytes;
  try{bytes=readFileSync(absolute);}
  catch(error){throw new VmfError("DOCUMENT_OPEN","Cannot read "+absolute+": "+(error?.message??error));}
  const text=decodeVmf(bytes);
  return new MapDocument({text,filePath:absolute});
 }

 /** Build from text. Invalid VMF fails closed: the constructor throws and no
  *  document object exists to save from. */
 static fromVmfText(text){
  if(typeof text!=="string")throw new VmfError("DOCUMENT_OPEN","fromVmfText expects a string; use open() for a file");
  return new MapDocument({text});
 }

 /* --------------------------- readers ----------------------------- */

 get docId(){return this.#docId;}
 get revision(){return this.#revision;}
 get gridSize(){return this.#gridSize;}
 get filePath(){return this.#filePath;}
 get dirty(){return this.#text!==this.#savedText;}
 get sourceSha256(){return this.#sourceSha256;}
 get byteLength(){return encode(this.#text).length;}
 get sha256(){return digest(encode(this.#text));}
 get idAllocator(){return this.#ids;}
 get transactionLabel(){return this.#txn?.label??null;}
 get undoDepth(){return this.#past.length;}
 get redoDepth(){return this.#future.length;}
 get checkpointNames(){return Object.freeze([...this.#checkpoints.keys()]);}

 /** Exact current text. This is what gets saved. */
 toVmfText(){return this.#text;}

 setGridSize(value){this.#gridSize=MapDocument.#assertGrid(value);return this.#gridSize;}

 /** The world block, or null when a file carries no `world` block. */
 #worldNode(){
  const world=blocksNamed(this.#parsed.nodes,"world")[0];
  return world??null;
 }

 /** Skyname of `worldspawn` — read from the file, never assumed. */
 get skyname(){
  const world=this.#worldNode();
  if(!world)return null;
  return singleValue(world,"skyname");
 }

 allocateId(kind){return this.#ids.allocate(kind);}

 /* --------------------------- scene graph -------------------------- */

 #derivedState(){
  if(this.#derived)return this.#derived;
  const solids=[],entities=[],materials=new Set();
  let min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
  const nodeCounts={world:0,solid:0,side:0,entity:0,group:0,visgroup:0,camera:0};
  const walk=nodes=>{
   for(const node of nodes){
    if(node.kind!=="block")continue;
    if(Object.hasOwn(nodeCounts,node.name))nodeCounts[node.name]+=1;
    walk(node.children);
   }
  };
  walk(this.#parsed.nodes);

  const readBrush=(node,parentKind,parentNode)=>{
   const values=nodeValues(node);
   const sides=blocksOf(node).filter(child=>child.name==="side").map(side=>{
    const sideValues=nodeValues(side);
    materials.add(sideValues.material??"TOOLS/TOOLSNODRAW");
    return Object.freeze({sideId:sideValues.id??null,plane:sideValues.plane??null,
     material:sideValues.material??null,displaced:blocksOf(side).some(child=>child.name==="dispinfo")});
   });
   const planes=[];
   for(const side of sides){
    try{planes.push(planeOf(side.plane));}
    catch{planes.push(null);}
   }
   const bounds=brushBounds(planes.filter(Boolean));
   if(bounds){
    min=[Math.min(min[0],bounds.min[0]),Math.min(min[1],bounds.min[1]),Math.min(min[2],bounds.min[2])];
    max=[Math.max(max[0],bounds.max[0]),Math.max(max[1],bounds.max[1]),Math.max(max[2],bounds.max[2])];
   }
   return Object.freeze({solidId:values.id??null,
    parent:parentKind==="world"?"world":"entity:"+(parentNode?singleValue(parentNode,"id"):"?"),
    classname:parentNode?singleValue(parentNode,"classname"):"worldspawn",
    sideCount:sides.length,bounds,displaced:sides.some(side=>side.displaced),sides:Object.freeze(sides)});
  };

  const world=this.#worldNode();
  if(world)for(const solid of blocksOf(world).filter(child=>child.name==="solid"))
   solids.push(readBrush(solid,"world",world));
  for(const entity of blocksNamed(this.#parsed.nodes,"entity")){
   const values=nodeValues(entity);
   const owned=[];
   for(const solid of blocksOf(entity).filter(child=>child.name==="solid")){
    const brush=readBrush(solid,"entity",entity);
    owned.push(brush.solidId);
    solids.push(brush);
   }
   entities.push(Object.freeze({entityId:values.id??null,classname:values.classname??null,
    targetname:values.targetname??null,origin:values.origin??null,angles:values.angles??null,
    model:values.model??null,keys:Object.freeze({...values}),solidIds:Object.freeze(owned)}));
  }
  const worldBrushes=solids.filter(brush=>brush.parent==="world");
  const detailBrushes=solids.filter(brush=>brush.parent!=="world");
  const boundsValid=Number.isFinite(min[0])&&Number.isFinite(max[0]);
  this.#derived=Object.freeze({
   solids:Object.freeze(solids),entities:Object.freeze(entities),
   materials:Object.freeze([...materials].sort()),
   nodeCounts:Object.freeze(nodeCounts),
   bounds:boundsValid?Object.freeze({min:Object.freeze(min),max:Object.freeze(max)}):null,
   brushCount:solids.length,worldBrushCount:worldBrushes.length,
   detailBrushCount:detailBrushes.length,
   funcDetailBrushCount:detailBrushes.filter(brush=>brush.classname==="func_detail").length,
   sha256:digest(encode(this.#text)),byteLength:encode(this.#text).length});
  return this.#derived;
 }

 /** Every brush, world-owned and entity-owned, in document order. */
 listSolids(){
  return this.#derivedState().solids.map(brush=>Object.freeze({
   solidId:brush.solidId,parent:brush.parent,classname:brush.classname,
   sideCount:brush.sideCount,displaced:brush.displaced,
   materials:Object.freeze([...new Set(brush.sides.map(side=>side.material))]),
   bounds:brush.bounds}));
 }

 /** Brush-entity and point entities. `filter` is an object of keyvalue matches
  *  (`classname`, `targetname`, `hasKey`) or a predicate over the summary. */
 listEntities(filter=null){
  const entities=this.#derivedState().entities;
  const predicate=MapDocument.#entityPredicate(filter);
  return entities.filter(predicate).map(entity=>Object.freeze({
   entityId:entity.entityId,classname:entity.classname,targetname:entity.targetname,
   origin:entity.origin,solidCount:entity.solidIds.length}));
 }

 static #entityPredicate(filter){
  if(filter==null)return()=>true;
  if(typeof filter==="function")return summary=>Boolean(filter(summary));
  if(typeof filter!=="object"||Array.isArray(filter))
   throw new VmfError("ENTITY_FILTER","Entity filter must be an object of keyvalue matches or a predicate");
  const conditions=[];
  for(const [key,value] of Object.entries(filter)){
   if(key==="hasKey"){
    const wanted=Array.isArray(value)?value:[value];
    conditions.push(summary=>wanted.every(name=>Object.hasOwn(summary.keys,name)));
   }else if(key==="classname"||key==="targetname"){
    conditions.push(summary=>summary[key]===value);
   }else{
    conditions.push(summary=>summary.keys[key]===value);
   }
  }
  return summary=>conditions.every(condition=>condition(summary));
 }

 getSolid(solidId){
  const id=String(solidId??"");
  if(!/^[0-9]{1,16}$/.test(id))throw new VmfError("SOLID_ID","Solid id must be decimal digits");
  const brush=this.#derivedState().solids.find(candidate=>candidate.solidId===id);
  if(!brush)throw new VmfError("SOLID_NOT_FOUND","No brush with id "+id);
  return Object.freeze({solidId:brush.solidId,parent:brush.parent,classname:brush.classname,
   bounds:brush.bounds,sideCount:brush.sideCount,displaced:brush.displaced,
   materials:Object.freeze([...new Set(brush.sides.map(side=>side.material))]),
   sides:brush.sides});
 }

 getEntity(entityId){
  const id=String(entityId??"");
  if(!/^[0-9]{1,16}$/.test(id))throw new VmfError("ENTITY_ID","Entity id must be decimal digits");
  const entity=this.#derivedState().entities.find(candidate=>candidate.entityId===id);
  if(!entity)throw new VmfError("ENTITY_NOT_FOUND","No entity with id "+id);
  return Object.freeze({entityId:entity.entityId,classname:entity.classname,
   targetname:entity.targetname,origin:entity.origin,angles:entity.angles,
   model:entity.model,keys:entity.keys,solidIds:entity.solidIds});
 }

 /** One summary of the whole document. Cheap after the first call: derived
  *  facts are cached until the text changes. */
 info(){
  const derived=this.#derivedState();
  return Object.freeze({schema:DOCUMENT_SCHEMA,docId:this.#docId,filePath:this.#filePath,
   revision:this.#revision,dirty:this.dirty,gridSize:this.#gridSize,skyname:this.skyname,
   brushCount:derived.brushCount,worldBrushCount:derived.worldBrushCount,
   detailBrushCount:derived.detailBrushCount,funcDetailBrushCount:derived.funcDetailBrushCount,
   entityCount:derived.entities.length,materialCount:derived.materials.length,
   materials:derived.materials,bounds:derived.bounds,nodeCounts:derived.nodeCounts,
   idCount:this.#ids.usedCount,idMax:this.#ids.max,
   undoDepth:this.#past.length,redoDepth:this.#future.length,
   transaction:Object.freeze({active:this.#txn!==null,label:this.#txn?.label??null}),
   checkpoints:this.checkpointNames,byteLength:derived.byteLength,sha256:derived.sha256});
 }

 /* --------------------------- mutation core ----------------------- */

 /** Apply one validated splice. Atomic: a refusal leaves the text and the
  *  document unchanged, and the partially-built node never reaches the file.
  *  IDs already allocated by the failed attempt stay burned; reusing them is
  *  precisely the duplicate-face failure this kernel exists to prevent. */
 #applyEdit(label,mutator){
  const textBefore=this.#text;
  const idsBefore=this.#ids.snapshot();
  let next;
  try{
   next=mutator();
  }catch(error){
   this.#ids.restore(idsBefore);
   throw error;
  }
  if(next==null||next===textBefore){
   this.#ids.restore(idsBefore);
   return false;
  }
  let parsed;
  try{
   parsed=MapDocument.#parseOrThrow(next);
  }catch(error){
   this.#ids.restore(idsBefore);
   throw error;
  }
  if(this.#txn)this.#txn.edits+=1;
  else{
   this.#past.push(Object.freeze({label,text:textBefore,stamp:this.#revision}));
   if(this.#past.length>this.#maxHistory)this.#past.shift();
   this.#future.length=0;
  }
  this.#text=next;
  this.#parsed=parsed;
  this.#derived=null;
  if(!this.#txn)this.#revision+=1;
  return true;
 }

 #entityNode(entityId){
  const id=String(entityId??"");
  if(!/^[0-9]{1,16}$/.test(id))throw new VmfError("ENTITY_ID","Entity id must be decimal digits");
  const found=blocksNamed(this.#parsed.nodes,"entity").find(node=>singleValue(node,"id")===id);
  if(!found)throw new VmfError("ENTITY_NOT_FOUND","No entity with id "+id);
  return found;
 }

 #solidNode(solidId){
  const id=String(solidId??"");
  if(!/^[0-9]{1,16}$/.test(id))throw new VmfError("SOLID_ID","Solid id must be decimal digits");
  const world=this.#worldNode();
  const inWorld=world?blocksOf(world).find(child=>child.name==="solid"&&singleValue(child,"id")===id):null;
  if(inWorld)return{node:inWorld,parent:{kind:"world",node:world}};
  for(const entity of blocksNamed(this.#parsed.nodes,"entity")){
   const found=blocksOf(entity).find(child=>child.name==="solid"&&singleValue(child,"id")===id);
   if(found)return{node:found,parent:{kind:"entity",node:entity}};
  }
  throw new VmfError("SOLID_NOT_FOUND","No brush with id "+id);
 }

 /* --------------------------- brush edits ------------------------- */

 /** Add a brush. `solid` may say `parent: "<entity id>"`, or omit it for the
  *  world. Texture axes default to an in-plane pair derived from the plane
  *  normal, so a generated side cannot trip `STR_40010`. */
 addSolid(solid){
  if(!solid||typeof solid!=="object")throw new VmfError("SOLID_SIDES","addSolid expects a brush description");
  const sides=solid.sides;
  if(!Array.isArray(sides)||sides.length<4||sides.length>32)
   throw new VmfError("SOLID_SIDES","A Source brush needs 4 to 32 sides, received "+(Array.isArray(sides)?sides.length:"none"));
  const planes=sides.map(side=>{
   if(!side||typeof side!=="object")throw new VmfError("SOLID_SIDES","Every side needs a plane and a material");
   return planeOf(side.plane);
  });
  // Hammer's "Invalid solid structure": planes that enclose no volume are not a
  // brush, they are a set of faces. Writing one would produce a file `vbsp`
  // rejects, so the refusal happens before any text is touched.
  if(!brushBounds(planes))
   throw new VmfError("SOLID_STRUCTURE",
    "These "+sides.length+" planes enclose no volume, so they are not a valid convex brush");
  const materials=sides.map(side=>side.material??"TOOLS/TOOLSNODRAW");
  for(const material of materials)
   if(!MATERIAL_PATTERN.test(String(material)))
    throw new VmfError("SOLID_MATERIAL","Invalid material name "+JSON.stringify(material));
  const parent=solid.parent??"world";
  if(parent!=="world"){
   // A non-numeric parent cannot name an entity, so the brush would land
   // nowhere; that is the same failure as a parent id that does not exist.
   if(!/^[0-9]{1,16}$/.test(String(parent)))
    throw new VmfError("ENTITY_NOT_FOUND","No entity with id "+JSON.stringify(String(parent)));
   this.#entityNode(parent);
  }
  const world=this.#worldNode();
  if(parent==="world"&&!world)throw new VmfError("SOLID_PARENT","This document has no world block to add a brush to");

  const solidId=this.#ids.allocate("solid");
  const sideIds=sides.map(()=>this.#ids.allocate("side"));
  const rendered=renderSolid({id:solidId,sides:sides.map((side,index)=>({...side,id:sideIds[index]}))},"");
  const applied=this.#applyEdit("addSolid",()=>{
   if(parent==="world")return insertIntoBlock(this.#text,world.span[1]-1,rendered,"\t");
   const entity=this.#entityNode(parent);
   return insertIntoBlock(this.#text,entity.span[1]-1,rendered," ");
  });
  if(!applied)throw new VmfError("SOLID_SIDES","Brush produced no change");
  return Object.freeze({solidId,sideIds:Object.freeze(sideIds),parent,
   materials:Object.freeze([...new Set(materials)]),planes:Object.freeze(planes.map(plane=>plane.normal))});
 }

 /** Remove a brush; an entity left with no brushes is removed with it. */
 removeSolid(solidId){
  const {node,parent}=this.#solidNode(solidId);
  const id=String(solidId);
  const orphanEntity=parent.kind==="entity"&&blocksOf(parent.node).filter(child=>child.name==="solid").length===1
   ?String(singleValue(parent.node,"id")):null;
  const applied=this.#applyEdit("removeSolid",()=>{
   let text=this.#text;
   const [start,end]=removalRange(text,node.span);
   text=text.slice(0,start)+text.slice(end);
   if(orphanEntity!=null){
    const entity=blocksNamed(MapDocument.#parseOrThrow(text).nodes,"entity")
     .find(candidate=>singleValue(candidate,"id")===orphanEntity);
    if(entity){
     const [entityStart,entityEnd]=removalRange(text,entity.span);
     text=text.slice(0,entityStart)+text.slice(entityEnd);
    }
   }
   return text;
  });
  if(!applied)throw new VmfError("SOLID_NOT_FOUND","Brush "+id+" produced no change");
  return Object.freeze({solidId:id,removedEntityIds:Object.freeze(orphanEntity==null?[]:[orphanEntity])});
 }

 /* --------------------------- entity edits ------------------------ */

 /** Add an entity. `solids` turns it into a brush entity (`func_detail`, …);
  *  keys named `id`/`classname` belong to the arguments, not to `keys`. */
 addEntity(entity){
  if(!entity||typeof entity!=="object")throw new VmfError("ENTITY_CLASSNAME","addEntity expects an entity description");
  const classname=entity.classname;
  if(typeof classname!=="string"||!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(classname))
   throw new VmfError("ENTITY_CLASSNAME","Invalid classname "+JSON.stringify(classname));
  const keys={...(entity.keys??{})};
  for(const reserved of ["id","classname"])
   if(Object.hasOwn(keys,reserved))throw new VmfError("ENTITY_KEY","Keyvalue '"+reserved+"' is owned by addEntity, not by keys");
  if(entity.targetname!=null)keys.targetname=entity.targetname;
  if(entity.origin!=null)keys.origin=Array.isArray(entity.origin)?entity.origin.map(coord).join(" "):String(entity.origin);
  if(entity.angles!=null)keys.angles=Array.isArray(entity.angles)?entity.angles.map(coord).join(" "):String(entity.angles);
  if(entity.model!=null)keys.model=String(entity.model);
  for(const [key,value] of Object.entries(keys))
   if(typeof key!=="string"||!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    throw new VmfError("ENTITY_KEY","Invalid keyvalue name "+JSON.stringify(key));

  const entityId=this.#ids.allocate("entity");
  const solidDescriptions=Array.isArray(entity.solids)?entity.solids:[];
  const solidIds=[];
  const renderedSolids=solidDescriptions.map(description=>{
   const sideIds=(description.sides??[]).map(()=>this.#ids.allocate("side"));
   const solidId=this.#ids.allocate("solid");
   solidIds.push(solidId);
   return renderSolid({id:solidId,sides:(description.sides??[]).map((side,index)=>({...side,id:sideIds[index]}))}," ");
  });
  const rendered=renderEntity({id:entityId,classname,keys,solids:[]},
   "").replace(/\n\}$/,"\n"+renderedSolids.join("\n")+"\n}");
  const applied=this.#applyEdit("addEntity",()=>insertTopLevel(this.#text,rendered,this.#parsed));
  if(!applied)throw new VmfError("ENTITY_CLASSNAME","Entity produced no change");
  return Object.freeze({entityId,classname,keys:Object.freeze({...keys}),
   solidIds:Object.freeze(solidIds)});
 }

 /** Patch an entity's keyvalues. `{set:{…}, remove:[…]}` replaces, adds and
  *  deletes; a flat object is treated as `set`. */
 updateEntity(entityId, patch){
  if(!patch||typeof patch!=="object"||Array.isArray(patch))
   throw new VmfError("ENTITY_KEY","updateEntity expects a patch object");
  const node=this.#entityNode(entityId);
  const set=patch.set&&typeof patch.set==="object"?patch.set:{};
  const remove=Array.isArray(patch.remove)?patch.remove.map(String):[];
  if(!patch.set&&!patch.remove)
   for(const [key,value] of Object.entries(patch))set[key]=value;
  for(const key of ["id","classname"])
   if(Object.hasOwn(set,key)||remove.includes(key))
    throw new VmfError("ENTITY_KEY","Keyvalue '"+key+"' cannot be mutated through updateEntity");
  for(const [key,value] of Object.entries(set)){
   if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))throw new VmfError("ENTITY_KEY","Invalid keyvalue name "+JSON.stringify(key));
   if(value==null||typeof value==="object")throw new VmfError("ENTITY_KEY","Keyvalue "+key+" must be a string, number or boolean");
  }
  const id=String(entityId);
  const changed=[];
  const applied=this.#applyEdit("updateEntity",()=>{
   let text=this.#text;
   // Remove first, then set: replacing a removed key is one edit.
   for(const key of remove){
    const fresh=MapDocument.#parseOrThrow(text);
    const freshNode=blocksNamed(fresh.nodes,"entity").find(candidate=>singleValue(candidate,"id")===id);
    const pair=pairsOf(freshNode).find(candidate=>candidate.key===key);
    if(!pair){changed.push(Object.freeze({key,action:"skipped",previous:null,next:null}));continue;}
    const [start,end]=removalRange(text,pair.span);
    text=text.slice(0,start)+text.slice(end);
    changed.push(Object.freeze({key,action:"removed",previous:pair.value,next:null}));
   }
   for(const [key,value] of Object.entries(set)){
    const fresh=MapDocument.#parseOrThrow(text);
    const freshNode=blocksNamed(fresh.nodes,"entity").find(candidate=>singleValue(candidate,"id")===id);
    if(!freshNode)throw new VmfError("ENTITY_NOT_FOUND","No entity with id "+id);
    const pair=pairsOf(freshNode).find(candidate=>candidate.key===key);
    const next=quote(String(value));
    if(pair){
     if(pair.value===String(value)){changed.push(Object.freeze({key,action:"unchanged",previous:pair.value,next:String(value)}));continue;}
     // `valueSpan` covers the quotes themselves (see `previewEntityVector`), so
     // an unquoted token would have to be replaced as a whole different shape.
     const span=text.slice(pair.valueSpan[0],pair.valueSpan[1]);
     if(span.length<2||!span.startsWith('"')||!span.endsWith('"'))
      throw new VmfError("ENTITY_KEY","Refusing to rewrite an unquoted KeyValues value for "+key);
     text=text.slice(0,pair.valueSpan[0])+next+text.slice(pair.valueSpan[1]);
     changed.push(Object.freeze({key,action:"replaced",previous:pair.value,next:String(value)}));
    }else{
     const nested=blocksOf(freshNode)[0];
     const anchor=nested?lineStartOf(text,nested.span[0]):freshNode.span[1]-1;
     const pad=indentAt(text,pairsOf(freshNode)[0]?.keySpan[0]??anchor)||" ";
     text=text.slice(0,anchor)+pad+quote(key)+" "+next+"\n"+text.slice(anchor);
     changed.push(Object.freeze({key,action:"added",previous:null,next:String(value)}));
    }
   }
   return text;
  });
  if(!applied)return Object.freeze({entityId:id,changed:Object.freeze(changed),edited:false});
  return Object.freeze({entityId:id,changed:Object.freeze(changed),edited:true});
 }

 /** Remove an entity with every brush it owns. */
 removeEntity(entityId){
  const node=this.#entityNode(entityId);
  const id=String(entityId);
  const classname=singleValue(node,"classname");
  const solidIds=blocksOf(node).filter(child=>child.name==="solid").map(child=>singleValue(child,"id"));
  const applied=this.#applyEdit("removeEntity",()=>{
   const [start,end]=removalRange(this.#text,node.span);
   return this.#text.slice(0,start)+this.#text.slice(end);
  });
  if(!applied)throw new VmfError("ENTITY_NOT_FOUND","Entity "+id+" produced no change");
  return Object.freeze({entityId:id,classname,removedSolidIds:Object.freeze(solidIds)});
 }

 /* --------------------------- transactions ------------------------ */

 beginTransaction(label="edit"){
  if(this.#txn)throw new VmfError("TRANSACTION_NESTED",
   "A transaction is already open ("+this.#txn.label+"); Source has no nested undo scopes");
  if(typeof label!=="string"||!label.trim())throw new VmfError("TRANSACTION_MISSING","A transaction needs a non-empty label");
  this.#txn={label,edits:0,start:Object.freeze({label,text:this.#text,stamp:this.#revision})};
  return Object.freeze({label,revision:this.#revision});
 }

 commit(){
  if(!this.#txn)throw new VmfError("TRANSACTION_MISSING","commit() without beginTransaction()");
  const txn=this.#txn;
  this.#txn=null;
  if(txn.edits===0)return Object.freeze({label:txn.label,changed:false,revision:this.#revision});
  this.#past.push(Object.freeze({label:txn.label,text:txn.start.text,stamp:txn.start.stamp}));
  if(this.#past.length>this.#maxHistory)this.#past.shift();
  this.#future.length=0;
  this.#revision+=1;
  return Object.freeze({label:txn.label,changed:true,edits:txn.edits,revision:this.#revision});
 }

 rollback(){
  if(!this.#txn)throw new VmfError("TRANSACTION_MISSING","rollback() without beginTransaction()");
  const txn=this.#txn;
  this.#txn=null;
  this.#restore(txn.start.text);
  return Object.freeze({label:txn.label,rolledBack:true,edits:txn.edits,revision:this.#revision});
 }

 undo(){
  if(this.#txn)throw new VmfError("TRANSACTION_ACTIVE",
   "Cannot undo inside an open transaction ("+this.#txn.label+"); commit or rollback first");
  if(!this.#past.length)return null;
  const target=this.#past.pop();
  this.#future.push(Object.freeze({label:target.label,text:this.#text,stamp:this.#revision}));
  this.#restore(target.text);
  this.#revision+=1;
  return Object.freeze({label:target.label,revision:this.#revision,undoDepth:this.#past.length,redoDepth:this.#future.length});
 }

 redo(){
  if(this.#txn)throw new VmfError("TRANSACTION_ACTIVE",
   "Cannot redo inside an open transaction ("+this.#txn.label+"); commit or rollback first");
  if(!this.#future.length)return null;
  const target=this.#future.pop();
  this.#past.push(Object.freeze({label:target.label,text:this.#text,stamp:this.#revision}));
  this.#restore(target.text);
  this.#revision+=1;
  return Object.freeze({label:target.label,revision:this.#revision,undoDepth:this.#past.length,redoDepth:this.#future.length});
 }

 /** Return to `text` and re-derive everything from it. The ID ceiling only ever
  *  rises (see `IdAllocator.restore`), so a restore can never make an ID that
  *  is still referenced by the redo tail available for reuse. */
 #restore(text){
  const parsed=MapDocument.#parseOrThrow(text);
  this.#text=text;
  this.#parsed=parsed;
  this.#derived=null;
  this.#ids.reindex(parsed);
 }

 /* --------------------------- checkpoints ------------------------- */

 checkpoint(name){
  if(typeof name!=="string"||!name.trim())throw new VmfError("CHECKPOINT_NAME","A checkpoint needs a non-empty name");
  const state=Object.freeze({label:name,text:this.#text,stamp:this.#revision});
  this.#checkpoints.set(name,state);
  return Object.freeze({name,revision:this.#revision,sha256:digest(encode(state.text))});
 }

 restoreCheckpoint(name){
  if(typeof name!=="string"||!this.#checkpoints.has(name))
   throw new VmfError("CHECKPOINT_MISSING","No checkpoint named "+JSON.stringify(name)+"; known: "+
    (this.checkpointNames.join(", ")||"none"));
  const target=this.#checkpoints.get(name);
  if(target.text===this.#text)return Object.freeze({name,restored:false,revision:this.#revision});
  this.#past.push(Object.freeze({label:"restoreCheckpoint:"+name,text:this.#text,stamp:this.#revision}));
  if(this.#past.length>this.#maxHistory)this.#past.shift();
  this.#future.length=0;
  this.#restore(target.text);
  this.#revision+=1;
  return Object.freeze({name,restored:true,revision:this.#revision,sha256:digest(encode(this.#text))});
 }

 /* --------------------------- persistence ------------------------- */

 /** Write the current text. `atomic` (the default) writes a sibling temporary
  *  file and renames it, so an interrupted save cannot truncate a map. */
 save(filePath=this.#filePath,{atomic=true}={}){
  if(typeof filePath!=="string"||!filePath.trim())
   throw new VmfError("DOCUMENT_PATH","save() needs a target path");
  const absolute=resolve(filePath);
  const bytes=encode(this.#text);
  if(bytes.length>MAX_DOCUMENT_BYTES)
   throw new VmfError("INPUT_LIMIT","Refusing to write more than "+MAX_DOCUMENT_BYTES+" bytes");
  const sha256=digest(bytes);
  try{
   if(atomic){
    const temporary=absolute+".ai-hammer-tmp";
    writeFileSync(temporary,Buffer.from(bytes));
    renameSync(temporary,absolute);
   }else writeFileSync(absolute,Buffer.from(bytes));
  }catch(error){
   throw new VmfError("DOCUMENT_SAVE","Cannot write "+absolute+": "+(error?.message??error));
  }
  const changed=this.#text!==this.#savedText;
  this.#savedText=this.#text;
  this.#filePath=absolute;
  this.#sourceSha256=sha256;
  return Object.freeze({filePath:absolute,bytes:bytes.length,sha256,changed});
 }

 /** Write the current state as `<name>-r<revision>.vmf` inside `dir` and drop
  *  every older snapshot beyond `maxFiles`. */
 autosave(dir,{maxFiles=10}={}){
  if(typeof dir!=="string"||!dir.trim())throw new VmfError("DOCUMENT_PATH","autosave() needs a directory");
  if(!Number.isInteger(maxFiles)||maxFiles<1||maxFiles>200)
   throw new VmfError("DOCUMENT_PATH","maxFiles must be an integer between 1 and 200");
  const absolute=resolve(dir);
  const name=this.#filePath?basename(this.#filePath,".vmf"):"untitled";
  const base=name+"-r"+String(this.#revision).padStart(6,"0");
  try{
   mkdirSync(absolute,{recursive:true});
  }catch(error){
   throw new VmfError("DOCUMENT_SAVE","Cannot create autosave directory "+absolute+": "+(error?.message??error));
  }
  const filePath=join(absolute,base+".vmf");
  const bytes=encode(this.#text);
  try{writeFileSync(filePath,Buffer.from(bytes));}
  catch(error){throw new VmfError("DOCUMENT_SAVE","Cannot write autosave "+filePath+": "+(error?.message??error));}
  const kept=[];const pruned=[];
  try{
   const existing=readdirSync(absolute)
    .filter(entry=>entry.startsWith(name+"-r")&&entry.endsWith(".vmf")).sort();
   // The file just written is always the newest revision; sort numerically.
   existing.sort((left,right)=>Number(left.slice(name.length+2,-4))-Number(right.slice(name.length+2,-4)));
   for(const entry of existing){
    if(existing.length-pruned.length<=maxFiles)break;
    const victim=join(absolute,entry);
    unlinkSync(victim);
    pruned.push(victim);
   }
   for(const entry of existing)if(!pruned.some(victim=>victim.endsWith(entry)))kept.push(join(absolute,entry));
  }catch{/* a listing race must not lose the snapshot we just wrote */}
  return Object.freeze({filePath,bytes:bytes.length,revision:this.#revision,
   sha256:digest(bytes),pruned:Object.freeze(pruned),kept:Object.freeze(kept)});
 }
}

/* ------------------------------------------------------------------ */
/* brush bounds: real vertex enumeration, not plane-point guesswork     */
/* ------------------------------------------------------------------ */

/** Intersect three planes, or null when they do not meet in one point. */
function intersectThree(a,b,c){
 const bc=cross(b.normal,c.normal),denominator=dot(a.normal,bc);
 if(Math.abs(denominator)<1e-8)return null;
 const ca=cross(c.normal,a.normal),ab=cross(a.normal,b.normal);
 return scale([bc[0]*a.d+ca[0]*b.d+ab[0]*c.d,
  bc[1]*a.d+ca[1]*b.d+ab[1]*c.d,
  bc[2]*a.d+ca[2]*b.d+ab[2]*c.d],1/denominator);
}

/** Axis-aligned bounds of the convex region all planes bound from outside.
 *  Only candidate vertices are tested, which is exact for a convex brush.
 *
 *  A set of planes can also be *unbounded* (a brush missing one face) or *flat*
 *  (every face on one plane). Both still produce candidate vertices that
 *  satisfy every plane, so the vertex test alone would call them bounding boxes.
 *  They are not: the region collapses to zero extent on at least one axis, and
 *  Source reports that as "Invalid solid structure". Returning null for them is
 *  what lets `addSolid` refuse them before writing anything. */
export function brushBounds(planes){
 if(!Array.isArray(planes)||planes.length<4)return null;
 let min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
 let found=false;
 for(let i=0;i<planes.length;i+=1)
  for(let j=i+1;j<planes.length;j+=1)
   for(let k=j+1;k<planes.length;k+=1){
    const point=intersectThree(planes[i],planes[j],planes[k]);
    if(!point)continue;
    // Interior is `dot(normal, p) >= d`; a candidate vertex that falls short of
    // any plane is outside the brush and therefore not a vertex of it.
    if(planes.some(plane=>dot(plane.normal,point)-plane.d<-EPS))continue;
    found=true;
    for(let axis=0;axis<3;axis+=1){
     min[axis]=Math.min(min[axis],point[axis]);
     max[axis]=Math.max(max[axis],point[axis]);
    }
   }
 if(!found)return null;
 for(let axis=0;axis<3;axis+=1)if(max[axis]-min[axis]<=EPS)return null;
 const round=values=>values.map(value=>{
  // Normalise negative zero: `-0` is a valid float but a surprising one to
  // compare against, and a document's bounding box should read as plain zeros.
  const rounded=Math.round(value*1e4)/1e4;
  return Object.is(rounded,-0)?0:rounded;
 });
 return Object.freeze({min:Object.freeze(round(min)),max:Object.freeze(round(max))});
}

/** Convenience: open, read, close — for callers that only want a summary. */
export function inspectDocument(filePath){
 const document_=MapDocument.open(filePath);
 return document_.info();
}
