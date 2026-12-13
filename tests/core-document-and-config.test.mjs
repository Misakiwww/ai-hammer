/**
 * HB-043 evidence: the document/transaction kernel and multi-game doctor.
 *
 * Every assertion here is on real behaviour of the two modules, not on a mock:
 * the maps are this repository's own fixtures, the doctor cases are built from
 * temporary directories whose failures are deliberately planted (empty FGD,
 * truncated VPK index, missing compiler), and the ID-uniqueness test proves the
 * allocator against Source's own duplicate-face failure (`STR_40012`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {MapDocument,IdAllocator,ID_KINDS,brushBounds,DOCUMENT_SCHEMA,SOURCE_ID_BUDGET} from "../src/core/document.mjs";
import {discoverGameConfig,runDoctor,formatDoctorReport,resolveGameProfile,discoverSteamRoots,
 GAME_ALIASES,DEFAULT_GAME,DOCTOR_SCHEMA,GAME_CONFIG_SCHEMA} from "../src/app/game-config.mjs";
import {inspectConvexBrush} from "../src/scene-geometry.mjs";
import {VmfError,digest,parseVmf} from "../src/vmf-lossless.mjs";

const root=resolve(import.meta.dirname,"..");
const fixturePath=join(root,"fixtures/residential-living.vmf");
const fixtureBytes=readFileSync(fixturePath);
const fixtureText=fixtureBytes.toString("utf8");
const largePath=join(root,"fixtures/complex-modern-house-v3.vmf");
const scratch=mkdtempSync(join(tmpdir(),"hb043-"));
const err=(fn,code)=>assert.throws(fn,error=>error instanceof VmfError&&error.code===code,
 `expected VmfError ${code}`);
const scratchFile=name=>join(scratch,name);

/* A box whose three-point winding matches Source: `cross(b-a, c-a)` points into
 * the brush interior. Written out here rather than imported, so the document's
 * own plane handling is checked against an independent construction. */
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
function box(min,max,{material="DEV/DEV_MEASUREGENERIC01"}={}){
 const [x0,y0,z0]=min,[x1,y1,z1]=max;
 const faces=[
  {normal:[0,0,1],points:[[x0,y0,z0],[x1,y0,z0],[x1,y1,z0]]},
  {normal:[0,0,-1],points:[[x0,y0,z1],[x1,y0,z1],[x1,y1,z1]]},
  {normal:[1,0,0],points:[[x0,y0,z0],[x0,y1,z0],[x0,y1,z1]]},
  {normal:[-1,0,0],points:[[x1,y0,z0],[x1,y1,z0],[x1,y1,z1]]},
  {normal:[0,1,0],points:[[x0,y0,z0],[x1,y0,z0],[x1,y0,z1]]},
  {normal:[0,-1,0],points:[[x0,y1,z0],[x1,y1,z0],[x1,y1,z1]]}];
 return faces.map(face=>{
  let [a,b,c]=face.points;
  if(dot(cross(sub(b,a),sub(c,a)),face.normal)<0)[b,c]=[c,b];
  const format=point=>"("+point.map(value=>Object.is(value,-0)?0:value).join(" ")+")";
  return{plane:format(a)+" "+format(b)+" "+format(c),material};
 });
}

test.after(()=>{try{rmSync(scratch,{recursive:true,force:true});}catch{}});

/* ------------------------------------------------------------------ */
/* document creation, lossless open and save                           */
/* ------------------------------------------------------------------ */

test("create() produces a valid VMF with one world and one versioninfo block",()=>{
 const document_=MapDocument.create({skyname:"sky_day01_01"});
 const info=document_.info();
 assert.equal(info.schema,DOCUMENT_SCHEMA);
 assert.equal(info.brushCount,0);
 assert.equal(info.entityCount,0,"a new map has no entities yet; worldspawn is the world block, not an entity");
 assert.equal(info.skyname,"sky_day01_01");
 assert.equal(info.idMax,"1","only the worldspawn id is spent");
 assert.equal(info.dirty,false);
 assert.deepEqual(info.nodeCounts,{world:1,solid:0,side:0,entity:0,group:0,visgroup:0,camera:0});
 const parsed=parseVmf(Buffer.from(document_.toVmfText()));
 assert.deepEqual(parsed.nodes.filter(node=>node.kind==="block").map(node=>node.name),
  ["world","versioninfo"]);
});

test("create() refuses an out-of-range grid and a malformed skyname",()=>{
 err(()=>MapDocument.create({gridSize:0}),"GRID_SIZE");
 err(()=>MapDocument.create({gridSize:4.5}),"GRID_SIZE");
 err(()=>MapDocument.create({gridSize:4096}),"GRID_SIZE");
 err(()=>MapDocument.create({skyname:'bad"sky'}),"VALUE_INVALID");
});

test("opening a real map is lossless: same bytes, same SHA-256, nothing dirty",()=>{
 const document_=MapDocument.open(fixturePath);
 assert.equal(document_.dirty,false);
 assert.equal(document_.sha256,digest(fixtureBytes));
 assert.equal(document_.sourceSha256,digest(fixtureBytes));
 assert.ok(Buffer.from(document_.toVmfText()).equals(fixtureBytes),
  "an unedited document must reproduce the source byte for byte");
 const written=scratchFile("roundtrip.vmf");
 const saved=document_.save(written);
 assert.equal(saved.sha256,digest(fixtureBytes));
 assert.ok(readFileSync(written).equals(fixtureBytes),"a lossless save is byte-identical on disk");
 assert.equal(document_.dirty,false);
});

test("open() fails closed on a missing file and never creates one",()=>{
 const missing=scratchFile("does-not-exist.vmf");
 err(()=>MapDocument.open(missing),"DOCUMENT_PATH");
 assert.equal(existsSync(missing),false);
 err(()=>MapDocument.open(""),"DOCUMENT_PATH");
});

