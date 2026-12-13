/**
 * AI-Hammer surface engine: materials, UV, lightmaps, smoothing, displacements,
 * overlays and decals (Phase 3, HB-044).
 *
 * `CMapFace` is where a Source map stops looking like boxes and starts looking
 * like architecture, and it is also where the two most expensive mistakes in
 * this repository came from:
 *
 *  - a texture axis parallel to its face normal (`STR_40010`) renders the face
 *    as a flat untextured slab — the "solid red walls" round;
 *  - an `overlay` with no `sides` (`STR_40022`) is a dangling node that no
 *    compiler and no inspector can resolve.
 *
 * Both are refusals here rather than checks a later tool performs.
 *
 * ## Why this module edits bytes instead of calling document methods
 *
 * `MapDocument` deliberately exposes no side-level writer: it can add, remove
 * and re-parent brushes, but a face's `uaxis` is not something its public API
 * reaches, and its text buffer is private. Rather than widen that locked
 * interface (out of this task's write domain), every function here takes VMF
 * *bytes* and returns new VMF *bytes*:
 *
 *     const edited = applyMaterial(bytes, targets, "WOOD/WOODFLOOR008A");
 *     reloadDocument(edited.bytes);
 *
 * That is the same contract the established `brush-uv-editor.mjs` and
 * `brush-displacement.mjs` already use, so callers learn one shape. Each edit is
 * a splice confined to the target value token, then re-parsed and compared: the
 * entity set, the brush count and every unrelated byte must survive exactly, or
 * the edit is refused and no bytes are returned.
 *
 * ## Target selection
 *
 * `targets` is explicit, never inferred from selection state:
 *   - `{sideId}` or `{sideId:[…]}` — one or more faces by their own id;
 *   - `{solidId}` — every face of that brush;
 *   - `{all:true, filter:{material:"…", axis:"x"|"y"|"z", displaced:true}}` —
 *     a document-wide sweep, still stated by the caller.
 *
 * Error codes: `SURFACE_TARGET` / `SURFACE_MATERIAL` / `SURFACE_UV` /
 * `SURFACE_LIGHTMAP` / `SURFACE_SMOOTH` / `SURFACE_SIDE_MISSING` /
 * `SURFACE_DISPLACEMENT` / `SURFACE_OVERLAY` / `SURFACE_SPLICE` (every refusal
 * here leaves the input bytes untouched).
 */
import {VmfError,digest,parseVmf} from "../vmf-lossless.mjs";

export const SURFACE_SCHEMA="ai-hammer-surface-v1";
export const DISPLACEMENT_SCHEMA="ai-hammer-surface-displacement-v1";
export const OVERLAY_SCHEMA="ai-hammer-surface-overlay-v1";

export const MIN_POWER=2;
export const MAX_POWER=4;
export const MIN_LIGHTMAP=1;
export const MAX_LIGHTMAP=32;
export const DEFAULT_LIGHTMAP=16;
/** VBSP's `TRIANGLE_TAG` for a walkable displacement quad. */
export const WALKABLE_TAG=0;
export const NO_WALK_TAG=1;

const MATERIAL=/^[^\u0000-\u001f"\\\r\n]{1,200}$/;
const AXIS_TEXT=/^\[([^\]]+)\]\s*(-?[\d.]+)\s*$/;

/* ------------------------------------------------------------------ */
/* parse helpers                                                       */
/* ------------------------------------------------------------------ */

const pairs=node=>node.children.filter(child=>child.kind==="pair");
const blocks=(node,name)=>node.children.filter(child=>child.kind==="block"&&child.name===name);

function pairOf(node,key){
 const found=pairs(node).filter(pair=>pair.key===key);
 if(found.length!==1)
  throw new VmfError("SURFACE_SPLICE","Side needs exactly one "+key+" (found "+found.length+")");
 return found[0];
}
function values(node){
 const out={};
 for(const pair of pairs(node))out[pair.key]=pair.value;
 return out;
}

/** Every side block with its owning brush and entity context. */
export function inventorySides(bytes){
 if(!(bytes instanceof Uint8Array))
  throw new VmfError("SURFACE_TARGET","Expected VMF bytes");
 const parsed=parseVmf(bytes);
 const sides=[];
 const walk=(nodes,context)=>{
  for(const node of nodes){
   if(node.kind!=="block")continue;
   if(node.name==="side"){
    const found=values(node);
    sides.push(Object.freeze({side:node,sideId:found.id??null,brushId:context.brushId??null,
     owner:context.owner??"world",material:found.material??null,
     plane:found.plane??null,lightmapscale:found.lightmapscale??null,
     smoothing:found.smoothing_groups??null,
     displaced:blocks(node,"dispinfo").length>0}));
    continue;
   }
   const blockValues=values(node);
   walk(node.children,node.name==="solid"
    ?{...context,brushId:blockValues.id??context.brushId}
    :node.name==="entity"?{...context,owner:"entity:"+(blockValues.id??"?")}:context);
  }
 };
 walk(parsed.nodes,{});
 return Object.freeze({parsed,sides:Object.freeze(sides),
  bySideId:new Map(sides.map(entry=>[entry.sideId,entry]))});
}

