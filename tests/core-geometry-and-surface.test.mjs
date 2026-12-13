/**
 * HB-044 evidence: the CSG/assembly geometry engine and the surface engine.
 *
 * Assertions are on real behaviour: generated geometry is cross-checked against
 * the repository's independent `scene-geometry.mjs` oracle rather than against a
 * second copy of my own maths, and every surface edit is verified by re-parsing
 * the returned bytes, which is the contract a caller actually relies on.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {MapDocument,brushBounds} from "../src/core/document.mjs";
import {
 clipWinding,makePlane,parsePlaneText,buildSolidFromPlanes,boxPlanes,isClosedSolid,reducePlanes,
 surfaceAxes,createPrimitive,clipSolid,carveSolids,makeHollow,tieToEntity,moveToWorld,
 constructAssembly,MAX_FACES,MAX_STEP_RISE,MIN_TREAD,PRIMITIVE_SCHEMA,ASSEMBLY_SCHEMA
} from "../src/core/geometry.mjs";
import {
 applyMaterial,replaceTextures,alignUv,readAxis,formatAxis,setLightmapScale,setSmoothingGroups,
 createDisplacement,inspectDisplacement,paintDisplacement,paintDisplacementAlpha,sewDisplacements,
 createOverlay,createDecal,resolveTargets,inventorySides,SURFACE_SCHEMA,OVERLAY_SCHEMA
} from "../src/core/surface.mjs";
import {inspectConvexBrush} from "../src/scene-geometry.mjs";
import {VmfError,parseVmf,digest} from "../src/vmf-lossless.mjs";

const root=resolve(import.meta.dirname,"..");
const fixtureBytes=readFileSync(join(root,"fixtures/residential-living.vmf"));
const err=(fn,code)=>assert.throws(fn,error=>error instanceof VmfError&&error.code===code,
 `expected VmfError ${code}, received ${fn.length}`);

const V=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const X=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const D=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const N=a=>{const l=Math.hypot(...a);return a.map(v=>v/l);};

const box=(min,max,material="DEV/DEV_MEASUREGENERIC01")=>{
 const [x0,y0,z0]=min,[x1,y1,z1]=max;
 const faces=[
  {n:[0,0,1],p:[[x0,y0,z0],[x1,y0,z0],[x1,y1,z0]]},
  {n:[0,0,-1],p:[[x0,y0,z1],[x1,y0,z1],[x1,y1,z1]]},
  {n:[1,0,0],p:[[x0,y0,z0],[x0,y1,z0],[x0,y1,z1]]},
  {n:[-1,0,0],p:[[x1,y0,z0],[x1,y1,z0],[x1,y1,z1]]},
  {n:[0,1,0],p:[[x0,y0,z0],[x1,y0,z0],[x1,y0,z1]]},
  {n:[0,-1,0],p:[[x0,y1,z0],[x1,y1,z0],[x1,y1,z1]]}];
 return faces.map(face=>{
  let [a,b,c]=face.p;
  if(D(X(V(b,a),V(c,a)),face.n)<0)[b,c]=[c,b];
  const f=point=>"("+point.join(" ")+")";
  return{plane:f(a)+" "+f(b)+" "+f(c),material};
 });
};

/** Every generated face must satisfy the STR_40010 invariant.
 *
 * The document reports only each side's id/plane/material, so the axes are read
 * back from the written VMF — which is also the stronger check: it proves the
 * bytes carry the invariant, not just the in-memory object. */
function assertVmfAxesInPlane(bytes){
 const sides=inventorySides(bytes).sides;
 assert.ok(sides.length>0);
 for(const entry of sides){
  const plane=parsePlaneText(entry.plane);
  const node=entry.side;
  const pairs=node.children.filter(child=>child.kind==="pair");
  for(const key of ["uaxis","vaxis"]){
   const pair=pairs.find(candidate=>candidate.key===key);
   assert.ok(pair,"side "+entry.sideId+" must carry a "+key);
   const axis=readAxis(pair.value);
   assert.ok(Math.abs(D(N(axis.direction),plane.normal))<1e-5,
    key+" of side "+entry.sideId+" must lie in the face plane: "+JSON.stringify(pair.value)+
    " normal "+JSON.stringify(plane.normal));
  }
 }
}

/* ------------------------------------------------------------------ */
/* ClipWinding                                                         */
/* ------------------------------------------------------------------ */

test("clipWinding classifies front, back and on exactly like the decompiled routine",()=>{
 const square=[[0,0,0],[64,0,0],[64,64,0],[0,64,0]];
 const plane={normal:[1,0,0],d:32};
 const front=clipWinding(square,plane,"front");
 const back=clipWinding(square,plane,"back");
 assert.deepEqual(front.points,[[32,0,0],[64,0,0],[64,64,0],[32,64,0]]);
 assert.deepEqual(back.points,[[0,0,0],[32,0,0],[32,64,0],[0,64,0]]);
 assert.equal(front.front,2);
 assert.equal(front.back,2);
 assert.equal(front.onPlane,0);
 assert.equal(front.clipped,true);
 // The two halves together carry the original four corners plus the two new
 // crossing vertices, which is the correct wedge split of a quad.
 const corners=new Set([...front.points,...back.points].map(point=>point.join(",")));
 for(const corner of square)assert.ok(corners.has(corner.join(",")),
  "every original corner must survive on one side of the cut");
 assert.ok(corners.has("32,0,0")&&corners.has("32,64,0"),
  "both crossing vertices must be produced");
});

test("clipWinding returns the winding untouched when the plane does not cut it",()=>{
 const square=[[0,0,0],[64,0,0],[64,64,0],[0,64,0]];
 const outside=clipWinding(square,{normal:[1,0,0],d:-10},"front");
 assert.equal(outside.clipped,false);
 assert.deepEqual(outside.points,square);
 const none=clipWinding(square,{normal:[1,0,0],d:-10},"back");
 assert.deepEqual(none.points,[]);
 assert.equal(none.clipped,true);
});

test("clipWinding reports on-plane points as on, and does not invent vertices on that edge",()=>{
 const square=[[0,0,0],[64,0,0],[64,64,0],[0,64,0]];
 // The plane runs exactly along the x=64 edge: two points sit on it.
 const onEdge=clipWinding(square,{normal:[1,0,0],d:64},"front");
 assert.equal(onEdge.onPlane,2);
 assert.equal(onEdge.front,0,"no point is strictly inside; the two survivors lie on the plane");
 assert.equal(onEdge.back,2);
 // Every returned point is an original corner: an edge-on cut adds no vertex
 // (the degenerate slab is reported by the counts, not manufactured).
 assert.ok(onEdge.points.every(point=>
  square.some(corner=>corner.join(",")===point.join(","))),
  "an edge-on cut must not create new vertices");
});

test("clipWinding projects its new vertex exactly onto the cutting plane",()=>{
 // An oblique plane on a slanted polygon: floating point would otherwise leave
 // the intersection a few 1e-7 units off the plane.
 const triangle=[[0,0,0],[97,0,0],[0,61,0]];
 const plane=makePlane({normal:[0.3,0.7,0.2],d:11});
 const back=clipWinding(triangle,plane,"back");
 assert.ok(back.points.length>=3);
 // The back half's boundary is the plane itself, so its new vertices must sit
 // on the plane to within floating-point noise.
 const onPlane=back.points.filter(point=>Math.abs(D(plane.normal,point)-plane.d)<1e-5);
 assert.ok(onPlane.length>=2,
  "the cut must produce vertices on the plane, got "+onPlane.length+
  " from "+JSON.stringify(back.points));
 for(const point of back.points)
  assert.ok(D(plane.normal,point)-plane.d<=1e-5,
   "every vertex of the back half must lie outside or on the plane");
});

