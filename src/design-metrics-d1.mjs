#!/usr/bin/env node
/** D1: read-only design metrics (goals v2 section 3.2, groups 1-7).
 *
 * Goals v2 asks for a metric extractor before any layout work, because every
 * later D phase has to state a before/after number instead of "looks better".
 * This module answers the six groups that need no rendering — topology, scale,
 * visibility, flow, pacing and style — and, when a second map is supplied as a
 * reference, a seventh that is the distance between the two packets.
 *
 * Contract, from goals v2 section 3.3 and enforced by tests:
 *  - read only: bytes in, a plain packet out. Nothing here rewrites a document.
 *  - reproducible: same input and same code version => byte-identical output.
 *    There is no clock, no random source, and every list is sorted by a key.
 *  - provenance: every metric carries definition, unit, algorithm and source. A
 *    metric this round invented has `provenance.kind === "heuristic"`, and the
 *    summary repeats that in words.
 *
 * Geometry model. Brushes are axis-aligned boxes, so the vertical dimension is
 * kept exact: for every 8-unit horizontal column the module intersects the
 * brushes that cover it and keeps their z intervals. Floor heights, ceiling
 * heights and headroom are therefore real brush planes, not quantised cells.
 * Only x/y is sampled, at 8 units, which is the resolution a 32-wide player hull
 * tolerates. The approximation section says where that sampling still bites.
 *
 * What these numbers are NOT: no engine was run. Visibility is a ray march over
 * this same box model, so it can compare two revisions of one map but cannot
 * stand in for VVIS. Without a compiled .bsp or .prt the visibility group
 * reports ABSENT for engine data instead of inventing a number.
 */
import {buildSceneKnowledge} from "./scene-knowledge.mjs";
import {inspectConvexBrush} from "./scene-geometry.mjs";
import {digest,parseVmf,VmfError} from "./vmf-lossless.mjs";
import {decompileBspToVmf,bspLeafStride} from "./source-bsp-decompile.mjs";
import {readBspLumpDirectory,BSP_LUMP} from "./source-bsp-world-r350.mjs";

export const D1_SCHEMA="source1-design-metrics-d1-v1";
export const D1_TOOL="source1-design-metrics-d1";

/** Source's player collision hull. Engine constant, and the base unit of every
 * scale figure: the same numbers `src/player-hull-sweep.mjs` already sweeps. */
export const D1_PLAYER_HULL=Object.freeze([
 Object.freeze({name:"standing",min:[-16,-16,0],max:[16,16,72],width:32,depth:32,height:72}),
 Object.freeze({name:"crouching",min:[-16,-16,0],max:[16,16,36],width:32,depth:32,height:36})
]);

/** Engine constants the scale group derives from. `verified` records whether
 * this round measured the value in an engine; goals v2 3.2 requires the jump
 * figures to come out of this table rather than a quoted web figure, so the
 * derivation is written out and each input states its own standing. */
export const D1_ENGINE_CONSTANTS=Object.freeze([
 Object.freeze({id:"hull.standing",value:32,unit:"units",verified:true,
  detail:"Source player hull 32x32x72 standing",
  provenance:{kind:"engine-constant",source:"src/player-hull-sweep.mjs dims[0]"}}),
 Object.freeze({id:"hull.standing_height",value:72,unit:"units",verified:true,
  detail:"Source player hull is 72 units tall standing",
  provenance:{kind:"engine-constant",source:"src/player-hull-sweep.mjs dims[0]"}}),
 Object.freeze({id:"hull.crouch_height",value:36,unit:"units",verified:true,
  detail:"Source player hull is 36 units tall crouched",
  provenance:{kind:"engine-constant",source:"src/player-hull-sweep.mjs dims[1]"}}),
 Object.freeze({id:"sigma.gravity",value:600,unit:"units/s^2",verified:false,
  detail:"sv_gravity default; the repo already uses -600 for vphysics gravity",
  provenance:{kind:"engine-constant",
   source:"Source sv_gravity default 600; src/source-native-sphere-dynamics-r67.mjs gravityZ"}}),
 Object.freeze({id:"sigma.jump_velocity",value:160,unit:"units/s",verified:false,
  detail:"launch speed assumed for the derivation; the repo does not pin it",
  provenance:{kind:"assumption",
   source:"not measured: no engine trial in this repo has read the player launch speed"}}),
 Object.freeze({id:"sigma.max_speed",value:320,unit:"units/s",verified:false,
  detail:"sv_maxspeed default, used only for the horizontal jump distance",
  provenance:{kind:"engine-constant",source:"Source sv_maxspeed default 320"}}),
 Object.freeze({id:"sigma.step_size",value:18,unit:"units",verified:false,
  detail:"sv_stepsize default: the height the hull climbs without jumping",
  provenance:{kind:"engine-constant",source:"Source sv_stepsize default 18"}})
]);

/** Sampling and budget constants. All are echoed into the packet so a reader can
 * see exactly which resolution produced the numbers. */
export const D1_GRID=8;
export const D1_MAX_CELLS=4000000;
export const D1_MAX_NODES=400000;
export const D1_MAX_ROOMS=512;
/** A width core under this many nodes is not a room. Measured on the two
 * fixtures: at 16 the villa reports three rooms, at 8 it also reports two
 * stubs — the top of a 4-unit concrete doorstep and a 12-cell patch of floor
 * overlay — which are surfaces, not rooms. */
export const D1_MIN_ROOM_CELLS=16;
/** Free width at which space counts as a room rather than circulation, on both
 * axes. 64 units is two standing hulls side by side: the narrowest gap that is
 * comfortable to pass another player in, and comfortably wider than any door
 * this module measures. Lowering it to 48 merges the villa's living room with
 * the hall it opens onto, so the threshold is reported with its sensitivity. */
export const D1_ROOM_WIDTH_MIN=64;
export const D1_MAX_SAMPLES=256;
export const D1_RAY_STEP=4;
export const D1_RAY_RANGE=8192;
export const D1_SIGHT_DIRECTIONS=Object.freeze([[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],
 [1,1,0],[1,-1,0],[-1,1,0],[-1,-1,0]]);

const EPS=0.001;

const round=(value,dp=3)=>{
 if(!Number.isFinite(value))return null;
 const factor=10**dp;
 return Math.round(value*factor)/factor;
};
const meanOf=list=>list.length?round(list.reduce((total,value)=>total+value,0)/list.length):null;
const sortedNumbers=list=>[...list].sort((a,b)=>a-b);
const percentileOf=(sorted,ratio)=>{
 if(!sorted.length)return null;
 const index=Math.min(sorted.length-1,Math.max(0,Math.round((sorted.length-1)*ratio)));
 return sorted[index];
};

/** `spec.verified` is either a boolean or a predicate over the value. The
 * predicate form exists because engine evidence can be present or absent for
 * the same definition: a compiled visibility row is verified when a real VVIS
 * result was read, and unverified when the input was a VMF. Claiming the
 * definition is verified no matter what the input carried would be a lie. */
function metric(group,id,spec,value){
 const verified=typeof spec.verified==="function"
  ?spec.verified(value)===true:spec.verified===true;
 return {id:group+"."+id,group,unit:spec.unit??null,definition:spec.definition,
  algorithm:spec.algorithm??null,provenance:spec.provenance,
  heuristic:spec.provenance.kind==="heuristic",verified,
  value};
}

/* --------------------------------------------------------------- input side */

/** Accept a VMF buffer or a compiled Source 1 BSP (v19 or v20). A BSP is
 * decompiled first, so the rest of the pipeline sees one text form and one set
 * of numbers. */
export function readSourceInput(bytes,{sourceName=null}={}){
 if(!(bytes instanceof Uint8Array)||!bytes.length)
  throw new VmfError("D1_INPUT","A VMF or Source BSP byte buffer is required");
 const isBsp=bytes.length>4&&
  Buffer.from(bytes.buffer,bytes.byteOffset,4).toString("ascii")==="VBSP";
 if(!isBsp)return {kind:"vmf",sourceName,bytes,bsp:null,decompile:null};
 const {version,lumps,revision}=readBspLumpDirectory(bytes);
 const vis=lumps[BSP_LUMP.VISIBILITY];
 const leaves=lumps[BSP_LUMP.LEAVES];
 const nodes=lumps[BSP_LUMP.NODES];
 const view=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.length);
 const bsp={revision,
  visibilityLumpBytes:vis.length,
  // dvis_t opens with the cluster count; an empty lump means VVIS never ran,
  // which is the case this round refuses to paper over.
  visibilityClusters:vis.length>=4?view.readInt32LE(vis.offset):0,
  leafCount:Math.floor(leaves.length/bspLeafStride(version)),
  nodeCount:Math.floor(nodes.length/32)};
 const {vmf,report}=decompileBspToVmf(bytes,{sourceName});
 return {kind:"bsp",sourceName,bytes:new Uint8Array(vmf),bsp,
  /* The decompile block carries the counts, not just a byte size: a BSP can
   * hold brushes with contents no VMF solid can express, and dropping them
   * changes floor area and floor levels. A reader who cannot see the dropped
   * count would read the lossy numbers as the map's real shape. */
  decompile:{schema:"source1-bsp-decompile-v1",vmfBytes:vmf.length,
   worldSolids:report.counts.worldSolids,emittedSolids:report.counts.emittedSolids,
   skippedSolids:report.counts.skippedSolids,
   warningCodes:[...new Set(report.warnings.map(row=>row.code))].sort()}};
}

/* ----------------------------------------------------------- column geometry */

/** Solid brushes only. A `TOOLS/` material means skybox or nodraw, which the
 * repo's ground sampler already refuses to treat as a surface; the same rule is
 * applied here so the two reports cannot disagree about what a wall is. */
function solidBrushesOf(scene){
 const solids=[];
 for(const brush of scene.brushes){
  const materials=brush.materials.map(material=>String(material).toUpperCase());
  if(materials.some(material=>material.startsWith("TOOLS/")))continue;
  const yard=materials.some(material=>material.includes("FLATGRASS"));
  solids.push({id:String(brush.id),bounds:brush.bounds,materials,volume:brush.volume,yard});
 }
 solids.sort((a,b)=>a.id.localeCompare(b.id,undefined,{numeric:true}));
 return solids;
}

/** Horizontal columns of D1_GRID, each carrying the exact z intervals of the
 * brushes that cover it. Intervals are merged where they touch, because a wall
 * stacked on a floor is one solid mass to the player. */
function buildColumnModel(solids){
 if(!solids.length)throw new VmfError("D1_NO_SOLID","No solid world brush was found");
 const min=[Infinity,Infinity],max=[-Infinity,-Infinity];
 for(const brush of solids)
  for(let axis=0;axis<2;axis++){
   min[axis]=Math.min(min[axis],brush.bounds.min[axis]);
   max[axis]=Math.max(max[axis],brush.bounds.max[axis]);
  }
 const origin=[0,1].map(axis=>Math.floor(min[axis]/D1_GRID)*D1_GRID);
 const dims=[0,1].map(axis=>Math.ceil((max[axis]-origin[axis])/D1_GRID)+1);
 const [nx,ny]=dims;
 const columns=nx*ny;
 if(!Number.isFinite(columns)||columns<=0)
  throw new VmfError("D1_GRID_EMPTY","The brush bounds enclose no column");
 if(columns>D1_MAX_CELLS)
  throw new VmfError("D1_GRID_BUDGET",
   "Column grid needs "+columns+" columns, budget is "+D1_MAX_CELLS);
 const buckets=Array.from({length:columns},()=>[]);
 for(let index=0;index<solids.length;index++){
  const brush=solids[index];
  const lo=[0,1].map(axis=>Math.max(0,
   Math.floor((brush.bounds.min[axis]-origin[axis])/D1_GRID)));
  const hi=[0,1].map(axis=>Math.min(dims[axis]-1,
   Math.ceil((brush.bounds.max[axis]-origin[axis])/D1_GRID)-1));
  for(let y=lo[1];y<=hi[1];y++)for(let x=lo[0];x<=hi[0];x++){
   const x0=origin[0]+x*D1_GRID,y0=origin[1]+y*D1_GRID;
   if(x0>=brush.bounds.max[0]-EPS||x0+D1_GRID<=brush.bounds.min[0]+EPS)continue;
   if(y0>=brush.bounds.max[1]-EPS||y0+D1_GRID<=brush.bounds.min[1]+EPS)continue;
   if(brush.bounds.max[2]-brush.bounds.min[2]<=EPS)continue;
   buckets[y*nx+x].push({lo:brush.bounds.min[2],hi:brush.bounds.max[2],
    brush:index,yard:brush.yard});
  }
 }
 const start=new Int32Array(columns+1);
 const loList=[],hiList=[],brushList=[],yardList=[];
 for(let column=0;column<columns;column++){
  start[column]=loList.length;
  const intervals=buckets[column].sort((a,b)=>a.lo-b.lo||a.hi-b.hi||a.brush-b.brush);
  for(const interval of intervals){
   const last=loList.length-1;
   if(last>=start[column]&&interval.lo<=hiList[last]+EPS){
    // Merge: the merged top is the higher one, and its owner is the brush that
    // reaches that top (lowest index wins ties, so the owner is stable).
    if(interval.hi>hiList[last]+EPS){
     hiList[last]=interval.hi;brushList[last]=interval.brush;
     yardList[last]=interval.yard?1:0;
    }
    continue;
   }
   loList.push(interval.lo);hiList.push(interval.hi);
   brushList.push(interval.brush);yardList.push(interval.yard?1:0);
  }
 }
 start[columns]=loList.length;
 return {nx,ny,origin,dims,columns,start,lo:Float64Array.from(loList),
  hi:Float64Array.from(hiList),brush:Int32Array.from(brushList),
  yard:Uint8Array.from(yardList),solids};
}

/** Index of the interval containing z in one column, or -1 when z is free. */
function intervalAt(model,column,z){
 const {start,lo,hi}=model;
 for(let index=start[column];index<start[column+1];index++)
  if(z>lo[index]+EPS&&z<hi[index]-EPS)return index;
 return -1;
}

/** The solid interval whose top plane sits at or just below z, or -1. */
function intervalBelow(model,column,z){
 let best=-1,bestTop=-Infinity;
 for(let index=model.start[column];index<model.start[column+1];index++){
  const top=model.hi[index];
  if(top<=z+EPS&&top>bestTop){best=index;bestTop=top;}
 }
 return best;
}

/** Clear height above a point: the next solid bottom minus z, or null when no
 * column above closes the space before the sample budget runs out. */
function freeHeightAt(model,column,z,cap=512){
 const {start,lo}=model;
 let next=Infinity;
 for(let index=start[column];index<start[column+1];index++)
  if(lo[index]>=z-EPS&&lo[index]<next)next=lo[index];
 if(!Number.isFinite(next))return cap;
 return Math.min(cap,next-z);
}

/** True when some solid starts above z in this column before the cap. A false
 * answer means the point is outdoors or under the sky, which this round does not
 * treat as interior floor: a design metric about rooms must not count a roof top
 * or a yard as a room. */
function hasLid(model,column,z,cap=512){
 for(let index=model.start[column];index<model.start[column+1];index++)
  if(model.lo[index]>=z-EPS&&model.lo[index]-z<=cap)return true;
 return false;
}

/* ------------------------------------------------------------ standable set */

const FALL_LIMIT=2048;
/** Widest horizontal run one node measures, in columns. 16 columns is 128 units,
 * past any corridor a 32-wide hull is meant to walk down; the cap keeps a wide
 * hall from dominating the width field. */
const D1_NODE_CELLS_MAX=16;

/** sv_stepsize, read by name so a reordered constants table cannot change what
 * the movement graph climbs. */
const stepHeight=()=>D1_ENGINE_CONSTANTS.find(row=>row.id==="sigma.step_size").value;

/** Nodes are (column, floor plane) pairs where the standing hull fits. The floor
 * plane is exact; the horizontal fit is measured as the free width along both
 * axes at that height, which is the width a 32-wide hull has to pass through. */
