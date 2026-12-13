/**
 * AI-Hammer universal CSG brush engine and construction primitives (Phase 3,
 * HB-044).
 *
 * Hammer's brush toolset — `ClipWinding` at `0x10016be0`, `Clip`, `Carve`,
 * `MakeHollow`, the stock block dialogs — exists to turn a handful of numbers
 * into convex solids whose faces are *always* legal. This module reimplements
 * that job as pure functions over `MapDocument`, so an AI never touches a
 * mouse: it states bounds or planes and gets back brush IDs plus a compact JSON
 * summary.
 *
 * The rules that make results trustworthy, all enforced here rather than left
 * for `vbsp` to discover later:
 *
 *  1. **Convex, closed, non-degenerate.** Plane sets are verified to enclose
 *     volume before anything is written. Hammer's "Invalid solid structure" is
 *     a construction-time refusal, never a file a compiler rejects later.
 *  2. **Orthonormal, in-plane world UV on every generated face.** An axis along
 *     the face normal is Hammer's `STR_40010` "texture axis perpendicular to
 *     face" — the defect that rendered a whole round of walls solid red.
 *     `surfaceAxes` derives both axes inside the face plane, so it cannot occur.
 *  3. **No redundant faces.** Duplicate and non-contributing planes produce
 *     sliver faces, which `vbsp` reports as microbrushes, so they are dropped.
 *  4. **Failures do not pollute the document.** Multi-brush operations run in one
 *     `MapDocument` transaction and roll back on refusal, so a half-built
 *     staircase never survives.
 *
 * Conventions shared with the rest of the repository:
 *  - Plane winding is Source's: `cross(b-a, c-a)` points **into** the valid half
 *    space; interior satisfies `dot(normal, p) >= d`.
 *  - `clipWinding` classifies points as front / back / on exactly like the
 *    decompiled routine and reports the counts, so a degenerate cut is visible.
 *
 * A deliberate boundary: `MapDocument` exposes no side-level edit API and keeps
 * its text private, so this module mutates *geometry* through the document's own
 * `addSolid` / `addEntity` / `removeSolid` / `removeEntity`. Operations that move
 * existing brushes (`tieToEntity`, `moveToWorld`) therefore re-create them and
 * report `uvRegenerated: true`; texture alignment must be re-run through
 * `surface.mjs` if exact texture lock is needed. That is stated on the result
 * rather than hidden.
 *
 * Error codes: `GEOMETRY_PLANE` / `GEOMETRY_DEGENERATE` / `GEOMETRY_PRIMITIVE` /
 * `GEOMETRY_PARAM` / `GEOMETRY_CLIP` / `GEOMETRY_CARVE` / `GEOMETRY_HOLLOW` /
 * `GEOMETRY_TIE` / `GEOMETRY_ASSEMBLY`, plus the document's own codes.
 */
import {VmfError} from "../vmf-lossless.mjs";
import {brushBounds} from "./document.mjs";

export const GEOMETRY_SCHEMA="ai-hammer-geometry-v1";
export const CLIP_WINDING_SCHEMA="ai-hammer-clip-winding-v1";
export const PRIMITIVE_SCHEMA="ai-hammer-geometry-primitive-v1";
export const ASSEMBLY_SCHEMA="ai-hammer-geometry-assembly-v1";

/** Source's own limits (compiler headers cited in docs/hammer-knowledge-r370.md). */
export const MIN_FACES=4;
export const MAX_FACES=32;
export const MAX_COORD=16384;
/** `sv_stepsize = 18`; 16 leaves 2u of climb margin. */
export const MAX_STEP_RISE=16;
export const MIN_TREAD=16;
export const MIN_STAIR_WIDTH=48;
export const DEFAULT_MATERIAL="TOOLS/TOOLSNODRAW";
export const DEV_MATERIAL="DEV/DEV_MEASUREGENERIC01";
export const TRANSLUCENT_GLASS="GLASS/GLASSWINDOW070A";

const EPS=1e-4;
const ON_PLANE=1e-4;

/* ------------------------------ vector math ------------------------------ */

const add=(a,b)=>[a[0]+b[0],a[1]+b[1],a[2]+b[2]];
const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const mul=(a,s)=>[a[0]*s,a[1]*s,a[2]*s];
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const length=a=>Math.hypot(a[0],a[1],a[2]);
const unit=a=>{
 const len=length(a);
 if(!Number.isFinite(len)||len<1e-9)
  throw new VmfError("GEOMETRY_PLANE","Cannot normalise a zero-length vector");
 return mul(a,1/len);
};
const round6=value=>{
 if(!Number.isFinite(value))throw new VmfError("GEOMETRY_PARAM","Expected a finite number, received "+value);
 const rounded=Math.round(value*1e6)/1e6;
 return Object.is(rounded,-0)?0:rounded;
};
const fmt=value=>String(round6(value));

function assertPoint(value,code,what){
 if(!Array.isArray(value)||value.length!==3||value.some(component=>
  typeof component!=="number"||!Number.isFinite(component)||Math.abs(component)>MAX_COORD))
  throw new VmfError(code,what+" must be three finite coordinates within ±"+MAX_COORD+
   ", received "+JSON.stringify(value));
 return value.map(round6);
}

function assertDocument(doc,what){
 if(!doc||typeof doc.addSolid!=="function"||typeof doc.beginTransaction!=="function")
  throw new VmfError("GEOMETRY_PARAM",what+" needs a MapDocument");
}

/* ------------------------------- planes ---------------------------------- */

/** Plane in Source's convention: interior is `dot(normal, p) >= d`. */
export function makePlane(input){
 if(input==null||typeof input!=="object")
  throw new VmfError("GEOMETRY_PLANE","A plane must be an object or three points");
 if(Array.isArray(input)){
  if(input.length!==3)throw new VmfError("GEOMETRY_PLANE","Three points define a plane");
  const [a,b,c]=input.map((point,index)=>assertPoint(point,"GEOMETRY_PLANE","Plane point "+index));
  const raw=cross(sub(b,a),sub(c,a));
  if(length(raw)<1e-9)throw new VmfError("GEOMETRY_PLANE","Plane points are collinear");
  const normal=unit(raw);
  return Object.freeze({normal,d:round6(dot(normal,a))});
 }
 if(Array.isArray(input.normal)&&typeof input.d==="number")
  return Object.freeze({normal:unit(assertPoint(input.normal,"GEOMETRY_PLANE","Plane normal")),
   d:round6(input.d)});
 if(Array.isArray(input.points))return makePlane(input.points);
 throw new VmfError("GEOMETRY_PLANE",
  "A plane needs {normal,d} or {points:[a,b,c]}, received "+JSON.stringify(input));
}

/** `{normal,d}` through a point with a given normal. */
export function planeThrough(point,normal){
 const n=unit(normal);
 return Object.freeze({normal:n,d:round6(dot(n,assertPoint(point,"GEOMETRY_PLANE","Plane point")))});
}

/** A Source three-point plane string, e.g. `(0 0 0) (64 0 0) (64 64 0)`. */
export function planeTextFromPoints(a,b,c){
 return "("+a.map(fmt).join(" ")+") ("+b.map(fmt).join(" ")+") ("+c.map(fmt).join(" ")+")";
}

const PLANE_TEXT=/^\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\)\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\)\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\)$/;

/** Parse a Source three-point plane string back into `{normal,d}`. */
export function parsePlaneText(text){
 const match=PLANE_TEXT.exec(String(text??"").trim());
 if(!match)throw new VmfError("GEOMETRY_PLANE","Not an exact Source plane string: "+JSON.stringify(text));
 const numbers=match.slice(1,10).map(Number);
 const points=[numbers.slice(0,3),numbers.slice(3,6),numbers.slice(6,9)];
 return makePlane(points);
}

/* ------------------------------- geometry -------------------------------- */

/** Three planes -> their meeting point, or null when they are not independent. */
export function intersectThreePlanes(a,b,c){
 const bc=cross(b.normal,c.normal),ca=cross(c.normal,a.normal),ab=cross(a.normal,b.normal);
 const denominator=dot(a.normal,bc);
 if(!Number.isFinite(denominator)||Math.abs(denominator)<1e-9)return null;
 return mul(add(add(mul(bc,a.d),mul(ca,b.d)),mul(ab,c.d)),1/denominator);
}

/** Vertices of the convex region `dot(n,p) >= d`; exact for convex sets. */
export function solidVertices(planes){
 if(!Array.isArray(planes)||planes.length<MIN_FACES)return [];
 const vertices=[];
 for(let i=0;i<planes.length;i+=1)
  for(let j=i+1;j<planes.length;j+=1)
   for(let k=j+1;k<planes.length;k+=1){
    const point=intersectThreePlanes(planes[i],planes[j],planes[k]);
    if(!point)continue;
    if(planes.some(plane=>dot(plane.normal,point)-plane.d<-EPS))continue;
    if(vertices.some(existing=>Math.abs(existing[0]-point[0])<EPS&&
     Math.abs(existing[1]-point[1])<EPS&&Math.abs(existing[2]-point[2])<EPS))continue;
    vertices.push(point.map(round6));
   }
 return vertices;
}