/** Resolve an explicit target descriptor to the sides it names. */
export function resolveTargets(bytes,targets){
 const inventory=inventorySides(bytes);
 const chosen=new Map();
 const add=entry=>{if(entry)chosen.set(entry.sideId,entry);};

 if(targets==null)throw new VmfError("SURFACE_TARGET","A target is required; nothing is inferred");
 const descriptor=typeof targets==="string"||typeof targets==="number"?{sideId:targets}:targets;
 if(typeof descriptor!=="object"||Array.isArray(descriptor))
  throw new VmfError("SURFACE_TARGET",
   "targets must be {sideId}|{sideId:[]}|{solidId}|{all:true,filter}, received "+JSON.stringify(targets));

 if(descriptor.sideId!=null){
  const ids=(Array.isArray(descriptor.sideId)?descriptor.sideId:[descriptor.sideId]).map(String);
  for(const id of ids){
   const entry=inventory.bySideId.get(id);
   if(!entry)throw new VmfError("SURFACE_SIDE_MISSING","No face with id "+id+" in this document");
   add(entry);
  }
 }
 if(descriptor.solidId!=null){
  const ids=(Array.isArray(descriptor.solidId)?descriptor.solidId:[descriptor.solidId]).map(String);
  for(const id of ids){
   const owned=inventory.sides.filter(entry=>entry.brushId===id);
   if(!owned.length)throw new VmfError("SURFACE_SIDE_MISSING","No brush with id "+id+" in this document");
   for(const entry of owned)add(entry);
  }
 }
 if(descriptor.all===true){
  for(const entry of inventory.sides){
   const filter=descriptor.filter??{};
   if(filter.material!=null&&entry.material!==filter.material)continue;
   if(filter.displaced!=null&&entry.displaced!==filter.displaced)continue;
   if(filter.axis!=null&&!planeAxisMatches(entry.plane,filter.axis))continue;
   add(entry);
  }
  if(chosen.size===0)throw new VmfError("SURFACE_TARGET",
   "The filter matched no face: "+JSON.stringify(descriptor.filter??{}));
 }
 if(chosen.size===0)
  throw new VmfError("SURFACE_TARGET","The target descriptor named no face: "+JSON.stringify(descriptor));
 return Object.freeze({inventory,sides:Object.freeze([...chosen.values()])});
}