test("invalid VMF fails closed at every entry point and cannot be saved from",()=>{
 // Unterminated quoted token.
 err(()=>MapDocument.fromVmfText('world { "id" "1" "classname" "worldspawn'),"TOKEN_UNCLOSED");
 // Unbalanced brace.
 err(()=>MapDocument.fromVmfText('world { "id" "1" } }'),"BRACE_MISMATCH");
 // A block-style comment is refused rather than silently stripped.
 err(()=>MapDocument.fromVmfText('/* note */ world { "id" "1" }'),"UNSUPPORTED_COMMENT");
 // Duplicate entity id is refused by the lossless layer.
 err(()=>MapDocument.fromVmfText(
  'world { "id" "1" "classname" "worldspawn" }\n'+
  'entity { "id" "5" "classname" "light" }\n'+
  'entity { "id" "5" "classname" "light" }'),"DUPLICATE_ENTITY_ID");
 // An entity without an id is refused, not repaired.
 err(()=>MapDocument.fromVmfText('world { "id" "1" }\nentity { "classname" "light" }'),"ENTITY_ID");
});

test("fromVmfText() round-trips arbitrary text without reflowing it",()=>{
 const text='world\n{\n "id" "1"\n "classname" "worldspawn"\n}\n';
 const document_=MapDocument.fromVmfText(text);
 assert.equal(document_.toVmfText(),text);
 assert.equal(document_.save(scratchFile("verbatim.vmf")).bytes,Buffer.byteLength(text));
});

/* ------------------------------------------------------------------ */
/* the single ID authority                                             */
/* ------------------------------------------------------------------ */

test("IDs are strictly monotonic and unique across every id-bearing kind",()=>{
 const document_=MapDocument.open(fixturePath);
 const maxBefore=Number(document_.info().idMax);
 const inAllocationOrder=[];
 document_.beginTransaction("allocate");
 for(let index=0;index<6;index+=1){
  const entity=document_.addEntity({classname:"light",origin:[index*64,0,64]});
  inAllocationOrder.push(entity.entityId);
  const brush=document_.addSolid({sides:box([index*64,0,0],[index*64+32,32,32])});
  inAllocationOrder.push(brush.solidId,...brush.sideIds);
 }
 document_.commit();

 const allocated=inAllocationOrder.map(Number);
 assert.equal(new Set(allocated).size,allocated.length,"no repeated id within this edit");
 assert.ok(allocated.every(value=>value>maxBefore),"every id is above the previous maximum");
 assert.deepEqual(allocated,[...allocated].sort((a,b)=>a-b),
  "ids are handed out in strictly increasing order");
 assert.equal(allocated.at(-1)-allocated[0],allocated.length-1,
  "the counter advances by exactly one per allocation, with no gaps and no reuse");

 // The proof that matters: no id anywhere in the document is repeated, and the
 // allocator's own bookkeeping agrees with the file.
 const ids=collectIds(document_.toVmfText());
 assert.equal(new Set(ids).size,ids.length,"no duplicate editor id in the document");
 for(const id of allocated)assert.ok(ids.includes(String(id)),"allocated id "+id+" appears in the text");
});

test("ID kinds are labels on one shared counter, and every kind is tracked",()=>{
 const allocator=new IdAllocator();
 const seen=[];
 for(const kind of ID_KINDS)seen.push([kind,allocator.allocate(kind)]);
 assert.deepEqual(seen.map(([,id])=>id),["1","2","3","4","5","6","7"]);
 assert.deepEqual(seen.map(([kind])=>kind),[...ID_KINDS]);
 for(const [kind,id] of seen)assert.equal(allocator.kindOf(id),kind);
 assert.equal(allocator.usedCount,ID_KINDS.length);
 assert.equal(allocator.usedOfKind("solid"),1);
 err(()=>allocator.allocate("overlay"),"ID_KIND");
});

test("a document with a duplicate id anywhere is refused at open time (STR_40012)",()=>{
 // Two brushes sharing a side id: this is exactly what Hammer reports as
 // STR_40012 Duplicate face ID, and it must never become a live document.
 const duplicated='world\n{\n\t"id" "1"\n\t"classname" "worldspawn"\n'+
  '\tsolid\n\t{\n\t\t"id" "2"\n'+
  box([0,0,0],[64,64,64]).map(side=>
   '\t\tside\n\t\t{\n\t\t\t"id" "3"\n\t\t\t"plane" "'+side.plane+'"\n'+
   '\t\t\t"material" "'+side.material+'"\n\t\t}\n').join("")+
  '\t}\n}\n';
 err(()=>MapDocument.fromVmfText(duplicated),"ID_DUPLICATE");
 // The same brush with distinct ids opens fine, proving the refusal above is
 // about the duplicate and not about the geometry.
 const distinct=duplicated.replace(/("id" "3")/g,()=>'"id" "'+String(nextSide++)+'"');
 const document_=MapDocument.fromVmfText(distinct);
 assert.equal(document_.getSolid("2").sideCount,6);
});
let nextSide=100;

test("the allocator never reuses an id after undo or rollback",()=>{
 const document_=MapDocument.open(fixturePath);
 const maxBefore=Number(document_.info().idMax);
 const first=document_.addEntity({classname:"light"});
 document_.undo();
 const second=document_.addEntity({classname:"light"});
 assert.ok(Number(second.entityId)>Number(first.entityId),
  "a rolled-back id is burned, because Source tools that reuse it create STR_40012");
 document_.beginTransaction("abandoned");
 const third=document_.addEntity({classname:"light"});
 document_.rollback();
 const fourth=document_.addEntity({classname:"light"});
 assert.ok(Number(fourth.entityId)>Number(third.entityId),
  "rollback must not hand the same id back either");
 assert.ok(Number(fourth.entityId)>maxBefore);
});

test("allocateId() and the ID ceiling are enforced, not assumed",()=>{
 const document_=MapDocument.create();
 assert.equal(document_.allocateId("group"),"2");
 assert.equal(document_.allocateId("visgroup"),"3");
 assert.equal(document_.allocateId("camera"),"4");
 err(()=>document_.allocateId("overlay"),"ID_KIND");

 const allocator=new IdAllocator({max:SOURCE_ID_BUDGET-2});
 assert.equal(allocator.allocate("solid"),String(SOURCE_ID_BUDGET-1));
 err(()=>allocator.allocate("solid"),"ID_BUDGET");
});

/* ------------------------------------------------------------------ */
/* scene graph reads                                                   */
/* ------------------------------------------------------------------ */

