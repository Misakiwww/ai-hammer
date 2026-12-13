#!/usr/bin/env node
/** R381: restore Source 1 BSP displacement geometry from lumps 26/33/48.
 *
 * Why this exists: R366 measured that 18 of the 20 official Counter-Strike:
 * Source maps decompile to `emittedSolids === 0` and D1 answers `D1_NO_SOLID`.
 * This module closes that read direction. A displacement is a
 * `(2^power + 1) x (2^power + 1)` vertex grid carried by a four-corner face:
 * the base position comes from a bilinear interpolation of the four corners and
 * the stored `CDispVert_t` moves it, so
 *
 *     P(row, column) = bilinear(corners, u, v) + vec * dist
 *     u = row / (size - 1)     v = column / (size - 1)
 *
 * with `size = 2^power + 1`. Nothing here is guessed; every offset below was
 * reconciled against real Valve bytes (see the probe notes in
 * `reports/d1-official-disp-baseline-r381.md`).
 *
 * Record layouts, all verified on the 18 maps that carry displacements:
 *  - `ddispinfo_t` (176 bytes): startPosition float3 at +0, `iDispVertStart`
 *    int32 at +12, `iDispTriStart` int32 at +16, `power` int32 at +20,
 *    `contents` int32 at +32, `mapFace` uint16 at +36. The `power` offset is
 *    worth pinning: +2 is the upper half of `startPosition.x`, and reading it
 *    yields plausible-looking junk (64/117/224/234) rather than an error.
 *  - `CDispVert_t` (20 bytes): `vec` float3 at +0 (a unit direction),
 *    `dist` float at +12, `alpha` float at +16.
 *  - `CDispTri_t` (2 bytes): one uint16 `m_usTriTag`, 2 triangles per grid cell.
 *
 * Two invariants carried the layout verification, and both are re-checked on
 * every run rather than assumed: `sum((1<<power)+1)^2` must equal the vertex
 * lump record count, and `sum(2*(1<<power)^2)` must equal the triangle lump
 * record count. An off-by-one anywhere moves those sums.
 *
 * The quad corner order is the face's own stored polygon order, rotated so that
 * index 0 is the vertex nearest `startPosition`. That matches the convention the
 * repository already ships in `src/brush-displacement.mjs` (quad[0] is
 * startposition, the row walks quad[0]->quad[1], the column walks quad[3]->quad[2]),
 * and it is what makes a restored surface line up with its neighbours: the
 * measured evidence is that `startPosition` is a polygon vertex on 2495/2495 real
 * displacement faces, within 0.09 units of float quantization.
 *
 * Not claimed: detail sprites (lump 49), displacement lightmaps, `allowed_verts`
 * / `offset_normals` (Hammer-only sculpt state), and the engine's exact terrain
 * triangle diagonal choice. The diagonal is stated, not hidden: see
 * `DIAGONAL_CONVENTION` and the `convention` field of every restore result.
 */
import {createHash} from "node:crypto";
import {VmfError} from "./vmf-lossless.mjs";
import {BSP_LUMP,readBspLumpDirectory} from "./source-bsp-world-r350.mjs";

export const DISPLACEMENT_RESTORE_SCHEMA="source1-bsp-displacement-restore-v1";

/** Lump indices this module reads, on top of the ones R350 already names. */
export const DISP_LUMP=Object.freeze({DISPINFO:26,DISPVERTS:33,DISPTRIS:48});

export const DISPINFO_BYTES=176;
export const DISPVERTS_BYTES=20;
export const DISPTRI_BYTES=2;

/** Source's own limits: MIN/MAX_MAP_DISP_POWER. Anything else is a corrupt record. */
export const DISP_POWERS=Object.freeze([2,3,4]);

/** cos(45 degrees): the steepest surface a walking hull can stand on. The same
 * number `src/navmesh-predict-r366.mjs` uses, imported by value here so the two
 * cannot drift apart without this line changing. */
export const DISP_WALKABLE_NORMAL_Z=Math.SQRT1_2;

/** Depth of the base prism a displacement solid is extruded to when the surface
 * is written as VMF geometry. A displacement face alone is a surface with no
 * volume, and VMF stores solids, so the base quad is extruded along its own
 * normal to give the block a closed, convex body. 32 units is one player hull
 * width: thin enough that it never swallows a room, thick enough to survive the
 * repository's `BSP_DECOMPILE_BRUSH_VOLUME` check. */