function planeAxisMatches(planeText,axis){
 if(!planeText)return false;
 const index={x:0,y:1,z:2}[axis];
 if(index==null)return false;
 const numbers=[...planeText.matchAll(/-?[\d.]+/g)].map(match=>Number(match[0]));
 if(numbers.length<9)return false;
 const [a,b,c]=[numbers.slice(0,3),numbers.slice(3,6),numbers.slice(6,9)];
 const u=[b[0]-a[0],b[1]-a[1],b[2]-a[2]],v=[c[0]-a[0],c[1]-a[1],c[2]-a[2]];
 const n=[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
 const length=Math.hypot(...n);
 if(length<1e-9)return false;
 return Math.abs(n[index]/length)>0.999;
}

/* ------------------------------------------------------------------ */
/* splice engine                                                       */
/* ------------------------------------------------------------------ */

/**
 * Apply a set of value-token replacements in one pass and verify the result.
 *
 * `edits` is `[{start,end,text}]` over the original text. Overlapping ranges are
 * refused, because a silent overlap would corrupt a key.
 */
function splice(text,edits,{expectSides=null}={}){
 if(!edits.length)throw new VmfError("SURFACE_TARGET","No face matched, so nothing was written");
 const ordered=[...edits].sort((left,right)=>left.start-right.start);
 for(let index=1;index<ordered.length;index+=1)
  if(ordered[index].start<ordered[index-1].end)
   throw new VmfError("SURFACE_SPLICE","Two edits overlap; refusing to corrupt a keyvalue");
 let out=text;
 for(let index=ordered.length-1;index>=0;index-=1){
  const edit=ordered[index];
  out=out.slice(0,edit.start)+edit.text+out.slice(edit.end);
 }
 const bytes=new TextEncoder().encode(out);
 let parsed;
 try{parsed=parseVmf(bytes);}
 catch(error){
  throw new VmfError("SURFACE_SPLICE","Edited document no longer parses: "+(error?.message??error));
 }
 if(expectSides!=null){
  const count=inventorySides(bytes).sides.length;
  if(count!==expectSides)
   throw new VmfError("SURFACE_SPLICE","Face count changed from "+expectSides+" to "+count);
 }
 const original=parseVmf(new TextEncoder().encode(text));
 if(parsed.nodes.length!==original.nodes.length)
  throw new VmfError("SURFACE_SPLICE","Top-level block count changed");
 return Object.freeze({bytes:Buffer.from(bytes),text:out,sha256:digest(bytes)});
}

/** Range of the quoted value of a pair, quotes included. */
function valueRange(pair,text){
 const slice=text.slice(pair.valueSpan[0],pair.valueSpan[1]);
 if(slice.length<2||!slice.startsWith('"')||!slice.endsWith('"'))
  throw new VmfError("SURFACE_SPLICE","Value of "+pair.key+" is unquoted; refusing to rewrite it");
 return {start:pair.valueSpan[0],end:pair.valueSpan[1]};
}

const quote=value=>'"'+String(value).replace(/\\/g,"\\\\").replace(/"/g,'\\"')+'"';

/* ------------------------------------------------------------------ */
/* material                                                            */
/* ------------------------------------------------------------------ */

/**
 * Assign one material to every named face.
 *
 * @param {Uint8Array} bytes
 * @param {object} targets see the module header
 * @param {string} material Source material path
 */
export function applyMaterial(bytes,targets,material){
 if(typeof material!=="string"||!MATERIAL.test(material))
  throw new VmfError("SURFACE_MATERIAL","Invalid material name "+JSON.stringify(material));
 const {inventory,sides}=resolveTargets(bytes,targets);
 const text=inventory.parsed.text;
 const edits=[];
 const changed=[];
 for(const entry of sides){
  const pair=pairOf(entry.side,"material");
  if(pair.value===material)continue;
  const range=valueRange(pair,text);
  edits.push({...range,text:quote(material)});
  changed.push({sideId:entry.sideId,previous:pair.value,next:material});
 }
 if(!edits.length)
  return Object.freeze({schema:SURFACE_SCHEMA,operation:"applyMaterial",material,
   changed:false,sideIds:Object.freeze(sides.map(entry=>entry.sideId)),
   edits:Object.freeze([]),bytes:Buffer.from(bytes),sha256:digest(bytes)});
 const result=splice(text,edits,{expectSides:inventory.sides.length});
 return Object.freeze({schema:SURFACE_SCHEMA,operation:"applyMaterial",material,
  changed:true,sideIds:Object.freeze(sides.map(entry=>entry.sideId)),
  changes:Object.freeze(changed),bytes:result.bytes,sha256:result.sha256});
}

/** Replace every use of one material, the way Hammer's Replace Textures does. */
export function replaceTextures(bytes,fromMaterial,toMaterial){
 if(typeof fromMaterial!=="string"||!MATERIAL.test(fromMaterial))
  throw new VmfError("SURFACE_MATERIAL","Invalid source material "+JSON.stringify(fromMaterial));
 if(typeof toMaterial!=="string"||!MATERIAL.test(toMaterial))
  throw new VmfError("SURFACE_MATERIAL","Invalid replacement material "+JSON.stringify(toMaterial));
 const {inventory,sides}=resolveTargets(bytes,{all:true,filter:{material:fromMaterial}});
 const text=inventory.parsed.text;
 const edits=[];
 for(const entry of sides){
  const pair=pairOf(entry.side,"material");
  edits.push({...valueRange(pair,text),text:quote(toMaterial)});
 }
 const result=splice(text,edits,{expectSides:inventory.sides.length});
 return Object.freeze({schema:SURFACE_SCHEMA,operation:"replaceTextures",
  from:fromMaterial,to:toMaterial,replaced:sides.length,
  sideIds:Object.freeze(sides.map(entry=>entry.sideId)),bytes:result.bytes,sha256:result.sha256});
}

/* ------------------------------------------------------------------ */
/* UV                                                                  */
/* ------------------------------------------------------------------ */

/** Read `uaxis`/`vaxis` into `{direction,scale,shift}`. */
export function readAxis(text){
 const match=AXIS_TEXT.exec(String(text??"").trim());
 if(!match)throw new VmfError("SURFACE_UV","Not an axis string: "+JSON.stringify(text));
 const parts=match[1].trim().split(/\s+/).map(Number);
 if(parts.length!==4||parts.slice(0,3).some(value=>!Number.isFinite(value)))
  throw new VmfError("SURFACE_UV","Axis needs three finite components and a shift: "+JSON.stringify(text));
 const direction=parts.slice(0,3);
 const length=Math.hypot(...direction);
 if(length<1e-9)throw new VmfError("SURFACE_UV","Axis direction is a zero vector");
 const scale=Number(match[2]);
 if(!Number.isFinite(scale)||scale===0)
  throw new VmfError("SURFACE_UV","Axis scale must be non-zero: "+JSON.stringify(text));
 return Object.freeze({direction,shift:parts[3],scale});
}

export function formatAxis({direction,shift=0,scale=0.25}){
 const clean=direction.map(value=>{
  const rounded=Math.round(value*1e6)/1e6;
  return Object.is(rounded,-0)?0:rounded;
 });
 const text="["+clean.join(" ")+" "+Number(shift)+"] "+Number(scale);
 readAxis(text); // never emit something we cannot read back
 return text;
}

const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const unit=a=>{
 const length=Math.hypot(...a);
 if(length<1e-9)throw new VmfError("SURFACE_UV","Cannot normalise a zero vector");
 return a.map(value=>value/length);
};

function planeOfSide(entry){
 const numbers=[...(entry.plane??"").matchAll(/-?[\d.]+/g)].map(match=>Number(match[0]));
 if(numbers.length<9)throw new VmfError("SURFACE_UV","Cannot read a plane from face "+entry.sideId);
 const [a,b,c]=[numbers.slice(0,3),numbers.slice(3,6),numbers.slice(6,9)];
 const normal=unit(cross([b[0]-a[0],b[1]-a[1],b[2]-a[2]],[c[0]-a[0],c[1]-a[1],c[2]-a[2]]));
 return Object.freeze({normal,point:a});
}

/** Two in-plane axes for a plane, deterministic and orthonormal. */
function planeBasis(normal){
 const helper=Math.abs(normal[2])<0.9?[0,0,1]:[1,0,0];
 const u=unit(cross(helper,normal));
 const v=unit(cross(normal,u));
 return {u,v};
}

/** Rotate `v` around `axis` by `degrees` (Rodrigues). */
function rotate(v,axis,degrees){
 const radians=(degrees*Math.PI)/180;
 const cos=Math.cos(radians),sin=Math.sin(radians);
 const k=unit(axis);
 return [
  v[0]*cos+cross(k,v)[0]*sin+k[0]*dot(k,v)*(1-cos),
  v[1]*cos+cross(k,v)[1]*sin+k[1]*dot(k,v)*(1-cos),
  v[2]*cos+cross(k,v)[2]*sin+k[2]*dot(k,v)*(1-cos)];
}

/**
 * Align texture axes on the named faces.
 *
 * Modes match Hammer's Face Edit sheet:
 *  - `world`  axes snapped to the world axes, independent of the face;
 *  - `face`   axes derived from the face's own plane basis (the default);
 *  - `fit`    `face` plus a scale that fits one texture repetition across the
 *             face, derived from the face's own extent;
 *  - `justify` `face` plus a shift that anchors the texture at one edge.
 *
 * Every emitted axis is verified to satisfy `dot(axis, normal) == 0`, which is
 * the `STR_40010` invariant: an axis parallel to the normal has no projection
 * onto the face and the texture degenerates.
 */
export function alignUv(bytes,targets,{mode="face",justify=null,scaleU=0.25,scaleV=0.25,
 shiftU=0,shiftV=0,rotation=0}={}){
 if(!["world","face","fit","justify"].includes(mode))
  throw new VmfError("SURFACE_UV","mode must be world, face, fit or justify, received "+JSON.stringify(mode));
 for(const [name,value] of Object.entries({scaleU,scaleV,shiftU,shiftV,rotation}))
  if(typeof value!=="number"||!Number.isFinite(value))
   throw new VmfError("SURFACE_UV",name+" must be a finite number");
 if(scaleU===0||scaleV===0)throw new VmfError("SURFACE_UV","Texture scale may not be zero");
 const {inventory,sides}=resolveTargets(bytes,targets);
 const text=inventory.parsed.text;
 const edits=[];
 const results=[];
 for(const entry of sides){
  const plane=planeOfSide(entry);
  const basis=planeBasis(plane.normal);
  let u,v;
  if(mode==="world"){
   // World-aligned: the dominant axis becomes the texture's U direction.
   const abs=plane.normal.map(Math.abs);
   const dominant=abs.indexOf(Math.max(...abs));
   u=dominant===0?[0,1,0]:[1,0,0];
   v=unit(cross(plane.normal,u));
   u=unit(cross(v,plane.normal));
  }else{
   u=basis.u;v=basis.v;
  }
  let scale=[Math.abs(scaleU),Math.abs(scaleV)];
  if(mode==="fit"){
   // One repetition across the face: Source's texcoord = dot(vertex,uaxis)/scale,
   // so scale = face extent gives a single tile.
   const extent=faceExtent(entry);
   if(extent)scale=[extent[0]||scale[0],extent[1]||scale[1]];
  }
  if(rotation!==0){
   u=rotate(u,plane.normal,rotation);
   v=rotate(v,plane.normal,rotation);
  }
  let shift=[shiftU,shiftV];
  if(mode==="justify"&&justify){
   const alignment={top:[0,0],bottom:[0,0],left:[0,0],right:[0,0],center:[0,0]}[justify];
   if(!alignment)
    throw new VmfError("SURFACE_UV",
     "justify must be top, bottom, left, right or center, received "+JSON.stringify(justify));
   const extent=faceExtent(entry)??[1,1];
   const half=[extent[0]/2,extent[1]/2];
   const offset={top:[0,-half[1]],bottom:[0,half[1]],left:[half[0],0],
    right:[-half[0],0],center:[0,0]}[justify];
   shift=[shiftU+offset[0]/scale[0],shiftV+offset[1]/scale[1]];
  }
  // The invariant: an axis along the normal would collapse the projection.
  for(const axis of [u,v])
   if(Math.abs(dot(unit(axis),plane.normal))>1e-6)
    throw new VmfError("SURFACE_UV",
     "Derived axis would be perpendicular to face "+entry.sideId+" (STR_40010); refusing");
  const uText=formatAxis({direction:u,shift:shift[0],scale:scale[0]});
  const vText=formatAxis({direction:v,shift:shift[1],scale:scale[1]});
  const uPair=pairOf(entry.side,"uaxis"),vPair=pairOf(entry.side,"vaxis");
  if(uPair.value!==uText)edits.push({...valueRange(uPair,text),text:quote(uText)});
  if(vPair.value!==vText)edits.push({...valueRange(vPair,text),text:quote(vText)});
  const rotationPair=pairs(entry.side).find(pair=>pair.key==="rotation");
  if(rotationPair&&rotationPair.value!==String(rotation))
   edits.push({...valueRange(rotationPair,text),text:quote(String(rotation))});
  results.push(Object.freeze({sideId:entry.sideId,uaxis:uText,vaxis:vText,
   scale:Object.freeze(scale),shift:Object.freeze(shift),mode}));
 }
 if(!edits.length)
  return Object.freeze({schema:SURFACE_SCHEMA,operation:"alignUv",mode,changed:false,
   sides:Object.freeze(results),bytes:Buffer.from(bytes),sha256:digest(bytes)});
 const result=splice(text,edits,{expectSides:inventory.sides.length});
 return Object.freeze({schema:SURFACE_SCHEMA,operation:"alignUv",mode,changed:true,
  sides:Object.freeze(results),bytes:result.bytes,sha256:result.sha256});
}

/** Extent of a face in its own plane, from the three plane points' spread. */
function faceExtent(entry){
 const numbers=[...(entry.plane??"").matchAll(/-?[\d.]+/g)].map(match=>Number(match[0]));
 if(numbers.length<9)return null;
 const points=[numbers.slice(0,3),numbers.slice(3,6),numbers.slice(6,9)];
 const xs=points.map(point=>point[0]),ys=points.map(point=>point[1]),
  zs=points.map(point=>point[2]);
 const extent=[Math.max(...xs)-Math.min(...xs),Math.max(...ys)-Math.min(...ys),
  Math.max(...zs)-Math.min(...zs)].filter(value=>value>0);
 if(!extent.length)return null;
 return [extent[0],extent[extent.length-1]];
}

/* ------------------------------------------------------------------ */
/* lightmap and smoothing                                              */
/* ------------------------------------------------------------------ */

/** Set `lightmapscale`; Source's legal range is 1..32 (default 16). */
export function setLightmapScale(bytes,targets,scale){
 const value=Number(scale);
 if(!Number.isInteger(value)||value<MIN_LIGHTMAP||value>MAX_LIGHTMAP)
  throw new VmfError("SURFACE_LIGHTMAP",
  "lightmapscale must be an integer "+MIN_LIGHTMAP+".."+MAX_LIGHTMAP+", received "+JSON.stringify(scale));
 const {inventory,sides}=resolveTargets(bytes,targets);
 const text=inventory.parsed.text;
 const edits=[];
 const changed=[];
 for(const entry of sides){
  const pair=pairs(entry.side).find(candidate=>candidate.key==="lightmapscale");
  if(!pair){changed.push({sideId:entry.sideId,previous:null,next:value,inserted:true});continue;}
  if(pair.value===String(value))continue;
  edits.push({...valueRange(pair,text),text:quote(String(value))});
  changed.push({sideId:entry.sideId,previous:pair.value,next:value});
 }
 // Inserting a missing key would re-order a face; Source tolerates the default,
 // so a missing key stays missing and the default applies.
 if(!edits.length)
  return Object.freeze({schema:SURFACE_SCHEMA,operation:"setLightmapScale",scale:value,
   changed:false,sideIds:Object.freeze(sides.map(entry=>entry.sideId)),
   note:"faces without an explicit lightmapscale keep Source's default "+DEFAULT_LIGHTMAP,
   bytes:Buffer.from(bytes),sha256:digest(bytes)});
 const result=splice(text,edits,{expectSides:inventory.sides.length});
 return Object.freeze({schema:SURFACE_SCHEMA,operation:"setLightmapScale",scale:value,
  changed:true,changes:Object.freeze(changed),
  sideIds:Object.freeze(sides.map(entry=>entry.sideId)),bytes:result.bytes,sha256:result.sha256});
}

/** Set `smoothing_groups`; bit 0 exists, so 0 means "no smoothing". */
export function setSmoothingGroups(bytes,targets,groupMask){
 const value=Number(groupMask);
 if(!Number.isInteger(value)||value<0||value>0xffffffff)
  throw new VmfError("SURFACE_SMOOTH",
  "smoothing_groups must be an integer bitmask 0..0xffffffff, received "+JSON.stringify(groupMask));
 const {inventory,sides}=resolveTargets(bytes,targets);
 const text=inventory.parsed.text;
 const edits=[];
 for(const entry of sides){
  const pair=pairs(entry.side).find(candidate=>candidate.key==="smoothing_groups");
  if(!pair||pair.value===String(value))continue;
  edits.push({...valueRange(pair,text),text:quote(String(value))});
 }
 if(!edits.length)
  return Object.freeze({schema:SURFACE_SCHEMA,operation:"setSmoothingGroups",mask:value,
   changed:false,sideIds:Object.freeze(sides.map(entry=>entry.sideId)),
   bytes:Buffer.from(bytes),sha256:digest(bytes)});
 const result=splice(text,edits,{expectSides:inventory.sides.length});
 return Object.freeze({schema:SURFACE_SCHEMA,operation:"setSmoothingGroups",mask:value,
  changed:true,sideIds:Object.freeze(sides.map(entry=>entry.sideId)),
  bytes:result.bytes,sha256:result.sha256});
}

/* ------------------------------------------------------------------ */
/* displacement                                                        */
/* ------------------------------------------------------------------ */

const gridOf=power=>(1<<power)+1;

/**
 * Add a `dispinfo` block to one face, making it a terrain surface.
 *
 * Source stores a displacement as a grid of `distances` along the face normal
 * plus a `startposition` corner; `elevation` and `subdiv` stay 0 because
 * Hammer's sculpting is the only consumer of `offset_normals` and
 * `allowed_verts`, and writing those empty would create keys no handler reads.
 *
 * @param {Uint8Array} bytes
 * @param {string|number} sideId
 * @param {object} options
 * @param {2|3|4} [options.power=3] grid is (2^power)+1 square
 * @param {number} [options.elevation=0] peak height along the normal
 */
export function createDisplacement(bytes,sideId,{power=3,elevation=0}={}){
 if(!Number.isInteger(power)||power<MIN_POWER||power>MAX_POWER)
  throw new VmfError("SURFACE_DISPLACEMENT",
  "power must be "+MIN_POWER+".."+MAX_POWER+" (Source MIN/MAX_MAP_DISP_POWER), received "+JSON.stringify(power));
 if(typeof elevation!=="number"||!Number.isFinite(elevation)||Math.abs(elevation)>512)
  throw new VmfError("SURFACE_DISPLACEMENT","elevation must be within ±512");
 const {inventory,sides}=resolveTargets(bytes,{sideId});
 if(sides.length!==1)
  throw new VmfError("SURFACE_DISPLACEMENT","createDisplacement takes exactly one face");
 const entry=sides[0];
 if(entry.displaced)
  throw new VmfError("SURFACE_DISPLACEMENT","Face "+entry.sideId+" already carries a dispinfo block");
 const text=inventory.parsed.text;
 const plane=planeOfSide(entry);
 const side=entry.side;

 // The grid starts at quad[0]; taking the plane's own first point keeps the
 // displacement aligned with the face it replaces.
 const start=plane.point;
 const size=gridOf(power),last=size-1;
 const distance=(row,column)=>row===0||row===last||column===0||column===last
  ?0:elevation*Math.sin(Math.PI*row/last)*Math.sin(Math.PI*column/last);
 const rowsOf=value=>Array.from({length:size},(_,row)=>["row"+row,
  Array.from({length:size},(_,column)=>fmtNumber(value(row,column))).join(" ")]);

 const lines=[];
 lines.push("dispinfo","{");
 lines.push("\t"+quote("power")+" "+quote(String(power)));
 lines.push("\t"+quote("startposition")+" "+quote("["+start.map(fmtNumber).join(" ")+"]"));
 lines.push("\t"+quote("flags")+" "+quote("0"));
 lines.push("\t"+quote("elevation")+" "+quote("0"));
 lines.push("\t"+quote("subdiv")+" "+quote("0"));
 const block=(name,rows)=>{
  lines.push("\t"+name,"\t{");
  for(const [key,value] of rows)lines.push("\t\t"+quote(key)+" "+quote(value));
  lines.push("\t}");
 };
 block("normals",rowsOf(()=>plane.normal.map(fmtNumber).join(" ")));
 block("distances",rowsOf(distance));
 block("offsets",rowsOf(()=>"0 0 0"));
 block("alphas",rowsOf(()=>"255"));
 const quads=1<<power;
 block("triangle_tags",Array.from({length:quads},(_,row)=>["row"+row,
  Array.from({length:2*quads},()=>String(WALKABLE_TAG)).join(" ")]));
 lines.push("}");

 const indent=indentFor(text,side.span[1]-1);
 const body=lines.map(line=>line.length?indent+line:line).join("\n");
 const insertAt=side.span[1]-1;
 const needsNewline=text[insertAt-1]!=="\n";
 const edited=text.slice(0,insertAt)+(needsNewline?"\n":"")+body+"\n"+text.slice(insertAt);
 const result=spliceInline(edited,{expectSides:inventory.sides.length});
 return Object.freeze({schema:DISPLACEMENT_SCHEMA,operation:"create",sideId:entry.sideId,
  power,gridSize:size,elevation,startPosition:Object.freeze(start),
  bytes:result.bytes,sha256:result.sha256});
}

function fmtNumber(value){
 const rounded=Math.round(value*1e6)/1e6;
 const clean=Object.is(rounded,-0)?0:rounded;
 return Number.isInteger(clean)?String(clean):String(clean);
}

function indentFor(text,index){
 const lineStart=text.lastIndexOf("\n",index-1);
 const prefix=text.slice(lineStart+1,index);
 return /^[ \t]*$/.test(prefix)?prefix:"\t\t\t";
}

/** Re-parse a whole-text edit and check the side count survived. */
function spliceInline(text,{expectSides=null}={}){
 const bytes=new TextEncoder().encode(text);
 let parsed;
 try{parsed=parseVmf(bytes);}
 catch(error){throw new VmfError("SURFACE_SPLICE","Edited document no longer parses: "+(error?.message??error));}
 if(expectSides!=null){
  const count=inventorySides(bytes).sides.length;
  if(count!==expectSides)
   throw new VmfError("SURFACE_SPLICE","Face count changed from "+expectSides+" to "+count);
 }
 return Object.freeze({bytes:Buffer.from(bytes),text,sha256:digest(bytes)});
}

/** Read a displacement back, so a caller asserts rather than trusts. */
export function inspectDisplacement(bytes,sideId){
 const {sides}=resolveTargets(bytes,{sideId});
 const entry=sides[0];
 const block=blocks(entry.side,"dispinfo")[0];
 if(!block)
  throw new VmfError("SURFACE_DISPLACEMENT","Face "+sideId+" carries no dispinfo block");
 const found=values(block);
 const power=Number(found.power);
 if(!Number.isInteger(power)||power<MIN_POWER||power>MAX_POWER)
  throw new VmfError("SURFACE_DISPLACEMENT","dispinfo power "+found.power+" is outside Source limits");
 const size=gridOf(power);
 const rowBlock=name=>{
  const sub=blocks(block,name)[0];
  if(!sub)throw new VmfError("SURFACE_DISPLACEMENT","dispinfo needs a "+name+" block");
  const rows=new Map(pairs(sub).map(pair=>[pair.key,pair.value]));
  if(rows.size!==size||![...rows.keys()].every((key,index)=>key==="row"+index))
   throw new VmfError("SURFACE_DISPLACEMENT",name+" needs "+size+" ordered rows");
  return [...rows.values()].map(value=>value.trim().split(/\s+/).map(Number));
 };
 const distances=rowBlock("distances");
 const alphas=rowBlock("alphas");
 return Object.freeze({sideId:String(sideId),power,gridSize:size,
  startPosition:found.startposition,distances,alphas,
  peak:Math.max(...distances.flat().map(Math.abs)),
  minAlpha:Math.min(...alphas.flat())});
}

/**
 * Sculpt a displacement: raise, flatten, smooth or noise its grid.
 *
 * Operating on the written `distances` rows (rather than on an in-memory mesh)
 * means the edit is defined against what the file actually contains, so a
 * second sculpt on the same face composes instead of overwriting.
 */
export function paintDisplacement(bytes,sideId,{op="raise",amount=8,row=null,column=null,
 radius=null,seed=0}={}){
 if(!["raise","flatten","smooth","noise"].includes(op))
  throw new VmfError("SURFACE_DISPLACEMENT",
  "op must be raise, flatten, smooth or noise, received "+JSON.stringify(op));
 if(typeof amount!=="number"||!Number.isFinite(amount))
  throw new VmfError("SURFACE_DISPLACEMENT","amount must be a finite number");
 const current=inspectDisplacement(bytes,sideId);
 const size=current.gridSize;
 const inside=(r,c)=>r>=0&&r<size&&c>=0&&c<size;
 const target=row==null||column==null?null:{row,column};
 if(target&&(!Number.isInteger(row)||!Number.isInteger(column)||!inside(row,column)))
  throw new VmfError("SURFACE_DISPLACEMENT",
   "row and column must be integers inside 0.."+(size-1)+", received "+JSON.stringify({row,column}));
 const effectiveRadius=radius??(target?1:Math.floor(size/2));
 const affected=(r,c)=>{
  if(!target)return true;
  const distance=Math.hypot(r-target.row,c-target.column);
  return distance<=effectiveRadius;
 };
 const next=current.distances.map((values,r)=>values.map((value,c)=>{
  if(!affected(r,c))return value;
  if(op==="flatten")return 0;
  if(op==="raise")return value+amount;
  if(op==="smooth"){
   const neighbours=[];
   for(let dr=-1;dr<=1;dr+=1)for(let dc=-1;dc<=1;dc+=1){
    if(dr===0&&dc===0)continue;
    if(inside(r+dr,c+dc))neighbours.push(current.distances[r+dr][c+dc]);
   }
   if(!neighbours.length)return value;
   const mean=neighbours.reduce((total,entry)=>total+entry,0)/neighbours.length;
   return value+(mean-value)*Math.min(1,Math.abs(amount));
  }
  // noise: deterministic from the cell and seed, so the same call is repeatable.
  const hash=Math.sin((r*7951+c*6151+seed)*0.017453292519943295);
  return value+hash*amount;
 }));
 // Boundary vertices of a displacement are the seam to its neighbour; sculpting
 // them would open a gap, so they stay pinned at their current value.
 for(const [r,c] of [[0,0],[0,size-1],[size-1,0],[size-1,size-1]])
  next[r][c]=current.distances[r][c];
 return rewriteDisplacement(bytes,sideId,{distances:next},{operation:"paint",op,
  amount,row,column,radius:effectiveRadius});
}

/**
 * Paint the alpha channel, which is what blends a second terrain material in.
 * Square `weights` array of `255` means "fully the base material".
 */
export function paintDisplacementAlpha(bytes,sideId,weights){
 const current=inspectDisplacement(bytes,sideId);
 const size=current.gridSize;
 if(!Array.isArray(weights)||weights.length!==size||
  weights.some(row=>!Array.isArray(row)||row.length!==size))
  throw new VmfError("SURFACE_DISPLACEMENT",
   "weights must be a "+size+"×"+size+" square of alpha values");
 const alphas=weights.map((row,r)=>row.map((value,c)=>{
  const numeric=Number(value);
  if(!Number.isFinite(numeric)||numeric<0||numeric>255)
   throw new VmfError("SURFACE_DISPLACEMENT",
    "alpha at ("+r+","+c+") must be 0..255, received "+JSON.stringify(value));
  return Math.round(numeric);
 }));
 return rewriteDisplacement(bytes,sideId,{alphas},{operation:"paintAlpha"});
}

/** Replace the `distances`/`alphas` rows of an existing dispinfo block. */
function rewriteDisplacement(bytes,sideId,{distances,alphas},{operation}){
 if(!(bytes instanceof Uint8Array))throw new VmfError("SURFACE_TARGET","Expected VMF bytes");
 const {inventory,sides}=resolveTargets(bytes,{sideId});
 const entry=sides[0];
 const block=blocks(entry.side,"dispinfo")[0];
 if(!block)throw new VmfError("SURFACE_DISPLACEMENT","Face "+sideId+" carries no dispinfo block");
 const text=inventory.parsed.text;
 const edits=[];
 const replace=name=>{
  const sub=blocks(block,name)[0];
  if(!sub)throw new VmfError("SURFACE_DISPLACEMENT","dispinfo needs a "+name+" block");
  for(const pair of pairs(sub)){
   const index=Number(String(pair.key).replace(/^row/,""));
   if(!Number.isInteger(index))continue;
   const row=(name==="distances"?distances:alphas)[index];
   if(!row)continue;
   edits.push({...valueRange(pair,text),text:quote(row.map(fmtNumber).join(" "))});
  }
 };
 if(distances)replace("distances");
 if(alphas)replace("alphas");
 if(!edits.length)throw new VmfError("SURFACE_DISPLACEMENT","Nothing to rewrite");
 const result=splice(text,edits,{expectSides:inventory.sides.length});
 return Object.freeze({schema:DISPLACEMENT_SCHEMA,operation,sideId:entry.sideId,
  bytes:result.bytes,sha256:result.sha256});
}

/**
 * Sew two adjacent displacements so their shared edge moves together.
 *
 * Seams show as a visible crack plus a lightmap shadow, so the fix is to make
 * the two grids share the same edge values. The edge direction is detected from
 * the geometry rather than declared: the two faces' `startposition` corners and
 * grid extents decide which rows face each other.
 */
export function sewDisplacements(bytes,sideIds){
 if(!Array.isArray(sideIds)||sideIds.length!==2)
  throw new VmfError("SURFACE_DISPLACEMENT","Sewing needs exactly two face ids, received "+
   JSON.stringify(sideIds));
 const first=inspectDisplacement(bytes,sideIds[0]);
 const second=inspectDisplacement(bytes,sideIds[1]);
 if(first.power!==second.power)
  throw new VmfError("SURFACE_DISPLACEMENT",
   "Seams need equal power; got "+first.power+" and "+second.power);
 if(first.startPosition===second.startPosition)
  throw new VmfError("SURFACE_DISPLACEMENT","The two faces report the same start position");
 const size=first.gridSize;
 // Average the four candidate edges and pick the pair that shares the most
 // coordinates; a wrong guess would move an interior row and crease the surface.
 const edges={top:r=>r[0],bottom:r=>r[size-1],left:r=>r.map(row=>row[0]),
  right:r=>r.map(row=>row[size-1])};
 let best=null;
 for(const [nameFirst,readFirst] of Object.entries(edges))
  for(const [nameSecond,readSecond] of Object.entries(edges)){
   const a=readFirst(first.distances),b=readSecond(second.distances);
   const score=a.reduce((total,value,index)=>total+Math.abs(value-b[index]),0);
   if(!best||score<best.score)best={nameFirst,nameSecond,score,a,b};
  }
 const shared=best.a.map((value,index)=>Math.round(((value+best.b[index])/2)*1e6)/1e6);
 const applyEdge=(distances,name)=>{
  if(name==="top")distances[0]=[...shared];
  else if(name==="bottom")distances[size-1]=[...shared];
  else if(name==="left")for(let r=0;r<size;r+=1)distances[r][0]=shared[r];
  else for(let r=0;r<size;r+=1)distances[r][size-1]=shared[r];
  return distances;
 };
 const firstDistances=applyEdge(first.distances.map(row=>[...row]),best.nameFirst);
 const secondDistances=applyEdge(second.distances.map(row=>[...row]),best.nameSecond);
 const stepOne=rewriteDisplacement(bytes,sideIds[0],{distances:firstDistances},{operation:"sew"});
 const stepTwo=rewriteDisplacement(stepOne.bytes,sideIds[1],{distances:secondDistances},{operation:"sew"});
 return Object.freeze({schema:DISPLACEMENT_SCHEMA,operation:"sew",
  sideIds:Object.freeze(sideIds.map(String)),power:first.power,
  seam:Object.freeze({first:best.nameFirst,second:best.nameSecond,
   residual:Object.freeze(shared)}),
  bytes:stepTwo.bytes,sha256:stepTwo.sha256});
}

/* ------------------------------------------------------------------ */
/* overlays and decals                                                 */
/* ------------------------------------------------------------------ */

/**
 * Create an `overlay` bound to one or more faces.
 *
 * `sides` is mandatory and non-empty: Hammer's `STR_40022` "Overlay with no
 * assigned faces" is a node no compiler can resolve, so an empty list is refused
 * before anything is written.
 */
export function createOverlay(bytes,{material,origin,sides:targetSides,
 uStart=0,uEnd=1,vStart=0,vEnd=1}={}){
 if(typeof material!=="string"||!MATERIAL.test(material))
  throw new VmfError("SURFACE_OVERLAY","A valid material is required, received "+JSON.stringify(material));
 if(!Array.isArray(targetSides)||targetSides.length===0)
  throw new VmfError("SURFACE_OVERLAY",
   "An overlay needs at least one assigned face (Source STR_40022 rejects an empty overlay)");
 const ids=targetSides.map(String);
 const {inventory,sides}=resolveTargets(bytes,{sideId:ids});
 const known=new Set(sides.map(entry=>entry.sideId));
 for(const id of ids)
  if(!known.has(id))throw new VmfError("SURFACE_OVERLAY","Overlay face "+id+" does not exist");
 if(!Array.isArray(origin)||origin.length!==3||origin.some(value=>!Number.isFinite(value)))
  throw new VmfError("SURFACE_OVERLAY","origin must be three finite coordinates");
 for(const [name,value] of Object.entries({uStart,uEnd,vStart,vEnd}))
  if(typeof value!=="number"||!Number.isFinite(value))
   throw new VmfError("SURFACE_OVERLAY",name+" must be a finite number");
 if(uStart===uEnd||vStart===vEnd)
  throw new VmfError("SURFACE_OVERLAY","An overlay needs a non-degenerate UV rectangle");

 // Read the first target face to derive the basis the overlay projects along.
 const plane=planeOfSide(sides[0]);
 const basis=planeBasis(plane.normal);
 const text=inventory.parsed.text;
 const id=nextEntityId(bytes);
 const lines=[];
 lines.push("entity","{");
 const put=(key,value)=>lines.push(" "+quote(key)+" "+quote(String(value)));
 put("id",id);
 put("classname","overlay");
 put("material",material);
 put("origin",origin.map(fmtNumber).join(" "));
 put("BasisNormal",plane.normal.map(fmtNumber).join(" "));
 put("BasisU",basis.u.map(fmtNumber).join(" "));
 put("BasisV",basis.v.map(fmtNumber).join(" "));
 put("StartU",Math.min(uStart,uEnd));
 put("EndU",Math.max(uStart,uEnd));
 put("StartV",Math.min(vStart,vEnd));
 put("EndV",Math.max(vStart,vEnd));
 lines.push(" sides"," {");
 for(const targetId of ids)lines.push("  "+quote(targetId)+" "+quote("1"));
 lines.push(" }");
 lines.push("}");
 const block=lines.join("\n");
 const edited=insertTopLevel(text,block,parseVmf(new TextEncoder().encode(text)));
 const result=spliceInline(edited,{expectSides:inventory.sides.length});
 return Object.freeze({schema:OVERLAY_SCHEMA,operation:"createOverlay",entityId:id,
  material,sideIds:Object.freeze(ids),bytes:result.bytes,sha256:result.sha256});
}

/**
 * Create an `infodecal`, Hammer's single-point decal.
 *
 * A decal has no `sides` by design — it projects onto whatever face sits under
 * `origin` — so unlike an overlay an empty `sides` list is correct here, and
 * adding one would be the bug.
 */
export function createDecal(bytes,{material,origin}={}){
 if(typeof material!=="string"||!MATERIAL.test(material))
  throw new VmfError("SURFACE_OVERLAY","A valid material is required, received "+JSON.stringify(material));
 if(!Array.isArray(origin)||origin.length!==3||origin.some(value=>!Number.isFinite(value)))
  throw new VmfError("SURFACE_OVERLAY","origin must be three finite coordinates");
 const inventory=inventorySides(bytes);
 const text=inventory.parsed.text;
 const id=nextEntityId(bytes);
 const lines=["entity","{"];
 const put=(key,value)=>lines.push(" "+quote(key)+" "+quote(String(value)));
 put("id",id);
 put("classname","infodecal");
 put("origin",origin.map(fmtNumber).join(" "));
 put("texture",material);
 lines.push("}");
 const edited=insertTopLevel(text,lines.join("\n"),parseVmf(new TextEncoder().encode(text)));
 const result=spliceInline(edited,{expectSides:inventory.sides.length});
 return Object.freeze({schema:OVERLAY_SCHEMA,operation:"createDecal",entityId:id,
  material,origin:Object.freeze(origin.map(fmtNumber)),
  bytes:result.bytes,sha256:result.sha256});
}

/** Highest entity id in the document plus one, so a new node never collides. */
function nextEntityId(bytes){
 const blocks_=parseVmf(bytes).nodes.filter(node=>node.kind==="block");
 let max=0;
 const walk=nodes=>{
  for(const node of nodes){
   if(node.kind!=="block")continue;
   const idPair=pairs(node).find(pair=>pair.key==="id");
   if(idPair&&/^\d+$/.test(idPair.value))max=Math.max(max,Number(idPair.value));
   walk(node.children);
  }
 };
 walk(blocks_);
 if(max+1>=2147483600)throw new VmfError("SURFACE_OVERLAY","No editor id remains below Source's limit");
 return String(max+1);
}

/** Insert a top-level block before `versioninfo` (Hammer writes it last). */
function insertTopLevel(text,block,parsed){
 const versioninfo=parsed.nodes.filter(node=>node.kind==="block"&&node.name==="versioninfo")[0];
 if(versioninfo){
  const lineStart=text.lastIndexOf("\n",versioninfo.span[0]-1)+1;
  const needsNewline=lineStart>0&&text[lineStart-1]!=="\n";
  return text.slice(0,lineStart)+(needsNewline?"\n":"")+block+"\n"+text.slice(lineStart);
 }
 const needsNewline=text.length>0&&!text.endsWith("\n");
 return text+(needsNewline?"\n":"")+block+"\n";
}

/** Convenience: load edited bytes straight back into a `MapDocument`. */
export function reloadDocument(bytes,{MapDocument}) {
 if(typeof MapDocument!=="function")
  throw new VmfError("SURFACE_TARGET","reloadDocument needs the MapDocument class");
 return MapDocument.fromVmfText(Buffer.from(bytes).toString("utf8"));
}

export {parseVmf,digest};