test("scene reads report real brush bounds, parentage and material roster",()=>{
 const document_=MapDocument.open(fixturePath);
 const info=document_.info();
 assert.ok(info.brushCount>0);
 assert.ok(info.entityCount>0);
 assert.ok(info.materialCount>0);
 assert.deepEqual(info.materials,[...info.materials].sort(),"the material roster is sorted and deduplicated");
 assert.ok(info.bounds,"a map with brushes has an overall bounding box");
 const [width,depth,height]=[0,1,2].map(axis=>info.bounds.max[axis]-info.bounds.min[axis]);
 assert.ok(width>0&&depth>0&&height>0,"the world bounding box has real extent on every axis");

 const first=document_.listSolids()[0];
 assert.equal(first.parent,"world");
 assert.equal(first.classname,"worldspawn");
 assert.equal(first.sideCount,6);
 const solid=document_.getSolid(first.solidId);
 assert.ok(solid.bounds.min.every((value,axis)=>value<=solid.bounds.max[axis]));

 // Bounds are cross-checked against the repository's independent geometry
 // oracle: a disagreement here would mean the document lies about geometry.
 const oracle=inspectConvexBrush(fixtureBytes,{solidId:first.solidId}).bounds;
 assert.deepEqual(solid.bounds.min,oracle.min);
 assert.deepEqual(solid.bounds.max,oracle.max);
});

test("entity filters select by classname, targetname, key match and hasKey",()=>{
 const document_=MapDocument.open(fixturePath);
 const all=document_.listEntities();
 assert.equal(all.length,document_.info().entityCount);
 const starts=document_.listEntities({classname:"info_player_start"});
 assert.ok(starts.length>=1);
 assert.ok(starts.every(entity=>entity.classname==="info_player_start"));
 const named=document_.listEntities({classname:"logic_auto"});
 assert.ok(named.every(entity=>entity.classname==="logic_auto"));
 const byTarget=document_.listEntities({targetname:"res_tonemap_init"});
 assert.ok(byTarget.length<=named.length);
 const withOrigin=document_.listEntities({hasKey:["classname","origin"]});
 assert.ok(withOrigin.length<=all.length);
 assert.ok(document_.listEntities({origin:"0 0 112"}).every(entity=>entity.entityId));
 assert.equal(document_.listEntities(summary=>summary.classname==="worldspawn").length,0,
  "worldspawn is not listed as an editable entity");
 err(()=>document_.listEntities("info_player_start"),"ENTITY_FILTER");
 err(()=>document_.listEntities(7),"ENTITY_FILTER");
});

test("getSolid()/getEntity() refuse unknown and malformed ids",()=>{
 const document_=MapDocument.open(fixturePath);
 err(()=>document_.getSolid("999999"),"SOLID_NOT_FOUND");
 err(()=>document_.getSolid("abc"),"SOLID_ID");
 err(()=>document_.getEntity("999999"),"ENTITY_NOT_FOUND");
 err(()=>document_.getEntity(null),"ENTITY_ID");
});

/* ------------------------------------------------------------------ */
/* transactions                                                        */
/* ------------------------------------------------------------------ */

test("a transaction groups many edits into one undo entry",()=>{
 const document_=MapDocument.open(fixturePath);
 const before=document_.sha256, beforeBrush=document_.info().brushCount;
 document_.beginTransaction("multi-brush");
 document_.addSolid({sides:box([0,0,0],[32,32,32])});
 document_.addSolid({sides:box([64,0,0],[96,32,32])});
 document_.addEntity({classname:"light",origin:[0,0,96]});
 const commit=document_.commit();
 assert.equal(commit.changed,true);
 assert.equal(commit.edits,3);
 assert.equal(document_.info().brushCount,beforeBrush+2);
 assert.equal(document_.undoDepth,1,"three edits collapse into a single history entry");

 const undone=document_.undo();
 assert.deepEqual(undone.label,"multi-brush");
 assert.equal(document_.sha256,before);
 assert.equal(document_.redoDepth,1);
 assert.equal(document_.redo().label,"multi-brush");
 assert.equal(document_.info().brushCount,beforeBrush+2);
});

test("rollback abandons the transaction and leaves no history entry",()=>{
 const document_=MapDocument.open(fixturePath);
 const before=document_.sha256, depth=document_.undoDepth;
 document_.beginTransaction("to-abandon");
 document_.addEntity({classname:"light",origin:[128,0,64]});
 document_.addEntity({classname:"light",origin:[192,0,64]});
 assert.notEqual(document_.sha256,before);
 const rolled=document_.rollback();
 assert.equal(rolled.rolledBack,true);
 assert.equal(rolled.edits,2);
 assert.equal(document_.sha256,before,"rollback restores the exact pre-transaction text");
 assert.equal(document_.undoDepth,depth,"an abandoned transaction is not history");
 assert.equal(document_.transactionLabel,null);
});

test("nested transactions, stray commit/rollback and undo-in-transaction all refuse",()=>{
 const document_=MapDocument.open(fixturePath);
 err(()=>document_.commit(),"TRANSACTION_MISSING");
 err(()=>document_.rollback(),"TRANSACTION_MISSING");
 err(()=>document_.beginTransaction(""),"TRANSACTION_MISSING");
 document_.beginTransaction("open");
 err(()=>document_.beginTransaction("inner"),"TRANSACTION_NESTED");
 err(()=>document_.undo(),"TRANSACTION_ACTIVE");
 err(()=>document_.redo(),"TRANSACTION_ACTIVE");
 document_.commit();
 // commit with no edits is a no-op, not an empty history entry.
 const depth=document_.undoDepth;
 const empty=document_.beginTransaction("empty");
 assert.equal(empty.label,"empty");
 assert.equal(document_.commit().changed,false);
 assert.equal(document_.undoDepth,depth);
});

/* ------------------------------------------------------------------ */
/* undo / redo                                                         */
/* ------------------------------------------------------------------ */

test("multi-step undo and redo walk the full edit history in order",()=>{
 const document_=MapDocument.open(fixturePath);
 const shas=[document_.sha256];
 for(let index=0;index<4;index+=1){
  document_.addEntity({classname:"light",origin:[index*32,0,64]});
  shas.push(document_.sha256);
 }
 assert.equal(document_.undoDepth,4);
 for(let index=3;index>=0;index-=1){
  const undone=document_.undo();
  assert.ok(undone,"undo step "+(4-index)+" must exist");
  assert.equal(document_.sha256,shas[index],"undo returns to the exact earlier state");
 }
 assert.equal(document_.undo(),null,"undo past the beginning is a null result, not an error");
 for(let index=1;index<=4;index+=1){
  const redone=document_.redo();
  assert.ok(redone);
  assert.equal(document_.sha256,shas[index],"redo replays the exact later state");
 }
 assert.equal(document_.redo(),null,"redo past the end is a null result, not an error");
 assert.equal(document_.undoDepth,4);
 assert.equal(document_.redoDepth,0);
});

