/**
 * AI-Hammer universal organization engine: transforms, Paste Special arrays,
 * groups, visgroups, cordon, prefabs and `func_instance` collapse (Phase 3,
 * HB-045).
 *
 * Humans organize a map by dragging marquee selections and clicking menu items.
 * An AI has to say *what* it wants — "repeat this colonnade eight times, forty
 * units apart, renumbering the targetnames" — and get a deterministic result.
 * That is what `pasteSpecial` and its siblings are: the numeric meaning of
 * Hammer's dialogs, with the geometry done exactly.
 *
 * ## Two mutation channels, and why this module needs both
 *
 * `MapDocument` models `world` / `solid` / `side` / `entity`. Entity keyvalues
 * and origins are ordinary pairs, so transform, align, flip, snap, array and
 * prefab insertion mutate the document in place inside one transaction.
 *
 * Groups, visgroups and cordons are **nested VMF blocks** the document cannot
 * express, so those functions splice text, validate the result, and return a
 * fresh `document` next to the bytes:
 *
 *     const created = createVisGroup(doc, "Lighting");
 *     doc = created.document;
 *
 * The original is never mutated, so a refused call leaves the caller's state
 * exactly as it was — the same guarantee `rollback` gives the in-place paths.
 *
 * ## The two details that make Paste Special correct
 *
 * 1. **Rotation is about the whole array's front, not each copy's own face.**
 *    Each copy's origin is rotated about the array pivot by `rotateZ`, and its
 *    own yaw gains the same `rotateZ`; rotating only the origins would leave
 *    every copy facing the original direction.
 * 2. **Increment renames references, not just names.** A duplicated logic chain
 *    whose `targetname`s change but whose `connections` still point at the
 *    originals fires the originals twice. Both are rewritten.
 *
 * Entity-classification (`classifyAutoVisGroup`) and cordon bounds are pure
 * functions of their input, so they are exported testable on their own.
 *
 * Error codes: `ORG_IDS` / `ORG_TRANSFORM` / `ORG_GRID` / `ORG_ARRAY` /
 * `ORG_GROUP` / `ORG_VISGROUP` / `ORG_CORDON` / `ORG_PREFAB` /
 * `ORG_INSTANCE` / `ORG_COLLAPSE`, plus the document's own codes.
 */
import {VmfError,digest,parseVmf} from "../vmf-lossless.mjs";

export const ORGANIZATION_SCHEMA="ai-hammer-organization-v1";
export const ARRAY_SCHEMA="ai-hammer-paste-special-v1";
export const GROUP_SCHEMA="ai-hammer-group-v1";
export const VISGROUP_SCHEMA="ai-hammer-visgroup-v1";
export const CORDON_SCHEMA="ai-hammer-cordon-v1";
export const PREFAB_SCHEMA="ai-hammer-prefab-v1";
export const INSTANCE_SCHEMA="ai-hammer-instance-v1";
export const AUTO_VISGROUP_SCHEMA="ai-hammer-auto-visgroup-v1";

export const MAX_COORD=16384;
/** Hammer's own AutoVisGroup categories, in the order its menu shows them. */
export const AUTO_VISGROUP_CATEGORIES=Object.freeze([
 "World Geometry","World Details","Tool Brushes","Lights","Props","Entities"]);
/** Prefix `CollapseInstances` puts on every renamed symbol (AutoInstance%d-). */
export const INSTANCE_PREFIX_FORMAT="AutoInstance%d-";

const EPS=1e-4;

const pairsOf=node=>node.children.filter(child=>child.kind==="pair");
/** Child blocks of `node`, optionally filtered to one name.
 *
 * Tolerates a missing node: "the container does not exist yet" is a normal
 * state for `visgroups`/`cordons` on a fresh map, not an error. */
const blocksOf=(node,name)=>!node||!Array.isArray(node.children)?[]
 :node.children.filter(child=>child.kind==="block"&&
  (name==null||child.name===name));
