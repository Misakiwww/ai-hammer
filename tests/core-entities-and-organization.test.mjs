/**
 * HB-045 evidence: the entity semantics engine and the organization engine.
 *
 * The two claims that decide whether this module is trustworthy are checked
 * geometrically rather than by re-asserting my own arithmetic:
 *
 *  - `placePropSemantic` is verified by rotating the model's own local front
 *    vector through the yaw it returns and requiring the result to point where
 *    the caller asked. That is the same computation Source performs, so a sign
 *    error in any of the four front axes fails here.
 *  - `renameTarget` is verified by re-parsing the edited document and checking
 *    that no stale reference survives anywhere — in a keyvalue or in a
 *    `connections` row.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {MapDocument} from "../src/core/document.mjs";
import {
 placeEntity,renameTarget,placePropSemantic,yawForFrontAxis,rotatedAabb,
 connectEntities,queryConnectionGraph,createPathChain,sprinkleEntities,
 createLightingRig,parseConnectionValue,listEntityRecords,FRONT_AXES,
 ENTITY_SCHEMA,PROP_PLACEMENT_SEMANTIC_SCHEMA,CONNECTION_GRAPH_SCHEMA,
 PATH_CHAIN_SCHEMA,SPRINKLE_SCHEMA,LIGHT_RIG_SCHEMA
} from "../src/core/entities.mjs";
import {
 transformObjects,alignObjects,flipObjects,snapToGrid,pasteSpecial,
 createGroup,ungroup,createVisGroup,assignVisGroup,classifyAutoVisGroup,setCordon,
 exportPrefab,insertPrefab,insertInstance,collapseInstances,
 AUTO_VISGROUP_CATEGORIES,ORGANIZATION_SCHEMA,ARRAY_SCHEMA,GROUP_SCHEMA,VISGROUP_SCHEMA,
 CORDON_SCHEMA,PREFAB_SCHEMA,INSTANCE_SCHEMA
} from "../src/core/organization.mjs";
import {VmfError,parseVmf,digest} from "../src/vmf-lossless.mjs";

const root=resolve(import.meta.dirname,"..");
const fixtureBytes=readFileSync(join(root,"fixtures/residential-living.vmf"));
const err=(fn,code)=>assert.throws(fn,error=>error instanceof VmfError&&error.code===code,
 "expected VmfError "+code);

/** Rotate a local direction through a yaw, exactly as Source does. */
function worldFront(frontAxis,yaw){
 const local={"+x":[1,0],"-x":[-1,0],"+y":[0,1],"-y":[0,-1]}[frontAxis];
 const radians=yaw*Math.PI/180,cos=Math.cos(radians),sin=Math.sin(radians);
 return [local[0]*cos-local[1]*sin,local[0]*sin+local[1]*cos];
}
const near=(a,b,tolerance=1e-6)=>Math.abs(a-b)<=tolerance;

const entityRecords=doc=>listEntityRecords(parseVmf(Buffer.from(doc.toVmfText())));

/* ------------------------------------------------------------------ */
/* entity placement                                                    */
/* ------------------------------------------------------------------ */

test("placeEntity writes origin, angles and keyvalues and reports the id",()=>{
 const document_=MapDocument.create();
 const created=placeEntity(document_,{classname:"info_player_start",origin:[16,-32,64],
  angles:[0,90,0],keyvalues:{targetname:"start_a"}});
 assert.equal(created.schema,ENTITY_SCHEMA);
 assert.equal(created.classname,"info_player_start");
 const stored=document_.getEntity(created.entityId);
 assert.equal(stored.classname,"info_player_start");
 assert.equal(stored.origin,"16 -32 64");
 assert.equal(stored.angles,"0 90 0");
 assert.equal(stored.targetname,"start_a");
});

test("placeEntity refuses reserved keys, bad classnames and out-of-range origins",()=>{
 const document_=MapDocument.create();
 err(()=>placeEntity(document_,{classname:"light",origin:[0,0,0],keyvalues:{id:"9"}}),"ENTITY_KEY");
 err(()=>placeEntity(document_,{classname:"light",origin:[0,0,0],keyvalues:{origin:"0 0 0"}}),
  "ENTITY_KEY");
 err(()=>placeEntity(document_,{classname:"9bad",origin:[0,0,0]}),"ENTITY_CLASSNAME");
 err(()=>placeEntity(document_,{classname:"light",origin:[0,0]}),"ENTITY_ORIGIN");
 err(()=>placeEntity(document_,{classname:"light",origin:[0,0,99999]}),"ENTITY_ORIGIN");
 err(()=>placeEntity(document_,{classname:"light",origin:[0,0,0],angles:[0,999,0]}),
  "ENTITY_ANGLES");
 err(()=>placeEntity(document_,{classname:"light",origin:[0,0,0],keyvalues:[]}),"ENTITY_KEY");
 // A refused placement leaves no entity behind.
 assert.equal(document_.info().entityCount,0);
});

/* ------------------------------------------------------------------ */
/* rename cascade                                                      */
/* ------------------------------------------------------------------ */

test("renameTarget rewrites targetname, target, parentname and connections together",()=>{
 const document_=MapDocument.create();
 const door=placeEntity(document_,{classname:"prop_door_rotating",origin:[0,0,0],
  keyvalues:{targetname:"door_a"}});
 const button=placeEntity(document_,{classname:"func_button",origin:[32,0,0],
  keyvalues:{targetname:"btn_a"}});
 const child=placeEntity(document_,{classname:"prop_dynamic",origin:[0,32,0],
  keyvalues:{parentname:"door_a"}});
 // One connection points at the door, one at the button.
 let rewire=connectEntities(document_,{fromId:button.entityId,output:"OnPressed",
  target:"door_a",input:"Open"});
 rewire=connectEntities(rewire.document,{fromId:child.entityId,output:"OnHitByPlayer",
  target:"btn_a",input:"Press"});
 const connected=rewire.document;

 const renamed=renameTarget(connected,"door_a","door_b");
 assert.equal(renamed.schema,ENTITY_SCHEMA);
 assert.equal(renamed.changes.targetnames,1,"the entity's own targetname is renamed");
 assert.equal(renamed.changes.targetKeys,1,"parentname follows the rename");
 assert.equal(renamed.changes.connections,1,"the connection row follows the rename");

 const text=renamed.document.toVmfText();
 assert.equal(text.includes("door_a"),false,"no stale reference may survive");
 assert.ok(text.includes("door_b"));
 // The parentname really moved to the new name.
 assert.equal(renamed.document.getEntity(child.entityId).keys.parentname,
  "door_b");
 // And the connection row now names the new target.
 const rows=listEntityRecords(parseVmf(Buffer.from(text)))
  .find(record=>record.id===button.entityId).connections;
 assert.equal(rows.length,1);
 assert.equal(rows[0].target,"door_b");
});

test("renameTarget leaves the caller's document untouched, so a refusal is safe",()=>{
 const document_=MapDocument.create();
 placeEntity(document_,{classname:"light",origin:[0,0,0],keyvalues:{targetname:"lamp"}});
 const before=document_.toVmfText();
 const renamed=renameTarget(document_,"lamp","lamp2");
 assert.equal(document_.toVmfText(),before,"renameTarget must not mutate the source document");
 assert.notEqual(renamed.document.toVmfText(),before);
 // A refused rename changes nothing at all.
 err(()=>renameTarget(document_,"nonexistent","x"),"ENTITY_NAME");
 assert.equal(document_.toVmfText(),before);
});