/** True when the plane set encloses real volume. */
export function isClosedSolid(planes){
 const vertices=solidVertices(planes);
 if(vertices.length<4)return false;
 for(let axis=0;axis<3;axis+=1){
  const values=vertices.map(vertex=>vertex[axis]);
  if(Math.max(...values)-Math.min(...values)<=EPS)return false;
 }
 return true;
}

/** Ring of a face's vertices, ordered so the three-point plane winds inward. */
export function orderFaceRing(vertices,plane){
 const normal=unit(makePlane(plane).normal);
 const helper=Math.abs(normal[2])>0.9?[0,1,0]:[0,0,1];
 const u=unit(cross(helper,normal));
 const v=unit(cross(normal,u));
 const centre=mul(vertices.reduce((total,vertex)=>add(total,vertex),[0,0,0]),1/vertices.length);
 return [...vertices].map(vertex=>{
  const offset=sub(vertex,centre);
  return {vertex,angle:Math.atan2(dot(offset,v),dot(offset,u))};
 }).sort((left,right)=>left.angle-right.angle).map(entry=>entry.vertex);
}

function faceVertices(vertices,plane){
 const onPlane=vertices.filter(vertex=>Math.abs(dot(plane.normal,vertex)-plane.d)<ON_PLANE);
 if(onPlane.length<3)return [];
 return orderFaceRing(onPlane,plane);
}

/** Drop duplicate and non-contributing planes so no sliver face is emitted.
 *
 * The redundancy test is exact, and it has to be: two parallel planes that both
 * bound the set look redundant *relative to each other* by any "does the vertex
 * count change" test, so both get dropped and the solid loses a face. Two
 * convex regions are equal exactly when every vertex of one satisfies every
 * halfspace of the other, so a plane `p` is redundant iff the region without it
 * is still closed **and** all of its vertices already satisfy `p`. That drops
 * the weaker of two parallel planes and keeps the binding one.
 */
export function reducePlanes(planes){
 // Normalise geometry but keep each plane's own extra fields (`material`), so a
 // per-face material decided by an assembly is not silently dropped here.
 const normalised=planes.map(plane=>{
  const made=makePlane(plane);
  return typeof plane.material==="string"?Object.freeze({...made,material:plane.material}):made;
 });
 const unique=[];
 for(const plane of normalised){
  if(!unique.some(existing=>Math.abs(dot(existing.normal,plane.normal)-1)<1e-6&&
   Math.abs(existing.d-plane.d)<ON_PLANE))unique.push(plane);
 }
 const redundant=new Set();
 for(const plane of unique){
  const others=unique.filter(candidate=>candidate!==plane);
  if(others.length<MIN_FACES)continue;
  if(!isClosedSolid(others))continue;
  // `others` is a closed region. Plane `p` adds nothing iff that whole region
  // already lies inside `p`'s half space, i.e. every vertex of `others`
  // satisfies `dot(p.normal, v) >= p.d`. Testing the opposite direction would
  // discard the *binding* plane and keep the weak one, which inverts the solid.
  const vertices=solidVertices(others);
  if(vertices.every(vertex=>dot(plane.normal,vertex)-plane.d>=-ON_PLANE))redundant.add(plane);
 }
 const kept=unique.filter(plane=>!redundant.has(plane));
 return kept.length>=MIN_FACES?kept:unique;
}

/** Orthonormal texture axes, both lying in the face plane.
 *
 * `dot(normal, axis) === 0` is the invariant that makes `STR_40010`
 * impossible. */
export function surfaceAxes(plane){
 const normal=unit(makePlane(plane).normal);
 const helper=Math.abs(normal[2])<0.9?[0,0,1]:[1,0,0];
 const u=unit(cross(helper,normal));
 const v=unit(cross(normal,u));
 return Object.freeze({u,v,
  uaxis:"["+u.map(fmt).join(" ")+" 0] 0.25",
  vaxis:"["+v.map(fmt).join(" ")+" 0] 0.25"});
}

/**
 * Turn a plane set into a legal brush description.
 *
 * Returns `{sides,planes,vertices,bounds,faceCount}`; `sides` is exactly what
 * `MapDocument.addSolid()` accepts. `Clip`, `Carve`, `Hollow` and every
 * primitive funnel through here, so legality is decided once.
 *
 * @param {Array} planes `{normal,d}`, three-point arrays, or `{points,material}`
 * @param {object} [options]
 * @param {string} [options.material] used for every face
 * @param {boolean} [options.mapMaterials] use each plane's own `material`
 */
export function buildSolidFromPlanes(planes,{material=DEFAULT_MATERIAL,mapMaterials=false}={}){
 if(!Array.isArray(planes)||planes.length<MIN_FACES)
  throw new VmfError("GEOMETRY_PLANE","A solid needs at least "+MIN_FACES+" planes");
 if(planes.length>256)throw new VmfError("GEOMETRY_PLANE","Too many input planes ("+planes.length+")");
 const normalised=planes.map(plane=>{
  const made=makePlane(plane);
  return typeof plane.material==="string"?Object.freeze({...made,material:plane.material}):made;
 });
 const reduced=reducePlanes(normalised);
 if(reduced.length<MIN_FACES)
  throw new VmfError("GEOMETRY_DEGENERATE",
   "The plane set encloses no volume with "+reduced.length+" faces");
 if(!isClosedSolid(reduced))
  throw new VmfError("GEOMETRY_DEGENERATE","The plane set does not enclose a closed volume");
 const vertices=solidVertices(reduced);
 const sides=[];
 for(const plane of reduced){
  const ring=faceVertices(vertices,plane);
  if(ring.length<3)continue;
  const axes=surfaceAxes(plane);
  const chosen=mapMaterials&&typeof plane.material==="string"?plane.material:material;
  const [a,b,c]=ring;
  sides.push(Object.freeze({plane:planeTextFromPoints(a,b,c),material:chosen,
   uaxis:axes.uaxis,vaxis:axes.vaxis,ring:Object.freeze(ring)}));
 }
 if(sides.length<MIN_FACES)
  throw new VmfError("GEOMETRY_DEGENERATE","Only "+sides.length+" faces have area; that is not a solid");
 if(sides.length>MAX_FACES)
  throw new VmfError("GEOMETRY_DEGENERATE",
  "A Source brush takes at most "+MAX_FACES+" faces, this has "+sides.length);
 const bounds=brushBounds(reduced);
 if(!bounds)throw new VmfError("GEOMETRY_DEGENERATE","The plane set has no bounding volume");
 return Object.freeze({sides:Object.freeze(sides),planes:Object.freeze(reduced),
  vertices:Object.freeze(vertices),bounds,faceCount:sides.length});
}

/* ----------------------------- ClipWinding ------------------------------- */

/**
 * Faithful `ClipWinding` (`hammer_dll_x86 0x10016be0`).
 *
 * The decompiled routine walks a polygon's edges, classifies each point against
 * the plane as front / back / on, and emits the requested part of the polygon,
 * inserting exactly one intersection point where an edge crosses. The two
 * behaviours a naive version gets wrong are both preserved:
 *
 *  - a point within `ON_PLANE` of the plane counts as **on**, not front, so a
 *    cut along an existing edge adds no duplicate vertex;
 *  - each intersection is projected back onto the plane, because floating point
 *    otherwise leaves a vertex a few 1e-7 units off the cutting plane, which is
 *    enough for `vbsp` to call the brush invalid.
 *
 * @param {Array<Array<number>>} points polygon winding
 * @param {object} plane `{normal,d}`; interior is `dot(n,p) >= d`
 * @param {"front"|"back"} keep which half space to return
 */