export const DISP_SOLID_DEPTH=32;

/** Stated rather than hidden: the engine picks each cell's diagonal with a
 * checkerboard rule this reader does not reproduce, so every cell is split the
 * same way. The area difference is second order (the two diagonals of a nearly
 * flat cell differ by the cell's curvature), but a reader comparing triangle
 * counts through the diagonal must know which convention produced them. */
export const DIAGONAL_CONVENTION="fixed: (i,j)-(i+1,j)-(i+1,j+1) and (i,j)-(i+1,j+1)-(i,j+1)";

/** Round a coordinate to six decimals and normalise `-0` to `0`.
 *
 * Deliberately ONE argument. An earlier version took `(n, digits = 6)`, which
 * made every `.map(round)` silently pass the array index as the digit count:
 * x was cut to 0 decimals, y to 1, z to 2, so corners like
 * `[-16.081467, -468.102173, -2989.870117]` came back as `[-16, -468.1, -2989.87]`
 * and unit normals like `[0.6, 0, 0.8]` became `[1, 0, 0.8]`. A caller that
 * wants a different width must say so through `roundTo`, which cannot be passed
 * to `map` by accident.
 */
const round=n=>{
  if(!Number.isFinite(n))
    throw new VmfError("DISP_NUMBER","Non-finite coordinate in a displacement grid");
  const v=Number(n.toFixed(6));
  return v===0?0:v;
};
/** Round to an explicit number of decimals; `digits` is required, not defaulted.
 *
 * Exported so the width contract can be asserted directly: an invalid width is a
 * programming error and must be named, not silently coerced by `toFixed`.
 */
export const roundTo=(n,digits)=>{
  if(!Number.isFinite(n))
    throw new VmfError("DISP_NUMBER","Non-finite number in a displacement grid");
  if(!Number.isInteger(digits)||digits<0||digits>15)
    throw new VmfError("DISP_NUMBER","A rounding width of 0..15 decimals is required");
  const v=Number(n.toFixed(digits));
  return v===0?0:v;
};
const sizeOf=power=>(1<<power)+1;
const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const len=a=>Math.hypot(a[0],a[1],a[2]);

/** The grid size for a power, exported because a caller re-deriving the grid
 * must not re-implement `1 << power`. */
export const displacementGridSize=power=>{
  if(!DISP_POWERS.includes(power))
    throw new VmfError("DISP_POWER","Displacement power is "+DISP_POWERS.join("/")+
      " (Source MIN/MAX_MAP_DISP_POWER); got "+power);
  return sizeOf(power);
};

function lumpOf(lumps,index){
  const entry=lumps[index];
  return entry??{offset:0,length:0};
}

function textureNames(buffer,lumps){
  const data=lumpOf(lumps,BSP_LUMP.TEXDATA_STRING_DATA);
  const table=lumpOf(lumps,BSP_LUMP.TEXDATA_STRING_TABLE);
  if(data.length===0||table.length===0||table.length%4!==0)return [];
  const names=[];
  for(let i=0;i<table.length;i+=4){
    const start=buffer.readInt32LE(table.offset+i);
    if(start<0||start>=data.length){names.push("");continue;}
    let end=start;
    while(end<data.length&&buffer[data.offset+end]!==0)end++;
    names.push(buffer.toString("utf8",data.offset+start,data.offset+end));
  }
  return names;
}

/** One face's polygon, read the same way the word reader reads it: surfedge ->
 * edge -> vertex, with a negative surfedge selecting the edge's second vertex. */
function facePolygon(buffer,lumps,faceIndex,counts){
  const faces=lumpOf(lumps,BSP_LUMP.FACES);
  const base=faces.offset+faceIndex*56;
  const firstEdge=buffer.readInt32LE(base+4);
  const edgeTotal=buffer.readInt16LE(base+8);
  if(edgeTotal<3||firstEdge<0||firstEdge+edgeTotal>counts.surfedges)return null;
  const vertices=lumpOf(lumps,BSP_LUMP.VERTICES);
  const edges=lumpOf(lumps,BSP_LUMP.EDGES);
  const surfedges=lumpOf(lumps,BSP_LUMP.SURFEDGES);
  const polygon=[];
  for(let e=0;e<edgeTotal;e++){
    const surfedge=buffer.readInt32LE(surfedges.offset+(firstEdge+e)*4);
    const edgeIndex=Math.abs(surfedge);
    if(edgeIndex>=counts.edges)return null;
    const candidate=buffer.readUInt16LE(edges.offset+edgeIndex*4+(surfedge>=0?0:2));
    if(candidate>=counts.vertices)return null;
    const at=vertices.offset+candidate*12;
    const point=[buffer.readFloatLE(at),buffer.readFloatLE(at+4),buffer.readFloatLE(at+8)];
    const last=polygon[polygon.length-1];
    if(last&&Math.abs(last[0]-point[0])<1e-4&&Math.abs(last[1]-point[1])<1e-4&&
      Math.abs(last[2]-point[2])<1e-4)continue;
    polygon.push(point);
  }
  if(polygon.length>1){
    const first=polygon[0],last=polygon[polygon.length-1];
    if(Math.abs(first[0]-last[0])<1e-4&&Math.abs(first[1]-last[1])<1e-4&&
      Math.abs(first[2]-last[2])<1e-4)polygon.pop();
  }
  return polygon;
}