test("a new edit after undo discards the redo tail",()=>{
 const document_=MapDocument.open(fixturePath);
 document_.addEntity({classname:"light",origin:[0,0,64]});
 document_.addEntity({classname:"light",origin:[64,0,64]});
 document_.undo();
 assert.equal(document_.redoDepth,1);
 document_.addEntity({classname:"info_target",targetname:"after-undo"});
 assert.equal(document_.redoDepth,0,"the abandoned future is dropped");
 assert.equal(document_.redo(),null);
});

test("history is bounded by maxHistory and still returns to the current text",()=>{
 const document_=MapDocument.fromVmfText(fixtureText);
 const bounded=new MapDocument({text:document_.toVmfText(),maxHistory:3});
 for(let index=0;index<6;index+=1)bounded.addEntity({classname:"light",origin:[index*16,0,64]});
 assert.equal(bounded.undoDepth,3,"old history frames are dropped, not accumulated without bound");
 const current=bounded.sha256;
 for(let step=0;step<3;step+=1)assert.ok(bounded.undo());
 assert.equal(bounded.undo(),null);
 assert.equal(bounded.redoDepth,3);
 while(bounded.redo());
 assert.equal(bounded.sha256,current);
});

/* ------------------------------------------------------------------ */
/* checkpoints                                                         */
/* ------------------------------------------------------------------ */

test("checkpoint / restoreCheckpoint returns to a named state and is undoable",()=>{
 const document_=MapDocument.open(fixturePath);
 const pristine=document_.sha256;
 document_.addEntity({classname:"light",origin:[0,0,64]});
 const checkpoint=document_.checkpoint("after-light");
 assert.equal(checkpoint.sha256,document_.sha256);
 assert.deepEqual(document_.checkpointNames,["after-light"]);
 const brushesBefore=document_.info().brushCount;
 document_.addSolid({sides:box([0,0,0],[64,64,64])});
 document_.removeEntity(document_.listEntities({classname:"light"}).at(-1).entityId);
 assert.notEqual(document_.sha256,checkpoint.sha256);

 const restored=document_.restoreCheckpoint("after-light");
 assert.equal(restored.restored,true);
 assert.equal(document_.sha256,checkpoint.sha256,"the checkpoint state is restored exactly");
 assert.equal(document_.info().brushCount,brushesBefore);
 // Restoring is itself an edit: one undo must get back to the pre-restore text.
 assert.equal(document_.undoDepth>0,true);
 document_.undo();
 assert.notEqual(document_.sha256,checkpoint.sha256);
 document_.redo();
 assert.equal(document_.sha256,checkpoint.sha256);

 // Restoring the current state is a no-op, honestly reported.
 assert.equal(document_.restoreCheckpoint("after-light").restored,false);
 assert.equal(document_.sha256!==pristine,true);
});

test("checkpoint edge cases refuse with codes instead of guessing",()=>{
 const document_=MapDocument.open(fixturePath);
 err(()=>document_.checkpoint(""),"CHECKPOINT_NAME");
 err(()=>document_.checkpoint(null),"CHECKPOINT_NAME");
 err(()=>document_.restoreCheckpoint("never-created"),"CHECKPOINT_MISSING");
 document_.checkpoint("kept");
 err(()=>document_.restoreCheckpoint("KEePED"),"CHECKPOINT_MISSING");
 // Re-using a name overwrites it, which is how an AI refreshes a restore point.
 document_.addEntity({classname:"light"});
 const replaced=document_.checkpoint("kept");
 assert.equal(replaced.sha256,document_.sha256);
});

/* ------------------------------------------------------------------ */
/* brush and entity edits                                              */
/* ------------------------------------------------------------------ */

test("addSolid() writes a brush the geometry oracle accepts, with unique side ids",()=>{
 const document_=MapDocument.open(fixturePath);
 const added=document_.addSolid({sides:box([-32,-32,0],[32,32,64])});
 assert.equal(added.parent,"world");
 assert.equal(added.sideIds.length,6);
 assert.equal(new Set(added.sideIds).size,6);
 const solid=document_.getSolid(added.solidId);
 assert.deepEqual(solid.bounds.min,[-32,-32,0]);
 assert.deepEqual(solid.bounds.max,[32,32,64]);
 assert.deepEqual(solid.materials,["DEV/DEV_MEASUREGENERIC01"]);
 const oracle=inspectConvexBrush(Buffer.from(document_.toVmfText()),{solidId:added.solidId});
 assert.deepEqual(oracle.bounds.min,[-32,-32,0]);
 assert.deepEqual(oracle.bounds.max,[32,32,64]);
});

test("addSolid() derives texture axes that are never perpendicular to the face",()=>{
 const document_=MapDocument.create();
 const added=document_.addSolid({sides:box([0,0,0],[64,64,64])});
 const text=document_.toVmfText();
 const parsed=parseVmf(Buffer.from(text));
 const sides=parsed.nodes.find(node=>node.name==="world").children
  .find(node=>node.name==="solid").children.filter(node=>node.name==="side");
 assert.equal(sides.length,6);
 for(const side of sides){
  const values=Object.fromEntries(side.children.filter(entry=>entry.kind==="pair").map(entry=>[entry.key,entry.value]));
  const planePoints=[...values.plane.matchAll(/\(([^)]+)\)/g)].map(match=>match[1].trim().split(/\s+/).map(Number));
  const [a,b,c]=planePoints;
  const normal=cross(sub(b,a),sub(c,a));
  for(const key of ["uaxis","vaxis"]){
   const axis=values[key].match(/\[([^\]]+)\]/)[1].trim().split(/\s+/).slice(0,3).map(Number);
   // STR_40010 is raised when an axis lies along the face normal: its
   // projection into the face plane vanishes. Both axes must be in-plane.
   assert.ok(Math.abs(dot(normal,axis))<1e-6,
    key+" must lie in the face plane, not along its normal: "+JSON.stringify(values[key]));
  }
 }
});