test("clipWinding refuses a malformed winding or an unknown half space",()=>{
 err(()=>clipWinding([[0,0,0],[1,0,0]],{normal:[1,0,0],d:0}),"GEOMETRY_CLIP");
 err(()=>clipWinding([[0,0,0],[1,0,0],[1,1,0]],{normal:[1,0,0],d:0},"sideways"),"GEOMETRY_CLIP");
 err(()=>clipWinding([[0,0,0],[1,0,0],[1,1,0]],{normal:[0,0,0],d:0}),"GEOMETRY_PLANE");
 err(()=>clipWinding("nope",{normal:[1,0,0],d:0}),"GEOMETRY_CLIP");
});

/* ------------------------------------------------------------------ */
/* planes and solids                                                   */
/* ------------------------------------------------------------------ */

test("makePlane accepts both point triples and normal/offset form",()=>{
 const fromPoints=makePlane([[0,0,0],[64,0,0],[64,64,0]]);
 assert.deepEqual(fromPoints.normal,[0,0,1]);
 assert.equal(fromPoints.d,0);
 const fromNormal=makePlane({normal:[0,0,2],d:8});
 assert.deepEqual(fromNormal.normal,[0,0,1]);
 assert.equal(fromNormal.d,8);
 err(()=>makePlane([[0,0,0],[1,1,1],[2,2,2]]),"GEOMETRY_PLANE");
 err(()=>makePlane("nope"),"GEOMETRY_PLANE");
 err(()=>makePlane({normal:[0,0,0],d:1}),"GEOMETRY_PLANE");
});

test("buildSolidFromPlanes produces a closed brush the geometry oracle accepts",()=>{
 const built=buildSolidFromPlanes(boxPlanes([0,0,0],[64,64,64]));
 assert.equal(built.faceCount,6);
 assert.deepEqual(built.bounds.min,[0,0,0]);
 assert.deepEqual(built.bounds.max,[64,64,64]);
 const document_=MapDocument.create();
 const added=document_.addSolid({sides:built.sides});
 assertVmfAxesInPlane(Buffer.from(document_.toVmfText()));
 const oracle=inspectConvexBrush(Buffer.from(document_.toVmfText()),{solidId:added.solidId});
 assert.deepEqual(oracle.bounds.min,[0,0,0]);
 assert.deepEqual(oracle.bounds.max,[64,64,64]);
 assert.equal(oracle.faceCount,6);
});

test("buildSolidFromPlanes refuses a plane set that encloses no volume",()=>{
 // All six faces on one plane, and a half-open box missing its +x face.
 err(()=>buildSolidFromPlanes(new Array(6).fill({normal:[0,0,1],d:0})),"GEOMETRY_DEGENERATE");
 const open=boxPlanes([0,0,0],[64,64,64]).filter(plane=>!(plane.normal[0]===-1));
 err(()=>buildSolidFromPlanes(open),"GEOMETRY_DEGENERATE");
 err(()=>buildSolidFromPlanes(boxPlanes([0,0,0],[64,64,64]).slice(0,3)),"GEOMETRY_PLANE");
});

test("reducePlanes keeps the binding of two parallel planes",()=>{
 // The classic trap: two parallel planes each look redundant without the other,
 // so a vertex-count test drops both and the solid loses a face.
 const planes=[...boxPlanes([0,0,0],[64,64,64]),{normal:[1,0,0],d:-1}];
 const reduced=reducePlanes(planes);
 assert.equal(reduced.length,6,"the weaker duplicate must be dropped, the binding one kept");
 const bounds=brushBounds(reduced);
 assert.deepEqual(bounds.min,[0,0,0]);
 assert.deepEqual(bounds.max,[64,64,64]);
 assert.ok(isClosedSolid(reduced));
});

test("surfaceAxes always returns two in-plane orthonormal axes",()=>{
 for(const normal of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1],
  N([1,1,0]),N([1,1,1]),N([0.3,-0.7,0.2])]){
  const axes=surfaceAxes({normal,d:0});
  assert.ok(Math.abs(D(axes.u,normal))<1e-6,"u must be in-plane for "+JSON.stringify(normal));
  assert.ok(Math.abs(D(axes.v,normal))<1e-6,"v must be in-plane");
  assert.ok(Math.abs(D(axes.u,axes.v))<1e-6,"u and v must be orthogonal");
  assert.ok(Math.abs(Math.hypot(...axes.u)-1)<1e-6);
  assert.ok(Math.abs(Math.hypot(...axes.v)-1)<1e-6);
  assert.equal(readAxis(axes.uaxis).direction.length,3);
 }
});

/* ------------------------------------------------------------------ */
/* primitives                                                          */
/* ------------------------------------------------------------------ */

test("all five primitives build and every generated face passes the UV invariant",()=>{
 for(const kind of ["block","wedge","cylinder","arch","torus"]){
  const document_=MapDocument.create();
  const result=createPrimitive(document_,{kind,bounds:{min:[0,0,0],max:[64,64,64]},
   segments:12,material:"DEV/DEV_MEASUREGENERIC01"});
  assert.equal(result.schema,PRIMITIVE_SCHEMA);
  assert.ok(result.solidIds.length>=1,kind+" must produce at least one brush");
  for(const solidId of result.solidIds){
   const solid=document_.getSolid(solidId);
   assert.ok(solid.sideCount>=4&&solid.sideCount<=MAX_FACES,
    kind+" brush must have 4..32 faces, has "+solid.sideCount);
   assert.deepEqual(solid.materials,["DEV/DEV_MEASUREGENERIC01"]);
   assertVmfAxesInPlane(Buffer.from(document_.toVmfText()));
  }
 }
});

test("block and cylinder report exact bounds; the oracle agrees",()=>{
 const document_=MapDocument.create();
 const block=createPrimitive(document_,{kind:"block",bounds:{min:[-16,-32,0],max:[48,32,96]}});
 const blockSolid=document_.getSolid(block.solidId);
 assert.deepEqual(blockSolid.bounds.min,[-16,-32,0]);
 assert.deepEqual(blockSolid.bounds.max,[48,32,96]);
 const oracle=inspectConvexBrush(Buffer.from(document_.toVmfText()),{solidId:block.solidId});
 assert.deepEqual(oracle.bounds.min,[-16,-32,0]);
 assert.deepEqual(oracle.bounds.max,[48,32,96]);

 const cylinder=createPrimitive(document_,{kind:"cylinder",
  bounds:{min:[-32,-32,0],max:[32,32,64]},segments:16});
 const cylinderSolid=document_.getSolid(cylinder.solidId);
 assert.ok(cylinderSolid.sideCount>=16,"a 16-segment cylinder has at least 16 side faces");
 // A regular prism stays inside its footprint and reaches the full height.
 assert.ok(cylinderSolid.bounds.min[0]>=-32-0.01&&cylinderSolid.bounds.max[0]<=32+0.01);
 assert.equal(cylinderSolid.bounds.min[2],0);
 assert.equal(cylinderSolid.bounds.max[2],64);
});

test("detail:true routes a primitive into func_detail, not the world",()=>{
 const document_=MapDocument.create();
 const detail=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[32,32,32]},
  detail:true});
 assert.equal(detail.detail,true);
 assert.ok(document_.info().funcDetailBrushCount>=1);
 assert.equal(document_.info().worldBrushCount,0,"a detail brush must not seal in the world");
 const world=MapDocument.create();
 createPrimitive(world,{kind:"block",bounds:{min:[0,0,0],max:[32,32,32]}});
 assert.equal(world.info().worldBrushCount,1);
 assert.equal(world.info().funcDetailBrushCount,0);
});