export function clipWinding(points,plane,keep="front"){
 if(!Array.isArray(points)||points.length<3)
  throw new VmfError("GEOMETRY_CLIP","A winding needs at least three points");
 const winding=points.map((point,index)=>assertPoint(point,"GEOMETRY_CLIP","Winding point "+index));
 if(keep!=="front"&&keep!=="back")
  throw new VmfError("GEOMETRY_CLIP","keep must be \"front\" or \"back\", received "+JSON.stringify(keep));
 const surface=makePlane(plane);
 const distances=winding.map(point=>dot(surface.normal,point)-surface.d);
 let front=0,back=0,onPlane=0;
 for(const distance of distances){
  if(distance>ON_PLANE)front+=1;
  else if(distance<-ON_PLANE)back+=1;
  else onPlane+=1;
 }
 const wanted=keep==="front"?distance=>distance>=-ON_PLANE:distance=>distance<=ON_PLANE;
 if(distances.every(wanted))
  return Object.freeze({points:Object.freeze(winding.map(point=>Object.freeze(point))),
   kept:keep,front,back,onPlane,clipped:false});
 if(distances.every(distance=>!wanted(distance)))
  return Object.freeze({points:Object.freeze([]),kept:keep,front,back,onPlane,clipped:true});

 const result=[];
 const count=winding.length;
 for(let index=0;index<count;index+=1){
  const current=winding[index],next=winding[(index+1)%count];
  const currentDistance=distances[index],nextDistance=distances[(index+1)%count];
  if(wanted(currentDistance))result.push(current);
  // Only a genuine front/back crossing contributes a vertex. An edge lying in
  // the plane is already represented by its endpoints.
  const crosses=(currentDistance>ON_PLANE&&nextDistance<-ON_PLANE)||
   (currentDistance<-ON_PLANE&&nextDistance>ON_PLANE);
  if(crosses){
   const t=currentDistance/(currentDistance-nextDistance);
   const point=add(current,mul(sub(next,current),t));
   const residual=dot(surface.normal,point)-surface.d;
   result.push(add(point,mul(surface.normal,-residual)).map(round6));
  }
 }
 const cleaned=[];
 for(const point of result){
  const previous=cleaned.at(-1);
  if(!previous||Math.abs(previous[0]-point[0])>EPS||Math.abs(previous[1]-point[1])>EPS||
   Math.abs(previous[2]-point[2])>EPS)cleaned.push(point);
 }
 if(cleaned.length>1){
  const first=cleaned[0],last=cleaned.at(-1);
  if(Math.abs(first[0]-last[0])<EPS&&Math.abs(first[1]-last[1])<EPS&&
   Math.abs(first[2]-last[2])<EPS)cleaned.pop();
 }
 return Object.freeze({points:Object.freeze(cleaned.map(point=>Object.freeze(point))),
  kept:keep,front,back,onPlane,clipped:true});
}

/* ------------------------------ plane sets ------------------------------- */

function assertBounds(bounds,what="bounds"){
 if(!bounds||typeof bounds!=="object")
  throw new VmfError("GEOMETRY_PARAM",what+" must be {min:[x,y,z],max:[x,y,z]}");
 const min=assertPoint(bounds.min,"GEOMETRY_PARAM",what+".min");
 const max=assertPoint(bounds.max,"GEOMETRY_PARAM",what+".max");
 for(let axis=0;axis<3;axis+=1)
  if(max[axis]-min[axis]<=0)
   throw new VmfError("GEOMETRY_PARAM",what+" must have positive extent on axis "+
    "xyz"[axis]+", received "+(max[axis]-min[axis]));
 return Object.freeze({min:Object.freeze(min),max:Object.freeze(max)});
}

/** Six planes of an axis-aligned box. Interior is `dot(n,p) >= d`. */
export function boxPlanes(min,max){
 const [x0,y0,z0]=min,[x1,y1,z1]=max;
 return Object.freeze([
  {normal:[1,0,0],d:x0},{normal:[-1,0,0],d:-x1},
  {normal:[0,1,0],d:y0},{normal:[0,-1,0],d:-y1},
  {normal:[0,0,1],d:z0},{normal:[0,0,-1],d:-z1}]);
}

/**
 * Six planes of a box in an arbitrary orthonormal frame.
 *
 * `axes` is the frame and `half` the half-extents. Each plane's normal points
 * **inward** (Source's convention here: interior is `dot(n,p) >= d`), which is
 * why the outward direction is negated for each pair.
 */
export function orientedBoxPlanes(centre,axes,half){
 const [u,v,w]=axes.map(unit);
 const [hu,hv,hw]=half;
 return Object.freeze([
  planeThrough(sub(centre,mul(u,hu)),u),planeThrough(add(centre,mul(u,hu)),mul(u,-1)),
  planeThrough(sub(centre,mul(v,hv)),v),planeThrough(add(centre,mul(v,hv)),mul(v,-1)),
  planeThrough(sub(centre,mul(w,hw)),w),planeThrough(add(centre,mul(w,hw)),mul(w,-1))]);
}

/**
 * Planes of a regular prism: `segments` radial faces plus two caps.
 *
 * The radial plane at angle `a` is tangent to the circle from inside, so its
 * inward normal points back at the centre — the negation of the outward radial
 * direction. Getting this backwards inverts the solid and makes it fail the
 * closed-volume test, which is how the sign convention here was caught.
 */
export function prismPlanes(centre,radius,segments,z0,z1,phase=0){
 if(!Number.isInteger(segments)||segments<3||segments>64)
  throw new VmfError("GEOMETRY_PARAM","segments must be an integer 3..64, received "+JSON.stringify(segments));
 if(!(radius>0))throw new VmfError("GEOMETRY_PARAM","radius must be positive");
 const planes=[];
 for(let index=0;index<segments;index+=1){
  const angle=phase+(2*Math.PI*index)/segments;
  const outward=[Math.cos(angle),Math.sin(angle),0];
  // The tangent plane touches the circle at centre + radius*outward; the
  // interior lies on the centre side of it.
  planes.push(planeThrough(add([centre[0],centre[1],0],mul(outward,radius)),
   mul(outward,-1)));
 }
 planes.push({normal:[0,0,1],d:z0},{normal:[0,0,-1],d:-z1});
 return Object.freeze(planes);
}

/* ------------------------- document plumbing ----------------------------- */

function addBuilt(doc,built,detail,entityId){
 if(!detail&&entityId==null)return doc.addSolid({sides:built.sides}).solidId;
 const owner=entityId??doc.addEntity({classname:"func_detail"}).entityId;
 return doc.addSolid({sides:built.sides,parent:owner}).solidId;
}

/** Plane set of an existing brush, read from its own face strings. */
export function planesOfSolid(doc,solidId){
 assertDocument(doc,"planesOfSolid");
 const solid=doc.getSolid(solidId);
 if(solid.displaced)
  throw new VmfError("GEOMETRY_PARAM","Brush "+solidId+" carries a displacement and is not a plane set");
 return Object.freeze(solid.sides.map(side=>parsePlaneText(side.plane)));
}

/** Run `work` in one transaction; roll back on any refusal. */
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

/* ------------------------------ primitives ------------------------------- */

/**
 * Every stock Hammer primitive from one parameter form.
 *
 * `detail: true` routes the brush into `func_detail` instead of the world:
 * architecture fine detail belongs there, or `vbsp` turns it into VisLeaf
 * explosion. Curved kinds return several convex pieces because a concave single
 * brush is not a legal Source solid.
 *
 * @param {MapDocument} doc
 * @param {object} opts
 * @param {"block"|"wedge"|"cylinder"|"arch"|"torus"} opts.kind
 * @param {{min:number[],max:number[]}} opts.bounds
 * @param {number} [opts.segments] radial resolution, 8..64
 * @param {number} [opts.thickness] arch wall thickness / torus tube radius
 * @param {string} [opts.material]
 * @param {boolean} [opts.detail=false]
 */