test("renameTarget refuses a name collision and malformed names",()=>{
 const document_=MapDocument.create();
 placeEntity(document_,{classname:"light",origin:[0,0,0],keyvalues:{targetname:"a"}});
 placeEntity(document_,{classname:"light",origin:[0,0,0],keyvalues:{targetname:"b"}});
 err(()=>renameTarget(document_,"a","b"),"RENAME_CONFLICT");
 err(()=>renameTarget(document_,"a","a"),"ENTITY_NAME");
 err(()=>renameTarget(document_,"a",""),"ENTITY_NAME");
 err(()=>renameTarget(document_,"","x"),"ENTITY_NAME");
 err(()=>renameTarget(document_,"a",'bad"name'),"ENTITY_NAME");
 err(()=>renameTarget(document_,"a","has,comma"),"ENTITY_NAME");
});

/* ------------------------------------------------------------------ */
/* semantic prop placement                                             */
/* ------------------------------------------------------------------ */

test("every front axis solves the yaw that points the model where asked",()=>{
 // The whole class of 90/180 mistakes: rotate the model's own local front
 // through the returned yaw and require it to land on the requested direction.
 for(const frontAxis of FRONT_AXES){
  for(const [dx,dy,label] of [[1,0,"+x"],[0,1,"+y"],[-1,0,"-x"],[0,-1,"-y"]]){
   const yaw=yawForFrontAxis(frontAxis,dx,dy);
   const front=worldFront(frontAxis,yaw);
   assert.ok(near(front[0],dx,1e-6)&&near(front[1],dy,1e-6),
    "front "+frontAxis+" should face "+label+" at yaw "+yaw+
    ", but its world front is "+JSON.stringify(front));
   assert.ok(yaw>=0&&yaw<360,"yaw must normalise to [0,360), got "+yaw);
  }
 }
});

test("a +y-front prop backed against the west wall faces into the room",()=>{
 const document_=MapDocument.create();
 const placed=placePropSemantic(document_,{model:"models/props/sofa.mdl",
  modelInfo:{hullMin:[-20,-24,0],hullMax:[20,24,36],frontAxis:"+y"},
  supportZ:0,position:[-200,0],backAgainst:{axis:"x",coord:-256,side:"min"}});
 assert.equal(placed.schema,PROP_PLACEMENT_SEMANTIC_SCHEMA);
 const front=worldFront("+y",placed.yaw);
 assert.ok(near(front[0],1,1e-6)&&near(front[1],0,1e-6),
  "against the west wall the prop must face +x, got "+JSON.stringify(front));
 assert.equal(placed.classname,"prop_static","a staticProp hull defaults to prop_static");
});

test("backAgainst derives the centre from the hull depth, not from the wall plane",()=>{
 const document_=MapDocument.create();
 // A 48-deep hull against x=0: its centre must sit at 24 + wallGap, so the back
 // face touches the wall rather than the centre landing on it.
 const placed=placePropSemantic(document_,{model:"m.mdl",
  modelInfo:{hullMin:[-24,-24,0],hullMax:[24,24,32],frontAxis:"+x"},
  supportZ:0,backAgainst:{axis:"x",coord:0,side:"min"},wallGap:2});
 assert.equal(placed.origin[0],26,"centre must be half-depth plus gap from the wall");
 assert.ok(placed.aabb.min[0]>=2-EPS_OF_TEST,
  "the back face must not cross the wall plane");
});
const EPS_OF_TEST=1e-6;

test("supportZ seats the hull's own floor, including a hull that starts below zero",()=>{
 const document_=MapDocument.create();
 const placed=placePropSemantic(document_,{model:"m.mdl",
  modelInfo:{hullMin:[-8,-8,-6],hullMax:[8,8,30],frontAxis:"+x"},
  supportZ:64,position:[0,0],faceDir:[1,0]});
 assert.equal(placed.origin[2],70,"origin.z = supportZ - hullMin.z");
 assert.equal(placed.aabb.min[2],64,"the hull floor must land exactly on supportZ");
});

test("faceTarget orients toward a point rather than a direction",()=>{
 const document_=MapDocument.create();
 const placed=placePropSemantic(document_,{model:"m.mdl",
  modelInfo:{hullMin:[-8,-8,0],hullMax:[8,8,16],frontAxis:"+x"},
  supportZ:0,position:[0,0],faceTarget:[100,100]});
 const front=worldFront("+x",placed.yaw);
 const length=Math.hypot(front[0]-1/Math.SQRT2,front[1]-1/Math.SQRT2);
 assert.ok(length<1e-6,"the prop must face the diagonal, got "+JSON.stringify(front));
});

test("an overlapping prop is refused with the numbers and a suggestion",()=>{
 const document_=MapDocument.create();
 const before=document_.info().entityCount;
 err(()=>placePropSemantic(document_,{model:"m.mdl",
  modelInfo:{hullMin:[-10,-10,0],hullMax:[10,10,40],frontAxis:"+x"},
  supportZ:0,position:[0,0],faceDir:[1,0],
  avoidAabbs:[{id:"table",min:[-12,-12,0],max:[12,12,40]}]}),"PROP_OVERLAP");
 assert.equal(document_.info().entityCount,before,"a refused placement adds no entity");
 // The message has to be actionable, not just a code.
 assert.throws(()=>placePropSemantic(MapDocument.create(),{model:"m.mdl",
  modelInfo:{hullMin:[-10,-10,0],hullMax:[10,10,40],frontAxis:"+x"},
  supportZ:0,position:[0,0],faceDir:[1,0],
  avoidAabbs:[{id:"table",min:[-12,-12,0],max:[12,12,40]}]}),
 error=>/suggestion/.test(error.message));
});

test("a prop outside its room is refused and names the axis",()=>{
 err(()=>placePropSemantic(MapDocument.create(),{model:"m.mdl",
  modelInfo:{hullMin:[-10,-10,0],hullMax:[10,10,30],frontAxis:"+x"},
  supportZ:0,position:[500,0],faceDir:[1,0],
  roomBounds:{min:[-100,-100,0],max:[100,100,100]}}),"PROP_ROOM");
});