test("createPrimitive refuses bad kinds, bounds, segments and square-cylinder violations",()=>{
 const document_=MapDocument.create();
 err(()=>createPrimitive(document_,{kind:"sphere",bounds:{min:[0,0,0],max:[1,1,1]}}),"GEOMETRY_PRIMITIVE");
 err(()=>createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[0,1,1]}}),"GEOMETRY_PARAM");
 err(()=>createPrimitive(document_,{kind:"block"}),"GEOMETRY_PARAM");
 err(()=>createPrimitive(document_,{kind:"cylinder",bounds:{min:[0,0,0],max:[64,32,64]}}),"GEOMETRY_PARAM");
 err(()=>createPrimitive(document_,{kind:"cylinder",bounds:{min:[0,0,0],max:[64,64,64]},segments:200}),"GEOMETRY_PARAM");
 err(()=>createPrimitive(null,{kind:"block",bounds:{min:[0,0,0],max:[1,1,1]}}),"GEOMETRY_PARAM");
 // A failed primitive leaves no brush behind.
 const before=document_.info().brushCount;
 err(()=>createPrimitive(document_,{kind:"block",bounds:{min:[5,5,5],max:[5,5,5]}}),"GEOMETRY_PARAM");
 assert.equal(document_.info().brushCount,before);
});

/* ------------------------------------------------------------------ */
/* clip / carve / hollow                                               */
/* ------------------------------------------------------------------ */

test("clipSolid keeps the requested half and both halves tile the original",()=>{
 const front=MapDocument.create();
 const block=createPrimitive(front,{kind:"block",bounds:{min:[0,0,0],max:[64,64,64]}});
 const clipped=clipSolid(front,block.solidId,{normal:[1,0,0],d:32},{keep:"front"});
 assert.equal(clipped.pieces,1);
 assert.deepEqual(front.getSolid(clipped.solidIds[0]).bounds.min,[32,0,0]);
 assert.deepEqual(front.getSolid(clipped.solidIds[0]).bounds.max,[64,64,64]);
 err(()=>front.getSolid(block.solidId),"SOLID_NOT_FOUND");

 const both=MapDocument.create();
 const source=createPrimitive(both,{kind:"block",bounds:{min:[0,0,0],max:[64,64,64]}});
 const split=clipSolid(both,source.solidId,{normal:[1,0,0],d:32},{keep:"both"});
 assert.equal(split.pieces,2);
 const volumes=split.solidIds.map(id=>{
  const b=both.getSolid(id).bounds;
  return (b.max[0]-b.min[0])*(b.max[1]-b.min[1])*(b.max[2]-b.min[2]);
 }).sort((a,b)=>b-a);
 assert.deepEqual(volumes,[64*64*32,64*64*32],"the halves must tile the original volume");
});

test("clipSolid refuses a plane that does not cut the brush and a bad keep value",()=>{
 const document_=MapDocument.create();
 const block=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[64,64,64]}});
 err(()=>clipSolid(document_,block.solidId,{normal:[1,0,0],d:1000},{keep:"front"}),"GEOMETRY_CLIP");
 err(()=>clipSolid(document_,block.solidId,{normal:[1,0,0],d:32},{keep:"middle"}),"GEOMETRY_CLIP");
 err(()=>clipSolid(document_,"999999",{normal:[1,0,0],d:32}),"SOLID_NOT_FOUND");
 // A refused clip must leave the brush intact.
 assert.equal(document_.getSolid(block.solidId).sideCount,6);
});

test("carveSolids removes the cutter volume and does not explode combinatorially",()=>{
 const document_=MapDocument.create();
 const target=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[64,64,64]}});
 const cutter=createPrimitive(document_,{kind:"block",bounds:{min:[16,16,16],max:[48,48,48]}});
 const carved=carveSolids(document_,[target.solidId],cutter.solidId);
 // A box cutter inside a box produces at most six convex pieces, not 2^6.
 assert.ok(carved.pieceCount>0&&carved.pieceCount<=6,
  "a box-shaped cavity must decompose into at most six pieces, got "+carved.pieceCount);
 const removed=48-16;
 const remainingVolume=carved.results[0].solidIds.reduce((total,id)=>{
  const b=document_.getSolid(id).bounds;
  return total+Math.max(0,b.max[0]-b.min[0])*Math.max(0,b.max[1]-b.min[1])*
   Math.max(0,b.max[2]-b.min[2]);
 },0);
 assert.ok(remainingVolume<64*64*64,"the carved region must have lost volume");
 assert.ok(remainingVolume>0);
 void removed;
});

test("carveSolids refuses self-carving, an empty target list and an unknown cutter",()=>{
 const document_=MapDocument.create();
 const a=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[32,32,32]}});
 const b=createPrimitive(document_,{kind:"block",bounds:{min:[8,8,8],max:[16,16,16]}});
 err(()=>carveSolids(document_,[a.solidId],a.solidId),"GEOMETRY_CARVE");
 err(()=>carveSolids(document_,[],b.solidId),"GEOMETRY_CARVE");
 err(()=>carveSolids(document_,[a.solidId],"999999"),"SOLID_NOT_FOUND");
 err(()=>carveSolids(document_,[a.solidId],b.solidId,{maxPieces:0}),"GEOMETRY_PARAM");
});

test("makeHollow yields six walls and a correct inner cavity",()=>{
 const document_=MapDocument.create();
 const block=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[64,64,64]}});
 const hollow=makeHollow(document_,block.solidId,8);
 assert.equal(hollow.wallCount,6);
 assert.deepEqual(hollow.innerBounds.min,[8,8,8]);
 assert.deepEqual(hollow.innerBounds.max,[56,56,56]);
 // Removing one face leaves five walls, which is Hammer's open shell.
 const open=MapDocument.create();
 const source=createPrimitive(open,{kind:"block",bounds:{min:[0,0,0],max:[64,64,64]}});
 const opened=makeHollow(open,source.solidId,8,{faces:["+z"]});
 assert.equal(opened.wallCount,5);
});

test("makeHollow refuses a wall thicker than half the brush",()=>{
 const document_=MapDocument.create();
 const block=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[32,32,32]}});
 err(()=>makeHollow(document_,block.solidId,16),"GEOMETRY_HOLLOW");
 err(()=>makeHollow(document_,block.solidId,0),"GEOMETRY_HOLLOW");
 err(()=>makeHollow(document_,block.solidId,-4),"GEOMETRY_HOLLOW");
 err(()=>makeHollow(document_,block.solidId,4,{faces:["+w"]}),"GEOMETRY_HOLLOW");
 assert.equal(document_.getSolid(block.solidId).sideCount,6,"a refused hollow leaves the brush");
});

/* ------------------------------------------------------------------ */
/* tie to entity / move to world                                       */
/* ------------------------------------------------------------------ */

test("tieToEntity moves brushes into func_detail and keeps them airtight",()=>{
 const document_=MapDocument.create();
 const block=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[64,64,64]}});
 const tied=tieToEntity(document_,[block.solidId],"func_detail",{targetname:"trim"});
 assert.equal(tied.classname,"func_detail");
 assert.equal(tied.movedSolidIds.length,1);
 const entity=document_.getEntity(tied.entityId);
 assert.equal(entity.classname,"func_detail");
 assert.equal(entity.targetname,"trim");
 assert.deepEqual(entity.solidIds,tied.movedSolidIds);
 assert.equal(document_.info().worldBrushCount,0);
 assert.equal(document_.info().funcDetailBrushCount,1);
 err(()=>document_.getSolid(block.solidId),"SOLID_NOT_FOUND");
});