export function createPrimitive(doc,opts={}){
 assertDocument(doc,"createPrimitive");
 const {kind}=opts;
 if(!["block","wedge","cylinder","arch","torus"].includes(kind))
  throw new VmfError("GEOMETRY_PRIMITIVE","Unknown primitive "+JSON.stringify(kind)+
   "; expected block, wedge, cylinder, arch or torus");
 const {min,max}=assertBounds(opts.bounds);
 const material=opts.material??DEV_MATERIAL;
 const detail=opts.detail===true;
 if(opts.detail!=null&&typeof opts.detail!=="boolean")
  throw new VmfError("GEOMETRY_PARAM","detail must be a boolean");
 const [width,depth,height]=[0,1,2].map(axis=>max[axis]-min[axis]);

 if(kind==="block"){
  const built=buildSolidFromPlanes(boxPlanes(min,max),{material});
  return atomic(doc,"createPrimitive:block",()=>{
   const solidId=addBuilt(doc,built,detail,null);
   return Object.freeze({schema:PRIMITIVE_SCHEMA,kind,solidIds:Object.freeze([solidId]),
    solidId,detail,pieceCount:1,faceCount:built.faceCount,bounds:built.bounds});
  });
 }

 if(kind==="wedge"){
  // A triangular prism: the cross-section is the triangle
  // `(y0,z0) (y1,z0) (y0,z1)`, extruded along x. The ramp therefore rises from
  // the bottom edge at +y to the top edge at -y, which is Hammer's stock wedge.
  // There is no +y face and no top face: at `y1` the section is a single edge.
  const [x0,y0,z0]=min,[x1,y1,z1]=max;
  const run=y1-y0,rise=z1-z0;
  if(run<=0||rise<=0)throw new VmfError("GEOMETRY_PARAM","A wedge needs positive depth and height");
  // Hypotenuse through (y1,z0) and (y0,z1); interior lies below it.
  const slopeNormal=unit([0,-rise,-run]);
  const planes=[
   {normal:[1,0,0],d:x0},{normal:[-1,0,0],d:-x1},
   {normal:[0,1,0],d:y0},{normal:[0,0,1],d:z0},
   planeThrough([x0,y0,z1],slopeNormal)];
  const built=buildSolidFromPlanes(planes,{material});
  return atomic(doc,"createPrimitive:wedge",()=>{
   const solidId=addBuilt(doc,built,detail,null);
   return Object.freeze({schema:PRIMITIVE_SCHEMA,kind,solidIds:Object.freeze([solidId]),
    solidId,detail,pieceCount:1,faceCount:built.faceCount,bounds:built.bounds});
  });
 }

 if(kind==="cylinder"){
  if(Math.abs(width-depth)>EPS)
   throw new VmfError("GEOMETRY_PARAM",
    "A cylinder needs a square footprint; received "+width+"×"+depth);
  const planes=prismPlanes([(min[0]+max[0])/2,(min[1]+max[1])/2],width/2,
   opts.segments??16,min[2],max[2]);
  const built=buildSolidFromPlanes(planes,{material});
  return atomic(doc,"createPrimitive:cylinder",()=>{
   const solidId=addBuilt(doc,built,detail,null);
   return Object.freeze({schema:PRIMITIVE_SCHEMA,kind,solidIds:Object.freeze([solidId]),
    solidId,detail,pieceCount:1,faceCount:built.faceCount,bounds:built.bounds,
    segments:opts.segments??16});
  });
 }

 if(kind==="arch"){
  const segments=opts.segments??16;
  if(!Number.isInteger(segments)||segments<4||segments>64)
   throw new VmfError("GEOMETRY_PARAM","arch segments must be 4..64");
  const outer=Math.min(width,depth)/2;
  const thickness=opts.thickness??Math.max(4,outer/4);
  if(!(thickness>0)||thickness>=outer)
   throw new VmfError("GEOMETRY_PARAM",
    "arch thickness must be positive and smaller than the outer radius "+outer);
  // A semicircular arch ring is concave, so it is emitted as convex voussoirs:
  // one trapezoid box per angular slice, buttressed to the springing line.
  const centre=[(min[0]+max[0])/2,(min[1]+max[1])/2];
  return atomic(doc,"createPrimitive:arch",()=>{
   const solidIds=[];
   const step=Math.PI/segments;
   for(let index=0;index<segments;index+=1){
    const a0=Math.PI-index*step,a1=Math.PI-(index+1)*step;
    const outerA=[centre[0]+outer*Math.cos(a0),centre[1]+outer*Math.sin(a0)];
    const outerB=[centre[0]+outer*Math.cos(a1),centre[1]+outer*Math.sin(a1)];
    const innerA=[centre[0]+(outer-thickness)*Math.cos(a0),
     centre[1]+(outer-thickness)*Math.sin(a0)];
    const innerB=[centre[0]+(outer-thickness)*Math.cos(a1),
     centre[1]+(outer-thickness)*Math.sin(a1)];
    const xs=[outerA[0],outerB[0],innerA[0],innerB[0]];
    const ys=[outerA[1],outerB[1],innerA[1],innerB[1]];
    const pieceMin=[Math.min(...xs),Math.min(...ys),min[2]];
    const pieceMax=[Math.max(...xs),Math.max(...ys),max[2]];
    if(pieceMax[0]-pieceMin[0]<1||pieceMax[1]-pieceMin[1]<1)continue;
    const built=buildSolidFromPlanes(boxPlanes(pieceMin,pieceMax),{material});
    solidIds.push(addBuilt(doc,built,true,null));
   }
   if(!solidIds.length)
    throw new VmfError("GEOMETRY_PARAM","Arch produced no voussoirs; increase segments");
   return Object.freeze({schema:PRIMITIVE_SCHEMA,kind,solidIds:Object.freeze(solidIds),
    detail:true,pieceCount:solidIds.length,segments,thickness,bounds:Object.freeze({min,max})});
  });
 }

 // torus: a ring of convex boxes in the local frame, which is how a low-poly
 // torus is legally expressed with convex brushes only.
 const segments=opts.segments??16;
 if(!Number.isInteger(segments)||segments<8||segments>64)
  throw new VmfError("GEOMETRY_PARAM","torus segments must be 8..64");
 const ringRadius=Math.min(width,depth)/2;
 const tube=opts.thickness??Math.max(2,ringRadius/6);
 if(!(tube>0)||tube>=ringRadius)
  throw new VmfError("GEOMETRY_PARAM",
  "torus tube radius must be positive and below the ring radius "+ringRadius);
 const centre=[(min[0]+max[0])/2,(min[1]+max[1])/2];
 const midZ=(min[2]+max[2])/2;
 const halfHeight=Math.max(1,(max[2]-min[2])/2);
 const halfArc=(Math.PI*ringRadius)/segments;
 return atomic(doc,"createPrimitive:torus",()=>{
  const solidIds=[];
  for(let index=0;index<segments;index+=1){
   const angle=(2*Math.PI*index)/segments;
   const radial=[Math.cos(angle),Math.sin(angle),0];
   const tangent=[-Math.sin(angle),Math.cos(angle),0];
   const centrePoint=[centre[0]+ringRadius*Math.cos(angle),
    centre[1]+ringRadius*Math.sin(angle),midZ];
   const planes=orientedBoxPlanes(centrePoint,[tangent,radial,[0,0,1]],
    [Math.max(1,halfArc*Math.cos(Math.PI/segments)),tube,halfHeight]);
   const built=buildSolidFromPlanes(planes,{material});
   solidIds.push(addBuilt(doc,built,detail,null));
  }
  return Object.freeze({schema:PRIMITIVE_SCHEMA,kind,solidIds:Object.freeze(solidIds),
   solidId:solidIds[0]??null,detail,pieceCount:solidIds.length,segments,tube,
   bounds:Object.freeze({min,max})});
 });
}

/* --------------------------------- CSG ----------------------------------- */

/**
 * Split one brush with a plane, like Hammer's `Clip`.
 *
 * `keep:"front"` is the interior half `dot(n,p) >= d`; `"back"` the complement;
 * `"both"` returns two brushes. Clipping a convex region is an intersection, so
 * the result is exact rather than a re-tessellation.
 *
 * @returns {{solidIds:string[],ps:[],kept:string,removedSolidId:string}}
 */
export function clipSolid(doc,solidId,plane,{keep="front",material=null,detail=null}={}){
 assertDocument(doc,"clipSolid");
 if(!["front","back","both"].includes(keep))
  throw new VmfError("GEOMETRY_CLIP","keep must be front, back or both, received "+JSON.stringify(keep));
 const surface=makePlane(plane);
 const solid=doc.getSolid(solidId);
 const original=planesOfSolid(doc,solidId);
 const sourceMaterial=material??solid.materials[0]??DEFAULT_MATERIAL;
 const owner=solid.parent==="world"?null:solid.parent.replace(/^entity:/,"");
 const wantFront=keep==="front"||keep==="both";
 const wantBack=keep==="back"||keep==="both";
 const flip=Object.freeze({normal:mul(surface.normal,-1),d:-surface.d});

 const pieces=[];
 if(wantFront){
  const planes=[...original,surface];
  if(isClosedSolid(planes))pieces.push(planes);
 }
 if(wantBack){
  const planes=[...original,flip];
  if(isClosedSolid(planes))pieces.push(planes);
 }
 if(!pieces.length)
  throw new VmfError("GEOMETRY_CLIP",
   "Plane "+JSON.stringify(surface)+" does not cut brush "+solidId+" into a non-empty piece");

 return atomic(doc,"clipSolid",()=>{
  const built=pieces.map(planes=>buildSolidFromPlanes(planes,{material:sourceMaterial}));
  doc.removeSolid(solidId);
  const solidIds=[];
  for(const piece of built){
   const useDetail=detail??(solid.parent!=="world");
   solidIds.push(addBuilt(doc,piece,useDetail,owner||null));
  }
  return Object.freeze({schema:GEOMETRY_SCHEMA,operation:"clip",removedSolidId:String(solidId),
   solidIds:Object.freeze(solidIds),kept:keep,pieces:built.length,
   bounds:Object.freeze(built.map(piece=>piece.bounds))});
 });
}

/**
 * Subtract one brush from others, like Hammer's `Carve`.
 *
 * The cell decomposition is the standard exact one and it is linear in the
 * cutter's face count rather than exponential:
 *
 *     piece_i  =  target ∩ (outside plane_i) ∩ (inside plane_0 … plane_i-1)
 *
 * Every point of the target that is outside the cutter falls into exactly one
 * `piece_i`, and every piece is convex because it is an intersection of
 * halfspaces. Enumerating the powerset instead — the obvious implementation —
 * produces 2^n overlapping fragments, which is both slow and wrong.
 */