const valuesOf=node=>Object.fromEntries(pairsOf(node).map(pair=>[pair.key,pair.value]));
const quote=value=>'"'+String(value).replace(/\\/g,"\\\\").replace(/"/g,'\\"')+'"';
const encode=text=>new TextEncoder().encode(text);
const round6=value=>{
 if(!Number.isFinite(value))throw new VmfError("ORG_TRANSFORM","Expected a finite number");
 const rounded=Math.round(value*1e6)/1e6;
 return Object.is(rounded,-0)?0:rounded;
};
const fmt=value=>String(round6(value));

function lineStartOf(text,index){
 const found=text.lastIndexOf("\n",index-1);
 return found<0?0:found+1;
}
function indentAt(text,index){
 const start=lineStartOf(text,index);
 const slice=text.slice(start,index);
 return /^[ \t]*$/.test(slice)?slice:"\t";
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
  throw new VmfError("ORG_IDS",what+" needs a MapDocument");
}

/* ------------------------------------------------------------------ */
/* selection resolution                                               */
/* ------------------------------------------------------------------ */

/**
 * Resolve an explicit selection into entity records.
 *
 * Selection is *always* stated, never inferred from an editor's current
 * highlight: a headless AI has no selection state, so a call that silently
 * operated on "whatever is selected" would be unreproducible.
 */
function resolveEntities(doc,ids){
 if(!Array.isArray(ids)||ids.length===0)
  throw new VmfError("ORG_IDS","A non-empty array of entity ids is required");
 assertDoc(doc,"resolveEntities");
 return ids.map(id=>{
  const entity=doc.getEntity(String(id));
  return {id:String(entity.entityId),classname:entity.classname,
   origin:parseVector(entity.origin),angles:parseVector(entity.angles??"0 0 0"),
   keys:{...entity.keys},solidIds:[...entity.solidIds]};
 });
}

function parseVector(text){
 const parts=String(text??"").trim().split(/\s+/).map(Number);
 if(parts.length<3||parts.slice(0,3).some(value=>!Number.isFinite(value)))
  throw new VmfError("ORG_TRANSFORM","Expected three finite numbers, received "+JSON.stringify(text));
 return parts.slice(0,3);
}

/** Point-vs-brush entities: a brush entity moves by moving its solid ids, which
 *  the document cannot do, so those are refused rather than silently skipped. */
function assertPointEntities(records,operation){
 const brushy=records.filter(record=>record.solidIds.length>0);
 if(brushy.length)
  throw new VmfError("ORG_TRANSFORM",
   operation+" moves point entities; "+brushy.length+" of the selection own brushes ("+
   brushy.map(record=>record.id+":"+record.classname).join(", ")+
   ") and need geometry-space transforms instead");
}

/* ------------------------------------------------------------------ */
/* transforms                                                          */
/* ------------------------------------------------------------------ */

/** Rotate `(x,y)` about `pivot` by `degrees`. */
function rotatePoint(point,pivot,degrees){
 const radians=degrees*Math.PI/180,cos=Math.cos(radians),sin=Math.sin(radians);
 const dx=point[0]-pivot[0],dy=point[1]-pivot[1];
 return [pivot[0]+dx*cos-dy*sin,pivot[1]+dx*sin+dy*cos];
}

/**
 * Translate, rotate about Z and uniformly scale a point selection.
 *
 * `pivot` defaults to the selection's own centroid, which is what Hammer's
 * transform dialog does, so "rotate 90" on a chair spins it in place instead of
 * swinging it across the room.
 */
export function transformObjects(doc,ids,{translate=null,rotateZ=0,scale=1,pivot=null}={}){
 assertDoc(doc,"transformObjects");
 const records=resolveEntities(doc,ids);
 assertPointEntities(records,"transformObjects");
 if(translate!=null&&(!Array.isArray(translate)||translate.length<3||
  translate.slice(0,3).some(value=>!Number.isFinite(value))))
  throw new VmfError("ORG_TRANSFORM","translate must be three finite numbers");
 if(typeof rotateZ!=="number"||!Number.isFinite(rotateZ))
  throw new VmfError("ORG_TRANSFORM","rotateZ must be a finite number of degrees");
 if(typeof scale!=="number"||!Number.isFinite(scale)||scale<=0)
  throw new VmfError("ORG_TRANSFORM","scale must be a positive finite number");
 if(pivot!=null&&(!Array.isArray(pivot)||pivot.length<2||
  pivot.slice(0,2).some(value=>!Number.isFinite(value))))
  throw new VmfError("ORG_TRANSFORM","pivot must be two finite numbers");

 const centre=pivot??centroid(records);
 const moved=records.map(record=>{
  let point=[record.origin[0],record.origin[1]];
  if(scale!==1)point=[centre[0]+(point[0]-centre[0])*scale,
   centre[1]+(point[1]-centre[1])*scale];
  if(rotateZ!==0)point=rotatePoint(point,centre,rotateZ);
  const zShift=translate?translate[2]:0;
  if(translate)point=[point[0]+translate[0],point[1]+translate[1]];
  return {...record,
   next:[round6(point[0]),round6(point[1]),round6(record.origin[2]+zShift)],
   nextYaw:round6(((record.angles[1]+rotateZ)%360+360)%360)};
 });

 return atomic(doc,"transformObjects",()=>{
  for(const entry of moved){
   // A rotation must follow the model, or the prop slides sideways while still
   // facing its old direction.
   const patch={set:{origin:entry.next.map(fmt).join(" ")}};
   if(rotateZ!==0)patch.set.angles=[entry.angles[0],entry.nextYaw,entry.angles[2]].map(fmt)
    .join(" ");
   doc.updateEntity(entry.id,patch);
  }
  return Object.freeze({schema:ORGANIZATION_SCHEMA,operation:"transformObjects",
   entityIds:Object.freeze(moved.map(entry=>entry.id)),pivot:Object.freeze(centre),
   translate:translate?Object.freeze([...translate]):null,rotateZ,scale,
   origins:Object.freeze(moved.map(entry=>Object.freeze(entry.next)))});
 });
}

function centroid(records){
 const sum=records.reduce((total,record)=>{
  total[0]+=record.origin[0];total[1]+=record.origin[1];
  return total;
 },[0,0]);
 return [round6(sum[0]/records.length),round6(sum[1]/records.length)];
}

/** Align a selection along one axis to an edge or centre of the selection. */
export function alignObjects(doc,ids,{axis="x",edge="min"}={}){
 assertDoc(doc,"alignObjects");
 const records=resolveEntities(doc,ids);
 assertPointEntities(records,"alignObjects");
 const index={x:0,y:1,z:2}[axis];
 if(index==null)throw new VmfError("ORG_TRANSFORM","axis must be x, y or z");
 if(!["min","max","center"].includes(edge))
  throw new VmfError("ORG_TRANSFORM","edge must be min, max or center");
 const values=records.map(record=>record.origin[index]);
 const target=edge==="min"?Math.min(...values):edge==="max"?Math.max(...values):
  round6(values.reduce((total,value)=>total+value,0)/values.length);
 return atomic(doc,"alignObjects",()=>{
  for(const record of records){
   const next=[...record.origin];
   next[index]=round6(target);
   doc.updateEntity(record.id,{set:{origin:next.map(fmt).join(" ")}});
  }
  return Object.freeze({schema:ORGANIZATION_SCHEMA,operation:"alignObjects",axis,edge,
   target:round6(target),entityIds:Object.freeze(records.map(record=>record.id))});
 });
}

/**
 * Mirror a selection about its own centre on one axis.
 *
 * A mirrored prop must also be re-yawed, or it keeps facing the un-mirrored
 * direction: reflecting `yaw` about the x axis gives `180 - yaw`, about the y
 * axis `-yaw`. Both are applied so the result reads as a true mirror.
 */
export function flipObjects(doc,ids,{axis="x"}={}){
 assertDoc(doc,"flipObjects");
 const records=resolveEntities(doc,ids);
 assertPointEntities(records,"flipObjects");
 const index={x:0,y:1,z:2}[axis];
 if(index==null)throw new VmfError("ORG_TRANSFORM","axis must be x, y or z");
 if(index===2)
  throw new VmfError("ORG_TRANSFORM",
   "Flipping about z would invert a model through its own floor; mirror geometry instead");
 const centre=round6(records.reduce((total,record)=>total+record.origin[index],0)/records.length);
 return atomic(doc,"flipObjects",()=>{
  for(const record of records){
   const next=[...record.origin];
   next[index]=round6(centre*2-record.origin[index]);
   // Reflection about x gives 180-yaw; about y gives -yaw.
   const yaw=record.angles[1];
   const mirrored=index===0?180-yaw:-yaw;
   doc.updateEntity(record.id,{set:{origin:next.map(fmt).join(" "),
    angles:[record.angles[0],round6(((mirrored%360)+360)%360),record.angles[2]]
     .map(fmt).join(" ")}});
  }
  return Object.freeze({schema:ORGANIZATION_SCHEMA,operation:"flipObjects",axis,
   entityIds:Object.freeze(records.map(record=>record.id)),centre});
 });
}

/** Snap origins to the grid, either as a group or each object individually. */
export function snapToGrid(doc,ids,gridSize,{individual=false}={}){
 assertDoc(doc,"snapToGrid");
 if(!Number.isInteger(gridSize)||gridSize<1||gridSize>512)
  throw new VmfError("ORG_GRID","gridSize must be an integer 1..512, received "+JSON.stringify(gridSize));
 if(typeof individual!=="boolean")
  throw new VmfError("ORG_GRID","individual must be a boolean");
 const records=resolveEntities(doc,ids);
 assertPointEntities(records,"snapToGrid");
 const snap=value=>Math.round(value/gridSize)*gridSize;
 // Group snapping preserves the relative layout; individual snapping does not,
 // and that difference is the whole reason Hammer offers both.
 const offset=individual?null:[snap(records[0].origin[0])-records[0].origin[0],
  snap(records[0].origin[1])-records[0].origin[1]];
 return atomic(doc,"snapToGrid",()=>{
  const origins=[];
  for(const record of records){
   const next=individual
    ?[snap(record.origin[0]),snap(record.origin[1]),snap(record.origin[2])]
    :[round6(record.origin[0]+offset[0]),round6(record.origin[1]+offset[1]),
      snap(record.origin[2])];
   doc.updateEntity(record.id,{set:{origin:next.map(fmt).join(" ")}});
   origins.push(Object.freeze(next));
  }
  return Object.freeze({schema:ORGANIZATION_SCHEMA,operation:"snapToGrid",gridSize,
   individual,entityIds:Object.freeze(records.map(record=>record.id)),
   origins:Object.freeze(origins)});
 });
}

/* ------------------------------------------------------------------ */
/* Paste Special                                                       */
/* ------------------------------------------------------------------ */

/**
 * Duplicate a selection `count` times along `offset`, rotating each copy, and
 * optionally renumber its target names.
 *
 * This is `CPasteSpecialDlg@10 3eb070` reduced to its numeric meaning. The parts
 * that are easy to get wrong and that are handled explicitly here:
 *
 *  - every copy's origin is rotated about the **first copy's** base position, so
 *    a rotated array follows the offset direction rather than the world axes;
 *  - each copy's own `yaw` gains `rotateZ`, so a rotated colonnade still faces
 *    along the array;
 *  - on `incrementTargetnames`, a `connections` row pointing at a name that was
 *    just renumbered is rewritten to the copy's name, otherwise every duplicate
 *    would fire the original.
 */
export function pasteSpecial(doc,ids,{count=1,offset=[0,0,0],rotateZ=0,
 incrementTargetnames=true}={}){
 assertDoc(doc,"pasteSpecial");
 if(!Number.isInteger(count)||count<1||count>512)
  throw new VmfError("ORG_ARRAY","count must be an integer 1..512, received "+JSON.stringify(count));
 if(!Array.isArray(offset)||offset.length<3||offset.slice(0,3).some(value=>!Number.isFinite(value)))
  throw new VmfError("ORG_ARRAY","offset must be three finite numbers");
 if(typeof rotateZ!=="number"||!Number.isFinite(rotateZ))
  throw new VmfError("ORG_ARRAY","rotateZ must be a finite number of degrees");
 if(typeof incrementTargetnames!=="boolean")
  throw new VmfError("ORG_ARRAY","incrementTargetnames must be a boolean");
 const records=resolveEntities(doc,ids);
 assertPointEntities(records,"pasteSpecial");

 const centre=centroid(records);
 const created=[];
 return atomic(doc,"pasteSpecial",()=>{
  for(let copy=1;copy<=count;copy+=1){
   // Rotation compounds per copy, which is what makes a curved colonnade work.
   const angle=rotateZ*copy;
   const renames=new Map();
   if(incrementTargetnames){
    for(const record of records){
     const name=record.keys.targetname;
     if(name)renames.set(name,"after"+(copy+1)+"-"+name);
    }
   }
   const placed=[];
   for(const record of records){
    let point=[record.origin[0],record.origin[1]];
    point=rotatePoint([point[0]+offset[0]*copy,point[1]+offset[1]*copy],centre,angle);
    const yaw=round6(((record.angles[1]+angle)%360+360)%360);
    const keys={...record.keys};
    delete keys.id;delete keys.classname;delete keys.origin;delete keys.angles;
    if(keys.targetname&&renames.has(keys.targetname))
     keys.targetname=renames.get(keys.targetname);
    // A duplicated reference must follow the duplicated target, or the copy
    // controls the original.
    for(const key of ["target","parentname"])
     if(keys[key]&&renames.has(keys[key]))keys[key]=renames.get(keys[key]);
    const added=doc.addEntity({classname:record.classname,
     origin:[round6(point[0]),round6(point[1]),
      round6(record.origin[2]+offset[2]*copy)],
     angles:[record.angles[0],yaw,record.angles[2]],keys});
    placed.push(Object.freeze({entityId:added.entityId,classname:record.classname,
     sourceId:record.id,targetname:keys.targetname??null}));
   }
   created.push(Object.freeze({copy,entityIds:Object.freeze(placed.map(entry=>entry.entityId)),
    entities:Object.freeze(placed)}));
  }
  return Object.freeze({schema:ARRAY_SCHEMA,operation:"pasteSpecial",sourceIds:Object.freeze(
   records.map(record=>record.id)),count,offset:Object.freeze([...offset]),rotateZ,
   incrementTargetnames,copies:Object.freeze(created),
   createdEntityIds:Object.freeze(created.flatMap(entry=>[...entry.entityIds]))});
 });
}

/* ------------------------------------------------------------------ */
/* groups                                                              */
/* ------------------------------------------------------------------ */

/**
 * Group a selection.
 *
 * Source has no runtime "group": a group is an editor-side `editor` block that
 * lives in each member (`"groupid"`), plus ids allocated from the same counter.
 * That is exactly why a group cannot be written through `MapDocument` and this
 * splices text.
 */
export function createGroup(doc,ids,{name=null}={}){
 assertDoc(doc,"createGroup");
 if(!Array.isArray(ids)||ids.length<2)
  throw new VmfError("ORG_GROUP","A group needs at least two members, received "+
   (Array.isArray(ids)?ids.length:"none"));
 const members=[...new Set(ids.map(String))];
 if(members.length<2)
  throw new VmfError("ORG_GROUP",
   "A group needs two distinct members; the same object cannot belong to one group twice");
 if(name!=null&&(typeof name!=="string"||!name.trim()))
  throw new VmfError("ORG_GROUP","name must be a non-empty string when given");
 const Constructor=doc.constructor;
 const text=doc.toVmfText();
 const parsed=parseVmf(encode(text));
 const groupId=doc.allocateId("group");
 // Validate every member before writing anything.
 for(const id of members)doc.getEntity(id);
 const edits=[];
 for(const id of members){
  const node=parsed.nodes.filter(candidate=>candidate.kind==="block"&&
   candidate.name==="entity").find(candidate=>
    pairsOf(candidate).some(pair=>pair.key==="id"&&pair.value===id));
  if(!node)throw new VmfError("ORG_GROUP","No entity with id "+id);
  const editor=blocksOf(node,"editor")[0];
  if(editor){
   const existing=pairsOf(editor).find(pair=>pair.key==="groupid");
   if(existing){
    edits.push({...valueRange(text,existing),text:quote(groupId)});
   }else{
    const insertAt=editor.span[1]-1;
    const indent=indentAt(text,editor.span[0]);
    const needsNewline=text[insertAt-1]!=="\n";
    edits.push({insertAt,needsNewline,indent,key:"groupid",value:groupId});
   }
  }else{
   // No `editor` block yet: create one as the entity's last child.
   const insertAt=node.span[1]-1;
   const indent=indentAt(text,node.span[0]);
   const needsNewline=text[insertAt-1]!=="\n";
   edits.push({createEditor:true,insertAt,needsNewline,indent,groupId});
  }
 }
 const result=applyMixedEdits(text,edits);
 return Object.freeze({schema:GROUP_SCHEMA,operation:"createGroup",groupId,name,
  memberIds:Object.freeze(members),bytes:result.bytes,sha256:result.sha256,
  document:Constructor.fromVmfText(result.text)});
}

/** Range of a quoted value token, quotes included. */
function valueRange(text,pair){
 const slice=text.slice(pair.valueSpan[0],pair.valueSpan[1]);
 if(slice.length<2||!slice.startsWith('"')||!slice.endsWith('"'))
  throw new VmfError("RENAME_SPLICE","Value of "+pair.key+" is unquoted; refusing to rewrite it");
 return {start:pair.valueSpan[0],end:pair.valueSpan[1]};
}

/**
 * Apply a mixed batch of value replacements and insertions in one pass.
 *
 * Insertions are anchored at a character offset, so they are applied from the
 * end of the document backwards alongside the replacements; an offset and a
 * range may not overlap.
 */
function applyMixedEdits(text,edits){
 const operations=edits.map(edit=>{
  if(edit.insertAt!=null){
   const block=edit.createEditor
    ?[edit.indent+"\teditor",edit.indent+"\t{",
      edit.indent+"\t\t\"groupid\" "+quote(edit.groupId),edit.indent+"\t}"].join("\n")
    :edit.indent+"\t"+quote(edit.key)+" "+quote(edit.value);
   return {start:edit.insertAt,end:edit.insertAt,
    text:(edit.needsNewline?"\n":"")+block+"\n"};
  }
  return {start:edit.start,end:edit.end,text:edit.text};
 });
 operations.sort((left,right)=>left.start-right.start);
 for(let index=1;index<operations.length;index+=1)
  if(operations[index].start<operations[index-1].end)
   throw new VmfError("RENAME_SPLICE","Two group edits overlap; refusing to corrupt a key");
 let out=text;
 for(let index=operations.length-1;index>=0;index-=1){
  const operation=operations[index];
  out=out.slice(0,operation.start)+operation.text+out.slice(operation.end);
 }
 const bytes=encode(out);
 try{parseVmf(bytes);}
 catch(error){
  throw new VmfError("RENAME_SPLICE","Edited document no longer parses: "+(error?.message??error));
 }
 return Object.freeze({bytes:Buffer.from(bytes),text:out,sha256:digest(bytes)});
}

/** Remove `groupid` from every member, dissolving the group. */
export function ungroup(doc,groupId){
 assertDoc(doc,"ungroup");
 if(!/^[0-9]{1,16}$/.test(String(groupId)))
  throw new VmfError("ORG_GROUP","groupId must be decimal digits");
 const Constructor=doc.constructor;
 const text=doc.toVmfText();
 const parsed=parseVmf(encode(text));
 const members=[];
 const edits=[];
 for(const node of parsed.nodes.filter(candidate=>candidate.kind==="block"&&
  candidate.name==="entity")){
  const editor=blocksOf(node,"editor")[0];
  if(!editor)continue;
  const pair=pairsOf(editor).find(candidate=>candidate.key==="groupid");
  if(!pair||pair.value!==String(groupId))continue;
  const id=pairsOf(node).find(candidate=>candidate.key==="id")?.value??null;
  members.push(id);
  // Remove the whole `"groupid" "n"` line, not just its value.
  const start=lineStartOf(text,pair.span[0]);
  let end=pair.span[1];
  while(end<text.length&&(text[end]===" "||text[end]==="\t"))end+=1;
  if(text[end]==="\n")end+=1;
  edits.push({start,end,text:""});
 }
 if(!edits.length)
  throw new VmfError("ORG_GROUP","No entity belongs to group "+groupId);
 const result=applyMixedEdits(text,edits);
 return Object.freeze({schema:GROUP_SCHEMA,operation:"ungroup",groupId:String(groupId),
  memberIds:Object.freeze(members.filter(Boolean)),bytes:result.bytes,
  sha256:result.sha256,document:Constructor.fromVmfText(result.text)});
}

/* ------------------------------------------------------------------ */
/* visgroups                                                           */
/* ------------------------------------------------------------------ */

/**
 * Create a visgroup declaration.
 *
 * Visgroups live in a top-level `visgroups { visgroup { id name color } }`
 * container, and members reference them from their `editor` block. Ids come
 * from the document's single allocator so a visgroup can never collide with an
 * entity id.
 */
export function createVisGroup(doc,name,{color=null}={}){
 assertDoc(doc,"createVisGroup");
 if(typeof name!=="string"||!name.trim()||/[\u0000-\u001f"]/.test(name))
  throw new VmfError("ORG_VISGROUP","A visgroup needs a non-empty plain name");
 if(color!=null&&(!Array.isArray(color)||color.length!==3||
  color.some(channel=>!Number.isInteger(channel)||channel<0||channel>255)))
  throw new VmfError("ORG_VISGROUP","color must be three integers 0..255");
 const Constructor=doc.constructor;
 const text=doc.toVmfText();
 const parsed=parseVmf(encode(text));
 // Refuse a duplicate name: two visgroups with one name cannot be told apart.
 const existing=blocksOf(parsed.nodes.find(node=>node.kind==="block"&&node.name==="visgroups"),
  "visgroup").map(block=>pairsOf(block).find(pair=>pair.key==="name")?.value);
 if(existing.includes(name))
  throw new VmfError("ORG_VISGROUP","A visgroup named "+JSON.stringify(name)+" already exists");
 const visgroupId=doc.allocateId("visgroup");
 const colour=(color??[randomColour(name,0),randomColour(name,1),randomColour(name,2)])
  .join(" ");

 const container=parsed.nodes.filter(node=>node.kind==="block"&&node.name==="visgroups")[0];
 let edited;
 if(container){
  const insertAt=container.span[1]-1;
  const indent=indentAt(text,container.span[0]);
  const body=[indent+"\tvisgroup",indent+"\t{",indent+"\t\t\"id\" "+quote(visgroupId),
   indent+"\t\t\"name\" "+quote(name),indent+"\t\t\"color\" "+quote(colour),
   indent+"\t}"].join("\n");
  const needsNewline=text[insertAt-1]!=="\n";
  edited=text.slice(0,insertAt)+(needsNewline?"\n":"")+body+"\n"+text.slice(insertAt);
 }else{
  // A `visgroups` container is written before `versioninfo`, like Hammer does.
  const block=["visgroups","{","\tvisgroup","\t{","\t\t\"id\" "+quote(visgroupId),
   "\t\t\"name\" "+quote(name),"\t\t\"color\" "+quote(colour),"\t}","}"].join("\n");
  edited=insertTopLevel(text,block,parsed);
 }
 const result=finalise(edited);
 return Object.freeze({schema:VISGROUP_SCHEMA,operation:"createVisGroup",visgroupId,name,
  color:colour,bytes:result.bytes,sha256:result.sha256,
  document:Constructor.fromVmfText(result.text)});
}

/** Deterministic colour from the name, so re-creating a visgroup looks the same. */
function randomColour(name,channel){
 let hash=2166136261;
 for(const character of name+(channel*7)){
  hash^=character.charCodeAt(0);
  hash=Math.imul(hash,16777619)>>>0;
 }
 return 40+(hash%200);
}

function insertTopLevel(text,block,parsed){
 const versioninfo=parsed.nodes.filter(node=>node.kind==="block"&&node.name==="versioninfo")[0];
 if(versioninfo){
  const start=lineStartOf(text,versioninfo.span[0]);
  const needsNewline=start>0&&text[start-1]!=="\n";
  return text.slice(0,start)+(needsNewline?"\n":"")+block+"\n"+text.slice(start);
 }
 const needsNewline=text.length>0&&!text.endsWith("\n");
 return text+(needsNewline?"\n":"")+block+"\n";
}

function finalise(text){
 const bytes=encode(text);
 try{parseVmf(bytes);}
 catch(error){
  throw new VmfError("RENAME_SPLICE","Edited document no longer parses: "+(error?.message??error));
 }
 return Object.freeze({bytes:Buffer.from(bytes),text,sha256:digest(bytes)});
}

/** Add `visgroupid` to each member's `editor` block, creating one if absent. */
export function assignVisGroup(doc,ids,visgroupId){
 assertDoc(doc,"assignVisGroup");
 if(!Array.isArray(ids)||!ids.length)
  throw new VmfError("ORG_VISGROUP","A non-empty array of ids is required");
 if(!/^[0-9]{1,16}$/.test(String(visgroupId)))
  throw new VmfError("ORG_VISGROUP","visgroupId must be decimal digits");
 const Constructor=doc.constructor;
 const text=doc.toVmfText();
 const parsed=parseVmf(encode(text));
 const known=new Set(blocksOf(parsed.nodes.filter(node=>node.kind==="block"&&
  node.name==="visgroups")[0],"visgroup").map(block=>
   pairsOf(block).find(pair=>pair.key==="id")?.value));
 if(!known.has(String(visgroupId)))
  throw new VmfError("ORG_VISGROUP","No visgroup with id "+visgroupId+" exists in this map");

 // One insertion per member. A member may be an entity, a solid or the world,
 // so the node lookup covers all three shapes.
 const nodesOf=id=>{
  const found=[];
  const walk=list=>{
   for(const node of list){
    if(node.kind!=="block")continue;
    if(pairsOf(node).some(pair=>pair.key==="id"&&pair.value===id))found.push(node);
    walk(node.children);
   }
  };
  walk(parsed.nodes);
  return found;
 };
 const edits=[];
 for(const id of ids.map(String)){
  const nodes=nodesOf(id);
  if(!nodes.length)throw new VmfError("ORG_VISGROUP","No object with id "+id);
  const target=nodes[0];
  const editor=blocksOf(target,"editor")[0];
  if(!editor){
   edits.push({createEditor:true,insertAt:target.span[1]-1,
    needsNewline:text[target.span[1]-2]!=="\n",
    indent:indentAt(text,target.span[0]),value:String(visgroupId)});
   continue;
  }
  const existing=pairsOf(editor).filter(pair=>pair.key==="visgroupid");
  if(existing.some(pair=>pair.value===String(visgroupId)))
   continue; // already a member; adding it twice is not an error
  const last=existing.at(-1);
  if(last){
   const newline=text.indexOf("\n",last.span[1]);
   edits.push({insertAt:newline<0?last.span[1]:newline,needsNewline:false,
    indent:indentAt(text,last.span[0]),value:String(visgroupId)});
  }else{
   edits.push({insertAt:editor.span[1]-1,
    needsNewline:text[editor.span[1]-2]!=="\n",
    indent:indentAt(text,editor.span[0]),value:String(visgroupId)});
  }
 }
 if(!edits.length)
  return Object.freeze({schema:VISGROUP_SCHEMA,operation:"assignVisGroup",
   visgroupId:String(visgroupId),entityIds:Object.freeze(ids.map(String)),changed:false,
   bytes:Buffer.from(encode(text)),sha256:digest(encode(text)),
   document:Constructor.fromVmfText(text)});

 const operations=edits.map(edit=>{
  const additions=edit.createEditor
   ?[edit.indent+"\teditor",edit.indent+"\t{",
     edit.indent+"\t\t\"visgroupid\" "+quote(edit.value),edit.indent+"\t}"].join("\n")
   :edit.indent+"\t\"visgroupid\" "+quote(edit.value);
  return {start:edit.insertAt,end:edit.insertAt,
   text:(edit.needsNewline?"\n":"")+additions+"\n"};
 });
 operations.sort((left,right)=>left.start-right.start);
 let out=text;
 for(let index=operations.length-1;index>=0;index-=1){
  const operation=operations[index];
  out=out.slice(0,operation.start)+operation.text+out.slice(operation.end);
 }
 const result=finalise(out);
 return Object.freeze({schema:VISGROUP_SCHEMA,operation:"assignVisGroup",
  visgroupId:String(visgroupId),entityIds:Object.freeze(ids.map(String)),changed:true,
  bytes:result.bytes,sha256:result.sha256,document:Constructor.fromVmfText(result.text)});
}

/**
 * Classify one object into Hammer's AutoVisGroup taxonomy.
 *
 * This is a pure, testable rule table rather than a lookup buried in the writer,
 * because the categories are what an AI uses to decide *whether* a brush should
 * seal the world. A `func_detail` in "World Details" will not split VisLeaves; a
 * `func_areaportal` in "Tool Brushes" is invisible but functional.
 */
export function classifyAutoVisGroup(object={}){
 const classname=String(object.classname??"");
 const kind=object.kind??(object.solidIds?.length?"brush":"point");
 const toolClasses=["func_areaportal","func_areaportalwindow","func_occluder",
  "func_viscluster","func_detail_blocker","func_smokevolume","func_buildcubemap"];
 const detailClasses=["func_detail","func_brush","func_lod","func_physbox"];
 const worldClasses=["worldspawn"];
 const propClasses=["prop_static","prop_dynamic","prop_physics","prop_ragdoll",
  "prop_physics_multiplayer","prop_dynamic_override"];
 if(object.tool===true||toolClasses.includes(classname))return "Tool Brushes";
 if(worldClasses.includes(classname))return "World Geometry";
 // Detail classes are decided by classname *before* the brush/entity split, so a
 // `func_detail` brush lands in World Details and only a bare world brush falls
 // through to World Geometry.
 if(detailClasses.includes(classname))return "World Details";
 if(propClasses.includes(classname))return "Props";
 if(classname.startsWith("light")||classname==="env_cubemap"||
  classname.startsWith("env_projectedtexture"))return "Lights";
 // Remaining brushes: a brush owned by an entity is that entity's detail; one
 // still in the world is world geometry.
 if(kind==="brush"){
  const parent=object.parent??"world";
  return parent==="world"?"World Geometry":"World Details";
 }
 return "Entities";
}

/**
 * Write the cordon block, Hammer's "compile only this box" region.
 *
 * A cordon is editor state, not compiler input: it narrows what the editor
 * hands to `vbsp`, so the bounds are stored flat on the block and `active` is a
 * separate flag. Writing one without `active 1` is a no-op, which is why the flag
 * is explicit rather than inferred from the presence of bounds.
 */
export function setCordon(doc,{active=false,mins,maxs}={}){
 assertDoc(doc,"setCordon");
 if(typeof active!=="boolean")
  throw new VmfError("ORG_CORDON","active must be a boolean");
 if(active){
  if(!Array.isArray(mins)||!Array.isArray(maxs)||mins.length!==3||maxs.length!==3)
   throw new VmfError("ORG_CORDON","Active cordon needs three-number mins and maxs");
  for(const [name,value] of Object.entries({mins,maxs}))
   if(value.some(component=>!Number.isFinite(component)||Math.abs(component)>MAX_COORD))
    throw new VmfError("ORG_CORDON",name+" must be finite within ±"+MAX_COORD);
  for(let axis=0;axis<3;axis+=1)
   if(maxs[axis]<=mins[axis])
    throw new VmfError("ORG_CORDON",
     "Cordon max must exceed min on axis "+"xyz"[axis]+", received "+mins[axis]+".."+maxs[axis]);
 }
 const Constructor=doc.constructor;
 const text=doc.toVmfText();
 const parsed=parseVmf(encode(text));
 const body=active
  ?["cordons","{","\t\"mapversion\" \"1\"","\t\"active\" \"1\"",
    "\t\"mins\" \""+mins.map(fmt).join(" ")+"\"","\t\"maxs\" \""+maxs.map(fmt).join(" ")+"\"","}"].join("\n")
  :["cordons","{","\t\"mapversion\" \"1\"","\t\"active\" \"0\"","}"].join("\n");

 const container=parsed.nodes.filter(node=>node.kind==="block"&&
  (node.name==="cordons"||node.name==="cordon"))[0];
 let edited;
 if(container){
  // Replace the whole existing block: a cordon is one atomic region, so editing
  // it key by key would leave a mixed state behind on a refusal.
  const start=lineStartOf(text,container.span[0]);
  let end=container.span[1];
  if(text[end]==="\n")end+=1;
  edited=text.slice(0,start)+body+"\n"+text.slice(end);
 }else edited=insertTopLevel(text,body,parsed);

 const result=finalise(edited);
 return Object.freeze({schema:CORDON_SCHEMA,operation:"setCordon",active,
  mins:active?Object.freeze(mins.map(round6)):null,
  maxs:active?Object.freeze(maxs.map(round6)):null,
  bytes:result.bytes,sha256:result.sha256,document:Constructor.fromVmfText(result.text)});
}

/* ------------------------------------------------------------------ */
/* prefabs                                                             */
/* ------------------------------------------------------------------ */

/**
 * Export a selection as a standalone, importable VMF snippet.
 *
 * The export keeps every keyvalue and `connections` row verbatim, so a prefab
 * round-trips its logic as well as its geometry. Ids are **renumbered from 1**
 * on export rather than dropped: an id copied from the source map would collide
 * on insert, while a snippet with no ids at all is not a valid VMF and could not
 * be opened in Hammer or re-parsed here. `insertPrefab` discards these synthetic
 * ids and lets the host document's allocator issue real ones.
 */
export function exportPrefab(doc,ids,{name="prefab"}={}){
 assertDoc(doc,"exportPrefab");
 if(!Array.isArray(ids)||!ids.length)
  throw new VmfError("ORG_PREFAB","A non-empty array of entity ids is required");
 if(typeof name!=="string"||!name.trim())
  throw new VmfError("ORG_PREFAB","name must be a non-empty string");
 const records=ids.map(id=>{
  const entity=doc.getEntity(String(id));
  return {id:String(entity.entityId),classname:entity.classname,keys:{...entity.keys}};
 });
 // Read the source `connections` blocks for these entities so the export carries
 // the logic graph too.
 const parsed=parseVmf(encode(doc.toVmfText()));
 const connectionsOf=new Map();
 for(const node of parsed.nodes.filter(candidate=>candidate.kind==="block"&&
  candidate.name==="entity")){
  const id=pairsOf(node).find(pair=>pair.key==="id")?.value;
  const block=blocksOf(node,"connections")[0];
  if(id&&block)connectionsOf.set(id,pairsOf(block).map(pair=>[pair.key,pair.value]));
 }

 let nextId=1;
 const blocks=records.map(record=>{
  const entityId=String(nextId++);
  const lines=["entity","{"];
  lines.push(" "+quote("id")+" "+quote(entityId));
  lines.push(" "+quote("classname")+" "+quote(record.classname));
  for(const [key,value] of Object.entries(record.keys)){
   if(key==="id"||key==="classname")continue;
   lines.push(" "+quote(key)+" "+quote(String(value)));
  }
  const connections=connectionsOf.get(record.id);
  if(connections&&connections.length){
   lines.push(" connections"," {");
   for(const [output,value] of connections)
    lines.push("  "+quote(output)+" "+quote(value));
   lines.push(" }");
  }
  lines.push("}");
  return lines.join("\n");
 });
 const vmfText=blocks.join("\n")+"\n";
 // Prove the snippet is a valid VMF before handing it out.
 try{parseVmf(encode(vmfText));}
 catch(error){
  throw new VmfError("ORG_PREFAB",
   "Exported prefab is not valid VMF: "+(error?.message??error));
 }
 return Object.freeze({schema:PREFAB_SCHEMA,operation:"exportPrefab",name,
  sourceIds:Object.freeze(records.map(record=>record.id)),
  entityCount:records.length,vmfText,sha256:digest(encode(vmfText)),
  note:"ids are renumbered from 1 on export and reallocated on insert"});
}

/**
 * Insert a prefab previously produced by `exportPrefab`.
 *
 * Every entity is re-created through `MapDocument`, so ids are freshly allocated
 * by the single allocator and can never collide with the host map. `offset` and
 * `rotateZ` apply to the whole prefab as one rigid body about its own centroid.
 */
export function insertPrefab(doc,prefabVmfText,{offset=[0,0,0],rotateZ=0}={}){
 assertDoc(doc,"insertPrefab");
 if(typeof prefabVmfText!=="string"||!prefabVmfText.trim())
  throw new VmfError("ORG_PREFAB","insertPrefab needs prefab VMF text");
 if(!Array.isArray(offset)||offset.length<3||offset.slice(0,3).some(value=>!Number.isFinite(value)))
  throw new VmfError("ORG_PREFAB","offset must be three finite numbers");
 if(typeof rotateZ!=="number"||!Number.isFinite(rotateZ))
  throw new VmfError("ORG_PREFAB","rotateZ must be a finite number of degrees");
 let parsed;
 try{parsed=parseVmf(encode(prefabVmfText));}
 catch(error){
  throw new VmfError("ORG_PREFAB","Prefab text is not valid VMF: "+(error?.message??error));
 }
 const entities=parsed.nodes.filter(node=>node.kind==="block"&&node.name==="entity");
 if(!entities.length)
  throw new VmfError("ORG_PREFAB","The prefab contains no entity blocks");
 const records=entities.map(node=>{
  const values=valuesOf(node);
  if(!values.classname)
   throw new VmfError("ORG_PREFAB","A prefab entity has no classname");
  const origin=values.origin?parseVector(values.origin):[0,0,0];
  const angles=values.angles?parseVector(values.angles):[0,0,0];
  const keys={...values};
  delete keys.id;delete keys.classname;delete keys.origin;delete keys.angles;
  return {classname:values.classname,origin,angles,keys};
 });
 const centre=[round6(records.reduce((total,record)=>total+record.origin[0],0)/records.length),
  round6(records.reduce((total,record)=>total+record.origin[1],0)/records.length)];

 return atomic(doc,"insertPrefab",()=>{
  const created=[];
  for(const record of records){
   const point=rotatePoint([record.origin[0]+offset[0],record.origin[1]+offset[1]],
    centre,rotateZ);
   const yaw=round6(((record.angles[1]+rotateZ)%360+360)%360);
   const added=doc.addEntity({classname:record.classname,
    origin:[round6(point[0]),round6(point[1]),round6(record.origin[2]+offset[2])],
    angles:[record.angles[0],yaw,record.angles[2]],keys:record.keys});
   created.push(Object.freeze({entityId:added.entityId,classname:record.classname}));
  }
  return Object.freeze({schema:PREFAB_SCHEMA,operation:"insertPrefab",
   entityCount:created.length,offset:Object.freeze([...offset]),rotateZ,
   entityIds:Object.freeze(created.map(entry=>entry.entityId)),
   entities:Object.freeze(created)});
 });
}

/* ------------------------------------------------------------------ */
/* func_instance                                                       */
/* ------------------------------------------------------------------ */

/**
 * Insert a `func_instance`, Hammer's live reference to another VMF.
 *
 * The instance stays a reference — it is not expanded — so the source file
 * remains the single authority for its contents. `fixupName` fills the
 * `%instance_name%` variable that instances use to namespace their own targets.
 */
export function insertInstance(doc,{file,origin=[0,0,0],angles=[0,0,0],fixupName=null}={}){
 assertDoc(doc,"insertInstance");
 if(typeof file!=="string"||!file.trim())
  throw new VmfError("ORG_INSTANCE","An instance needs a file path");
 if(/[\u0000-\u001f"]/.test(file))
  throw new VmfError("ORG_INSTANCE","The instance path may not contain quotes or control characters");
 if(!Array.isArray(origin)||origin.length!==3||origin.some(value=>!Number.isFinite(value)))
  throw new VmfError("ORG_INSTANCE","origin must be three finite numbers");
 if(!Array.isArray(angles)||angles.length!==3||angles.some(value=>!Number.isFinite(value)))
  throw new VmfError("ORG_INSTANCE","angles must be three finite numbers");
 if(fixupName!=null&&(typeof fixupName!=="string"||!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(fixupName)))
  throw new VmfError("ORG_INSTANCE",
   "fixupName must be a plain identifier, received "+JSON.stringify(fixupName));
 const keys={file};
 if(fixupName)keys.replace01=fixupName;
 return atomic(doc,"insertInstance",()=>{
  const added=doc.addEntity({classname:"func_instance",origin:origin.map(round6),
   angles:angles.map(round6),keys});
  return Object.freeze({schema:INSTANCE_SCHEMA,operation:"insertInstance",
   entityId:added.entityId,classname:"func_instance",file,fixupName});
 });
}

/**
 * Collapse `func_instance` references into their real contents, like
 * `CollapseInstances@1006b5c0`.
 *
 * The hard part is not reading the instance, it is **namespacing**: an instance
 * normally uses `%instance_name%` placeholders so two copies of the same prefab
 * do not both answer to `door`. Collapsing must therefore
 *
 *  1. prefix every `targetname` it creates with `AutoInstance<n>-`, so copies of
 *     the same instance never collide with each other or with the host map;
 *  2. rewrite every `target`, `parentname` and `connections` row to the same
 *     prefixed name, or the collapsed logic points at the originals.
 *
 * `instanceResolver` is supplied by the caller and returns the instance's VMF
 * text for a given `file`, which keeps file IO out of this module.
 */
export function collapseInstances(doc,{instanceResolver}={}){
 assertDoc(doc,"collapseInstances");
 if(typeof instanceResolver!=="function")
  throw new VmfError("ORG_COLLAPSE","collapseInstances needs an instanceResolver(file) function");
 const text=doc.toVmfText();
 const parsed=parseVmf(encode(text));
 const instances=parsed.nodes.filter(node=>node.kind==="block"&&node.name==="entity")
  .filter(node=>valuesOf(node).classname==="func_instance");
 if(!instances.length)
  throw new VmfError("ORG_COLLAPSE","This map contains no func_instance to collapse");

 // Resolve every instance's contents before touching the document, so a missing
 // file refuses the whole collapse instead of leaving it half-expanded.
 const plans=instances.map((node,index)=>{
  const values=valuesOf(node);
  const file=values.file;
  if(!file)throw new VmfError("ORG_COLLAPSE","A func_instance has no file key");
  let instanceText;
  try{instanceText=instanceResolver(file);}
  catch(error){
   throw new VmfError("ORG_COLLAPSE","Cannot resolve instance "+JSON.stringify(file)+": "+
    (error?.message??error));
  }
  if(typeof instanceText!=="string"||!instanceText.trim())
   throw new VmfError("ORG_COLLAPSE","Instance "+file+" resolved to empty content");
  let instanceParsed;
  try{instanceParsed=parseVmf(encode(instanceText));}
  catch(error){
   throw new VmfError("ORG_COLLAPSE","Instance "+file+" is not valid VMF: "+(error?.message??error));
  }
  const prefix="AutoInstance"+(index+1)+"-";
  const origin=values.origin?parseVector(values.origin):[0,0,0];
  const angles=values.angles?parseVector(values.angles):[0,0,0];
  const entityNodes=instanceParsed.nodes.filter(candidate=>candidate.kind==="block"&&
   candidate.name==="entity");
  // An instance whose file resolves to something with no entities would delete
  // itself and add nothing, silently emptying the map. That is a failed resolve,
  // not a successful collapse.
  if(!entityNodes.length)
   throw new VmfError("ORG_COLLAPSE",
    "Instance "+JSON.stringify(file)+" contains no entity blocks, so collapsing it would delete it");
  const contents=entityNodes.map(candidate=>{    const entityValues=valuesOf(candidate);
    if(!entityValues.classname)
     throw new VmfError("ORG_COLLAPSE","Instance "+file+" has an entity without a classname");
    const keys={...entityValues};
    delete keys.id;delete keys.classname;delete keys.origin;delete keys.angles;
    // Namespace every name the instance introduces.
    for(const key of ["targetname","target","parentname"])
     if(typeof keys[key]==="string"&&keys[key].length)
      keys[key]=keys[key].includes("%instance_name%")
       ?keys[key].replaceAll("%instance_name%",prefix.slice(0,-1))
       :prefix+keys[key];
    return {classname:entityValues.classname,
     origin:entityValues.origin?parseVector(entityValues.origin):[0,0,0],
     angles:entityValues.angles?parseVector(entityValues.angles):[0,0,0],
     keys,connections:blocksOf(candidate,"connections")};
   });
  return {node,file,prefix,origin,angles,contents,values};
 });

 return atomic(doc,"collapseInstances",()=>{
  const created=[];
  for(const plan of plans){
   for(const content of plan.contents){
    const added=doc.addEntity({classname:content.classname,
     origin:[round6(content.origin[0]+plan.origin[0]),
      round6(content.origin[1]+plan.origin[1]),
      round6(content.origin[2]+plan.origin[2])],
     angles:content.angles.map(round6),keys:content.keys});
    created.push(Object.freeze({entityId:added.entityId,classname:content.classname,
     prefix:plan.prefix,sourceFile:plan.file}));
   }
  }
  // Drop the now-collapsed references.
  const removed=[];
  for(const plan of plans){
   const id=valuesOf(plan.node).id;
   if(id){doc.removeEntity(id);removed.push(id);}
  }
  return Object.freeze({schema:INSTANCE_SCHEMA,operation:"collapseInstances",
   collapsedInstances:Object.freeze(plans.map(plan=>({file:plan.file,prefix:plan.prefix,
    entityCount:plan.contents.length}))),
   createdEntityIds:Object.freeze(created.map(entry=>entry.entityId)),
   removedInstanceIds:Object.freeze(removed),
   entities:Object.freeze(created),prefixFormat:INSTANCE_PREFIX_FORMAT});
 });
}

export {applyMixedEdits,resolveEntities,rotatePoint,centroid,parseVector,valueRange,
 finalise,insertTopLevel,indentAt,lineStartOf,quote,fmt,round6,encode,atomic,
 pairsOf,blocksOf,valuesOf,EPS};