function buildNodes(model){
 const {nx,ny,origin,columns,start,hi,yard}=model;
 const MIN_HULL=D1_PLAYER_HULL[0].height-1;
 // How many consecutive columns in one direction a 72-tall hull can occupy
 // starting at z. A wall or a lintel stops the run; this is the width the hull
 // has to pass, so it is measured in whole 8-unit columns.
 const runOf=(x,y,z,dx,dy)=>{
  let steps=0,cx=x+dx,cy=y+dy;
  while(steps<D1_NODE_CELLS_MAX){
   if(cx<0||cx>=nx||cy<0||cy>=ny)break;
   const probe=cy*nx+cx;
   if(intervalAt(model,probe,z)!==-1)break;
   if(freeHeightAt(model,probe,z)<MIN_HULL)break;
   steps++;cx+=dx;cy+=dy;
  }
  return steps;
 };
 const nodes=[];
 for(let column=0;column<columns;column++){
  for(let index=start[column];index<start[column+1];index++){
   if(yard[index])continue;
   const z=hi[index];
   const above=freeHeightAt(model,column,z);
   if(above<MIN_HULL)continue;
   // A floor with nothing over it is a roof or the yard, not a room. Requiring a
   // real ceiling is what keeps "rooms" from counting the outside of the map.
   if(!hasLid(model,column,z,above+EPS))continue;
   const x=column%nx,y=Math.floor(column/nx);
   // Free run through this point on each axis, counting the node's own column
   // once: a 32-unit doorway is exactly 4 columns wide and reads as 32.
   const widthX=(runOf(x,y,z,1,0)+runOf(x,y,z,-1,0)+1)*D1_GRID;
   const widthY=(runOf(x,y,z,0,1)+runOf(x,y,z,0,-1)+1)*D1_GRID;
   const width=Math.min(widthX,widthY);
   // A point whose narrowest free axis is under one hull width is not somewhere
   // a 32x32 hull can stand: it is a gap between two brushes, not floor.
   if(width<D1_PLAYER_HULL[0].width)continue;
   nodes.push({column,z,floorBrush:model.brush[index],headroom:round(above,1),
    widthX,widthY,width,
    x:origin[0]+(x+0.5)*D1_GRID,y:origin[1]+(y+0.5)*D1_GRID});
  }
 }
 nodes.sort((a,b)=>a.column-b.column||a.z-b.z);
 if(!nodes.length)return nodes;
 if(nodes.length>D1_MAX_NODES)
  throw new VmfError("D1_NODE_BUDGET",
   "More than "+D1_MAX_NODES+" standable nodes; the node budget is exceeded");
 for(let index=0;index<nodes.length;index++)nodes[index].id=index;
 return nodes;
}

/** Movement graph between standable nodes: step up at most sv_stepsize, drop any
 * distance, and only land where the hull fits. */
function nodeNetwork(model,nodes){
 const {nx,ny}=model;
 const byColumn=new Map();
 for(const node of nodes){
  let list=byColumn.get(node.column);
  if(!list){list=[];byColumn.set(node.column,list);}
  list.push(node);
 }
 const edges=[];
 const stack=[[1,0],[-1,0],[0,1],[0,-1]];
 for(const node of nodes){
  const x=node.column%nx,y=Math.floor(node.column/nx);
  for(const [dx,dy] of stack){
   const cx=x+dx,cy=y+dy;
   if(cx<0||cx>=nx||cy<0||cy>=ny)continue;
   const list=byColumn.get(cy*nx+cx);
   if(!list)continue;
   let best=null;
   for(const candidate of list){
    const rise=candidate.z-node.z;
    if(rise>stepHeight()+EPS)continue;
    if(-rise>FALL_LIMIT)continue;
    if(!best||candidate.z>best.z)best=candidate;
   }
   if(!best)continue;
   edges.push({from:node.id,to:best.id,rise:round(best.z-node.z,3)});
  }
 }
 edges.sort((a,b)=>a.from-b.from||a.to-b.to);
 return edges;
}

/* ------------------------------------------------------- room segmentation */

/** Neighbour lists over the movement graph, sorted so every traversal below
 * visits neighbours in the same order on every run. */
function adjacencyOf(nodes,network){
 const adjacency=nodes.map(()=>[]);
 for(const edge of network){
  adjacency[edge.from].push(edge.to);
  adjacency[edge.to].push(edge.from);
 }
 for(const list of adjacency)list.sort((a,b)=>a-b);
 return adjacency;
}

/** A room core is a connected region where the free width stays at or above the
 * threshold on both axes. Anything narrower is circulation, not a room: that is
 * the whole reason a doorway does not merge the two rooms it joins.
 *
 * A distance-transform watershed was tried first and rejected — it splits an
 * empty open-plan room into a chain of basins one node wide, which is a defect
 * of the definition and not of the implementation. A width threshold is stable
 * under that same input: one room stays one room. */
function widthCores(nodes,adjacency,threshold){
 const core=new Int32Array(nodes.length).fill(-1);
 const cores=[];
 for(const node of nodes){
  if(core[node.id]!==-1||node.width<threshold)continue;
  if(cores.length>=D1_MAX_ROOMS)
   throw new VmfError("D1_ROOM_BUDGET",
    "More than "+D1_MAX_ROOMS+" rooms; the room budget is exceeded");
  const id=cores.length;
  core[node.id]=id;
  const queue=[node.id];
  for(let head=0;head<queue.length;head++){
   const current=queue[head];
   for(const next of adjacency[current])
    if(core[next]===-1&&nodes[next].width>=threshold){core[next]=id;queue.push(next);}
  }
  cores.push({id,cells:queue.length});
 }
 return {core,cores};
}

/** Cores too small to be a room fall back into circulation. The threshold is a
 * convention and is reported in `conventions`; `topology.roomCountByThreshold`
 * shows how much the count moves when it changes. */
function pruneCores(cores,minCells){
 const sizes=cores.map(core=>core.cells);
 const keep=sizes.filter(size=>size>=minCells).length;
 const remap=new Int32Array(cores.length).fill(-1);
 let next=0;
 for(const core of cores)
  if(core.cells>=minCells)remap[core.id]=next++;
 return {remap,keep,pruned:cores.length-keep};
}

/** Everything outside a core, grouped into connected components. A component
 * that touches two or more cores is a doorway: it is the edge between them, and
 * its narrowest node is the aperture width. */
function connectorSegmentation(nodes,adjacency,core){
 const connector=new Int32Array(nodes.length).fill(-1);
 const components=[];
 for(const node of nodes){
  if(core[node.id]>=0||connector[node.id]!==-1)continue;
  const id=components.length;
  connector[node.id]=id;
  const queue=[node.id];
  const touched=new Set();
  let minWidth=Infinity;
  for(let head=0;head<queue.length;head++){
   const current=queue[head];
   if(nodes[current].width<minWidth)minWidth=nodes[current].width;
   for(const next of adjacency[current]){
    if(core[next]>=0){touched.add(core[next]);continue;}
    if(connector[next]===-1){connector[next]=id;queue.push(next);}
   }
  }
  components.push({id,cells:queue.length,minWidth,
   firstNode:queue.reduce((low,value)=>value<low?value:low,queue[0]),
   cores:[...touched].sort((a,b)=>a-b)});
 }
 return {connector,components};
}

function connectorEdges(components){
 const rows=new Map();
 for(const component of components){
  const list=component.cores;
  if(list.length<2)continue;
  for(let i=0;i<list.length;i++){
   for(let j=i+1;j<list.length;j++){
    const a=list[i],b=list[j],key=a+":"+b;
    const row=rows.get(key)??{a,b,cells:0,widths:[],firstNode:component.firstNode};
    row.cells+=component.cells;
    row.widths.push(component.minWidth);
    if(component.firstNode<row.firstNode)row.firstNode=component.firstNode;
    rows.set(key,row);
   }
  }
 }
 return [...rows.values()].sort((a,b)=>a.a-b.a||a.b-b.b);
}

/** Node labels for the room table: core nodes carry their room, a connector that
 * serves exactly one room belongs to it, and a doorway between rooms belongs to
 * neither — a door is not floor area of either side. */
function roomLabels(nodes,core,connector,components){
 const labels=new Int32Array(nodes.length).fill(-1);
 const shared=new Uint8Array(components.length);
 for(const component of components)if(component.cores.length===1)shared[component.id]=1;
 let doorwayNodes=0;
 for(const node of nodes){
  if(core[node.id]>=0){labels[node.id]=core[node.id];continue;}
  const component=components[connector[node.id]];
  if(component&&component.cores.length===1)labels[node.id]=component.cores[0];
  else doorwayNodes++;
 }
 return {labels,doorwayNodes};
}

/** The room count at neighbouring thresholds. A metric whose value depends on a
 * constant this module chose has to show how far the answer moves when that
 * constant moves, otherwise the number reads as a property of the map rather
 * than of the definition. */
function widthSensitivity(nodes,adjacency,thresholds){
 const rows=[];
 for(const threshold of thresholds){
  const {cores}=widthCores(nodes,adjacency,threshold);
  const {keep}=pruneCores(cores,D1_MIN_ROOM_CELLS);
  rows.push({threshold,rooms:keep});
 }
 return rows;
}

/* ---------------------------------------------------------------- room table */

function roomTable(model,nodes,labels){
 const rooms=new Map();
 for(const node of nodes){
  const id=labels[node.id];
  if(id<0)continue;
  let room=rooms.get(id);
  if(!room){
   room={id,cells:0,widths:[],headrooms:[],min:[Infinity,Infinity,Infinity],
    max:[-Infinity,-Infinity,-Infinity],floorBrush:node.floorBrush,zMin:node.z,
    zMax:node.z};
   rooms.set(id,room);
  }
  room.cells++;
  room.widths.push(node.width);
  room.headrooms.push(node.headroom);
  room.zMin=Math.min(room.zMin,node.z);
  room.zMax=Math.max(room.zMax,node.z);
  const world=[node.x-D1_GRID/2,node.y-D1_GRID/2,node.z];
  const top=[node.x+D1_GRID/2,node.y+D1_GRID/2,node.z+node.headroom];
  for(let axis=0;axis<3;axis++){
   room.min[axis]=Math.min(room.min[axis],world[axis]);
   room.max[axis]=Math.max(room.max[axis],top[axis]);
  }
 }
 const list=[...rooms.values()].sort((a,b)=>a.id-b.id);
 for(const room of list){
  room.widthMedian=round(percentileOf(sortedNumbers(room.widths),0.5),2);
  room.widthMin=round(Math.min(...room.widths),2);
  room.headroomMedian=round(percentileOf(sortedNumbers(room.headrooms),0.5),2);
  room.area=room.cells*D1_GRID*D1_GRID;
  room.diagonal=round(Math.hypot(room.max[0]-room.min[0],
   room.max[1]-room.min[1],room.max[2]-room.min[2]),1);
  room.bounds={min:room.min.map(value=>round(value,1)),
   max:room.max.map(value=>round(value,1))};
  room.height=round(room.zMax-room.zMin,1);
  room.degree=0;room.depth=null;room.integration=null;room.choice=0;
  delete room.widths;delete room.headrooms;
 }
 return {list,byId:new Map(list.map(room=>[room.id,room]))};
}

function attachNetwork(rooms,edges){
 for(const edge of edges){
  const left=rooms.byId.get(edge.a),right=rooms.byId.get(edge.b);
  if(!left||!right)continue;
  left.degree++;right.degree++;
  edge.apertureUnits=round(Math.min(...edge.widths),2);
  edge.apertureHulls=round(edge.apertureUnits/D1_PLAYER_HULL[0].width,2);
  edge.contactCells=edge.cells;
  delete edge.widths;
 }
 return edges;
}

function breadthFirstDepths(rooms,edges,startId){
 const adjacency=new Map(rooms.list.map(room=>[room.id,[]]));
 for(const edge of edges){
  adjacency.get(edge.a).push(edge.b);
  adjacency.get(edge.b).push(edge.a);
 }
 for(const list of adjacency.values())list.sort((a,b)=>a-b);
 const depth=new Map([[startId,0]]);
 const queue=[startId];
 for(let head=0;head<queue.length;head++){
  const current=queue[head];
  for(const neighbour of adjacency.get(current))
   if(!depth.has(neighbour)){depth.set(neighbour,depth.get(current)+1);queue.push(neighbour);}
 }
 return depth;
}

/** Space syntax integration and choice as plain graph quantities. Hillier's
 * integration divides by the normalised mean depth (RRA); this round reports
 * 1/meanDepth and flags it rather than silently claiming the published index. */
function spaceSyntax(rooms,edges){
 const adjacency=new Map(rooms.list.map(room=>[room.id,[]]));
 for(const edge of edges){
  adjacency.get(edge.a).push(edge.b);
  adjacency.get(edge.b).push(edge.a);
 }
 for(const list of adjacency.values())list.sort((a,b)=>a-b);
 const finite=[];
 for(const room of rooms.list){
  const depth=new Map([[room.id,0]]);
  const queue=[room.id];
  for(let head=0;head<queue.length;head++){
   const current=queue[head];
   for(const neighbour of adjacency.get(current))
    if(!depth.has(neighbour)){depth.set(neighbour,depth.get(current)+1);queue.push(neighbour);}
  }
  const values=[...depth.values()].filter(value=>value>0);
  room.meanDepth=values.length?round(values.reduce((total,v)=>total+v,0)/values.length,3):null;
  room.integration=room.meanDepth?round(1/room.meanDepth,3):null;
  if(room.integration!==null)finite.push(room.integration);
 }
 for(const room of rooms.list)room.choice=0;
 for(const source of rooms.list){
  const order=[],parents=new Map(rooms.list.map(room=>[room.id,[]]));
  const sigma=new Map(rooms.list.map(room=>[room.id,0]));
  const distance=new Map([[source.id,0]]);
  sigma.set(source.id,1);
  const queue=[source.id];
  for(let head=0;head<queue.length;head++){
   const current=queue[head];
   order.push(current);
   for(const neighbour of adjacency.get(current)){
    if(!distance.has(neighbour)){
     distance.set(neighbour,distance.get(current)+1);queue.push(neighbour);
    }
    if(distance.get(neighbour)===distance.get(current)+1){
     sigma.set(neighbour,sigma.get(neighbour)+sigma.get(current));
     parents.get(neighbour).push(current);
    }
   }
  }
  const dependency=new Map(rooms.list.map(room=>[room.id,0]));
  for(let index=order.length-1;index>=0;index--){
   const node=order[index];
   for(const parent of parents.get(node))
    dependency.set(parent,dependency.get(parent)+
     (sigma.get(parent)/sigma.get(node))*(1+dependency.get(node)));
   if(node!==source.id)rooms.byId.get(node).choice=
    round(rooms.byId.get(node).choice+dependency.get(node),3);
  }
 }
 return {mean:meanOf(finite),
  max:finite.length?round(Math.max(...finite),3):null,
  min:finite.length?round(Math.min(...finite),3):null};
}

function countComponents(rooms,edges){
 const parent=new Map(rooms.list.map(room=>[room.id,room.id]));
 const find=node=>{
  let root=node;
  while(parent.get(root)!==root)root=parent.get(root);
  return root;
 };
 for(const edge of edges){
  const a=find(edge.a),b=find(edge.b);
  if(a!==b)parent.set(Math.max(a,b),Math.min(a,b));
 }
 return new Set([...parent.keys()].map(find)).size;
}

/* -------------------------------------------------------------- scale group */

function jumpTable(){
 const read=id=>D1_ENGINE_CONSTANTS.find(row=>row.id===id).value;
 const gravity=read("sigma.gravity");
 const velocity=read("sigma.jump_velocity");
 const speed=read("sigma.max_speed");
 const airborne=2*velocity/gravity;
 return {inputs:{gravity,velocity,speed,stepSize:read("sigma.step_size")},
  formulas:{apex:"v^2/(2g)",airborne:"2v/g",horizontal:"sv_maxspeed*airborne"},
  apexUnits:round(velocity*velocity/(2*gravity),3),
  apexHulls:round(velocity*velocity/(2*gravity)/D1_PLAYER_HULL[0].height,3),
  airborneSeconds:round(airborne,3),
  horizontalUnits:round(speed*airborne,3),
  horizontalHulls:round(speed*airborne/D1_PLAYER_HULL[0].width,3),
  verified:false};
}

/* --------------------------------------------------------- visibility group */

function sampleNodes(nodes){
 if(!nodes.length)return [];
 const stride=Math.max(1,Math.ceil(nodes.length/D1_MAX_SAMPLES));
 const picked=[];
 for(let index=0;index<nodes.length;index+=stride)picked.push(nodes[index]);
 return picked;
}

function solidAtPoint(model,x,y,z){
 const {nx,ny,origin}=model;
 const cx=Math.floor((x-origin[0])/D1_GRID);
 const cy=Math.floor((y-origin[1])/D1_GRID);
 if(cx<0||cx>=nx||cy<0||cy>=ny)return -2;
 return intervalAt(model,cy*nx+cx,z);
}