test("addSolid() refuses too few sides, bad planes, bad materials and ghost parents",()=>{
 const document_=MapDocument.open(fixturePath);
 err(()=>document_.addSolid({sides:box([0,0,0],[8,8,8]).slice(0,3)}),"SOLID_SIDES");
 err(()=>document_.addSolid({sides:"nope"}),"SOLID_SIDES");
 err(()=>document_.addSolid({sides:[...box([0,0,0],[8,8,8]).slice(0,5),
  {plane:"(0 0 0) (1 1 1) (2 2 2)",material:"DEV/DEV_MEASUREGENERIC01"}]}),"SOLID_PLANE");
 err(()=>document_.addSolid({sides:box([0,0,0],[8,8,8],{material:'bad"material'})}),"SOLID_MATERIAL");
 err(()=>document_.addSolid({sides:box([0,0,0],[8,8,8]),parent:"999999"}),"ENTITY_NOT_FOUND");
 err(()=>document_.addSolid({sides:box([0,0,0],[8,8,8]),parent:"worldy"}),"ENTITY_NOT_FOUND");
});

test("addSolid() refuses planes that enclose no volume (invalid solid structure)",()=>{
 const document_=MapDocument.open(fixturePath);
 // Six faces all on the same plane: a valid face list, an invalid brush.
 const flat=new Array(6).fill({plane:"(0 0 0) (1 0 0) (1 1 0)",
  material:"DEV/DEV_MEASUREGENERIC01"});
 err(()=>document_.addSolid({sides:flat}),"SOLID_STRUCTURE");
 // A half-open box: the +x face is missing, so the region is unbounded in x.
 const open=box([0,0,0],[64,64,64]).filter(side=>!side.plane.startsWith("(64 "));
 err(()=>document_.addSolid({sides:open}),"SOLID_STRUCTURE");
});

test("a refused edit leaves the document byte-identical and still usable",()=>{
 const document_=MapDocument.open(fixturePath);
 const sha=document_.sha256;
 const before=document_.info();
 const attempts=[
  ()=>document_.addSolid({sides:[{plane:"bad"}]}),
  ()=>document_.addSolid({sides:new Array(6).fill({plane:"(0 0 0) (1 0 0) (1 1 0)"})}),
  ()=>document_.addEntity({classname:"9bad"}),
  ()=>document_.updateEntity("999999",{set:{origin:"0 0 0"}}),
  ()=>document_.removeSolid("999999"),
  ()=>document_.removeEntity("999999")];
 for(const attempt of attempts)assert.throws(attempt);
 assert.equal(document_.sha256,sha,"no refused edit may reach the text");
 assert.equal(document_.info().brushCount,before.brushCount);
 assert.equal(document_.info().entityCount,before.entityCount);
 assert.equal(document_.undoDepth,0,"a refused edit is not history either");
 // And the document still works normally afterwards.
 const added=document_.addSolid({sides:box([0,0,0],[16,16,16])});
 assert.equal(document_.getSolid(added.solidId).sideCount,6);
});

test("brush entities keep their brushes and addSolid can target them",()=>{
 const document_=MapDocument.open(fixturePath);
 const created=document_.addEntity({classname:"func_detail"});
 assert.deepEqual(created.solidIds,[]);
 const added=document_.addSolid({sides:box([0,0,0],[16,16,16]),parent:created.entityId});
 assert.equal(added.parent,created.entityId);
 const entity=document_.getEntity(created.entityId);
 assert.deepEqual(entity.solidIds,[added.solidId]);
 assert.equal(document_.getSolid(added.solidId).classname,"func_detail");
 assert.ok(document_.info().funcDetailBrushCount>=1,"func_detail brushes are counted separately from world brushes");
 assert.equal(document_.info().detailBrushCount,document_.info().funcDetailBrushCount);
});

test("removeSolid() also removes an entity left empty by the deletion",()=>{
 const document_=MapDocument.open(fixturePath);
 const created=document_.addEntity({classname:"func_detail"});
 const added=document_.addSolid({sides:box([0,0,0],[16,16,16]),parent:created.entityId});
 const removed=document_.removeSolid(added.solidId);
 assert.deepEqual(removed.removedEntityIds,[created.entityId],"an empty func_detail is not left behind");
 err(()=>document_.getSolid(added.solidId),"SOLID_NOT_FOUND");
 err(()=>document_.getEntity(created.entityId),"ENTITY_NOT_FOUND");
 err(()=>document_.removeSolid(added.solidId),"SOLID_NOT_FOUND");
});

test("addEntity / updateEntity / removeEntity behave as one contract",()=>{
 const document_=MapDocument.open(fixturePath);
 const created=document_.addEntity({classname:"info_target",targetname:"hb043_target",
  origin:[16,32,48],keys:{Target:"other"}});
 assert.equal(created.classname,"info_target");
 assert.deepEqual(created.keys,{targetname:"hb043_target",origin:"16 32 48",Target:"other"});
 const entity=document_.getEntity(created.entityId);
 assert.equal(entity.origin,"16 32 48");

 const patched=document_.updateEntity(created.entityId,{set:{targetname:"renamed",spawnflags:"2"},
  remove:["Target"]});
 assert.equal(patched.edited,true);
 const after=document_.getEntity(created.entityId);
 assert.equal(after.targetname,"renamed");
 assert.equal(after.keys.spawnflags,"2");
 assert.equal(Object.hasOwn(after.keys,"Target"),false);
 assert.equal(after.origin,"16 32 48","untouched keyvalues survive the patch");

 // Setting the identical value reports `unchanged` and does not touch history.
 const depth=document_.undoDepth;
 const noop=document_.updateEntity(created.entityId,{set:{targetname:"renamed"}});
 assert.equal(noop.edited,false);
 assert.equal(document_.undoDepth,depth);

 const removed=document_.removeEntity(created.entityId);
 assert.equal(removed.classname,"info_target");
 err(()=>document_.getEntity(created.entityId),"ENTITY_NOT_FOUND");
 err(()=>document_.removeEntity(created.entityId),"ENTITY_NOT_FOUND");
});

