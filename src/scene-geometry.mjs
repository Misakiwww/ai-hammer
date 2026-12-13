import { parseVmf,VmfError } from "./vmf-lossless.mjs";
const pair=(n,k)=>n.children.filter(c=>c.kind==="pair"&&c.key===k);
const blocks=(n,k)=>n.children.filter(c=>c.kind==="block"&&c.name===k);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const sub=(a,b)=>a.map((x,i)=>x-b[i]);
const mul=(a,m)=>a.map(x=>x*m);
const norm=a=>Math.hypot(...a);
const ADD=(a,b)=>a.map((x,i)=>x+b[i]);
const E=0.0001;
const numberText="[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?";
const planePattern=new RegExp("^\\s*\\(\\s*("+numberText+")\\s+("+numberText+")\\s+("+numberText+")\\s*\\)\\s*\\(\\s*("+numberText+")\\s+("+numberText+")\\s+("+numberText+")\\s*\\)\\s*\\(\\s*("+numberText+")\\s+("+numberText+")\\s+("+numberText+")\\s*\\)\\s*$");
function planeEquation(text){
 const match=planePattern.exec(text);
 if(!match)throw new VmfError("UNSUPPORTED_PLANE","Not an exact Source three-point plane");
 const [a,b,c]=[0,3,6].map(start=>match.slice(1+start,4+start).map(Number));
 if([...a,...b,...c].some(x=>!Number.isFinite(x)||Math.abs(x)>16384))throw new VmfError("PLANE_RANGE","Plane coordinate out of range");
 const u=sub(b,a),v=sub(c,a),raw=cross(u,v),len=norm(raw);
 if(len<1e-8)throw new VmfError("DEGENERATE_FACE","Three plane points collinear");
 const n=mul(raw,1/len);
 return {normal:n,d:dot(n,a)};
}
function findSolid(parsed,id,owner="world"){
 if(!/^[0-9]{1,16}$/.test(id??""))throw new VmfError("SOLID_ID","Solid ID required");
 const matches=[];
 const walk=(nodes,parent)=>{for(const n of nodes)if(n.kind==="block"){
  if(n.name==="solid"&&pair(n,"id").some(p=>p.value===id))matches.push({node:n,parent});
  walk(n.children,n.name);
 }};
 walk(parsed.nodes,"<root>");
 if(matches.length!==1)throw new VmfError("SOLID_ID_AMBIGUOUS","Missing or duplicate brush id");
 if(!["world","entity"].includes(owner)||matches[0].parent!==owner)throw new VmfError("BRUSH_OWNER_UNSUPPORTED","Brush owner mismatch or unsupported context");
 return matches[0].node;
}
function intersect(a,b,c){
 const crossBC=cross(b.normal,c.normal),crossCA=cross(c.normal,a.normal),crossAB=cross(a.normal,b.normal);
 const denominator=dot(a.normal,crossBC);
 if(Math.abs(denominator)<1e-10)return null;
 return mul(ADD(ADD(mul(crossBC,a.d),mul(crossCA,b.d)),mul(crossAB,c.d)),1/denominator);
}