export function carveSolids(doc,targetIds,cutterId,{maxPieces=64}={}){
 assertDocument(doc,"carveSolids");
 if(!Array.isArray(targetIds)||targetIds.length===0)
  throw new VmfError("GEOMETRY_CARVE","carveSolids needs a non-empty target list");
 if(!Number.isInteger(maxPieces)||maxPieces<1||maxPieces>512)
  throw new VmfError("GEOMETRY_PARAM","maxPieces must be an integer 1..512");
 const cutter=planesOfSolid(doc,cutterId);
 const targets=targetIds.map(String);
 for(const target of targets)
  if(target===String(cutterId))
   throw new VmfError("GEOMETRY_CARVE","A brush cannot carve itself");

 // Plan every replacement before touching the document, so a refusal on the
 // third target leaves the first two exactly as they were.
 const plan=targets.map(target=>{
  const solid=doc.getSolid(target);
  const material=solid.materials[0]??DEFAULT_MATERIAL;
  const owner=solid.parent==="world"?null:solid.parent.replace(/^entity:/,"");
  const targetPlanes=planesOfSolid(doc,target);
  const pieces=[];
  const inside=[]; // cutter planes whose interior the piece is confined to
  for(const plane of cutter){
   const outside=Object.freeze({normal:mul(plane.normal,-1),d:-plane.d});
   const candidate=[...targetPlanes,...inside,outside];
   if(isClosedSolid(candidate))pieces.push(candidate);
   inside.push(plane);
  }
  if(pieces.length>maxPieces)
   throw new VmfError("GEOMETRY_BUDGET",
    "Carving "+target+" would produce "+pieces.length+" pieces (limit "+maxPieces+"); use a larger cutter or raise maxPieces");
  return {target,material,owner,pieces};
 });

 return atomic(doc,"carveSolids",()=>{
  const summary=[];
  for(const entry of plan){
   doc.removeSolid(entry.target);
   const solidIds=[];
   for(const piece of entry.pieces){
    const built=buildSolidFromPlanes(piece,{material:entry.material});
    solidIds.push(addBuilt(doc,built,entry.owner!==null,entry.owner));
   }
   summary.push(Object.freeze({target:entry.target,solidIds:Object.freeze(solidIds),
    pieces:solidIds.length}));
  }
  return Object.freeze({schema:GEOMETRY_SCHEMA,operation:"carve",cutterId:String(cutterId),
   results:Object.freeze(summary),pieceCount:summary.reduce((total,row)=>total+row.pieces,0)});
 });
}

/**
 * Hollow one brush into a shell of `wallThickness`, like `MakeHollow`.
 *
 * Implemented as "subtract the inner box", which is exactly what the decompiled
 * routine does; the shell therefore comes out as up to six legitimate wall
 * brushes with no invalid concave solid.
 */
export function makeHollow(doc,solidId,wallThickness,{faces=null}={}){
 assertDocument(doc,"makeHollow");
 if(!(typeof wallThickness==="number"&&Number.isFinite(wallThickness)&&wallThickness>0))
  throw new VmfError("GEOMETRY_HOLLOW","wallThickness must be a positive number");
 const solid=doc.getSolid(solidId);
 if(!solid.bounds)throw new VmfError("GEOMETRY_HOLLOW","Brush "+solidId+" has no measurable bounds");
 const {min,max}=solid.bounds;
 const innerMin=min.map(value=>value+wallThickness);
 const innerMax=max.map(value=>value-wallThickness);
 for(let axis=0;axis<3;axis+=1)
  if(innerMax[axis]-innerMin[axis]<=0)
   throw new VmfError("GEOMETRY_HOLLOW",
    "wallThickness "+wallThickness+" leaves no interior on axis "+"xyz"[axis]);
 const material=solid.materials[0]??DEFAULT_MATERIAL;
 const owner=solid.parent==="world"?null:solid.parent.replace(/^entity:/,"");
 const opening=Array.isArray(faces)?faces:null;
 if(opening&&opening.some(face=>!["+x","-x","+y","-y","+z","-z"].includes(face)))
  throw new VmfError("GEOMETRY_HOLLOW",
   "faces must be among +x,-x,+y,-y,+z,-z, received "+JSON.stringify(faces));

 // Build the shell as explicit walls instead of a subtraction, so an open face
 // can be omitted cleanly (Hammer's "make hollow, remove one side").
 const walls=[];
 const axes="xyz";
 for(let axis=0;axis<3;axis+=1){
  const key=axes[axis];
  for(const [sign,label] of [[1,"+"+key],[-1,"-"+key]]){
   if(opening&&opening.includes(label))continue;
   const wallMin=[...min],wallMax=[...max];
   if(sign>0){wallMin[axis]=max[axis]-wallThickness;}
   else{wallMax[axis]=min[axis]+wallThickness;}
   if(wallMax[axis]-wallMin[axis]<=0)continue;
   walls.push(boxPlanes(wallMin,wallMax));
  }
 }

 return atomic(doc,"makeHollow",()=>{
  doc.removeSolid(solidId);
  const solidIds=walls.map(planes=>buildSolidFromPlanes(planes,{material}))
   .map(built=>addBuilt(doc,built,owner!==null,owner));
  return Object.freeze({schema:GEOMETRY_SCHEMA,operation:"hollow",removedSolidId:String(solidId),
   solidIds:Object.freeze(solidIds),wallThickness,wallCount:solidIds.length,
   innerBounds:Object.freeze({min:Object.freeze(innerMin),max:Object.freeze(innerMax)})});
 });
}

/**
 * Move brushes into a brush entity, like `Tie to Entity` (`Ctrl+T`).
 *
 * This is the world/`func_detail` boundary that decides whether `vbsp` splits
 * VisLeaves on the brush at all, so it is an explicit parameter and never
 * inferred.
 */
export function tieToEntity(doc,solidIds,classname="func_detail",keyvalues={}){
 assertDocument(doc,"tieToEntity");
 const targets=Array.isArray(solidIds)?solidIds.map(String):[String(solidIds)];
 if(!targets.length)throw new VmfError("GEOMETRY_TIE","tieToEntity needs at least one brush");
 if(typeof classname!=="string"||!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(classname))
  throw new VmfError("GEOMETRY_TIE","Invalid classname "+JSON.stringify(classname));
 if(keyvalues==null||typeof keyvalues!=="object"||Array.isArray(keyvalues))
  throw new VmfError("GEOMETRY_TIE","keyvalues must be a plain object");

 // Read every brush's geometry first: a missing id must fail before any edit.
 const read=targets.map(id=>{
  const solid=doc.getSolid(id);
  return {id,material:solid.materials[0]??DEFAULT_MATERIAL,planes:planesOfSolid(doc,id)};
 });

 return atomic(doc,"tieToEntity",()=>{
  const entityId=doc.addEntity({classname,keys:keyvalues}).entityId;
  const moved=[];
  for(const entry of read){
   const built=buildSolidFromPlanes(entry.planes,{material:entry.material});
   doc.removeSolid(entry.id);
   moved.push(doc.addSolid({sides:built.sides,parent:entityId}).solidId);
  }
  return Object.freeze({schema:GEOMETRY_SCHEMA,operation:"tieToEntity",entityId,classname,
   movedSolidIds:Object.freeze(moved),removedSolidIds:Object.freeze(targets),
   uvRegenerated:true});
 });
}

/**
 * Move a brush entity's brushes back to the world, like `Move to World`
 * (`Ctrl+Shift+W`).
 *
 * `removeSolid` already deletes an entity that its brush removal leaves empty,
 * so the entity is gone once the last brush moves; removing it again would be a
 * second delete of the same node. The entity is only removed explicitly when
 * something else keeps it alive.
 */
export function moveToWorld(doc,entityId){
 assertDocument(doc,"moveToWorld");
 const entity=doc.getEntity(entityId);
 if(entity.solidIds.length===0)
  throw new VmfError("GEOMETRY_TIE",
   "Entity "+entityId+" ("+entity.classname+") owns no brushes, so it cannot be moved to the world");
 const read=entity.solidIds.map(id=>{
  const solid=doc.getSolid(id);
  return {id,material:solid.materials[0]??DEFAULT_MATERIAL,planes:planesOfSolid(doc,id)};
 });
 return atomic(doc,"moveToWorld",()=>{
  const moved=[];
  for(const entry of read){
   const built=buildSolidFromPlanes(entry.planes,{material:entry.material});
   doc.removeSolid(entry.id);
   moved.push(doc.addSolid({sides:built.sides}).solidId);
  }
  // Point entities and brush entities with non-brush children survive the brush
  // removal, so clean those up; an entity already gone is the normal case.
  let entityRemoved=false;
  try{
   doc.getEntity(entityId);
   doc.removeEntity(entityId);
   entityRemoved=true;
  }catch(error){
   if(error?.code!=="ENTITY_NOT_FOUND")throw error;
  }
  return Object.freeze({schema:GEOMETRY_SCHEMA,operation:"moveToWorld",
   removedEntityId:String(entityId),classname:entity.classname,entityRemoved,
   movedSolidIds:Object.freeze(moved),uvRegenerated:true});
 });
}

/* -------------------------- construction assemblies --------------------- */

/**
 * Parametric architectural assemblies, valid on any map.
 *
 * Every assembly separates airtight `world` geometry from decorative
 * `func_detail` on its own, because that split is what keeps `vbsp` from
 * exploding a building into VisLeaves; it is a property of architecture, not of
 * a particular map.
 *
 * @param {MapDocument} doc
 * @param {"wall_aperture"|"stair_flight"|"storey_slab"|"counter_run"|"railing"} kind
 * @param {object} spec kind-specific parameters
 */