test("entity edits refuse reserved keys, bad keyvalues and malformed classnames",()=>{
 const document_=MapDocument.open(fixturePath);
 err(()=>document_.addEntity({classname:"light",keys:{id:"9"}}),"ENTITY_KEY");
 err(()=>document_.addEntity({classname:"light",keys:{classname:"light"}}),"ENTITY_KEY");
 err(()=>document_.addEntity({classname:"9bad"}),"ENTITY_CLASSNAME");
 err(()=>document_.addEntity({classname:""}),"ENTITY_CLASSNAME");
 err(()=>document_.addEntity({classname:"light",keys:{"bad key":"x"}}),"ENTITY_KEY");
 err(()=>document_.addEntity({}),"ENTITY_CLASSNAME");
 const created=document_.addEntity({classname:"info_target",targetname:"keep"});
 err(()=>document_.updateEntity(created.entityId,{set:{id:"42"}}),"ENTITY_KEY");
 err(()=>document_.updateEntity(created.entityId,{remove:["classname"]}),"ENTITY_KEY");
 err(()=>document_.updateEntity(created.entityId,{set:{"bad key":"x"}}),"ENTITY_KEY");
 err(()=>document_.updateEntity(created.entityId,{set:{targetname:null}}),"ENTITY_KEY");
 err(()=>document_.updateEntity("999999",{set:{targetname:"x"}}),"ENTITY_NOT_FOUND");
 err(()=>document_.updateEntity(created.entityId,"nope"),"ENTITY_KEY");
});

/* ------------------------------------------------------------------ */
/* autosave and persistence edges                                      */
/* ------------------------------------------------------------------ */

test("autosave writes a numbered snapshot and prunes beyond maxFiles",()=>{
 const directory=join(scratch,"autosave");
 const document_=MapDocument.open(fixturePath);
 const first=document_.autosave(directory,{maxFiles:2});
 assert.ok(existsSync(first.filePath));
 assert.equal(first.revision,0);
 assert.ok(first.filePath.endsWith("residential-living-r000000.vmf"),
  "the snapshot name carries the source name and the revision, received "+first.filePath);
 document_.addEntity({classname:"light"});
 const second=document_.autosave(directory,{maxFiles:2});
 document_.addEntity({classname:"info_target"});
 const third=document_.autosave(directory,{maxFiles:2});
 assert.equal(second.revision,1);
 assert.equal(third.revision,2);
 assert.deepEqual([first.filePath,second.filePath,third.filePath].map(file=>existsSync(file)),
  [false,true,true],"only the newest maxFiles snapshots survive");
 assert.equal(third.kept.length,2);
 assert.equal(third.pruned.length,1);
 assert.equal(existsSync(first.filePath),false,"the oldest snapshot beyond maxFiles is removed");
 const kept=MapDocument.open(third.filePath);
 assert.equal(kept.sha256,document_.sha256,"an autosave is a loadable document, not a dump");
 err(()=>document_.autosave(""),"DOCUMENT_PATH");
 err(()=>document_.autosave(directory,{maxFiles:0}),"DOCUMENT_PATH");
});

test("save() reports what it wrote and clears the dirty flag",()=>{
 const document_=MapDocument.open(fixturePath);
 document_.addEntity({classname:"light",origin:[0,0,64]});
 assert.equal(document_.dirty,true);
 const target=scratchFile("saved.vmf");
 const saved=document_.save(target);
 assert.equal(saved.filePath,resolve(target));
 assert.equal(saved.sha256,document_.sha256);
 assert.equal(saved.changed,true);
 assert.equal(document_.dirty,false);
 assert.equal(existsSync(target+".ai-hammer-tmp"),false,"the atomic temporary file does not survive");
 err(()=>document_.save(""),"DOCUMENT_PATH");
});

test("save() refuses a path it cannot write instead of throwing a raw fs error",()=>{
 const document_=MapDocument.open(fixturePath);
 err(()=>document_.save(join(scratch,"no-such-directory","nested","out.vmf")),"DOCUMENT_SAVE");
});

/* ------------------------------------------------------------------ */
/* board-level helpers                                                 */
/* ------------------------------------------------------------------ */

test("brushBounds() returns real convex vertices and null for degenerate input",()=>{
 assert.equal(brushBounds([]),null);
 assert.equal(brushBounds(null),null);
 assert.equal(brushBounds([{normal:[0,0,1],d:0},{normal:[0,0,1],d:1},{normal:[0,0,1],d:2}]),
  null,"parallel planes enclose no volume");
 // Four planes leave an unbounded prism in y: no vertex exists, so no box.
 assert.equal(brushBounds([{normal:[0,0,1],d:0},{normal:[0,0,-1],d:-64},
  {normal:[1,0,0],d:0},{normal:[-1,0,0],d:-32}]),null,
  "an unbounded prism must not be reported as a bounding box");
 const bounds=brushBounds([{normal:[0,0,1],d:0},{normal:[0,0,-1],d:-64},
  {normal:[1,0,0],d:0},{normal:[-1,0,0],d:-32},
  {normal:[0,1,0],d:0},{normal:[0,-1,0],d:-128}]);
 assert.deepEqual(bounds.min,[0,0,0]);
 assert.deepEqual(bounds.max,[32,128,64]);
 // The same helper must agree with the fixture's own brush 2.
 const document_=MapDocument.open(fixturePath);
 const parsed=parseVmf(fixtureBytes);
 const sides=parsed.nodes.find(node=>node.name==="world").children
  .find(node=>node.name==="solid").children.filter(node=>node.name==="side");
 const planes=sides.map(side=>{
  const value=side.children.find(entry=>entry.kind==="pair"&&entry.key==="plane").value;
  const points=[...value.matchAll(/\(([^)]+)\)/g)].map(match=>match[1].trim().split(/\s+/).map(Number));
  const [a,b,c]=points;
  const raw=cross(sub(b,a),sub(c,a));
  const length=Math.hypot(...raw);
  const normal=raw.map(component=>component/length);
  return{normal,d:dot(normal,a)};
 });
 assert.deepEqual(brushBounds(planes),document_.getSolid("2").bounds);
});

function collectIds(text){
 const parsed=parseVmf(Buffer.from(text));
 const ids=[];
 const walk=nodes=>{
  for(const node of nodes){
   if(node.kind!=="block")continue;
   const idPair=node.children.find(child=>child.kind==="pair"&&child.key==="id");
   if(idPair)ids.push(idPair.value);
   walk(node.children);
  }
 };
 walk(parsed.nodes);
 return ids;
}