test("placePropSemantic refuses contradictory facing requests and bad hulls",()=>{
 const modelInfo={hullMin:[-8,-8,0],hullMax:[8,8,16],frontAxis:"+x"};
 err(()=>placePropSemantic(MapDocument.create(),{model:"m.mdl",modelInfo,
  supportZ:0,position:[0,0],faceDir:[1,0],faceTarget:[10,10]}),"PROP_TARGET");
 err(()=>placePropSemantic(MapDocument.create(),{model:"m.mdl",modelInfo,
  supportZ:0,position:[0,0],backAgainst:{axis:"x",coord:0,side:"min"},
  faceDir:[1,0]}),"PROP_TARGET");
 err(()=>placePropSemantic(MapDocument.create(),{model:"m.mdl",modelInfo,
  supportZ:0,faceDir:[1,0]}),"PROP_TARGET");
 err(()=>placePropSemantic(MapDocument.create(),{model:"",modelInfo,
  supportZ:0,position:[0,0]}),"PROP_MODEL");
 err(()=>placePropSemantic(MapDocument.create(),{model:"m.mdl",
  modelInfo:{...modelInfo,frontAxis:"+z"},supportZ:0,position:[0,0]}),"PROP_AXIS");
 err(()=>placePropSemantic(MapDocument.create(),{model:"m.mdl",
  modelInfo:{...modelInfo,hullMax:[8,8]},supportZ:0,position:[0,0]}),"PROP_HULL");
 err(()=>placePropSemantic(MapDocument.create(),{model:"m.mdl",modelInfo,
  supportZ:NaN,position:[0,0]}),"PROP_SUPPORT");
 // A faceTarget equal to the position has no defined facing.
 err(()=>placePropSemantic(MapDocument.create(),{model:"m.mdl",modelInfo,
  supportZ:0,position:[5,5],faceTarget:[5,5]}),"PROP_TARGET");
});

test("rotatedAabb matches the exact rotated footprint",()=>{
 const hull={min:[-10,-5,0],max:[10,5,20]};
 const flat=rotatedAabb(hull,[0,0,0],0);
 assert.deepEqual(flat.min,[-10,-5,0]);
 assert.deepEqual(flat.max,[10,5,20]);
 // A quarter turn swaps the horizontal extents.
 const turned=rotatedAabb(hull,[0,0,0],90);
 assert.ok(near(turned.min[0],-5,1e-6)&&near(turned.max[0],5,1e-6));
 assert.ok(near(turned.min[1],-10,1e-6)&&near(turned.max[1],10,1e-6));
});

/* ------------------------------------------------------------------ */
/* I/O graph                                                           */
/* ------------------------------------------------------------------ */

test("connectEntities appends rows and preserves the existing block",()=>{
 let document_=MapDocument.create();
 const a=placeEntity(document_,{classname:"func_button",origin:[0,0,0],
  keyvalues:{targetname:"btn"}});
 const b=placeEntity(document_,{classname:"prop_door_rotating",origin:[64,0,0],
  keyvalues:{targetname:"door"}});
 let result=connectEntities(document_,{fromId:a.entityId,output:"OnPressed",
  target:"door",input:"Open"});
 result=connectEntities(result.document,{fromId:a.entityId,output:"OnDamaged",
  target:"door",input:"Close",param:"1",delay:2.5});
 const rows=listEntityRecords(parseVmf(Buffer.from(result.document.toVmfText())))
  .find(record=>record.id===a.entityId).connections;
 assert.equal(rows.length,2,"both rows must live in one connections block");
 assert.deepEqual(rows.map(row=>row.output).sort(),["OnDamaged","OnPressed"]);
 const damaged=rows.find(row=>row.output==="OnDamaged");
 assert.equal(damaged.target,"door");
 assert.equal(damaged.input,"Close");
 assert.equal(damaged.param,"1");
 assert.equal(damaged.delay,2.5);
 void b;
});

test("connectEntities refuses malformed output, input, target and delay",()=>{
 const document_=MapDocument.create();
 const a=placeEntity(document_,{classname:"func_button",origin:[0,0,0],
  keyvalues:{targetname:"btn"}});
 const base={fromId:a.entityId,output:"OnPressed",target:"door",input:"Open"};
 err(()=>connectEntities(document_,{...base,output:"Pressed"}),"CONNECTION_OUTPUT");
 err(()=>connectEntities(document_,{...base,input:"9bad"}),"CONNECTION_INPUT");
 err(()=>connectEntities(document_,{...base,target:""}),"CONNECTION_TARGET");
 err(()=>connectEntities(document_,{...base,target:'bad"name'}),"CONNECTION_TARGET");
 err(()=>connectEntities(document_,{...base,delay:-1}),"CONNECTION_VALUE");
 err(()=>connectEntities(document_,{...base,delay:99999}),"CONNECTION_VALUE");
 err(()=>connectEntities(document_,{...base,once:"yes"}),"CONNECTION_VALUE");
 err(()=>connectEntities(document_,{...base,fromId:"999999"}),"ENTITY_NOT_FOUND");
});

test("parseConnectionValue round-trips Source's four-field form",()=>{
 const parsed=parseConnectionValue("door,Open,,0");
 assert.equal(parsed.target,"door");
 assert.equal(parsed.input,"Open");
 assert.equal(parsed.param,"");
 assert.equal(parsed.delay,0);
 const withParam=parseConnectionValue("relay,Trigger,5,1.5");
 assert.equal(withParam.param,"5");
 assert.equal(withParam.delay,1.5);
 err(()=>parseConnectionValue("onlytarget"),"CONNECTION_VALUE");
});

test("the connection graph separates connected from cascading",()=>{
 let document_=MapDocument.create();
 const button=placeEntity(document_,{classname:"func_button",origin:[0,0,0],
  keyvalues:{targetname:"btn"}});
 const door=placeEntity(document_,{classname:"prop_door_rotating",origin:[64,0,0],
  keyvalues:{targetname:"door"}});
 const relay=placeEntity(document_,{classname:"logic_relay",origin:[128,0,0],
  keyvalues:{targetname:"relay"}});
 let step=connectEntities(document_,{fromId:button.entityId,output:"OnPressed",
  target:"door",input:"Open"});
 step=connectEntities(step.document,{fromId:door.entityId,output:"OnFullyOpen",
  target:"relay",input:"Trigger"});
 document_=step.document;

 const direct=queryConnectionGraph(document_,{startId:button.entityId,mode:"connected"});
 assert.equal(direct.schema,CONNECTION_GRAPH_SCHEMA);
 assert.equal(direct.count,1,"one hop only");
 assert.deepEqual(direct.entityIds,[door.entityId]);

 const cascade=queryConnectionGraph(document_,{startId:button.entityId,mode:"cascading"});
 assert.equal(cascade.count,2,"cascading reaches the relay through the door");
 assert.ok(cascade.entityIds.includes(door.entityId));
 assert.ok(cascade.entityIds.includes(relay.entityId));

 // `connected` is bidirectional by design (it mirrors Hammer's "Select All
 // Connected", which must find both what this fires and what fires this), so a
 // chain end still sees the neighbour that points at it.
 const upstream=queryConnectionGraph(document_,{startId:relay.entityId,mode:"connected"});
 assert.deepEqual(upstream.entityIds,[door.entityId],
  "the relay's single neighbour is the door that triggers it");
 // Cascading from the relay walks back through the door to the button.
 const upstreamAll=queryConnectionGraph(document_,{startId:relay.entityId,mode:"cascading"});
 assert.deepEqual([...upstreamAll.entityIds].sort(),[button.entityId,door.entityId].sort());
 err(()=>queryConnectionGraph(document_,{startId:button.entityId,mode:"everything"}),
  "CONNECTION_GRAPH");
 err(()=>queryConnectionGraph(document_,{startId:"999999"}),"ENTITY_NOT_FOUND");
});

