import {existsSync,lstatSync,openSync,readSync,closeSync} from "node:fs";
import {join} from "node:path";
import {digest,VmfError} from "./vmf-lossless.mjs";
import {verifyInstalledFurnitureModel} from "./source-installed-furniture.mjs";
import {indexValveVpkDirectory} from "./source-vpk-asset-audit.mjs";
const fail=(code,msg)=>{throw new VmfError(code,msg);};
const extensions=[".mdl",".vvd",".dx90.vtx",".phy"];
function area(buf,at,size,count=1){
 if(!Number.isSafeInteger(at)||at<0||!Number.isSafeInteger(size)||size<1||
    !Number.isSafeInteger(count)||count<1||count>65536||
    at>buf.length||size>Math.floor((buf.length-at)/count))
  fail("NATIVE_MESH_BOUNDS","Valve binary pointer outside verified archive bytes");
 return at;
}
function i32(b,p){area(b,p,4);return b.readInt32LE(p);}
function u16(b,p){area(b,p,2);return b.readUInt16LE(p);}
function u32(b,p){area(b,p,4);return b.readUInt32LE(p);}
function pOffset(b,base,relative,unit,count){
 if(!Number.isSafeInteger(base)||relative<0)
  fail("NATIVE_MESH_POINTER","Invalid structure-relative native pointer");
 return area(b,base+relative,unit,count);
}
function fullComponent(root,reference){
 if(reference.bytes<48||reference.bytes>8*1024*1024)
  fail("NATIVE_MESH_BUDGET","Bounded real Source asset only");
 const full=join(root,reference.archive);
 if(!existsSync(full))fail("NATIVE_MESH_ARCHIVE","Source archive not installed");
 const s=lstatSync(full);
 if(!s.isFile()||s.isSymbolicLink()||
    reference.offset>s.size||reference.bytes>s.size-reference.offset)
  fail("NATIVE_MESH_ARCHIVE","Unexpected archive file or bounds");
 const buf=Buffer.alloc(reference.bytes),fd=openSync(full,"r");
 try{
  if(readSync(fd,buf,0,buf.length,reference.offset)!==buf.length)
   fail("NATIVE_MESH_READ","Source native archive read incomplete");
 }finally{closeSync(fd);}
 return buf;
}
function crc32(buf){
 let n=0xffffffff;
 for(const byte of buf){
  n^=byte;
  for(let i=0;i<8;i++)n=(n>>>1)^((n&1)?0xedb88320:0);
 }
 return (n^0xffffffff)>>>0;
}
function gatherRealArchiveFiles(info){
 const root=info.installedArchiveRoot,stem=info.modelPath.slice(0,-4),
  refs=Object.fromEntries(Object.entries(info.archiveEntries).map(([ext,ref])=>[ext,ref])),
  src=info.gameSource==="css"?"cstrike_pak":"garrysmod",
  entries=indexValveVpkDirectory(join(root,src+"_dir.vpk"),{
   wanted:extensions.map(ext=>stem+ext)}).found,
  result={};
 for(const ext of extensions){
  const ref=refs[ext],entry=entries.find(x=>x.path===stem+ext);
  if(!ref||!entry||entry.archiveIndex!==ref.archiveIndex||
     entry.offset!==ref.offset||entry.entryLength!==ref.bytes||entry.preloadBytes!==0)
   fail("NATIVE_MESH_ASSET_CONFLICT","Game VPK tree and full archive byte location disagree");
  const raw=fullComponent(root,ref);
  if(crc32(raw)!==entry.crc32)fail("NATIVE_MESH_ASSET_CRC","Archive bytes fail Valve VPK tree CRC32");
  result[ext]={raw,sha256:digest(raw),crc32:entry.crc32};
 }
 return result;
}
function readVertices(vvd){
 if(vvd.toString("ascii",0,4)!=="IDSV"||i32(vvd,4)!==4)
  fail("NATIVE_MESH_VVD","Unexpected Valve VVD");
 const lodCount=i32(vvd,12),vertexCount=i32(vvd,16),
  numFixups=i32(vvd,48),fixupStart=i32(vvd,52),vertexStart=i32(vvd,56);
 if(lodCount<1||lodCount>8||vertexCount<3||vertexCount>120000||
    numFixups<0||numFixups>8192)
  fail("NATIVE_MESH_VVD_BUDGET","Invalid LOD vertex or fixup count");
 const lodCounts=Array.from({length:lodCount},(_,i)=>i32(vvd,16+i*4));
 if(lodCounts[0]!==vertexCount||lodCounts.some((n,i)=>
   n<0||n>vertexCount||(i>0&&n>lodCounts[i-1])))
  fail("NATIVE_MESH_VVD_LOD_COUNT","Invalid VVD LOD vertex inventory");
 area(vvd,vertexStart,48,vertexCount);
 // VTX uses reconstructed mesh order, not the LOD-sorted on-disk VVD.
 // Verify complete, unique mapping before using any original mesh index.
 const reorder=[];
 if(numFixups){
  area(vvd,fixupStart,12,numFixups);
  const seen=new Uint8Array(vertexCount),counts=new Array(lodCount).fill(0);
  for(let i=0;i<numFixups;i++){
   const at=fixupStart+i*12,lod=i32(vvd,at),
    first=i32(vvd,at+4),count=i32(vvd,at+8);
   if(lod<0||lod>=lodCount||first<0||count<1||
      first>vertexCount-count||reorder.length>vertexCount-count)
    fail("NATIVE_MESH_VVD_FIXUP_RANGE","Invalid VVD fixup range");
   for(let j=0;j<count;j++){
    const raw=first+j;
    if(seen[raw])fail("NATIVE_MESH_VVD_FIXUP_DUPLICATE","Overlapping VVD fixup ranges");
    seen[raw]=1;
    reorder.push(raw);
   }
   for(let root=0;root<=lod;root++)counts[root]+=count;
  }
  if(reorder.length!==vertexCount||seen.some(n=>n!==1)||
     counts.some((n,i)=>n!==lodCounts[i]))
   fail("NATIVE_MESH_VVD_FIXUP_COVERAGE","Fixups disagree with VVD LOD counts");
 }else for(let i=0;i<vertexCount;i++)reorder.push(i);
 const verts=[],texcoords=[];
 for(let j=0;j<vertexCount;j++){
  const start=vertexStart+reorder[j]*48,pos=start+16,
   point=[0,1,2].map(k=>vvd.readFloatLE(pos+4*k));
  if(point.some(v=>!Number.isFinite(v)||Math.abs(v)>4096))
   fail("NATIVE_MESH_VERTEX","Nonfinite or out-of-range installed geometry");
  const uv=[vvd.readFloatLE(start+40),vvd.readFloatLE(start+44)];
  if(uv.some(v=>!Number.isFinite(v)))
   fail("NATIVE_MESH_UV","Nonfinite Source native UV coordinate");
  verts.push(point);
  texcoords.push(uv);
 }
 return {vertices:verts,texcoords,vertexCount,lodCount,
  numFixups,fixupValidated:!!numFixups,baseVertexDataOffset:vertexStart};
}
function walkTris(mdl,vtx,vertexCount,{body=0}={}){
 if(mdl.toString("ascii",0,4)!=="IDST"||
    ![44,45,48,49].includes(i32(mdl,4))||i32(mdl,76)!==mdl.length||
    i32(vtx,0)!==7||u32(vtx,16)!==u32(mdl,8))
  fail("NATIVE_MESH_HEADER","Inconsistent Source MDL and VTX binaries");
 if(!Number.isInteger(body)||body<0||body>32767)
  fail("NATIVE_MESH_BODY_VALUE","Bodygroup selection must be a bounded nonnegative integer");
 const bodyParts=i32(mdl,232),mdlbOff=i32(mdl,236),
  vtxBodyParts=i32(vtx,28),vtxbOff=i32(vtx,32),allTriangles=[],
  triangleMaterialIndices=[];
 if(bodyParts<1||bodyParts>16||bodyParts!==vtxBodyParts)
  fail("NATIVE_MESH_BODYGROUP","Inconsistent bodypart tables");
 area(mdl,mdlbOff,16,bodyParts);
 area(vtx,vtxbOff,8,bodyParts);
 let stripsRead=0,groupCount=0;
 const bodySelections=[];
 for(let bi=0;bi<bodyParts;bi++){
  const mb=mdlbOff+bi*16,tb=vtxbOff+bi*8;
  const numModels=i32(mdl,mb+4),numOptModels=i32(vtx,tb),
   base=i32(mdl,mb+8);
  if(numModels<1||numModels>16||numModels!==numOptModels||base<1)
   fail("NATIVE_MESH_BODYGROUP","Invalid MDL/VTX alternatives or body stride");
  const selected=Math.floor(body/base)%numModels;
  const modelArray=pOffset(mdl,mb,i32(mdl,mb+12),148,numModels),
   optArray=pOffset(vtx,tb,i32(vtx,tb+4),8,numModels),
   model=modelArray+selected*148,tmodel=optArray+selected*8,
   vertexBase=i32(mdl,model+84);
  bodySelections.push({bodypart:bi,selected,alternatives:numModels,base});
  if(vertexBase<0||vertexBase%48!==0)
   fail("NATIVE_MESH_MDL_VERTEX_BASE","MDL model offset is not VVD aligned");
  const numMesh=i32(mdl,model+72),
   modelVerts=i32(mdl,model+80),meshOffset=i32(mdl,model+76);
  const lodCount=i32(vtx,tmodel);
  if(lodCount<1||lodCount>8)
   fail("NATIVE_MESH_VTX_LOD","Bad optimized Source LOD count");
  const lod=pOffset(vtx,tmodel,i32(vtx,tmodel+4),12,1);
  const optimizedMeshes=i32(vtx,lod);
  if(optimizedMeshes!==numMesh)
   fail("NATIVE_MESH_LOD_MISMATCH","MDL and VTX mesh topology disagree");
  // Studio bodygroups may select a genuine empty submodel (e.g. no handle).
  if(numMesh===0&&modelVerts===0)continue;
  if(numMesh<1||numMesh>24||modelVerts<1||modelVerts>vertexCount)
   fail("NATIVE_MESH_MODEL_BUDGET","Bad model native mesh inventory");
  const meshes=pOffset(mdl,model,meshOffset,116,numMesh),
   tmeshes=pOffset(vtx,lod,i32(vtx,lod+4),9,numMesh);
  for(let mi=0;mi<numMesh;mi++){
   const mesh=meshes+mi*116,tm=tmeshes+mi*9,
    meshMaterialIndex=i32(mdl,mesh);
   if(meshMaterialIndex<0||meshMaterialIndex>127)
    fail("NATIVE_MESH_MATERIAL_INDEX","Original MDL mesh material index outside limit");
   if(i32(mdl,mesh+4)!==model-mesh)
    fail("NATIVE_MESH_MODEL_POINTER","MDL mesh owner backpointer mismatch");
   const meshVerts=i32(mdl,mesh+8),meshStart=i32(mdl,mesh+12);
   if(meshVerts<3||meshStart<0||meshStart+meshVerts>modelVerts)
    fail("NATIVE_MESH_MDL_MESH_RANGE","Bad Source mesh vertex range");
   const groupCountHere=i32(vtx,tm);
   if(groupCountHere<1||groupCountHere>32)
    fail("NATIVE_MESH_GROUP_BUDGET","Unsupported VTX stripgroup count");
   const groups=pOffset(vtx,tm,i32(vtx,tm+4),25,groupCountHere);
   for(let gi=0;gi<groupCountHere;gi++){
    if(++groupCount>128)fail("NATIVE_MESH_GROUP_BUDGET","Too many real VTX strip groups");
    const gr=groups+gi*25;
    const nv=i32(vtx,gr),nidx=i32(vtx,gr+8),
     ns=i32(vtx,gr+16);
    if(nv<3||nv>16000||nidx<3||nidx>60000||
       ns<1||ns>1024)
     fail("NATIVE_MESH_STRIP_BUDGET","Unsupported Source VTX group inventory");
    const verts=pOffset(vtx,gr,i32(vtx,gr+4),9,nv),
      indices=pOffset(vtx,gr,i32(vtx,gr+12),2,nidx),
      strips=pOffset(vtx,gr,i32(vtx,gr+20),27,ns);
    const mapped=[];
    for(let j=0;j<nv;j++){
     const original=u16(vtx,verts+j*9+4);
     if(original>=meshVerts)
      fail("NATIVE_MESH_VTX_ORIG_VERTEX","VTX original mesh vertex outside owning mesh");
     const global=vertexBase/48+meshStart+original;
     if(global>=vertexCount)fail("NATIVE_MESH_VVD_VERTEX","VTX references absent VVD vertex");
     mapped.push(global);
    }
    for(let si=0;si<ns;si++){
     if(++stripsRead>2048)fail("NATIVE_MESH_STRIP_BUDGET","Too many strips");
     const strip=strips+si*27,cnt=i32(vtx,strip),idxStart=i32(vtx,strip+4),
      vertCnt=i32(vtx,strip+8),vertStart=i32(vtx,strip+12),
      flag=vtx.readUInt8(strip+18);
     if(cnt<3||cnt>60000||idxStart<0||idxStart+cnt>nidx||
        vertCnt<3||vertStart<0||vertStart+vertCnt>nv||
        ![1,2].includes(flag))
      fail("NATIVE_MESH_STRIP_INVALID","Unsupported/invalid native tristrip layout");
     if(flag===1&&cnt%3!==0)
      fail("NATIVE_MESH_TRILIST","Native tri-list must divide into triples");
     const use=k=>{
      const local=u16(vtx,indices+(idxStart+k)*2);
      if(local>=nv||local<vertStart||local>=vertStart+vertCnt)
       fail("NATIVE_MESH_INDEX","Native index outside strip's group vertices");
      return mapped[local];
     };
     const push=(a,b,c)=>{
      if(a===b||b===c||a===c)return;
      allTriangles.push([a,b,c]);
      triangleMaterialIndices.push(meshMaterialIndex);
      if(allTriangles.length>140000)
       fail("NATIVE_MESH_TRIANGLE_BUDGET","Too many full installed model triangles");
     };
     if(flag===1)
      for(let ti=0;ti<cnt;ti+=3)push(use(ti),use(ti+1),use(ti+2));
     else
      for(let ti=0;ti<cnt-2;ti++){
       const a=use(ti),b=use(ti+1),c=use(ti+2);
       if(ti%2)push(c,b,a);else push(a,b,c);
      }
    }
   }
  }
 }
 if(allTriangles.length<4)
  fail("NATIVE_MESH_EMPTY","Actual installed Source triangles not proven");
 return {triangles:allTriangles,triangleMaterialIndices,
  stripCount:stripsRead,stripGroupCount:groupCount,bodySelections,body};
}
/** Decode REAL LOD0 model-space geometry from audited MDL/VVD/VTX bytes.
 * Does not claim materials, flexes, animation, dynamic bone pose or PHY solids.
 */