export function constructAssembly(doc,kind,spec={}){
 assertDocument(doc,"constructAssembly");
 switch(kind){
  case "wall_aperture":return assemblyWallAperture(doc,spec);
  case "stair_flight":return assemblyStairFlight(doc,spec);
  case "storey_slab":return assemblyStoreySlab(doc,spec);
  case "counter_run":return assemblyCounterRun(doc,spec);
  case "railing":return assemblyRailing(doc,spec);
  default:
   throw new VmfError("GEOMETRY_ASSEMBLY","Unknown assembly "+JSON.stringify(kind)+
    "; expected wall_aperture, stair_flight, storey_slab, counter_run or railing");
 }
}

/** Tiling of a box around a rectangular opening.
 *
 * The decomposition is band-wise and the split direction matters:
 *
 *   1. below the opening  — the *full* run width, one piece;
 *   2. above the opening  — the *full* run width, one piece;
 *   3. beside the opening — only the band between `bottom` and `top` is split
 *      into a jamb on each side.
 *
 * A common mistake is to give the sill and lintel only the opening's width,
 * which leaves an unsealed strip above each jamb; the wall then leaks and the
 * "opening" is surrounded by holes. Both bands therefore span `bMin..bMax`.
 */
function apertureTiling({bounds,axis,min,max,bottom,top}){
 const {min:bMin,max:bMax}=bounds;
 const across=axis==="x"?0:1;
 const [x0,y0,z0]=bMin,[x1,y1,z1]=bMax;
 if(min<bMin[across]||max>bMax[across]||bottom<z0||top>z1||max-min<=0||top-bottom<=0)
  throw new VmfError("GEOMETRY_ASSEMBLY",
   "Opening ["+min+","+max+"]×["+bottom+","+top+"] must lie strictly inside the wall bounds");
 const boxes=[];
 /** A piece spanning `lo..hi` across the run, and `zLo..zHi` vertically. */
 const push=(lo,hi,zLo,zHi)=>{
  if(hi-lo<=0||zHi-zLo<=0)return;
  const pieceMin=[...bMin],pieceMax=[...bMax];
  pieceMin[across]=lo;pieceMax[across]=hi;
  pieceMin[2]=zLo;pieceMax[2]=zHi;
  boxes.push({min:pieceMin,max:pieceMax});
 };
 const fullLo=bMin[across],fullHi=bMax[across];
 push(fullLo,fullHi,z0,bottom);   // sill: full width under the opening
 push(fullLo,fullHi,top,z1);      // lintel: full width above the opening
 push(fullLo,min,bottom,top);     // jamb on the low side
 push(max,fullHi,bottom,top);     // jamb on the high side
 return boxes;
}

function assemblyWallAperture(doc,spec){
 const {bounds,axis="x",min,max,bottom,top}=spec;
 const wallBounds=assertBounds(bounds,"spec.bounds");
 if(axis!=="x"&&axis!=="y")
  throw new VmfError("GEOMETRY_ASSEMBLY","axis must be x or y, received "+JSON.stringify(axis));
 for(const [name,value] of Object.entries({min,max,bottom,top}))
  if(typeof value!=="number"||!Number.isFinite(value))
   throw new VmfError("GEOMETRY_ASSEMBLY","spec."+name+" must be a finite number");
 const wallMaterial=spec.material??"PLASTER/PLASTERWALL017A";
 const frameMaterial=spec.frameMaterial??"WOOD/WOODFLOOR008A";
 const glassMaterial=spec.glassMaterial??TRANSLUCENT_GLASS;
 const boxes=apertureTiling({bounds:wallBounds,axis,min,max,bottom,top});

 return atomic(doc,"constructAssembly:wall_aperture",()=>{
  const solidIds=boxes.map(box=>addBuilt(doc,
   buildSolidFromPlanes(boxPlanes(box.min,box.max),{material:wallMaterial}),false,null));
  const detailIds=[];
  const across=axis==="x"?0:1;
  // `axis` is the wall's run direction, so `min`/`max` are measured along it and
  // the wall's thickness is the *other* horizontal axis. Reading the extent along
  // `across` here would make the "thickness" the wall's length and cut the whole
  // wall in half.
  const thin=1-across;
  const thickness=wallBounds.max[thin]-wallBounds.min[thin];
  const frameDepth=Math.min(thickness,spec.frameDepth??Math.max(2,thickness/4));
  const centreAcross=(wallBounds.min[thin]+wallBounds.max[thin])/2;
  const framePieces=[];
  // Frame: four members around the opening, as func_detail so they never seal.
  const member=(lo,hi,zLo,zHi)=>{
   const pieceMin=[...wallBounds.min],pieceMax=[...wallBounds.max];
   pieceMin[thin]=Math.round(centreAcross-frameDepth/2);
   pieceMax[thin]=Math.round(centreAcross+frameDepth/2);
   pieceMin[across]=lo;pieceMax[across]=hi;
   pieceMin[2]=zLo;pieceMax[2]=zHi;
   if(pieceMax[0]-pieceMin[0]<=0||pieceMax[1]-pieceMin[1]<=0||pieceMax[2]-pieceMin[2]<=0)return;
   framePieces.push({min:pieceMin,max:pieceMax});
  };
  const frame=spec.frame===true;
  const mullion=spec.mullion===true;
  if(frame){
   const band=Math.max(2,spec.frameWidth??4);
   member(min,max,bottom,bottom+band);           // sill
   member(min,max,top-band,top);                  // head
   member(min,min+band,bottom+band,top-band);     // jamb
   member(max-band,max,bottom+band,top-band);     // jamb
  }
  if(mullion){
   const middle=Math.round((min+max)/2);
   const band=Math.max(2,spec.frameWidth??4);
   member(middle-band/2,middle+band/2,bottom,top);
  }  for(const piece of framePieces)if(isClosedSolid(boxPlanes(piece.min,piece.max))){
   const built=buildSolidFromPlanes(boxPlanes(piece.min,piece.max),{material:frameMaterial});
   detailIds.push(addBuilt(doc,built,true,null));
  }
  // Glass: one thin pane in the opening, as func_detail (never seals).
  const glassIds=[];
  if(spec.glass===true){
   const paneMin=[...wallBounds.min],paneMax=[...wallBounds.max];
   paneMin[thin]=Math.round(centreAcross-1);
   paneMax[thin]=Math.round(centreAcross+1);
   paneMin[across]=min;paneMax[across]=max;
   paneMin[2]=bottom;paneMax[2]=top;
   if(isClosedSolid(boxPlanes(paneMin,paneMax)))
    glassIds.push(addBuilt(doc,
     buildSolidFromPlanes(boxPlanes(paneMin,paneMax),{material:glassMaterial}),true,null));
  }
  return Object.freeze({schema:ASSEMBLY_SCHEMA,kind:"wall_aperture",
   solidIds:Object.freeze(solidIds),worldPieceCount:solidIds.length,
   detailSolidIds:Object.freeze([...detailIds,...glassIds]),
   frame,glass:spec.glass===true,mullion,opening:Object.freeze({min,max,bottom,top}),
   removedVolume:(max-min)*(top-bottom)*thickness});
 });
}