test("the graph follows incoming edges and shared target names",()=>{
 let document_=MapDocument.create();
 // Two entities share one name: Source fires both, so both are neighbours.
 const first=placeEntity(document_,{classname:"func_door",origin:[0,0,0],
  keyvalues:{targetname:"shared"}});
 const second=placeEntity(document_,{classname:"func_door",origin:[32,0,0],
  keyvalues:{targetname:"shared"}});
 const button=placeEntity(document_,{classname:"func_button",origin:[64,0,0],
  keyvalues:{targetname:"btn"}});
 const wired=connectEntities(document_,{fromId:button.entityId,output:"OnPressed",
  target:"shared",input:"Open"});
 void document_;
 const graph=queryConnectionGraph(wired.document,{startId:first.entityId,mode:"cascading"});
 assert.ok(graph.entityIds.includes(second.entityId),
  "the sibling sharing the name must be a neighbour");
 assert.ok(graph.entityIds.includes(button.entityId),
  "the entity pointing at this name must be a neighbour");
});

/* ------------------------------------------------------------------ */
/* path chains                                                         */
/* ------------------------------------------------------------------ */

test("createPathChain links each node forward and leaves the last open",()=>{
 const document_=MapDocument.create();
 const chain=createPathChain(document_,{classname:"path_track",baseName:"patrol",
  points:[[0,0,0],[64,0,0],[128,0,0]]});
 assert.equal(chain.schema,PATH_CHAIN_SCHEMA);
 assert.equal(chain.nodeCount,3);
 assert.equal(chain.closed,false);
 assert.equal(chain.links.length,2,"an open chain has n-1 links");
 assert.deepEqual(chain.targetnames,["patrol_1","patrol_2","patrol_3"]);
 // Node 1 targets node 2, node 2 targets node 3, node 3 targets nothing.
 assert.equal(document_.getEntity(chain.entityIds[0]).keys.target,"patrol_2");
 assert.equal(document_.getEntity(chain.entityIds[1]).keys.target,"patrol_3");
 assert.equal(Object.hasOwn(document_.getEntity(chain.entityIds[2]).keys,"target"),false);
});

test("createPathChain closes the loop when asked",()=>{
 const document_=MapDocument.create();
 const chain=createPathChain(document_,{baseName:"loop",
  points:[[0,0,0],[64,0,0],[64,64,0]]});
 const closed=createPathChain(document_,{baseName:"ring",closed:true,
  points:[[0,0,0],[64,0,0],[64,64,0]]});
 assert.equal(chain.links.length,2);
 assert.equal(closed.links.length,3,"a closed chain links every node including the last");
 assert.equal(document_.getEntity(closed.entityIds[2]).keys.target,"ring_1");
});

test("createPathChain refuses too few points and a bad classname",()=>{
 const document_=MapDocument.create();
 err(()=>createPathChain(document_,{baseName:"x",points:[[0,0,0]]}),"PATH_POINTS");
 err(()=>createPathChain(document_,{baseName:"x",points:[]}),"PATH_POINTS");
 err(()=>createPathChain(document_,{baseName:"",points:[[0,0,0],[1,1,1]]}),"PATH_POINTS");
 err(()=>createPathChain(document_,{baseName:"x",points:[[0,0],[1,1,1]]}),"PATH_POINTS");
 err(()=>createPathChain(document_,{baseName:"x",classname:"9bad",
  points:[[0,0,0],[1,1,1]]}),"PATH_POINTS");
 assert.equal(document_.info().entityCount,0);
});

/* ------------------------------------------------------------------ */
/* sprinkle                                                            */
/* ------------------------------------------------------------------ */

test("sprinkleEntities is deterministic for a seed and respects spacing",()=>{
 const make=()=>sprinkleEntities(MapDocument.create(),{bounds:{min:[0,0,0],max:[512,512,0]},
  surfaceZ:32,count:8,seed:42,minSpacing:40,templates:[{classname:"prop_static"}]});
 const first=make(),second=make();
 assert.equal(first.schema,SPRINKLE_SCHEMA);
 assert.equal(first.count,8);
 assert.deepEqual(first.placements.map(entry=>entry.origin),
  second.placements.map(entry=>entry.origin),
  "the same seed must reproduce the same layout");
 // A different seed must not produce the same layout.
 const other=sprinkleEntities(MapDocument.create(),{bounds:{min:[0,0,0],max:[512,512,0]},
  surfaceZ:32,count:8,seed:43,minSpacing:40,templates:[{classname:"prop_static"}]});
 assert.notDeepEqual(first.placements.map(entry=>entry.origin),
  other.placements.map(entry=>entry.origin));
 // Minimum spacing holds between every pair.
 for(let i=0;i<first.placements.length;i+=1)
  for(let j=i+1;j<first.placements.length;j+=1){
   const a=first.placements[i].origin,b=first.placements[j].origin;
   assert.ok(Math.hypot(a[0]-b[0],a[1]-b[1])>=40-1e-6,
    "points "+i+" and "+j+" are closer than minSpacing");
  }
 // Everything sits exactly on the surface.
 for(const placement of first.placements)assert.equal(placement.origin[2],32);
});

test("sprinkleEntities cycles templates and honours obstacles",()=>{
 const document_=MapDocument.create();
 const sprinkled=sprinkleEntities(document_,{bounds:{min:[0,0,0],max:[512,512,0]},
  surfaceZ:0,count:6,seed:7,minSpacing:10,
  templates:[{classname:"prop_static"},{classname:"prop_dynamic"}]});
 const classes=new Set(sprinkled.placements.map(entry=>entry.classname));
 assert.deepEqual([...classes].sort(),["prop_dynamic","prop_static"],
  "both templates must be used");
 // An obstacle covering the whole area leaves nowhere to place.
 err(()=>sprinkleEntities(MapDocument.create(),{bounds:{min:[0,0,0],max:[64,64,0]},
  surfaceZ:0,count:4,seed:1,minSpacing:8,templates:[{classname:"prop_static"}],
  avoidAabbs:[{min:[-100,-100,0],max:[100,100,100]}]}),"SPRINKLE_SPACING");
});

test("sprinkleEntities refuses impossible spacing, bad counts and bad templates",()=>{
 const bounds={min:[0,0,0],max:[64,64,0]};
 const templates=[{classname:"prop_static"}];
 err(()=>sprinkleEntities(MapDocument.create(),{bounds,surfaceZ:0,count:100,
  minSpacing:200,templates}),"SPRINKLE_SPACING");
 err(()=>sprinkleEntities(MapDocument.create(),{bounds,surfaceZ:0,count:0,templates}),
  "SPRINKLE_COUNT");
 err(()=>sprinkleEntities(MapDocument.create(),{bounds,surfaceZ:0,count:999,templates}),
  "SPRINKLE_COUNT");
 err(()=>sprinkleEntities(MapDocument.create(),{bounds,surfaceZ:0,count:2,templates:[]}),
  "SPRINKLE_TEMPLATE");
 err(()=>sprinkleEntities(MapDocument.create(),{bounds,surfaceZ:0,count:2,
  templates:[{classname:"9bad"}]}),"SPRINKLE_TEMPLATE");
 err(()=>sprinkleEntities(MapDocument.create(),{bounds,surfaceZ:0,count:2,templates,
  minSpacing:-1}),"SPRINKLE_SPACING");
});

/* ------------------------------------------------------------------ */
/* lighting rig                                                        */
/* ------------------------------------------------------------------ */