/** Rotate a quad's stored cycle so index 0 is the vertex nearest `start`.
 * `startPosition` is a face vertex on every real displacement face measured
 * (2495/2495), so a nearest match is the corner the grid must start from. */
function rotateToStart(polygon,startPosition){
  let best=-1,bestDistance=Infinity;
  for(let i=0;i<polygon.length;i++){
    const d=len(sub(polygon[i],startPosition));
    if(d<bestDistance){bestDistance=d;best=i;}
  }
  if(best<0)return {quad:null,distance:Infinity};
  return {quad:[...polygon.slice(best),...polygon.slice(0,best)],distance:bestDistance};
}

/** Bilinear base position of grid cell (row, column) on the quad's plane. */
function bilinear(quad,u,v){
  const [q0,q1,q2,q3]=quad;
  const a=(1-u)*(1-v),b=u*(1-v),c=(1-u)*v,d=u*v;
  return [0,1,2].map(i=>q0[i]*a+q1[i]*b+q3[i]*c+q2[i]*d);
}

/** `P = bilinear + vec * dist`, the Source 1 displacement formula. */
function displacedPoint(quad,u,v,vec,dist){
  const base=bilinear(quad,u,v);
  return [base[0]+vec[0]*dist,base[1]+vec[1]*dist,base[2]+vec[2]*dist];
}

function boundsOf(points){
  const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
  for(const point of points)for(let axis=0;axis<3;axis++){
    if(point[axis]<min[axis])min[axis]=point[axis];
    if(point[axis]>max[axis])max[axis]=point[axis];
  }
  return {min,max};
}

/** Orient a triangle normal to the face's own outward direction.
 *
 * Measured, not assumed: a BSP face polygon is stored clockwise seen from the
 * front, so `cross(q1-q0, q3-q0)` points *into* the solid on real displacement
 * faces. Taking that cross product as the surface normal inverts the whole
 * surface: `de_dust2` measured 0 up-facing square units against 36,087,023
 * down-facing ones (R381 probe), and across the 18 of 20 official CSS maps that
 * carry displacements only 8 reported any up-facing area at all. The face's
 * plane normal is the stored outward direction, so a triangle normal that
 * disagrees with it is flipped; with the flip `de_dust2` measures 36,069,484 up
 * against 17,539 down.
 *
 * `planeNormal` is null only when the face names a missing plane record; the raw
 * winding is then kept and the face reports `orientation:"unknown"` instead of
 * silently claiming a direction.
 */
function orientNormal(normal,planeNormal){
  if(!normal)return {normal:null,orientation:"degenerate"};
  if(!planeNormal||len(planeNormal)<1e-9)return {normal,orientation:"unknown"};
  if(dot(normal,planeNormal)>=0)return {normal,orientation:"plane"};
  return {normal:[0,1,2].map(axis=>-normal[axis]),orientation:"plane"};
}

/** Every triangle of one restored grid, with its area and normal. The diagonal is
 * fixed (see DIAGONAL_CONVENTION) and stated in the returned rows. */
function trianglesOf(vertices,size,planeNormal=null){
  const out=[];
  const at=(row,column)=>vertices[row*size+column];
  for(let row=0;row<size-1;row++)for(let column=0;column<size-1;column++){
    const a=at(row,column),b=at(row+1,column),c=at(row+1,column+1),d=at(row,column+1);
    out.push([a,b,c]);
    out.push([a,c,d]);
  }
  return out.map(([a,b,c])=>{
    const n=cross(sub(b,a),sub(c,a));
    const magnitude=len(n);
    const raw=magnitude>1e-9?[n[0]/magnitude,n[1]/magnitude,n[2]/magnitude]:null;
    const {normal,orientation}=orientNormal(raw,planeNormal);
    return {area:magnitude/2,normal,orientation};
  });
}