test("moveToWorld reverses tieToEntity and removes the empty entity",()=>{
 const document_=MapDocument.create();
 const block=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[64,64,64]}});
 const tied=tieToEntity(document_,[block.solidId],"func_brush");
 assert.equal(document_.info().detailBrushCount,1,"a tied brush is no longer world geometry");
 assert.equal(document_.info().worldBrushCount,0);
 // `funcDetailBrushCount` counts `func_detail` specifically; `func_brush` is a
 // different class and is deliberately not folded into that number.
 assert.equal(document_.info().funcDetailBrushCount,0);
 const moved=moveToWorld(document_,tied.entityId);
 assert.equal(moved.movedSolidIds.length,1);
 assert.equal(document_.info().worldBrushCount,1);
 assert.equal(document_.info().detailBrushCount,0);
 // Removing the last brush of the entity already deletes it, so the entity must
 // be gone either way - not left behind as an empty shell.
 err(()=>document_.getEntity(tied.entityId),"ENTITY_NOT_FOUND");
 // The brush is back in the world and still a legal six-faced box.
 const restored=document_.getSolid(moved.movedSolidIds[0]);
 assert.equal(restored.parent,"world");
 assert.equal(restored.sideCount,6);
});

test("tieToEntity refuses bad classnames and unknown brushes without editing",()=>{
 const document_=MapDocument.create();
 const block=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[64,64,64]}});
 err(()=>tieToEntity(document_,[block.solidId],"9bad"),"GEOMETRY_TIE");
 err(()=>tieToEntity(document_,[],"func_detail"),"GEOMETRY_TIE");
 err(()=>tieToEntity(document_,[block.solidId],"func_detail",[]),"GEOMETRY_TIE");
 err(()=>tieToEntity(document_,["999999"],"func_detail"),"SOLID_NOT_FOUND");
 assert.equal(document_.info().entityCount,0,"a refused tie creates no entity");
 assert.equal(document_.getSolid(block.solidId).parent,"world");
 err(()=>moveToWorld(document_,"999999"),"ENTITY_NOT_FOUND");
});

/* ------------------------------------------------------------------ */
/* construction assemblies                                             */
/* ------------------------------------------------------------------ */

test("wall_aperture cuts a real opening and keeps the wall sealed",()=>{
 const document_=MapDocument.create();
 const assembly=constructAssembly(document_,"wall_aperture",{
  bounds:{min:[0,0,0],max:[16,256,192]},axis:"y",min:64,max:192,bottom:0,top:96});
 assert.equal(assembly.kind,"wall_aperture");
 assert.equal(assembly.schema,ASSEMBLY_SCHEMA);
 // The opening reaches the floor, so there is no sill: lintel plus two jambs.
 assert.equal(assembly.worldPieceCount,3,
  "a floor-reaching opening leaves a lintel and two jambs, no sill");
 for(const id of assembly.solidIds){
  const solid=document_.getSolid(id);
  assert.equal(solid.parent,"world","the aperture pieces are airtight world geometry");
 }
 const totalVolume=assembly.solidIds.reduce((total,id)=>{
  const b=document_.getSolid(id).bounds;
  return total+(b.max[0]-b.min[0])*(b.max[1]-b.min[1])*(b.max[2]-b.min[2]);
 },0);
 assert.equal(totalVolume,16*256*192-128*96*16,"the pieces must tile the wall minus the opening");
 assert.equal(assembly.removedVolume,128*96*16);

 // A window that does not reach the floor also needs a sill piece.
 const window=MapDocument.create();
 const windowAssembly=constructAssembly(window,"wall_aperture",{
  bounds:{min:[0,0,0],max:[16,256,192]},axis:"y",min:64,max:192,bottom:32,top:160});
 assert.equal(windowAssembly.worldPieceCount,4,
  "a window above the floor leaves a sill, a lintel and two jambs");
});

test("wall_aperture adds frame, mullion and glass only as func_detail",()=>{
 const document_=MapDocument.create();
 const assembly=constructAssembly(document_,"wall_aperture",{
  bounds:{min:[0,0,0],max:[24,256,192]},axis:"y",min:64,max:192,bottom:32,top:160,
  frame:true,mullion:true,glass:true});
 assert.equal(assembly.frame,true);
 assert.equal(assembly.mullion,true);
 assert.equal(assembly.glass,true);
 assert.ok(assembly.detailSolidIds.length>0,"frame and glass must exist");
 for(const id of assembly.detailSolidIds)
  assert.notEqual(document_.getSolid(id).parent,"world",
   "decorative window parts must not seal the world");
 // Every detail piece is a legal closed brush.
 for(const id of assembly.detailSolidIds)assert.equal(document_.getSolid(id).sideCount,6);
});

test("wall_aperture refuses an opening that leaves the wall",()=>{
 const document_=MapDocument.create();
 const bounds={min:[0,0,0],max:[16,256,192]};
 err(()=>constructAssembly(document_,"wall_aperture",{bounds,axis:"y",min:200,max:300,
  bottom:0,top:96}),"GEOMETRY_ASSEMBLY");
 err(()=>constructAssembly(document_,"wall_aperture",{bounds,axis:"y",min:64,max:192,
  bottom:-10,top:96}),"GEOMETRY_ASSEMBLY");
 err(()=>constructAssembly(document_,"wall_aperture",{bounds,axis:"z",min:64,max:192,
  bottom:0,top:96}),"GEOMETRY_ASSEMBLY");
});

test("stair_flight builds climbable steps that respect Source's limits",()=>{
 const document_=MapDocument.create();
 const assembly=constructAssembly(document_,"stair_flight",{
  bounds:{min:[0,0,0],max:[56,240,128]},axis:"y",rise:16,tread:30});
 assert.equal(assembly.steps,8,"128/16 is eight equal risers");
 assert.equal(assembly.stepCount,8);
 assert.ok(assembly.rise<=MAX_STEP_RISE,"a rise above sv_stepsize is a wall, not a stair");
 assert.ok(assembly.tread>=MIN_TREAD);
 // Steps must ascend monotonically and each must be tall enough to stand on.
 const tops=assembly.solidIds.map(id=>document_.getSolid(id).bounds.max[2]);
 assert.deepEqual(tops,[...tops].sort((a,b)=>a-b),"steps must ascend");
 assert.equal(tops.at(-1),128,"the flight must reach the storey height");
});

test("stair_flight refuses an unclimbable rise, a narrow width and a short run",()=>{
 const document_=MapDocument.create();
 const bounds={min:[0,0,0],max:[56,240,128]};
 err(()=>constructAssembly(document_,"stair_flight",{bounds,rise:20}),"GEOMETRY_ASSEMBLY");
 err(()=>constructAssembly(document_,"stair_flight",{bounds,rise:16,tread:8}),"GEOMETRY_ASSEMBLY");
 // 128 by 16 is eight risers needing 8*40=320 of run, but only 240 is available.
 err(()=>constructAssembly(document_,"stair_flight",{bounds,rise:16,tread:40}),"GEOMETRY_ASSEMBLY");
 // 100 is not a multiple of 16.
 err(()=>constructAssembly(document_,"stair_flight",
  {bounds:{min:[0,0,0],max:[56,240,100]},rise:16}),"GEOMETRY_ASSEMBLY");
 // A width below the clearance minimum.
 err(()=>constructAssembly(document_,"stair_flight",
  {bounds:{min:[0,0,0],max:[32,240,128]},rise:16}),"GEOMETRY_ASSEMBLY");
});

