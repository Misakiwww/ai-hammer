import {readFileSync,existsSync} from "node:fs";
import {VmfError,parseVmf,decodeVmf,digest} from "../vmf-lossless.mjs";
import {inspectConvexBrush} from "../scene-geometry.mjs";
import {extractDesignMetrics,parsePrtFile} from "../design-metrics-d1.mjs";
import {parseFgdSource,resolveFgdClass,classifyFgdType,VMF_BUILTIN_ENTITY_KEYS} from "../source-fgd-class-model.mjs";
import {locateAssetInValveVpk} from "../source-vpk-model.mjs";

/* ------------------------------------------------------------------ contract */

/** The 23 official `CheckMapForErrors` rows of Valve Hammer, read out of
 * `STR_40000`–`STR_40022` (problem text) and `STR_40500`–`STR_40522` (fix text)
 * in `hammer-menus-and-strings.txt`. `hammerStrId` is the string-table id of the
 * problem row, `fixStrId` the id of its help row, and `fixHint` the actionable
 * half of that help text. The `name` column is the literal English problem
 * string, including the sentence-ending punctuation some rows carry.
 */
export const HAMMER_CHECK_CATALOG=Object.freeze([
 Object.freeze({hammerStrId:"STR_40000",fixStrId:"STR_40500",code:"NO_PLAYER_START",
  name:"There is no player start.",severity:"error",autoFixable:false,
  fixHint:"Add an info_player_* spawn entity inside the playable space."}),
 Object.freeze({hammerStrId:"STR_40001",fixStrId:"STR_40501",code:"MIXED_FACE_CONTENTS",
  name:"Mixed face contents",severity:"error",autoFixable:false,
  fixHint:"Some faces are non-solid (sky/water/sludge) and some are solid; rebuild the solid so every face shares one content class."}),
 Object.freeze({hammerStrId:"STR_40002",fixStrId:"STR_40502",code:"DUPLICATE_PLANES",
  name:"Solid contains duplicate planes",severity:"error",autoFixable:false,
  fixHint:"The solid needs to be rebuilt; duplicate planes cannot be repaired by renumbering."}),
 Object.freeze({hammerStrId:"STR_40003",fixStrId:"STR_40503",code:"MISSING_TARGET",
  name:"Entity keyvalue refers to a missing target.",severity:"error",autoFixable:false,
  fixHint:"The referenced targetname does not exist; clear the keyvalue or create the target entity."}),
 Object.freeze({hammerStrId:"STR_40004",fixStrId:"STR_40504",code:"INVALID_TEXTURE",
  name:"Invalid texture",severity:"error",autoFixable:false,
  fixHint:"Replace the material with one that exists in the mounted content."}),
 Object.freeze({hammerStrId:"STR_40005",fixStrId:"STR_40505",code:"INVALID_SOLID_STRUCTURE",
  name:"Invalid solid structure",severity:"error",autoFixable:false,
  fixHint:"The solid probably came from vertex manipulation; rebuild the brush."}),
 Object.freeze({hammerStrId:"STR_40006",fixStrId:"STR_40506",code:"UNUSED_KEYVALUE",
  name:"Entity has unused keyvalue",severity:"warning",autoFixable:true,
  fixHint:"The key is not defined on this FGD class; remove it."}),
 Object.freeze({hammerStrId:"STR_40007",fixStrId:"STR_40507",code:"EMPTY_SOLID_ENTITY",
  name:"Solid Entity is empty.",severity:"error",autoFixable:true,
  fixHint:"This solid-entity contains no solids; fixing the problem deletes the entity."}),
 Object.freeze({hammerStrId:"STR_40008",fixStrId:"STR_40508",code:"DUPLICATE_KEYVALUES",
  name:"Entity contains duplicate keyvalues",severity:"warning",autoFixable:true,
  fixHint:"Fixing removes the duplicates, keeping the last declaration the way Hammer does."}),
 Object.freeze({hammerStrId:"STR_40009",fixStrId:"STR_40509",code:"INVALID_SOLID_CONTENTS",
  name:"Invalid solid contents.",severity:"error",autoFixable:false,
  fixHint:"The faces of this brush have different non-solid content types; make them agree."}),
 Object.freeze({hammerStrId:"STR_40010",fixStrId:"STR_40510",code:"TEXTURE_AXIS_PERPENDICULAR",
  name:"Texture axis perpendicular to face",severity:"error",autoFixable:true,
  fixHint:"A texture axis is parallel to the face normal, usually from a rotation with texture lock off; reset the face to a world-aligned orthogonal basis."}),
 Object.freeze({hammerStrId:"STR_40011",fixStrId:"STR_40511",code:"INVALID_DISPLACEMENT_LIGHTMAP",
  name:"Invalid Lightmap Size on Displacement Surface",severity:"error",autoFixable:false,
  fixHint:"The displacement lightmap extents exceed the per-axis lightmap ceiling; raise lightmapscale or shrink the patch."}),
 Object.freeze({hammerStrId:"STR_40012",fixStrId:"STR_40512",code:"DUPLICATE_FACE_ID",
  name:"Duplicate face ID",severity:"warning",autoFixable:true,
  fixHint:"Fixing assigns a new unique id to the offending face."}),
 Object.freeze({hammerStrId:"STR_40013",fixStrId:"STR_40513",code:"DUPLICATE_NODE_ID",
  name:"Duplicate node ID",severity:"warning",autoFixable:true,
  fixHint:"Fixing assigns a new unique node id."}),
 Object.freeze({hammerStrId:"STR_40014",fixStrId:"STR_40514",code:"BAD_IO_CONNECTIONS",
  name:"Entity has bad I/O connections",severity:"warning",autoFixable:true,
  fixHint:"Fixing deletes the connections whose target is missing or whose input is not defined on the target class."}),
 Object.freeze({hammerStrId:"STR_40015",fixStrId:"STR_40515",code:"HIDDEN_GROUP_NO_VISIBLE_CHILDREN",
  name:"Hidden object group with no visible children",severity:"warning",autoFixable:false,
  fixHint:"The grouped objects are not in the compile, so this is benign; unhide them or move them into a visible visgroup."}),
 Object.freeze({hammerStrId:"STR_40016",fixStrId:"STR_40516",code:"HIDDEN_GROUP_ALL_VISIBLE_CHILDREN",
  name:"Hidden object group with all visible children",severity:"error",autoFixable:false,
  fixHint:"Everything in the group compiles but is invisible in Hammer; show the group or hide it in a visgroup."}),
 Object.freeze({hammerStrId:"STR_40017",fixStrId:"STR_40517",code:"HIDDEN_GROUP_SOME_VISIBLE_CHILDREN",
  name:"Hidden object group with some visible children",severity:"error",autoFixable:false,
  fixHint:"Part of the group compiles while part does not; inspect the group and hide or delete what is undesired."}),
 Object.freeze({hammerStrId:"STR_40018",fixStrId:"STR_40518",code:"HIDDEN_OBJECT_NO_VISGROUP",
  name:"Hidden object with no visgroup",severity:"warning",autoFixable:false,
  fixHint:"Hidden but in no visgroup, so it cannot be toggled and it is not in the compile; put it in a visgroup."}),
 Object.freeze({hammerStrId:"STR_40019",fixStrId:"STR_40519",code:"HIDDEN_CHILD_OF_ENTITY",
  name:"Hidden child of an entity",severity:"error",autoFixable:false,
  fixHint:"Entity children may not belong to visgroups; show them and delete any unwanted child."}),
 Object.freeze({hammerStrId:"STR_40020",fixStrId:"STR_40520",code:"ILLEGALLY_HIDDEN_OBJECT",
  name:"Illegally hidden object",severity:"error",autoFixable:false,
  fixHint:"A hidden group may not itself belong to a visgroup; show it, then delete it if unwanted."}),
 Object.freeze({hammerStrId:"STR_40021",fixStrId:"STR_40521",code:"KILL_RACE",
  name:"Kill input race condition",severity:"warning",autoFixable:true,
  fixHint:"A Kill input shares a delay with another input on the same entity; delaying the Kill by 0.01s fixes the ordering."}),
 Object.freeze({hammerStrId:"STR_40022",fixStrId:"STR_40522",code:"OVERLAY_NO_FACES",
  name:"Overlay with no assigned faces",severity:"warning",autoFixable:true,
  fixHint:"The overlay was not assigned to any faces; fixing deletes the offending overlay."})
]);

const CATALOG_BY_CODE=new Map(HAMMER_CHECK_CATALOG.map(row=>[row.code,row]));

/** The AI spatial rows sit deliberately outside the 23 official ids: Hammer has
 * no string-table row for them, so they carry `hammerStrId: null` and keep the
 * `LEAK_`/`ROOM_`/`BRUSH_` prefixes that cannot collide with `STR_400xx`. A
 * reader can therefore never mistake an AI judgement for a Valve check. */