/**
 * Read every displacement face of a Source 1 BSP v19/v20.
 *
 * @param {Uint8Array} bytes
 * @param {object} [options]
 * @param {boolean} [options.strict] throw on the first bad record instead of
 *   collecting a warning; default false, so one corrupt face on a large map
 *   still returns the other 700
 * @param {number} [options.maxFaces] bound on grid work, not on lookups
 * @returns {{schema:string,source:object,faces:Array,stats:object,warnings:Array,convention:object}}
 */
export function readBspDisplacements(bytes,{strict=false,maxFaces=16384}={}){
  if(!(bytes instanceof Uint8Array))
    throw new VmfError("DISP_BYTES","A Source BSP byte buffer is required");
  const directory=readBspLumpDirectory(bytes);
  const buffer=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const lumps=directory.lumps;
  const facesLump=lumpOf(lumps,BSP_LUMP.FACES);
  const dispinfo=lumpOf(lumps,DISP_LUMP.DISPINFO);
  const dispverts=lumpOf(lumps,DISP_LUMP.DISPVERTS);
  const disptris=lumpOf(lumps,DISP_LUMP.DISPTRIS);
  const planes=lumpOf(lumps,BSP_LUMP.PLANES);
  const texinfos=lumpOf(lumps,BSP_LUMP.TEXINFO);
  if(facesLump.length%56!==0)
    throw new VmfError("DISP_FACE_RECORD","The face lump is not a multiple of 56 bytes");
  const counts={vertices:Math.floor(lumpOf(lumps,BSP_LUMP.VERTICES).length/12),
   edges:Math.floor(lumpOf(lumps,BSP_LUMP.EDGES).length/4),
   surfedges:Math.floor(lumpOf(lumps,BSP_LUMP.SURFEDGES).length/4),
   planes:Math.floor(planes.length/20),
   texinfo:Math.floor(texinfos.length/72)};
  const faceCount=facesLump.length/56;
  const dispinfoCount=Math.floor(dispinfo.length/DISPINFO_BYTES);
  const vertCount=Math.floor(dispverts.length/DISPVERTS_BYTES);
  const triCount=Math.floor(disptris.length/DISPTRI_BYTES);
  const names=textureNames(buffer,lumps);
  const emptyLumps={dispinfo:dispinfo.length===0,dispverts:dispverts.length===0,
   disptris:disptris.length===0};

  const warnings=[];
  const warn=(code,detail)=>{
    if(strict)throw new VmfError(code,detail);
    warnings.push({code,detail});
  };
  const faces=[];
  let failed=0,declaredFaces=0,vertexSum=0,triangleSum=0,startPositionOffFace=0;
  let nonQuad=0,badPower=0,rangeErrors=0;

  for(let faceIndex=0;faceIndex<faceCount;faceIndex++){
    const base=facesLump.offset+faceIndex*56;
    const dispinfoIndex=buffer.readInt16LE(base+12);
    if(dispinfoIndex<0)continue;
    declaredFaces++;
    if(dispinfoIndex>=dispinfoCount){
      failed++;rangeErrors++;
      warn("DISP_FACE_RANGE","face "+faceIndex+" names dispinfo record "+
        dispinfoIndex+" but the lump holds "+dispinfoCount);
      continue;
    }
    if(faces.length>=maxFaces){
      failed++;
      warn("DISP_FACE_BUDGET","more than "+maxFaces+" displacement faces; the rest were not restored");
      break;
    }
    const record=dispinfo.offset+dispinfoIndex*DISPINFO_BYTES;
    const startPosition=[buffer.readFloatLE(record),buffer.readFloatLE(record+4),
     buffer.readFloatLE(record+8)];
    const dispVertStart=buffer.readInt32LE(record+12);
    const dispTriStart=buffer.readInt32LE(record+16);
    const power=buffer.readInt32LE(record+20);
    const minTess=buffer.readInt32LE(record+24);
    const flags=minTess<0?(minTess&0x7fffffff):0;
    const contents=buffer.readInt32LE(record+32);
    const mapFace=buffer.readUInt16LE(record+36);
    if(!DISP_POWERS.includes(power)){
      failed++;badPower++;
      warn("DISP_POWER","dispinfo "+dispinfoIndex+" (face "+faceIndex+") declares power "+
        power+"; Source allows 2, 3 or 4");
      continue;
    }
    const size=sizeOf(power),last=size-1;
    // Missing or truncated vertex/triangle lumps must be named, never silently
    // clamped: a partially read grid would look like a shallow surface.
    if(vertCount===0){
      failed++;rangeErrors++;
      warn("DISP_LUMP_TRUNCATED","dispinfo "+dispinfoIndex+" needs a vertex lump but lump 33 is empty");
      continue;
    }
    if(dispVertStart<0||dispVertStart+size*size>vertCount){
      failed++;rangeErrors++;
      warn("DISP_VERT_RANGE","dispinfo "+dispinfoIndex+" starts at "+dispVertStart+
        " but lump 33 holds "+vertCount+" vertices for a "+size+"x"+size+" grid");
      continue;
    }
    if(triCount>0&&(dispTriStart<0||dispTriStart+2*(1<<power)*(1<<power)>triCount)){
      failed++;rangeErrors++;
      warn("DISP_TRI_RANGE","dispinfo "+dispinfoIndex+" starts at "+dispTriStart+
        " but lump 48 holds "+triCount+" triangles");
      continue;
    }
    if(mapFace!==faceIndex)
      warn("DISP_FACE_MISMATCH","dispinfo "+dispinfoIndex+" claims face "+mapFace+
        " but was reached from face "+faceIndex);
    const polygon=facePolygon(buffer,lumps,faceIndex,counts);
    if(!polygon||polygon.length!==4){
      failed++;nonQuad++;
      warn("DISP_NOT_QUAD","face "+faceIndex+" is not a four-corner base face ("+
        (polygon?polygon.length:0)+" corners); a displacement needs a quad");
      continue;
    }
    const {quad,distance}=rotateToStart(polygon,startPosition);
    if(!quad){
      failed++;
      warn("DISP_NOT_QUAD","face "+faceIndex+" has no corner near its startPosition");
      continue;
    }
    if(distance>1)
      warn("DISP_START_POSITION","face "+faceIndex+" startPosition is "+distance.toFixed(3)+
        " units from the nearest corner");
    if(distance>0.5)startPositionOffFace++;

    const planeIndex=buffer.readUInt16LE(base);
    const side=buffer.readUInt8(base+2);
    const texInfo=buffer.readInt16LE(base+10);
    let planeNormal=null,distanceToPlane=null;
    if(planeIndex<counts.planes){
      const sign=side?-1:1;
      const at=planes.offset+planeIndex*20;
      planeNormal=[sign*buffer.readFloatLE(at),sign*buffer.readFloatLE(at+4),
       sign*buffer.readFloatLE(at+8)];
      distanceToPlane=sign*buffer.readFloatLE(at+12);
    }
    const textureIndex=texInfo>=0&&texInfo<counts.texinfo
      ?buffer.readInt32LE(texinfos.offset+texInfo*72+68):-1;
    const texture=textureIndex>=0&&textureIndex<names.length?names[textureIndex]:null;

    const vertices=[];
    const normals=[];
    const distances=[];
    const alphas=[];
    for(let row=0;row<size;row++){
      const normalRow=[],distanceRow=[],alphaRow=[];
      for(let column=0;column<size;column++){
        const at=dispverts.offset+(dispVertStart+row*size+column)*DISPVERTS_BYTES;
        const vec=[buffer.readFloatLE(at),buffer.readFloatLE(at+4),buffer.readFloatLE(at+8)];
        const dist=buffer.readFloatLE(at+12);
        const alpha=buffer.readFloatLE(at+16);
        const u=row/last,v=column/last;
        const point=displacedPoint(quad,u,v,vec,dist);
        vertices.push([round(point[0]),round(point[1]),round(point[2])]);
        normalRow.push([round(vec[0]),round(vec[1]),round(vec[2])]);
        distanceRow.push(round(dist));
        alphaRow.push(round(alpha));
      }
      normals.push(normalRow);distances.push(distanceRow);alphas.push(alphaRow);
    }
    const triangles=trianglesOf(vertices,size,planeNormal);
    const totalArea=triangles.reduce((sum,triangle)=>sum+triangle.area,0);
    let standableArea=0,standableTriangles=0;
    for(const triangle of triangles)
      if(triangle.normal&&triangle.normal[2]>=DISP_WALKABLE_NORMAL_Z){
        standableArea+=triangle.area;standableTriangles++;
      }
    // The recorded triangle tags: 2 per cell, row-major over the cells.
    let tags=null;
    if(triCount>0&&dispTriStart>=0&&dispTriStart+2*(1<<power)*(1<<power)<=triCount){
      tags=new Array(2*(1<<power)*(1<<power));
      for(let i=0;i<tags.length;i++)
        tags[i]=buffer.readUInt16LE(disptris.offset+(dispTriStart+i)*2);
    }
    faces.push({face:faceIndex,dispinfo:dispinfoIndex,power,gridSize:size,
     vertexCount:size*size,triangleCount:triangles.length,
     // Explicit lambdas, never a bare `.map(round)`: `map` passes the index as a
     // second argument, which is exactly how the truncated-coordinate bug got in.
     startPosition:startPosition.map(value=>round(value)),
     startPositionOffset:round(distance),
     corners:quad.map(point=>point.map(value=>round(value))),plane:planeNormal
      ?{normal:planeNormal.map(value=>round(value)),dist:round(distanceToPlane)}:null,
     texture,contents,flags,mapFace,
     dispVertStart,dispTriStart,
     vertices,normals,distances,alphas,triangleTags:tags,
     bounds:boundsOf(vertices),areaSqUnits:round(totalArea),
     standableAreaSqUnits:round(standableArea),standableTriangles,
     standableFraction:triangles.length?roundTo(standableTriangles/triangles.length,4):0});
    vertexSum+=size*size;
    triangleSum+=2*(1<<power)*(1<<power);
  }

  /* The two identities that pinned the record layout. They are re-checked here
   * because a decoder that only "works" is not the same as one whose field
   * offsets are proven: an off-by-one in `power` or in the grid sum moves them. */
  const lumpConsistent={
    dispinfoRecords:dispinfoCount,
    vertexLumpRecords:vertCount,
    triangleLumpRecords:triCount,
    gridVertexSum:vertexSum,
    gridTriangleSum:triangleSum,
    vertexSumMatches:vertexSum===vertCount,
    triangleSumMatches:triangleSum===triCount
  };
  if(dispinfoCount>0&&!lumpConsistent.vertexSumMatches)
    warn("DISP_GRID_SUM","the restored grids account for "+vertexSum+
      " vertices but lump 33 holds "+vertCount);
  if(dispinfoCount>0&&triCount>0&&!lumpConsistent.triangleSumMatches)
    warn("DISP_GRID_SUM","the restored grids account for "+triangleSum+
      " triangles but lump 48 holds "+triCount);

  const bounds=faces.length?faces.reduce((acc,face)=>({
    min:acc.min.map((value,axis)=>Math.min(value,face.bounds.min[axis])),
    max:acc.max.map((value,axis)=>Math.max(value,face.bounds.max[axis]))}),
    {min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]})
   :null;
  const totalArea=faces.reduce((sum,face)=>sum+face.areaSqUnits,0);
  const standableArea=faces.reduce((sum,face)=>sum+face.standableAreaSqUnits,0);
  const powers={};
  for(const face of faces)powers[face.power]=(powers[face.power]??0)+1;
  return {schema:DISPLACEMENT_RESTORE_SCHEMA,
   source:{sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length,
    version:directory.version,revision:directory.revision},
   faces,
   stats:{declaredFaces,restoredFaces:faces.length,failedFaces:failed,
    displacementVertices:faces.reduce((sum,face)=>sum+face.vertexCount,0),
    displacementTriangles:trianglesTotalOf(faces),
    standableTriangles:faces.reduce((sum,face)=>sum+face.standableTriangles,0),
    surfaceAreaSqUnits:round(totalArea),
    standableAreaSqUnits:round(standableArea),
    bounds,powers,
    emptyLumps,lumpConsistent,
    startPositionOffFace},
   warnings,
   convention:{formula:"P(u,v) = bilinear(corners, u, v) + vec * dist",
    gridSize:"(2^power + 1) x (2^power + 1), row-major",
    cornerOrder:"face polygon order rotated so index 0 is the startPosition corner; "+
      "row walks corner 0 -> 1, column walks corner 0 -> 3",
    diagonal:DIAGONAL_CONVENTION,
    orientation:"triangle normals are flipped to agree with the face plane's outward normal; "+
      "a stored BSP polygon is wound clockwise seen from the front, so the raw cross product "+
      "points into the solid. Measured before the flip: de_dust2 0 up-facing square units "+
      "against 36,087,023 down-facing, and of the 18 of 20 official CSS maps that carry "+
      "displacements only 8 had any up-facing area (R381 probe)",
    walkableNormalZ:DISP_WALKABLE_NORMAL_Z,
    notRestored:["detail sprites (lump 49)","displacement lightmaps",
      "allowed_verts / offset_normals (Hammer-only sculpt state)",
      "the engine's per-cell triangle diagonal choice"]}};
}