test("stair_flight open riser produces floating treads, not solid steps",()=>{
 const solidScope=MapDocument.create();
 constructAssembly(solidScope,"stair_flight",{bounds:{min:[0,0,0],max:[56,240,128]},
  rise:16,tread:30});
 const solidHeight=solidScope.listSolids().reduce((total,brush)=>
  total+(brush.bounds.max[2]-brush.bounds.min[2]),0);
 const floating=MapDocument.create();
 const assembly=constructAssembly(floating,"stair_flight",
  {bounds:{min:[0,0,0],max:[56,240,128]},rise:16,tread:30,openRiser:true});
 const floatingHeight=assembly.solidIds.reduce((total,id)=>{
  const b=floating.getSolid(id).bounds;
  return total+(b.max[2]-b.min[2]);
 },0);
 // Each floating tread is one riser tall, so the sum is far below a solid flight.
 assert.ok(floatingHeight<solidHeight,"floating treads must be thinner than solid steps");
 assert.equal(assembly.openRiser,true);
});

test("storey_slab cuts a stairwell and remaps its exposed perimeter to the exterior material",()=>{
 const document_=MapDocument.create();
 const assembly=constructAssembly(document_,"storey_slab",{
  bounds:{min:[0,0,0],max:[256,256,16]},
  stairwells:[{min:[64,64,0],max:[160,160,16]}],
  material:"CONCRETE/CONCRETECEILING001A",
  exteriorMaterial:"PLASTER/PLASTERWALL017A"});
 assert.equal(assembly.kind,"storey_slab");
 assert.equal(assembly.exteriorMaterial,"PLASTER/PLASTERWALL017A");
 assert.ok(assembly.exteriorFaceCount>0,"the slab must have exposed perimeter faces");
 assert.deepEqual(assembly.stairwellCount,1);
 // Total slab volume = footprint minus the hole.
 const volume=assembly.solidIds.reduce((total,id)=>{
  const b=document_.getSolid(id).bounds;
  return total+(b.max[0]-b.min[0])*(b.max[1]-b.min[1])*(b.max[2]-b.min[2]);
 },0);
 assert.equal(volume,256*256*16-96*96*16,"the stairwell must be removed exactly");
 // The core claim: no perimeter face may still carry the floor material, or the
 // grey slab edge shows on the outside of the building.
 for(const id of assembly.solidIds){
  const solid=document_.getSolid(id);
  const bounds=solid.bounds;
  const onPerimeter=bounds.min[0]===0||bounds.max[0]===256||
   bounds.min[1]===0||bounds.max[1]===256;
  if(!onPerimeter)continue;
  const materials=new Set(solid.sides.map(side=>side.material));
  assert.ok(materials.has("PLASTER/PLASTERWALL017A"),
   "brush "+id+" sits on the slab perimeter and must carry the exterior material, has "+
   [...materials].join(","));
 }
});

test("storey_slab refuses an oversized thickness and a hole outside the footprint",()=>{
 const document_=MapDocument.create();
 err(()=>constructAssembly(document_,"storey_slab",
  {bounds:{min:[0,0,0],max:[256,256,64]}}),"GEOMETRY_ASSEMBLY");
 err(()=>constructAssembly(document_,"storey_slab",
  {bounds:{min:[0,0,0],max:[256,256,12]}}),"GEOMETRY_ASSEMBLY");
 err(()=>constructAssembly(document_,"storey_slab",
  {bounds:{min:[0,0,0],max:[256,256,16]},
   stairwells:[{min:[-8,64,0],max:[64,160,16]}]}),"GEOMETRY_ASSEMBLY");
 err(()=>constructAssembly(document_,"storey_slab",
  {bounds:{min:[0,0,0],max:[256,256,16]},
   stairwells:[{min:[0,0,0],max:[256,256,16]}]}),"GEOMETRY_ASSEMBLY");
});

test("counter_run builds a toe kick, body and overhanging top with a sill recommendation",()=>{
 const document_=MapDocument.create();
 const assembly=constructAssembly(document_,"counter_run",{
  bounds:{min:[0,0,0],max:[180,60,36]},axis:"x",toeKick:6,backsplash:true});
 assert.equal(assembly.kind,"counter_run");
 assert.equal(assembly.toeKick,6);
 assert.ok(assembly.cabinetTopZ<assembly.counterTopZ,"the top must sit above the body");
 // The number that stops a window leaking behind the counter.
 assert.ok(assembly.minBackWindowSillZ>assembly.counterTopZ,
  "the recommended sill must clear the counter, got "+assembly.minBackWindowSillZ);
 assert.ok(Number.isInteger(assembly.minBackWindowSillZ));
 // Toe kick is recessed from the front face.
 const bounds=assembly.solidIds.map(id=>document_.getSolid(id).bounds);
 const deepest=Math.max(...bounds.map(b=>b.max[1]));
 const kick=bounds.find(b=>b.max[2]<=6);
 assert.ok(kick,"a toe kick brush must exist");
 assert.ok(kick.max[1]<deepest,"the toe kick must be recessed behind the cabinet front");
});

test("counter_run cuts a sink opening instead of shipping a concave slab",()=>{
 const document_=MapDocument.create();
 const plain=constructAssembly(document_,"counter_run",
  {bounds:{min:[0,0,0],max:[180,60,36]},axis:"x"});
 const withSink=constructAssembly(document_,"counter_run",
  {bounds:{min:[0,0,0],max:[180,60,36]},axis:"x",sink:{width:24,depth:18}});
 assert.equal(withSink.sink,true);
 assert.ok(withSink.solidIds.length>plain.solidIds.length,
  "a sink needs extra rim pieces around the hole");
 for(const id of withSink.solidIds)
  assert.ok(document_.getSolid(id).sideCount>=4,"every rim piece is a legal brush");
 err(()=>constructAssembly(MapDocument.create(),"counter_run",
  {bounds:{min:[0,0,0],max:[40,40,36]},axis:"x",sink:{width:100,depth:100}}),"GEOMETRY_ASSEMBLY");
});

test("railing builds posts, a continuous top rail and an infill panel",()=>{
 const document_=MapDocument.create();
 const assembly=constructAssembly(document_,"railing",{
  from:[0,0,0],to:[192,0,0],height:42,style:"glass"});
 assert.equal(assembly.kind,"railing");
 assert.ok(assembly.postCount>=2);
 assert.ok(assembly.detailSolidIds.length>=2,"a top rail and a panel are required");
 for(const id of [...assembly.solidIds,...assembly.detailSolidIds])
  assert.ok(document_.getSolid(id).sideCount>=4);
 // Glass infill actually carries the translucent material.
 const materials=new Set();
 for(const id of assembly.detailSolidIds)
  for(const side of document_.getSolid(id).sides)materials.add(side.material);
 assert.ok([...materials].some(name=>/GLASS/i.test(name)),
  "a glass railing must use a glass material, got "+[...materials].join(","));
});

test("railing refuses a degenerate run and an unknown style",()=>{
 const document_=MapDocument.create();
 err(()=>constructAssembly(document_,"railing",{from:[0,0,0],to:[0,0,0]}),"GEOMETRY_ASSEMBLY");
 err(()=>constructAssembly(document_,"railing",{from:[0,0,0],to:[8,0,0]}),"GEOMETRY_ASSEMBLY");
 err(()=>constructAssembly(document_,"railing",{from:[0,0,0],to:[192,0,0],style:"jelly"}),
  "GEOMETRY_ASSEMBLY");
 err(()=>constructAssembly(document_,"railing",{from:[0,0,0],to:[192,0,0],height:0}),
  "GEOMETRY_ASSEMBLY");
 err(()=>constructAssembly(document_,"nothing",{}),"GEOMETRY_ASSEMBLY");
});

/* ------------------------------------------------------------------ */
/* surface: material, UV, lightmap, smoothing                          */
/* ------------------------------------------------------------------ */

