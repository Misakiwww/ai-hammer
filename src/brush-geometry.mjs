import { digest, parseVmf, VmfError } from "./vmf-lossless.mjs";
import { inspectConvexBrush } from "./scene-geometry.mjs";

// This is a deliberately bounded first piece of a native brush editor.
// A solid in an entity may have its own coordinate system; never treat it as world geometry.
const ownPairs=(node,key)=>node.children.filter(x=>x.kind==="pair"&&x.key===key);
const ownBlocks=(node,name)=>node.children.filter(x=>x.kind==="block"&&x.name===name);
function walkSolids(nodes,parent,found) {
  for(const node of nodes) {
    if(node.kind!=="block") continue;
    if(node.name==="solid")found.push({node,parent});
    walkSolids(node.children,node.name,found);
  }
}

export function listBrushes(bytes) {
  const parsed=parseVmf(bytes),found=[];
  walkSolids(parsed.nodes,"<root>",found);
  const ids=new Set();
  return found.map(({node,parent})=>{
    const identity=ownPairs(node,"id");
    if(identity.length!==1||!/^[0-9]+$/.test(identity[0].value))throw new VmfError("SOLID_ID","Missing or duplicate solid ID declaration");
    const id=identity[0].value;
    if(ids.has(id))throw new VmfError("DUPLICATE_SOLID_ID","Duplicate brush id "+id);
    ids.add(id);
    const sides=ownBlocks(node,"side");
    return {id,parent,sideCount:sides.length,displacement:sides.some(s=>ownBlocks(s,"dispinfo").length>0)};
  });
}