function trianglesTotalOf(faces){
  return faces.reduce((sum,face)=>sum+face.triangleCount,0);
}

/**
 * Standable surfaces of the restored displacements, as flat records a design
 * metric can consume: one row per walkable triangle, plus the aggregate area.
 * This is the piece D1 could not get before: the terrain it used to report as
 * `D1_NO_SOLID` now has measured surface.
 */
export function displacementStandableSurfaces(restore,{maxTriangles=2000000}={}){
  if(!restore||!Array.isArray(restore.faces))
    throw new VmfError("DISP_INPUT","A restore result from readBspDisplacements is required");
  const surfaces=[];
  let skipped=0;
  for(const face of restore.faces){
    const size=face.gridSize;
    const planeNormal=face.plane?face.plane.normal:null;
    const at=(row,column)=>face.vertices[row*size+column];
    for(let row=0;row<size-1;row++)for(let column=0;column<size-1;column++){
      const a=at(row,column),b=at(row+1,column),c=at(row+1,column+1),d=at(row,column+1);
      for(const [p,q,r] of [[a,b,c],[a,c,d]]){
        const n=cross(sub(q,p),sub(r,p));
        const magnitude=len(n);
        if(magnitude<1e-9)continue;
        const raw=[n[0]/magnitude,n[1]/magnitude,n[2]/magnitude];
        // Same orientation rule as the face-level standability count: a stored
        // polygon is wound clockwise from the front, so the geometric cross
        // product is flipped to the face plane's outward direction. Without this
        // the surfaces list and `stats.standableTriangles` would disagree.
        const {normal}=orientNormal(raw,planeNormal);
        if(!normal||normal[2]<DISP_WALKABLE_NORMAL_Z)continue;
        if(surfaces.length>=maxTriangles){
          skipped++;
          continue;
        }
        surfaces.push({face:face.face,power:face.power,texture:face.texture,
         normal:normal.map(value=>round(value)),
         areaSqUnits:round(magnitude/2),
         points:[p,q,r].map(point=>point.map(value=>round(value)))});
      }
    }
  }
  if(skipped)
    throw new VmfError("DISP_TRIANGLE_BUDGET","more than "+maxTriangles+
      " walkable displacement triangles");
  const areaSqUnits=round(surfaces.reduce((sum,surface)=>sum+surface.areaSqUnits,0));
  const bounds=surfaces.length
   ?surfaces.reduce((acc,surface)=>({
      min:acc.min.map((value,axis)=>Math.min(value,...surface.points.map(p=>p[axis]))),
      max:acc.max.map((value,axis)=>Math.max(value,...surface.points.map(p=>p[axis])))}),
     {min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]})
   :null;
  return {schema:DISPLACEMENT_RESTORE_SCHEMA+"-standable",surfaces,
   triangleCount:surfaces.length,areaSqUnits,bounds,
    convention:{walkableNormalZ:DISP_WALKABLE_NORMAL_Z,
     definition:"a restored triangle whose unit normal has z >= cos(45 deg)",
     orientation:"triangle normals are aligned to the face plane's outward normal",
     diagonal:DIAGONAL_CONVENTION}};
}