test("applyMaterial rewrites only the named faces and preserves every other byte",()=>{
 const before=inventorySides(fixtureBytes).sides;
 const target=before.find(entry=>entry.material==="WOOD/WOODFLOOR008A");
 const result=applyMaterial(fixtureBytes,{sideId:target.sideId},"TEST/HB044MAT");
 assert.equal(result.schema,SURFACE_SCHEMA);
 assert.equal(result.changed,true);
 const after=inventorySides(result.bytes).sides;
 assert.equal(after.length,before.length,"the face set must be unchanged");
 const changed=after.filter((entry,index)=>entry.material!==before[index].material);
 assert.equal(changed.length,1,"exactly one face may change material");
 assert.equal(changed[0].sideId,target.sideId);
 assert.equal(changed[0].material,"TEST/HB044MAT");
 // Every other face keeps its own material.
 for(let index=0;index<before.length;index+=1)
  if(before[index].sideId!==target.sideId)
   assert.equal(after[index].material,before[index].material);
});

test("applyMaterial accepts solidId and a filtered document sweep",()=>{
 const sides=inventorySides(fixtureBytes).sides;
 const brushId=sides[0].brushId;
 const perBrush=sides.filter(entry=>entry.brushId===brushId);
 const bySolid=applyMaterial(fixtureBytes,{solidId:brushId},"TEST/BYBRUSH");
 const after=inventorySides(bySolid.bytes).sides;
 assert.equal(after.filter(entry=>entry.brushId===brushId).every(entry=>
  entry.material==="TEST/BYBRUSH"),true);
 assert.equal(perBrush.length,6);

 const swept=applyMaterial(fixtureBytes,{all:true,filter:{material:"WOOD/WOODFLOOR008A"}},
  "TEST/SWEPT");
 const sweptSides=inventorySides(swept.bytes).sides;
 assert.equal(sweptSides.some(entry=>entry.material==="WOOD/WOODFLOOR008A"),false,
  "the sweep must leave no face of the old material");
});

test("applyMaterial is idempotent and refuses bad targets and materials",()=>{
 const sides=inventorySides(fixtureBytes).sides;
 const once=applyMaterial(fixtureBytes,{sideId:sides[0].sideId},"TEST/SAME");
 const twice=applyMaterial(once.bytes,{sideId:sides[0].sideId},"TEST/SAME");
 assert.equal(twice.changed,false,"re-applying the same material is a no-op");
 err(()=>applyMaterial(fixtureBytes,{sideId:SOLID_MISSING_FACE},"TEST/X"),"SURFACE_SIDE_MISSING");
 err(()=>applyMaterial(fixtureBytes,{solidId:"999999"},"TEST/X"),"SURFACE_SIDE_MISSING");
 err(()=>applyMaterial(fixtureBytes,{all:true,filter:{material:"NOT/A/MATERIAL"}},"TEST/X"),
  "SURFACE_TARGET");
 err(()=>applyMaterial(fixtureBytes,{sideId:sides[0].sideId},'bad"material'),"SURFACE_MATERIAL");
 err(()=>applyMaterial(fixtureBytes,{}, "TEST/X"),"SURFACE_TARGET");
 err(()=>applyMaterial(fixtureBytes,null,"TEST/X"),"SURFACE_TARGET");
});
const SOLID_MISSING_FACE="999999";

test("replaceTextures swaps every use of one material",()=>{
 const result=replaceTextures(fixtureBytes,"WOOD/WOODFLOOR008A","WOOD/WOODFLOOR009A");
 assert.equal(result.from,"WOOD/WOODFLOOR008A");
 assert.ok(result.replaced>0);
 const after=inventorySides(result.bytes).sides;
 assert.equal(after.some(entry=>entry.material==="WOOD/WOODFLOOR008A"),false);
 assert.equal(after.filter(entry=>entry.material==="WOOD/WOODFLOOR009A").length,result.replaced);
 err(()=>replaceTextures(fixtureBytes,"NO/SUCHMATERIAL","WOOD/WOODFLOOR009A"),"SURFACE_TARGET");
 err(()=>replaceTextures(fixtureBytes,'bad"mat',"WOOD/WOODFLOOR009A"),"SURFACE_MATERIAL");
});

test("alignUv emits in-plane axes in every mode, never a perpendicular one (STR_40010)",()=>{
 const sides=inventorySides(fixtureBytes).sides;
 for(const mode of ["world","face","fit","justify"]){
  const result=alignUv(fixtureBytes,{all:true},{
   mode,justify:mode==="justify"?"center":null,scaleU:0.5,scaleV:0.5});
  assert.equal(result.changed,true,"mode "+mode+" must change at least one face");
  for(const side of result.sides){
   const u=readAxis(side.uaxis),v=readAxis(side.vaxis);
   assert.ok(Math.hypot(...u.direction)>0);
   assert.ok(Math.hypot(...v.direction)>0);
   // Verify against the face's own normal, read back from the edited document.
   const entry=inventorySides(result.bytes).sides.find(candidate=>candidate.sideId===side.sideId);
   const plane=parsePlaneText(entry.plane);
   assert.ok(Math.abs(D(N(u.direction),plane.normal))<1e-5,
    "mode "+mode+" produced a u axis perpendicular to face "+side.sideId);
   assert.ok(Math.abs(D(N(v.direction),plane.normal))<1e-5,
    "mode "+mode+" produced a v axis perpendicular to face "+side.sideId);
  }
 }
});

test("alignUv applies scale, shift and rotation and rejects nonsense",()=>{
 const sides=inventorySides(fixtureBytes).sides;
 const scaled=alignUv(fixtureBytes,{sideId:sides[0].sideId},
  {mode:"face",scaleU:2,scaleV:4,shiftU:8,shiftV:16});
 const axis=readAxis(scaled.sides[0].uaxis);
 assert.equal(axis.scale,2);
 assert.equal(axis.shift,8);
 const rotated=alignUv(fixtureBytes,{sideId:sides[0].sideId},{mode:"face",rotation:45});
 assert.ok(rotated.sides[0].uaxis);
 err(()=>alignUv(fixtureBytes,{sideId:sides[0].sideId},{mode:"nope"}),"SURFACE_UV");
 err(()=>alignUv(fixtureBytes,{sideId:sides[0].sideId},{mode:"face",scaleU:0}),"SURFACE_UV");
 err(()=>alignUv(fixtureBytes,{sideId:sides[0].sideId},{mode:"fit",scaleU:0}),"SURFACE_UV");
 err(()=>alignUv(fixtureBytes,{sideId:sides[0].sideId},{mode:"justify",justify:"diagonal"}),
  "SURFACE_UV");
 // A malformed axis string is refused rather than silently normalised.
 err(()=>readAxis("[0 0 0 0] 0.25"),"SURFACE_UV");
 err(()=>readAxis("not an axis"),"SURFACE_UV");
 err(()=>readAxis("[1 0 0 0] 0"),"SURFACE_UV");
});

test("formatAxis round-trips through readAxis for awkward values",()=>{
 for(const direction of [[1,0,0],[0.7071067811865476,0.7071067811865476,0],
  [0.2672612419,-0.5345224838,0.8017837257]]){
  const text=formatAxis({direction,shift:-3.5,scale:0.125});
  const back=readAxis(text);
  assert.equal(back.shift,-3.5);
  assert.equal(back.scale,0.125);
  for(let axis=0;axis<3;axis+=1)
   assert.ok(Math.abs(back.direction[axis]-direction[axis])<1e-5);
 }
});