const SPATIAL_ROWS=Object.freeze({
 LEAK_RISK:Object.freeze({severity:"error",
  fixHint:"Close the open direction with world geometry or a skybox shell."}),
 ROOM_HEADROOM_LOW:Object.freeze({severity:"warning",
  fixHint:"Raise the ceiling or lower the floor so a 72-unit hull fits with headroom."}),
 ROOM_LAYER_GAP:Object.freeze({severity:"info",
  fixHint:"Add the missing furnishing layer (fitting, furniture, accent)."}),
 BRUSH_OVERLAP:Object.freeze({severity:"warning",
  fixHint:"Trim one brush so world brushes abut instead of interpenetrating."})
});

const issue=(code,objectIds,message,extra={})=>{
 const row=CATALOG_BY_CODE.get(code);
 const template=row??SPATIAL_ROWS[code];
 if(!template)throw new VmfError("INSPECT_UNKNOWN_CODE","No catalog row for "+code);
 return {code,hammerStrId:row?row.hammerStrId:null,severity:template.severity,
  objectIds:objectIds.filter(id=>id!==null&&id!==undefined).map(String),
  message,fixHint:template.fixHint,
  autoFixable:row?row.autoFixable:false,...extra};
};

/* ------------------------------------------------------------- VMF indexing */

const pair=(node,key)=>node.children.filter(child=>child.kind==="pair"&&child.key===key);
const block=(node,name)=>node.children.filter(child=>child.kind==="block"&&child.name===name);
const isBlock=(node,name)=>node.kind==="block"&&node.name===name;
const isBlockNode=node=>node.kind==="block";
const pairValue=(node,key)=>{
 const found=pair(node,key);
 return found.length===1?found[0].value:null;
};

const numberText="[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?";
const planePattern=new RegExp("^\\s*\\(\\s*("+numberText+")\\s+("+numberText+")\\s+("+
 numberText+")\\s*\\)\\s*\\(\\s*("+numberText+")\\s+("+numberText+")\\s+("+numberText+
 ")\\s*\\)\\s*\\(\\s*("+numberText+")\\s+("+numberText+")\\s+("+numberText+")\\s*\\)\\s*$");
const axisPattern=new RegExp("^\\[\\s*("+numberText+")\\s+("+numberText+")\\s+("+numberText+
 ")\\s+("+numberText+")\\s*\\]\\s*("+numberText+")\\s*$");

const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const length=a=>Math.hypot(a[0],a[1],a[2]);
const scale=(a,k)=>[a[0]*k,a[1]*k,a[2]*k];
const round6=x=>{const v=Math.round(x*1e6)/1e6;return Object.is(v,-0)?0:v;};

/** A side's plane as a unit inward normal plus the plane offset. Accepts either a
 * parsed `side` node or the indexed side record that wraps it, because both shapes
 * are passed around; the VMF three-point winding points the normal into the solid,
 * the same convention `scene-geometry` uses to accept interior points. */
function planeOf(sideOrNode){
 const node=sideOrNode&&sideOrNode.node?sideOrNode.node:sideOrNode;
 const declared=pair(node,"plane");
 if(declared.length!==1)throw new VmfError("INSPECT_PLANE","A side needs exactly one plane");
 const match=planePattern.exec(declared[0].value);
 if(!match)throw new VmfError("INSPECT_PLANE","Side plane is not three Source points");
 const header=match.slice(1,10).map(Number);
 const a=header.slice(0,3),b=header.slice(3,6),c=header.slice(6,9);
 const raw=cross(sub(b,a),sub(c,a));
 const magnitude=length(raw);
 if(magnitude<1e-8)throw new VmfError("INSPECT_PLANE","Side plane points are collinear");
 const normal=scale(raw,1/magnitude);
 return {normal,d:dot(normal,a),points:[a,b,c]};
}

function axisOf(sideOrNode,key){
 const node=sideOrNode&&sideOrNode.node?sideOrNode.node:sideOrNode;
 const declared=pair(node,key);
 if(declared.length!==1)return null;
 const match=axisPattern.exec(declared[0].value);
 if(!match)return null;
 return {vector:[Number(match[1]),Number(match[2]),Number(match[3])],
  offset:Number(match[4]),scale:Number(match[5]),span:declared[0].valueSpan};
}

/** Bounds of a convex brush from its own plane triples. Group-owned solids and
 * solids the convexity oracle rejects still need bounds for the spatial checks,
 * so this stays local and never re-parses the document. */
function boundsOf(sides){
 const planes=[];
 for(const side of sides){
  try{planes.push(planeOf(side));}catch{return null;}
 }
 if(planes.length<4)return null;
 const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
 let vertices=0;
 for(let i=0;i<planes.length;i++)for(let j=i+1;j<planes.length;j++)for(let k=j+1;k<planes.length;k++){
  const left=cross(planes[j].normal,planes[k].normal),
        middle=cross(planes[k].normal,planes[i].normal),
        right=cross(planes[i].normal,planes[j].normal);
  const denominator=dot(planes[i].normal,left);
  if(Math.abs(denominator)<1e-9)continue;
  const point=scale([
   planes[i].d*left[0]+planes[j].d*middle[0]+planes[k].d*right[0],
   planes[i].d*left[1]+planes[j].d*middle[1]+planes[k].d*right[1],
   planes[i].d*left[2]+planes[j].d*middle[2]+planes[k].d*right[2]],1/denominator);
  if(point.some(value=>!Number.isFinite(value)||Math.abs(value)>16384))continue;
  // Same inward-normal convention as `convexFromPlanes`: an interior point
  // satisfies dot(n,p) >= d for every face plane.
  if(planes.some(plane=>dot(plane.normal,point)<=plane.d-1e-4))continue;
  vertices++;
  for(let axis=0;axis<3;axis++){
   min[axis]=Math.min(min[axis],point[axis]);
   max[axis]=Math.max(max[axis],point[axis]);
  }
 }
 if(vertices<4)return null;
 return {min:min.map(round6),max:max.map(round6)};
}

/** `editor { visgroupshown|visgroupautoshown }` as Hammer writes it in
 * `CMapClass::SaveVMF`. A missing flag means visible; a `0` on either flag means
 * the object is hidden by visgroup state right now. */
function visibilityOf(node){
 const editor=node.children.find(child=>isBlock(child,"editor"));
 if(!editor)return {hidden:false};
 for(const key of ["visgroupshown","visgroupautoshown"]){
  const declared=pair(editor,key);
  if(declared.length===1&&declared[0].value.trim()==="0")return {hidden:true,flag:key};
 }
 return {hidden:false};
}
function visgroupIdsOf(node){
 const editor=node.children.find(child=>isBlock(child,"editor"));
 return editor?pair(editor,"visgroupid").map(entry=>entry.value):[];
}

/** One pass over the parsed tree: entities, solids with their owner, sides with
 * their solid, and groups with their visibility state. */
function indexDocument(parsed){
 const entities=[],solids=[],sides=[],groups=[];
 const walk=(nodes,context)=>{
  for(const node of nodes){
   if(!isBlockNode(node))continue;
   if(node.name==="entity"){
    const record={node,classname:pairValue(node,"classname"),
     targetname:pairValue(node,"targetname"),id:pairValue(node,"id"),
     pairs:node.children.filter(child=>child.kind==="pair"),
     connects:node.children.find(child=>isBlock(child,"connections"))??null,
     solids:[]};
    entities.push(record);
    walk(node.children,{...context,entity:record});
    continue;
   }
   if(node.name==="group"){
    const record={node,id:pairValue(node,"id"),hidden:visibilityOf(node).hidden,
     visgroupIds:visgroupIdsOf(node),children:[]};
    groups.push(record);
    walk(node.children,{...context,groupPath:[...(context.groupPath??[]),record]});
    continue;
   }
   if(node.name==="solid"){
    const record={node,id:pairValue(node,"id"),owner:context.entity?"entity":"world",
     entity:context.entity??null,groups:context.groupPath??[],sides:[],bounds:null};
    solids.push(record);
    if(context.entity)context.entity.solids.push(record);
    for(const group of record.groups)group.children.push(record);
    for(const child of node.children){
     if(!isBlock(child,"side"))continue;
     const side={node:child,id:pairValue(child,"id"),
      material:pairValue(child,"material"),
      lightmapscale:pairValue(child,"lightmapscale"),
      dispinfo:child.children.find(grand=>isBlock(grand,"dispinfo"))??null,
      solid:record};
     sides.push(side);
     record.sides.push(side);
    }
    continue;
   }
   walk(node.children,context);
  }
 };
 walk(parsed.nodes,{entity:null,groupPath:[]});
 return {entities,solids,sides,groups};
}

/* ------------------------------------------------------- content / materials */

/** Material content classes provable from the path alone. VBSP reads the real
 * content class out of the VMT, which is not mounted here, so this table stops at
 * the documented prefix families and every other material counts as solid. */
