/**
 * AI-Hammer universal entity, semantic placement, I/O graph, path, sprinkle and
 * lighting engine (Phase 3, HB-045).
 *
 * A human places a chair by dragging it and looking at the screen. An AI cannot
 * do that, so the two things it actually needs are here:
 *
 *  1. **Semantic placement** — `placePropSemantic` takes "put this armchair with
 *     its back against the west wall, facing the table" and returns the precise
 *     Source `yaw`. Guessing `yaw` from a model name is the single most common
 *     AI-authored defect in this repository's history (a 90° or 180° error that
 *     looks like a valid map until someone walks into it), so the solver reasons
 *     from the model's declared `frontAxis` instead of guessing.
 *  2. **Rename cascade** — `renameTarget` rewrites `targetname`, `target`,
 *     `parentname` *and* every `connections` row in one pass. A rename that
 *     misses one reference silently breaks the map's logic, and no compiler
 *     reports it.
 *
 * ## Two mutation channels, and why
 *
 * `MapDocument` models `world` / `solid` / `side` / `entity`, where an entity's
 * payload is a flat set of key/value pairs. That covers `placeEntity`, origins,
 * angles and every lighting key — those functions mutate the document in place
 * inside one transaction, exactly like `geometry.mjs`.
 *
 * But a VMF entity also owns **nested blocks**, and `connections` is one of
 * them: it is a block of repeated `"OnTrigger" "target,Input,param,delay"`
 * rows, not a keyvalue. No public `MapDocument` method can write it, and the
 * document's text buffer is private. So the functions that must touch it —
 * `renameTarget`, `connectEntities` — splice the text, fully validate the
 * result, and hand back a **new** `MapDocument` in their `document` field:
 *
 *     const renamed = renameTarget(doc, "old", "new");
 *     doc = renamed.document;          // swap the handle
 *
 * The original document is never mutated, so a refused rename leaves the caller
 * holding exactly the state it already had. That is the same fail-closed
 * property the in-place functions get from `rollback`, expressed for a channel
 * that cannot use it.
 *
 * Error codes: `ENTITY_CLASSNAME` / `ENTITY_ORIGIN` / `ENTITY_ANGLES` /
 * `ENTITY_KEY` / `ENTITY_NOT_FOUND` / `ENTITY_NAME` / `RENAME_CONFLICT` /
 * `RENAME_SPLICE` / `PROP_MODEL` / `PROP_HULL` / `PROP_AXIS` / `PROP_TARGET` /
 * `PROP_SUPPORT` / `PROP_OVERLAP` / `PROP_ROOM` / `PROP_ROTATION` /
 * `CONNECTION_OUTPUT` / `CONNECTION_TARGET` / `CONNECTION_INPUT` /
 * `CONNECTION_VALUE` / `CONNECTION_GRAPH` / `PATH_POINTS` / `SPRINKLE_*` /
 * `LIGHT_VALUE` / `LIGHT_RIG`.
 */
import {VmfError,digest,parseVmf} from "../vmf-lossless.mjs";

export const ENTITY_SCHEMA="ai-hammer-entity-v1";
export const PROP_PLACEMENT_SEMANTIC_SCHEMA="ai-hammer-prop-semantic-v1";
export const CONNECTION_GRAPH_SCHEMA="ai-hammer-connection-graph-v1";
export const PATH_CHAIN_SCHEMA="ai-hammer-path-chain-v1";
export const SPRINKLE_SCHEMA="ai-hammer-sprinkle-v1";
export const LIGHT_RIG_SCHEMA="ai-hammer-lighting-rig-v1";

/** The four front axes a Source model may declare. */
export const FRONT_AXES=Object.freeze(["+x","-x","+y","-y"]);
/** Keys that carry an entity *reference* and therefore must follow a rename. */
export const TARGET_KEYS=Object.freeze(["targetname","target","parentname"]);
export const MAX_COORD=16384;
export const DEFAULT_WALL_GAP=1;
/** Source's `_light` brightness is a 4th tuple member, not a separate key. */
export const LIGHT_TUPLE_LENGTH=4;

const EPS=1e-4;

/* ------------------------------------------------------------------ */
/* parse helpers (shared with organization.mjs)                        */
/* ------------------------------------------------------------------ */

const pairsOf=node=>node.children.filter(child=>child.kind==="pair");
const blocksOf=(node,name)=>node.children.filter(child=>child.kind==="block"&&
 (name==null||child.name===name));
const valuesOf=node=>Object.fromEntries(pairsOf(node).map(pair=>[pair.key,pair.value]));