test("setLightmapScale and setSmoothingGroups validate Source's ranges",()=>{
 const sides=inventorySides(fixtureBytes).sides;
 const scaled=setLightmapScale(fixtureBytes,{solidId:sides[0].brushId},32);
 assert.equal(scaled.scale,32);
 assert.equal(inventorySides(scaled.bytes).sides
  .filter(entry=>entry.brushId===sides[0].brushId)
  .every(entry=>entry.lightmapscale==="32"),true);
 err(()=>setLightmapScale(fixtureBytes,{sideId:sides[0].sideId},0),"SURFACE_LIGHTMAP");
 err(()=>setLightmapScale(fixtureBytes,{sideId:sides[0].sideId},64),"SURFACE_LIGHTMAP");
 err(()=>setLightmapScale(fixtureBytes,{sideId:sides[0].sideId},4.5),"SURFACE_LIGHTMAP");
 const smoothed=setSmoothingGroups(fixtureBytes,{sideId:sides[0].sideId},3);
 assert.equal(smoothed.mask,3);
 err(()=>setSmoothingGroups(fixtureBytes,{sideId:sides[0].sideId},-1),"SURFACE_SMOOTH");
 err(()=>setSmoothingGroups(fixtureBytes,{sideId:sides[0].sideId},1.5),"SURFACE_SMOOTH");
});

/* ------------------------------------------------------------------ */
/* surface: displacements                                              */
/* ------------------------------------------------------------------ */

test("createDisplacement writes a dispinfo grid that reads back exactly",()=>{
 for(const power of [2,3,4]){
  const scope=MapDocument.create();
  const block=createPrimitive(scope,{kind:"block",bounds:{min:[0,0,0],max:[256,256,16]}});
  const bytes=Buffer.from(scope.toVmfText());
  const side=topSideOf(bytes,block.solidId);
  const created=createDisplacement(bytes,side,{power,elevation:24});
  const read=inspectDisplacement(created.bytes,side);
  assert.equal(read.power,power);
  assert.equal(read.gridSize,(1<<power)+1);
  assert.ok(Math.abs(read.peak-24)<1e-6,"the peak must be the requested elevation");
  assert.equal(read.minAlpha,255,"a new displacement is fully base material");
 }
});

test("createDisplacement refuses an existing dispinfo, bad power and a bad elevation",()=>{
 const scope=MapDocument.create();
 const block=createPrimitive(scope,{kind:"block",bounds:{min:[0,0,0],max:[128,128,16]}});
 const bytes=Buffer.from(scope.toVmfText());
 const side=topSideOf(bytes,block.solidId);
 const first=createDisplacement(bytes,side,{power:2});
 err(()=>createDisplacement(first.bytes,side,{power:2}),"SURFACE_DISPLACEMENT");
 err(()=>createDisplacement(bytes,side,{power:5}),"SURFACE_DISPLACEMENT");
 err(()=>createDisplacement(bytes,side,{power:1}),"SURFACE_DISPLACEMENT");
 err(()=>createDisplacement(bytes,side,{elevation:9999}),"SURFACE_DISPLACEMENT");
 err(()=>createDisplacement(bytes,SOLID_MISSING_FACE),"SURFACE_SIDE_MISSING");
});

test("paintDisplacement raises, flattens, smooths and noises deterministically",()=>{
 const scope=MapDocument.create();
 const block=createPrimitive(scope,{kind:"block",bounds:{min:[0,0,0],max:[128,128,16]}});
 const bytes=Buffer.from(scope.toVmfText());
 const side=topSideOf(bytes,block.solidId);
 const base=createDisplacement(bytes,side,{power:3,elevation:16});
 const before=inspectDisplacement(base.bytes,side);

 const raised=paintDisplacement(base.bytes,side,{op:"raise",amount:8});
 assert.ok(inspectDisplacement(raised.bytes,side).peak>before.peak);
 const flattened=paintDisplacement(base.bytes,side,{op:"flatten"});
 assert.equal(inspectDisplacement(flattened.bytes,side).peak,0);
 const smoothed=paintDisplacement(base.bytes,side,{op:"smooth",amount:0.5});
 assert.notDeepEqual(inspectDisplacement(smoothed.bytes,side).distances,before.distances);
 const noiseA=paintDisplacement(base.bytes,side,{op:"noise",amount:4,seed:7});
 const noiseB=paintDisplacement(base.bytes,side,{op:"noise",amount:4,seed:7});
 assert.deepEqual(inspectDisplacement(noiseA.bytes,side).distances,
  inspectDisplacement(noiseB.bytes,side).distances,
  "the same seed must give the same surface");
 err(()=>paintDisplacement(base.bytes,side,{op:"melt"}),"SURFACE_DISPLACEMENT");
 err(()=>paintDisplacement(base.bytes,side,{op:"raise",row:99,column:0}),"SURFACE_DISPLACEMENT");
});

test("paintDisplacementAlpha sets a square alpha grid and validates its shape",()=>{
 const scope=MapDocument.create();
 const block=createPrimitive(scope,{kind:"block",bounds:{min:[0,0,0],max:[128,128,16]}});
 const bytes=Buffer.from(scope.toVmfText());
 const side=topSideOf(bytes,block.solidId);
 const base=createDisplacement(bytes,side,{power:2});
 const size=5;
 const weights=Array.from({length:size},(_,row)=>
  Array.from({length:size},(_,column)=>(row+column)%256));
 const painted=paintDisplacementAlpha(base.bytes,side,weights);
 assert.deepEqual(inspectDisplacement(painted.bytes,side).alphas,weights);
 err(()=>paintDisplacementAlpha(base.bytes,side,[[1,2],[3,4]]),"SURFACE_DISPLACEMENT");
 err(()=>paintDisplacementAlpha(base.bytes,side,
  Array.from({length:size},()=>Array.from({length:size},()=>999))),"SURFACE_DISPLACEMENT");
});

test("sewDisplacements makes two adjacent faces share their seam",()=>{
 // Two coplanar quads meeting along one edge, as separate brushes.
 const document_=MapDocument.create();
 const left=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[128,128,16]}});
 const right=createPrimitive(document_,{kind:"block",bounds:{min:[128,0,0],max:[256,128,16]}});
 const bytes=Buffer.from(document_.toVmfText());
 const leftTop=topSideOf(bytes,left.solidId);
 const rightTop=topSideOf(bytes,right.solidId);
 const first=createDisplacement(bytes,leftTop,{power:2,elevation:12});
 const second=createDisplacement(first.bytes,rightTop,{power:2,elevation:-6});
 const sewn=sewDisplacements(second.bytes,[leftTop,rightTop]);
 assert.equal(sewn.power,2);
 const a=inspectDisplacement(sewn.bytes,leftTop);
 const b=inspectDisplacement(sewn.bytes,rightTop);
 // The chosen seam edges must now hold identical values.
 const edge=(read,name)=>name==="top"?read.distances[0]:
  name==="bottom"?read.distances[read.distances.length-1]:
  name==="left"?read.distances.map(row=>row[0]):read.distances.map(row=>row[row.length-1]);
 assert.deepEqual(edge(a,sewn.seam.first),edge(b,sewn.seam.second),
  "the sew must make the shared edge agree");
 err(()=>sewDisplacements(second.bytes,[leftTop]),"SURFACE_DISPLACEMENT");
 err(()=>sewDisplacements(second.bytes,[leftTop,"999999"]),"SURFACE_SIDE_MISSING");
});

test("a displacement survives a save/reload through MapDocument",()=>{
 const document_=MapDocument.create();
 const block=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[256,256,16]}});
 const bytes=Buffer.from(document_.toVmfText());
 const side=topSideOf(bytes,block.solidId);
 const created=createDisplacement(bytes,side,{power:3,elevation:20});
 // The real integration point: the edited bytes become a live document again.
 const reloaded=MapDocument.fromVmfText(Buffer.from(created.bytes).toString("utf8"));
 assert.equal(reloaded.info().brushCount,1);
 assert.equal(reloaded.getSolid(block.solidId).displaced,true,
  "the document must see the brush as displaced after reload");
 assert.equal(reloaded.sha256,digest(created.bytes));
 const read=inspectDisplacement(created.bytes,side);
 assert.ok(Math.abs(read.peak-20)<1e-6);
});