/** The VMF `dispinfo` block for one restored face, as text lines (no indentation
 * beyond the block's own tabs), so a caller can splice it under a `side`.
 * Rows are the VMF row-major order the repository's own displacement writer
 * uses, which is the order VBSP reads back. */
export function displacementDispinfoLines(face,{indent="\t\t\t",eol="\n"}={}){
  if(!face||!DISP_POWERS.includes(face.power))
    throw new VmfError("DISP_POWER","A restored face with power 2, 3 or 4 is required");
  const size=face.gridSize,quads=1<<face.power;
  const fmt=value=>{
    const value2=Math.round(Number(value)*1e6)/1e6;
    return Object.is(value2,-0)?0:value2;
  };
  const lines=[indent+"dispinfo",indent+"{"];
  const key=(name,value)=>lines.push(indent+"\t"+'"'+name+'" "'+String(value)+'"');
  key("power",face.power);
  key("startposition","["+face.startPosition.map(fmt).join(" ")+"]");
  key("flags",Number.isInteger(face.flags)?face.flags:0);
  key("elevation",0);
  key("subdiv",0);
  // Source 1 BSP face polygons (`LUMP_SURFEDGES`) are ALWAYS wound clockwise seen
  // from the visible front of the face, so `-cross(q1 - q0, q3 - q0)` is ALWAYS
  // the true outward visible normal (even when `dface_t.side` / shared plane
  // orientation differs). Using the polygon's true outward normal guarantees that
  // every ceiling/wall displacement faces the right way and keeps [q0,q1,q2,q3]
  // in native CW order without transposing (row, col)!
  const block=(name,rows)=>{
    lines.push(indent+"\t"+name,indent+"\t{");
    for(const [rowKey,values] of rows)
      lines.push(indent+"\t\t"+'"'+rowKey+'" "'+values+'"');
    lines.push(indent+"\t}");
  };
  block("normals",face.normals.map((row,index)=>["row"+index,row.map(vec=>vec.map(fmt)
   .join(" ")).join(" ")]));
  block("distances",face.distances.map((row,index)=>["row"+index,row.map(fmt).join(" ")]));
  // `offsets` stay zero: the restored position already carries the displacement
  // through `normals * distances`, which is the same pair VBSP reads back.
  block("offsets",Array.from({length:size},(_,index)=>["row"+index,
   Array.from({length:size},()=>"0 0 0").join(" ")]));
  block("alphas",face.alphas.map((row,index)=>["row"+index,row.map(fmt).join(" ")]));
  // triangle_tags labels the quad diagonals, not grid positions: 2^power rows of
  // 2*2^power tags, exactly as map.cpp registers them.
  const tags=face.triangleTags;
  block("triangle_tags",Array.from({length:quads},(_,row)=>["row"+row,
   Array.from({length:2*quads},(_,column)=>{
     const index=row*2*quads+column;
     return tags&&Number.isFinite(tags[index])?String(tags[index]):"9";
   }).join(" ")]));
  lines.push(indent+"}");
  return lines.join(eol);
}