/** Ray march over the column model. `-2` means the ray left the grid, which is
 * reported as escaped rather than as a hit. */
function marchRay(model,start,dx,dy,dz){
 const length=Math.hypot(dx,dy,dz)||1;
 const stepX=dx/length*D1_RAY_STEP,stepY=dy/length*D1_RAY_STEP,stepZ=dz/length*D1_RAY_STEP;
 let x=start[0],y=start[1],z=start[2],distance=0;
 while(distance<D1_RAY_RANGE){
  x+=stepX;y+=stepY;z+=stepZ;distance+=D1_RAY_STEP;
  const hit=solidAtPoint(model,x,y,z);
  if(hit===-2)return {distance:round(distance,1),occluder:null,escaped:true};
  if(hit>=0)return {distance:round(distance,1),
   occluder:model.solids[model.brush[hit]].id,escaped:false};
 }
 return {distance:D1_RAY_RANGE,occluder:null,escaped:true};
}

function lineOfSight(model,start,end){
 const delta=[end[0]-start[0],end[1]-start[1],end[2]-start[2]];
 const length=Math.hypot(...delta);
 const steps=Math.max(1,Math.ceil(length/D1_RAY_STEP));
 for(let step=1;step<steps;step++){
  const ratio=step/steps;
  const hit=solidAtPoint(model,start[0]+delta[0]*ratio,start[1]+delta[1]*ratio,
   start[2]+delta[2]*ratio);
  if(hit!==-1)return false;
 }
 return true;
}

/** Nearest point of an axis-aligned box, as seen from a point outside it. A box
 * centre is inside the solid, so a line to the centre always reads as blocked;
 * this is what a landmark visibility test has to measure instead. */
function nearestPointOnBox(bounds,point){
 const out=[];
 for(let axis=0;axis<3;axis++)
  out.push(Math.min(Math.max(point[axis],bounds.min[axis]),bounds.max[axis]));
 return out;
}

function seesBrush(model,eye,bounds){
 const target=nearestPointOnBox(bounds,eye);
 const distance=Math.hypot(target[0]-eye[0],target[1]-eye[1],target[2]-eye[2]);
 if(distance<=D1_RAY_STEP)return true;
 // Stop just short of the surface: the last sample would otherwise land inside
 // the very brush the ray came to see.
 const ratio=1-D1_RAY_STEP/(distance*2);
 return lineOfSight(model,eye,[eye[0]+(target[0]-eye[0])*ratio,
  eye[1]+(target[1]-eye[1])*ratio,eye[2]+(target[2]-eye[2])*ratio]);
}

/** PRT1 is what VBSP writes for VVIS: cluster count, portal count, then one
 * polygon per portal with the two clusters it joins. Reading it yields a
 * visibility-region count without running a compiler. */
export function parsePrtFile(text){
 const raw=(Buffer.isBuffer(text)?text.toString("utf8"):String(text))
  .replace(/\r\n/g,"\n").split("\n");
 const format=(raw[0]??"").trim();
 if(!/^PRT[12](-AM)?$/.test(format))
  throw new VmfError("D1_PRT_HEADER","Unsupported portal file header: "+JSON.stringify(format));
 // PRT1 lists leafs then portals; PRT2 inserts the cluster count; PRT1-AM puts
 // the cluster count first. Only the portal count is needed to parse the body.
 const headerLines=format==="PRT1"?2:3;
 const header=[];
 for(let line=1;line<=headerLines;line++){
  const value=Number((raw[line]??"").trim());
  if(!Number.isFinite(value))
   throw new VmfError("D1_PRT_HEADER","Portal file header line "+line+" is not a number");
  header.push(Math.trunc(value));
 }
 const clusterCount=format==="PRT1"?0:header[0];
 const portalCount=header[header.length-1];
 const values=raw.slice(headerLines+1).join(" ")
  .replace(/[()]/g," ").trim().split(/\s+/).filter(Boolean).map(Number);
 let cursor=0;
 const portals=[];
 for(let index=0;index<portalCount;index++){
  const points=values[cursor++],a=values[cursor++],b=values[cursor++];
  if(![points,a,b].every(Number.isFinite))
   throw new VmfError("D1_PRT_PORTAL","Portal "+index+" header is truncated");
  if(points<3||points>64)
   throw new VmfError("D1_PRT_PORTAL","Portal "+index+" has an unsupported point count "+points);
  const vertices=[];
  for(let vertex=0;vertex<points;vertex++){
   const x=values[cursor++],y=values[cursor++],z=values[cursor++];
   if(![x,y,z].every(Number.isFinite))
    throw new VmfError("D1_PRT_PORTAL","Portal "+index+" vertex "+vertex+" is truncated");
   vertices.push([round(x,3),round(y,3),round(z,3)]);
  }
  portals.push({a:Math.round(a),b:Math.round(b),vertices});
 }
 const parent=new Map();
 const find=node=>{
  let root=node;
  while(parent.has(root)&&parent.get(root)!==root)root=parent.get(root);
  return root;
 };
 const union=(a,b)=>{
  if(!parent.has(a))parent.set(a,a);
  if(!parent.has(b))parent.set(b,b);
  const left=find(a),right=find(b);
  if(left!==right)parent.set(Math.max(left,right),Math.min(left,right));
 };
 const perCluster=new Map();
 for(const portal of portals){
  for(const cluster of [portal.a,portal.b])
   perCluster.set(cluster,(perCluster.get(cluster)??0)+1);
  union(portal.a,portal.b);
 }
 const regions=new Set();
 for(const cluster of perCluster.keys())regions.add(find(cluster));
 let maxPortalCount=0,maxPortalCluster=null;
 for(const [cluster,count] of [...perCluster.entries()].sort((a,b)=>a[0]-b[0]))
  if(count>maxPortalCount){maxPortalCount=count;maxPortalCluster=cluster;}
 return {schema:"source1-design-metrics-d1-prt-v1",format,
  clusterCount:clusterCount||perCluster.size,portalCount,
  portalRows:portals.length,visRegionCount:regions.size,
  clustersWithPortals:perCluster.size,maxPortalCount,maxPortalCluster};
}

/* ------------------------------------------------------------- aggregation */

function topologyGroup({rooms,edges,nodes,labels,playerRoom,adjacency,
 doorwayNodes=0,prunedCores=0,connectors=0}){
 const reachable=rooms.list.filter(room=>room.depth!==null);
 const degrees=rooms.list.map(room=>room.degree);
 const loopCount=edges.length-rooms.list.length+countComponents(rooms,edges);
 const syntax=spaceSyntax(rooms,edges);
 const standable=nodes.length;
 return [
  metric("topology","rooms",{unit:"rooms",
   definition:"Rooms: connected regions of standable floor whose free width stays at or above "+
    D1_ROOM_WIDTH_MIN+" units on both axes",
   algorithm:"standable (column, floor) nodes -> connected cores at width >= "+
    D1_ROOM_WIDTH_MIN+" -> cores under "+D1_MIN_ROOM_CELLS+" nodes dropped",
   provenance:{kind:"heuristic",
    source:"a width threshold on the free-width field; not a building survey and not a wall trace. The threshold is a convention of this module"}},
   rooms.list.length),
  metric("topology","roomWidthThreshold",{unit:"units",
   definition:"The free width at which space counts as a room rather than circulation",
   algorithm:"module constant D1_ROOM_WIDTH_MIN, echoed so a reader can re-run at another value",
   provenance:{kind:"convention",
    source:"two standing hulls side by side; 48 merges the villa's living room with its hall"}},
   D1_ROOM_WIDTH_MIN),
  metric("topology","roomWidthSensitivity",{unit:"rooms",
   definition:"Room count at four neighbouring width thresholds, so the reader can see how much the definition moves the answer",
   algorithm:"the whole segmentation re-run at each threshold, room minimum held fixed",
   provenance:{kind:"method",
    source:"same pipeline with the constant varied; a flat curve means the count is not an artefact of the threshold"}},
   widthSensitivity(nodes,adjacency,[48,D1_ROOM_WIDTH_MIN,80,96])),
  metric("topology","connections",{unit:"connections",
   definition:"Room pairs joined by a doorway: a connected piece of circulation that touches both",
   algorithm:"circulation components outside the cores; a component touching two cores is one edge",
   provenance:{kind:"heuristic",
    source:"same segmentation as topology.rooms; the edge is the connector, not a traced door leaf"}},
   edges.length),
  metric("topology","connectorComponents",{unit:"components",
   definition:"Connected pieces of circulation space between rooms, whether or not they join two",
   algorithm:"flood fill over every standable node outside a core",
   provenance:{kind:"method",source:"same segmentation as topology.rooms"}},
   connectors),
  metric("topology","doorwayNodes",{unit:"nodes",
   definition:"Standable nodes that belong to no room: a door is the space between two rooms, not floor area of either",
   algorithm:"nodes in a circulation component that touches two or more cores",
   provenance:{kind:"heuristic",source:"same segmentation as topology.rooms"}},
   doorwayNodes),
  metric("topology","prunedCores",{unit:"cores",
   definition:"Width cores too small to be a room, dropped into circulation",
   algorithm:"cores under "+D1_MIN_ROOM_CELLS+" nodes",
   provenance:{kind:"convention",source:"D1_MIN_ROOM_CELLS; a cupboard is not a phase of the map"}},
   prunedCores),
  metric("topology","loopCount",{unit:"loops",
   definition:"Independent cycles in the room graph (E - V + components)",
   algorithm:"graph cyclomatic number",
   provenance:{kind:"method",source:"standard graph identity"}},
   loopCount),
  metric("topology","loopRate",{unit:"ratio",
   definition:"Loops per room; zero means a tree-shaped plan with no alternative route",
   algorithm:"topology.loopCount / topology.rooms",
   provenance:{kind:"method",source:"derived from topology.loopCount"}},
   rooms.list.length?round(loopCount/rooms.list.length,3):null),
  metric("topology","deadEndRate",{unit:"ratio",
   definition:"Rooms with exactly one connection, per room",
   algorithm:"count of degree-1 rooms / rooms",
   provenance:{kind:"method",source:"derived from topology.degreeHistogram"}},
   rooms.list.length?round(degrees.filter(degree=>degree===1).length/rooms.list.length,3):null),
  metric("topology","depthMean",{unit:"rooms",
   definition:"Mean shortest room-graph distance from the spawn room",
   algorithm:"breadth-first search over the room graph from info_player_start",
   provenance:{kind:"method",source:"standard graph depth; the origin is the map's own spawn entity"}},
   meanOf(reachable.map(room=>room.depth))),
  metric("topology","depthMax",{unit:"rooms",
   definition:"Largest shortest room-graph distance from the spawn room",
   algorithm:"breadth-first search over the room graph from info_player_start",
   provenance:{kind:"method",source:"standard graph depth; the origin is the map's own spawn entity"}},
   reachable.length?Math.max(...reachable.map(room=>room.depth)):null),
  metric("topology","unreachedRooms",{unit:"rooms",
   definition:"Rooms no walking route reaches from the spawn; kept visible rather than dropped",
   algorithm:"rooms with no breadth-first depth",
   provenance:{kind:"method",source:"standard graph reachability over the movement graph"}},
   rooms.list.length-reachable.length),
  metric("topology","degreeHistogram",{unit:"rooms",
   definition:"Room count per connection degree",
   algorithm:"rooms grouped by degree, keys ascending",
   provenance:{kind:"method",source:"derived from the room graph"}},
   Object.fromEntries([...new Set(degrees)].sort((a,b)=>a-b)
    .map(degree=>[String(degree),degrees.filter(value=>value===degree).length]))),
  metric("topology","integrationMean",{unit:"1/rooms",
   definition:"Mean of 1/meanDepth per room: the graph core of space-syntax integration",
   algorithm:"all-pairs breadth-first mean depth, then reciprocal",
   provenance:{kind:"heuristic",
    source:"Hillier integration is 1/RRA; this round omits the realisable-relative-asymmetry normalisation, so it is not the published index"}},
   syntax.mean),
  metric("topology","integrationMin",{unit:"1/rooms",
   definition:"Least integrated room (segregated end of the plan)",
   algorithm:"minimum of the per-room reciprocal mean depth",
   provenance:{kind:"heuristic",source:"same approximation as topology.integrationMean"}},
   syntax.min),
  metric("topology","integrationMax",{unit:"1/rooms",
   definition:"Most integrated room (the plan's graph centre)",
   algorithm:"maximum of the per-room reciprocal mean depth",
   provenance:{kind:"heuristic",source:"same approximation as topology.integrationMean"}},
   syntax.max),
  metric("topology","choiceMax",{unit:"paths",
   definition:"Largest betweenness centrality: how many shortest room routes pass through one room",
   algorithm:"Brandes betweenness over the unweighted room graph",
   provenance:{kind:"method",source:"Brandes 2001, unit weights"}},
   rooms.list.length?round(Math.max(...rooms.list.map(room=>room.choice)),3):null),
  metric("topology","playerStartRoom",{unit:"room id",
   definition:"Room containing the map's info_player_start",
   algorithm:"standable node nearest the spawn origin, then its basin label",
   provenance:{kind:"method",source:"info_player_start entity in the input"}},
   playerRoom),
  metric("topology","standableNodes",{unit:"nodes",
   definition:"(column, floor) points where the standing hull fits; the population the other groups measure",
   algorithm:D1_GRID+"-unit columns x exact floor planes, hull fit tested per node",
   provenance:{kind:"method",source:"this module; hull constants from src/player-hull-sweep.mjs"}},
   standable),
  metric("topology","roomTable",{unit:"per room",
   definition:"Per-room cells, bounds, width, headroom, degree, depth, integration and choice",
   algorithm:"one row per basin, ordered by room id",
   provenance:{kind:"method",source:"this module"}},
   rooms.list.map(room=>({id:room.id,cells:room.cells,floorAreaSqUnits:room.area,
    bounds:room.bounds,diagonalUnits:room.diagonal,levelRangeUnits:[round(room.zMin,1),round(room.zMax,1)],
    clearWidthMedian:room.widthMedian,clearWidthMin:room.widthMin,
    headroomMedian:room.headroomMedian,degree:room.degree,depth:room.depth,
    integration:room.integration,choice:room.choice})))
 ];
}