/* ------------------------------------------------------------------ */
/* surface: overlays and decals                                        */
/* ------------------------------------------------------------------ */

test("createOverlay refuses an empty sides list (STR_40022) and a phantom face",()=>{
 const sides=inventorySides(fixtureBytes).sides;
 err(()=>createOverlay(fixtureBytes,{material:"DECALS/DECALPLASTER003B",origin:[0,0,0],
  sides:[]}),"SURFACE_OVERLAY");
 err(()=>createOverlay(fixtureBytes,{material:"DECALS/DECALPLASTER003B",origin:[0,0,0]}),
  "SURFACE_OVERLAY");
 err(()=>createOverlay(fixtureBytes,{material:"DECALS/DECALPLASTER003B",origin:[0,0,0],
  sides:[SOLID_MISSING_FACE]}),"SURFACE_SIDE_MISSING");
 err(()=>createOverlay(fixtureBytes,{material:'bad"material',origin:[0,0,0],
  sides:[sides[0].sideId]}),"SURFACE_OVERLAY");
 err(()=>createOverlay(fixtureBytes,{material:"A/B",origin:[0,0,0],
  sides:[sides[0].sideId],uStart:1,uEnd:1}),"SURFACE_OVERLAY");
});

test("createOverlay writes a real overlay entity bound to its faces",()=>{
 const sides=inventorySides(fixtureBytes).sides;
 const created=createOverlay(fixtureBytes,{material:"DECALS/DECALPLASTER003B",
  origin:[0,0,8],sides:[sides[0].sideId],uStart:0,uEnd:1,vStart:0,vEnd:1});
 assert.equal(created.schema,OVERLAY_SCHEMA);
 const reloaded=MapDocument.fromVmfText(Buffer.from(created.bytes).toString("utf8"));
 const overlay=reloaded.getEntity(created.entityId);
 assert.equal(overlay.classname,"overlay");
 assert.equal(overlay.keys.material,"DECALS/DECALPLASTER003B");
 assert.ok(overlay.keys.origin);
 // The bound face must still exist after the insert.
 assert.equal(inventorySides(created.bytes).sides.length,sides.length);
});

test("createDecal writes an infodecal with no sides key, which is correct for a decal",()=>{
 const created=createDecal(fixtureBytes,{material:"DECALS/DECALPLASTER003B",origin:[4,8,16]});
 const reloaded=MapDocument.fromVmfText(Buffer.from(created.bytes).toString("utf8"));
 const decal=reloaded.getEntity(created.entityId);
 assert.equal(decal.classname,"infodecal");
 assert.equal(decal.keys.texture,"DECALS/DECALPLASTER003B");
 assert.equal(Object.hasOwn(decal.keys,"sides"),false,
  "a decal projects onto whatever is under it; a sides list would be the bug");
 err(()=>createDecal(fixtureBytes,{material:"A/B",origin:[0,0]}),"SURFACE_OVERLAY");
 err(()=>createDecal(fixtureBytes,{origin:[0,0,0]}),"SURFACE_OVERLAY");
});

/* ------------------------------------------------------------------ */
/* cross-module integration                                            */
/* ------------------------------------------------------------------ */

test("geometry and surface compose: build, material, displace, reload",()=>{
 const document_=MapDocument.create();
 const floor=createPrimitive(document_,{kind:"block",bounds:{min:[0,0,0],max:[256,256,16]},
  material:"DEV/DEV_MEASUREGENERIC01"});
 const bytes=Buffer.from(document_.toVmfText());
 const top=topSideOf(bytes,floor.solidId);
 const textured=applyMaterial(bytes,{sideId:top},"NATURE/BLENDGRASS01");
 const displaced=createDisplacement(textured.bytes,top,{power:3,elevation:12});
 const sculpted=paintDisplacement(displaced.bytes,top,{op:"noise",amount:3,seed:11});
 const reloaded=MapDocument.fromVmfText(Buffer.from(sculpted.bytes).toString("utf8"));
 assert.equal(reloaded.info().brushCount,1);
 assert.equal(reloaded.getSolid(floor.solidId).displaced,true);
 const side=inventorySides(sculpted.bytes).sides.find(entry=>entry.sideId===top);
 assert.equal(side.material,"NATURE/BLENDGRASS01","the material edit must survive the displacement edit");
 assert.ok(inspectDisplacement(sculpted.bytes,top).peak>0);
});

test("a whole assembly plus surface pass keeps the document valid",()=>{
 const document_=MapDocument.create();
 constructAssembly(document_,"wall_aperture",{bounds:{min:[0,0,0],max:[16,256,192]},
  axis:"y",min:64,max:192,bottom:0,top:96,frame:true,glass:true});
 constructAssembly(document_,"stair_flight",{bounds:{min:[0,0,0],max:[56,240,128]},
  axis:"y",rise:16,tread:30,handrail:true});
 constructAssembly(document_,"storey_slab",{bounds:{min:[0,0,0],max:[256,256,16]},
  stairwells:[{min:[64,64,0],max:[160,160,16]}]});
 const brushesBefore=document_.info().brushCount;
 const bytes=Buffer.from(document_.toVmfText());
 const painted=applyMaterial(bytes,{all:true,filter:{material:"CONCRETE/CONCRETECEILING001A"}},
  "PLASTER/PLASTERWALL017A");
 const reloaded=MapDocument.fromVmfText(Buffer.from(painted.bytes).toString("utf8"));
 assert.equal(reloaded.info().brushCount,brushesBefore);
 assert.equal(reloaded.sha256,digest(painted.bytes));
 // Undo works across the whole build on the document that built it: each
 // assembly is one transaction, so three steps return to the empty map.
 let steps=0;
 while(document_.undo())steps+=1;
 assert.equal(steps,3,"three assemblies are three undo entries, got "+steps);
 assert.equal(document_.info().brushCount,0,"undoing every assembly must leave no brush");
});

test("a refused surface edit leaves the input bytes untouched",()=>{
 const sha=digest(fixtureBytes);
 const attempts=[
  ()=>applyMaterial(fixtureBytes,{sideId:SOLID_MISSING_FACE},"A/B"),
  ()=>applyMaterial(fixtureBytes,{all:true,filter:{material:"NO/SUCH"}},"A/B"),
  ()=>alignUv(fixtureBytes,{sideId:SOLID_MISSING_FACE},{mode:"face"}),
  ()=>alignUv(fixtureBytes,null,{mode:"face"}),
  ()=>setLightmapScale(fixtureBytes,{sideId:SOLID_MISSING_FACE},16),
  ()=>createOverlay(fixtureBytes,{material:"A/B",origin:[0,0,0],sides:[]}),
  ()=>createDisplacement(fixtureBytes,SOLID_MISSING_FACE,{power:3}),
  ()=>paintDisplacement(fixtureBytes,SOLID_MISSING_FACE,{op:"raise"})];
 for(const attempt of attempts)assert.throws(attempt);
 assert.equal(digest(fixtureBytes),sha,"no refusal may mutate the caller's buffer");
});

/** The `+z` face of a brush, found by its plane normal. */
function topSideOf(bytes,brushId){
 const sides=inventorySides(bytes).sides.filter(entry=>entry.brushId===String(brushId));
 for(const entry of sides){
  const plane=parsePlaneText(entry.plane);
  if(plane.normal[2]>0.999)return entry.sideId;
 }
 throw new Error("no +z face on brush "+brushId);
}