test("createLightingRig writes legal four-tuple _light and falloff keys",()=>{
 const document_=MapDocument.create();
 const rig=createLightingRig(document_,{environment:{color:[255,226,190],brightness:400,
  origin:[0,0,128]},lamps:[{origin:[0,0,96],color:[255,236,210],brightness:420,
  fiftyPercentDistance:220,zeroPercentDistance:560}]});
 assert.equal(rig.schema,LIGHT_RIG_SCHEMA);
 assert.ok(rig.environmentId);
 assert.equal(rig.lampIds.length,1);
 const env=document_.getEntity(rig.environmentId);
 assert.equal(env.classname,"light_environment");
 // The brightness is the fourth member of the tuple, not a separate key.
 assert.deepEqual(env.keys._light.split(" ").map(Number),[255,226,190,400]);
 const lamp=document_.getEntity(rig.lampIds[0]);
 assert.deepEqual(lamp.keys._light.split(" ").map(Number),[255,236,210,420]);
 assert.equal(lamp.keys._fifty_percent_distance,"220");
 assert.equal(lamp.keys._zero_percent_distance,"560");
});

test("a light_spot needs a consistent cone and refuses an inverted one",()=>{
 const document_=MapDocument.create();
 const rig=createLightingRig(document_,{lamps:[{classname:"light_spot",origin:[0,0,64],
  brightness:300,cone:60,innerCone:30}]});
 const spot=document_.getEntity(rig.lampIds[0]);
 assert.equal(spot.keys._cone,"60");
 assert.equal(spot.keys._inner_cone,"30");
 err(()=>createLightingRig(MapDocument.create(),{lamps:[{classname:"light_spot",
  origin:[0,0,64],cone:30,innerCone:60}]}),"LIGHT_VALUE");
});

test("createLightingRig refuses an inverted falloff and a malformed colour",()=>{
 const base={origin:[0,0,0],brightness:200};
 err(()=>createLightingRig(MapDocument.create(),{lamps:[{...base,
  fiftyPercentDistance:500,zeroPercentDistance:200}]}),"LIGHT_VALUE");
 err(()=>createLightingRig(MapDocument.create(),{lamps:[{...base,
  fiftyPercentDistance:200}]}),"LIGHT_VALUE");
 err(()=>createLightingRig(MapDocument.create(),{lamps:[{...base,color:[300,0,0]}]}),
  "LIGHT_VALUE");
 err(()=>createLightingRig(MapDocument.create(),{lamps:[{...base,color:[1,2]}]}),
  "LIGHT_VALUE");
 err(()=>createLightingRig(MapDocument.create(),{lamps:[{...base,classname:"light_orb"}]}),
  "LIGHT_RIG");
 // A bad second lamp must not leave the first in the map.
 const document_=MapDocument.create();
 err(()=>createLightingRig(document_,{lamps:[{...base}, {origin:[0,0,0],
  classname:"nonsense"}]}),"LIGHT_RIG");
 assert.equal(document_.info().entityCount,0,"the whole rig is refused atomically");
});

test("cubemaps are written as env_cubemap entities",()=>{
 const document_=MapDocument.create();
 const rig=createLightingRig(document_,{cubemaps:[{origin:[0,0,64],size:256},
  {origin:[128,0,64]}]});
 assert.equal(rig.cubemapIds.length,2);
 const first=document_.getEntity(rig.cubemapIds[0]);
 assert.equal(first.classname,"env_cubemap");
 assert.equal(first.keys.cubemapsize,"256");
});

/* ------------------------------------------------------------------ */
/* transforms                                                          */
/* ------------------------------------------------------------------ */

test("transformObjects translates, rotates about its own centroid and scales",()=>{
 const document_=MapDocument.create();
 const a=placeEntity(document_,{classname:"prop_static",origin:[0,0,0],
  keyvalues:{targetname:"p1"}});
 const b=placeEntity(document_,{classname:"prop_static",origin:[64,0,0],
  keyvalues:{targetname:"p2"}});
 const translated=transformObjects(document_,[a.entityId],{translate:[0,0,16]});
 assert.deepEqual(translated.origins,[[0,0,16]]);

 // Rotating the pair about its centroid (32,0) by 180 puts them the other way.
 const rotated=transformObjects(document_,[a.entityId,b.entityId],{rotateZ:180});
 assert.deepEqual(rotated.pivot,[32,0],"the pivot defaults to the selection centroid");
 assert.deepEqual(rotated.origins,[[64,0,16],[0,0,0]]);
 // A rotation must carry the yaw, or props slide while still facing the old way.
 assert.equal(document_.getEntity(a.entityId).keys.angles,"0 180 0");

 const scaled=transformObjects(document_,[b.entityId],{scale:2,pivot:[0,0]});
 assert.deepEqual(scaled.origins,[[0,0,0]]);
});

test("transformObjects refuses brush entities, bad axes and bad numbers",()=>{
 const document_=MapDocument.create();
 const point=placeEntity(document_,{classname:"prop_static",origin:[0,0,0]});
 err(()=>transformObjects(document_,[],{translate:[0,0,0]}),"ORG_IDS");
 err(()=>transformObjects(document_,[point.entityId],{translate:[0,0]}),"ORG_TRANSFORM");
 err(()=>transformObjects(document_,[point.entityId],{scale:0}),"ORG_TRANSFORM");
 err(()=>transformObjects(document_,[point.entityId],{scale:-1}),"ORG_TRANSFORM");
 err(()=>transformObjects(document_,[point.entityId],{rotateZ:NaN}),"ORG_TRANSFORM");
 err(()=>transformObjects(document_,[point.entityId],{pivot:[0]}),"ORG_TRANSFORM");
 err(()=>transformObjects(document_,["999999"],{translate:[0,0,0]}),"ENTITY_NOT_FOUND");
});

test("alignObjects aligns to min, max or the selection centre",()=>{
 // Each alignment mutates the document, so every case gets a fresh one; reusing
 // a document would measure the previous case's result.
 const fresh=()=>{
  const scope=MapDocument.create();
  const points=[[0,0,0],[64,0,0],[128,0,0]].map(origin=>
   placeEntity(scope,{classname:"prop_static",origin}).entityId);
  return {scope,points};
 };
 const forMin=fresh();
 assert.equal(alignObjects(forMin.scope,forMin.points,{axis:"x",edge:"min"}).target,0);
 assert.deepEqual(forMin.points.map(id=>forMin.scope.getEntity(id).origin.split(" ")[0]),
  ["0","0","0"]);
 const forMax=fresh();
 assert.equal(alignObjects(forMax.scope,forMax.points,{axis:"x",edge:"max"}).target,128);
 const forCentre=fresh();
 assert.equal(alignObjects(forCentre.scope,forCentre.points,{axis:"x",edge:"center"}).target,64,
  "the centroid of 0, 64 and 128 is 64");
 const forZ=fresh();
 assert.equal(alignObjects(forZ.scope,forZ.points,{axis:"z",edge:"min"}).target,0);
 const document_=MapDocument.create();
 const ids=[[0,0,0],[64,0,0],[128,0,0]].map(origin=>
  placeEntity(document_,{classname:"prop_static",origin}).entityId);
 err(()=>alignObjects(document_,ids,{axis:"w"}),"ORG_TRANSFORM");
 err(()=>alignObjects(document_,ids,{axis:"x",edge:"middle"}),"ORG_TRANSFORM");
});