function singleValue(node,key){
 const found=pairsOf(node).filter(pair=>pair.key===key);
 return found.length===1?found[0]:null;
}
function lineStartOf(text,index){
 const found=text.lastIndexOf("\n",index-1);
 return found<0?0:found+1;
}
function indentAt(text,index){
 const start=lineStartOf(text,index);
 const slice=text.slice(start,index);
 return /^[ \t]*$/.test(slice)?slice:"\t";
}
const quote=value=>'"'+String(value).replace(/\\/g,"\\\\").replace(/"/g,'\\"')+'"';
const encode=text=>new TextEncoder().encode(text);

function findEntityNode(parsed,entityId){
 const id=String(entityId??"");
 if(!/^[0-9]{1,16}$/.test(id))
  throw new VmfError("ENTITY_NOT_FOUND","Entity id must be decimal digits, received "+JSON.stringify(entityId));
 const found=parsed.nodes.filter(node=>node.kind==="block"&&node.name==="entity")
  .find(node=>singleValue(node,"id")?.value===id);
 if(!found)throw new VmfError("ENTITY_NOT_FOUND","No entity with id "+id);
 return found;
}

/** Every entity block with its keyvalues, for read-only queries. */
export function listEntityRecords(parsed){
 return parsed.nodes.filter(node=>node.kind==="block"&&node.name==="entity").map(node=>{
  const values=valuesOf(node);
  const connections=blocksOf(node,"connections").flatMap(block=>
   pairsOf(block).map(pair=>({output:pair.key,value:pair.value,
    ...parseConnectionValue(pair.value)})));
  return Object.freeze({id:values.id??null,classname:values.classname??null,
   values:Object.freeze({...values}),connections:Object.freeze(connections),
   node});
 });
}

/** `"target,Input,param,delay"` -> its four parts (Source allows empty param). */
export function parseConnectionValue(raw){
 const text=String(raw??"");
 const parts=text.split(",");
 if(parts.length<2)
  throw new VmfError("CONNECTION_VALUE",
   "A connection value needs at least target,Input: "+JSON.stringify(text));
 const [target,input,param="",delay="0"]=parts;
 return Object.freeze({target:target.trim(),input:input.trim(),
  param:param.trim(),delay:Number(delay)||0});
}

const formatConnectionValue=({target,input,param="",delay=0})=>
 [target,input,param,String(delay)].join(",");

/* ------------------------------------------------------------------ */
/* entity placement                                                    */
/* ------------------------------------------------------------------ */

function assertOrigin(value,code,what){
 if(!Array.isArray(value)||value.length!==3||value.some(component=>
  typeof component!=="number"||!Number.isFinite(component)||Math.abs(component)>MAX_COORD))
  throw new VmfError(code,what+" must be three finite coordinates within ±"+MAX_COORD+
   ", received "+JSON.stringify(value));
 return value;
}

function assertAngles(value,code,what="angles"){
 if(!Array.isArray(value)||value.length!==3||value.some(component=>
  typeof component!=="number"||!Number.isFinite(component)||Math.abs(component)>360))
  throw new VmfError(code,what+" must be three finite degrees within ±360, received "+
   JSON.stringify(value));
 return value;
}

const round6=value=>{
 if(!Number.isFinite(value))throw new VmfError("ENTITY_ORIGIN","Expected a finite number");
 const rounded=Math.round(value*1e6)/1e6;
 return Object.is(rounded,-0)?0:rounded;
};
const fmt=value=>String(round6(value));
const vec=p=>p.map(fmt).join(" ");

/**
 * Create one point entity.
 *
 * `angles` is Source's own order — pitch, yaw, roll — and is stored as the
 * `angles` key. A caller that only knows the yaw should pass
 * `{ angles: [0, yaw, 0] }`; `placePropSemantic` does exactly that.
 */
export function placeEntity(doc,{classname,origin,angles=[0,0,0],keyvalues={}}={}){
 assertDoc(doc,"placeEntity");
 if(typeof classname!=="string"||!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(classname))
  throw new VmfError("ENTITY_CLASSNAME","Invalid classname "+JSON.stringify(classname));
 assertOrigin(origin,"ENTITY_ORIGIN","origin");
 assertAngles(angles,"ENTITY_ANGLES");
 if(keyvalues==null||typeof keyvalues!=="object"||Array.isArray(keyvalues))
  throw new VmfError("ENTITY_KEY","keyvalues must be a plain object");
 for(const reserved of ["id","classname","origin","angles"])
  if(Object.hasOwn(keyvalues,reserved))
   throw new VmfError("ENTITY_KEY",
    "Keyvalue '"+reserved+"' is owned by placeEntity, not by keyvalues");
 for(const [key,value] of Object.entries(keyvalues))
  if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)||value==null||typeof value==="object")
   throw new VmfError("ENTITY_KEY","Invalid keyvalue "+JSON.stringify(key));

 return atomic(doc,"placeEntity",()=>{
  // `addEntity` formats `origin`/`angles` from arrays itself; passing a
  // pre-joined string here would be reformatted as a coordinate triple.
  const created=doc.addEntity({classname,origin:origin.map(round6),
   angles:angles.map(round6),keys:keyvalues});
  return Object.freeze({schema:ENTITY_SCHEMA,operation:"placeEntity",entityId:created.entityId,
   classname,origin:Object.freeze(origin.map(round6)),angles:Object.freeze([...angles]),
   targetname:keyvalues.targetname??null});
 });
}

function atomic(doc,label,work){
 doc.beginTransaction(label);
 try{
  const value=work();
  doc.commit();
  return value;
 }catch(error){
  doc.rollback();
  throw error;
 }
}

function assertDoc(doc,what){
 if(!doc||typeof doc.addEntity!=="function"||typeof doc.beginTransaction!=="function")
  throw new VmfError("ENTITY_CLASSNAME",what+" needs a MapDocument");
}

/* ------------------------------------------------------------------ */
/* rename cascade                                                      */
/* ------------------------------------------------------------------ */

/**
 * Rename a target across the whole map, atomically.
 *
 * A `targetname` is referenced from four places and missing any one of them
 * leaves a map whose logic is quietly dead: another entity's `targetname`
 * (duplicates are legal and mean "fire both"), a `target`/`parentname` key, or
 * the first field of any `connections` row. All four are rewritten here in one
 * validated pass.
 *
 * @returns {{document:MapDocument,bytes:Uint8Array,sha256:string,changes:object}}
 */