/* ------------------------------------------------------------------ */
/* game discovery                                                      */
/* ------------------------------------------------------------------ */

test("game aliases resolve onto the measured toolchain profiles",()=>{
 assert.equal(resolveGameProfile("gmod").id,"garrys-mod");
 assert.equal(resolveGameProfile("GMod").id,"garrys-mod");
 assert.equal(resolveGameProfile("css").id,"counter-strike-source");
 assert.equal(resolveGameProfile("hl2").id,"half-life-2");
 assert.equal(resolveGameProfile().id,DEFAULT_GAME);
 for(const [alias,profile] of Object.entries(GAME_ALIASES))
  assert.equal(resolveGameProfile(alias).id,profile,"alias "+alias+" must resolve");
 err(()=>resolveGameProfile("quake"),"GAME_PROFILE");
 err(()=>resolveGameProfile(""),"GAME_PROFILE");
});

test("discoverGameConfig resolves a complete, honest path set for a real game",()=>{
 const config=discoverGameConfig({game:"gmod"});
 assert.equal(config.schema,GAME_CONFIG_SCHEMA);
 assert.equal(config.profile,"garrys-mod");
 assert.equal(config.gameFolder,"garrysmod");
 assert.ok(config.paths.appRoot,"appRoot must be resolved");
 assert.ok(config.sources.appRoot,"every resolved path records how it was chosen");
 assert.ok(["discovered","override","unspecified"].includes(config.sources.appRoot));
 assert.equal(config.executables.length,3);
 assert.deepEqual(config.executables.map(entry=>entry.stage),["vbsp","vvis","vrad"]);
 for(const key of ["appRoot","gameDirectory","compilerDirectory","fgd","vpkIndex","chrome"])
  assert.equal(Object.hasOwn(config.paths,key),true,"config.paths."+key+" must exist");
 assert.equal(config.paths.bin,config.paths.compilerDirectory);
 assert.equal(Object.isFrozen(config),true);
});

test("overrides win, are reported as overrides and replace the discovered path",()=>{
 const directory=join(scratch,"fake-game");
 mkdirSync(directory,{recursive:true});
 writeFileSync(join(directory,"fake.fgd"),"@PointClass light\n");
 writeFileSync(join(directory,"fake_dir.vpk"),Buffer.concat([
  Buffer.from([0x34,0x12,0xaa,0x55]),Buffer.alloc(24)]));
 const config=discoverGameConfig({game:"css",overrides:{
  appRoot:directory,gameDirectory:directory,compilerDirectory:directory,
  fgd:join(directory,"fake.fgd"),vpkIndex:join(directory,"fake_dir.vpk")}});
 assert.equal(config.sources.appRoot,"override");
 assert.equal(config.sources.gameDirectory,"override");
 assert.equal(config.sources.compilerDirectory,"override");
 assert.equal(config.sources.fgd,"override");
 assert.equal(config.sources.vpkIndex,"override");
 assert.equal(config.paths.appRoot,resolve(directory));
 assert.equal(config.paths.fgd,resolve(join(directory,"fake.fgd")));
 err(()=>discoverGameConfig({game:"css",overrides:{fgd:42}}),"GAME_OVERRIDES");
 err(()=>discoverGameConfig({game:"css",overrides:[]}),"GAME_OVERRIDES");
});

test("discoverSteamRoots reports only directories that exist",()=>{
 const roots=discoverSteamRoots({env:{}});
 assert.equal(Object.isFrozen(roots.steamRoots),true);
 for(const root of roots.steamRoots)assert.ok(existsSync(root),"reported root must exist");
 for(const common of roots.commonDirectories)assert.ok(common.endsWith("common"));
});

/* ------------------------------------------------------------------ */
/* doctor                                                              */
/* ------------------------------------------------------------------ */

test("runDoctor reports READY on a fully provisioned game and names every check",()=>{
 const directory=join(scratch,"ready-game");
 const game=join(directory,"garrysmod");
 mkdirSync(game,{recursive:true});
 writeFileSync(join(game,"gameinfo.txt"),"\"GameInfo\"\n{\n}\n");
 writeFileSync(join(game,"garrysmod_dir.vpk"),Buffer.concat([
  Buffer.from([0x34,0x12,0xaa,0x55]),Buffer.from([2,0,0,0]),Buffer.alloc(24)]));
 const bin=join(directory,"bin");
 mkdirSync(bin,{recursive:true});
 for(const stage of ["vbsp","vvis","vrad"])writeFileSync(join(bin,stage+".exe"),"stub");
 writeFileSync(join(bin,"garrysmod.fgd"),"@PointClass info_player_start : PointClass\n");
 const chrome=join(directory,"chrome.exe");
 writeFileSync(chrome,"stub");

 const config=discoverGameConfig({game:"gmod",overrides:{appRoot:directory,
  compilerDirectory:bin,gameDirectory:game,fgd:join(bin,"garrysmod.fgd"),
  vpkIndex:join(game,"garrysmod_dir.vpk"),chrome}});
 const report=runDoctor(config);
 assert.equal(report.schema,DOCTOR_SCHEMA);
 assert.equal(report.status,"READY");
 assert.equal(report.ok,true);
 assert.equal(report.ready,true);
 assert.deepEqual(report.blockers,[]);
 assert.deepEqual(report.degradations,[]);
 const ids=report.checks.map(entry=>entry.id);
 for(const id of ["profile","app-directory","game-folder","gameinfo","compiler-directory",
  "vbsp","vvis","vrad","fgd","vpk-index","chrome"])
  assert.ok(ids.includes(id),"doctor must check "+id);
 assert.ok(report.checks.every(entry=>typeof entry.ok==="boolean"));
 assert.ok(report.checks.every(entry=>entry.ok===true||typeof entry.remediation==="string"),
  "a failing check must always carry a remediation");
 assert.match(formatDoctorReport(report),/READY/);
});