test("flipObjects mirrors positions and re-yaws the models",()=>{
 const document_=MapDocument.create();
 const a=placeEntity(document_,{classname:"prop_static",origin:[0,0,0],angles:[0,30,0]});
 const b=placeEntity(document_,{classname:"prop_static",origin:[64,0,0],angles:[0,30,0]});
 const flipped=flipObjects(document_,[a.entityId,b.entityId],{axis:"x"});
 assert.equal(flipped.centre,32);
 // Reflection about x maps yaw 30 to 150; both keep mirrored positions.
 assert.equal(document_.getEntity(a.entityId).keys.angles.split(" ")[1],"150");
 assert.equal(document_.getEntity(a.entityId).origin.split(" ")[0],"64");
 assert.equal(document_.getEntity(b.entityId).origin.split(" ")[0],"0");
 err(()=>flipObjects(document_,[a.entityId],{axis:"z"}),"ORG_TRANSFORM");
});

test("snapToGrid differs between group and individual snapping",()=>{
 const document_=MapDocument.create();
 const a=placeEntity(document_,{classname:"prop_static",origin:[5,5,5]});
 const b=placeEntity(document_,{classname:"prop_static",origin:[37,37,37]});
 const group=snapToGrid(document_,[a.entityId,b.entityId],16,{individual:false});
 // Group snapping moves everything by the same offset, preserving the layout.
 const delta=[group.origins[1][0]-37,group.origins[1][1]-37];
 assert.deepEqual(delta,[group.origins[0][0]-5,group.origins[0][1]-5]);
 const individual=snapToGrid(document_,[a.entityId,b.entityId],16,{individual:true});
 assert.deepEqual(individual.origins,[[0,0,0],[32,32,32]]);
 err(()=>snapToGrid(document_,[a.entityId],0),"ORG_GRID");
 err(()=>snapToGrid(document_,[a.entityId],8,{individual:"yes"}),"ORG_GRID");
});

/* ------------------------------------------------------------------ */
/* Paste Special                                                       */
/* ------------------------------------------------------------------ */

test("pasteSpecial makes a colonnade with rotated origins and incremented names",()=>{
 const document_=MapDocument.create();
 const post=placeEntity(document_,{classname:"prop_static",origin:[0,0,0],
  keyvalues:{targetname:"post",model:"models/post.mdl"}});
 const array=pasteSpecial(document_,[post.entityId],{count:3,offset:[64,0,0]});
 assert.equal(array.schema,ARRAY_SCHEMA);
 assert.equal(array.count,3);
 assert.equal(array.createdEntityIds.length,3);
 // Each copy steps one offset further along x.
 const origins=array.copies.map(copy=>document_.getEntity(copy.entityIds[0]).origin);
 assert.deepEqual(origins,["64 0 0","128 0 0","192 0 0"]);
 // Names are renumbered so each copy is addressable.
 const names=array.copies.map(copy=>document_.getEntity(copy.entityIds[0]).targetname);
 assert.equal(names.length,3);
 assert.equal(new Set(names).size,3,"every copy needs a distinct name");
 assert.equal(names.includes("post"),false,"a copy must not reuse the source name");
});

test("pasteSpecial rotates copies about the array base and carries their yaw",()=>{
 const document_=MapDocument.create();
 const source=placeEntity(document_,{classname:"prop_static",origin:[0,0,0],
  angles:[0,0,0],keyvalues:{targetname:"lamp"}});
 const array=pasteSpecial(document_,[source.entityId],{count:4,offset:[0,0,0],
  rotateZ:90,incrementTargetnames:false});
 // Four copies at 90 degree steps about the single-entity centroid stay put...
 const origins=array.copies.map(copy=>document_.getEntity(copy.entityIds[0]).origin);
 for(const origin of origins)assert.equal(origin,"0 0 0");
 // ...but their yaw must follow the rotation, or the ring is not a ring.
 const yaws=array.copies.map(copy=>
  Number(document_.getEntity(copy.entityIds[0]).keys.angles.split(" ")[1]));
 assert.deepEqual(yaws,[90,180,270,0]);
});

test("pasteSpecial rewires duplicated references to the copies",()=>{
 const document_=MapDocument.create();
 const a=placeEntity(document_,{classname:"logic_relay",origin:[0,0,0],
  keyvalues:{targetname:"relay"}});
 const b=placeEntity(document_,{classname:"logic_auto",origin:[0,0,0],
  keyvalues:{targetname:"auto",target:"relay"}});
 const array=pasteSpecial(document_,[a.entityId,b.entityId],{count:1,offset:[128,0,0],
  incrementTargetnames:true});
 // The copied `auto` must point at the copied `relay`, not the original one.
 const copiedAuto=array.copies[0].entities.find(entry=>entry.classname==="logic_auto");
 const copiedRelay=array.copies[0].entities.find(entry=>entry.classname==="logic_relay");
 const autoKeys=document_.getEntity(copiedAuto.entityId).keys;
 assert.equal(autoKeys.target,copiedRelay.targetname,
  "a duplicated reference must follow the duplicate, not the original");
 assert.notEqual(autoKeys.target,"relay");
});

test("pasteSpecial refuses bad counts, offsets and rotate values",()=>{
 const document_=MapDocument.create();
 const source=placeEntity(document_,{classname:"prop_static",origin:[0,0,0]});
 err(()=>pasteSpecial(document_,[source.entityId],{count:0}),"ORG_ARRAY");
 err(()=>pasteSpecial(document_,[source.entityId],{count:999}),"ORG_ARRAY");
 err(()=>pasteSpecial(document_,[source.entityId],{count:1,offset:[0,0]}),"ORG_ARRAY");
 err(()=>pasteSpecial(document_,[source.entityId],{count:1,rotateZ:NaN}),"ORG_ARRAY");
 err(()=>pasteSpecial(document_,[source.entityId],{count:1,incrementTargetnames:"yes"}),
  "ORG_ARRAY");
 err(()=>pasteSpecial(document_,[],{count:1}),"ORG_IDS");
});

/* ------------------------------------------------------------------ */
/* groups and visgroups                                                */
/* ------------------------------------------------------------------ */

test("createGroup assigns one groupid to every member and ungroup removes it",()=>{
 const document_=MapDocument.create();
 const a=placeEntity(document_,{classname:"prop_static",origin:[0,0,0]});
 const b=placeEntity(document_,{classname:"prop_static",origin:[64,0,0]});
 const grouped=createGroup(document_,[a.entityId,b.entityId]);
 assert.equal(grouped.schema,GROUP_SCHEMA);
 assert.ok(grouped.groupId);
 const text=grouped.document.toVmfText();
 // Both members must carry the same group id.
 const occurrences=[...text.matchAll(/"groupid"\s+"([0-9]+)"/g)].map(match=>match[1]);
 assert.deepEqual(occurrences,[grouped.groupId,grouped.groupId]);
 const ungrouped=ungroup(grouped.document,grouped.groupId);
 assert.deepEqual([...ungrouped.memberIds].sort(),[a.entityId,b.entityId].sort());
 assert.equal(ungrouped.document.toVmfText().includes('"groupid"'),false);
});

