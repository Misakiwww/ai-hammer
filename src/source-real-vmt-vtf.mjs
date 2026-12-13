import {existsSync,lstatSync,openSync,readSync,closeSync} from "node:fs";
import {join} from "node:path";
import {deflateSync} from "node:zlib";
import {digest,VmfError} from "./vmf-lossless.mjs";
import {indexValveVpkDirectory} from "./source-vpk-asset-audit.mjs";
import {resolveGameSubpath} from "./steam-paths.mjs";
const root=resolveGameSubpath("Counter-Strike Source","cstrike");
const sourceDir=join(root,"cstrike_pak_dir.vpk");
const approved=Object.freeze({
 "models/props/cs_office/sofa.mdl":{vmt:"materials/models/props/cs_office/sofa.vmt",texture:"materials/models/props/cs_office/sofa.vtf"},
 "models/props/cs_office/table_coffee.mdl":{vmt:"materials/models/props/cs_office/table_coffee.vmt",texture:"materials/models/props/cs_office/table_coffee.vtf"}
});
const err=(c,m)=>{throw new VmfError(c,m);};
const pngSignature=Buffer.from([137,80,78,71,13,10,26,10]);
export function crc32(value){
 let n=0xffffffff;
 for(const octet of value){
  n^=octet;
  for(let j=0;j<8;j++)n=(n>>>1)^((n&1)?0xedb88320:0);
 }
 return (n^0xffffffff)>>>0;
}
function vpkFile(path){
 const result=indexValveVpkDirectory(sourceDir,{wanted:[path]}).found;
 if(result.length!==1||result[0].path!==path)
  err("REAL_MATERIAL_VPK_ENTRY","Explicitly approved Source material not present in installed VPK");
 const r=result[0];
 if(r.preloadBytes!==0||r.archiveIndex>255||r.entryLength<12||r.entryLength>2*1024*1024)
  err("REAL_MATERIAL_ARCHIVE_REF","Unsupported VPK material storage layout");
 const shard=join(root,"cstrike_pak_"+String(r.archiveIndex).padStart(3,"0")+".vpk");
 if(!existsSync(shard))err("REAL_MATERIAL_ARCHIVE","Installed VPK archive missing");
 const stat=lstatSync(shard);
 if(!stat.isFile()||stat.isSymbolicLink()||r.offset>stat.size||r.entryLength>stat.size-r.offset)
  err("REAL_MATERIAL_ARCHIVE_BOUNDS","Invalid Source material archive range");
 const bytes=Buffer.alloc(r.entryLength),fd=openSync(shard,"r");
 try{
  if(readSync(fd,bytes,0,bytes.length,r.offset)!==bytes.length)
   err("REAL_MATERIAL_ARCHIVE_READ","VPK material incomplete");
 }finally{closeSync(fd);}
 if(crc32(bytes)!==r.crc32)err("REAL_MATERIAL_CRC","Material VPK CRC mismatch");
 return {bytes,sha256:digest(bytes),vpkShard:r.archiveIndex,crc32:r.crc32};
}
function rgb565(n){
 return [((n>>>11)&31)*255/31,((n>>>5)&63)*255/63,(n&31)*255/31].map(Math.round);
}
export function decodeValveDxt1(bytes,width,height){
 if(!Buffer.isBuffer(bytes)||![width,height].every(n=>Number.isInteger(n)&&
   n>=4&&n<=1024&&n%4===0)||bytes.length!==width*height/2)
  err("REAL_MATERIAL_DXT1_BOUNDS","Bounded block aligned DXT1 source bytes required");
 const dest=Buffer.alloc(width*height*4);
 for(let by=0;by<height/4;by++)for(let bx=0;bx<width/4;bx++){
  const at=(by*width/4+bx)*8,c0=bytes.readUInt16LE(at),
   c1=bytes.readUInt16LE(at+2),bits=bytes.readUInt32LE(at+4),
   first=rgb565(c0),second=rgb565(c1),
   colors=[[...first,255],[...second,255]];
  if(c0>c1){
   colors.push([0,1,2].map(k=>Math.round((2*first[k]+second[k])/3)).concat(255));
   colors.push([0,1,2].map(k=>Math.round((first[k]+2*second[k])/3)).concat(255));
  }else{
   colors.push([0,1,2].map(k=>Math.round((first[k]+second[k])/2)).concat(255));
   colors.push([0,0,0,0]);
  }
  for(let y=0;y<4;y++)for(let x=0;x<4;x++){
   const idx=(bits>>>((y*4+x)*2))&3,c=colors[idx],
    out=((by*4+y)*width+bx*4+x)*4;
   for(let k=0;k<4;k++)dest[out+k]=c[k];
  }
 }
 return dest;
}
function pngChunk(type,data){
 const name=Buffer.from(type,"ascii"),length=Buffer.alloc(4);
 length.writeUInt32BE(data.length,0);
 const body=Buffer.concat([name,data]),crc=Buffer.alloc(4);
 crc.writeUInt32BE(crc32(body),0);
 return Buffer.concat([length,body,crc]);
}
export function encodeRgbaPng(rgba,width,height){
 if(!Buffer.isBuffer(rgba)||rgba.length!==width*height*4||
   !Number.isInteger(width)||!Number.isInteger(height)||width<4||height<4||
   width>1024||height>1024)err("REAL_MATERIAL_PNG_BOUNDS","RGBA image size invalid");
 const ihdr=Buffer.alloc(13);
 ihdr.writeUInt32BE(width,0);ihdr.writeUInt32BE(height,4);
 ihdr[8]=8;ihdr[9]=6;
 const scan=Buffer.alloc(height*(1+width*4));
 for(let y=0;y<height;y++)rgba.copy(scan,y*(1+width*4)+1,y*width*4,(y+1)*width*4);
 return Buffer.concat([pngSignature,pngChunk("IHDR",ihdr),
  pngChunk("IDAT",deflateSync(scan,{level:6})),pngChunk("IEND",Buffer.alloc(0))]);
}
export function inspectVtfDxt1(bytes){
 if(!Buffer.isBuffer(bytes)||bytes.length<80||bytes.length>2*1024*1024||
   bytes.toString("ascii",0,4)!=="VTF\u0000")
  err("REAL_MATERIAL_VTF_HEADER","Invalid VTF file");
 const major=bytes.readUInt32LE(4),minor=bytes.readUInt32LE(8),
  hlen=bytes.readUInt32LE(12),width=bytes.readUInt16LE(16),
  height=bytes.readUInt16LE(18),flags=bytes.readUInt32LE(20),
  frames=bytes.readUInt16LE(24),depth=minor>=2?bytes.readUInt16LE(63):1,
  hiFormat=bytes.readInt32LE(52),mipCount=bytes.readUInt8(56),
  lowFormat=bytes.readInt32LE(57),lw=bytes.readUInt8(61),lh=bytes.readUInt8(62);
 if(major!==7||![1,2].includes(minor)||hlen<64||hlen>256||
    width<4||height<4||width>1024||height>1024||
    (width&(width-1))!==0||(height&(height-1))!==0||
    width%4!==0||height%4!==0||frames!==1||depth!==1||
    hiFormat!==13||lowFormat!==13||
    lw!==16||lh!==16||mipCount<1||mipCount>11||
    hlen+128>=bytes.length)
  err("REAL_MATERIAL_VTF_UNSUPPORTED","Only verified single-frame DXT1 Source textures");
 const sizes=[];
 for(let level=mipCount-1;level>=0;level--){
  const w=Math.max(4,width>>>level),h=Math.max(4,height>>>level);
  sizes.push(w*h/2);
 }
 const topOffset=hlen+128+sizes.slice(0,-1).reduce((a,b)=>a+b,0);
 if(topOffset+width*height/2!==bytes.length)
  err("REAL_MATERIAL_VTF_MIP_OFFSETS","VTF full actual mip-chain storage inconsistent");
 const rgba=decodeValveDxt1(bytes.subarray(topOffset),width,height),
  png=encodeRgbaPng(rgba,width,height);
 return {schema:"source-vtf-real-installed-dxt1-r52",major,minor,width,height,
  mipCount,format:"DXT1",actualTopMipOffset:topOffset,
  decodedRgbaSha256:digest(rgba),pngSha256:digest(png),
  pngDataUrl:"data:image/png;base64,"+png.toString("base64"),
  noEnvCubemapReflectionApplied:true,noRuntimeMaterialShader:true};
}
function vmtBasetexture(bytes){
 const src=bytes.toString("utf8");
 if(src.length>8192||!/^\s*"?(?:VertexLitGeneric)"?\s*\{/i.test(src))
  err("REAL_MATERIAL_VMT_SHADER","Expected installed Valve VertexLitGeneric material");
 const withoutComments=src.replace(/\/\/[^\r\n]*/g,"");
 const match=withoutComments.match(/"\$basetexture"\s*"([^"]+)"/i);
 if(!match)err("REAL_MATERIAL_VMT_BASE","Material has no explicit baseline texture");
 const path=match[1].replace(/\\/g,"/").toLowerCase();
 if(!/^[a-z0-9_/-]+$/.test(path)||path.includes(".."))
  err("REAL_MATERIAL_VMT_PATH","Untrusted referenced texture path");
 return "materials/"+path+".vtf";
}
/** Only original CS:S materials proven by Source game VPK CRC32 and MDL paths.
 * Returns actual top-mip VTF colors; shaders/envmap/PHY are not simulated.
 */
export function inspectInstalledCssModelMaterial(modelPath){
 const known=approved[modelPath];
 if(!known)err("REAL_MATERIAL_NOT_ALLOWED","Unapproved Source model material");
 const mat=vpkFile(known.vmt),reference=vmtBasetexture(mat.bytes);
 if(reference!==known.texture)
  err("REAL_MATERIAL_VMT_RESOLVE","Actual VMT base texture differs from reviewed dependency");
 const vtf=vpkFile(reference),decoded=inspectVtfDxt1(vtf.bytes);
 return {schema:"source1-real-css-vmt-vtf-color-image-r52",
  modelPath,vmtPath:known.vmt,baseTexturePath:reference,
  vmtSha256:mat.sha256,vtfSha256:vtf.sha256,
  vmtArchiveIndex:mat.vpkShard,vtfArchiveIndex:vtf.vpkShard,
  rawSteamGameAssetCrc32:true,materialShader:"VertexLitGeneric",
  actualTexture:decoded,
  texelUvsFromVvdToBeApplied:true,gameMountUnverified:true,
  specularReflectionsEnvmapUnverified:true,materialsNotEdited:true};
}
export const availableCssMaterialModels=Object.freeze(Object.keys(approved));