export function inspectInstalledFurnitureMesh(modelPath){
 const verified=verifyInstalledFurnitureModel(modelPath),
  files=gatherRealArchiveFiles(verified),
  mdl=files[".mdl"].raw,vvd=files[".vvd"].raw,vtx=files[".dx90.vtx"].raw;
 const checksum=u32(mdl,8);
 if([u32(vvd,8),u32(vtx,16),u32(files[".phy"].raw,12)].some(v=>v!==checksum))
  fail("NATIVE_MESH_CHECKSUM","VPK model and sidecars do not match");
 const pool=readVertices(vvd),topology=walkTris(mdl,vtx,pool.vertexCount);
 const bounds={min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]};
 const used=new Set(topology.triangles.flat());
 const invalidUvVertexCount=[...used].filter(index=>
  pool.texcoords[index].some(n=>!Number.isFinite(n)||Math.abs(n)>64)).length;
 for(const index of used)for(let k=0;k<3;k++){
  bounds.min[k]=Math.min(bounds.min[k],pool.vertices[index][k]);
  bounds.max[k]=Math.max(bounds.max[k],pool.vertices[index][k]);
 }
 if(bounds.min.some((v,k)=>!Number.isFinite(v)||!Number.isFinite(bounds.max[k])||
   Math.abs(v)>4096||Math.abs(bounds.max[k])>4096))
  fail("NATIVE_MESH_GEOMETRY","Unbounded actual model triangles");
 return {schema:"source1-real-steam-vpk-lod0-model-mesh-r51-v1",
  modelPath,source:verified.gameSource,mdlVersion:verified.mdlVersion,
  studioChecksum:checksum,sourceVpkChecksums:{
   mdl:files[".mdl"].sha256,vvd:files[".vvd"].sha256,
   vtx:files[".dx90.vtx"].sha256,phy:files[".phy"].sha256},
  bodyParts:i32(mdl,232),selectedBodygroupModel:0,lod:0,stripGroups:topology.stripGroupCount,
  strips:topology.stripCount,vertexCount:pool.vertexCount,
  referencedVertexCount:used.size,triangleCount:topology.triangles.length,
  invalidUvVertexCount,
  modelSpaceBounds:bounds,mdlHeaderHull:verified.actualSourceHull,
  vertices:pool.vertices,texcoords:pool.texcoords,triangles:topology.triangles,
  actualGameRenderingAndCSMountUnverified:true,materialAndSkinUnverified:true,
  boneAnimationUnverified:true,fullPhyCollisionUnverified:true,
  noModelAssetsWritten:true,actualAssetDataNotIllustrative:true};
}
export function inspectModelBuffersForTesting(mdl,vvd,vtx,{body=0}={}){
 if(![mdl,vvd,vtx].every(x=>Buffer.isBuffer(x)))
  fail("NATIVE_MESH_INPUT","Raw model binary buffers required");
 const pool=readVertices(vvd);
 return {pool,topology:walkTris(mdl,vtx,pool.vertexCount,{body})};
}