test("runDoctor reports DEGRADED when only partial capabilities are missing",()=>{
 const directory=join(scratch,"degraded-game");
 const game=join(directory,"garrysmod");
 mkdirSync(game,{recursive:true});
 writeFileSync(join(game,"gameinfo.txt"),"GameInfo{}");
 writeFileSync(join(game,"garrysmod_dir.vpk"),Buffer.concat([
  Buffer.from([0x34,0x12,0xaa,0x55]),Buffer.from([2,0,0,0]),Buffer.alloc(24)]));
 const bin=join(directory,"bin");
 mkdirSync(bin,{recursive:true});
 writeFileSync(join(bin,"vbsp.exe"),"stub");
 // vvis/vrad and Chrome are absent on purpose.
 writeFileSync(join(bin,"garrysmod.fgd"),"@PointClass light\n");
 const config=discoverGameConfig({game:"gmod",overrides:{appRoot:directory,
  compilerDirectory:bin,gameDirectory:game,fgd:join(bin,"garrysmod.fgd"),
  vpkIndex:join(game,"garrysmod_dir.vpk"),chrome:join(directory,"absent-chrome.exe")}});
 const report=runDoctor(config);
 assert.equal(report.status,"DEGRADED");
 assert.equal(report.ok,true,"a degraded install can still open, edit and save maps");
 assert.equal(report.ready,false);
 assert.deepEqual(report.blockers,[]);
 assert.deepEqual([...report.degradations].sort(),["chrome","vrad","vvis"]);
 for(const id of report.degradations){
  const entry=report.checks.find(candidate=>candidate.id===id);
  assert.equal(entry.severity,"degrade");
  assert.ok(entry.remediation.length>0);
 }
});

test("runDoctor reports BLOCKED and explains missing paths instead of throwing",()=>{
 const directory=join(scratch,"blocked-game");
 mkdirSync(directory,{recursive:true});
 const config=discoverGameConfig({game:"gmod",overrides:{appRoot:directory,
  compilerDirectory:directory,gameDirectory:directory,
  fgd:join(directory,"missing.fgd"),vpkIndex:join(directory,"missing_dir.vpk"),
  chrome:join(directory,"missing-chrome.exe")}});
 const report=runDoctor(config);
 assert.equal(report.status,"BLOCKED");
 assert.equal(report.ok,false);
 assert.ok(report.blockers.includes("gameinfo"));
 assert.ok(report.blockers.includes("fgd"));
 assert.ok(report.blockers.includes("vpk-index"));
 for(const id of report.blockers){
  const entry=report.checks.find(candidate=>candidate.id===id);
  assert.equal(entry.ok,false);
  assert.ok(entry.detail.length>0,"a blocker must say what it measured");
  assert.ok(entry.remediation.length>0,"a blocker must say how to fix it");
 }
 assert.ok(report.degradations.includes("vbsp"));
 assert.equal(report.summary.blockers,report.blockers.length);
 assert.equal(report.summary.total,report.checks.length);
 assert.match(formatDoctorReport(report),/BLOCKED/);
});

test("runDoctor turns a corrupt dependency into a specific, non-throwing diagnosis",()=>{
 const directory=join(scratch,"corrupt-game");
 const game=join(directory,"garrysmod");
 mkdirSync(game,{recursive:true});
 writeFileSync(join(game,"gameinfo.txt"),"GameInfo{}");
 const bin=join(directory,"bin");
 mkdirSync(bin,{recursive:true});
 for(const stage of ["vbsp","vvis","vrad"])writeFileSync(join(bin,stage+".exe"),"stub");
 // An FGD that exists but declares no class, and a VPK index with a wrong magic.
 writeFileSync(join(bin,"garrysmod.fgd"),"// this file has no @sections at all\n");
 const brokenVpk=join(game,"garrysmod_dir.vpk");
 writeFileSync(brokenVpk,Buffer.from("NOTAVPKHEADER-AT-ALL","ascii"));
 const chrome=join(directory,"chrome.exe");
 writeFileSync(chrome,"stub");
 const config=discoverGameConfig({game:"gmod",overrides:{appRoot:directory,
  compilerDirectory:bin,gameDirectory:game,fgd:join(bin,"garrysmod.fgd"),
  vpkIndex:brokenVpk,chrome}});
 const report=runDoctor(config);
 const fgd=report.checks.find(entry=>entry.id==="fgd");
 const vpk=report.checks.find(entry=>entry.id==="vpk-index");
 assert.equal(fgd.ok,false);
 assert.match(fgd.detail,/no @ section/i);
 assert.match(vpk.ok===false?vpk.detail:"",/signature/i);
 assert.equal(report.status,"BLOCKED");

 // A truncated index is a *different* failure from a wrong signature.
 writeFileSync(brokenVpk,Buffer.from([0x34,0x12,0xaa,0x55,2,0,0,0]));
 const truncated=runDoctor(discoverGameConfig({game:"gmod",overrides:{appRoot:directory,
  compilerDirectory:bin,gameDirectory:game,fgd:join(bin,"garrysmod.fgd"),
  vpkIndex:brokenVpk,chrome}})).checks.find(entry=>entry.id==="vpk-index");
 assert.equal(truncated.ok,false);
 assert.match(truncated.detail,/shorter than minimum header|header requires/i,
  "a short index must be reported as truncated, received: "+truncated.detail);
});

test("runDoctor never throws, even for nonsense input",()=>{
 for(const value of [null,undefined,"config",42,[],{profile:"nope"},{}]){
  const report=runDoctor(value);
  assert.equal(report.schema,DOCTOR_SCHEMA);
  assert.ok(["READY","DEGRADED","BLOCKED"].includes(report.status));
  assert.equal(Array.isArray(report.checks),true);
  assert.ok(report.checks.length>=1);
  assert.equal(report.ok,report.status!=="BLOCKED");
 }
 const unknown=runDoctor({profile:"nope",appRoot:scratch});
 assert.equal(unknown.status,"BLOCKED");
 assert.equal(unknown.checks.find(entry=>entry.id==="profile").ok,false);
});

test("discoverGameConfig and runDoctor describe an absent game without failing",()=>{
 const config=discoverGameConfig({game:"hl2",overrides:{
  appRoot:join(scratch,"not-installed-at-all")}});
 const report=runDoctor(config);
 assert.equal(report.profile,"half-life-2");
 assert.equal(report.status,"BLOCKED");
 assert.ok(report.blockers.includes("app-directory"));
 assert.ok(report.blockers.includes("game-folder"));
 assert.equal(report.checks.every(entry=>typeof entry.remediation==="string"||entry.ok),true);
});