function scaleGroup({rooms,edges,nodes}){
 const widths=sortedNumbers(nodes.map(node=>node.width));
 const headrooms=sortedNumbers(nodes.map(node=>node.headroom));
 const apertures=sortedNumbers(edges.map(edge=>edge.apertureUnits));
 const diagonals=sortedNumbers(rooms.list.map(room=>room.diagonal));
 const levels=[...new Set(nodes.map(node=>round(node.z,3)))].sort((a,b)=>a-b);
 const area=nodes.length*D1_GRID*D1_GRID;
 const volume=nodes.reduce((total,node)=>total+node.headroom*D1_GRID*D1_GRID,0);
 const jump=jumpTable();
 return [
  metric("scale","corridorClearWidthMin",{unit:"units",
   definition:"Narrowest free width at any standable node (across both axes)",
   algorithm:"per node, count free columns until a wall on each axis; width = (2 mean half-width + 1) x "+D1_GRID,
   provenance:{kind:"heuristic",
    source:"column sampling at "+D1_GRID+" units; a 40-unit corridor reads as 40 only if it aligns with the grid"}},
   widths.length?round(widths[0],2):null),
  metric("scale","corridorClearWidthMedian",{unit:"units",
   definition:"Median free width over standable nodes",
   algorithm:"sorted per-node width, middle value",
   provenance:{kind:"heuristic",source:"same measurement as scale.corridorClearWidthMin"}},
   round(percentileOf(widths,0.5),2)),
  metric("scale","doorApertureWidthMin",{unit:"units",
   definition:"Narrowest room-to-room opening; compare against the 32-unit hull",
   algorithm:"minimum free width among the circulation nodes that join the two rooms",
   provenance:{kind:"heuristic",
    source:"the aperture is measured where the connector is narrowest, which is not always the door frame plane"}},
   apertures.length?round(apertures[0],2):null),
  metric("scale","doorApertureWidthMedian",{unit:"units",
   definition:"Median room-to-room opening width",
   algorithm:"sorted aperture widths, middle value",
   provenance:{kind:"heuristic",source:"same measurement as scale.doorApertureWidthMin"}},
   apertures.length?round(percentileOf(apertures,0.5),2):null),
  metric("scale","ceilingHeightMin",{unit:"units",
   definition:"Lowest headroom over a standable node, exact brush planes",
   algorithm:"next solid bottom above the floor plane",
   provenance:{kind:"method",source:"brush z planes; the standing hull needs 72"}},
   headrooms.length?round(headrooms[0],2):null),
  metric("scale","ceilingHeightMedian",{unit:"units",
   definition:"Median headroom over standable nodes",
   algorithm:"sorted headroom, middle value",
   provenance:{kind:"method",source:"brush z planes; the standing hull needs 72"}},
   round(percentileOf(headrooms,0.5),2)),
  metric("scale","floorLevels",{unit:"units",
   definition:"Distinct floor planes a walker can stand on",
   algorithm:"distinct node z values, ascending",
   provenance:{kind:"method",source:"exact brush top planes"}},
   levels),
  metric("scale","roomMaxDiagonal",{unit:"units",
   definition:"Largest room bounding diagonal",
   algorithm:"3D diagonal of the basin bounds",
   provenance:{kind:"method",source:"this module"}},
   diagonals.length?round(diagonals[diagonals.length-1],2):null),
  metric("scale","roomMedianDiagonal",{unit:"units",
   definition:"Median room bounding diagonal",
   algorithm:"sorted per-room diagonals, middle value",
   provenance:{kind:"method",source:"this module"}},
   round(percentileOf(diagonals,0.5),2)),
  metric("scale","standableFloorAreaSqUnits",{unit:"units^2",
   definition:"Floor area where the standing hull fits",
   algorithm:"node count x "+D1_GRID+"^2",
   provenance:{kind:"method",source:"standable nodes from the topology group"}},
   area),
  metric("scale","standableFloorAreaHulls",{unit:"hulls^2",
   definition:"The same area counted in standing hull footprints (1024 units^2 each)",
   algorithm:"standable floor area / (32x32)",
   provenance:{kind:"method",source:"derived from scale.standableFloorAreaSqUnits"}},
   round(area/1024,2)),
  metric("scale","standableVolumeSqUnits",{unit:"units^3",
   definition:"Free volume over standable floor, one hull column at a time",
   algorithm:"sum of headroom x cell footprint",
   provenance:{kind:"heuristic",source:"headroom product; not a watertight volume"}},
   round(volume,1)),
  metric("scale","jumpApexHeight",{unit:"units",
   definition:"Ballistic apex of the jump impulse under sv_gravity",
   algorithm:"v^2/(2g) with v and g from the constants table",
   provenance:{kind:"derived",
    source:"D1_ENGINE_CONSTANTS sigma.jump_velocity and sigma.gravity; the impulse itself is unmeasured"}},
   jump.apexUnits),
  metric("scale","jumpHorizontalDistance",{unit:"units",
   definition:"Ground distance covered while airborne at sv_maxspeed",
   algorithm:"sv_maxspeed x 2v/g",
   provenance:{kind:"derived",
    source:"D1_ENGINE_CONSTANTS sigma.max_speed, sigma.jump_velocity and sigma.gravity"}},
   jump.horizontalUnits),
  metric("scale","stepUpMax",{unit:"units",
   definition:"Height the hull climbs without jumping (sv_stepsize)",
   algorithm:"engine constant, no derivation; the movement graph uses it",
   provenance:{kind:"engine-constant",source:"Source sv_stepsize default 18"}},
   jump.inputs.stepSize),
  metric("scale","jumpConstants",{unit:"table",
   definition:"The derivation the two jump figures come from",
   algorithm:"inputs plus formulas, so a later engine reading replaces one number",
   provenance:{kind:"derived",
    source:"goals v2 3.2 requires engine constants rather than a quoted figure"}},
   jump)
 ];
}

function visibilityGroup({model,nodes,rooms,edges,bsp,prt}){
 const samples=sampleNodes(nodes);
 const distances=[],occluders=new Map();
 for(const node of samples){
  const start=[node.x,node.y,node.z+D1_PLAYER_HULL[0].height/2];
  for(const [dx,dy,dz] of D1_SIGHT_DIRECTIONS){
   const hit=marchRay(model,start,dx,dy,dz);
   distances.push(hit.distance);
   if(hit.occluder!==null)occluders.set(hit.occluder,(occluders.get(hit.occluder)??0)+1);
  }
  for(const dz of [1,-1]){
   const hit=marchRay(model,start,0,0,dz);
   distances.push(hit.distance);
   if(hit.occluder!==null)occluders.set(hit.occluder,(occluders.get(hit.occluder)??0)+1);
  }
 }
 const sorted=sortedNumbers(distances);
 // Goals v2 asks for a landmark visibility rate without defining a landmark. This
 // round picks the tallest non-yard brush, which is the shape a player actually
 // sees from far away, and reports the choice rather than assuming a designer's
 // landmark. The rate counts ray hits on that brush, not a line to its centre:
 // the centre of a wall is inside the wall, so a centre test would always read 0.
 const landmark=[...model.solids].filter(brush=>!brush.yard)
  .sort((a,b)=>(b.bounds.max[2]-b.bounds.min[2])-(a.bounds.max[2]-a.bounds.min[2])||
   b.volume-a.volume||a.id.localeCompare(b.id,undefined,{numeric:true}))[0]??null;
 let landmarkSeen=0;
 if(landmark){
  for(const node of samples){
   const eye=[node.x,node.y,node.z+D1_PLAYER_HULL[0].height/2];
   if(seesBrush(model,eye,landmark.bounds))landmarkSeen++;
  }
 }
 const occluderRows=[...occluders.entries()]
  .sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0],undefined,{numeric:true}))
  .slice(0,8).map(([solidId,hits])=>({solidId,hits}));
 const entryCounts=[];
 for(const edge of edges.slice(0,D1_MAX_ROOMS)){
  const room=rooms.byId.get(edge.a),other=rooms.byId.get(edge.b);
  if(!room||!other)continue;
  const node=nodes[edge.firstNode??-1];
  if(!node)continue;
  const seen=new Set();
  const start=[node.x,node.y,node.z+D1_PLAYER_HULL[0].height/2];
  for(const [dx,dy,dz] of D1_SIGHT_DIRECTIONS){
   const hit=marchRay(model,start,dx,dy,dz);
   if(hit.escaped)continue;
   if(hit.occluder!==null)seen.add(hit.occluder);
  }
  entryCounts.push(seen.size);
 }
 return [
  metric("visibility","sampleNodes",{unit:"nodes",
   definition:"Deterministic sample of standable nodes every ray in this group starts from",
   algorithm:"standable nodes in id order, every ceil(n/"+D1_MAX_SAMPLES+")th",
   provenance:{kind:"method",source:"this module; the stride is not random"}},
   samples.length),
  metric("visibility","sightDistanceMean",{unit:"units",
   definition:"Mean unobstructed distance along the fixed ray set",
   algorithm:"eye at hull centre, "+D1_SIGHT_DIRECTIONS.length+" horizontal plus up and down, "+D1_RAY_STEP+"-unit marching",
   provenance:{kind:"heuristic",
    source:"ray march over "+D1_GRID+"-unit columns with exact z planes; not a BSP trace and not VVIS"}},
   round(meanOf(distances)??0,2)),
  metric("visibility","sightDistanceMedian",{unit:"units",
   definition:"Median unobstructed distance along the fixed ray set",
   algorithm:"sorted ray distances, middle value",
   provenance:{kind:"heuristic",source:"same ray set as visibility.sightDistanceMean"}},
   sorted.length?round(percentileOf(sorted,0.5),2):null),
  metric("visibility","sightDistanceMax",{unit:"units",
   definition:"Longest unobstructed sight line found",
   algorithm:"maximum ray distance, capped at "+D1_RAY_RANGE,
   provenance:{kind:"heuristic",source:"same ray set as visibility.sightDistanceMean"}},
   sorted.length?round(sorted[sorted.length-1],2):null),
  metric("visibility","occluderCount",{unit:"brushes",
   definition:"Distinct brushes that stopped at least one ray",
   algorithm:"the solid interval that owns the hit cell",
   provenance:{kind:"heuristic",source:"ray hit attribution; a merged interval is owned by the brush reaching its top"}},
   occluders.size),
  metric("visibility","occluderTop",{unit:"brushes",
   definition:"The eight brushes that stop the most rays, with hit counts",
   algorithm:"hit count per brush, descending, ties by solid id",
   provenance:{kind:"heuristic",source:"same attribution as visibility.occluderCount"}},
   occluderRows),
  metric("visibility","landmarkSightRate",{unit:"ratio",
   definition:"Share of sample points with an unobstructed line to the nearest surface point of the landmark brush",
   algorithm:"the tallest non-yard brush is the landmark; a sample counts when the line to the nearest point of its box is unobstructed",
   provenance:{kind:"heuristic",
    source:"goals v2 asks for landmark visibility without defining a landmark; this round picks the tallest brush and says so"}},
   samples.length?round(landmarkSeen/samples.length,3):null),
  metric("visibility","landmark",{unit:"brush",
   definition:"Which brush the landmark rate was measured against",
   algorithm:"tallest non-yard brush, ties by volume then solid id",
   provenance:{kind:"heuristic",source:"this module's landmark choice, reported so a reader can disagree with it"}},
   landmark?{solidId:landmark.id,height:round(landmark.bounds.max[2]-landmark.bounds.min[2],1),
    materials:landmark.materials}:null),
  metric("visibility","entrySightBrushCount",{unit:"brushes",
   definition:"Distinct brushes visible from a room pinch, averaged over pinches",
   algorithm:"rays from the first pinch node of each room pair",
   provenance:{kind:"heuristic",
    source:"the pinch node stands in for the door opening; goals v2 asks for what a player sees on entering a room"}},
   meanOf(entryCounts)),
  metric("visibility","compiledVisibility",{unit:"state",
   definition:"Whether the input carried a real VVIS result",
   algorithm:"BSP visibility lump size and dvis_t cluster count",
   provenance:{kind:"measured-bsp",source:"Source BSP lump 4"},
   /* Verified only when a real VVIS result was actually read: the lump must be
    * non-empty and its dvis_t header must cover at least one cluster. A BSP that
    * was merely compiled with vbsp carries an empty lump, and that is ABSENT
    * engine evidence, not a verified measurement. */
   verified:value=>Boolean(value)&&value.state==="PRESENT"&&
    Number.isInteger(value.visibilityLumpBytes)&&value.visibilityLumpBytes>=4&&
    Number.isInteger(value.visClusters)&&value.visClusters>0},
   bsp?{state:bsp.visibilityLumpBytes>0?"PRESENT":"ABSENT",
    visibilityLumpBytes:bsp.visibilityLumpBytes,visClusters:bsp.visibilityClusters,
    leafCount:bsp.leafCount,nodeCount:bsp.nodeCount,revision:bsp.revision}
    :{state:"ABSENT",reason:"input is a VMF; no compiled visibility exists"}),
  metric("visibility","visRegionCount",{unit:"regions",
   definition:"Visibility regions from the portal graph, computed without a compiler",
   algorithm:"connected components over .prt cluster pairs",
   provenance:{kind:"prt-file",source:".prt written by VBSP"},
   /* A parsed .prt is engine output; the region count is a pure function of it.
    * The portal count guards against a header that claims zero portals, where
    * the region count would be vacuous rather than wrong. */
   verified:value=>Boolean(value)&&Number.isInteger(value.count)&&
    value.count>0&&Number.isInteger(value.portalRows)&&value.portalRows>0},
   prt?{count:prt.visRegionCount,portalRows:prt.portalRows,
    clustersWithPortals:prt.clustersWithPortals}
    :{state:"ABSENT",reason:"no .prt was supplied; a VMF cannot yield a portal graph"}),
  metric("visibility","maxPortalCount",{unit:"portals",
   definition:"Most portals touching one visibility cluster",
   algorithm:"portal count per cluster from the .prt",
   provenance:{kind:"prt-file",source:".prt written by VBSP"},
   verified:value=>Boolean(value)&&Number.isInteger(value.maxPortalCount)&&
    value.maxPortalCount>0},
   prt?{maxPortalCount:prt.maxPortalCount,maxPortalCluster:prt.maxPortalCluster}
    :{state:"ABSENT",reason:"no .prt was supplied"}),
  metric("visibility","portalFile",{unit:"state",
   definition:"Header facts of the supplied .prt",
   algorithm:"PRT1/PRT2 header plus portal rows",
   provenance:{kind:"prt-file",source:".prt written by VBSP"},
   verified:value=>Boolean(value)&&typeof value.format==="string"&&
    Number.isInteger(value.portalRows)&&value.portalRows>0},
   prt??{state:"ABSENT",reason:"no .prt was supplied"})
 ];
}
/* --------------------------------------------------------- flow and pacing */

/** Distances this round chooses for the guide cues and the pacing bins. Each is
 * repeated in the definition of the metric that uses it, because none is a value
 * the input fixes. */
const D1_CUE_RADIUS=256,D1_VISTA=512,D1_PACE_BIN=256;

/** The map's main route: the shortest walk from the spawn node to the node
 * farthest along it, over the directed movement graph with Euclidean step
 * weights. Ties break on node id, so the route is the same on every run. */
function walkRoute(nodes,network,startId){
 if(startId==null)return null;
 const outgoing=nodes.map(()=>[]);
 for(const edge of network)outgoing[edge.from].push(edge);
 const distance=new Float64Array(nodes.length).fill(Infinity);
 const previous=new Int32Array(nodes.length).fill(-1);
 const settled=new Uint8Array(nodes.length);
 const heap=[];
 const push=row=>{
  heap.push(row);
  for(let at=heap.length-1;at>0;){
   const parent=(at-1)>>1;
   if(heap[parent][0]<=heap[at][0])break;
   [heap[parent],heap[at]]=[heap[at],heap[parent]];at=parent;
  }
 };
 const pop=()=>{
  const top=heap[0],last=heap.pop();
  if(heap.length){
   heap[0]=last;
   for(let at=0;;){
    const left=at*2+1,right=left+1;
    let next=at;
    if(left<heap.length&&heap[left][0]<heap[next][0])next=left;
    if(right<heap.length&&heap[right][0]<heap[next][0])next=right;
    if(next===at)break;
    [heap[at],heap[next]]=[heap[next],heap[at]];at=next;
   }
  }
  return top;
 };
 distance[startId]=0;push([0,startId]);
 while(heap.length){
  const [cost,id]=pop();
  if(settled[id])continue;
  settled[id]=1;
  for(const edge of outgoing[id]){
   const candidate=cost+Math.hypot(D1_GRID,edge.rise);
   if(candidate<distance[edge.to]-EPS){
    distance[edge.to]=candidate;previous[edge.to]=id;push([candidate,edge.to]);
   }
  }
 }
 let end=startId;
 for(let index=0;index<nodes.length;index++)
  if(distance[index]<Infinity&&(distance[index]>distance[end]||
   (distance[index]===distance[end]&&index<end)))end=index;
 const path=[];
 for(let cursor=end;cursor>=0;cursor=previous[cursor])path.push(cursor);
 return {path:path.reverse(),outgoing};
}

/** Count, mean and minimum of the gaps between sorted along-route offsets. */
const spacingOf=offsets=>{
 const gaps=offsets.slice(1).map((value,index)=>round(value-offsets[index],1));
 let min=null;
 for(const gap of gaps)if(min===null||gap<min)min=gap;
 return {count:offsets.length,mean:meanOf(gaps),min};
};

/** A drop is one way, so walking back is a search over the directed graph and
 * not over the undirected adjacency the room segmentation uses. */
function canReturn(outgoing,from,to){
 const seen=new Uint8Array(outgoing.length),stack=[from];
 seen[from]=1;
 while(stack.length){
  const current=stack.pop();
  if(current===to)return true;
  for(const edge of outgoing[current])
   if(!seen[edge.to]){seen[edge.to]=1;stack.push(edge.to);}
 }
 return false;
}

/** Forks along the route, counted where the route enters a room that it does not
 * fully use: a room whose connection count is larger than the number of its
 * neighbours the route actually walks through offers an exit the player can take
 * instead. Node-level forking cannot answer this at an 8-unit grid — an open room
 * gives every route node perpendicular neighbours, so "has an off-route
 * neighbour" marks the whole route and "a branch that never returns" is the whole
 * room. Doorway cells (label -1) carry no room, so the sequence is collapsed to
 * room entries first. */