function assemblyStairFlight(doc,spec){
 const {bounds,rise=MAX_STEP_RISE,tread=24,axis="y",openRiser=false,handrail=false}=spec;
 const flightBounds=assertBounds(bounds,"spec.bounds");
 if(axis!=="x"&&axis!=="y")
  throw new VmfError("GEOMETRY_ASSEMBLY","axis must be x or y, received "+JSON.stringify(axis));
 if(!Number.isInteger(rise)||rise<1||rise>MAX_STEP_RISE)
  throw new VmfError("GEOMETRY_ASSEMBLY","rise must be an integer 1.."+MAX_STEP_RISE+
   " (sv_stepsize 18 needs the margin), received "+JSON.stringify(rise));
 if(!Number.isInteger(tread)||tread<MIN_TREAD)
  throw new VmfError("GEOMETRY_ASSEMBLY","tread must be an integer >= "+MIN_TREAD+
   " so the 32×32 hull lands on a step, received "+JSON.stringify(tread));

 const across=axis==="x"?0:1;
 const [x0,y0,z0]=flightBounds.min,[x1,y1,z1]=flightBounds.max;
 const runLength=flightBounds.max[across]-flightBounds.min[across];
 const totalRise=z1-z0;
 if(totalRise%rise!==0)
  throw new VmfError("GEOMETRY_ASSEMBLY",
   "totalRise "+totalRise+" is not a multiple of rise "+rise+"; a partial last step is a trip hazard");
 const steps=totalRise/rise;
 if(runLength<steps*tread)
  throw new VmfError("GEOMETRY_ASSEMBLY",
   "run "+runLength+" is shorter than "+steps+" treads of "+tread+" ("+(steps*tread)+")");
 const width=flightBounds.max[1-across]-flightBounds.min[1-across];
 if(width<MIN_STAIR_WIDTH)
  throw new VmfError("GEOMETRY_ASSEMBLY",
   "stair width "+width+" is below the "+MIN_STAIR_WIDTH+" unit clearance minimum");
 const stairMaterial=spec.material??"WOOD/WOODFLOOR008A";
 const railMaterial=spec.railMaterial??"WOOD/WOODFLOOR008A";

 return atomic(doc,"constructAssembly:stair_flight",()=>{
  const solidIds=[];
  for(let index=0;index<steps;index+=1){
   const stepMin=[...flightBounds.min],stepMax=[...flightBounds.max];
   stepMin[across]=flightBounds.min[across]+index*tread;
   stepMax[across]=flightBounds.min[across]+(index+1)*tread;
   if(openRiser){
    // A floating tread: only the step's own slab, one riser tall plus the
    // tread's thickness, so the flight reads as cantilevered timber.
    stepMin[2]=z0+index*rise;
    stepMax[2]=z0+index*rise+Math.min(rise,spec.treadThickness??rise);
   }else{
    stepMin[2]=z0;
    stepMax[2]=z0+(index+1)*rise;
   }
   if(stepMax[2]-stepMin[2]<=0||stepMax[across]-stepMin[across]<=0)continue;
   solidIds.push(addBuilt(doc,
    buildSolidFromPlanes(boxPlanes(stepMin,stepMax),{material:stairMaterial}),false,null));
  }
  const railIds=[];
  if(handrail){
   const railHeight=spec.railHeight??36;
   const postSize=Math.max(2,spec.postSize??4);
   for(const fraction of [0,1]){
    const railMin=[...flightBounds.min],railMax=[...flightBounds.max];
    railMin[1-across]=fraction===0?flightBounds.min[1-across]:
     flightBounds.max[1-across]-postSize;
    railMax[1-across]=fraction===0?flightBounds.min[1-across]+postSize:
     flightBounds.max[1-across];
    railMin[across]=flightBounds.min[across];
    railMax[across]=flightBounds.max[across];
    railMin[2]=z0+totalRise;
    railMax[2]=z0+totalRise+railHeight;
    if(isClosedSolid(boxPlanes(railMin,railMax)))
     railIds.push(addBuilt(doc,
      buildSolidFromPlanes(boxPlanes(railMin,railMax),{material:railMaterial}),true,null));
   }
  }
  return Object.freeze({schema:ASSEMBLY_SCHEMA,kind:"stair_flight",
   solidIds:Object.freeze(solidIds),stepCount:solidIds.length,detailSolidIds:Object.freeze(railIds),
   rise,tread,steps,totalRise,openRiser,handrail});
 });
}

function assemblyStoreySlab(doc,spec){
 const {bounds,stairwells=[],thickness=null}=spec;
 const slabBounds=assertBounds(bounds,"spec.bounds");
 const thicknessValue=thickness??(slabBounds.max[2]-slabBounds.min[2]);
 if(thicknessValue<4||thicknessValue>32)
  throw new VmfError("GEOMETRY_ASSEMBLY","A slab is 4..32 units thick; this is "+thicknessValue);
 if(thicknessValue%8!==0)
  throw new VmfError("GEOMETRY_ASSEMBLY","Slab thickness "+thicknessValue+" is not a multiple of 8");
 const floorMaterial=spec.material??"CONCRETE/CONCRETECEILING001A";
 const exteriorMaterial=spec.exteriorMaterial??"PLASTER/PLASTERWALL017A";
 if(!Array.isArray(stairwells)||stairwells.length>16)
  throw new VmfError("GEOMETRY_ASSEMBLY","stairwells must be an array of at most 16 holes");

 // Tile the slab as a rectangle decomposition around the holes. Each rectangle
 // is emitted with the perimeter faces remapped to `exteriorMaterial`, so the
 // grey slab edge can never show on an outside wall.
 const [x0,y0,z0]=slabBounds.min,[x1,y1,z1]=slabBounds.max;
 const holes=stairwells.map((hole,index)=>{
  const inner=assertBounds(hole,"spec.stairwells["+index+"]");
  if(inner.min[0]<x0||inner.max[0]>x1||inner.min[1]<y0||inner.max[1]>y1)
   throw new VmfError("GEOMETRY_ASSEMBLY",
    "stairwell "+index+" must lie inside the slab footprint");
  return inner;
 });

 /** Split a rectangle ring-wise around holes on one axis (a simple, exact tiling). */
 const rectangles=[];
 const xs=[x0,...new Set(holes.flatMap(hole=>[hole.min[0],hole.max[0]]).filter(v=>v>x0&&v<x1)),x1]
  .sort((a,b)=>a-b);
 const ys=[y0,...new Set(holes.flatMap(hole=>[hole.min[1],hole.max[1]]).filter(v=>v>y0&&v<y1)),y1]
  .sort((a,b)=>a-b);
 for(let i=0;i<xs.length-1;i+=1)
  for(let j=0;j<ys.length-1;j+=1){
   const cellMin=[xs[i],ys[j],z0],cellMax=[xs[i+1],ys[j+1],z1];
   if(cellMax[0]-cellMin[0]<=0||cellMax[1]-cellMin[1]<=0)continue;
   const midX=(cellMin[0]+cellMax[0])/2,midY=(cellMin[1]+cellMax[1])/2;
   const insideHole=holes.some(hole=>midX>hole.min[0]&&midX<hole.max[0]&&
    midY>hole.min[1]&&midY<hole.max[1]);
   if(insideHole)continue;
   rectangles.push({min:cellMin,max:cellMax});
  }
 if(!rectangles.length)
  throw new VmfError("GEOMETRY_ASSEMBLY","The stairwells remove the entire slab");

 return atomic(doc,"constructAssembly:storey_slab",()=>{
  const solidIds=[];
  const exteriorFaces=[];
  for(const rectangle of rectangles){
   const planes=boxPlanes(rectangle.min,rectangle.max).map(plane=>{
    const isVertical=Math.abs(plane.normal[2])<0.5;
    // A vertical face is "exposed" when it lies on the slab's own footprint
    // boundary rather than along an interior stairwell.
    if(!isVertical)return plane;
    const onPerimeter=(plane.normal[0]!==0&&
      (Math.abs(plane.d-Math.min(x0,x1))<1e-6||Math.abs(plane.d+Math.max(x0,x1))<1e-6))||
     (plane.normal[1]!==0&&
      (Math.abs(plane.d-Math.min(y0,y1))<1e-6||Math.abs(plane.d+Math.max(y0,y1))<1e-6));
    if(!onPerimeter)return plane;
    exteriorFaces.push(plane);
    return Object.freeze({...makePlane(plane),material:exteriorMaterial});
   });
   const built=buildSolidFromPlanes(planes,{material:floorMaterial,mapMaterials:true});
   solidIds.push(addBuilt(doc,built,false,null));
  }
  return Object.freeze({schema:ASSEMBLY_SCHEMA,kind:"storey_slab",
   solidIds:Object.freeze(solidIds),pieceCount:solidIds.length,
   stairwellCount:holes.length,thickness:thicknessValue,
   exteriorMaterial,exteriorFaceCount:exteriorFaces.length,
   floorMaterial});
 });
}