export function renameTarget(doc,oldName,newName,{MapDocument}={}){
 assertDoc(doc,"renameTarget");
 if(typeof oldName!=="string"||!oldName.trim())
  throw new VmfError("ENTITY_NAME","oldName must be a non-empty string");
 if(typeof newName!=="string"||!newName.trim())
  throw new VmfError("ENTITY_NAME","newName must be a non-empty string");
 if(/[\u0000-\u001f",]/.test(newName))
  throw new VmfError("ENTITY_NAME","A target name may not contain quotes, commas or control characters");
 if(oldName===newName)
  throw new VmfError("ENTITY_NAME","oldName and newName are the same");
 const Constructor=MapDocument??doc.constructor;
 const text=doc.toVmfText();
 const parsed=parseVmf(encode(text));
 const records=listEntityRecords(parsed);

 // Refuse a rename that would silently merge two different targets into one
 // name that a third entity already owns: the cascade would then be ambiguous.
 const alreadyOwned=records.some(record=>record.values.targetname===newName);
 if(alreadyOwned)
  throw new VmfError("RENAME_CONFLICT",
   "Another entity already owns targetname "+JSON.stringify(newName)+"; a cascade would merge them");

 const edits=[];
 const changes={targetnames:0,targetKeys:0,connections:0,values:[]};
 for(const record of records){
  for(const pair of pairsOf(record.node)){
   // `targetname`/`target`/`parentname` are plain values.
   if(TARGET_KEYS.includes(pair.key)&&pair.value===oldName){
    edits.push({...valueRange(text,pair),text:quote(newName)});
    if(pair.key==="targetname")changes.targetnames+=1;else changes.targetKeys+=1;
    changes.values.push({entityId:record.id,key:pair.key,previous:oldName,next:newName});
   }
  }
  // `connections` rows carry the target in their first field.
  for(const block of blocksOf(record.node,"connections")){
   for(const pair of pairsOf(block)){
    const parsedValue=parseConnectionValue(pair.value);
    if(parsedValue.target!==oldName)continue;
    edits.push({...valueRange(text,pair),
     text:quote(formatConnectionValue({...parsedValue,target:newName}))});
    changes.connections+=1;
    changes.values.push({entityId:record.id,key:pair.key+" (connection)",previous:oldName,next:newName});
   }
  }
 }
 if(!edits.length)
  throw new VmfError("ENTITY_NAME","No entity in this map references "+JSON.stringify(oldName));

 const result=splice(text,edits,{expectEntities:records.length});
 return Object.freeze({schema:ENTITY_SCHEMA,operation:"renameTarget",oldName,newName,
  changes:Object.freeze({...changes,values:Object.freeze(changes.values)}),
  bytes:result.bytes,sha256:result.sha256,
  document:Constructor.fromVmfText(result.text)});
}

/** Range of a quoted value token, quotes included. */
function valueRange(text,pair){
 const slice=text.slice(pair.valueSpan[0],pair.valueSpan[1]);
 if(slice.length<2||!slice.startsWith('"')||!slice.endsWith('"'))
  throw new VmfError("RENAME_SPLICE","Value of "+pair.key+" is unquoted; refusing to rewrite it");
 return {start:pair.valueSpan[0],end:pair.valueSpan[1]};
}

/** Apply non-overlapping value splices, then prove the document still parses. */
function splice(text,edits,{expectEntities=null,expectBlocks=null}={}){
 if(!Array.isArray(edits)||!edits.length)
  throw new VmfError("RENAME_SPLICE","No edit to apply");
 const ordered=[...edits].sort((left,right)=>left.start-right.start);
 for(let index=1;index<ordered.length;index+=1)
  if(ordered[index].start<ordered[index-1].end)
   throw new VmfError("RENAME_SPLICE","Two edits overlap; refusing to corrupt a value");
 let out=text;
 for(let index=ordered.length-1;index>=0;index-=1){
  const edit=ordered[index];
  out=out.slice(0,edit.start)+edit.text+out.slice(edit.end);
 }
 const bytes=encode(out);
 let parsed;
 try{parsed=parseVmf(bytes);}
 catch(error){
  throw new VmfError("RENAME_SPLICE","Edited document no longer parses: "+(error?.message??error));
 }
 const before=parseVmf(encode(text));
 if(parsed.nodes.length!==before.nodes.length)
  throw new VmfError("RENAME_SPLICE","Top-level block count changed");
 if(expectEntities!=null){
  const count=listEntityRecords(parsed).length;
  if(count!==expectEntities)
   throw new VmfError("RENAME_SPLICE","Entity count changed from "+expectEntities+" to "+count);
 }
 if(expectBlocks!=null&&parsed.nodes.filter(node=>node.kind==="block").length!==expectBlocks)
  throw new VmfError("RENAME_SPLICE","Block count changed");
 return Object.freeze({bytes:Buffer.from(bytes),text:out,sha256:digest(bytes)});
}

/* ------------------------------------------------------------------ */
/* semantic prop placement                                             */
/* ------------------------------------------------------------------ */

/**
 * Yaw that points a model's declared front axis along a world direction.
 *
 * Source rotates a prop about Z by its yaw: a local vector `(x,y)` maps to
 * `(x cosθ - y sinθ, x sinθ + y cosθ)`. Solving that for each of the four
 * declared front axes is the whole of the 90°/180° bug, so each case is spelled
 * out with its derivation rather than inferred from one signed expression.
 *
 *    front `+x`  local (1,0)  -> ( cosθ,  sinθ)  => θ = atan2(dy,  dx)
 *    front `+y`  local (0,1)  -> (-sinθ,  cosθ)  => θ = atan2(-dx, dy)
 *    front `-x`  local (-1,0) -> (-cosθ, -sinθ)  => θ = atan2(-dy,-dx)
 *    front `-y`  local (0,-1) -> ( sinθ, -cosθ)  => θ = atan2(dx, -dy)
 */
export function yawForFrontAxis(frontAxis,dx,dy){
 if(!FRONT_AXES.includes(frontAxis))
  throw new VmfError("PROP_AXIS",
   "frontAxis must be one of "+FRONT_AXES.join(", ")+", received "+JSON.stringify(frontAxis));
 const length=Math.hypot(dx,dy);
 if(!Number.isFinite(length)||length<1e-9)
  throw new VmfError("PROP_TARGET","A facing direction cannot be a zero vector");
 const x=dx/length,y=dy/length;
 const degrees={
  "+x":Math.atan2(y,x),
  "+y":Math.atan2(-x,y),
  "-x":Math.atan2(-y,-x),
  "-y":Math.atan2(x,-y)}[frontAxis]*(180/Math.PI);
 // Normalise to [0,360) the way Hammer writes yaw.
 return round6(((degrees%360)+360)%360);
}

/** World-space AABB of a hull rotated about Z, using the exact rotated corners. */
export function rotatedAabb(hull,origin,yawDegrees){
 if(!hull||!Array.isArray(hull.min)||!Array.isArray(hull.max)||
  hull.min.length!==3||hull.max.length!==3)
  throw new VmfError("PROP_HULL","A hull needs a 3D min and max");
 const radians=yawDegrees*Math.PI/180,cos=Math.cos(radians),sin=Math.sin(radians);
 const xs=[],ys=[];
 for(const x of [hull.min[0],hull.max[0]])
  for(const y of [hull.min[1],hull.max[1]]){
   xs.push(origin[0]+x*cos-y*sin);
   ys.push(origin[1]+x*sin+y*cos);
  }
 return Object.freeze({min:Object.freeze([Math.min(...xs),Math.min(...ys),
  origin[2]+hull.min[2]]),max:Object.freeze([Math.max(...xs),Math.max(...ys),
  origin[2]+hull.max[2]])});
}

function aabbOverlap(a,b,gap=0){
 return a.min[0]<b.max[0]-gap&&a.max[0]>b.min[0]+gap&&
  a.min[1]<b.max[1]-gap&&a.max[1]>b.min[1]+gap&&
  a.min[2]<b.max[2]-gap&&a.max[2]>b.min[2]+gap;
}

/**
 * Place a prop by intent instead of by guessed numbers.
 *
 * The caller states *why* the prop faces where it does — `backAgainst` (its back
 * rests on a wall), `faceTarget` (it looks at a point) or `faceDir` (a raw
 * direction) — and this function derives the exact `yaw` from the model's own
 * `frontAxis`, then seats it on `supportZ` using the hull's own `min.z`.
 *
 * Refusals are the point of the function, not an afterthought: an overlap, a
 * prop outside its room, or a contradiction between two facing requests is
 * reported with the numbers that caused it and a suggested origin, so an AI can
 * correct the request instead of guessing again.
 *
 * @param {MapDocument} doc
 * @param {object} spec
 * @param {string} spec.model model path, recorded as `model`
 * @param {{hullMin:number[],hullMax:number[],frontAxis:string,staticProp?:boolean}} spec.modelInfo
 * @param {number} spec.supportZ floor height the prop stands on
 * @param {number[]} [spec.position] `[x,y]`; required unless `backAgainst` gives x or y
 * @param {{axis:"x"|"y",coord:number,side:"min"|"max",inset?:number}} [spec.backAgainst]
 * @param {number[]} [spec.faceTarget] `[x,y]` to look at
 * @param {number[]} [spec.faceDir] `[dx,dy]` to face
 * @param {number} [spec.wallGap=1]
 * @param {{min:number[],max:number[]}} [spec.roomBounds]
 * @param {Array<{id:string,min:number[],max:number[]}>} [spec.avoidAabbs]
 * @param {object} [spec.keyvalues]
 */
export function placePropSemantic(doc,spec={}){
 assertDoc(doc,"placePropSemantic");
 const {model,modelInfo,supportZ}=spec;
 if(typeof model!=="string"||!model.trim())
  throw new VmfError("PROP_MODEL","A prop needs a model path");
 if(!modelInfo||typeof modelInfo!=="object")
  throw new VmfError("PROP_HULL","modelInfo with hullMin/hullMax/frontAxis is required");
 const hull={min:modelInfo.hullMin,max:modelInfo.hullMax};
 if(!Array.isArray(hull.min)||!Array.isArray(hull.max)||hull.min.length!==3||
  hull.max.length!==3||[...hull.min,...hull.max].some(value=>!Number.isFinite(value)))
  throw new VmfError("PROP_HULL","hullMin and hullMax must be three finite numbers each");
 for(let axis=0;axis<3;axis+=1)
  if(hull.max[axis]<hull.min[axis])
   throw new VmfError("PROP_HULL","hullMax must not be below hullMin on axis "+"xyz"[axis]);
 const frontAxis=modelInfo.frontAxis??"+x";
 if(!FRONT_AXES.includes(frontAxis))
  throw new VmfError("PROP_AXIS","frontAxis must be one of "+FRONT_AXES.join(", "));
 if(typeof supportZ!=="number"||!Number.isFinite(supportZ))
  throw new VmfError("PROP_SUPPORT","supportZ must be a finite number");
 const wallGap=spec.wallGap??DEFAULT_WALL_GAP;
 if(typeof wallGap!=="number"||!Number.isFinite(wallGap)||wallGap<0)
  throw new VmfError("PROP_SUPPORT","wallGap must be a non-negative number");

 // ---- resolve the facing direction, refusing contradictory requests --------
 const requests=[spec.backAgainst!=null,spec.faceTarget!=null,spec.faceDir!=null]
  .filter(Boolean).length;
 if(requests>1)
  throw new VmfError("PROP_TARGET",
   "State exactly one of backAgainst, faceTarget or faceDir; "+requests+" were given");
 const position=resolveHorizontal(spec,modelInfo,wallGap);
 let direction=null;
 if(spec.backAgainst!=null){
  const {axis,coord,side}=spec.backAgainst??{};
  if(axis!=="x"&&axis!=="y")
   throw new VmfError("PROP_TARGET","backAgainst.axis must be x or y");
  if(!Number.isFinite(coord))
   throw new VmfError("PROP_TARGET","backAgainst.coord must be a finite number");
  if(side!=="min"&&side!=="max")
   throw new VmfError("PROP_TARGET","backAgainst.side must be min or max");
  // The wall sits at `coord`; the prop faces into the room, away from it.
  direction=axis==="x"?(side==="min"?[1,0]:[-1,0]):(side==="min"?[0,1]:[0,-1]);
 }else if(spec.faceTarget!=null){
  const target=spec.faceTarget;
  if(!Array.isArray(target)||target.length!==2||target.some(value=>!Number.isFinite(value)))
   throw new VmfError("PROP_TARGET","faceTarget must be two finite coordinates [x,y]");
  direction=[target[0]-position[0],target[1]-position[1]];
  if(Math.hypot(...direction)<1e-6)
   throw new VmfError("PROP_TARGET",
    "faceTarget coincides with the prop position; the facing is undefined");
 }else if(spec.faceDir!=null){
  const dir=spec.faceDir;
  if(!Array.isArray(dir)||dir.length<2||dir.slice(0,2).some(value=>!Number.isFinite(value)))
   throw new VmfError("PROP_TARGET","faceDir must be two finite numbers [dx,dy]");
  direction=[dir[0],dir[1]];
 }

 const yaw=direction?yawForFrontAxis(frontAxis,direction[0],direction[1]):0;
 const origin=[round6(position[0]),round6(position[1]),
  // The hull's own floor is what lands on `supportZ`, not a guessed offset.
  round6(supportZ-hull.min[2])];
 const aabb=rotatedAabb(hull,origin,yaw);

 // ---- refusals, each carrying the numbers and a suggestion ----------------
 if(spec.roomBounds!=null){
  const room=spec.roomBounds;
  if(!room||!Array.isArray(room.min)||!Array.isArray(room.max))
   throw new VmfError("PROP_ROOM","roomBounds must be {min:[x,y,z],max:[x,y,z]}");
  const outside=["x","y","z"].filter((_,axis)=>
   aabb.min[axis]<room.min[axis]-EPS||aabb.max[axis]>room.max[axis]+EPS);
  if(outside.length)
   throw new VmfError("PROP_ROOM",
    "Prop leaves its room on "+outside.join("/")+" (prop "+JSON.stringify(aabb.min)+".."+
    JSON.stringify(aabb.max)+" vs room "+JSON.stringify(room.min)+".."+JSON.stringify(room.max)+
    "); suggestion: move it at least "+
    Math.ceil(Math.max(...outside.map(axis=>{
     const index="xyz".indexOf(axis);
     return Math.max(room.min[index]-aabb.min[index],aabb.max[index]-room.max[index],0);
    })))+" units inward");
 }
 if(Array.isArray(spec.avoidAabbs)){
  for(const obstacle of spec.avoidAabbs){
   if(!obstacle||!Array.isArray(obstacle.min)||!Array.isArray(obstacle.max))
    throw new VmfError("PROP_OVERLAP","avoidAabbs entries need min and max");
   if(!aabbOverlap(aabb,obstacle,0))continue;
   throw new VmfError("PROP_OVERLAP",
    "Prop overlaps "+JSON.stringify(obstacle.id??"an obstacle")+" at "+
    JSON.stringify(obstacle.min)+".."+JSON.stringify(obstacle.max)+
    "; suggestion: shift it by "+
    JSON.stringify(suggestionFor(aabb,obstacle)));
  }
 }

 const staticProp=modelInfo.staticProp!==false;
 const classname=spec.classname??(staticProp?"prop_static":"prop_dynamic");
 const keyvalues={...(spec.keyvalues??{})};
 keyvalues.model=model;
 if(staticProp)keyvalues.solid="6";
 const created=atomic(doc,"placePropSemantic",()=>doc.addEntity({classname,
  origin,angles:[0,yaw,0],keys:keyvalues}));
 return Object.freeze({schema:PROP_PLACEMENT_SEMANTIC_SCHEMA,operation:"placePropSemantic",
  entityId:created.entityId,classname,model,origin:Object.freeze(origin),
  angles:Object.freeze([0,yaw,0]),yaw,frontAxis,
  frontWorld:Object.freeze(direction?[round6(direction[0]),round6(direction[1])]:[0,0]),
  aabb,seatedOn:supportZ,hullFloorOffset:round6(-hull.min[2]),staticProp});
}

/**
 * Resolve the prop's horizontal position, using `backAgainst` when the caller
 * did not state one outright.
 *
 * `backAgainst` gives the wall plane, not the centre: the prop's own rotated
 * footprint must clear the wall by `wallGap`, so the centre is derived from the
 * hull depth along the axis *normal to* the wall. That is the difference between
 * a sofa that touches the skirting and one embedded in the wall.
 */
function resolveHorizontal(spec,modelInfo,wallGap){
 const hull={min:modelInfo.hullMin,max:modelInfo.hullMax};
 const stated=Array.isArray(spec.position)?spec.position:null;
 if(stated){
  if(stated.length!==2||stated.some(value=>!Number.isFinite(value)))
   throw new VmfError("PROP_TARGET","position must be two finite coordinates [x,y]");
  return [stated[0],stated[1]];
 }
 const back=spec.backAgainst;
 if(!back)throw new VmfError("PROP_TARGET",
  "position [x,y] is required unless backAgainst supplies the wall");
 const axisIndex=back.axis==="x"?0:1;
 // Hull extent along the wall's normal, in the model's own local frame.
 const half=(hull.max[axisIndex]-hull.min[axisIndex])/2;
 const centre=back.coord+(back.side==="min"?1:-1)*(half+wallGap);
 // The wall-parallel coordinate has no information in the request, so 0 is the
 // honest default and is reported back rather than silently invented.
 return axisIndex===0?[centre,0]:[0,centre];
}

/** Push a prop out of an obstacle along the axis of least penetration. */
function suggestionFor(aabb,obstacle){
 const alongX=Math.min(Math.abs(aabb.max[0]-obstacle.min[0]),Math.abs(obstacle.max[0]-aabb.min[0]));
 const alongY=Math.min(Math.abs(aabb.max[1]-obstacle.min[1]),Math.abs(obstacle.max[1]-aabb.min[1]));
 return alongX<=alongY?[Math.ceil(alongX)+1,0,0]:[0,Math.ceil(alongY)+1,0];
}

/* ------------------------------------------------------------------ */
/* entity I/O connections                                              */
/* ------------------------------------------------------------------ */

/**
 * Add one output on `fromId` that fires `input` on the entity named `target`.
 *
 * This is Source's `connections` block, which is a nested block of repeated
 * rows rather than a keyvalue, so the edit is a text splice and the caller gets
 * a fresh document back — see the module header for why.
 */
export function connectEntities(doc,{fromId,output,target,input,param="",
 delay=0,once=false}={}){
 assertDoc(doc,"connectEntities");
 if(typeof output!=="string"||!/^On[A-Za-z0-9_]{0,63}$/.test(output))
  throw new VmfError("CONNECTION_OUTPUT",
   "An output must look like OnSomething, received "+JSON.stringify(output));
 if(typeof input!=="string"||!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(input))
  throw new VmfError("CONNECTION_INPUT",
   "An input must be a plain identifier, received "+JSON.stringify(input));
 if(typeof target!=="string"||!target.trim())
  throw new VmfError("CONNECTION_TARGET","A connection needs a target name");
 if(/[\u0000-\u001f",]/.test(target))
  throw new VmfError("CONNECTION_TARGET","A target may not contain quotes, commas or control characters");
 if(typeof param!=="string"||/[\u0000-\u001f"]/.test(param))
  throw new VmfError("CONNECTION_VALUE","param must be a string without control characters");
 if(typeof delay!=="number"||!Number.isFinite(delay)||delay<0||delay>3600)
  throw new VmfError("CONNECTION_VALUE","delay must be 0..3600 seconds, received "+JSON.stringify(delay));
 if(typeof once!=="boolean")
  throw new VmfError("CONNECTION_VALUE","once must be a boolean");

 const Constructor=doc.constructor;
 const text=doc.toVmfText();
 const parsed=parseVmf(encode(text));
 const node=findEntityNode(parsed,fromId);
 const records=listEntityRecords(parsed);
 // `once` is expressed in Source by appending nothing; the flag is kept in the
 // result so a caller can see what it asked for. Writing `,1` into the delay
 // field would corrupt the tuple, so it is deliberately not encoded.
 void once;
 const row=formatConnectionValue({target,input,param,delay});
 const container=blocksOf(node,"connections")[0];
 let edited;
 if(container){
  // Append one more row inside the existing block, before its closing brace.
  const insertAt=container.span[1]-1;
  const indent=indentAt(text,container.span[0]);
  const needsNewline=text[insertAt-1]!=="\n";
  edited=text.slice(0,insertAt)+(needsNewline?"\n":"")+indent+"\t"+quote(output)+" "+
   quote(row)+"\n"+text.slice(insertAt);
 }else{
  // Create the block as the entity's last child.
  const insertAt=node.span[1]-1;
  const indent=indentAt(text,node.span[0]);
  const body=[indent+"\tconnections",indent+"\t{",indent+"\t\t"+quote(output)+" "+quote(row),
   indent+"\t}"].join("\n");
  const needsNewline=text[insertAt-1]!=="\n";
  edited=text.slice(0,insertAt)+(needsNewline?"\n":"")+body+"\n"+text.slice(insertAt);
 }
 const result=spliceInline(edited,{expectEntities:records.length});
 return Object.freeze({schema:ENTITY_SCHEMA,operation:"connectEntities",fromId:String(fromId),
  output,target,input,param,delay,once,row,
  bytes:result.bytes,sha256:result.sha256,
  document:Constructor.fromVmfText(result.text)});
}

function spliceInline(text,{expectEntities=null}={}){
 const bytes=encode(text);
 let parsed;
 try{parsed=parseVmf(bytes);}
 catch(error){
  throw new VmfError("RENAME_SPLICE","Edited document no longer parses: "+(error?.message??error));
 }
 if(expectEntities!=null){
  const count=listEntityRecords(parsed).length;
  if(count!==expectEntities)
   throw new VmfError("RENAME_SPLICE","Entity count changed from "+expectEntities+" to "+count);
 }
 return Object.freeze({bytes:Buffer.from(bytes),text,sha256:digest(bytes)});
}

/**
 * Walk the entity logic graph from one entity.
 *
 * - `connected`  — the entities directly linked to `startId`, in either
 *   direction, plus anything sharing its `targetname`. This is Hammer's
 *   "Select All Connected".
 * - `cascading`  — the transitive closure of the same relation across a chain
 *   of intermediaries. This is "Select All Cascading".
 *
 * Entity classnames are not interpreted: the graph is whatever the
 * `connections` rows say, which is the only definition that survives a custom
 * FGD.
 */
export function queryConnectionGraph(doc,{startId,mode="connected"}={}){
 assertDoc(doc,"queryConnectionGraph");
 if(mode!=="connected"&&mode!=="cascading")
  throw new VmfError("CONNECTION_GRAPH",
  "mode must be connected or cascading, received "+JSON.stringify(mode));
 const parsed=parseVmf(encode(doc.toVmfText()));
 const records=listEntityRecords(parsed);
 const byId=new Map(records.map(record=>[record.id,record]));
 const start=byId.get(String(startId));
 if(!start)throw new VmfError("ENTITY_NOT_FOUND","No entity with id "+startId);

 // Name -> ids, so a connection's textual target resolves to real entities.
 const byName=new Map();
 for(const record of records){
  const name=record.values.targetname;
  if(!name)continue;
  if(!byName.has(name))byName.set(name,[]);
  byName.get(name).push(record.id);
 }
 const neighbours=id=>{
  const found=new Set();
  const record=byId.get(id);
  if(!record)return found;
  // Outgoing: this entity's own connection rows.
  for(const connection of record.connections)
   for(const targetId of byName.get(connection.target)??[])found.add(targetId);
  // Incoming: any entity pointing at this entity's name.
  const name=record.values.targetname;
  if(name)for(const other of records)
   for(const connection of other.connections)
    if(connection.target===name)found.add(other.id);
  // Same-name siblings: one input fires every entity sharing the name.
  if(name)for(const sibling of byName.get(name)??[])if(sibling!==id)found.add(sibling);
  return found;
 };

 const visited=new Set([start.id]);
 const frontier=[start.id];
 const edges=[];
 while(frontier.length){
  const current=frontier.shift();
  for(const neighbour of neighbours(current)){
   edges.push(Object.freeze({from:current,to:neighbour}));
   if(visited.has(neighbour))continue;
   visited.add(neighbour);
   // `connected` stops after one hop; `cascading` keeps walking.
   if(mode==="cascading")frontier.push(neighbour);
  }
  if(mode==="connected")break;
 }
 visited.delete(start.id);
 return Object.freeze({schema:CONNECTION_GRAPH_SCHEMA,operation:"queryConnectionGraph",
  startId:String(startId),mode,
  entityIds:Object.freeze([...visited]),
  entities:Object.freeze([...visited].map(id=>Object.freeze({entityId:id,
   classname:byId.get(id)?.classname??null,targetname:byId.get(id)?.values.targetname??null}))),
  edges:Object.freeze(edges),
  count:visited.size});
}

/* ------------------------------------------------------------------ */
/* path chains                                                         */
/* ------------------------------------------------------------------ */

/**
 * Build a `path_track` (or compatible) chain, each node targeting the next.
 *
 * A path is only usable if every link points forward and the last one is either
 * closed back to the first or left open; a missing link is a silent dead-end at
 * runtime, so the chain is created in one transaction and the linking is part of
 * the same result.
 */
export function createPathChain(doc,{classname="path_track",baseName,
 points,closed=false}={}){
 assertDoc(doc,"createPathChain");
 if(typeof classname!=="string"||!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(classname))
  throw new VmfError("PATH_POINTS","Invalid path entity classname "+JSON.stringify(classname));
 if(typeof baseName!=="string"||!baseName.trim()||/[\u0000-\u001f"]/.test(baseName))
  throw new VmfError("PATH_POINTS","baseName must be a non-empty plain string");
 if(!Array.isArray(points)||points.length<2)
  throw new VmfError("PATH_POINTS","A path needs at least two points, received "+
   (Array.isArray(points)?points.length:"none"));
 if(typeof closed!=="boolean")
  throw new VmfError("PATH_POINTS","closed must be a boolean");
 const normalised=points.map((point,index)=>{
  if(!Array.isArray(point)||point.length!==3||point.some(value=>
   typeof value!=="number"||!Number.isFinite(value)||Math.abs(value)>MAX_COORD))
   throw new VmfError("PATH_POINTS","Point "+index+" must be three finite coordinates");
  return point.map(round6);
 });

 return atomic(doc,"createPathChain",()=>{
  const created=[];
  for(let index=0;index<normalised.length;index+=1){
   const name=baseName+"_"+(index+1);
   const created_=doc.addEntity({classname,targetname:name,
    origin:normalised[index],keys:{}});
   created.push({entityId:created_.entityId,targetname:name,index});
  }
  // Link each node to the next; the last one closes back to the first or stays
  // open. Only `target` is written, which is what `path_track` follows.
  const linked=[];
  for(let index=0;index<created.length;index+=1){
   const isLast=index===created.length-1;
   if(isLast&&!closed)continue;
   const next=created[(index+1)%created.length];
   doc.updateEntity(created[index].entityId,{set:{target:next.targetname}});
   linked.push(Object.freeze({entityId:created[index].entityId,target:next.targetname}));
  }
  return Object.freeze({schema:PATH_CHAIN_SCHEMA,operation:"createPathChain",classname,
   baseName,closed,nodeCount:created.length,
   entityIds:Object.freeze(created.map(node=>node.entityId)),
   targetnames:Object.freeze(created.map(node=>node.targetname)),
   links:Object.freeze(linked)});
 });
}

/* ------------------------------------------------------------------ */
/* sprinkle                                                            */
/* ------------------------------------------------------------------ */

/** Deterministic 32-bit hash-based PRNG: the same seed always yields the same
 *  sequence, which is what makes a sprinkle reproducible across runs. */
function createRandom(seed){
 let state=(Number(seed)>>>0)||1;
 return()=>{
  state^=state<<13;state>>>=0;
  state^=state>>>17;
  state^=state<<5;state>>>=0;
  return state/0x100000000;
 };
}

/**
 * Scatter template entities across a surface, like `CToolEntitySprinkle`.
 *
 * Determinism is the contract: the same `seed` and inputs must produce the same
 * layout, or a map cannot be rebuilt after an edit. Spacing and obstacle
 * rejection are enforced here because a sprinkle that quietly packs props on top
 * of each other looks correct in the entity list and wrong in the map.
 */
export function sprinkleEntities(doc,{bounds,surfaceZ,count,seed=1,minSpacing=24,
 templates,avoidAabbs=[]}={}){
 assertDoc(doc,"sprinkleEntities");
 if(!bounds||!Array.isArray(bounds.min)||!Array.isArray(bounds.max)||
  bounds.min.length!==3||bounds.max.length!==3)
  throw new VmfError("SPRINKLE_BOUNDS","bounds must be {min:[x,y,z],max:[x,y,z]}");
 if(!Number.isInteger(count)||count<1||count>512)
  throw new VmfError("SPRINKLE_COUNT","count must be an integer 1..512, received "+JSON.stringify(count));
 if(typeof surfaceZ!=="number"||!Number.isFinite(surfaceZ))
  throw new VmfError("SPRINKLE_SURFACE","surfaceZ must be a finite number");
 if(!Number.isFinite(minSpacing)||minSpacing<0)
  throw new VmfError("SPRINKLE_SPACING","minSpacing must be a non-negative number");
 if(!Array.isArray(templates)||!templates.length)
  throw new VmfError("SPRINKLE_TEMPLATE","templates must be a non-empty array");
 for(const template of templates)
  if(!template||typeof template.classname!=="string"||
   !/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(template.classname))
   throw new VmfError("SPRINKLE_TEMPLATE",
    "Every template needs a valid classname, received "+JSON.stringify(template?.classname));
 if(!Array.isArray(avoidAabbs))
  throw new VmfError("SPRINKLE_BOUNDS","avoidAabbs must be an array");

 const minZ=Math.min(bounds.min[2],bounds.max[2]);
 void minZ;
 const x0=Math.min(bounds.min[0],bounds.max[0]),x1=Math.max(bounds.min[0],bounds.max[0]);
 const y0=Math.min(bounds.min[1],bounds.max[1]),y1=Math.max(bounds.min[1],bounds.max[1]);
 if(x1-x0<=0||y1-y0<=0)
  throw new VmfError("SPRINKLE_BOUNDS","bounds must have positive extent on x and y");
 const random=createRandom(seed);
 // Try a bounded number of times rather than looping forever on a crowded area.
 const attempts=Math.max(count*40,200);
 const chosen=[];
 for(let attempt=0;attempt<attempts&&chosen.length<count;attempt+=1){
  const x=round6(x0+random()*(x1-x0));
  const y=round6(y0+random()*(y1-y0));
  if(chosen.some(point=>Math.hypot(point[0]-x,point[1]-y)<minSpacing))continue;
  const blocked=avoidAabbs.some(obstacle=>
   Array.isArray(obstacle?.min)&&x>obstacle.min[0]&&x<obstacle.max[0]&&
   y>obstacle.min[1]&&y<obstacle.max[1]);
  if(blocked)continue;
  chosen.push([x,y]);
 }
 if(chosen.length<count)
  throw new VmfError("SPRINKLE_SPACING",
   "Only "+chosen.length+" of "+count+" points fit with minSpacing "+minSpacing+
   "; lower minSpacing or enlarge bounds");

 const placed=atomic(doc,"sprinkleEntities",()=>{
  const created=[];
  chosen.forEach((point,index)=>{
   const template=templates[index%templates.length];
   const angles=template.angles??[0,round6(random()*360),0];
   const created_=doc.addEntity({classname:template.classname,
    origin:[point[0],point[1],round6(surfaceZ)],angles,
    keys:{...(template.keyvalues??{})}});
   created.push(Object.freeze({entityId:created_.entityId,
    classname:template.classname,origin:Object.freeze([point[0],point[1],round6(surfaceZ)]),
    templateIndex:index%templates.length}));
  });
  return created;
 });
 return Object.freeze({schema:SPRINKLE_SCHEMA,operation:"sprinkleEntities",count:placed.length,
  seed,minSpacing,surfaceZ,entityIds:Object.freeze(placed.map(entry=>entry.entityId)),
  placements:Object.freeze(placed)});
}

/* ------------------------------------------------------------------ */
/* lighting rig                                                        */
/* ------------------------------------------------------------------ */

const LIGHT_CLASSES=Object.freeze(["light","light_spot","light_environment","light_dynamic"]);

/** `_light` is `r g b brightness`: three colour channels plus intensity. */
function lightTuple({color=[255,255,255],brightness=200}){
 if(!Array.isArray(color)||color.length<3||color.slice(0,3).some(channel=>
  !Number.isInteger(channel)||channel<0||channel>255))
  throw new VmfError("LIGHT_VALUE","colours must be three integers 0..255, received "+
   JSON.stringify(color));
 if(!Number.isFinite(brightness)||brightness<0||brightness>10000)
  throw new VmfError("LIGHT_VALUE","brightness must be 0..10000, received "+JSON.stringify(brightness));
 return [...color.slice(0,3),Math.round(brightness)].join(" ");
}

/**
 * Write a legal lighting rig: an optional `light_environment`, point/spot lamps
 * and cubemaps.
 *
 * The keys that matter and that AI-authored maps usually get wrong are all
 * validated here: `_light` must be the 4-tuple `r g b brightness` (a bare colour
 * silently renders black), and `light_spot` needs both `_cone` and
 * `_inner_cone` with the inner angle below the outer, or the cone is inverted.
 */
export function createLightingRig(doc,{environment=null,lamps=[],cubemaps=[]}={}){
 assertDoc(doc,"createLightingRig");
 if(!Array.isArray(lamps))throw new VmfError("LIGHT_RIG","lamps must be an array");
 if(!Array.isArray(cubemaps))throw new VmfError("LIGHT_RIG","cubemaps must be an array");

 // Validate the whole rig before writing anything, so a bad second lamp does not
 // leave the first one in the map.
 const planned=[];
 if(environment!=null){
  if(typeof environment!=="object"||Array.isArray(environment))
   throw new VmfError("LIGHT_RIG","environment must be an object");
  const light=lightTuple({color:environment.color,brightness:environment.brightness??200});
  if(environment.angles!=null)assertAngles(environment.angles,"LIGHT_RIG","environment.angles");
  const keys={_light:light};
  if(environment.ambient!=null)keys._ambient=lightTuple({color:environment.ambient,
   brightness:environment.ambientBrightness??20});
  if(environment.pitch!=null)keys.pitch=String(environment.pitch);
  planned.push({classname:"light_environment",origin:environment.origin??[0,0,0],
   angles:environment.angles??[0,0,0],keys});
 }
 for(const [index,lamp] of lamps.entries()){
  if(!lamp||typeof lamp!=="object")throw new VmfError("LIGHT_RIG","lamp "+index+" must be an object");
  const classname=lamp.classname??"light";
  if(!LIGHT_CLASSES.includes(classname))
   throw new VmfError("LIGHT_RIG","lamp "+index+" classname must be one of "+LIGHT_CLASSES.join(", "));
  assertOrigin(lamp.origin,"LIGHT_RIG","lamp "+index+" origin");
  const keys={_light:lightTuple({color:lamp.color,brightness:lamp.brightness??200})};
  const falloff=[lamp.fiftyPercentDistance,lamp.zeroPercentDistance];
  if(falloff[0]!=null||falloff[1]!=null){
   if(!(Number.isFinite(falloff[0])&&Number.isFinite(falloff[1])))
    throw new VmfError("LIGHT_VALUE",
     "_fifty_percent_distance and _zero_percent_distance must both be given");
   if(falloff[1]<=falloff[0])
    throw new VmfError("LIGHT_VALUE",
     "zero percent distance must exceed fifty percent distance, received "+
     falloff[1]+" <= "+falloff[0]);
   keys._fifty_percent_distance=String(round6(falloff[0]));
   keys._zero_percent_distance=String(round6(falloff[1]));
  }
  if(classname==="light_spot"){
   const outer=lamp.cone??45,inner=lamp.innerCone??30;
   if(!(Number.isFinite(outer)&&Number.isFinite(inner)))
    throw new VmfError("LIGHT_VALUE","cone and innerCone must be finite");
   if(inner>=outer)
    throw new VmfError("LIGHT_VALUE",
     "_inner_cone ("+inner+") must be smaller than _cone ("+outer+"), else the spot is inverted");
   keys._cone=String(outer);
   keys._inner_cone=String(inner);
  }
  if(lamp.angles!=null)assertAngles(lamp.angles,"LIGHT_VALUE","lamp "+index+" angles");
  planned.push({classname,origin:lamp.origin,angles:lamp.angles??[0,0,0],keys});
 }
 for(const [index,cubemap] of cubemaps.entries()){
  if(!cubemap||typeof cubemap!=="object")
   throw new VmfError("LIGHT_RIG","cubemap "+index+" must be an object");
  assertOrigin(cubemap.origin,"LIGHT_VALUE","cubemap "+index+" origin");
  planned.push({classname:"env_cubemap",origin:cubemap.origin,angles:[0,0,0],
   keys:cubemap.size!=null?{cubemapsize:String(cubemap.size)}:{}});
 }

 const created=atomic(doc,"createLightingRig",()=>planned.map(entry=>{
  const added=doc.addEntity({classname:entry.classname,origin:entry.origin,
   angles:entry.angles,keys:entry.keys});
  return Object.freeze({entityId:added.entityId,classname:entry.classname,
   origin:Object.freeze([...entry.origin]),keys:Object.freeze({...entry.keys})});
 }));
 return Object.freeze({schema:LIGHT_RIG_SCHEMA,operation:"createLightingRig",
  environmentId:environment!=null?created[0].entityId:null,
  lampIds:Object.freeze(created.filter(entry=>LIGHT_CLASSES.includes(entry.classname)&&
   entry.classname!=="light_environment").map(entry=>entry.entityId)),
  cubemapIds:Object.freeze(created.filter(entry=>entry.classname==="env_cubemap")
   .map(entry=>entry.entityId)),
  entities:Object.freeze(created),entityCount:created.length});
}

export {splice,spliceInline,valueRange,findEntityNode,pairsOf,blocksOf,valuesOf,singleValue,
 quote,lineStartOf,indentAt,encode,round6,fmt,vec,atomic,assertDoc,assertOrigin,
 createRandom,aabbOverlap};