function roomDecisionOffsets(routeNodes,offsets,labels,rooms){
 const sequence=[];
 for(let index=0;index<routeNodes.length;index++){
  const label=labels[routeNodes[index]];
  if(label<0)continue;
  if(sequence.length&&sequence[sequence.length-1].label===label)continue;
  sequence.push({label,index});
 }
 const decisions=[];
 for(let position=0;position<sequence.length;position++){
  const room=rooms.byId.get(sequence[position].label);
  if(!room)continue;
  const used=new Set();
  const before=sequence[position-1],after=sequence[position+1];
  if(before&&before.label!==room.id)used.add(before.label);
  if(after&&after.label!==room.id)used.add(after.label);
  if(room.degree>used.size)decisions.push(offsets[sequence[position].index]);
 }
 return decisions;
}

/** Along-route distance to each route node. A step costs its true 3D length, so a
 * route that changes floor level is longer than its node count times the grid. */
function routeOffsets(nodes,routeNodes){
 const offsets=[0];
 for(let index=1;index<routeNodes.length;index++){
  const from=nodes[routeNodes[index-1]],to=nodes[routeNodes[index]];
  offsets.push(offsets[index-1]+Math.hypot(D1_GRID,to.z-from.z));
 }
 return offsets;
}

function flowGroup({model,nodes,route,entities,labels,rooms}){
 const routeNodes=route?route.path:[];
 const offsets=routeOffsets(nodes,routeNodes);
 // Rounded once, here: pathLengthUnits, pathLengthSeconds and the cue densities
 // all divide this same number, so the stated algorithm is what the code does.
 const length=round(offsets[offsets.length-1],1);
 const decisions=roomDecisionOffsets(routeNodes,offsets,labels,rooms);
 // A map without info_player_start has no route: report the absence rather than
 // a zero, which would read as a measured corridor of no length and no forks.
 const routed=route!==null;
 const spacing=rows=>routed?spacingOf(rows):{count:null,mean:null,min:null};
 let oneWay=0;
 for(let index=1;index<routeNodes.length;index++)
  if(!route.outgoing[routeNodes[index]].some(edge=>edge.to===routeNodes[index-1]))oneWay++;
 const speed=D1_ENGINE_CONSTANTS.find(row=>row.id==="sigma.max_speed").value;
 const lights=[];
 for(const entity of entities??[]){
  if(!/^light(_spot|_environment)?$/.test(entity.classname??""))continue;
  const origin=typeof entity.origin==="string"
   ?entity.origin.trim().split(/\s+/).map(Number):[];
  if(origin.length===3&&origin.every(Number.isFinite))lights.push(origin);
 }
 const nearLights=lights.filter(origin=>routeNodes.some(id=>
  Math.hypot(nodes[id].x-origin[0],nodes[id].y-origin[1],nodes[id].z-origin[2])<=
   D1_CUE_RADIUS)).length;
 const materialOf=id=>[...model.solids[nodes[id].floorBrush].materials].sort().join("|");
 let materialChanges=0,vistas=0;
 for(let index=1;index<routeNodes.length;index++)
  if(materialOf(routeNodes[index])!==materialOf(routeNodes[index-1]))materialChanges++;
 // A vista is a route sample whose forward sight line ends on a surface far
 // enough away: the far wall is the visual destination of that stretch.
 const eye=D1_PLAYER_HULL[0].height/2;
 for(let index=0;index+1<routeNodes.length;index+=4){
  const node=nodes[routeNodes[index]],next=nodes[routeNodes[index+1]];
  const hit=marchRay(model,[node.x,node.y,node.z+eye],next.x-node.x,next.y-node.y,0);
  if(!hit.escaped&&hit.distance>=D1_VISTA)vistas++;
 }
 const perKilo=count=>length>0?round(count/(length/1000),3):null;
 return [
  metric("flow","pathLengthUnits",{unit:"units",
   definition:"Length of the main route: the shortest walk from info_player_start to the node farthest along it",
   algorithm:"Dijkstra over the movement graph with Euclidean step weights, ties to the lower node id",
   provenance:{kind:"method",source:"the movement graph of this module; not a played route"}},
   routed?round(length,1):null),
  metric("flow","pathLengthSeconds",{unit:"seconds",
   definition:"The same route at sv_maxspeed, the engine default walk speed",
   algorithm:"flow.pathLengthUnits / "+speed+" units per second",
   provenance:{kind:"derived",
    source:"sigma.max_speed from D1_ENGINE_CONSTANTS, itself unverified in this repo"}},
   routed?round(length/speed,3):null),
  metric("flow","decisionSpacing",{unit:"units",
   definition:"Decision points on the route and the distance between them: a room the route enters that has more connections than the route uses, so it offers an exit the route does not take",
   algorithm:"collapse the route to room entries, count each room's used neighbours (the rooms before and after it), then count, mean and minimum of the gaps between entries whose full connection count is larger",
   provenance:{kind:"heuristic",
    source:"a room with an unused exit is where a choice exists; no engine run and no player"}},
   spacing(decisions)),
  metric("flow","oneWaySegments",{unit:"segments",
   definition:"Route steps that cannot be walked back: the drop is allowed, the step up is over sv_stepsize",
   algorithm:"per route step, whether the reverse edge exists in the directed movement graph",
   provenance:{kind:"method",source:"step rule from D1_ENGINE_CONSTANTS sigma.step_size"}},
   routed?oneWay:null),
  metric("flow","oneWaySegmentRate",{unit:"ratio",
   definition:"Share of route steps that cannot be walked back",
   algorithm:"flow.oneWaySegments / (route nodes - 1)",
   provenance:{kind:"derived",source:"derived from flow.oneWaySegments"}},
   routeNodes.length>1?round(oneWay/(routeNodes.length-1),3):null),
  metric("flow","returnPathExists",{unit:"boolean",
   definition:"Whether the far end of the route can walk back to the spawn without climbing more than sv_stepsize",
   algorithm:"breadth-first search over the directed movement graph from the route end",
   provenance:{kind:"method",source:"directed movement graph; a drop is one way"}},
   route?canReturn(route.outgoing,routeNodes[routeNodes.length-1],routeNodes[0]):null),
  metric("flow","guideCueDensity",{unit:"cues per 1000 units",
   definition:"Guide cues per 1000 route units: light entities within "+D1_CUE_RADIUS+
    " units of the route, floor-material changes along it, and samples whose forward sight line runs at least "+
    D1_VISTA+" units before it ends on a surface",
   algorithm:"light entities from the input's entity list; the material signature of each floor brush; a ray "+
    "marched in "+D1_RAY_STEP+"-unit steps from every fourth route node",
   provenance:{kind:"heuristic",
    source:"goals v2 names light, material contrast and sight terminuses; the radius and the vista length are this module's convention"}},
   {lights:perKilo(nearLights),materialChanges:perKilo(materialChanges),vistas:perKilo(vistas)})
 ];
}

/** Encounter, reward and rest markers along the route, binned into an intensity
 * curve. The fixtures author no gameplay entity, so the markers are geometric:
 * a door into another room, a door into a dead end, and a roomy stretch. */
function pacingGroup({nodes,labels,rooms,route}){
 const routeNodes=route?route.path:[];
 const offsets=routeOffsets(nodes,routeNodes);
 // Same rounding as flow.pathLengthUnits, so the bin count and the reported
 // route length cannot disagree at a bin boundary.
 const length=round(offsets[offsets.length-1],1);
 const encounters=[],rewards=[],rests=[];
 // The route's first room is where the player already stands, so entering it is
 // not a beat; marking it would put a marker at offset 0 on every map and bend
 // the curve's shape. A later return to the spawn room still counts.
 const spawnRoom=routeNodes.length?labels[routeNodes[0]]:-1;
 let lastRoom=null,roomy=false,firstRoom=true;
 for(let index=0;index<routeNodes.length;index++){
  const node=nodes[routeNodes[index]],label=labels[routeNodes[index]];
  if(label>=0&&label!==lastRoom){
   const spawnEntry=firstRoom&&label===spawnRoom;
   firstRoom=false;
   lastRoom=label;
   if(!spawnEntry){
    encounters.push(offsets[index]);
    const room=rooms.byId.get(label);
    if(room&&room.degree===1)rewards.push(offsets[index]);
   }
  }
  const wide=node.width>=D1_PLAYER_HULL[0].width*3&&
   node.headroom>=D1_PLAYER_HULL[0].height*2;
  if(wide&&!roomy)rests.push(offsets[index]);
  roomy=wide;
 }
 const weights={encounter:3,reward:2,rest:1};
 const bins=Math.max(1,Math.ceil(length/D1_PACE_BIN));
 const intensity=new Array(bins).fill(0);
 const mark=(offset,weight)=>{
  intensity[Math.min(bins-1,Math.max(0,Math.floor(offset/D1_PACE_BIN)))]+=weight;
 };
 for(const offset of encounters)mark(offset,weights.encounter);
 for(const offset of rewards)mark(offset,weights.reward);
 for(const offset of rests)mark(offset,weights.rest);
 const peak=Math.max(...intensity);
 const curve=intensity.map(value=>peak>0?round(value/peak,3):0);
 // Without a route there is no beat to place: every pacing figure is absent,
 // not a curve of zeroes that would read as a measured flat map.
 const routed=route!==null;
 const spacing=rows=>routed?spacingOf(rows):{count:null,mean:null,min:null};
 return [
  metric("pacing","binUnits",{unit:"units",
   definition:"Fixed spacing the route is binned at for the intensity curve",
   algorithm:"module constant D1_PACE_BIN; one second of walking at sv_maxspeed is 320 units, so a bin is under a second",
   provenance:{kind:"convention",source:"this module; a shorter bin would read as noise"}},
   D1_PACE_BIN),
  metric("pacing","encounterSpacing",{unit:"units",
   definition:"Interval between room entries along the route, the point where an encounter would be authored",
   algorithm:"along-route offset of every change of room label after the room the route starts in, then count, mean and minimum of the gaps",
   provenance:{kind:"heuristic",
    source:"no encounter entity exists in the fixtures; a room entry is a chokepoint, not a staged fight"}},
   spacing(encounters)),
  metric("pacing","rewardSpacing",{unit:"units",
   definition:"Interval between entries into a dead-end room, where a reward would be authored",
   algorithm:"room entries whose room has exactly one connection, then count, mean and minimum of the gaps",
   provenance:{kind:"heuristic",source:"a dead end is a place a reward is put, not a reward"}},
   spacing(rewards)),
  metric("pacing","restSpacing",{unit:"units",
   definition:"Interval between roomy stretches: route nodes at least three hull widths wide and two hull heights tall",
   algorithm:"contiguous runs of roomy nodes along the route, counted at their first node",
   provenance:{kind:"heuristic",source:"clearance stands in for a place to stop; no rest trigger exists in the fixtures"}},
   spacing(rests)),
  metric("pacing","intensityCurve",{unit:"ratio",
   definition:"Encounter, reward and rest markers summed per bin, divided by the busiest bin",
   algorithm:"marker weights encounter "+weights.encounter+", reward "+weights.reward+", rest "+weights.rest+
    "; one value per "+D1_PACE_BIN+" route units",
   provenance:{kind:"heuristic",
    source:"the marker set and the weights are this module's choice; the curve is comparable with itself, not with a reference shape"}},
   routed?curve:null),
  metric("pacing","intensityMean",{unit:"ratio",
   definition:"Mean of the normalised intensity curve: how evenly the beats are spread, not how many there are",
   algorithm:"mean of pacing.intensityCurve",
   provenance:{kind:"derived",source:"derived from pacing.intensityCurve"}},
   routed?meanOf(curve):null)
 ];
}


/* -------------------------------------------------------------------- style */

/** Two-end bandwidth for the material repetition index. Goals v2 section 3.2
 * says both ends are wrong: a map papered with one texture reads cheap, a map
 * where nearly every surface is unique reads noisy. The index is the Herfindahl
 * concentration of authored interior surface area over material, so one
 * material reads 1.0 and n equally used materials read 1/n. Measured on the
 * fixtures: residential-living 0.336 (three materials, balanced) and the villa
 * 0.195 (ten materials, the low end), which is why the low end sits at 0.25
 * rather than at zero. */
export const D1_REPETITION_LOW=0.25;
export const D1_REPETITION_HIGH=0.60;
/** Two brushes are one module when their material set, shape and bounds agree
 * to this many units. 8 is the module's horizontal sampling step, so a module
 * that reads as identical to the extractor is also identical at its resolution. */
export const D1_MODULE_ROUND=8;

const repetitionBand=index=>index>D1_REPETITION_HIGH?"HIGH"
 :index<D1_REPETITION_LOW?"LOW":"BALANCED";

/** A surface the interior style is actually judged on. A skybox and a yard are
 * excluded for the same reason solidBrushesOf drops them: one is a backdrop and
 * the other is outside the building. */
const isInteriorMaterial=material=>
 !material.startsWith("TOOLS/")&&!material.includes("FLATGRASS");

const styleNumber="[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?";
const stylePlanePattern=new RegExp("^\\s*\\(\\s*("+styleNumber+")\\s+("+styleNumber+")"+
 "\\s+("+styleNumber+")\\s*\\)\\s*\\(\\s*("+styleNumber+")\\s+("+styleNumber+")"+
 "\\s+("+styleNumber+")\\s*\\)\\s*\\(\\s*("+styleNumber+")\\s+("+styleNumber+")"+
 "\\s+("+styleNumber+")\\s*\\)\\s*$");
const styleAxisPattern=new RegExp("^\\s*\\[\\s*("+styleNumber+")\\s+("+styleNumber+")"+
 "\\s+("+styleNumber+")\\s+("+styleNumber+")\\s*\\]\\s*("+styleNumber+")\\s*$");

/** Unit normal of a Source three-point side, or null when the plane text is not
 * three points. The winding decides the sign, which this module does not need. */