export function inspectConvexBrush(bytes,{solidId,owner="world",includeMesh=false}) {
 if(typeof includeMesh!=="boolean")throw new VmfError("BRUSH_MESH_OPTION","Boolean includeMesh required");
 const parsed=parseVmf(bytes);
 const solid=findSolid(parsed,solidId,owner);
 const sides=blocks(solid,"side");
 if(sides.length<4||sides.length>32)throw new VmfError("BRUSH_FACE_BUDGET","Only 4-32 faces are supported by the current geometry oracle");
 const planes=sides.map(side=>{
   if(blocks(side,"dispinfo").length)throw new VmfError("DISPLACEMENT_UNSUPPORTED","Terrain is not planar Brush geometry");
   const items=pair(side,"plane");
   if(items.length!==1)throw new VmfError("PLANE_AMBIGUOUS","Plane must have exactly one property");
   const material=pair(side,"material");
   return {...planeEquation(items[0].value),material:material.length===1?material[0].value:null};
 });
 // Source VMF plane winding points the normal towards the valid half-space.
 const vertices=[];
 for(let i=0;i<planes.length;i++)for(let j=i+1;j<planes.length;j++)for(let k=j+1;k<planes.length;k++){
   const p=intersect(planes[i],planes[j],planes[k]);
   if(!p||p.some(v=>!Number.isFinite(v)||Math.abs(v)>16384))continue;
   if(planes.some(pl=>dot(pl.normal,p)<pl.d-E))continue;
   if(vertices.some(v=>norm(sub(v,p))<E))continue;
   vertices.push(p);
 }
 if(vertices.length<4)throw new VmfError("BRUSH_NOT_CLOSED","Unable to reconstruct a closed convex solid from planes");
 const centroid=[0,1,2].map(i=>vertices.reduce((a,v)=>a+v[i],0)/vertices.length);
 const min=[0,1,2].map(i=>Math.min(...vertices.map(v=>v[i])));
 const max=[0,1,2].map(i=>Math.max(...vertices.map(v=>v[i])));
 let volume=0;
 const faces=[],triangles=[],triangleSideIds=[];
 const sourceSideIds=includeMesh?sides.map(side=>{
  const ids=pair(side,"id");
  if(ids.length!==1||!/^[0-9]{1,16}$/.test(ids[0].value))
   throw new VmfError("SIDE_ID","Each triangulated Source side needs a single numeric identity");
  return ids[0].value;
 }):null;
 if(sourceSideIds&&new Set(sourceSideIds).size!==sourceSideIds.length)
  throw new VmfError("SIDE_ID","Duplicate source Side identity");
 for(let i=0;i<planes.length;i++){
   const pl=planes[i];
   const points=vertices.filter(v=>Math.abs(dot(pl.normal,v)-pl.d)<0.001);
   if(points.length<3)throw new VmfError("BRUSH_NONMANIFOLD","A side does not intersect three vertices");
   const origin=[0,1,2].map(j=>points.reduce((s,v)=>s+v[j],0)/points.length);
   const u=mul(sub(points[0],origin),1/norm(sub(points[0],origin)));
   const v=cross(pl.normal,u);
   const ordered=points.map(point=>({point,angle:Math.atan2(dot(sub(point,origin),v),dot(sub(point,origin),u))}))
                      .sort((a,b)=>a.angle-b.angle).map(x=>x.point);
   let signed=0;
   for(let j=0;j<ordered.length;j++){
      const a=sub(ordered[j],origin),b=sub(ordered[(j+1)%ordered.length],origin);
      signed+=dot(pl.normal,cross(a,b));
   }
   if(includeMesh){
    const ids=ordered.map(point=>vertices.indexOf(point));
    if(ids.some(id=>id<0)||new Set(ids).size!==ids.length)
     throw new VmfError("BRUSH_MESH_RECONSTRUCTION","Non-unique face vertices");
    for(let j=1;j+1<ids.length;j++){
     triangles.push([ids[0],ids[j],ids[j+1]]);triangleSideIds.push(sourceSideIds[i]);
    }
   }
   const area=Math.abs(signed)/2;
   const depth=dot(pl.normal,centroid)-pl.d;
   if(area<1e-5||depth<-E)throw new VmfError("BRUSH_NONMANIFOLD","Degenerate face or invalid interior");
   volume+=area*Math.max(0,depth)/3;
   faces.push({vertices:points.length,area,material:pl.material});
 }
 if(!Number.isFinite(volume)||volume<=1e-4)throw new VmfError("BRUSH_NO_VOLUME","Brush has zero volume");
 const round=x=>{const v=Math.round(x*1e5)/1e5;return Object.is(v,-0)?0:v;};
 return {
   solidId,owner,validConvex:true,vertexCount:vertices.length,faceCount:faces.length,
   bounds:{min:min.map(round),max:max.map(round)},
   centroid:centroid.map(round),volume:round(volume),
   materials:[...new Set(faces.map(f=>f.material).filter(Boolean))],
   faceAreas:faces.map(f=>round(f.area)),
   ...(includeMesh?{mesh:{vertices:vertices.map(point=>point.map(round)),triangles,triangleSideIds},
    meshBasis:"Original VMF half-space face intersections and plane-oriented triangulation"}:{})
 };
}