import { digest,inspectVmf,VmfError } from "./vmf-lossless.mjs";
import { listBrushes } from "./brush-geometry.mjs";
import { inspectConvexBrush } from "./scene-geometry.mjs";

const shapeOf=(bounds)=>{
 const dims=bounds.max.map((v,i)=>v-bounds.min[i]);
 const sorted=[...dims].sort((a,b)=>a-b);
 if(sorted[0]>0&&sorted[0]/sorted[2]<=0.15){
  const i=dims.indexOf(sorted[0]);
  return ["thin-x","thin-y","thin-z"][i];
 }
 return "volumetric";
};
export function buildSceneKnowledge(bytes) {
 const sourceSha256=digest(bytes),entities=inspectVmf(bytes).entities;
 const inventory=listBrushes(bytes);
 const brushes=[],blocked=[];
 for(const item of inventory){
  if(item.parent!=="world"){blocked.push({id:item.id,reason:"NOT_WORLD_OWNED"});continue;}
  try {
   const info=inspectConvexBrush(bytes,{solidId:item.id});
   brushes.push({id:item.id,bounds:info.bounds,centroid:info.centroid,volume:info.volume,
                 vertices:info.vertexCount,faces:info.faceCount,shape:shapeOf(info.bounds),materials:info.materials});
  }catch(error) {
   blocked.push({id:item.id,reason:error instanceof VmfError?error.code:"UNKNOWN"});
  }
 }
 const worldBounds=brushes.length?{
  min:[0,1,2].map(i=>Math.min(...brushes.map(b=>b.bounds.min[i]))),
  max:[0,1,2].map(i=>Math.max(...brushes.map(b=>b.bounds.max[i])))
 }:null;
 const shapes={};
 for(const brush of brushes)shapes[brush.shape]=(shapes[brush.shape]??0)+1;
 return {
  schema:"ai-native-source-scene-knowledge.v1",
  sourceSha256,
  inventory:{allSolids:inventory.length,worldBrushes:brushes.length,blocked,entities:entities.length},
  worldBounds,shapes,
  materials:[...new Set(brushes.flatMap(b=>b.materials))].sort(),
  brushes,entities
 };
}
function pointAabbDistance(point,box){
 const d=point.map((p,i)=>Math.max(box.min[i]-p,0,p-box.max[i]));
 return Math.hypot(...d);
}
export function queryNearPosition(scene,{point,limit=5}={}){
 if(!Array.isArray(point)||point.length!==3||point.some(x=>typeof x!=="number"||!Number.isFinite(x)||Math.abs(x)>16384))
   throw new VmfError("INVALID_QUERY","Expected bounded three-dimensional point");
 if(!Number.isInteger(limit)||limit<1||limit>25)throw new VmfError("QUERY_LIMIT","1-25 result limit");
 const results=scene.brushes.map(b=>({...b,distanceAabb:pointAabbDistance(point,b.bounds)}))
   .sort((a,b)=>a.distanceAabb-b.distanceAabb||Number(a.id)-Number(b.id)).slice(0,limit);
 return {
  sourceSha256:scene.sourceSha256,
  query:{point,limit},
  metric:"distance-to-brush-AABB: broad-phase only; not exact convex collision clearance",
  matches:results
 };
}