function assemblyCounterRun(doc,spec){
 const {bounds,axis="x",toeKick=6,toeKickDepth=4,counterThickness=4,
  counterOverhang=2,cabinetMaterial=null,counterMaterial=null,
  backsplash=false,backsplashHeight=4,sink=null}=spec;
 const runBounds=assertBounds(bounds,"spec.bounds");
 const keys=["0","1","2"];
 if(axis!=="x"&&axis!=="y")
  throw new VmfError("GEOMETRY_ASSEMBLY","axis must be x or y, received "+JSON.stringify(axis));
 if(!Number.isInteger(toeKick)||toeKick<0)
  throw new VmfError("GEOMETRY_ASSEMBLY","toeKick must be a non-negative integer");
 if(!Number.isInteger(counterThickness)||counterThickness<2)
  throw new VmfError("GEOMETRY_ASSEMBLY","counterThickness must be an integer >= 2");
 const bodyMaterial=cabinetMaterial??"WOOD/WOODFLOOR008A";
 const topMaterial=counterMaterial??"CONCRETE/CONCRETECEILING001A";
 const across=axis==="x"?1:0;
 const bodyMin=[...runBounds.min],bodyMax=[...runBounds.max];
 bodyMin[2]=runBounds.min[2]+toeKick;
 bodyMax[2]=runBounds.max[2]-counterThickness;
 if(bodyMax[2]-bodyMin[2]<=0)
  throw new VmfError("GEOMETRY_ASSEMBLY",
   "toeKick "+toeKick+" plus counterThickness "+counterThickness+
   " leaves no cabinet body in a "+(runBounds.max[2]-runBounds.min[2])+" tall run");
 // Toe kick: recessed from the front face by `toeKickDepth`.
 const kickMin=[...runBounds.min],kickMax=[...runBounds.max];
 kickMax[2]=bodyMin[2];
 kickMin[across]=runBounds.min[across];
 kickMax[across]=runBounds.max[across]-toeKickDepth;
 if(kickMax[across]-kickMin[across]<=0)
  throw new VmfError("GEOMETRY_ASSEMBLY","toeKickDepth "+toeKickDepth+" removes the whole toe kick");
 // Counter: overhangs the front by `counterOverhang`.
 const topMin=[...runBounds.min],topMax=[...runBounds.max];
 topMin[2]=bodyMax[2];
 topMax[2]=runBounds.max[2];
 topMax[across]=runBounds.max[across]+counterOverhang;

 const sinkSpec=sink;
 if(sinkSpec!=null){
  if(typeof sinkSpec!=="object"||Array.isArray(sinkSpec))
   throw new VmfError("GEOMETRY_ASSEMBLY","sink must be an object with width/depth/centre");
  const width=sinkSpec.width??24,depth=sinkSpec.depth??18;
  if(width<8||depth<8||width>topMax[across]-topMin[across]||depth>topMax[1-across]-topMin[1-across])
   throw new VmfError("GEOMETRY_ASSEMBLY",
    "sink "+width+"×"+depth+" does not fit the counter run");
 }

 return atomic(doc,"constructAssembly:counter_run",()=>{
  const solidIds=[];
  solidIds.push(addBuilt(doc,buildSolidFromPlanes(boxPlanes(bodyMin,bodyMax),
   {material:bodyMaterial}),false,null));
  solidIds.push(addBuilt(doc,buildSolidFromPlanes(boxPlanes(kickMin,kickMax),
   {material:bodyMaterial}),false,null));

  // Counter top, optionally with a sink opening cut out of it.
  let topPlanes=boxPlanes(topMin,topMax);
  if(sinkSpec!=null){
   const width=sinkSpec.width??24,depth=sinkSpec.depth??18;
   const centreAcross=sinkSpec.centre??(topMin[across]+topMax[across])/2;
   const centreSide=sinkSpec.centreSide??(topMin[1-across]+topMax[1-across])/2;
   const holeMin=[...topMin],holeMax=[...topMax];
   holeMin[across]=Math.round(centreAcross-width/2);
   holeMax[across]=Math.round(centreAcross+width/2);
   holeMin[1-across]=Math.round(centreSide-depth/2);
   holeMax[1-across]=Math.round(centreSide+depth/2);
   // Four rim pieces around the sink instead of one concave slab.
   const pieces=[[topMin[0],holeMin[0],topMin[1],topMax[1]],
    [holeMax[0],topMax[0],topMin[1],topMax[1]]];
   if(across===0){
    pieces[0]=[topMin[0],holeMin[0],topMin[1],topMax[1]];
    pieces[1]=[holeMax[0],topMax[0],topMin[1],topMax[1]];
   }
   const rims=[];
   const pushRim=(lo,hi,sLo,sHi)=>{
    const rimMin=[...topMin],rimMax=[...topMax];
    rimMin[across]=lo;rimMax[across]=hi;
    rimMin[1-across]=sLo;rimMax[1-across]=sHi;
    if(rimMax[0]-rimMin[0]>0&&rimMax[1]-rimMin[1]>0)rims.push([rimMin,rimMax]);
   };
   pushRim(topMin[across],holeMin[across],topMin[1-across],topMax[1-across]);
   pushRim(holeMax[across],topMax[across],topMin[1-across],topMax[1-across]);
   pushRim(holeMin[across],holeMax[across],topMin[1-across],holeMin[1-across]);
   pushRim(holeMin[across],holeMax[across],holeMax[1-across],topMax[1-across]);
   for(const [rimMin,rimMax] of rims)
    solidIds.push(addBuilt(doc,
     buildSolidFromPlanes(boxPlanes(rimMin,rimMax),{material:topMaterial}),false,null));
   void pieces;
  }else{
   solidIds.push(addBuilt(doc,buildSolidFromPlanes(topPlanes,{material:topMaterial}),false,null));
  }

  const detailIds=[];
  if(backsplash){
   const splashMin=[...topMax],splashMax=[...topMax];
   splashMin[2]=topMax[2];
   splashMax[2]=topMax[2]+backsplashHeight;
   splashMin[1-across]=runBounds.max[1-across]-(spec.backsplashDepth??2);
   splashMax[1-across]=runBounds.max[1-across];
   splashMin[across]=topMin[across];
   splashMax[across]=topMax[across];
   if(isClosedSolid(boxPlanes(splashMin,splashMax)))
    detailIds.push(addBuilt(doc,
     buildSolidFromPlanes(boxPlanes(splashMin,splashMax),{material:topMaterial}),true,null));
  }

  // The one number that prevents a window leaking behind a counter: a sill below
  // the splash top is unreachable and reads as a gap in the wall.
  const backsplashTop=backsplash?topMax[2]+backsplashHeight:topMax[2];
  const minBackWindowSillZ=Math.ceil(backsplashTop+4);
  return Object.freeze({schema:ASSEMBLY_SCHEMA,kind:"counter_run",
   solidIds:Object.freeze(solidIds),detailSolidIds:Object.freeze(detailIds),
   pieceCount:solidIds.length,toeKick,toeKickDepth,counterThickness,counterOverhang,
   sink:sinkSpec!=null,backsplash,minBackWindowSillZ,
   cabinetTopZ:bodyMax[2],counterTopZ:topMax[2]});
 });
}

function assemblyRailing(doc,spec){
 const {from,to,height=42,postSpacing=48,style="glass",
  glassMaterial=TRANSLUCENT_GLASS,railMaterial=null,postSize=4}=spec;
 const a=assertPoint(from,"GEOMETRY_ASSEMBLY","spec.from");
 const b=assertPoint(to,"GEOMETRY_ASSEMBLY","spec.to");
 if(["glass","wood","stone"].includes(style)===false)
  throw new VmfError("GEOMETRY_ASSEMBLY",
   "style must be glass, wood or stone, received "+JSON.stringify(style));
 if(!(height>0))throw new VmfError("GEOMETRY_ASSEMBLY","height must be positive");
 if(!Number.isInteger(postSpacing)||postSpacing<8)
  throw new VmfError("GEOMETRY_ASSEMBLY","postSpacing must be an integer >= 8");
 const delta=[b[0]-a[0],b[1]-a[1],0];
 const run=length(delta);
 // Two posts plus a usable infill: anything shorter is a stub, not a railing.
 if(run<Math.max(16,postSize*2))
  throw new VmfError("GEOMETRY_ASSEMBLY",
   "A railing needs a run of at least "+Math.max(16,postSize*2)+" units, received "+run);
 const direction=unit(delta);
 const side=unit([-direction[1],direction[0],0]);
 const solidIds=[];
 const detailIds=[];

 return atomic(doc,"constructAssembly:railing",()=>{
  // Posts at both ends plus one per `postSpacing`, so a corner gets a real post.
  const count=Math.max(2,Math.ceil(run/postSpacing)+1);
  for(let index=0;index<count;index+=1){
   const t=run===0?0:(index/(count-1))*run;
   const centre=[a[0]+direction[0]*t,a[1]+direction[1]*t,a[2]+height/2];
   const planes=orientedBoxPlanes(centre,[direction,side,[0,0,1]],
    [postSize/2,postSize/2,height/2]);
   solidIds.push(addBuilt(doc,buildSolidFromPlanes(planes,
    {material:railMaterial??"WOOD/WOODFLOOR008A"}),true,null));
  }
  // Continuous top rail.
  const railThickness=Math.max(2,postSize);
  const railCentre=[(a[0]+b[0])/2,(a[1]+b[1])/2,a[2]+height-railThickness/2];
  const railPlanes=orientedBoxPlanes(railCentre,[direction,side,[0,0,1]],
   [run/2,railThickness/2,railThickness/2]);
  detailIds.push(addBuilt(doc,buildSolidFromPlanes(railPlanes,
   {material:railMaterial??"WOOD/WOODFLOOR008A"}),true,null));

  // Infill panel: translucent glass for `glass`, a solid board otherwise.
  if(style==="glass"){
   const panelCentre=[(a[0]+b[0])/2,(a[1]+b[1])/2,a[2]+height/2];
   const panelPlanes=orientedBoxPlanes(panelCentre,[direction,side,[0,0,1]],
    [run/2,0.5,height/2-railThickness]);
   detailIds.push(addBuilt(doc,buildSolidFromPlanes(panelPlanes,
    {material:glassMaterial}),true,null));
  }else{
   const panelCentre=[(a[0]+b[0])/2,(a[1]+b[1])/2,a[2]+height/2];
   const panelPlanes=orientedBoxPlanes(panelCentre,[direction,side,[0,0,1]],
    [run/2,style==="stone"?2:1,(height-railThickness)/2]);
   detailIds.push(addBuilt(doc,buildSolidFromPlanes(panelPlanes,
    {material:railMaterial??"WOOD/WOODFLOOR008A"}),true,null));
  }
  return Object.freeze({schema:ASSEMBLY_SCHEMA,kind:"railing",
   solidIds:Object.freeze(solidIds),detailSolidIds:Object.freeze(detailIds),
   postCount:count,height,style,spacing:postSpacing,run});
 });
}

export {assertBounds,add,sub,mul,dot,cross,length,unit,EPS};