test("createGroup refuses a single member and unknown ids",()=>{
 const document_=MapDocument.create();
 const a=placeEntity(document_,{classname:"prop_static",origin:[0,0,0]});
 const b=placeEntity(document_,{classname:"prop_static",origin:[64,0,0]});
 err(()=>createGroup(document_,[a.entityId]),"ORG_GROUP");
 err(()=>createGroup(document_,[]),"ORG_GROUP");
 err(()=>createGroup(document_,[a.entityId,"999999"]),"ENTITY_NOT_FOUND");
 err(()=>createGroup(document_,[a.entityId,b.entityId],{name:"  "}),"ORG_GROUP");
 // The same object cannot belong to one group twice: a repeated member is
 // refused rather than silently written twice.
 err(()=>createGroup(document_,[a.entityId,a.entityId]),"ORG_GROUP");
 err(()=>ungroup(document_,"999999"),"ORG_GROUP");
});
test("createVisGroup allocates an id and assignVisGroup marks its members",()=>{
 const document_=MapDocument.create();
 const a=placeEntity(document_,{classname:"prop_static",origin:[0,0,0]});
 const created=createVisGroup(document_,"Lighting",{color:[255,128,0]});
 assert.equal(created.schema,VISGROUP_SCHEMA);
 assert.ok(created.visgroupId);
 const text=created.document.toVmfText();
 assert.ok(/^visgroups$/m.test(text),"a top-level visgroups container is required");
 assert.ok(text.includes('"name" "Lighting"'));
 assert.ok(text.includes('"color" "255 128 0"'));
 const assigned=assignVisGroup(created.document,[a.entityId],created.visgroupId);
 assert.ok(assigned.document.toVmfText().includes('"visgroupid" "'+created.visgroupId+'"'));
 // Assigning twice is a no-op, not a duplicate keyvalue.
 const again=assignVisGroup(assigned.document,[a.entityId],created.visgroupId);
 assert.equal(again.changed,false);
});

test("createVisGroup refuses duplicate names, bad colours and unknown ids",()=>{
 const document_=MapDocument.create();
 const created=createVisGroup(document_,"Lighting");
 err(()=>createVisGroup(created.document,"Lighting"),"ORG_VISGROUP");
 err(()=>createVisGroup(document_,""),"ORG_VISGROUP");
 err(()=>createVisGroup(document_,"X",{color:[300,0,0]}),"ORG_VISGROUP");
 err(()=>createVisGroup(document_,"X",{color:[1,2]}),"ORG_VISGROUP");
 err(()=>assignVisGroup(document_,["999999"],created.visgroupId),"ORG_VISGROUP");
 err(()=>assignVisGroup(created.document,["999999"],created.visgroupId),"ORG_VISGROUP");
 err(()=>assignVisGroup(created.document,[],created.visgroupId),"ORG_VISGROUP");
});

test("classifyAutoVisGroup sorts real classes into Hammer's own categories",()=>{
 const cases=[
  [{classname:"func_detail",kind:"brush"},"World Details"],
  [{classname:"func_brush",kind:"brush"},"World Details"],
  [{classname:"func_areaportal",kind:"brush"},"Tool Brushes"],
  [{classname:"func_occluder",kind:"brush"},"Tool Brushes"],
  [{classname:"worldspawn",kind:"brush"},"World Geometry"],
  [{kind:"brush"},"World Geometry"],
  [{kind:"brush",parent:"entity:5"},"World Details"],
  [{classname:"prop_static"},"Props"],
  [{classname:"prop_dynamic"},"Props"],
  [{classname:"light"},"Lights"],
  [{classname:"light_spot"},"Lights"],
  [{classname:"light_environment"},"Lights"],
  [{classname:"env_cubemap"},"Lights"],
  [{classname:"info_player_start"},"Entities"],
  [{classname:"logic_relay"},"Entities"]];
 for(const [object,expected] of cases){
  const actual=classifyAutoVisGroup(object);
  assert.equal(actual,expected,
   JSON.stringify(object)+" should classify as "+expected+", got "+actual);
  assert.ok(AUTO_VISGROUP_CATEGORIES.includes(actual),
    actual+" is not one of Hammer's AutoVisGroup categories");
 }
});

test("setCordon writes an active region and can deactivate it",()=>{
 const document_=MapDocument.create();
 const active=setCordon(document_,{active:true,mins:[-512,-512,-128],maxs:[512,512,256]});
 assert.equal(active.schema,CORDON_SCHEMA);
 const text=active.document.toVmfText();
 assert.ok(/^cordons$/m.test(text));
 assert.ok(text.includes('"active" "1"'));
 assert.ok(text.includes('"mins" "-512 -512 -128"'));
 assert.ok(text.includes('"maxs" "512 512 256"'));
 // Replacing the cordon does not leave two blocks behind.
 const replaced=setCordon(active.document,{active:true,mins:[0,0,0],maxs:[64,64,64]});
 const count=(replaced.document.toVmfText().match(/^cordons$/gm)??[]).length;
 assert.equal(count,1,"a cordon is one block, not a growing list");
 const off=setCordon(replaced.document,{active:false});
 assert.ok(off.document.toVmfText().includes('"active" "0"'));
 err(()=>setCordon(document_,{active:true,mins:[0,0,0],maxs:[0,0,0]}),"ORG_CORDON");
 err(()=>setCordon(document_,{active:true,mins:[0,0],maxs:[1,1,1]}),"ORG_CORDON");
 err(()=>setCordon(document_,{active:"yes"}),"ORG_CORDON");
});

/* ------------------------------------------------------------------ */
/* prefabs                                                             */
/* ------------------------------------------------------------------ */

test("a prefab round-trips its entities and connections",()=>{
 let document_=MapDocument.create();
 const relay=placeEntity(document_,{classname:"logic_relay",origin:[64,0,0],
  keyvalues:{targetname:"relay"}});
 const door=placeEntity(document_,{classname:"prop_door_rotating",origin:[0,0,0],
  keyvalues:{targetname:"door",model:"models/door.mdl"}});
 const wired=connectEntities(document_,{fromId:door.entityId,output:"OnFullyOpen",
  target:"relay",input:"Trigger",delay:1});
 document_=wired.document;

 const prefab=exportPrefab(document_,[door.entityId,relay.entityId],{name:"door_rig"});
 assert.equal(prefab.schema,PREFAB_SCHEMA);
 assert.equal(prefab.entityCount,2);
 // The snippet must be valid VMF on its own.
 assert.doesNotThrow(()=>parseVmf(Buffer.from(prefab.vmfText)),
  "an exported prefab has to be openable on its own");
 assert.ok(prefab.vmfText.includes('"targetname" "door"'));
 assert.ok(prefab.vmfText.includes("OnFullyOpen"));

 const host=MapDocument.create();
 const inserted=insertPrefab(host,prefab.vmfText,{offset:[256,0,0]});
 assert.equal(inserted.entityCount,2);
 // Ids come from the host's allocator, so they cannot collide with anything.
 const ids=inserted.entityIds;
 assert.equal(new Set(ids).size,ids.length);
 for(const id of ids)assert.ok(host.getEntity(id));
 const moved=host.getEntity(ids[0]).origin.split(" ")[0];
 assert.ok(Number(moved)>=256,"the offset must be applied");
});