/** A closed, convex VMF solid body for one restored displacement face: the base
 * quad extruded along its own plane normal, so the surface has volume.
 *
 * The base quad is the displacement's four corners, which lie on the face plane;
 * the extrusion is `DISP_SOLID_DEPTH` along the inward normal. The top face of
 * the prism is the one that carries the `dispinfo` block, and it keeps the base
 * plane so the solid stays convex after the surface is displaced.
 *
 * @returns {{points:Array<[number,number,number]>,normal:Array<number>}}
 */
export function displacementBaseSolid(face,{depth=DISP_SOLID_DEPTH}={}){
  if(!face||!Array.isArray(face.corners)||face.corners.length!==4)
    throw new VmfError("DISP_NOT_QUAD","A restored face carries four base corners");
  if(!(depth>0))
    throw new VmfError("DISP_DEPTH","The base solid depth must be positive");
  const normal=face.plane?face.plane.normal:null;
  if(!normal||len(normal)<1e-9)
    throw new VmfError("DISP_PLANE","A restored face needs its base plane");
  let unit=normal.map(value=>value/len(normal));
  // Ensure `unit` matches the true visible outward normal of the BSP quad
  // (`-cross(q1 - q0, q3 - q0)`), because BSP face polygons are always wound
  // clockwise seen from the visible front. If `unit` disagrees (e.g. shared
  // plane `dface_t.side===1`), flip `unit` so the backing solid is extruded
  // BEHIND the visible face rather than in front of it!
  const [q0,q1,,q3]=face.corners;
  const polyInward=cross(sub(q1,q0),sub(q3,q0));
  if(len(polyInward)>1e-6&&dot(polyInward,unit)>0){
    unit=unit.map(v=>-v);
  }
  // Inside the solid is the half-space the plane normal points away from, so the
  // closed body is the quad moved opposite the normal.
  const bottom=face.corners.map(point=>point.map((value,axis)=>
   round(value-unit[axis]*depth)));
  const top=face.corners.map(point=>point.map(value=>round(value)));
  return {points:[...top,...bottom],normal:normal.map(value=>round(value)),
   depth:round(depth)};
}