const NON_SOLID_FAMILIES=Object.freeze([
 Object.freeze({kind:"sky",
  test:name=>name.startsWith("tools/toolsskybox")||name.startsWith("sky/")||name==="sky"}),
 Object.freeze({kind:"water",test:name=>/(^|\/)!?water/.test(name)}),
 Object.freeze({kind:"sludge",test:name=>/(^|\/)(?:!?sludge|slime|lava)/.test(name)})
]);
function contentClassOf(material){
 const name=String(material??"").trim().toLowerCase();
 for(const family of NON_SOLID_FAMILIES)if(family.test(name))return family.kind;
 return "solid";
}

/* --------------------------------------------------------------- leak probes */

const LEAK_PROBE_RANGE=16384;
const LEAK_PROBE_AXES=Object.freeze([[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]);

/** Distance along one axis ray at which it enters a box, or null when it misses.
 * Slab method over a closed interval; a ray starting inside reports 0. */
function rayHitsBox(origin,direction,box){
 let near=0,far=Infinity;
 for(let axis=0;axis<3;axis++){
  const delta=direction[axis];
  if(delta===0){
   if(origin[axis]<box.min[axis]-1e-6||origin[axis]>box.max[axis]+1e-6)return null;
   continue;
  }
  let enter=(box.min[axis]-origin[axis])/delta,leave=(box.max[axis]-origin[axis])/delta;
  if(enter>leave){const swap=enter;enter=leave;leave=swap;}
  near=Math.max(near,enter);
  far=Math.min(far,leave);
  if(near>far)return null;
 }
 if(far<0)return null;
 return near;
}

/** Build the convex polytope a set of half-spaces encloses: its vertices and its
 * volume. A Source face plane's winding points its normal *into* the solid, so an
 * interior point satisfies every `dot(n,p) >= d` — the same convention
 * `scene-geometry` uses. Returns null when the half-spaces do not bound a solid.
 * This is the exact test the overlap check needs: an AABB overlap cannot tell real
 * interpenetration from two diagonal brushes whose boxes merely touch. */
function convexFromPlanes(planes){
 if(planes.length<4)return null;
 const inside=point=>planes.every(plane=>dot(plane.normal,point)>=plane.d-1e-4);
 const vertices=[];
 for(let i=0;i<planes.length;i++)for(let j=i+1;j<planes.length;j++)for(let k=j+1;k<planes.length;k++){
  const left=cross(planes[j].normal,planes[k].normal),
        middle=cross(planes[k].normal,planes[i].normal),
        right=cross(planes[i].normal,planes[j].normal);
  const denominator=dot(planes[i].normal,left);
  if(Math.abs(denominator)<1e-9)continue;
  const point=scale([
   planes[i].d*left[0]+planes[j].d*middle[0]+planes[k].d*right[0],
   planes[i].d*left[1]+planes[j].d*middle[1]+planes[k].d*right[1],
   planes[i].d*left[2]+planes[j].d*middle[2]+planes[k].d*right[2]],1/denominator);
  if(point.some(value=>!Number.isFinite(value)||Math.abs(value)>16384))continue;
  if(!inside(point))continue;
  if(vertices.some(other=>length(sub(other,point))<1e-4))continue;
  vertices.push(point);
 }
 if(vertices.length<4)return null;
 // Volume as one third of every face's area times its perpendicular distance from
 // an interior point. This is orientation-free: a face wound either way gives the
 // same |area|, so a polygon whose winding disagrees with the plane cannot shrink
 // or inflate the result the way a signed tetrahedron fan can.
 const interior=(()=>{
  // An interior point is the average of the vertices that sit on no face plane's
  // boundary only by accident, so use the vertex centroid shifted slightly toward
  // every plane; the centroid of a convex body is already interior.
  return scale(vertices.reduce((sum,point)=>[sum[0]+point[0],sum[1]+point[1],sum[2]+point[2]],[0,0,0]),1/vertices.length);
 })();
 let total=0;
 // Coincident planes occur whenever two brushes abut on a face, and each one
 // would otherwise contribute the same face area a second time. A plane is
 // identified by its unit normal and offset, so dedupe on that pair.
 const seenPlanes=new Set();
 for(const plane of planes){
  const identity=plane.normal.map(value=>value.toFixed(4)).join(",")+"@"+plane.d.toFixed(4);
  if(seenPlanes.has(identity))continue;
  seenPlanes.add(identity);
  const onFace=vertices.filter(point=>Math.abs(dot(plane.normal,point)-plane.d)<=1e-3);
  if(onFace.length<3)continue;
  const origin=scale(onFace.reduce((sum,point)=>[sum[0]+point[0],sum[1]+point[1],sum[2]+point[2]],[0,0,0]),1/onFace.length);
  const helper=Math.abs(plane.normal[0])<0.9?[1,0,0]:[0,1,0];
  const basisU=scale(sub(scale(plane.normal,dot(helper,plane.normal)),helper),-1);
  const basisV=cross(plane.normal,basisU);
  const ordered=onFace.map(point=>({point,
   angle:Math.atan2(dot(sub(point,origin),basisV),dot(sub(point,origin),basisU))}))
   .sort((left,right)=>left.angle-right.angle).map(entry=>entry.point);
  let area=0;
  for(let index=1;index+1<ordered.length;index++)
   area+=length(cross(sub(ordered[index],ordered[0]),sub(ordered[index+1],ordered[0])))/2;
  const height=Math.abs(dot(plane.normal,interior)-plane.d);
  total+=area*height/3;
 }
 if(!Number.isFinite(total)||total<=1e-6)return null;
 return {vertices,volume:total};
}

/** The six-axis enclosure probe behind the leak pre-check. It is deliberately
 * coarse: axis-aligned AABBs and six axis rays prove "a wall stands in every
 * direction from this point" only for axis-aligned architecture, so a hit is
 * reported as a risk and never as the compiler's own verdict. */
function enclosureProbe(origin,boxes){
 const openAxes=[];
 for(const direction of LEAK_PROBE_AXES){
  let blocked=false;
  for(const box of boxes){
   const distance=rayHitsBox(origin,direction,box);
   if(distance!==null&&distance<=LEAK_PROBE_RANGE){blocked=true;break;}
  }
  if(!blocked)openAxes.push(direction.join(","));
 }
 return {sealed:openAxes.length===0,openAxes};
}

/** `.lin` leak lines are a flat stream of `x y z` triples; the point where VBSP
 * left the map is the last one. */
export function parsePointfile(input){
 const text=typeof input==="string"?input:Buffer.from(input).toString("utf8");
 const trimmed=text.trim();
 if(!trimmed)throw new VmfError("INSPECT_POINTFILE","Leak pointfile is empty");
 const tokens=trimmed.replace(/[\[\]()]/g," ").split(/\s+/).filter(Boolean);
 if(tokens.some(token=>!Number.isFinite(Number(token))))
  throw new VmfError("INSPECT_POINTFILE","Leak pointfile holds a non-numeric token");
 const values=tokens.map(Number);
 if(values.length<6||values.length%3!==0)
  throw new VmfError("INSPECT_POINTFILE","Leak pointfile needs whole x y z triples");
 const points=[];
 for(let at=0;at<values.length;at+=3)
  points.push([round6(values[at]),round6(values[at+1]),round6(values[at+2])]);
 let polyline=0;
 for(let at=1;at<points.length;at++)polyline+=length(sub(points[at],points[at-1]));
 return {schema:"source1-leak-pointfile-v1",pointCount:points.length,points,
  start:points[0],end:points.at(-1),polylineLengthUnits:round6(polyline)};
}

/** `.prt` portal files are PRT1/PRT2/PRT1-AM. The reviewed D1 reader already
 * parses all three, so the inspector reuses it and only relabels refusals. */
export function parsePortalFile(input){
 const text=typeof input==="string"?input:Buffer.from(input).toString("utf8");
 try{
  return {...parsePrtFile(text),schema:"source1-hammer-portalfile-v1"};
 }catch(error){
  if(error instanceof VmfError)
   throw new VmfError("INSPECT_PORTALFILE",error.code+": "+error.message);
  throw error;
 }
}

const readMaybeFile=value=>{
 if(typeof value!=="string")return value;
 if(/[\r\n]/.test(value))return value;
 if(!existsSync(value))return value;
 try{return readFileSync(value).toString("utf8");}catch{return value;}
};

const asBuffer=input=>{
 if(typeof input==="string")return Buffer.from(new TextEncoder().encode(input));
 if(input instanceof Uint8Array)return Buffer.from(input.buffer,input.byteOffset,input.byteLength);
 throw new VmfError("INSPECT_INPUT","Expected VMF bytes or text");
};

/* ---------------------------------------------------------------- FGD bridge */

function resolveFgdIndex(fgd){
 if(fgd===null||fgd===undefined)return null;
 if(typeof fgd==="string"||fgd instanceof Uint8Array){
  const bytes=typeof fgd==="string"?Buffer.from(new TextEncoder().encode(fgd)):fgd;
  try{return parseFgdSource(bytes,{});}
  catch(error){
   throw new VmfError("INSPECT_FGD_INVALID",
    error instanceof VmfError?error.code+": "+error.message:String(error));
  }
 }
 if(fgd&&fgd.classes instanceof Map)return fgd;
 throw new VmfError("INSPECT_FGD_INVALID","fgd must be FGD text, bytes or a parsed class index");
}
function fgdClass(index,name){
 if(!index||typeof name!=="string"||!index.classes.has(name))return null;
 try{return resolveFgdClass(index,name);}catch{return null;}
}

/* ------------------------------------------------------------- the 23 checks */

const PLAYER_START_PATTERN=/^info_player_(?:start|deathmatch|terrorist|counterterrorist|rebel|combine|zombie|human)$/;
const SPECIAL_TARGETS=new Set(["!self","!activator","!caller","!player","!pvsplayer","!speaking","*"]);
const FALLBACK_TARGET_KEYS=Object.freeze(["target","parentname","filter","filtername"]);
const MAX_STRUCTURE_SOLIDS=1500;
const MAX_DISPLACEMENT_LUXELS=1024;

function checkPlayerStart(context){
 const spawn=context.index.entities.find(entity=>PLAYER_START_PATTERN.test(entity.classname??""));
 if(spawn)return [];
 return [issue("NO_PLAYER_START",["world"],
  "No info_player_* spawn entity was found, so the map cannot be played.")];
}

function solidContentCheck(solid,code){
 const kinds=solid.sides.map(side=>contentClassOf(side.material));
 const nonSolid=kinds.filter(kind=>kind!=="solid");
 const solidFaces=kinds.length-nonSolid.length;
 const ids=[solid.id,...solid.sides.map(side=>side.id)];
 if(code==="MIXED_FACE_CONTENTS"){
  if(!solidFaces||!nonSolid.length)return [];
  return [issue(code,ids,"Brush "+solid.id+" mixes "+solidFaces+" solid face(s) with non-solid content "+
   [...new Set(nonSolid)].sort().join("/")+".",
   {detail:{solidFaces,nonSolidFaces:nonSolid.length}})];
 }
 const distinct=[...new Set(nonSolid)].sort();
 if(distinct.length<2)return [];
 return [issue(code,ids,"Brush "+solid.id+" has face contents "+distinct.join(" and ")+
  " that disagree.",{detail:{contentKinds:distinct}})];
}

function checkDuplicatePlanes(context){
 const found=[];
 for(const solid of context.index.solids){
  let planes;
  try{planes=solid.sides.map(planeOf);}catch{continue;}
  for(let left=0;left<planes.length;left++)for(let right=left+1;right<planes.length;right++){
   const a=planes[left],b=planes[right];
   const same=Math.abs(a.d-b.d)<0.01&&Math.abs(dot(a.normal,b.normal)-1)<0.001;
   const flipped=Math.abs(a.d+b.d)<0.01&&Math.abs(dot(a.normal,b.normal)+1)<0.001;
   if(!same&&!flipped)continue;
   found.push(issue("DUPLICATE_PLANES",[solid.id,solid.sides[left].id,solid.sides[right].id],
    "Brush "+solid.id+" carries the same plane on faces "+solid.sides[left].id+
    " and "+solid.sides[right].id+"."));
  }
 }
 return found;
}

function targetReferenceKeys(context,entity){
 const resolved=fgdClass(context.fgd,entity.classname);
 if(!resolved)return FALLBACK_TARGET_KEYS;
 return [...resolved.properties.values()]
  .filter(property=>classifyFgdType(property.type)==="targetname")
  .map(property=>property.name);
}

function checkMissingTarget(context){
 const known=new Set(context.index.entities.map(entity=>entity.targetname).filter(Boolean));
 const found=[];
 for(const entity of context.index.entities){
  for(const key of targetReferenceKeys(context,entity)){
   for(const entry of entity.pairs.filter(candidate=>candidate.key===key)){
    const value=entry.value.trim();
    if(!value||SPECIAL_TARGETS.has(value)||known.has(value))continue;
    found.push(issue("MISSING_TARGET",[entity.id],
     "Entity "+entity.id+" ("+(entity.classname??"?")+") key \""+key+"\" points at \""+value+
     "\", which no entity declares as targetname.",{detail:{key,value}}));
   }
  }
 }
 return found;
}

const MATERIAL_PATH=/^[a-z0-9_][a-z0-9_./-]{0,199}$/i;
function checkInvalidTexture(context){
 if(!context.vpkIndexes.length)
  return {issues:[],skipped:"no vpkIndexes supplied, so material existence is unverified"};
 const found=[];
 for(const side of context.index.sides){
  const material=String(side.material??"").trim();
  if(!material){
   found.push(issue("INVALID_TEXTURE",[side.solid.id,side.id],
    "Face "+side.id+" declares no material."));
   continue;
  }
  if(!MATERIAL_PATH.test(material)||material.includes("..")||material.includes("\\")){
   found.push(issue("INVALID_TEXTURE",[side.solid.id,side.id],
    "Face "+side.id+" names material \""+material+"\", which is not a Source material path.",
    {detail:{material}}));
   continue;
  }
  const asset=material.toLowerCase().replace(/\.vmt$/,"")+".vmt";
  let present=false,refusal=null;
  for(const indexPath of context.vpkIndexes){
   try{if(locateAssetInValveVpk(indexPath,asset).found){present=true;break;}}
   catch(error){refusal=error instanceof VmfError?error.code:String(error);}
  }
  if(present)continue;
  found.push(issue("INVALID_TEXTURE",[side.solid.id,side.id],
   refusal===null?"Material \""+asset+"\" is in none of the "+context.vpkIndexes.length+" index(es)."
    :"Material \""+asset+"\" could not be read from the VPK ("+refusal+").",
   {detail:refusal===null?{asset}:{asset,refusal}}));
 }
 return {issues:found,skipped:null};
}

const STRUCTURE_CODES=new Set(["BRUSH_NOT_CLOSED","BRUSH_NONMANIFOLD","BRUSH_NO_VOLUME",
 "DEGENERATE_FACE","BRUSH_MESH_RECONSTRUCTION","BRUSH_FACE_BUDGET","PLANE_RANGE","UNSUPPORTED_PLANE"]);
function checkSolidStructure(context){
 if(context.index.solids.length>MAX_STRUCTURE_SOLIDS)
  return {issues:[],skipped:"more than "+MAX_STRUCTURE_SOLIDS+
   " brushes, so convex verification was not run"};
 const found=[];
 for(const solid of context.index.solids){
  try{
   const reviewed=inspectConvexBrush(context.bytes,{solidId:solid.id,
    owner:solid.owner,includeMesh:false});
   solid.bounds=reviewed.bounds;
  }catch(error){
   if(!(error instanceof VmfError))throw error;
   solid.bounds=boundsOf(solid.sides);
   if(!STRUCTURE_CODES.has(error.code))continue;
   found.push(issue("INVALID_SOLID_STRUCTURE",[solid.id],
    "Brush "+solid.id+" failed the convexity oracle: "+error.code+" ("+error.message+").",
    {detail:{oracleCode:error.code}}));
  }
 }
 return {issues:found,skipped:null};
}

function checkUnusedKeyvalue(context){
 if(!context.fgd)
  return {issues:[],skipped:"no FGD supplied, so class keyvalue membership is unverified"};
 const found=[];
 for(const entity of context.index.entities){
  const resolved=fgdClass(context.fgd,entity.classname);
  if(!resolved)continue;
  const allowed=new Set([...VMF_BUILTIN_ENTITY_KEYS,...resolved.properties.keys()]);
  for(const entry of entity.pairs){
   if(allowed.has(entry.key))continue;
   if(entry.key.startsWith("hammer"))continue;
   found.push(issue("UNUSED_KEYVALUE",[entity.id],
    "Entity "+entity.id+" ("+entity.classname+") key \""+entry.key+
    "\" is not declared on its FGD class.",
    {detail:{key:entry.key,classname:entity.classname}}));
  }
 }
 return {issues:found,skipped:null};
}

const POINT_ONLY_FUNCS=new Set(["func_instance","func_instance_parms","func_dustmotes",
 "func_smokevolume","func_occluder","func_detail_entity_blend"]);
/** Whether a class must own brushes. The FGD answers for any class it declares;
 * a class outside the loaded FGD falls back to the `func_*` convention Hammer
 * itself implies, with the documented point-only `func_*` classes excluded. */
function isSolidClass(fgd,classname){
 const resolved=fgdClass(fgd,classname);
 if(resolved)return resolved.solidClass;
 if(!/^func_/.test(classname??""))return false;
 return !POINT_ONLY_FUNCS.has(classname);
}

function checkEmptySolidEntity(context){
 const found=[];
 for(const entity of context.index.entities){
  if(entity.solids.length)continue;
  if(!isSolidClass(context.fgd,entity.classname))continue;
  found.push(issue("EMPTY_SOLID_ENTITY",[entity.id],
   "Solid entity "+entity.id+" ("+entity.classname+") has no brush children.",
   {detail:{classname:entity.classname}}));
 }
 return found;
}

function checkDuplicateKeyvalues(context){
 const found=[];
 for(const entity of context.index.entities){
  const grouped=new Map();
  for(const entry of entity.pairs){
   if(!grouped.has(entry.key))grouped.set(entry.key,[]);
   grouped.get(entry.key).push(entry);
  }
  for(const [key,entries] of [...grouped.entries()].sort((a,b)=>a[0].localeCompare(b[0]))){
   if(entries.length<2)continue;
   found.push(issue("DUPLICATE_KEYVALUES",[entity.id],
    "Entity "+entity.id+" declares \""+key+"\" "+entries.length+" times.",
    {detail:{key,count:entries.length}}));
  }
 }
 return found;
}

/** which texture axes of a side collapse onto the face normal */
function axisDefects(side){
 let plane;
 try{plane=planeOf(side);}catch{return null;}
 const defects=[];
 for(const key of ["uaxis","vaxis"]){
  const axis=axisOf(side.node,key);
  if(!axis)continue;
  const magnitude=length(axis.vector);
  if(magnitude<1e-6){defects.push({key,reason:"has zero length"});continue;}
  // A texture axis must lie in the face plane; |dot| = 1 means it collapsed
  // onto the normal, which degenerates the lightmap projection to a line.
  if(Math.abs(dot(scale(axis.vector,1/magnitude),plane.normal))>=1-1e-3)
   defects.push({key,reason:"is perpendicular to the face"});
 }
 return {plane,defects};
}

function checkTextureAxes(context){
 const found=[];
 for(const side of context.index.sides){
  const inspected=axisDefects(side);
  if(!inspected||!inspected.defects.length)continue;
  found.push(issue("TEXTURE_AXIS_PERPENDICULAR",[side.solid.id,side.id],
   "Face "+side.id+" of brush "+side.solid.id+" has "+inspected.defects
    .map(defect=>defect.key+" "+defect.reason).join(", ")+".",
   {detail:{axes:inspected.defects}}));
 }
 return found;
}

function checkDisplacementLightmap(context){
 const found=[];
 for(const side of context.index.sides){
  if(!side.dispinfo)continue;
  const power=Number(pairValue(side.dispinfo,"power"));
  if(!Number.isInteger(power)||power<2||power>4)continue;
  const lightmapscale=Number(side.lightmapscale??"16");
  if(!Number.isFinite(lightmapscale)||lightmapscale<=0)continue;
  let extent;
  try{
   const {points}=planeOf(side.node);
   extent=Math.max(length(sub(points[1],points[0])),length(sub(points[2],points[0])),
    length(sub(points[2],points[1])));
  }catch{continue;}
  const luxels=Math.ceil(extent/lightmapscale)<<(power-2);
  if(luxels<=MAX_DISPLACEMENT_LUXELS)continue;
  found.push(issue("INVALID_DISPLACEMENT_LIGHTMAP",[side.solid.id,side.id],
   "Displacement face "+side.id+" needs "+luxels+" luxels per axis at lightmapscale "+
   lightmapscale+" (ceiling "+MAX_DISPLACEMENT_LUXELS+").",
   {detail:{power,luxels,lightmapscale,ceiling:MAX_DISPLACEMENT_LUXELS}}));
 }
 return found;
}

function checkDuplicateFaceId(context){
 const found=[];
 for(const solid of context.index.solids){
  const seen=new Map();
  for(const side of solid.sides){
   if(side.id===null)continue;
   if(!seen.has(side.id))seen.set(side.id,[]);
   seen.get(side.id).push(side);
  }
  for(const [id,entries] of [...seen.entries()].sort()){
   if(entries.length<2)continue;
   found.push(issue("DUPLICATE_FACE_ID",[solid.id,id],
    "Brush "+solid.id+" uses face id "+id+" on "+entries.length+" faces.",
    {detail:{faceId:id,count:entries.length}}));
  }
 }
 return found;
}

const NODE_ID_KEYS=Object.freeze(["nodeid","node_id"]);
function checkDuplicateNodeId(context){
 const seen=new Map();
 for(const entity of context.index.entities)
  for(const key of NODE_ID_KEYS)
   for(const entry of entity.pairs.filter(candidate=>candidate.key===key)){
    const identity=entry.value.trim();
    if(!identity)continue;
    if(!seen.has(identity))seen.set(identity,[]);
    seen.get(identity).push(entity);
   }
 const found=[];
 for(const [identity,entities] of [...seen.entries()].sort()){
  if(entities.length<2)continue;
  found.push(issue("DUPLICATE_NODE_ID",entities.map(entity=>entity.id),
   "Node id "+identity+" is declared by "+entities.length+" entities.",
   {detail:{nodeId:identity,count:entities.length}}));
 }
 return found;
}

/** `connections` pairs read either Valve Source 1 comma/ESC form
 * `"target,input,parameter,delay[,times]"` (used by Hammer and `entities.mjs`)
 * or space-delimited `"target input parameter delay times"`. */
function decodeConnection(entry){
 const raw=entry.value.trim();
 if(!raw)return null;
 const sep=raw.includes("\x1b")?"\x1b":(raw.includes(",")?",":null);
 if(sep){
  const parts=raw.split(sep).map(s=>s.trim());
  if(parts.length<4||parts.length>5)return null;
  const target=parts[0],input=parts[1],parameter=parts[2];
  const delay=Number(parts[3]);
  const times=parts.length===5?Number(parts[4]):-1;
  if(!target||!input||!Number.isFinite(delay)||!Number.isFinite(times))return null;
  return {output:entry.key,target,input,parameter,delay,times};
 }
 const tokens=raw.split(/\s+/).filter(Boolean);
 if(tokens.length<3)return null;
 const times=Number(tokens.at(-1)),delay=Number(tokens.at(-2));
 if(!Number.isFinite(times)||!Number.isFinite(delay))return null;
 return {output:entry.key,target:tokens[0],input:tokens[1],
  parameter:tokens.slice(2,-2).join(" "),delay,times};
}

function connectionRows(entity){
 if(!entity.connects)return [];
 const rows=[];
 for(const entry of entity.connects.children){
  if(entry.kind!=="pair")continue;
  rows.push({entry,decoded:decodeConnection(entry)});
 }
 return rows;
}

function checkBadConnections(context){
 const found=[];
 const byName=new Map(context.index.entities.filter(entity=>entity.targetname)
  .map(entity=>[entity.targetname,entity]));
 for(const entity of context.index.entities){
  for(const row of connectionRows(entity)){
   if(!row.decoded){
    found.push(issue("BAD_IO_CONNECTIONS",[entity.id],
     "Entity "+entity.id+" output \""+row.entry.key+"\" has a malformed connection value."));
    continue;
   }
   const {target,input,output}=row.decoded;
   const destination=byName.get(target);
   if(!destination&&!SPECIAL_TARGETS.has(target)){
    found.push(issue("BAD_IO_CONNECTIONS",[entity.id],
     "Output "+output+" targets \""+target+"\", which is not a targetname in this map.",
     {detail:{output,target,reason:"missing-target"}}));
    continue;
   }
   if(!context.fgd||!destination)continue;
   const resolved=fgdClass(context.fgd,destination.classname);
   if(!resolved||resolved.inputs.has(input))continue;
   found.push(issue("BAD_IO_CONNECTIONS",[entity.id],
    "Output "+output+" calls input \""+input+"\" on "+(destination.classname??"target")+
    ", which does not define it.",
    {detail:{output,input,classname:destination.classname,reason:"unknown-input"}}));
  }
 }
 return found;
}

/** The six visgroup rows. A group is hidden when the group itself is hidden; it
 * is in the compile when at least one child is still visible, which is exactly
 * the distinction `STR_40515`/`STR_40516`/`STR_40517` draw. */
function checkVisgroupConsistency(context){
 const found=[];
 for(const group of context.index.groups){
  const children=group.children;
  if(!children.length)continue;
  const visible=children.filter(child=>!child.hidden).length;
  const label=group.id??"?";
  if(group.hidden&&visible===0)
   found.push(issue("HIDDEN_GROUP_NO_VISIBLE_CHILDREN",[group.id??"group"],
    "Group "+label+" is hidden and none of its "+children.length+
    " children is visible, so nothing from it is in the compile."));
  else if(group.hidden&&visible===children.length)
   found.push(issue("HIDDEN_GROUP_ALL_VISIBLE_CHILDREN",[group.id??"group"],
    "Group "+label+" is hidden but all "+children.length+
    " children are visible, so they compile while being invisible in the editor."));
  else if(group.hidden)
   found.push(issue("HIDDEN_GROUP_SOME_VISIBLE_CHILDREN",[group.id??"group"],
    "Group "+label+" is hidden with "+visible+" of "+children.length+
    " children still visible, so part of it compiles."));
  if(group.hidden&&group.visgroupIds.length)
   found.push(issue("ILLEGALLY_HIDDEN_OBJECT",[group.id??"group"],
    "Hidden group "+label+" itself belongs to visgroup(s) "+
    group.visgroupIds.join(", ")+", which is not a legal state."));
 }
 for(const solid of context.index.solids){
  if(solid.owner!=="entity")continue;
  if(!visibilityOf(solid.node).hidden&&!visgroupIdsOf(solid.node).length)continue;
  found.push(issue("HIDDEN_CHILD_OF_ENTITY",[solid.entity?.id,solid.id],
   "Brush "+solid.id+" is a child of entity "+(solid.entity?.id??"?")+
   " but carries visgroup/hidden state, and entity children may not belong to visgroups."));
 }
 for(const solid of context.index.solids){
  if(solid.owner==="entity"||solid.groups.length)continue;
  if(!visibilityOf(solid.node).hidden||visgroupIdsOf(solid.node).length)continue;
  found.push(issue("HIDDEN_OBJECT_NO_VISGROUP",[solid.id],
   "Brush "+solid.id+" is hidden and belongs to no visgroup, so it cannot be toggled."));
 }
 return found;
}

function checkKillRace(context){
 const found=[];
 for(const entity of context.index.entities){
  const rows=connectionRows(entity).filter(row=>row.decoded);
  const kills=rows.filter(row=>row.decoded.input==="Kill");
  for(const kill of kills){
   const competing=rows.filter(row=>row!==kill&&row.decoded.delay===kill.decoded.delay);
   if(!competing.length)continue;
   found.push(issue("KILL_RACE",[entity.id],
    "Entity "+entity.id+" sends Kill at delay "+kill.decoded.delay+
    "s together with "+competing.map(row=>row.decoded.input).join(", ")+
    " at the same delay, so the order is undefined.",
    {detail:{delay:kill.decoded.delay,competitors:competing.map(row=>row.decoded.input)}}));
   break;
  }
 }
 return found;
}

const overlayFaceCount=node=>block(node,"sides")
 .reduce((total,group)=>total+block(group,"face").length+pair(group,"id").length,0);

function checkOverlayNoFaces(context){
 const found=[];
 const walk=nodes=>{
  for(const node of nodes){
   if(!isBlockNode(node))continue;
   if(node.name==="overlay"){
    const faces=block(node,"sides").length;
    if(!faces||!overlayFaceCount(node))
     found.push(issue("OVERLAY_NO_FACES",[pairValue(node,"id")],
      "Overlay "+(pairValue(node,"id")??"?")+" is assigned no faces."));
   }
   walk(node.children);
  }
 };
 walk(context.parsed.nodes);
 return found;
}

/* --------------------------------------------------------- spatial AI checks */

const ROOM_HEADROOM_MIN=96;
const ROOM_AREA_MIN=20000;
const OVERLAP_VOLUME_MIN=64;
/** How thick an interpenetration has to be before it counts as a clash. The
 * shipped villa maps join their walls with 4-8 unit corner laps, which are
 * deliberate overlap and compile fine; a genuine brush clash (a prop-volume or a
 * duplicated solid placed inside another) is thicker than one texture-grid step
 * on every axis. Reporting the thin laps would bury the real clashes, so the
 * check states the threshold and reports the exact extents with each finding. */
const OVERLAP_MIN_THICKNESS=16;
const MAX_OVERLAP_PAIRS=4000;
/** The four furnishing layers a finished room carries: structure, built fitting,
 * loose furniture, and surface accent. A room that only has walls reads as an
 * empty box however correct its geometry is. */
const FOUR_LAYERS=Object.freeze([
 Object.freeze({layer:"shell",test:()=>true}),
 Object.freeze({layer:"fitting",
  test:name=>/^(?:func_door|func_brush|light|light_|env_|shadow_|skybox)/.test(name)}),
 Object.freeze({layer:"furniture",
  test:name=>/^prop_(?:static|dynamic|physics|door|ragdoll)/.test(name)}),
 Object.freeze({layer:"accent",
  test:name=>/^(?:infodecal|overlay|env_sprite|point_|sprite|decal|color_correction)/.test(name)})
]);

let cachedPacket=null;
/** The D1 extractor is the reviewed geometry model for rooms, headroom and prop
 * placement, so these checks measure through it instead of growing a second
 * voxel model. It is cached per byte digest because one session inspects the same
 * document repeatedly. */
function extractPacket(bytes){
 const sha=digest(bytes);
 if(cachedPacket&&cachedPacket.sha===sha)return cachedPacket.packet;
 const packet=extractDesignMetrics(bytes,{});
 cachedPacket={sha,packet};
 return packet;
}

function spatialChecks(context){
 const found=[],skipped=[];
 // Room-level judgements need the D1 standable model. Brush interpenetration does
 // not, so a document D1 cannot voxel (no standable floor) must still get its
 // geometry checked: the two lines of evidence fail independently.
 let packet=null;
 try{packet=extractPacket(context.bytes);}
 catch(error){
  skipped.push({code:"ROOM_METRICS",
   reason:error instanceof VmfError?error.code:String(error)});
 }
 const table=packet?.groups.topology.find(row=>row.id==="topology.roomTable");
 const rooms=Array.isArray(table?.value)?table.value:[];
 const placed=[];
 for(const entity of context.index.entities){
  const origin=pairValue(entity.node,"origin");
  if(!origin)continue;
  const values=origin.trim().split(/\s+/).map(Number);
  if(values.length!==3||values.some(value=>!Number.isFinite(value)))continue;
  placed.push({entity,origin:values});
 }
 for(const room of rooms){
  if((room.floorAreaSqUnits??0)<ROOM_AREA_MIN)continue;
  if((room.headroomMedian??Infinity)<ROOM_HEADROOM_MIN)
   found.push(issue("ROOM_HEADROOM_LOW",[room.id],
    "Room "+room.id+" has a median clear height of "+room.headroomMedian+
    " units, below the "+ROOM_HEADROOM_MIN+"-unit standing clearance this product requires.",
    {detail:{roomId:room.id,headroomMedian:room.headroomMedian,threshold:ROOM_HEADROOM_MIN}}));
  const inside=placed.filter(({origin})=>
   origin[0]>=room.bounds.min[0]&&origin[0]<=room.bounds.max[0]&&
   origin[1]>=room.bounds.min[1]&&origin[1]<=room.bounds.max[1]&&
   origin[2]>=room.bounds.min[2]&&origin[2]<=room.bounds.max[2]);
  const present=new Set();
  for(const {entity} of inside){
   const name=String(entity.classname??"").toLowerCase();
   for(const layer of FOUR_LAYERS)if(layer.test(name))present.add(layer.layer);
  }
  const missing=FOUR_LAYERS.map(layer=>layer.layer).filter(layer=>!present.has(layer));
  if(missing.length)
   found.push(issue("ROOM_LAYER_GAP",[room.id],
    "Room "+room.id+" is missing furnishing layer(s): "+missing.join(", ")+
    " ("+inside.length+" placed entities fall inside its bounds).",
    {detail:{roomId:room.id,missing,entityCount:inside.length}}));
 }
 const world=context.index.solids.filter(solid=>solid.owner==="world");
 const planesOf=solid=>{
  const planes=[];
  for(const side of solid.sides){
   try{planes.push(planeOf(side.node));}catch{return null;}
  }
  return planes;
 };
 const prepared=[];
 for(const solid of world){
  const planes=planesOf(solid);
  if(!planes)continue;
  const volume=convexFromPlanes(planes)?.volume;
  if(!volume)continue;
  const bounds=solid.bounds??boundsOf(solid.sides);
  if(!bounds)continue;
  prepared.push({solid,planes,volume,bounds});
 }
 // The AABB test is only a prefilter: two brushes cannot interpenetrate unless
 // their boxes overlap, so the exact polytope intersection runs on far fewer
 // pairs. The volume test stays exact, which is what removes the false hits an
 // AABB overlap would otherwise create on abutted and diagonal brushes.
 let candidates=0;
 for(let left=0;left<prepared.length;left++)for(let right=left+1;right<prepared.length;right++){
  const a=prepared[left],b=prepared[right];
  const touching=[0,1,2].every(axis=>Math.min(a.bounds.max[axis],b.bounds.max[axis])-
   Math.max(a.bounds.min[axis],b.bounds.min[axis])>0.01);
  if(!touching)continue;
  candidates++;
  if(candidates>MAX_OVERLAP_PAIRS){
   skipped.push({code:"BRUSH_OVERLAP",reason:"more than "+MAX_OVERLAP_PAIRS+
    " overlapping brush-box pairs, so exact intersection was not completed"});
   return {issues:found,skipped};
  }
  const shared=convexFromPlanes([...a.planes,...b.planes]);
  if(!shared||shared.volume<OVERLAP_VOLUME_MIN)continue;
  const extents=[0,1,2].map(axis=>Math.max(...shared.vertices.map(point=>point[axis]))-
   Math.min(...shared.vertices.map(point=>point[axis])));
  const thickness=Math.min(...extents);
  if(thickness<OVERLAP_MIN_THICKNESS)continue;
  found.push(issue("BRUSH_OVERLAP",[a.solid.id,b.solid.id],
   "Brushes "+a.solid.id+" and "+b.solid.id+" interpenetrate "+extents
    .map(value=>value.toFixed(0)).join("x")+" units ("+Math.round(shared.volume)+
   " cubic units), which is a clash rather than a wall lap.",
   {detail:{volume:Math.round(shared.volume),extents:extents.map(round6),
    smallerBrushVolume:Math.round(Math.min(a.volume,b.volume)),
    minThickness:OVERLAP_MIN_THICKNESS}}));
 }
 return {issues:found,skipped};
}

/* ------------------------------------------------------------------ public API */

/** Inspect any Source 1 VMF with the 23 official Hammer rows, leak evidence and
 * the AI spatial checks.
 *
 * @param {Buffer|Uint8Array|string} vmfBytesOrText
 * @param {object} [options]
 * @param {string|Uint8Array|object|null} [options.fgd] FGD text, bytes or a parsed class index
 * @param {string[]} [options.vpkIndexes] `*_dir.vpk` paths used for material existence
 * @param {string|null} [options.pointfilePath] `.lin` text or path
 * @param {string|null} [options.portalfilePath] `.prt` text or path
 * @param {boolean} [options.checkSpatial]
 * @returns {{ok:boolean,errorCount:number,warningCount:number,issues:Array<object>,
 *  pointfile:object|null,portalfile:object|null,summary:object}}
 */
export function inspectMap(vmfBytesOrText,options={}){
 if(options===null||typeof options!=="object")
  throw new VmfError("INSPECT_OPTIONS","Options must be an object");
 const {fgd=null,vpkIndexes=[],pointfilePath=null,portalfilePath=null,checkSpatial=true}=options;
 if(!Array.isArray(vpkIndexes)||vpkIndexes.some(entry=>typeof entry!=="string"||!entry.length))
  throw new VmfError("INSPECT_OPTIONS","vpkIndexes must be an array of index paths");
 if(typeof checkSpatial!=="boolean")
  throw new VmfError("INSPECT_OPTIONS","checkSpatial must be a boolean");
 const bytes=asBuffer(vmfBytesOrText);
 decodeVmf(bytes);
 const parsed=parseVmf(bytes);
 const index=indexDocument(parsed);
 const context={bytes,parsed,index,fgd:resolveFgdIndex(fgd),vpkIndexes};
 const issues=[],skipped=[];
 const collect=(result,code)=>{
  if(Array.isArray(result)){issues.push(...result);return;}
  if(result&&result.skipped)skipped.push({code,reason:result.skipped});
  if(result&&Array.isArray(result.issues))issues.push(...result.issues);
 };

 collect(checkPlayerStart(context),"NO_PLAYER_START");
 collect(checkDuplicatePlanes(context),"DUPLICATE_PLANES");
 collect(checkMissingTarget(context),"MISSING_TARGET");
 collect(checkInvalidTexture(context),"INVALID_TEXTURE");
 collect(checkSolidStructure(context),"INVALID_SOLID_STRUCTURE");
 collect(checkUnusedKeyvalue(context),"UNUSED_KEYVALUE");
 collect(checkEmptySolidEntity(context),"EMPTY_SOLID_ENTITY");
 collect(checkDuplicateKeyvalues(context),"DUPLICATE_KEYVALUES");
 collect(checkTextureAxes(context),"TEXTURE_AXIS_PERPENDICULAR");
 collect(checkDisplacementLightmap(context),"INVALID_DISPLACEMENT_LIGHTMAP");
 collect(checkDuplicateFaceId(context),"DUPLICATE_FACE_ID");
 collect(checkDuplicateNodeId(context),"DUPLICATE_NODE_ID");
 collect(checkBadConnections(context),"BAD_IO_CONNECTIONS");
 collect(checkVisgroupConsistency(context),"HIDDEN_CHILD_OF_ENTITY");
 collect(checkKillRace(context),"KILL_RACE");
 collect(checkOverlayNoFaces(context),"OVERLAY_NO_FACES");
 for(const solid of index.solids){
  collect(solidContentCheck(solid,"MIXED_FACE_CONTENTS"),"MIXED_FACE_CONTENTS");
  collect(solidContentCheck(solid,"INVALID_SOLID_CONTENTS"),"INVALID_SOLID_CONTENTS");
 }
 if(checkSpatial){
  const spatial=spatialChecks(context);
  issues.push(...spatial.issues);
  skipped.push(...spatial.skipped);
 }

 const pointfile=pointfilePath===null||pointfilePath===undefined?
  null:parsePointfile(readMaybeFile(pointfilePath));
 const portalfile=portalfilePath===null||portalfilePath===undefined?
  null:parsePortalFile(readMaybeFile(portalfilePath));

 const spawn=index.entities.find(entity=>PLAYER_START_PATTERN.test(entity.classname??""));
 let leak=null;
 if(pointfile)
  leak={source:"pointfile",detected:true,points:pointfile.pointCount,
   escapePoint:pointfile.end,polylineLengthUnits:pointfile.polylineLengthUnits};
 else if(spawn){
  const origin=pairValue(spawn.node,"origin");
  const values=origin?origin.trim().split(/\s+/).map(Number):null;
  const boxes=index.solids.filter(solid=>solid.owner==="world"&&solid.bounds)
   .map(solid=>solid.bounds);
  if(values&&values.length===3&&values.every(Number.isFinite)&&boxes.length){
   const probe=enclosureProbe(values,boxes);
   leak={source:"six-axis-probe",detected:!probe.sealed,sealed:probe.sealed,
    openAxes:probe.openAxes,origin:values,
    note:"axis-aligned AABB probe on world brushes; a hit means the spawn is not walled in along that axis, not that VBSP reported a leak"};
   if(!probe.sealed&&checkSpatial)
    issues.push(issue("LEAK_RISK",[spawn.id],
     "The spawn point has no world brush standing in direction(s) "+
     probe.openAxes.join(", ")+", so the map is open in those directions.",
     {detail:{openAxes:probe.openAxes}}));
  }
 }

 const errors=issues.filter(row=>row.severity==="error");
 const warnings=issues.filter(row=>row.severity==="warning");
 const infos=issues.filter(row=>row.severity==="info");
 const counts=new Map();
 for(const row of issues)counts.set(row.code,(counts.get(row.code)??0)+1);
 return {
  ok:errors.length===0,errorCount:errors.length,warningCount:warnings.length,
  issues,pointfile,portalfile,
  summary:{
   total:issues.length,errors:errors.length,warnings:warnings.length,
   infos:infos.length,ok:errors.length===0,
   autoFixable:issues.filter(row=>row.autoFixable).length,
   checks:HAMMER_CHECK_CATALOG.map(row=>({
    hammerStrId:row.hammerStrId,code:row.code,autoFixable:row.autoFixable,
    ran:!skipped.some(entry=>entry.code===row.code),
    issueCount:counts.get(row.code)??0
   })),
   checksRun:HAMMER_CHECK_CATALOG.length-skipped.length,
   checksSkipped:skipped,
   counts:[...counts.entries()].map(([code,count])=>({code,count}))
    .sort((left,right)=>left.code.localeCompare(right.code)),
   leak,
   brushCount:index.solids.length,faceCount:index.sides.length,
   entityCount:index.entities.length
  }
 };
}

/* ---------------------------------------------------------------- auto repair */

const AUTO_FIXABLE=new Set(HAMMER_CHECK_CATALOG.filter(row=>row.autoFixable)
 .map(row=>row.code));

/** The world-aligned orthogonal basis Hammer uses when a face is reset, chosen by
 * the dominant axis of the face normal. Every face the shipped fixtures carry
 * already uses one of these three bases. */
function worldAlignedBasis(normal){
 const magnitude=normal.map(value=>Math.abs(value));
 const dominant=magnitude.indexOf(Math.max(...magnitude));
 if(dominant===2)return [[1,0,0],[0,-1,0]];
 if(dominant===0)return [[0,1,0],[0,0,-1]];
 return [[1,0,0],[0,0,-1]];
}

/** Expand a token span to the whole lines it occupies, including the trailing
 * newline, so deleting a pair leaves no blank line behind. */
function lineSpanAround(text,start,end){
 let begin=start;
 while(begin>0&&text[begin-1]!=="\n"&&/\s/.test(text[begin-1]))begin--;
 while(begin>0&&text[begin-1]!=="\n")begin--;
 let finish=end;
 while(finish<text.length&&text[finish]!=="\n"&&/\s/.test(text[finish]))finish++;
 if(text[finish]==="\n")finish++;
 return [begin,finish];
}

const formatNumber=value=>{
 const rounded=Number(value.toFixed(3));
 return String(Object.is(rounded,-0)?0:rounded);
};

/** Repair the deterministic subset of the 23 rows. Every edit is a span
 * replacement over the original text, so untouched bytes stay byte-identical,
 * and the result is re-parsed before it is returned. */
/** @param {object} [options]
 * @param {string[]|null} [options.codes] catalog codes to repair; null means all
 * @param {string|Uint8Array|object|null} [options.fgd] FGD used to decide whether
 *  an empty entity is a solid class, so a brushless `func_detail` is deleted while
 *  a brushless point class is left alone */
export function autoFixMap(vmfBytesOrText,options={}){
 const {codes=null,fgd=null}=options;
 if(codes!==null&&(!Array.isArray(codes)||codes.some(code=>typeof code!=="string")))
  throw new VmfError("AUTO_FIX_OPTIONS","codes must be an array of catalog codes or null");
 const requested=codes===null?[...AUTO_FIXABLE]:codes;
 for(const code of requested)
  if(!AUTO_FIXABLE.has(code))
   throw new VmfError("AUTO_FIX_UNSUPPORTED","No deterministic repair exists for "+code);
 const bytes=asBuffer(vmfBytesOrText);
 const parsed=parseVmf(bytes);
 const index=indexDocument(parsed);
 const fgdIndex=resolveFgdIndex(fgd);
 const text=parsed.text;
 const edits=[];

 if(requested.includes("TEXTURE_AXIS_PERPENDICULAR")){
  for(const side of index.sides){
   const inspected=axisDefects(side);
   if(!inspected||!inspected.defects.length)continue;
   const [u,v]=worldAlignedBasis(inspected.plane.normal);
   for(const key of ["uaxis","vaxis"]){
    const axis=axisOf(side.node,key);
    if(!axis)continue;
    const vector=key==="uaxis"?u:v;
    const formatted="["+vector.map(formatNumber).join(" ")+" "+
     formatNumber(axis.offset)+"] "+formatNumber(axis.scale);
    edits.push({start:axis.span[0],end:axis.span[1],text:"\""+formatted+"\"",
     code:"TEXTURE_AXIS_PERPENDICULAR"});
   }
  }
 }

 if(requested.includes("DUPLICATE_FACE_ID")){
  // Hammer draws object ids from one document-wide counter, so a fresh face id
  // must dodge every existing id — not just the other face ids — or the repair
  // would hand a face the id the worldspawn or a solid already owns.
  const used=new Set();
  const reserve=nodes=>{
   for(const node of nodes){
    if(!isBlockNode(node))continue;
    for(const entry of pair(node,"id"))used.add(entry.value.trim());
    reserve(node.children);
   }
  };
  reserve(parsed.nodes);
  let next=1;
  while(used.has(String(next)))next++;
  for(const solid of index.solids){
   const seen=new Set();
   for(const side of solid.sides){
    if(side.id===null)continue;
    if(!seen.has(side.id)){seen.add(side.id);continue;}
    const declared=pair(side.node,"id");
    if(declared.length!==1)continue;
    while(used.has(String(next)))next++;
    edits.push({start:declared[0].valueSpan[0],end:declared[0].valueSpan[1],
     text:"\""+next+"\"",code:"DUPLICATE_FACE_ID"});
    seen.add(String(next));
    used.add(String(next));
    next++;
   }
  }
 }

 if(requested.includes("DUPLICATE_NODE_ID")){
  const used=new Set();
  for(const entity of index.entities)
   for(const key of NODE_ID_KEYS)
    for(const entry of entity.pairs.filter(candidate=>candidate.key===key))
     if(entry.value.trim())used.add(entry.value.trim());
  const assigned=new Set();
  for(const entity of index.entities)
   for(const key of NODE_ID_KEYS)
    for(const entry of entity.pairs.filter(candidate=>candidate.key===key)){
     const identity=entry.value.trim();
     if(!identity)continue;
     if(!assigned.has(identity)){assigned.add(identity);continue;}
     let candidate=Number(identity)+1;
     while(used.has(String(candidate)))candidate++;
     edits.push({start:entry.valueSpan[0],end:entry.valueSpan[1],
      text:"\""+candidate+"\"",code:"DUPLICATE_NODE_ID"});
     assigned.add(String(candidate));
     used.add(String(candidate));
    }
 }

 if(requested.includes("DUPLICATE_KEYVALUES")){
  for(const entity of index.entities){
   const grouped=new Map();
   for(const entry of entity.pairs){
    if(!grouped.has(entry.key))grouped.set(entry.key,[]);
    grouped.get(entry.key).push(entry);
   }
   for(const entries of grouped.values()){
    if(entries.length<2)continue;
    // Hammer keeps the last declaration, so every earlier one is dropped.
    for(const entry of entries.slice(0,-1)){
     const [begin,finish]=lineSpanAround(text,entry.span[0],entry.span[1]);
     edits.push({start:begin,end:finish,text:"",code:"DUPLICATE_KEYVALUES"});
    }
   }
  }
 }

 if(requested.includes("EMPTY_SOLID_ENTITY")){
  for(const entity of index.entities){
   if(entity.solids.length||!isSolidClass(fgdIndex,entity.classname))continue;
   const [begin,finish]=lineSpanAround(text,entity.node.span[0],entity.node.span[1]);
   edits.push({start:begin,end:finish,text:"",code:"EMPTY_SOLID_ENTITY"});
  }
 }

 if(requested.includes("OVERLAY_NO_FACES")){
  const walk=nodes=>{
   for(const node of nodes){
    if(!isBlockNode(node))continue;
    if(node.name==="overlay"&&(!block(node,"sides").length||!overlayFaceCount(node))){
     const [begin,finish]=lineSpanAround(text,node.span[0],node.span[1]);
     edits.push({start:begin,end:finish,text:"",code:"OVERLAY_NO_FACES"});
    }
    walk(node.children);
   }
  };
  walk(parsed.nodes);
 }

 if(requested.includes("KILL_RACE")){
  for(const entity of index.entities){
   const rows=connectionRows(entity).filter(row=>row.decoded);
   for(const kill of rows.filter(row=>row.decoded.input==="Kill")){
    const competing=rows.filter(row=>row!==kill&&row.decoded.delay===kill.decoded.delay);
    if(!competing.length)continue;
    const tokens=kill.entry.value.trim().split(/\s+/);
    tokens[tokens.length-2]=(Number(kill.decoded.delay)+0.01).toFixed(2);
    edits.push({start:kill.entry.valueSpan[0],end:kill.entry.valueSpan[1],
     text:"\""+tokens.join(" ")+"\"",code:"KILL_RACE"});
    break;
   }
  }
 }

 if(requested.includes("BAD_IO_CONNECTIONS")){
  const known=new Set(index.entities.map(entity=>entity.targetname).filter(Boolean));
  for(const entity of index.entities){
   for(const row of connectionRows(entity)){
    const decoded=row.decoded;
    const broken=!decoded||(!known.has(decoded.target)&&!SPECIAL_TARGETS.has(decoded.target));
    if(!broken)continue;
    const [begin,finish]=lineSpanAround(text,row.entry.span[0],row.entry.span[1]);
    edits.push({start:begin,end:finish,text:"",code:"BAD_IO_CONNECTIONS"});
   }
  }
 }

 if(!edits.length)return {bytes,next:bytes,fixedCount:0,fixedCodes:[]};

 // Sorting by position and preferring the longer span means overlapping
 // removals collapse into one deletion instead of corrupting each other.
 const ordered=[...edits].sort((left,right)=>left.start-right.start||right.end-left.end);
 const applied=[];
 let cursor=-1;
 for(const edit of ordered){
  if(edit.start<cursor)continue;
  applied.push(edit);
  cursor=edit.end;
 }
 let output="";
 let at=0;
 for(const edit of applied){
  output+=text.slice(at,edit.start)+edit.text;
  at=edit.end;
 }
 output+=text.slice(at);
 const next=Buffer.from(new TextEncoder().encode(output));
 let reparsed;
 try{reparsed=parseVmf(next);}
 catch(error){
  throw new VmfError("AUTO_FIX_ROUNDTRIP","Repair produced an unparsable document: "+
   (error instanceof VmfError?error.code:String(error)));
 }
 if(reparsed.entities.length!==parsed.entities.length&&
    !applied.some(edit=>edit.code==="EMPTY_SOLID_ENTITY"))
  throw new VmfError("AUTO_FIX_ROUNDTRIP","Repair changed the entity set unexpectedly");
 return {bytes:next,next,fixedCount:applied.length,
  fixedCodes:[...new Set(applied.map(edit=>edit.code))].sort()};
}