test("insertPrefab refuses invalid text and bad transforms",()=>{
 const document_=MapDocument.create();
 err(()=>insertPrefab(document_,""),"ORG_PREFAB");
 err(()=>insertPrefab(document_,"not vmf at all"),"ORG_PREFAB");
 err(()=>insertPrefab(document_,"world\n{\n}\n"),"ORG_PREFAB");
 err(()=>insertPrefab(document_,"entity\n{\n \"id\" \"1\"\n}\n"),"ORG_PREFAB");
 err(()=>exportPrefab(document_,[]),"ORG_PREFAB");
 err(()=>exportPrefab(document_,["999999"]),"ENTITY_NOT_FOUND");
});

/* ------------------------------------------------------------------ */
/* func_instance                                                       */
/* ------------------------------------------------------------------ */

test("collapseInstances namespaces every name it creates",()=>{
 const document_=MapDocument.create();
 const instance=insertInstance(document_,{file:"instances/door_rig.vmf",origin:[128,0,0]});
 assert.equal(instance.classname,"func_instance");

 const instanceText=[
  "entity","{",'"id" "1"','"classname" "prop_door_rotating"',
  '"targetname" "door"','"target" "door_relay"',"}",
  "entity","{",'"id" "2"','"classname" "logic_relay"',
  '"targetname" "door_relay"',"}",""].join("\n");
 const collapsed=collapseInstances(document_,{instanceResolver:()=>instanceText});
 assert.equal(collapsed.schema,INSTANCE_SCHEMA);
 assert.equal(collapsed.createdEntityIds.length,2);
 assert.deepEqual(collapsed.removedInstanceIds,[instance.entityId]);
 assert.deepEqual(collapsed.collapsedInstances[0].prefix,"AutoInstance1-");
 // Both names are prefixed, and the reference follows its own target.
 const created=collapsed.createdEntityIds.map(id=>document_.getEntity(id));
 const door=created.find(entity=>entity.classname==="prop_door_rotating");
 const relay=created.find(entity=>entity.classname==="logic_relay");
 assert.equal(door.targetname,"AutoInstance1-door");
 assert.equal(relay.targetname,"AutoInstance1-door_relay");
 assert.equal(door.keys.target,"AutoInstance1-door_relay",
  "a collapsed reference must point at the collapsed target");
 // The instance's own origin is applied to its contents.
 assert.equal(door.origin.split(" ")[0],"128");
});

test("collapseInstances substitutes %instance_name% placeholders",()=>{
 const document_=MapDocument.create();
 insertInstance(document_,{file:"i.vmf"});
 const instanceText=["entity","{",'"id" "1"','"classname" "logic_relay"',
  '"targetname" "%instance_name%_relay"',"}",""].join("\n");
 const collapsed=collapseInstances(document_,{instanceResolver:()=>instanceText});
 const relay=document_.getEntity(collapsed.createdEntityIds[0]);
 assert.equal(relay.targetname,"AutoInstance1_relay",
  "the placeholder must be substituted, not left verbatim");
});

test("collapseInstances refuses a missing resolver, unresolved files and no instances",()=>{
 const document_=MapDocument.create();
 err(()=>collapseInstances(document_,{}),"ORG_COLLAPSE");
 // No instance at all is a refusal, not a silent no-op.
 err(()=>collapseInstances(document_,{instanceResolver:()=>""}),"ORG_COLLAPSE");
 const withInstance=MapDocument.create();
 insertInstance(withInstance,{file:"missing.vmf"});
 err(()=>collapseInstances(withInstance,{instanceResolver:()=>{
  throw new Error("ENOENT");
 }}),"ORG_COLLAPSE");
 err(()=>collapseInstances(withInstance,{instanceResolver:()=>"not vmf"}),"ORG_COLLAPSE");
 err(()=>collapseInstances(withInstance,{instanceResolver:()=>""}),"ORG_COLLAPSE");
 // A failed collapse must leave the instance in place.
 assert.ok(withInstance.listEntities({classname:"func_instance"}).length>0);
});

test("insertInstance validates its path and fixup name",()=>{
 const document_=MapDocument.create();
 const inserted=insertInstance(document_,{file:"instances/a.vmf",fixupName:"wing_a"});
 assert.equal(document_.getEntity(inserted.entityId).keys.replace01,"wing_a");
 err(()=>insertInstance(document_,{file:""}),"ORG_INSTANCE");
 err(()=>insertInstance(document_,{file:'bad"path'}),"ORG_INSTANCE");
 err(()=>insertInstance(document_,{file:"a.vmf",origin:[0,0]}),"ORG_INSTANCE");
 err(()=>insertInstance(document_,{file:"a.vmf",angles:[0,0]}),"ORG_INSTANCE");
 err(()=>insertInstance(document_,{file:"a.vmf",fixupName:"9bad"}),"ORG_INSTANCE");
});

/* ------------------------------------------------------------------ */
/* integration against a real map                                      */
/* ------------------------------------------------------------------ */

test("the entity and organization engines compose on a real map",()=>{
 const document_=MapDocument.open(join(root,"fixtures/residential-living.vmf"));
 const before=document_.info().entityCount;
 // A semantic prop, a lighting rig, an array and a rename all in one session.
 const lamp=placePropSemantic(document_,{model:"models/props/lamp.mdl",
  modelInfo:{hullMin:[-8,-8,0],hullMax:[8,8,48],frontAxis:"+y"},
  supportZ:0,position:[0,0],faceDir:[1,0]});
 assert.equal(lamp.yaw,270);
 const rig=createLightingRig(document_,{lamps:[{origin:[0,0,96],brightness:260}]});
 assert.equal(rig.lampIds.length,1);
 const array=pasteSpecial(document_,[lamp.entityId],{count:2,offset:[64,0,0],
  incrementTargetnames:true});
 assert.equal(array.createdEntityIds.length,2);
 assert.equal(document_.info().entityCount,before+1+1+2);
 // Everything undone and redone without losing a single entity.
 const saved=document_.sha256;
 while(document_.undo());
 assert.equal(document_.info().entityCount,before);
 while(document_.redo());
 assert.equal(document_.sha256,saved);
});

test("a refused organization edit does not disturb the document",()=>{
 const document_=MapDocument.create();
 const point=placeEntity(document_,{classname:"prop_static",origin:[0,0,0]});
 const before=document_.sha256;
 const attempts=[
  ()=>transformObjects(document_,[point.entityId],{scale:0}),
  ()=>alignObjects(document_,[point.entityId],{axis:"w"}),
  ()=>flipObjects(document_,[point.entityId],{axis:"z"}),
  ()=>snapToGrid(document_,[point.entityId],0),
  ()=>pasteSpecial(document_,[point.entityId],{count:0}),
  ()=>createGroup(document_,[point.entityId]),
  ()=>fitCheck(document_,point.entityId)];
 for(const attempt of attempts)assert.throws(attempt);
 assert.equal(document_.sha256,before,"no refusal may alter the document");
});

function fitCheck(document_,id){
 // Helper that always refuses, to prove the loop above is exercising real errors.
 throw new VmfError("ORG_GROUP","intentional");
}

void fixtureBytes;