const numeric="[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?";
const matchPlane=new RegExp("^\\s*\\(\\s*("+numeric+")\\s+("+numeric+")\\s+("+numeric+")\\s*\\)\\s*\\(\\s*("+numeric+")\\s+("+numeric+")\\s+("+numeric+")\\s*\\)\\s*\\(\\s*("+numeric+")\\s+("+numeric+")\\s+("+numeric+")\\s*\\)\\s*$");
function decodePlane(plane) {
  const m=matchPlane.exec(plane);
  if(!m)throw new VmfError("UNSUPPORTED_PLANE","Plane is not a standard 3-point Source side");
  const numbers=m.slice(1).map(Number);
  if(numbers.some(x=>!Number.isFinite(x)||Math.abs(x)>16384))
    throw new VmfError("PLANE_RANGE","Plane component is out of range");
  const [a,b,c]=[numbers.slice(0,3),numbers.slice(3,6),numbers.slice(6,9)];
  const u=a.map((x,i)=>b[i]-x),v=a.map((x,i)=>c[i]-x);
  const cross=[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
  if(Math.hypot(...cross)<0.000001)throw new VmfError("DEGENERATE_FACE","Plane points are collinear");
  return [a,b,c];
}

function formatNumber(value) {
  if(!Number.isFinite(value)||Math.abs(value)>16384)throw new VmfError("GEOMETRY_OUT_OF_BOUNDS","Translated point outside Source world coordinates");
  const rounded=Math.round(value*1e6)/1e6;
  return Object.is(rounded,-0)?"0":String(rounded);
}
function ensureDelta(delta) {
  if(!Array.isArray(delta)||delta.length!==3||delta.some(v=>typeof v!=="number"||!Number.isFinite(v)||Math.abs(v)>512))
    throw new VmfError("INVALID_TRANSLATION","Finite 3D delta, max 512 units per axis, required");
  if(delta.every(v=>v===0))throw new VmfError("NO_CHANGE","No movement requested");
}
function chooseSolid(parsed,solidId) {
  if(!/^[0-9]{1,16}$/.test(solidId??""))throw new VmfError("SOLID_ID","A decimal brush ID is mandatory");
  const found=[];walkSolids(parsed.nodes,"<root>",found);
  const candidates=found.filter(x=>ownPairs(x.node,"id").some(k=>k.value===solidId));
  if(candidates.length!==1)throw new VmfError("BRUSH_ID_AMBIGUOUS","Brush ID missing or duplicated");
  const {node,parent}=candidates[0];
  if(parent!=="world")throw new VmfError("BRUSH_OWNER_UNSUPPORTED","Only directly world-owned solids are mutable");
  return node;
}
export function previewBrushTranslation(bytes,{solidId,delta,expectedSourceSha256}={}) {
  if(!/^[a-f0-9]{64}$/.test(expectedSourceSha256??""))throw new VmfError("EXPECTED_HASH_REQUIRED","Bind map to exact source SHA");
  const beforeHash=digest(bytes);
  if(beforeHash!==expectedSourceSha256)throw new VmfError("SOURCE_CONFLICT","Map changed after plan");
  ensureDelta(delta);
  const parsed=parseVmf(bytes);
  if(!Buffer.from(parsed.text,"utf8").equals(Buffer.from(bytes)))throw new VmfError("ENCODING_ROUNDTRIP","Reject ambiguous text encoding");
  const all=listBrushes(bytes);
  const eligible=all.filter(x=>x.id===solidId);
  if(eligible.length!==1)throw new VmfError("BRUSH_ID_AMBIGUOUS","Brush ID missing or duplicated");
  if(eligible[0].displacement)throw new VmfError("DISPLACEMENT_UNSUPPORTED","Moving displacement brushes requires full terrain support");
  const target=chooseSolid(parsed,solidId);
  const sides=ownBlocks(target,"side");
  if(sides.length<4||sides.length>64)throw new VmfError("BRUSH_FACES_UNSUPPORTED","Expected 4 to 64 plane sides");
  const edits=[],sideIds=new Set();
  for(const side of sides) {
    const id=ownPairs(side,"id");
    if(id.length!==1||!/^[0-9]+$/.test(id[0].value)||sideIds.has(id[0].value))
      throw new VmfError("SIDE_ID","Each side requires unique numeric id");
    sideIds.add(id[0].value);
    const plane=ownPairs(side,"plane");
    if(plane.length!==1)throw new VmfError("PLANE_AMBIGUOUS","Every side requires exactly one plane");
    if(parsed.text[plane[0].valueSpan[0]]!=='"'||parsed.text[plane[0].valueSpan[1]-1]!=='"')
      throw new VmfError("PLANE_NOT_QUOTED","Unsupported unquoted plane");
    const points=decodePlane(plane[0].value);
    const translated=points.map(p=>p.map((v,i)=>formatNumber(v+delta[i])));
    const value=translated.map(p=>"("+p.join(" ")+")").join(" ");
    edits.push({span:plane[0].valueSpan,before:plane[0].value,after:value,sideId:id[0].value});
  }
  let text=parsed.text;
  // Apply from the end: original spans remain valid, and all unmodified content is preserved.
  for(const e of [...edits].sort((a,b)=>b.span[0]-a.span[0])) {
    text=text.slice(0,e.span[0])+'"'+e.after+'"'+text.slice(e.span[1]);
  }
  const output=Buffer.from(text,"utf8");
  const check=parseVmf(output);
  if(check.entities.length!==parsed.entities.length||listBrushes(output).length!==all.length)
    throw new VmfError("GEOMETRY_STRUCTURE_CHANGED","No solid or entity may disappear");
  const copy=chooseSolid(check,solidId),newSides=ownBlocks(copy,"side");
  if(newSides.length!==sides.length)throw new VmfError("SIDE_COUNT_CHANGED","Face count changed");
  for(const side of newSides)decodePlane(ownPairs(side,"plane")[0].value);
  // Verify real 3-D geometry, not just syntax or matching field counts.
  const originalGeometry=inspectConvexBrush(bytes,{solidId});
  const movedGeometry=inspectConvexBrush(output,{solidId});
  const expectedBounds={
    min:originalGeometry.bounds.min.map((v,i)=>Math.round((v+delta[i])*1e5)/1e5),
    max:originalGeometry.bounds.max.map((v,i)=>Math.round((v+delta[i])*1e5)/1e5)
  };
  const nearly=(a,b)=>Math.abs(a-b)<0.001;
  if(!nearly(originalGeometry.volume,movedGeometry.volume)||
     originalGeometry.vertexCount!==movedGeometry.vertexCount||
     JSON.stringify(expectedBounds)!==JSON.stringify(movedGeometry.bounds)||
     !originalGeometry.faceAreas.every((area,i)=>nearly(area,movedGeometry.faceAreas[i]))){
    throw new VmfError("GEOMETRY_INVARIANT","Brush volume, face topology, area or translated bounds changed unexpectedly");
  }
  return {
    status:"CANDIDATE_READY",solidId,sourceSha256:beforeHash,outputSha256:digest(output),
    delta,sideCount:sides.length,textureMode:"world-aligned: uaxis/vaxis and materials unchanged",
    transactionId:digest(Buffer.from(JSON.stringify({beforeHash,solidId,delta,operation:"brush-translate-v1"}))),
    beforeBounds:originalGeometry.bounds,afterBounds:movedGeometry.bounds,volume:originalGeometry.volume,
    edits,bytes:output
  };
}