function sideNormal(text){
 const match=stylePlanePattern.exec(text??"");
 if(!match)return null;
 const values=match.slice(1).map(Number);
 if(values.length!==9||values.some(value=>!Number.isFinite(value)))return null;
 const [a,b,c]=[values.slice(0,3),values.slice(3,6),values.slice(6,9)];
 const u=[b[0]-a[0],b[1]-a[1],b[2]-a[2]],v=[c[0]-a[0],c[1]-a[1],c[2]-a[2]];
 const raw=[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
 const length=Math.hypot(...raw);
 return length<EPS?null:raw.map(value=>value/length);
}

/** One row per world side: its material, the area it contributes and the texel
 * density its uaxis states.
 *
 * Area comes from a box projection through the brush bounds, which is exact for
 * a brush whose planes are all axis-aligned — that is every residential brush
 * and 91 of the villa's 93. A brush that also carries an oblique side is clipped
 * smaller than its bounds, so projecting it would over-state its other sides;
 * those brushes are clipped exactly instead, one inspectConvexBrush each. Only
 * the brushes that need it are clipped: doing that for every brush would cost
 * ~380 ms on the villa, while the two that actually need it cost ~8 ms. */
function styleSurface(parsed,brushById,bytes){
 const solids=[];
 for(const node of parsed.nodes){
  if(node.kind!=="block"||node.name!=="world")continue;
  for(const solid of node.children){
   if(solid.kind!=="block"||solid.name!=="solid")continue;
   const identity=solid.children.find(child=>child.kind==="pair"&&child.key==="id");
   const brush=identity?brushById.get(identity.value):null;
   const dims=brush?[0,1,2].map(axis=>brush.bounds.max[axis]-brush.bounds.min[axis]):null;
   const rows=[];
   let sideIndex=0;
   for(const side of solid.children){
    if(side.kind!=="block"||side.name!=="side")continue;
    /* faceAreas from the clipper is one entry per side in this same order, so a
     * side that is skipped below must still consume its index. */
    const index=sideIndex++;
    const pairOf=key=>{
     const pair=side.children.find(child=>child.kind==="pair"&&child.key===key);
     return pair?pair.value:null;
    };
    /* Source material names are case-insensitive, and solidBrushesOf already
     * upper-cases them for the same TOOLS//FLATGRASS exclusion. Comparing the
     * raw text here would let a lower-case skybox or yard slip into the
     * interior area and into the name bands. */
    const materialText=pairOf("material");
    if(materialText===null)continue;
    const material=materialText.toUpperCase();
    const normal=sideNormal(pairOf("plane"));
    let area=null,axisAligned=false,oblique=false,dominant=-1;
    if(normal&&dims){
     const magnitudes=normal.map(Math.abs);
     dominant=magnitudes.indexOf(Math.max(...magnitudes));
     axisAligned=Math.abs(magnitudes[dominant]-1)<=0.001;
     if(axisAligned)area=dims[(dominant+1)%3]*dims[(dominant+2)%3];
     else oblique=true;
    }
    const axis=styleAxisPattern.exec(pairOf("uaxis")??"");
    const scale=axis?Number(axis[5]):null;
    const texelsPerUnit=Number.isFinite(scale)&&scale>0?1/scale:null;
    rows.push({material,area,oblique,texelsPerUnit,
     solidId:identity?identity.value:null,sideIndex:index});
   }
   solids.push(rows);
  }
 }
 const sides=solids.flat();
 /* Only a brush with an oblique side can be mis-described by its bounds, so only
  * those are clipped. A brush the clipper rejects keeps its projection and is
  * reported through `clippedBrushes`; only a VmfError means "this brush cannot
  * be clipped", so any other fault must propagate rather than be swallowed. */
 const needsClip=new Set(sides.filter(side=>side.oblique)
  .map(side=>side.solidId).filter(id=>id!==null));
 let clippedBrushes=0;
 for(const id of needsClip){
  let faceAreas=null;
  try{
   faceAreas=inspectConvexBrush(bytes,{solidId:id}).faceAreas;
  }catch(error){
   if(!(error instanceof VmfError))throw error;
   continue;
  }
  clippedBrushes++;
  for(const side of sides){
   if(side.solidId!==id)continue;
   const exact=faceAreas[side.sideIndex];
   if(!Number.isFinite(exact))continue;
   side.area=exact;
  }
 }
 return {sides,clippedBrushes};
}

/** The style group. Colour is where this module has to be careful: a VMF and a
 * decompiled BSP carry material *names*, never texels, so a palette, a hue
 * distribution, a saturation distribution and a value contrast cannot be
 * measured from the tracked fixtures at all — no .vmt or .vtf exists in this
 * repository. Those four rows therefore read ABSENT with the reason stated,
 * never 0, and the only genuine colour in the input is the authored light
 * colour, which is measured. */
function styleGroup({parsed,nodes,scene,kind,analysedBytes,rawBytes}){
 const brushById=new Map(scene.brushes.map(brush=>[brush.id,brush]));
 const {sides,clippedBrushes}=styleSurface(parsed,brushById,Buffer.from(analysedBytes));
 const areaByMaterial=new Map(),sidesByMaterial=new Map();
 let interiorArea=0,excludedArea=0,obliqueSides=0,measuredSides=0,unresolvedSides=0;
 for(const side of sides){
  if(side.area===null){
   /* Left out of every area figure. A side is in exactly one of the two
    * counters: `unresolvedSides` counts what could not be resolved at all, and
    * `obliqueSides` counts what the exact clipper did resolve, so adding them
    * never double-counts one surface. */
   unresolvedSides++;
   continue;
  }
  if(side.oblique)obliqueSides++;
  if(!isInteriorMaterial(side.material)){excludedArea+=side.area;continue;}
  measuredSides++;
  interiorArea+=side.area;
  areaByMaterial.set(side.material,(areaByMaterial.get(side.material)??0)+side.area);
  sidesByMaterial.set(side.material,(sidesByMaterial.get(side.material)??0)+1);
 }
 const shares=[...areaByMaterial.entries()]
  .map(([material,area])=>({material,areaSqUnits:round(area,1),
   share:interiorArea>0?round(area/interiorArea,4):0,sides:sidesByMaterial.get(material)}))
  .sort((left,right)=>right.areaSqUnits-left.areaSqUnits||
   (left.material<right.material?-1:left.material>right.material?1:0));
 const index=interiorArea>0
  ?round(shares.reduce((total,row)=>total+row.share**2,0),4):0;
 const densities=sides.map(side=>side.texelsPerUnit).filter(value=>value!==null);
 const sortedDensities=sortedNumbers(densities.map(value=>round(value,4)));
 const lights=[];
 for(const node of parsed.nodes){
  if(node.kind!=="block"||node.name!=="entity")continue;
  const values=Object.fromEntries(node.children.filter(child=>child.kind==="pair")
   .map(pair=>[pair.key,pair.value]));
  if(!/^light(_spot|_environment)?$/.test(values.classname??""))continue;
  const channels=String(values._light??"").trim().split(/\s+/).map(Number);
  if(channels.length<3||!channels.slice(0,3).every(Number.isFinite)){lights.push({color:null});continue;}
  const rgb=channels.slice(0,3).map(value=>Math.max(0,Math.min(255,Math.round(value))));
  const peak=Math.max(...rgb);
  lights.push({color:rgb.join(" "),chroma:peak>0?(peak-Math.min(...rgb))/peak:0,
   intensity:Number.isFinite(channels[3])?channels[3]:null});
 }
 const colored=lights.filter(row=>row.color!==null);
 const colors=[...new Set(colored.map(row=>row.color))].sort();
 const intensities=colored.map(row=>row.intensity)
  .filter(value=>value!==null&&Number.isFinite(value));
 const props=scene.entities.filter(entity=>String(entity.classname??"").startsWith("prop_"));
 const floorArea=nodes.length*D1_GRID*D1_GRID;
 const modules=new Map();
 for(const brush of scene.brushes){
  const dims=[0,1,2].map(axis=>Math.round((brush.bounds.max[axis]-brush.bounds.min[axis])/
   D1_MODULE_ROUND)*D1_MODULE_ROUND);
  const key=[...brush.materials].sort().join("|")+"#"+dims.join(",")+"#"+brush.shape;
  modules.set(key,(modules.get(key)??0)+1);
 }
 const reused=[...modules.values()].filter(count=>count>1);
 const faceCounts=scene.brushes.map(brush=>brush.faces);
 const faceHistogram=new Map();
 for(const faces of faceCounts)faceHistogram.set(faces,(faceHistogram.get(faces)??0)+1);
 const bands=new Map();
 for(const row of shares){
  const band=/^WOOD/.test(row.material)?"wood"
   :/^PLASTER/.test(row.material)?"plaster"
   :/^CONCRETE/.test(row.material)?"concrete"
   :/^GLASS/.test(row.material)?"glass"
   :/^TILE/.test(row.material)?"tile"
   :/^PROPS\/CARPET/.test(row.material)?"carpet"
   :/^METAL/.test(row.material)?"metal":"other";
  bands.set(band,round((bands.get(band)??0)+row.share,4));
 }
 return [
  metric("style","materialAreaShare",{unit:"ratio",
   definition:"Share of authored interior surface area carried by each material",
   algorithm:"every world side projected through its brush bounds, grouped by material, "+
    "TOOLS/ and FLATGRASS dropped, sorted by area then material name; a brush that also "+
    "carries an oblique side is clipped exactly instead, and a side nothing can resolve "+
    "is counted in the repetition row rather than left out silently",
   provenance:{kind:"method",
    source:"material names on the analysed world sides; a decompiled BSP keeps them verbatim"},
   verified:value=>Boolean(value)&&Array.isArray(value)&&value.length>0&&
    Number.isFinite(value[0].share)},
   shares.length?shares.map(row=>({material:row.material,share:row.share})):{
    state:"ABSENT",reason:"no world side carries an interior material name"}),
  metric("style","materialCount",{unit:"materials",
   definition:"Distinct interior materials on world sides",
   algorithm:"distinct material names after the TOOLS/ and FLATGRASS exclusion",
   provenance:{kind:"method",source:"same pass as style.materialAreaShare"}},
   shares.length),
  metric("style","materialRepetition",{unit:"index",
   definition:"Herfindahl concentration of interior surface area over material: "+
    "1.0 is one material everywhere, 1/n is n materials used equally",
   algorithm:"sum of squared area shares; band is LOW below "+D1_REPETITION_LOW+
    ", HIGH above "+D1_REPETITION_HIGH+", BALANCED in between",
   /* Both ends are design faults, so the value carries the band rather than a
    * single "more is worse" direction: a reader needs to know which end it is. */
   provenance:{kind:"method",
    source:"the two-end bandwidth is this module's choice; the index itself is the standard concentration measure"}},
   interiorArea>0?{index,band:repetitionBand(index),
    thresholds:{low:D1_REPETITION_LOW,high:D1_REPETITION_HIGH},
    materials:shares.length,areaSqUnits:round(interiorArea,1),
    excludedAreaSqUnits:round(excludedArea,1),sides:measuredSides,
    obliqueSides,unresolvedSides,clippedBrushes}:{
    state:"ABSENT",reason:"no interior surface area to concentrate"}),
  metric("style","texelDensity",{unit:"texels/unit",
   definition:"Texels per world unit along each side's u axis, which is what makes two surfaces feel the same scale",
   algorithm:"1 / uaxis scale on every world side; median, min and max over the sides that parsed",
   provenance:{kind:"method",
    source:"uaxis text on each side; the same field src/source-side-uv-provenance-r224.mjs reads"}},
   densities.length?{median:round(percentileOf(sortedDensities,0.5),4),
    min:round(sortedDensities[0],4),max:round(sortedDensities[sortedDensities.length-1],4),
    sides:densities.length,unparsed:sides.length-densities.length}:{
    state:"ABSENT",reason:"no side states a usable uaxis scale"}),
  metric("style","texturePixelEvidence",{unit:"state",
   definition:"Whether real texture pixel sizes were read, which is the only way a texel budget can name a repeat size",
   algorithm:"Source BSP texdata lump (2) rows: string-table id, width, height",
   provenance:{kind:"measured-bsp",source:"Source BSP lumps 2, 43 and 44"},
   verified:value=>Boolean(value)&&value.state==="PRESENT"&&
    Number.isInteger(value.textures)&&value.textures>0},
   styleTexdata(kind,rawBytes)),
  metric("style","paletteHistogram",{unit:"state",
   definition:"Dominant colours by surface area, as a histogram of texel colours",
   algorithm:"decode every .vmt/.vtf a material names and bin the texels",
   provenance:{kind:"method",
    source:"requires .vmt and .vtf files; none is tracked in this repository"}},
   {state:"ABSENT",
    reason:"the fixtures carry material names only: no .vmt or .vtf is present, so no texel exists to bin"}),
  metric("style","hueDistribution",{unit:"state",
   definition:"Share of surface area per hue band, read from the textures",
   algorithm:"mean texel hue per material, weighted by surface area",
   provenance:{kind:"method",source:"requires .vmt and .vtf files"}},
   {state:"ABSENT",reason:"no texture is present to read a hue from; a material name is not a colour"}),
  metric("style","saturationDistribution",{unit:"state",
   definition:"Spread of texel saturation across the interior surface",
   algorithm:"mean texel saturation per material, weighted by surface area",
   provenance:{kind:"method",source:"requires .vmt and .vtf files"}},
   {state:"ABSENT",reason:"no texture is present to read a saturation from"}),
  metric("style","valueContrast",{unit:"state",
   definition:"Lightness spread over the interior, overall and inside the focal room",
   algorithm:"texel value per material, weighted by area, split by room",
   provenance:{kind:"method",source:"requires .vmt and .vtf files"}},
   {state:"ABSENT",reason:"no texture is present to read a lightness from"}),
  metric("style","lightColorSpread",{unit:"rgb",
   definition:"The authored light colours themselves: the only colour the input really states",
   algorithm:"_light R G B intensity on every light, light_spot and light_environment entity",
   provenance:{kind:"method",
    source:"_light pairs on the analysed entities; authored, not measured from a fixture"}},
   colored.length?{lights:lights.length,withColor:colored.length,
    distinctColors:colors.length,colors,
    meanChroma:round(meanOf(colored.map(row=>row.chroma))??0,4),
    intensityMedian:intensities.length?round(percentileOf(sortedNumbers(intensities),0.5),1):null}:{
    state:"ABSENT",reason:"no light entity states a _light colour"}),
  metric("style","propCount",{unit:"props",
   definition:"Prop entities in the map",
   algorithm:"entities whose classname starts with prop_",
   provenance:{kind:"method",source:"classname on every entity of the analysed VMF"}},
   props.length),
  metric("style","propDensity",{unit:"props/1000 units^2",
   definition:"Props per 1000 square units of standable floor",
   algorithm:"prop entity count / (standable floor area / 1000), area from the topology node count x "+
    D1_GRID+"^2",
   provenance:{kind:"derived",source:"derived from style.propCount and scale.standableFloorAreaSqUnits"}},
   floorArea>0?round(props.length/(floorArea/1000),4):null),
  metric("style","moduleReuseRate",{unit:"ratio",
   definition:"Share of world brushes that belong to a module signature used by more than one brush: "+
    "material set, shape and size",
   algorithm:"key = sorted materials + bounds rounded to "+D1_MODULE_ROUND+" + shape; "+
    "brushes in a signature with a count above 1 / all world brushes, so a pair of identical "+
    "brushes both count",
   provenance:{kind:"heuristic",
    source:"this module's module key; two brushes with the same key can still be placed differently, so it measures repetition, not stamping"}},
   scene.brushes.length?round(reused.reduce((total,count)=>total+count,0)/
    scene.brushes.length,4):null),
  metric("style","silhouetteComplexity",{unit:"faces/brush",
   definition:"How much silhouette a brush carries: its face count",
   algorithm:"mean and median face count over world brushes, with the face-count histogram",
   /* Fill ratio (volume over the bounding box) was the other candidate and was
    * dropped: it reads 0.99 on the villa, so it separates nothing. */
   provenance:{kind:"method",source:"face counts from the same brush inspection the scale group uses"}},
   faceCounts.length?{meanFacesPerBrush:round(meanOf(faceCounts)??0,3),
    medianFacesPerBrush:round(percentileOf(sortedNumbers(faceCounts),0.5),3),
    histogram:[...faceHistogram.entries()].sort((left,right)=>left[0]-right[0])
     .map(([faces,count])=>({faces,count}))}:null),
  metric("style","materialNameHue",{unit:"ratio",
   definition:"Share of interior area per material-name family: a name-derived stand-in, not a measured hue",
   algorithm:"WOOD/PLASTER/CONCRETE/GLASS/TILE/CARPET/METAL keyword on the material name, weighted by area share",
   provenance:{kind:"heuristic",
    source:"the name is authored text, not texels; use it to compare two revisions of one map, never as a palette"}},
   shares.length?[...bands.entries()].map(([band,share])=>({band,share}))
    .sort((left,right)=>right.share-left.share||(left.band<right.band?-1:1)):{
    state:"ABSENT",reason:"no interior material name to classify"})
 ];
}

/** Texture pixel sizes, read straight from a compiled BSP. The decompiler drops
 * them because a VMF side has no field for them, so a style row that wants the
 * repeat size has to read the lumps itself. A VMF cannot answer this at all. */
function styleTexdata(kind,rawBytes){
 if(kind!=="bsp"||!rawBytes)return {state:"ABSENT",
  reason:"input is a VMF; only a compiled .bsp carries texdata pixel sizes"};
 const {lumps}=readBspLumpDirectory(rawBytes);
 const view=Buffer.from(rawBytes.buffer,rawBytes.byteOffset,rawBytes.byteLength);
 const texdata=lumps[BSP_LUMP.TEXDATA],dataLump=lumps[BSP_LUMP.TEXDATA_STRING_DATA];
 const tableLump=lumps[BSP_LUMP.TEXDATA_STRING_TABLE];
 if(!texdata.length)return {state:"ABSENT",reason:"the BSP carries no texdata lump"};
 const names=[];
 if(dataLump.length&&tableLump.length){
  const data=view.subarray(dataLump.offset,dataLump.offset+dataLump.length);
  for(let index=0;index<Math.floor(tableLump.length/4);index++){
   const offset=view.readInt32LE(tableLump.offset+index*4);
   if(offset<0||offset>=data.length){names.push(null);continue;}
   let end=offset;
   while(end<data.length&&data[end]!==0)end++;
   names.push(data.toString("utf8",offset,end));
  }
 }
 const sizes=new Map();
 let named=0;
 for(let row=0;row<Math.floor(texdata.length/32);row++){
  const offset=texdata.offset+row*32;
  const width=view.readInt32LE(offset+16),height=view.readInt32LE(offset+20);
  const id=view.readInt32LE(offset+12);
  if(names[id])named++;
  if(!(width>0&&height>0))continue;
  const key=width+"x"+height;
  sizes.set(key,{width,height,count:(sizes.get(key)?.count??0)+1});
 }
 return {state:"PRESENT",textures:Math.floor(texdata.length/32),namedTextures:named,
  sizes:[...sizes.values()].sort((left,right)=>left.width-right.width||left.height-right.height)};
}

/* ------------------------------------------------------ reference distance */

/** Both pacing curves are read at the same number of positions along the route,
 * so a three-bin map and a four-bin map are compared as shapes rather than as
 * arrays that cannot be subtracted from each other. */
export const D1_REFERENCE_BINS=16;

/** Groups a reference distance is reported per, in packet order. */
export const D1_REFERENCE_GROUPS=Object.freeze(["topology","scale","visibility",
 "flow","pacing","style"]);

const REFERENCE_PROVENANCE={kind:"derived",
 source:"two packets from this module, compared channel by channel; the channel set "+
  "and the equal weights are this module's convention, not a finding"};

const referenceRow=(packet,group,id)=>{
 const row=(packet.groups[group]??[]).find(item=>item.id===group+"."+id);
 return row?row.value:null;
};
const finiteValue=value=>typeof value==="number"&&Number.isFinite(value)?value:null;
/** A distance is a number in [0,1], or null when the pair carries no sample to
 * compare. -0 is folded to 0 so a self-comparison serialises the same bytes. */
const cleanDistance=value=>{
 const rounded=round(value,4);
 return rounded===0?0:rounded;
};

/** The pacing curve resampled onto D1_REFERENCE_BINS equal route positions. The
 * curve is a step function, so a sample reads the bin its position falls in and
 * its value becomes that sample's weight: the earth mover's distance below then
 * measures the distance between two normalised intensity profiles over the same
 * route axis. */
function referenceCurve(curve){
 const values=Array.isArray(curve)?curve.filter(value=>Number.isFinite(value)):[];
 if(!values.length)return null;
 const points=[];
 for(let index=0;index<D1_REFERENCE_BINS;index++){
  const position=(index+0.5)/D1_REFERENCE_BINS;
  const value=values[Math.min(values.length-1,Math.floor(position*values.length))];
  if(value>0)points.push({x:position,w:value});
 }
 return points.length?points:null;
}

/** One-dimensional earth mover's distance, reported as a share of the axis the
 * two samples together span: the area between their cumulative curves divided by
 * that span. Identical samples give exactly 0; one point at each end of the span
 * gives 1, so the result reads on the same 0-1 scale as the Jensen-Shannon
 * distance even though its axis is in world units. */
function emdDistance(left,right){
 const normalise=points=>{
  const total=points.reduce((sum,point)=>sum+point.w,0);
  return total>0?points.map(point=>({x:point.x,w:point.w/total}))
   .sort((a,b)=>a.x-b.x):null;
 };
 const a=normalise(left),b=normalise(right);
 if(!a||!b)return null;
 const span=Math.max(a[a.length-1].x,b[b.length-1].x)-Math.min(a[0].x,b[0].x);
 if(!(span>0))return 0;
 let i=0,j=0,cumulativeA=0,cumulativeB=0,area=0,previous=null;
 while(i<a.length||j<b.length){
  const x=Math.min(i<a.length?a[i].x:Infinity,j<b.length?b[j].x:Infinity);
  if(previous!==null&&x>previous)area+=Math.abs(cumulativeA-cumulativeB)*(x-previous);
  while(i<a.length&&a[i].x===x){cumulativeA+=a[i].w;i++;}
  while(j<b.length&&b[j].x===x){cumulativeB+=b[j].w;j++;}
  previous=x;
 }
 return area/span;
}

/** Jensen-Shannon distance, log base 2, between two labelled share maps: the
 * square root of the divergence, which is a metric bounded by 1 and exactly 0 for
 * identical maps. Labels are the union of both sides, so a material only one map
 * uses is mass the other one does not have. */
function jsDistance(left,right){
 const total=map=>[...map.values()].reduce((sum,value)=>sum+value,0);
 const leftTotal=total(left),rightTotal=total(right);
 if(!(leftTotal>0)||!(rightTotal>0))return null;
 let divergence=0;
 for(const label of [...new Set([...left.keys(),...right.keys()])].sort()){
  const p=(left.get(label)??0)/leftTotal,q=(right.get(label)??0)/rightTotal;
  const middle=(p+q)/2;
  if(p>0)divergence+=0.5*p*Math.log2(p/middle);
  if(q>0)divergence+=0.5*q*Math.log2(q/middle);
 }
 // Float noise can land a true zero a few ulps below it, and sqrt would be NaN.
 return Math.sqrt(Math.max(0,divergence));
}

/** Relative difference of two single statistics: |a-b| / max(|a|,|b|), exactly 0
 * when they agree and 1 when one of them is 0. This is not a distribution
 * distance, and the channel table says which kind each channel is. */
function relativeDistance(left,right){
 const scale=Math.max(Math.abs(left),Math.abs(right));
 return scale>0?Math.abs(left-right)/scale:0;
}

/** One channel per comparable quantity. `source` turns a packet into a typed
 * sample - points on an axis, weights over labels, or a single value - and
 * `channelDistance` only ever compares two samples of the same type, so a
 * distribution is never subtracted from a statistic. `missing` names what a
 * packet would have to carry for the channel to be measurable; a channel that
 * cannot be measured reads ABSENT with that reason, never 0. */
const REFERENCE_CHANNELS=Object.freeze([
 {id:"topology.roomCount",group:"topology",kind:"relative",unit:"ratio",
  definition:"Relative difference in room count between the candidate and the reference",
  algorithm:"relativeDistance of topology.rooms from both packets",
  missing:"room count",
  source:packet=>{
   const value=finiteValue(referenceRow(packet,"topology","rooms"));
   return value===null?null:{kind:"scalar",value};
  }},
 {id:"topology.roomArea",group:"topology",kind:"emd",unit:"distance",
  definition:"Earth mover's distance between the room floor-area distributions the two maps have",
  algorithm:"every room is one point at its floorAreaSqUnits with weight 1, normalised per map, "+
   "then read as the area between the two cumulative curves over the span both reach",
  missing:"a room table with at least one room",
  source:packet=>{
   const table=referenceRow(packet,"topology","roomTable");
   if(!Array.isArray(table))return null;
   const points=table.map(room=>room?.floorAreaSqUnits).filter(value=>Number.isFinite(value))
    .map(value=>({x:value,w:1}));
   return points.length?{kind:"emd",points}:null;
  }},
 {id:"topology.roomDegree",group:"topology",kind:"js",unit:"distance",
  definition:"Jensen-Shannon distance between the room degree histograms: how differently connected the rooms are",
  algorithm:"labels are the union of the degree values both histograms carry, each side normalised to its own room count",
  missing:"a room degree histogram",
  source:packet=>{
   const histogram=referenceRow(packet,"topology","degreeHistogram");
   if(!histogram||typeof histogram!=="object")return null;
   const weights=new Map();
   for(const [degree,count] of Object.entries(histogram))
    if(Number.isFinite(count)&&count>0)weights.set(String(degree),count);
   return weights.size?{kind:"js",weights}:null;
  }},
 {id:"scale.roomDiagonal",group:"scale",kind:"emd",unit:"distance",
  definition:"Earth mover's distance between the room diagonal distributions: how big the rooms are",
  algorithm:"every room is one point at its diagonalUnits with weight 1, normalised per map, "+
   "then read as the area between the two cumulative curves over the span both reach",
  missing:"a room table with at least one room",
  source:packet=>{
   const table=referenceRow(packet,"topology","roomTable");
   if(!Array.isArray(table))return null;
   const points=table.map(room=>room?.diagonalUnits).filter(value=>Number.isFinite(value))
    .map(value=>({x:value,w:1}));
   return points.length?{kind:"emd",points}:null;
  }},
 {id:"scale.headroom",group:"scale",kind:"emd",unit:"distance",
  definition:"Earth mover's distance between the room headroom distributions: how tall the space is above the floor",
  algorithm:"every room is one point at its headroomMedian with weight 1, normalised per map, "+
   "then read as the area between the two cumulative curves over the span both reach",
  missing:"a room table with at least one room",
  source:packet=>{
   const table=referenceRow(packet,"topology","roomTable");
   if(!Array.isArray(table))return null;
   const points=table.map(room=>room?.headroomMedian).filter(value=>Number.isFinite(value))
    .map(value=>({x:value,w:1}));
   return points.length?{kind:"emd",points}:null;
  }},
 {id:"visibility.sightDistance",group:"visibility",kind:"relative",unit:"ratio",
  definition:"Relative difference in median sight distance: how far the two maps let a player see",
  algorithm:"relativeDistance of visibility.sightDistanceMedian from both packets; a single "+
   "statistic rather than a distribution, because the visibility group keeps summary statistics only",
  missing:"a sight distance sample",
  source:packet=>{
   const value=finiteValue(referenceRow(packet,"visibility","sightDistanceMedian"));
   return value===null?null:{kind:"scalar",value};
  }},
 {id:"flow.routeLengthPerRoom",group:"flow",kind:"relative",unit:"ratio",
  definition:"Relative difference in main-route length per room, which is route length with map size divided out",
  algorithm:"relativeDistance of flow.pathLengthUnits / topology.rooms; a map without a route carries no sample",
  missing:"a main route and at least one room",
  source:packet=>{
   const length=finiteValue(referenceRow(packet,"flow","pathLengthUnits"));
   const rooms=finiteValue(referenceRow(packet,"topology","rooms"));
   return length===null||rooms===null||!(rooms>0)?null:{kind:"scalar",value:length/rooms};
  }},
 {id:"flow.guideCues",group:"flow",kind:"relative",unit:"ratio",
  definition:"Relative difference in light density along the route: lights per 1000 route units",
  algorithm:"relativeDistance of flow.guideCueDensity.lights from both packets",
  missing:"a guide cue density",
  source:packet=>{
   const density=referenceRow(packet,"flow","guideCueDensity");
   const value=density&&typeof density==="object"?finiteValue(density.lights):null;
   return value===null?null:{kind:"scalar",value};
  }},
 {id:"pacing.intensityCurve",group:"pacing",kind:"emd",unit:"distance",
  definition:"Earth mover's distance between the two intensity curves, read at "+D1_REFERENCE_BINS+
   " positions along the route",
  algorithm:"each curve is resampled onto "+D1_REFERENCE_BINS+" equal route positions, and each "+
   "position becomes a point weighted by the curve's value there, so the distance is between "+
   "two normalised intensity profiles over the same route axis",
  missing:"an intensity curve",
  source:packet=>{
   const points=referenceCurve(referenceRow(packet,"pacing","intensityCurve"));
   return points?{kind:"emd",points}:null;
  }},
 {id:"style.materialArea",group:"style",kind:"js",unit:"distance",
  definition:"Jensen-Shannon distance between the two material area shares",
  algorithm:"labels are the union of both material sets, each side normalised to its own "+
   "interior area, so a map that uses more materials is not farther merely for having more",
  missing:"a material area share",
  source:packet=>{
   const shares=referenceRow(packet,"style","materialAreaShare");
   if(!Array.isArray(shares))return null;
   const weights=new Map();
   for(const row of shares)
    if(row&&Number.isFinite(row.share)&&row.share>0)weights.set(String(row.material),row.share);
   return weights.size?{kind:"js",weights}:null;
  }},
 {id:"style.repetitionIndex",group:"style",kind:"relative",unit:"ratio",
  definition:"Relative difference in the material repetition index",
  algorithm:"relativeDistance of style.materialRepetition.index from both packets",
  missing:"a material repetition index",
  source:packet=>{
   const repetition=referenceRow(packet,"style","materialRepetition");
   const value=repetition&&typeof repetition==="object"?finiteValue(repetition.index):null;
   return value===null?null:{kind:"scalar",value};
  }}
]);

/** Compare two samples of the same type. Mixed types never compare: that would be
 * subtracting a distribution from a statistic. */
function channelDistance(left,right){
 if(!left||!right||left.kind!==right.kind)return null;
 if(left.kind==="emd")return emdDistance(left.points,right.points);
 if(left.kind==="js")return jsDistance(left.weights,right.weights);
 if(left.kind==="scalar")return relativeDistance(left.value,right.value);
 return null;
}

/** The seventh group: one distance per channel, the mean of its measured channels
 * per group, and the mean of the group means as the total. Equal weight
 * everywhere is a stated convention, not a finding. A channel that cannot be
 * measured on the pair is left out of every mean instead of counting as 0, so a
 * map without a route reads as unmeasured rather than as near or far. */
function referenceGroup({candidate,reference,referenceName}){
 const samples=new Map(),distances=new Map();
 for(const spec of REFERENCE_CHANNELS){
  const left=spec.source(candidate);
  const right=reference===null?null:spec.source(reference);
  samples.set(spec,{left,right});
  const raw=left&&right?channelDistance(left,right):null;
  distances.set(spec,raw===null||!Number.isFinite(raw)?null:cleanDistance(raw));
 }
 const meanDistance=values=>values.length
  ?cleanDistance(values.reduce((sum,value)=>sum+value,0)/values.length):null;
 const groupDistance=group=>meanDistance(REFERENCE_CHANNELS
  .filter(spec=>spec.group===group).map(spec=>distances.get(spec))
  .filter(value=>value!==null));
 const groupDistances=new Map(D1_REFERENCE_GROUPS.map(group=>[group,groupDistance(group)]));
 const total=meanDistance([...groupDistances.values()].filter(value=>value!==null));
 const measured=[...distances.values()].filter(value=>value!==null).length;
 const absent=reason=>({state:"ABSENT",reason});
 const missingReason=spec=>{
  if(reference===null)return "no reference map was supplied";
  const sample=samples.get(spec);
  if(sample.left===null&&sample.right===null)return "neither map provides "+spec.missing;
  return "the "+(sample.left===null?"candidate":"reference")+" lacks "+spec.missing;
 };
 return [
  metric("reference","referenceSource",{unit:"state",
   definition:"Which map the candidate was compared against, and the digest of its packet",
   algorithm:"the reference goes through the same extractor with no reference of its own",
   provenance:{kind:"method",
    source:"the reference bytes, digested once as input and once as its finished packet"},
   verified:value=>Boolean(value)&&String(value.sha256??"").length===64&&
    String(value.resultSha256??"").length===64},
   reference===null?absent("no reference map was supplied")
    :{name:referenceName,kind:reference.source.kind,sha256:reference.source.sha256,
      byteLength:reference.source.byteLength,resultSha256:reference.resultSha256}),
  metric("reference","totalDistance",{unit:"distance",
   definition:"Total reference distance: the mean of the six group distances, each in 0-1",
   algorithm:"mean of the group distances that could be measured; a group with no measured "+
    "channel is left out rather than counted as 0",
   provenance:REFERENCE_PROVENANCE,verified:false},
   total===null?absent("no channel could be measured on this pair"):total),
  metric("reference","measuredChannels",{unit:"channels",
   definition:"How many of the "+REFERENCE_CHANNELS.length+" reference channels this pair measured",
   algorithm:"channels whose two samples were both present and comparable",
   provenance:REFERENCE_PROVENANCE,verified:false},
   reference===null?absent("no reference map was supplied"):measured),
  ...D1_REFERENCE_GROUPS.map(group=>metric("reference","group."+group,{unit:"distance",
   definition:"Reference distance of the "+group+" group: the mean of its measured channels",
   algorithm:"channels whose group is "+group+", equal weight; an unmeasured channel is not counted",
   provenance:REFERENCE_PROVENANCE,verified:false},
   groupDistances.get(group)!==null?groupDistances.get(group)
    :absent(reference===null?"no reference map was supplied"
     :"no "+group+" channel could be measured on this pair"))),
  ...REFERENCE_CHANNELS.map(spec=>metric("reference",spec.id,{unit:spec.unit,
   definition:spec.definition,algorithm:spec.algorithm,
   provenance:REFERENCE_PROVENANCE,verified:false},
   distances.get(spec)!==null?distances.get(spec):absent(missingReason(spec)))),
  metric("reference","channels",{unit:"table",
   definition:"The channel set the total is made of: which group it belongs to, which kind of "+
    "distance it is, and whether this pair could measure it",
   algorithm:"one row per channel, in the order the distance rows appear",
   provenance:REFERENCE_PROVENANCE,verified:false},
   reference===null?absent("no reference map was supplied")
    :REFERENCE_CHANNELS.map(spec=>({id:spec.id,group:spec.group,kind:spec.kind,
      measured:distances.get(spec)!==null})))
 ];
}

/* ------------------------------------------------------------------ packet */

function nearestNode(nodes,origin){
 if(!origin)return null;
 let best=null,bestDistance=Infinity;
 for(const node of nodes){
  const distance=Math.hypot(node.x-origin[0],node.y-origin[1],node.z-origin[2]);
  if(distance<bestDistance||(distance===bestDistance&&(!best||node.id<best.id))){
   best=node;bestDistance=distance;
  }
 }
 return best;
}

/**
 * Extract the seven groups from one map buffer.
 *
 * @param {Uint8Array} bytes VMF text or a compiled Source 1 BSP (v19 or v20)
 * @param {object} [options]
 * @param {string|null} [options.sourceName] echoed into the packet, never read
 * @param {string|Buffer|null} [options.prtBytes] optional .prt for the portal graph
 * @param {Uint8Array|null} [options.referenceBytes] optional reference map,
 *  extracted with the same code and compared channel by channel
 * @param {string|null} [options.referenceName] echoed into the packet, never read
 * @returns {object} deterministic packet
 */
export function extractDesignMetrics(bytes,
 {sourceName=null,prtBytes=null,referenceBytes=null,referenceName=null}={}){
 const input=readSourceInput(bytes,{sourceName});
 const sha256=digest(bytes);
 const scene=buildSceneKnowledge(input.bytes);
 const solids=solidBrushesOf(scene);
 const model=buildColumnModel(solids);
 const nodes=buildNodes(model);
 if(!nodes.length)
  throw new VmfError("D1_NO_STANDABLE",
   "No point fits the standing hull; the map has no standable floor");
 const network=nodeNetwork(model,nodes);
 const adjacency=adjacencyOf(nodes,network);
 const {core,cores}=widthCores(nodes,adjacency,D1_ROOM_WIDTH_MIN);
 const {remap,pruned}=pruneCores(cores,D1_MIN_ROOM_CELLS);
 const keptCore=new Int32Array(nodes.length).fill(-1);
 for(let index=0;index<nodes.length;index++)
  if(core[index]>=0)keptCore[index]=remap[core[index]];
 const {connector,components}=connectorSegmentation(nodes,adjacency,keptCore);
 const {labels,doorwayNodes}=roomLabels(nodes,keptCore,connector,components);
 const edges=connectorEdges(components);
 const rooms=roomTable(model,nodes,labels);
 attachNetwork(rooms,edges);
 const spawn=scene.entities.find(entity=>entity.classname==="info_player_start")??null;
 const spawnOrigin=spawn&&typeof spawn.origin==="string"
  ?spawn.origin.trim().split(/\s+/).map(Number):null;
 const playerNode=spawnOrigin&&spawnOrigin.every(Number.isFinite)
  ?nearestNode(nodes,spawnOrigin):null;
 const playerRoom=playerNode&&labels[playerNode.id]>=0?labels[playerNode.id]:null;
 if(playerRoom!==null&&rooms.byId.has(playerRoom)){
  const depths=breadthFirstDepths(rooms,edges,playerRoom);
  for(const room of rooms.list)room.depth=depths.has(room.id)?depths.get(room.id):null;
 }
 const prt=prtBytes===null?null:parsePrtFile(prtBytes);
 const route=walkRoute(nodes,network,playerNode?playerNode.id:null);
 const groups={
  topology:topologyGroup({rooms,edges,nodes,labels,playerRoom,adjacency,
   doorwayNodes,prunedCores:pruned,connectors:components.length}),
  scale:scaleGroup({rooms,edges,nodes}),
  visibility:visibilityGroup({model,nodes,rooms,edges,bsp:input.bsp,prt}),
  flow:flowGroup({model,nodes,route,entities:scene.entities,labels,rooms}),
  pacing:pacingGroup({nodes,labels,rooms,route}),
  style:styleGroup({parsed:parseVmf(input.bytes),nodes,scene,kind:input.kind,
   analysedBytes:input.bytes,rawBytes:bytes})
 };
 // The reference goes through this same function with no reference of its own,
 // so both sides of every distance were produced by one code path.
 const reference=referenceBytes===null?null
  :extractDesignMetrics(referenceBytes,{sourceName:referenceName});
 groups.reference=referenceGroup({candidate:{groups},reference,referenceName});
 const conventions=[
  {id:"horizontal-grid",detail:"x/y sampled at "+D1_GRID+" units; z uses exact brush planes",
   provenance:{kind:"convention",source:"matches STEP=8 in src/ground-connectivity.mjs; the standing hull is 32 wide"}},
  {id:"tools-material",detail:"brushes whose materials start with TOOLS/ are not solid",
   provenance:{kind:"convention",source:"src/ground-connectivity.mjs isSolidCandidate"}},
  {id:"yard-material",detail:"FLATGRASS brushes block sight but never count as floor",
   provenance:{kind:"convention",source:"src/ground-connectivity.mjs excludes FLATGRASS from interior floors"}},
  {id:"hull",detail:"standing hull 32x32x72 is the measuring unit; crouch 32x32x36 is carried but unused here",
   provenance:{kind:"engine-constant",source:"src/player-hull-sweep.mjs"}},
  {id:"step",detail:"a walker climbs at most sv_stepsize ("+
   D1_ENGINE_CONSTANTS.find(row=>row.id==="sigma.step_size").value+" units) and may drop any distance",
   provenance:{kind:"engine-constant",source:"Source sv_stepsize default"}},
  {id:"room-minimum",detail:"a width core smaller than "+D1_MIN_ROOM_CELLS+" nodes falls back into circulation space",
   provenance:{kind:"convention",source:"this module; a cupboard is not a phase of the map"}},
  {id:"room-definition",detail:"a room is a connected region whose free width stays at or above "+
   D1_ROOM_WIDTH_MIN+" units, so an open plan reads as one room and a corridor is not a room",
   provenance:{kind:"heuristic",
    source:"a width threshold on the free-width field; a distance-transform watershed was tried and rejected because it splits an empty room"}},
  {id:"style-surface",detail:"style area is the interior surface authors texture: "+
   "world sides with a material, less TOOLS/ and FLATGRASS; a side's area is its brush "+
   "bounds projected across its dominant normal axis, which is exact while the side is "+
   "axis-aligned, and a brush that also carries an oblique side is clipped face by face "+
   "instead of projected",
   provenance:{kind:"convention",
    source:"this module; the same TOOLS/ and FLATGRASS exclusion solidBrushesOf already applies"}},
  {id:"style-colour",detail:"a VMF and a decompiled BSP state material names and authored "+
   "_light colours, never texels, so palette, hue, saturation and value read ABSENT rather "+
   "than a name-derived guess",
   provenance:{kind:"convention",
    source:"no .vmt or .vtf is tracked in this repository; src/source-material-vpk-audit-r225.mjs reads textures only from installed content"}},
  {id:"reference-distance",detail:"the reference goes through the same extractor with no "+
   "reference of its own, so both sides of every distance came from one code path; a "+
   "distribution against a distribution uses the earth mover's distance or the "+
   "Jensen-Shannon distance, a single statistic against a single statistic uses the "+
   "relative difference, and the two kinds are never mixed. Channels carry equal weight, "+
   "a channel this pair cannot measure is left out of every mean rather than counted as 0, "+
   "and every distance is in 0-1 with 0 meaning the pair agrees on that channel",
   provenance:{kind:"convention",
    source:"this module; the channel set and equal weights are a convention, not a finding"}}
 ];
 const packet={
  schema:D1_SCHEMA,tool:D1_TOOL,
  source:{name:sourceName,kind:input.kind,sha256,byteLength:bytes.length,
   analysedSha256:digest(input.bytes),decompile:input.decompile},
  readOnly:true,
  determinism:{seed:"none",clock:"none",ordering:"explicit key on every list",
   note:"two runs over the same bytes and code must be byte-identical"},
  constants:{playerHull:D1_PLAYER_HULL,engine:D1_ENGINE_CONSTANTS,grid:D1_GRID,
   nodeBudget:D1_MAX_NODES,roomBudget:D1_MAX_ROOMS,roomWidthThreshold:D1_ROOM_WIDTH_MIN,
   roomMinimumNodes:D1_MIN_ROOM_CELLS,rayStep:D1_RAY_STEP,referenceBins:D1_REFERENCE_BINS},
  conventions,
  groups,
  approximation:[
   {group:"topology",tier:"width-threshold-segmentation",
    detail:"a room is where the free width stays at or above "+D1_ROOM_WIDTH_MIN+
     " units; a wide archway between two rooms can therefore read as one room, and a very wide corridor can read as a room",
    cannotProve:"that a person would name the same rooms"},
   {group:"scale",tier:"8-unit-column-sampling",
    detail:"the x/y grid is 8 units, so a 40-unit corridor can read as 32 or 48 depending on alignment",
    cannotProve:"the exact swept-hull clearance of a doorway"},
   {group:"visibility",tier:"ray-approximation",
    detail:"rays march the same box model and ignore light, glass and displacement",
    cannotProve:"VVIS output; without a compiled .bsp or .prt the numbers are not engine evidence"},
   {group:"flow",tier:"single-static-route",
    detail:"one shortest walk from the spawn to the farthest node stands in for how the map is walked, and a drop is treated as impassable upwards",
    cannotProve:"where a player would actually go, or that a route with no branch is a corridor rather than a choice the graph cannot see"},
   {group:"pacing",tier:"geometric-stand-ins",
    detail:"room entries, dead ends and clear stretches stand in for encounter, reward and rest markers, which no fixture authors",
    cannotProve:"that the authored beats would land where the geometry suggests, or that any curve is the right shape for this map"},
   {group:"style",tier:"name-and-geometry-proxies",
    detail:"texture pixels do not exist in a VMF or a decompiled BSP, so colour reads ABSENT and the "+
     "measured rows are geometry and names: surface area per material, texel density from the uaxis "+
     "scale, prop counts and brush repetition. Area is exact for an axis-aligned brush, and "+
     "a brush that also carries an oblique side is clipped exactly, so the only surface left "+
     "out is the one no side could resolve at all",
    cannotProve:"how the map actually looks: its palette, its hue balance, its saturation and lightness contrast"},
   {group:"reference",tier:"paired-channel-distance",
    detail:"the reference is measured by this same module and compared channel by channel: "+
     "a distribution against a distribution (room area, room diagonal, headroom, intensity "+
     "curve, material area share, room degree) uses the earth mover's distance or the "+
     "Jensen-Shannon distance, while a single statistic (room count, median sight distance, "+
     "route length per room, light density, repetition index) uses a relative difference "+
     "and is named as such in its row. The intensity curve is resampled to "+
     D1_REFERENCE_BINS+" route positions, so curves of different lengths compare as "+
     "shapes. Channels carry equal weight, and a channel or group this pair cannot "+
     "measure is left out of the mean rather than counted as 0",
    cannotProve:"that agreement on these channels is what makes a map look like its "+
     "reference: the weights are a convention, not a fitted result, and two maps far "+
     "apart on these numbers can still be judged alike by a person"}
  ],
  limits:[
   "read only: the packet describes the input and never rewrites it",
   "no engine was run: every figure is static geometry",
   "a heuristic metric is not verified by this round and says so in its provenance",
   "unreached rooms are reported, not silently dropped"
  ]
 };
 return {...packet,resultSha256:digest(Buffer.from(JSON.stringify(packet),"utf8"))};
}

/** Byte-stable serialisation: construction order fixes key order and every
 * number already went through `round`, so two runs cannot differ. */
export function formatDesignMetricsJson(packet){
 return JSON.stringify(packet,null,1)+"\n";
}

function markdownCell(value){
 if(value===null||value===undefined)return "n/a";
 if(Array.isArray(value))return value.length
  ?value.slice(0,6).map(item=>typeof item==="object"?JSON.stringify(item):String(item)).join(", ")+
   (value.length>6?", …":"")
  :"none";
 if(typeof value==="object")return "见 JSON";
 return String(value);
}

/** A distance is a number or ABSENT; "见 JSON" would hide which channels a pair
 * could not measure, so absent rows keep their reason in the summary. */
function summaryDistance(value){
 if(value===null||value===undefined)return "n/a";
 if(typeof value==="object"){
  if(value.state==="ABSENT")return "ABSENT（"+value.reason+"）";
  return "见 JSON";
 }
 return String(value);
}

/** Human-readable summary. Heuristics and absent evidence get their own
 * sections: a reader who sees only the table would otherwise read an
 * approximation as a measurement. */
export function designMetricsSummary(packet){
 const lines=["# 设计指标 D1 摘要",""];
 lines.push("输入 `"+(packet.source.name??"<unnamed>")+"`，sha256 `"+
  packet.source.sha256.slice(0,16)+"…`，类型 "+packet.source.kind+"。");
 lines.push("");
 lines.push("由 `src/design-metrics-d1.mjs` 生成：只读、无随机、无时钟。同一输入与同一版代码两次运行逐字节一致。");
 lines.push("");
 for(const [group,title] of [["topology","一、拓扑"],["scale","二、尺度"],
  ["visibility","三、可见性"],["flow","四、动线"],["pacing","五、节奏"],
  ["style","六、风格"]]){
  lines.push("## "+title,"");
  lines.push("| 指标 | 值 | 单位 | 出处类型 | 已验证 |");
  lines.push("| --- | --- | --- | --- | --- |");
  for(const row of packet.groups[group])
   lines.push("| `"+row.id+"` | "+markdownCell(row.value)+" | "+(row.unit??"n/a")+" | "+
    row.provenance.kind+" | "+(row.verified?"是":"否")+" |");
  lines.push("");
 }
 lines.push("## 七、参考距离","");
 const reference=packet.groups.reference??[];
 const source=reference.find(row=>row.id==="reference.referenceSource")?.value??null;
 const supplied=source!==null&&typeof source==="object"&&source.state!=="ABSENT";
 if(!supplied)
  lines.push("未提供参考图。加 `--reference <file>` 后，参考图与本图各跑同一套提取，"+
   "逐通道比较并给出总距离。","");
 else{
  lines.push("参考图 `"+(source.name??"<unnamed>")+"`，sha256 `"+
   String(source.sha256).slice(0,16)+"…`，类型 "+source.kind+"。距离 0 表示两图在该通道一致，"+
   "距离越接近 1 差别越大；通道等权，测不出的通道不计入均值。","");
  lines.push("| 指标 | 距离 | 单位 | 已验证 |");
  lines.push("| --- | --- | --- | --- |");
  for(const row of reference)
   if(row.id!=="reference.channels")
    lines.push("| `"+row.id+"` | "+summaryDistance(row.value)+" | "+(row.unit??"n/a")+" | "+
     (row.verified?"是":"否")+" |");
  lines.push("");
  const unmeasured=reference.find(row=>row.id==="reference.channels")?.value;
  const missing=Array.isArray(unmeasured)?unmeasured.filter(row=>!row.measured)
   .map(row=>row.id):[];
  lines.push(missing.length?"本对输入未能测量的通道："+missing.map(id=>"`"+id+"`").join("、")+
   "。":"本对输入上所有通道都可测量。");
  lines.push("");
 }
 const heuristics=[];
 for(const group of ["topology","scale","visibility","flow","pacing","style"])
  for(const row of packet.groups[group])if(row.heuristic)heuristics.push(row.id);
 lines.push("## 启发式指标（本版未验证）","");
 if(heuristics.length)for(const id of heuristics)lines.push("- `"+id+"`");
 else lines.push("- 无");
 lines.push("");
 lines.push("这些指标没有可直接比对的公开出处，只在本仓库前后两次运行之间具有比较意义，不能当作设计结论。");
 lines.push("");
 lines.push("## 近似层级","");
 for(const row of packet.approximation)
  lines.push("- "+row.group+"（"+row.tier+"）："+row.detail+"；无法证明 "+row.cannotProve+"。");
 lines.push("");
 lines.push("## 常量表","");
 lines.push("| 常量 | 值 | 单位 | 已验证 | 出处 |");
 lines.push("| --- | --- | --- | --- | --- |");
 for(const row of packet.constants.engine)
  lines.push("| `"+row.id+"` | "+row.value+" | "+row.unit+" | "+(row.verified?"是":"否")+" | "+
   row.provenance.source+" |");
 lines.push("");
 const jump=packet.groups.scale.find(row=>row.id==="scale.jumpConstants").value;
 lines.push("跳跃推导（未实测核对）：");
 lines.push("");
 lines.push("- 顶点高度 = "+jump.formulas.apex+"，g="+jump.inputs.gravity+"，v="+
  jump.inputs.velocity+" → **"+jump.apexUnits+"** 单位（"+jump.apexHulls+" 个站立身高）");
 lines.push("- 滞空时间 = "+jump.formulas.airborne+" → "+jump.airborneSeconds+" s");
 lines.push("- 水平距离 = "+jump.formulas.horizontal+"，sv_maxspeed="+jump.inputs.speed+
  " → **"+jump.horizontalUnits+"** 单位（"+jump.horizontalHulls+" 个站立身宽）");
 lines.push("");
 lines.push("## 边界","");
 for(const limit of packet.limits)lines.push("- "+limit);
 lines.push("");
 return lines.join("\n");
}
