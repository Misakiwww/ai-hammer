#!/usr/bin/env node
/** HB-039 / R388: multi-view offline render for the modern villa, built for
 * independent art review.
 *
 * What this actually reads (nothing here is a placeholder):
 *   - world polygons + texinfo UVs from the compiled BSP (reusing R350's
 *     `buildBspWorld` polygon decode, adding the per-face texinfo/lightmap
 *     fields it deliberately drops);
 *   - real VTF textures: the material's own VMT is resolved through the
 *     installed VPK and its `$basetexture` is followed, so `GM_CONSTRUCT/
 *     FLATGRASS` picks up `gm_construct/grass1` rather than a file that does
 *     not exist. `inspectVtfDxt1` decodes the VTF when it fits that function's
 *     verified window; the wider real cases (512x256, DXT5 glass, 2048x2048
 *     grass) go through a bounded top-mip DXT sampler that records which path
 *     produced the pixels. Either way the bytes are the installed ones and a
 *     material that truly cannot be decoded says so instead of faking a colour;
 *   - real baked lighting when the BSP has it: lump 8 decoded as RGBE32 exactly
 *     as SDK mathlib does (`c * 2^exponent / 255`), sampled per vertex through
 *     the face's own `LightmapVecs`, with `(w+1)*(h+1)` samples per face. A map
 *     compiled without VRAD (`fixtures/compiled/*.bsp`) has an empty lump, and
 *     then the fallback is a warm/cool falloff synthesized from the map's own
 *     `light` / `light_spot` / `light_environment` entities -- labelled as such,
 *     never passed off as baked;
 *   - every prop, from VMF (`prop_static`, `prop_dynamic_override`,
 *     `prop_door_rotating`, ...) and from BSP static props (`sprp` game lump)
 *     plus BSP prop entities. Hulls come from the real MDL header; when the
 *     MDL is not reachable the hull comes from the measured table in the spec,
 *     and the substitution is recorded per prop instead of being hidden.
 *
 * The historical defect this exists to kill: the older viewer only ever drew
 * four hard-coded prop models, so most furniture was silently absent (or an
 * empty box) and a reviewer could not tell furniture from a hole in the map.
 * Here the prop list is closed over the input -- `propCoverage.missing` must
 * be empty -- and each prop is drawn as its yaw-rotated hull with a role
 * colour and an entity label.
 *
 * Deliberate non-goals, reported in `boundaries` instead of faked: envmap /
 * cubemap reflections, displacement tessellation, per-texel model shaders,
 * model VVD/VTX meshes (hull outline only), HDR tonemap parity with the
 * engine, and real-time shadows.
 */
import {existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync} from "node:fs";
import {basename, join, resolve} from "node:path";
import {digest, VmfError, parseVmf} from "./vmf-lossless.mjs";
import {BSP_LUMP, buildBspWorld, readBspLumpDirectory} from "./source-bsp-world-r350.mjs";
import {parseBspEntities} from "./source-bsp-world-r350.mjs";
import {decodeValveDxt1, inspectVtfDxt1} from "./source-real-vmt-vtf.mjs";
import {inspectSourceMdlHeader, locateAssetInValveVpk} from "./source-vpk-model.mjs";
/* The same audited MDL/VVD/VTX decoder the native mesh inspector uses. It is
 * imported rather than reimplemented so a change to the binary contract cannot
 * drift between the inspector and this renderer. */
import {inspectModelBuffersForTesting} from "./source-native-real-mesh.mjs";

export const VILLA_RENDER_SCHEMA = "villa-multiview-render-r388-v1";
export const VILLA_SCENE_SCHEMA = "villa-multiview-scene-r388-v1";
export const VILLA_RENDER_TOOL = "src/villa-multiview-render.mjs";
export const VILLA_TMP_PREFIX = "hb039-r388-";
export const VILLA_TEXTURE_GRID = 128;
export const VILLA_DEFAULT_WIDTH = 1920;
export const VILLA_DEFAULT_HEIGHT = 1080;
export const VILLA_MODES = Object.freeze(["textured", "flat"]);

/* ---------------------------------------------------------------- exposure */
/* Round-2's `x/(1+x)` put every visible interior value through a curve whose
 * slope collapses below 0.1, which is exactly where a VRAD lightmap lives: the
 * area-weighted geometric mean linear light of the art compile is 0.053, so a
 * normally-lit wall landed on byte 14 and the whole interior read as black.
 *
 * A single hard-coded gain cannot serve both modes either, because the two
 * carry radiance at scales ~60x apart: a VRAD-baked BSP bakes *irradiance*
 * into lump 8 (median ~0.004 linear), while this renderer's synthesized
 * fallback for a vis-only compile produces a normalised ~0.24. So exposure is
 * *measured* per build -- the scene's own area-weighted geometric mean of
 * albedo x light -- and the gain that puts that mean on a target mid-grey is
 * recorded in `scene.exposure` and the manifest. It is a deterministic function
 * of the input bytes, so the two-build determinism test still holds, and a
 * reviewer can see the number instead of trusting a magic constant.
 *
 * `VILLA_BOUNCE_RATIO` is the diffuse fill a compile with a real indirect pass
 * would have produced, expressed as a fraction of the measured mean so it stays
 * proportionate in both modes. It is a labelled constant, not sampled light. */
export const VILLA_INTERIOR_EXPOSURE_TARGET = 0.18;
/* Daylight is a different scene from a lit room: the sun plus sky surrounds an
 * exterior wall with roughly two orders of magnitude more radiance than a VRAD
 * interior bake, so one gain cannot serve both. Round-3 proved it -- the shared
 * x39.66 interior gain drove `exterior-south` white walls to 255 across 40% of
 * the frame. The exterior target is deliberately lower: it is the *highlight*
 * target, so a sunlit wall sits in the 200s with its facet shading intact
 * instead of clipping to flat white. */
export const VILLA_EXTERIOR_EXPOSURE_TARGET = 0.075;
export const VILLA_BOUNCE_RATIO = 0.12;
export const VILLA_EXPOSURE_GAIN_LIMITS = Object.freeze([0.02, 512]);
export const VILLA_GLASS_OPACITY = 0.38;
/* Dark lacquered furniture: `VertexLitGeneric` props such as
 * `furniture_desk01a` (linear albedo 0.0035) and `furnituredresser001a` (0.026)
 * are genuinely near-black in the game's own VTF bytes -- that is the authored
 * walnut, not a decode error. In the engine an `$env_cubemap` reflection and a
 * full bounce pass keep their grain readable; this renderer has neither, so a
 * flat multiply buries the wood at byte ~12 and it reads as burnt.
 *
 * The compensation lifts only the *albedo*, by a bounded amount, and only for
 * model materials already below `threshold`. It is recorded per material
 * (`albedoLift`) and summarised in the manifest, so a reviewer can see exactly
 * which textures were lifted and by how much rather than trusting a global
 * brightening.
 *
 * A pure multiply is NOT enough, and Round-5 measured why. These walnut VTFs are
 * not merely dark, they are extremely saturated: `furniture_desk01a` decodes to
 * sRGB [27,10,4], i.e. a red-minus-blue split of 23 at a byte value of 27. In
 * the engine the `$env_cubemap` reflection and the bounce pass add *neutral*
 * light on top, which is what keeps real walnut brown; this renderer has
 * neither, so scaling that triple just makes the red channel louder. Measured
 * through the shipped rasteriser at a 0.164 scene mean, the study desk covered
 * 20 420 px at mean RGB 95,22,2, with 99.6% of its lit pixels at >=70%
 * saturation -- i.e. still orange, exactly the "发橘" the art review named, and
 * 59% of its pixels were under luma 8, still "焦黑". So the lift is paired with
 * a *bounded neutral blend*: the darker the authored texture, the more of its
 * chroma is treated as a missing-reflection artefact rather than paint. The
 * blend preserves linear luminance exactly (mixing toward the texel's own luma
 * cannot change the luma), so it re-saturates nothing and brightens nothing. */
export const VILLA_DARK_MATERIAL_LIFT = Object.freeze({
 threshold:0.06,maxLift:1.5,curve:0.35,desaturation:0.55,
 note:"bounded albedo lift for model VTFs darker than the threshold, paired "+
  "with a bounded neutral blend that stands in for the missing envmap "+
  "reflection + bounce (linear-luma preserving, so it cannot brighten). The "+
  "multiplier alone is deliberately gentle (<=1.5): a larger lift rescues the "+
  "wood but pushes its hue toward orange, which is the Round-4 orange-walnut "+
  "defect in a different guise. 2.6 measured 2.19 on furniture_desk01a and "+
  "the desk read as bright gold, not walnut, at a 0.005 scene mean. The "+
  "neutral blend is what actually removes the orange, because a hue- "+
  "preserving multiply can only amplify chroma that is already extreme. The "+
  "crushed end of the curve is the additive reflection fill's job instead: "+
  "no albedo transform can rescue a texel whose albedo is 0.0005."
});
/* The local light field is a *shaping* fill, not a second light source. The
 * prop already carries the room's own VRAD sample in `baseLight` (irradiance
 * scale: the villa art map meters an interior mean of 0.0067), while
 * `localLightField` sums analytic falloff in *normalised* units (1-3 for a
 * lit room). Adding the two and multiplying by the metered gain turned a
 * prop's composite 100x too hot: 26.79 x 1.5 = 40 in linear light, so walnut
 * clipped to a screaming gold and every pale piece of furniture to 255 white.
 *
 * The field is therefore scaled by the scene's own mean radiance (with the
 * prop's sampled room light as the local floor, which is the same physical
 * quantity and is what a synthesized-light build meters instead). The result
 * is in `baseLight` units, so it stays a soft directionality cue at roughly
 * half the room term instead of swamping it. */
export const VILLA_PROP_FIELD_GAIN = 0.55;
/* A prop's placement sample is the *brightest* of three mid-height probes, and
 * on the art map that still lands ~2.5x below the wall luxels around it: the
 * probes sit on the floor where a VRAD bake is darkest, and a prop has no bake
 * of its own at all. A real compile's indirect pass fills that gap; this
 * renderer has none, so the fill is a labelled constant expressed as a multiple
 * of the scene's own metered radiance (never as an absolute radiance, which is
 * what makes it correct on a VLIGHT bake and a synthesized build alike).
 * 8x was measured: it restores a lit piece to the 60-130 display band with zero
 * new clipping, where 16x and above start re-introducing highlights. */
export const VILLA_PROP_BOUNCE_FILL = 8;
/* The other half of what the engine does for a prop and this renderer cannot:
 * an `$env_cubemap` reflection. The bounce fill above is diffuse -- it enters
 * as `albedo * light`, so it cannot rescue a texel whose albedo is 0.0005;
 * measured, `furniture_desk01a`'s atlas is 52.7% below linear 0.002 and the
 * study desk still rendered 59% of its pixels under display luma 8, which is
 * the 焦黑 half of the art review even after the orange was removed. A
 * reflection is *additive* and independent of diffuse albedo, which is exactly
 * why a real lacquered desk shows grain in game. Declared as a small multiple
 * of the scene's own metered radiance (so it is invariant across builds), with
 * a normal-shaped term so a table top catches more of it than its dark side.
 * 0.05 was measured: the desk's black panels come up to ~40/255 with grain
 * visible, while a bed at 208/255 moves by a few levels and nothing clips. */
export const VILLA_PROP_REFLECTION_FILL = 0.05;
export const VILLA_LAMP_EMISSIVE = Object.freeze({
 /* ~3000 K against a 6500 K sun: a warm cream that still reads as a lit shade
  * rather than a white blob. `linearTarget` is a *display-space* target, added
  * after the exposure: a shade is a light source in the picture the tone curve
  * is calibrated for, so its brightness must not ride on the metered gain.
  * Round-4 proved the coupling -- 0.055 x 26.79 = 1.47 multiplied a 5.2-strength
  * term into a pure white silhouette. 0.62 stays below the value where the
  * Filmic curve reaches 255, so the shade keeps its warm body and gradient. */
 color:[1.0,0.72,0.42],strength:5.2,rimStrength:1.7,linearTarget:0.62,
 note:"warm-white emissive on luminaire shades whose placement has a real "+
  "light/light_spot nearby; added at a fixed linear target independent of the "+
  "scene exposure, with a normal-dependent gradient and rim"
});
export const VILLA_EXPOSURE_SPEC = Object.freeze({
 curve:"filmic-aces-approx",
 transfer:"srgb",
 metering:"per view kind: interior and exterior are metered separately from "+
  "their own visible faces (area-weighted geometric mean of linear albedo x "+
  "light); gain = target / mean",
 note:"bounce fill is a labelled constant scaled by the measured mean, not "+
  "sampled indirect light; interior and exterior do not share a gain"
});

/** Area-weighted geometric mean of `albedoLuminance * lightLuminance` over the
 * built faces, sampled from each face's own lightmap when it has one. `kind`
 * selects which faces are representative: an interior camera sees wall/ceiling
 * surfaces lit by the bake, an exterior camera sees the sunlit envelope. */
function measureSceneRadiance({faces,lightmapLinear,materials,kind="interior"}){
 let weightSum=0,logSum=0,samples=0;
 const push=(value,weight)=>{
  if(!(value>0)||!Number.isFinite(value)||!(weight>0))return;
  weightSum+=weight;logSum+=weight*Math.log(value);samples++;
 };
 for(const face of faces){
  const material=face.materialIndex>=0?materials[face.materialIndex]:null;
  const albedo=material?.albedoLuminance;
  if(!(albedo>0))continue;
  /* Exterior metering reads the building envelope: upward-facing ground was
   * already excluded from the interior sample, and glass must not dominate
   * either kind (a window is not what "how bright is this scene" means). */
  if(kind==="exterior"&&(face.isGlass||face.normal[2]>0.85))continue;
  const weight=face.count; // polygon vertices as the cheapest honest area proxy
  const light=face.lightmap?face.lightmap:null;
  if(!light||!lightmapLinear){
   const value=albedo*luminanceOf(...face.light);
   push(value,weight);
   continue;
  }
  const gw=light.width+1,gh=light.height+1,base=light.offset>>2;
  const total=gw*gh,stride=Math.max(1,Math.ceil(total/32));
  for(let index=0;index<total;index+=stride){
   const at=(base+index)*3;
   if(at+2>=lightmapLinear.length)break;
   const value=albedo*luminanceOf(lightmapLinear[at],lightmapLinear[at+1],
    lightmapLinear[at+2]);
   push(value,weight/stride);
  }
 }
 const target=kind==="exterior"?VILLA_EXTERIOR_EXPOSURE_TARGET:
  VILLA_INTERIOR_EXPOSURE_TARGET;
 if(samples<8||!(weightSum>0))return {kind,mean:0,
  gain:VILLA_EXPOSURE_GAIN_LIMITS[1],
  bounce:Number((target*VILLA_BOUNCE_RATIO).toExponential(4)),samples};
 const mean=Math.exp(logSum/weightSum);
 const gain=clamp(target/Math.max(mean,1e-9),
  VILLA_EXPOSURE_GAIN_LIMITS[0],VILLA_EXPOSURE_GAIN_LIMITS[1]);
 return {kind,mean:Number(mean.toExponential(4)),gain:Number(gain.toFixed(4)),
  bounce:Number((mean*VILLA_BOUNCE_RATIO).toExponential(4)),samples};
}

const refuse = (code, message) => { throw new VmfError(code, message); };
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const round3 = value => Number(Number(value).toFixed(3));
/* Only the flags this renderer acts on. Transparency, fog volumes and
 * lightmap-disable are left out on purpose rather than silently half-honoured. */
const FLAGS = Object.freeze({SURF_SKY: 0x4, SURF_SKY2D: 0x2, SURF_NODRAW: 0x80});
const FACE_BYTES = 56, TEXINFO_BYTES = 72, TEXDATA_BYTES = 32;

/** The eight review angles. Each carries a *semantic anchor* rather than a
 * hard-coded world position, so the same list stays meaningful after HB-040
 * rebuilds the geometry: the resolver finds the real couches, beds, dining
 * table, kitchen wet zone, terrace slab, lawn and the south facade in the
 * compiled BSP. A caller can replace the whole list (`views`) with explicit
 * `{id,eye,target,fovDeg}` cameras.
 */
export const VILLA_VIEWS = Object.freeze([
 Object.freeze({id:"exterior-south", label:"South Exterior", kind:"exterior", fovDeg:55,
  anchor:{type:"boundary", edge:"south"}, framing:{standoffFrac:0.34, eyeHeightFrac:0.42,
   targetHeightFrac:0.30}}),
 Object.freeze({id:"living-room", label:"Living Room", kind:"interior", fovDeg:72,
  anchor:{type:"prop-role", roles:["seating"], prefer:["furniture_couch01a","furniturecouch001a",
   "sofa.mdl"]}, framing:{eyeHeight:64, targetHeight:46, pullBack:0.55}}),
 Object.freeze({id:"dining", label:"Dining Room", kind:"interior", fovDeg:70,
  anchor:{type:"prop-role", roles:["table"], prefer:["furnituretable002a","furnituretable001a",
   "table_meeting.mdl"]}, framing:{eyeHeight:64, targetHeight:44, pullBack:0.62}}),
 Object.freeze({id:"kitchen", label:"Kitchen", kind:"interior", fovDeg:70,
  anchor:{type:"floor-material", match:/^TILE\//i}, framing:{eyeHeight:64, targetHeight:48,
   pullBack:0.58}}),
 Object.freeze({id:"master-bedroom", label:"Master Bedroom", kind:"interior", fovDeg:70,
  anchor:{type:"prop-role", roles:["bed"], prefer:["furniturebed001a","furniture_bed"]},
  framing:{eyeHeight:64, targetHeight:42, pullBack:0.66}}),
 Object.freeze({id:"study", label:"Study", kind:"interior", fovDeg:70,
  anchor:{type:"prop-role", roles:["table"], prefer:["furniture_desk01a","desk01a"]},
  framing:{eyeHeight:62, targetHeight:44, pullBack:0.55}}),
 Object.freeze({id:"terrace", label:"Terrace", kind:"exterior", fovDeg:66,
  anchor:{type:"floor-material", match:/^CONCRETE\//i, outdoor:true},
  framing:{eyeHeight:64, targetHeight:40, pullBack:0.60}}),
 Object.freeze({id:"courtyard", label:"Courtyard", kind:"exterior", fovDeg:62,
  anchor:{type:"floor-material", match:/FLATGRASS|GRASS|DIRT/i, outdoor:true},
  framing:{eyeHeight:68, targetHeight:38, pullBack:0.70}})
]);

/* ---------------------------------------------------------------- geometry */

const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const add=(a,b)=>[a[0]+b[0],a[1]+b[1],a[2]+b[2]];
const scale=(a,k)=>[a[0]*k,a[1]*k,a[2]*k];
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const length=a=>Math.hypot(a[0],a[1],a[2]);
const normalize=a=>{const l=length(a);return l<1e-9?[0,0,1]:scale(a,1/l);};

/** Rotate an X/Y point by Source yaw (forward at yaw 0 is +X). */
function yawRotate(point,yawRad){
 const c=Math.cos(yawRad),s=Math.sin(yawRad);
 return [point[0]*c-point[1]*s, point[0]*s+point[1]*c];
}

/** World AABB of a yaw-rotated, scaled hull box. Rotation is applied to all
 * eight corners instead of to the unrotated hull, because for non-square
 * furniture that difference is visible: `furniture_couch01a` moves ~2.9u. */
export function rotateHullBounds(hull,{yawRad=0,modelscale=1,origin=[0,0,0]}={}){
 const min=Array.isArray(hull?.min)?hull.min:[0,0,0];
 const max=Array.isArray(hull?.max)?hull.max:[0,0,0];
 const out={min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]};
 for(const cx of [min[0],max[0]])for(const cy of [min[1],max[1]])for(const cz of [min[2],max[2]]){
  const [x,y]=yawRotate([cx*modelscale,cy*modelscale],yawRad);
  const world=[x+origin[0],y+origin[1],cz*modelscale+origin[2]];
  for(let axis=0;axis<3;axis++){
   if(world[axis]<out.min[axis])out.min[axis]=world[axis];
   if(world[axis]>out.max[axis])out.max[axis]=world[axis];
  }
 }
 return out;
}

/* ------------------------------------------------------------------ inputs */

function readBoundedFile(path,{label,maxBytes}){
 if(typeof path!=="string"||path.length===0||path.length>4096)
  refuse("VILLA_PATH","A bounded absolute "+label+" path is required");
 const absolute=resolve(path);
 if(!existsSync(absolute))refuse("VILLA_PATH",label+" does not exist: "+absolute);
 const stat=statSync(absolute);
 if(!stat.isFile())refuse("VILLA_PATH",label+" is not a regular file: "+absolute);
 if(stat.size===0)refuse("VILLA_EMPTY",label+" is empty: "+absolute);
 if(stat.size>maxBytes)refuse("VILLA_SCOPE",label+" exceeds the bounded review size");
 return {path:absolute,bytes:readFileSync(absolute)};
}

/** Per-face fields R350 intentionally omits: texinfo index (UV), lightmap
 * offset, luxel grid and flags. Face order is identical to
 * `buildBspWorld().geometry.faces`, so the two reads line up 1:1. */
function readBspFaceExtras(bytes,b){
 const directory=readBspLumpDirectory(bytes);
 const lumps=directory.lumps;
 const texinfos=lumps[BSP_LUMP.TEXINFO];
 const texdata=lumps[BSP_LUMP.TEXDATA];
 const faces=lumps[BSP_LUMP.FACES];
 const lighting=lumps[BSP_LUMP.LIGHTING];
 const models=lumps[BSP_LUMP.MODELS];
 if(texinfos.length%TEXINFO_BYTES!==0)refuse("VILLA_BSP_TEXINFO","texinfo lump is not record aligned");
 if(faces.length%FACE_BYTES!==0)refuse("VILLA_BSP_FACES","face lump is not record aligned");
 if(texdata.length%TEXDATA_BYTES!==0)refuse("VILLA_BSP_TEXDATA","texdata lump is not record aligned");
 let firstFace=0,faceTotal=faces.length/FACE_BYTES;
 if(models.length>=48){
  const candidateFirst=b.readInt32LE(models.offset+40);
  const candidateCount=b.readInt32LE(models.offset+44);
  if(candidateCount>0&&candidateFirst>=0&&candidateFirst+candidateCount<=faceTotal){
   firstFace=candidateFirst;faceTotal=candidateCount;
  }
 }
 const texinfoCount=texinfos.length/TEXINFO_BYTES;
 const textureDataCount=texdata.length/TEXDATA_BYTES;
 const rows=[];
 for(let index=0;index<faceTotal;index++){
  const base=faces.offset+(firstFace+index)*FACE_BYTES;
  const texinfoIndex=b.readInt16LE(base+10);
  const lightofs=b.readInt32LE(base+20);
  const minsU=b.readInt32LE(base+28),minsV=b.readInt32LE(base+32);
  const sizeU=b.readInt32LE(base+36),sizeV=b.readInt32LE(base+40);
  const dispinfo=b.readInt16LE(base+12);
  let texinfo=null;
  if(texinfoIndex>=0&&texinfoIndex<texinfoCount){
   const at=texinfos.offset+texinfoIndex*TEXINFO_BYTES;
   texinfo={
    textureVecs:[[0,1,2,3].map(k=>b.readFloatLE(at+k*4)),
     [0,1,2,3].map(k=>b.readFloatLE(at+16+k*4))],
    lightmapVecs:[[0,1,2,3].map(k=>b.readFloatLE(at+32+k*4)),
     [0,1,2,3].map(k=>b.readFloatLE(at+48+k*4))],
    flags:b.readInt32LE(at+64),
    texdata:b.readInt32LE(at+68)
   };
   if(texinfo.texdata<0||texinfo.texdata>=textureDataCount)texinfo.texdata=-1;
  }
  rows.push({texinfo,lightofs,mins:[minsU,minsV],size:[sizeU,sizeV],dispinfo});
 }
 const textures=[];
 for(let index=0;index<textureDataCount;index++){
  const at=texdata.offset+index*TEXDATA_BYTES;
  textures.push({
   reflectivity:[0,1,2].map(k=>Number(b.readFloatLE(at+k*4).toFixed(4))),
   width:b.readInt32LE(at+16),height:b.readInt32LE(at+20)
  });
 }
 return {rows,textures,lighting,version:directory.version,
  lightingBytes:lighting.length,faceFirst:firstFace,faceTotal};
}

/** Static props live in the `sprp` game lump, not in a numbered lump. Version
 * 4 (56-byte) and 5 (60-byte) come straight from the SDK header; other
 * versions are read with a stride derived from the lump length and only the
 * origin/angles/prop-type prefix, which is stable across versions, is used. */
export function readBspStaticProps(b,gameLumpEntry,{modelNames=[]}={}){
 if(!gameLumpEntry||gameLumpEntry.length<4)return {props:[],dict:modelNames,version:0,note:"no game lump"};
 const base=gameLumpEntry.offset;
 const count=b.readInt32LE(base);
 if(count<0||count>32768)refuse("VILLA_BSP_STATICPROPS","static prop game lump is not bounded");
 const table=[];
 for(let index=0;index<count;index++){
  const at=base+4+index*16;
  const tag=b.toString("latin1",at+3,at+4)+b.toString("latin1",at+2,at+3)+
   b.toString("latin1",at+1,at+2)+b.toString("latin1",at,at+1);
  if(tag==="sprp"){
   table.push({version:b.readUInt16LE(at+4),offset:b.readInt32LE(at+8),length:b.readInt32LE(at+12)});
  }
 }
 if(table.length===0)return {props:[],dict:modelNames,version:0,note:"sprp absent"};
 const record=table[0];
 /* `gamelump_t.fileofs` is an absolute file offset, not relative to the game
  * lump: on the r373 build the table sits at 192416 while sprp is at 304140. */
 const start=record.offset;
 const end=start+record.length;
 if(record.length<4||start<0||end>b.length)
  refuse("VILLA_BSP_STATICPROPS","static prop lump range is invalid");
 const dictCount=b.readInt32LE(start);
 if(dictCount<0||dictCount>4096)refuse("VILLA_BSP_STATICPROPS","static prop dictionary is not bounded");
 const dict=[];
 for(let index=0;index<dictCount;index++){
  const at=start+4+index*128;
  dict.push(b.toString("utf8",at,at+128).replace(/\0.*$/s,""));
 }
 let cursor=start+4+dictCount*128;
 /* Source 1 sprp layout: StaticPropDictLump_t, then StaticPropLeafLump_t
  * (int32 leafCount + uint16[leafCount]), then StaticPropLump_t (int32 propCount + records). */
 if(cursor+4>end)return {props:[],dict,version:record.version,stride:0};
 const leafCount=b.readInt32LE(cursor);
 if(leafCount<0||leafCount>65536||cursor+4+leafCount*2>end)
  refuse("VILLA_BSP_STATICPROPS","static prop leaf table is not bounded");
 cursor+=4+leafCount*2;
 if(cursor+4>end)return {props:[],dict,version:record.version,stride:0};
 const propCount=b.readInt32LE(cursor);
 cursor+=4;
 if(propCount<0||propCount>32768)refuse("VILLA_BSP_STATICPROPS","static prop count is not bounded");
 if(propCount===0)return {props:[],dict,version:record.version,stride:0};
 const bodyBytes=end-cursor;
 const stride=Math.floor(bodyBytes/propCount);
 const trailingPad=bodyBytes-stride*propCount;
 if(bodyBytes<0||stride<24||trailingPad>4)
  refuse("VILLA_BSP_STATICPROPS","static prop records are not aligned");
 const props=[];
 for(let index=0;index<propCount;index++){
  const at=cursor+index*stride;
  const origin=[0,1,2].map(k=>Number(b.readFloatLE(at+k*4).toFixed(3)));
  const angles=[0,1,2].map(k=>Number(b.readFloatLE(at+12+k*4).toFixed(3)));
  const propType=stride>=26?b.readUInt16LE(at+24):-1;
  const solid=stride>=31?b.readUInt8(at+30):0;
  const skin=stride>=36?b.readInt32LE(at+32):0;
  const modelscale=stride>=64?Number(b.readFloatLE(at+60).toFixed(4)):1;
  props.push({index,origin,angles,propType,solid,skin,modelscale,
   model:propType>=0&&propType<dict.length?dict[propType]:null});
 }
 return {props,dict,version:record.version,stride};
}

/* ------------------------------------------------------------------ lights */

/** `_light` is `r g b` or `r g b brightness` (SDK `LightForString`, argCnt
 * 1/3/4/8). The 8-value form keeps only the SDR quartet here. */
export function parseLightColor(raw){
 const text=String(raw??"").trim();
 if(text.length===0)return null;
 const parts=text.split(/\s+/).map(Number);
 if(parts.length===1&&Number.isFinite(parts[0]))return [255,255,255,parts[0]];
 if(parts.length>=3&&parts.slice(0,3).every(Number.isFinite)){
  const brightness=parts.length>=4&&Number.isFinite(parts[3])?parts[3]:1;
  return [clamp(parts[0],0,255),clamp(parts[1],0,255),clamp(parts[2],0,255),
   brightness>0?brightness:1];
 }
 return null;
}

const lightColorUnit=parsed=>parsed?[parsed[0]/255,parsed[1]/255,parsed[2]/255]:[1,1,1];

/** The direction a `light_spot` really aims, from the entity's own keys.
 *
 * The bug this replaces: `Number(keys.angles)` on the string "18 0 0" is NaN,
 * so `yaw` silently became 0 and the pitch key (which the art builder never
 * writes) fell to -90 -- every spot in every map therefore published a
 * straight-down [0,0,-1] no matter what the mapper aimed it at. Measured on
 * `fixtures/residential-living.bsp`: authored "18 0 0", published [0,0,-1].
 *
 * Precedence follows the engine, not guesswork:
 *  1. An explicit `pitch` key wins (that is the FGD key the spot actually
 *     reads; -90 is straight down).
 *  2. Otherwise the angles triple's pitch component, in QAngle sign (positive
 *     looks down), which is how "90 0 0" means straight down.
 *  3. Otherwise straight down, the entity default -- so the common
 *     yaw-only "0 145 0" spot keeps exactly the direction it had before.
 * Yaw always comes from angles[1]. The result is normalised and finite. */
function spotDirection(keys){
 const angles=parseVector3(keys.angles)??[0,0,0];
 const explicitPitch=Number(keys.pitch);
 const hasPitch=keys.pitch!==undefined&&keys.pitch!==null&&
  String(keys.pitch).trim()!==""&&Number.isFinite(explicitPitch);
 let pitchDeg;
 if(hasPitch)pitchDeg=explicitPitch;
 else if(Math.abs(angles[0])>1e-6)pitchDeg=-angles[0];
 else pitchDeg=-90;
 const yawDeg=angles[1]??0;
 const pr=pitchDeg*Math.PI/180,yr=yawDeg*Math.PI/180;
 const cosPitch=Math.cos(pr);
 const dir=[cosPitch*Math.cos(yr),cosPitch*Math.sin(yr),Math.sin(pr)];
 const length=Math.hypot(dir[0],dir[1],dir[2]);
 if(!Number.isFinite(length)||length<1e-6)return [0,0,-1];
 return dir.map(value=>value/length);
}

/** Warm interior lights + a cold environment term, mirrored into a per-point
 * irradiance so props (which have no lightmap) are lit by the same scene. */
function buildLightRig(entities,bounds){
 const rig={point:[],spot:[],environment:null,ambient:[0.10,0.11,0.13],sunDir:[0.36,0.48,0.8]};
 for(const entity of entities){
  const keys=entity.keys??{};
  const origin=Array.isArray(entity.origin)?entity.origin:null;
  if(entity.classname==="light"&&origin){
   const parsed=parseLightColor(keys._light)??[255,255,255,1];
   rig.point.push({origin,color:lightColorUnit(parsed),
    brightness:clamp(parsed[3],1,2048)/255,
    reach:clamp(Number(keys._fifty_percent_distance)||256,32,4096)});
   continue;
  }
  if(entity.classname==="light_spot"&&origin){
   const parsed=parseLightColor(keys._light)??[255,255,255,1];
   const dir=spotDirection(keys);
   rig.spot.push({origin,dir,color:lightColorUnit(parsed),
    brightness:clamp(parsed[3],1,2048)/255,
    reach:clamp(Number(keys._fifty_percent_distance)||320,32,4096),
    outer:clamp((Number(keys._cone)||45)*Math.PI/180,0.05,1.5)});
   continue;
  }
  if(entity.classname==="light_environment"){
   const sun=parseLightColor(keys._light)??[255,244,214,500];
   const ambient=parseLightColor(keys._ambient)??[170,190,220,100];
   const pitch=(Number(keys.pitch)||-45)*Math.PI/180;
   const yaw=(Number(keys.angles)||45)*Math.PI/180;
   rig.environment={
    sunColor:lightColorUnit(sun),sunBrightness:clamp(sun[3],1,4096)/255,
    ambientColor:lightColorUnit(ambient),ambientBrightness:clamp(ambient[3],0,4096)/255,
    sunDir:[Math.cos(pitch)*Math.cos(yaw),Math.cos(pitch)*Math.sin(yaw),Math.sin(pitch)],
    pitchDeg:pitch*180/Math.PI,yawDeg:yaw*180/Math.PI
   };
  }
 }
 if(rig.environment){
  rig.sunDir=rig.environment.sunDir;
  rig.ambient=[rig.environment.ambientColor[0]*Math.max(0.05,rig.environment.ambientBrightness),
   rig.environment.ambientColor[1]*Math.max(0.05,rig.environment.ambientBrightness),
   rig.environment.ambientColor[2]*Math.max(0.05,rig.environment.ambientBrightness)];
 }else if(rig.point.length>0){
  const mean=[0,0,0];
  for(const light of rig.point)for(let axis=0;axis<3;axis++)mean[axis]+=light.color[axis];
  rig.ambient=scale(mean,0.08/Math.max(1,rig.point.length));
 }
 const span=Math.max(1,length(sub(bounds.maxs,bounds.mins)));
 rig.boundsDiagonal=span;
 return rig;
}

/** Irradiance in "0..several" linear units at a world point for a normal.
 * This is the honest stand-in only for faces/props VRAD never baked. */
function irradiance(rig,point,normal){
 const out=[rig.ambient[0]*0.55,rig.ambient[1]*0.55,rig.ambient[2]*0.55];
 const sun=rig.environment;
 if(sun)for(let axis=0;axis<3;axis++){
  const ndl=Math.max(0,dot(normal,rig.sunDir));
  const sky=0.35;
  out[axis]+=sun.sunColor[axis]*sun.sunBrightness*0.10*
   (0.25*Math.max(0,normal[2])+0.35*Math.max(0,dot(normal,rig.sunDir))+sky*0.18);
  out[axis]+=sun.ambientColor[axis]*sun.ambientBrightness*0.06*Math.max(0.15,normal[2]*0.5+0.5);
 }
 for(const light of rig.point){
  const delta=sub(light.origin,point);
  const dist=length(delta);
  if(dist<1e-3)continue;
  const direction=scale(delta,1/dist);
  const ndl=Math.max(0,dot(normal,direction));
  if(ndl<=0)continue;
  const ratio=dist/light.reach;
  const attenuation=1/(1+ratio*ratio);
  const falloff=1/(1+dist*dist/65536);
  for(let axis=0;axis<3;axis++)
   out[axis]+=light.color[axis]*light.brightness*ndl*attenuation*falloff*0.55;
 }
 for(const light of rig.spot){
  const delta=sub(point,light.origin);
  const dist=length(delta);
  if(dist<1e-3)continue;
  const direction=scale(delta,1/dist);
  const cone=Math.max(0,dot(direction,light.dir));
  if(cone<=Math.cos(light.outer))continue;
  const ndl=Math.max(0,dot(normal,scale(direction,-1)));
  const ratio=dist/light.reach;
  const attenuation=1/(1+ratio*ratio)*(cone*cone);
  for(let axis=0;axis<3;axis++)
   out[axis]+=light.color[axis]*light.brightness*ndl*attenuation*0.7;
 }
 return out.map(value=>Number(clamp(value,0,8).toFixed(4)));
}

/* -------------------------------------------------------------- materials */

const MATERIAL_APPROVED_CACHE=new Map();

function vmtBaseTexture(vmtBytes){
 const text=Buffer.from(vmtBytes).toString("utf8");
 if(text.length>8192)return null;
 const stripped=text.replace(/\/\/[^\r\n]*/g,"");
 const match=stripped.match(/"\$basetexture"\s*"([^"]+)"/i);
 if(!match)return null;
 const path=match[1].replace(/\\/g,"/").toLowerCase();
 if(!/^[a-z0-9_/-]+$/.test(path)||path.includes(".."))return null;
 return "materials/"+path+".vtf";
}

/** The VMT's own transparency flags. `$translucent 1` is what the engine reads
 * for a one-bit alpha surface; `$alpha` and an `additive`/`alphatest` variant
 * are recorded too, and the material path is a final fallback because stock
 * HL2 glass VMTs are not consistent about carrying the flag. A shader name
 * that is `UnlitGeneric` + `$translucent` is glass just as much as a path
 * under `glass/`, so both signals are kept separately in the packet. */
export function parseVmtTransparency(vmtBytes,{materialPath=null}={}){
 const out={translucent:false,alpha:null,shader:null,glassPath:false,
  alphaTest:false,alphaTestReference:0.5,alphaChannelMask:false,source:"none"};
 const path=String(materialPath??"").toLowerCase();
 if(path.startsWith("glass/")||path.includes("/glass/")){
  out.glassPath=true;
  out.source="path";
 }
 if(!Buffer.isBuffer(vmtBytes)||vmtBytes.length===0)return out;
 const text=vmtBytes.toString("utf8");
 if(text.length>8192)return out;
 const stripped=text.replace(/\/\/[^\r\n]*/g,"");
 const shader=stripped.match(/^\s*"?([A-Za-z0-9_]+)"?\s*\{/m);
 if(shader)out.shader=shader[1];
 const translucent=stripped.match(/"\$translucent"\s*"?([^"\s]*)"?/i);
 if(translucent){
  const raw=String(translucent[1]).trim().toLowerCase();
  if(raw!=="0"&&raw!=="false"){out.translucent=true;out.source="vmt";}
 }
 const alpha=stripped.match(/"\$alpha"\s*"?([0-9.]+)"?/i);
 if(alpha){
  const value=Number(alpha[1]);
  if(Number.isFinite(value)&&value>=0&&value<=1){
   out.alpha=value;
   if(value<1){out.translucent=true;out.source="vmt";}
  }
 }
 /* `$alphatest 1` is the engine's one-bit cutout: the fragment is discarded
  * where the VTF's alpha falls below `$alphatestreference`. Foliage VMTs use
  * it heavily (`potted_plant`, `planter`), and without it the renderer paints
  * the cut-out quad's transparent texels as magenta/black blocks around every
  * leaf. The flag is kept as its own field rather than folded into
  * `translucent`, because a cutout must not be alpha-blended -- it is opaque
  * where it survives. */
 const alphaTest=stripped.match(/"\$alphatest"\s*"?([^"\s]*)"?/i);
 if(alphaTest){
  const raw=String(alphaTest[1]).trim().toLowerCase();
  if(raw!=="0"&&raw!=="false")out.alphaTest=true;
 }
 const reference=stripped.match(/"\$alphatestreference"\s*"?([0-9.]+)"?/i);
 if(reference){
  const value=Number(reference[1]);
  if(Number.isFinite(value)&&value>=0&&value<=1)out.alphaTestReference=value;
 }
 /* Some surfaces put a GLOSS/ENVMAP mask in the alpha channel rather than
  * coverage. Measured on this install: `refrigerator01a` has 47.7% of its alpha
  * grid below 128, `door01a` 0% but with a mask, `light_ceiling` 48.2% -- all
  * with `$basealphaenvmapmask 1` and no cutout flag. Reading a bare alpha
  * channel as coverage would punch visible holes through solid fridges, doors
  * and ceiling fixtures, so the mask flag is recorded and consulted before any
  * channel-derived cutout is enabled. */
 out.alphaChannelMask=/"\$(?:basealphaenvmapmask|normalmapalphaenvmapmask|envmapmask|alphaenvmapmask|detailblankbasealpha)"/i
  .test(stripped);
 return out;
}

/** 128x128 review grid: box-filtered from the real DXT1 top mip. */
function gridFromRgba(rgba,width,height,grid){
 const data=new Uint8Array(grid*grid*3),alpha=new Uint8Array(grid*grid);
 for(let gy=0;gy<grid;gy++)for(let gx=0;gx<grid;gx++){
  const x0=Math.floor(gx*width/grid),x1=Math.max(x0+1,Math.floor((gx+1)*width/grid));
  const y0=Math.floor(gy*height/grid),y1=Math.max(y0+1,Math.floor((gy+1)*height/grid));
  let r=0,g=0,b=0,a=0,n=0;
  for(let y=y0;y<Math.min(y1,height);y++)for(let x=x0;x<Math.min(x1,width);x++){
   const at=(y*width+x)*4;
   r+=rgba[at];g+=rgba[at+1];b+=rgba[at+2];a+=rgba[at+3];n++;
  }
  const out=(gy*grid+gx)*3;
  data[out]=Math.round(r/n);data[out+1]=Math.round(g/n);data[out+2]=Math.round(b/n);
  /* Alpha is averaged the same way, so a texel that is half leaf and half
   * hole lands on the cutout threshold rather than on an arbitrary extreme. */
  alpha[gy*grid+gx]=Math.round(a/n);
 }
 return {data,alpha};
}

/* `inspectVtfDxt1` in source-real-vmt-vtf.mjs is the primary path, but it is
 * deliberately narrow: 1:1 low-res thumbnail (16x16), <=1024 px, <=2 MiB.
 * Real villa materials exceed that -- `woodwall002a` is 512x256 (low-res 16x8),
 * `glasswindow001b` is DXT5, `gm_construct/grass1` is 2048x2048. Those are not
 * broken files, so instead of pretending the texture is missing, this bounded
 * sampler reads the same top mip and records which path produced the pixels. */
const DXT_BLOCK_BYTES=Object.freeze({13:8,14:16,15:16});

function vtfTopMipLayout(bytes){
 if(!Buffer.isBuffer(bytes)||bytes.length<80)
  return {ok:false,reason:"VTF_HEADER"};
 if(bytes.toString("latin1",0,4)!=="VTF\u0000")return {ok:false,reason:"VTF_MAGIC"};
 const major=bytes.readUInt32LE(4),minor=bytes.readUInt32LE(8);
 const headerLength=bytes.readUInt32LE(12);
 const width=bytes.readUInt16LE(16),height=bytes.readUInt16LE(18);
 const frames=bytes.readUInt16LE(24);
 if(major!==7||minor<1||minor>5)return {ok:false,reason:"VTF_VERSION"};
 if(headerLength<64||headerLength>256)return {ok:false,reason:"VTF_HEADER_LENGTH"};
 if(width<4||height<4||width>4096||height>4096||frames!==1)
  return {ok:false,reason:"VTF_DIMENSIONS"};
 const highFormat=bytes.readInt32LE(52);
 if(!DXT_BLOCK_BYTES[highFormat])return {ok:false,reason:"VTF_FORMAT_NOT_DXT"};
 const mipCount=bytes.readUInt8(56);
 if(mipCount<1||mipCount>13)return {ok:false,reason:"VTF_MIP_COUNT"};
 const lowWidth=bytes.readUInt8(61),lowHeight=bytes.readUInt8(62);
 if(lowWidth<4||lowHeight<4||lowWidth>16||lowHeight>16)
  return {ok:false,reason:"VTF_LOWRES"};
 const blockBytes=DXT_BLOCK_BYTES[highFormat];
 const sizes=[];
 let total=blockBytes*Math.ceil(lowWidth/4)*Math.ceil(lowHeight/4);
 for(let level=mipCount-1;level>=0;level--){
  const w=Math.max(4,width>>>level),h=Math.max(4,height>>>level);
  const size=blockBytes*Math.ceil(w/4)*Math.ceil(h/4);
  sizes.push({level,w,h,size});
  total+=size;
 }
 const topOffset=bytes.length-sizes.reduce((accumulator,row)=>accumulator+row.size,0);
 const topSize=sizes[sizes.length-1].size;
 if(topOffset<headerLength||topOffset+topSize>bytes.length||topSize<8)
  return {ok:false,reason:"VTF_MIP_OFFSETS"};
 return {ok:true,width,height,mipCount,format:highFormat===13?"DXT1":"DXT5",
  blockBytes,topOffset,bytes:bytes.length,topSize};
}

function rgb565ToRgb(value){
 return [Math.round(((value>>>11)&31)*255/31),Math.round(((value>>>5)&63)*255/63),
  Math.round((value&31)*255/31)];
}

/** Block-cached point sampling of the top mip: the 128x128 review grid does
 * not need the full image decoded, and this keeps a 2048x2048 grass texture
 * cheap while still reading its real bytes. DXT5's first eight bytes per block
 * are the interpolated alpha, which is what a cutout surface needs. */
function sampleDxtGrid(bytes,layout,grid){
 const data=new Uint8Array(grid*grid*3),alpha=new Uint8Array(grid*grid);
 const blocksPerRow=Math.ceil(layout.width/4);
 const blockColors=new Map();
 const blockAt=(bx,by)=>{
  const key=by*blocksPerRow+bx;
  const cached=blockColors.get(key);
  if(cached)return cached;
  const blockStart=layout.topOffset+(key)*layout.blockBytes;
  let at=blockStart;
  if(layout.format==="DXT5")at+=8; // DXT5: alpha block first, then the colour block
  if(at+8>bytes.length)return null;
  const c0=bytes.readUInt16LE(at),c1=bytes.readUInt16LE(at+2);
  const bits=bytes.readUInt32LE(at+4);
  const first=rgb565ToRgb(c0),second=rgb565ToRgb(c1);
  const colors=[first,second];
  if(c0>c1)colors.push([0,1,2].map(k=>Math.round((2*first[k]+second[k])/3)),
   [0,1,2].map(k=>Math.round((first[k]+2*second[k])/3)));
  else colors.push([0,1,2].map(k=>Math.round((first[k]+second[k])/2)),[0,0,0]);
  /* DXT5 alpha: two endpoints plus a 3-bit index per texel, packed as a
   * little-endian 48-bit stream after the endpoints. 48 bits fit exactly in a
   * JS Number (< 2^53), so it is read as two integers instead of BigInt. */
  let alphaBlock=null;
  if(layout.format==="DXT5"&&blockStart+8<=bytes.length){
   const a0=bytes.readUInt8(blockStart),a1=bytes.readUInt8(blockStart+1);
   const table=new Float64Array(8);
   table[0]=a0;table[1]=a1;
   if(a0>a1){
    for(let i=1;i<=6;i++)table[i+1]=((7-i)*a0+i*a1)/7;
   }else{
    for(let i=1;i<=4;i++)table[i+1]=((5-i)*a0+i*a1)/5;
    table[6]=0;table[7]=255;
   }
   const low=bytes.readUInt32LE(blockStart+2);
   const high=bytes.readUInt16LE(blockStart+6);
   alphaBlock={table,bits:low+high*4294967296};
  }
  const record={colors,bits,alphaBlock};
  blockColors.set(key,record);
  return record;
 };
 for(let gy=0;gy<grid;gy++)for(let gx=0;gx<grid;gx++){
  const px=Math.min(layout.width-1,Math.floor((gx+0.5)*layout.width/grid));
  const py=Math.min(layout.height-1,Math.floor((gy+0.5)*layout.height/grid));
  const block=blockAt(px>>2,py>>2);
  const out=(gy*grid+gx)*3;
  let alphaValue=255;
  if(block&&block.alphaBlock){
   const sub=(py&3)*4+(px&3);
   const index=Math.floor(block.alphaBlock.bits/Math.pow(8,sub))&7;
   alphaValue=Math.round(block.alphaBlock.table[index]);
  }
  alpha[gy*grid+gx]=alphaValue;
  if(!block){data[out]=128;data[out+1]=128;data[out+2]=128;continue;}
  const sub=((py&3)*4+(px&3))*2;
  const index=(block.bits>>>sub)&3;
  const color=block.colors[index]??[128,128,128];
  data[out]=color[0];data[out+1]=color[1];data[out+2]=color[2];
 }
 return {data,alpha};
}

/** A flat sRGB grid for a material with no decodable texture. Alpha is left
 * null, which `finishMaterial` reads as "fully opaque" -- inventing a cutout
 * channel here would punch holes in a wall. */
function flatGrid(color,grid){
 const data=new Uint8Array(grid*grid*3);
 for(let index=0;index<grid*grid;index++){
  data[index*3]=color[0];data[index*3+1]=color[1];data[index*3+2]=color[2];
 }
 return data;
}

/** Decode one real VTF into the review grid. `inspectVtfDxt1` is the strict
 * path; the wider installed cases (512x256 wood, DXT5 glass, 2048 grass) go
 * through the bounded top-mip sampler. Returns `{ok:false}` with the reason
 * instead of inventing a colour, so both world and model materials report the
 * same way. */
function decodeVtfGrid(vtfBytes,grid){
 try{
  const info=inspectVtfDxt1(vtfBytes);
  const rgba=decodeValveDxt1(vtfBytes.subarray(info.actualTopMipOffset),
   info.width,info.height);
  const sampled=gridFromRgba(rgba,info.width,info.height,grid);
  return {ok:true,gridData:sampled.data,alphaData:sampled.alpha,
   width:info.width,height:info.height,mipCount:info.mipCount,format:"DXT1",
   hasAlpha:false,path:"inspectVtfDxt1"};
 }catch(strictError){
  const layout=vtfTopMipLayout(vtfBytes);
  if(layout.ok){
   const sampled=sampleDxtGrid(vtfBytes,layout,grid);
   return {ok:true,gridData:sampled.data,alphaData:sampled.alpha,
    width:layout.width,height:layout.height,mipCount:layout.mipCount,
    format:layout.format,
    /* The strict DXT1 path never carries alpha; DXT5 always may, and DXT1 can
     * use its transparent mode. Recorded so a caller can tell a real cutout
     * channel from an all-255 placeholder. */
    hasAlpha:layout.format==="DXT5"||sampled.alpha.some(value=>value<255),
    path:"bounded-dxt-sampler"};
  }
  return {ok:false,code:strictError instanceof VmfError?strictError.code:"VTF_DECODE",
   reason:layout.reason};
 }
}

/** First hit wins, and misses are cached per (archive, asset) pair.
 * A cached miss must NOT end the search: every material is looked up in several
 * archives, and only one of them owns it. Returning early on a cached miss made
 * the second build of the same map lose every texture -- the first build warmed
 * the cache with the misses of the archives it had already passed. */
function findInIndexes(paths,asset){
 for(const indexPath of paths){
  const key=asset+"@"+indexPath;
  if(MATERIAL_APPROVED_CACHE.has(key)){
   const cached=MATERIAL_APPROVED_CACHE.get(key);
   if(cached)return cached;
   continue;
  }
  let located=null;
  try{
   const found=locateAssetInValveVpk(indexPath,asset);
   located=found&&found.found?found:null;
  }catch(error){
   if(!(error instanceof VmfError)||!/^VPK_/.test(error.code))throw error;
   located=null;
  }
  MATERIAL_APPROVED_CACHE.set(key,located);
  if(located)return located;
 }
 return null;
}

function buildMaterials({textures,textureNames,vpkIndexes,mode}){
 const grid=VILLA_TEXTURE_GRID;
 const materials=[];
 for(let index=0;index<textureNames.length;index++){
  const name=textureNames[index];
  const texdata=textures[index]??{reflectivity:[0.5,0.5,0.5],width:512,height:512};
  const reflectivity=[0,1,2].map(k=>Math.round(clamp(texdata.reflectivity[k],0,1)*255));
  const material={index,name,
   color:reflectivity,
   width:texdata.width>0?texdata.width:512,
   height:texdata.height>0?texdata.height:512,
   source:"bsp-reflectivity",
   detail:null,
   role:"world",
   boundaries:[]
  };
  if(mode==="flat"){
   material.source="flat-mode";
   material.gridData=flatGrid(reflectivity,grid);
   materials.push(material);
   continue;
  }
  if(name.toLowerCase().startsWith("tools/")){
   material.source="tool-surface";
   material.boundaries.push("tool material is not drawn as art");
   material.gridData=flatGrid(reflectivity,grid);
   materials.push(material);
   continue;
  }
  const lowerName=name.toLowerCase();
  /* VBSP rewrites cubemap-patched materials as maps/<bspname>/<orig>_<x>_<y>_<z>.
   * Strip that patch wrapper so the underlying VMT/VTF still resolves from VPK. */
  const baseName=lowerName.replace(/^maps\/[^/]+\//,"").replace(/_-?\d+_-?\d+_-?\d+$/,"");
  const vtfPath="materials/"+baseName+".vtf";
  const vmtPath="materials/"+baseName+".vmt";
  let vtf=null,resolution=null,vmtBytes=null;
  if(vpkIndexes.length>0){
   const vmt=findInIndexes(vpkIndexes,vmtPath);
   if(vmt){
    vmtBytes=vmt.content;
    const referenced=vmtBaseTexture(vmt.content);
    if(referenced)resolution=referenced;
   }
   vtf=findInIndexes(vpkIndexes,resolution??vtfPath);
   if(!vtf&&resolution&&resolution!==vtfPath)vtf=findInIndexes(vpkIndexes,vtfPath);
  }
  /* Transparency is the VMT's own statement where it makes one; the material
   * path is the fallback for stock glass that omits the flag. Recorded per
   * material so the glass pass and the manifest agree. */
  material.transparency=parseVmtTransparency(vmtBytes,{materialPath:baseName});
  if(vtf){
   const vtfBytes=Buffer.from(vtf.content);
   const decoded=decodeVtfGrid(vtfBytes,grid);
   if(!decoded.ok){
    material.source="vtf-unsupported";
    material.detail={code:decoded.code,fallback:false,reason:decoded.reason};
    material.boundaries.push("VTF is not a bounded single-frame DXT block layout; "+
     "BSP texdata reflectivity used instead ("+decoded.reason+")");
    material.gridData=flatGrid(reflectivity,grid);
    materials.push(material);
    continue;
   }
   material.gridData=decoded.gridData;
   material.alphaData=decoded.alphaData;
   material.source="vtf-"+decoded.format.toLowerCase();
   material.width=decoded.width;
   material.height=decoded.height;
   material.detail={width:decoded.width,height:decoded.height,mipCount:decoded.mipCount,
    format:decoded.format,path:decoded.path,hasAlpha:!!decoded.hasAlpha,
    vtfSha256:digest(vtfBytes),archiveIndex:vtf.archiveIndex};
  }else{
   material.source="missing-texture";
   material.detail={vpkIndexes:vpkIndexes.length};
   material.boundaries.push("VTF not found in the given VPK indexes; BSP reflectivity used");
   material.gridData=flatGrid(reflectivity,grid);
  }
  materials.push(material);
 }
 for(const material of materials)finishMaterial(material);
 return materials;
}

const luminanceOf=(r,g,b)=>0.2126*r+0.7152*g+0.0722*b;

/** The average colour and linear luminance of a decoded grid. The luminance is
 * what the exposure calibration needs; the colour is the honest stand-in the
 * old code called "reflectivity" when a VTF cannot be decoded at all. */
function finishMaterial(material){
  const grid=material.gridData,total=VILLA_TEXTURE_GRID*VILLA_TEXTURE_GRID;
  const alpha=material.alphaData??null;
  /* Which cutout rule applies, in the engine's own order of precedence:
   *
   * 1. The VMT's own statement -- `$alphatest` (one-bit cutout) or
   *    `$translucent` (the brief names both). This is authoritative.
   * 2. Otherwise, for a MODEL texture, a VTF alpha channel that is genuinely
   *    coverage. A bare alpha channel is not enough: measured on this install,
   *    `refrigerator01a` (47.7% below 128), `light_inset` (72.1%) and
   *    `light_ceiling` (48.2%) carry large alpha regions that are gloss/envmap
   *    masks, all declared with `$basealphaenvmapmask`. Cutting those would
   *    punch visible holes through a fridge, a door and a ceiling fixture, so a
   *    declared mask can never be read as coverage. What remains is required to
   *    look like a leaf sheet: strongly bimodal (>=75% of texels at an extreme)
   *    with a real transparent region (>=5% below the threshold). On this art
   *    map that admits exactly `bushgreen` and `flowerbed2` -- the foliage --
   *    and nothing else, so the magenta/black leaf blocks are cut while solid
   *    furniture keeps every texel. */
  const transparency=material.transparency??null;
  /* Scoped to MODEL textures: a world `$translucent` surface is glass and is
   * already handled by the glass pass, so its faces must not be cut here. */
  const modelCutout=material.role==="model";
  const declaredCutout=modelCutout&&(!!(transparency?.alphaTest)||
   (!!transparency?.translucent&&!transparency?.glassPath));
  const reference=(transparency?.alphaTestReference??0.5)*255;
  let channelCutout=false,alphaCoverage=null;
  if(modelCutout&&!declaredCutout&&alpha&&!transparency?.alphaChannelMask){
   let clear=0,fixed=0;
   for(let index=0;index<total;index++){
    const value=alpha[index];
    if(value<reference)clear++;else if(reference>0&&value>250)fixed++;
   }
   const clearShare=clear/total,fixedShare=fixed/total;
   alphaCoverage={clear:Number(clearShare.toFixed(4)),
    fixed:Number(fixedShare.toFixed(4)),
    bimodal:Number((clearShare+fixedShare).toFixed(4))};
   channelCutout=alphaCoverage.bimodal>=0.75&&alphaCoverage.clear>=0.05&&alphaCoverage.fixed>=0.10;
  }
  material.alphaTest=!!(declaredCutout||channelCutout);
  material.alphaTestReference=transparency?.alphaTestReference??0.5;
  material.alphaTestSource=declaredCutout?(transparency?.alphaTest?"vmt-$alphatest":"vmt-$translucent")
   :channelCutout?"vtf-alpha-coverage":"none";
  if(alphaCoverage)material.alphaCoverage=alphaCoverage;
  const alphaTest=material.alphaTest;
  const opaque=index=>!alphaTest||!alpha||alpha[index]>=reference;
  let r=0,g=0,b=0,luminance=0,samples=0;
  for(let index=0;index<total;index++){
   if(!opaque(index))continue;
   const sr=grid[index*3],sg=grid[index*3+1],sb=grid[index*3+2];
   r+=sr;g+=sg;b+=sb;samples++;
   // The grid holds sRGB bytes; lighting maths is linear.
   luminance+=luminanceOf(Math.pow(sr/255,2.2),Math.pow(sg/255,2.2),Math.pow(sb/255,2.2));
  }
  if(samples===0){r=0;g=0;b=0;luminance=0;samples=total;}
  material.meanColor=[Math.round(r/samples),Math.round(g/samples),Math.round(b/samples)];
  material.albedoLuminance=Number((luminance/samples).toFixed(5));
  if(!material.gridData)material.gridData=flatGrid(material.color,VILLA_TEXTURE_GRID);
 /* Dark model VTFs get a bounded, hue-preserving lift; world materials already
  * reach the frame through a real lightmap bake and are left alone. The grid
  * holds sRGB bytes, so the lift is applied in linear light and converted back
  * -- lifting raw sRGB bytes instead would clip the highlights and shift hue. */
 material.albedoLift=1;
 if(material.role==="model"){
  const {threshold,maxLift,curve}=VILLA_DARK_MATERIAL_LIFT;
  const measured=samples>0?luminance/samples:0;
  if(measured>0&&measured<threshold){
   /* A gentle curve, bounded at 1.5. Measured on the art map through this
    * renderer's own decode: `furniture_desk01a` lands on linear 0.0092, and the
    * previous 2.6 bound put 2.19 on it -- the desk then read as bright gold,
    * not walnut, which is the Round-4 orange defect returning by another route.
    * 1.5/0.35 lifts it to the 1.5 cap and leaves the lighter woods between 1.1
    * and 1.37, so both ends of the brief's 0.005..0.45 mean range read as
    * furniture instead of either burnt or orange. */
   const lift=clamp(Math.pow(threshold/Math.max(measured,1e-6),curve),1,maxLift);
   material.albedoLift=Number(lift.toFixed(3));
   /* How much of this texel's chroma is treated as missing-reflection artefact:
    * stronger the darker the authored wood, so near-threshold walnut keeps its
    * warmth while a lacquered desk (linear 0.008) stops reading as orange. */
   const desaturation=Number((VILLA_DARK_MATERIAL_LIFT.desaturation*
    clamp(1-measured/threshold,0.25,1)).toFixed(3));
   material.albedoDesaturation=desaturation;
   const grid=material.gridData;
   let sumR=0,sumG=0,sumB=0,sumLum=0,count=0;
   for(let index=0;index<total;index++){
    if(!opaque(index))continue;
    const linear=[0,1,2].map(channel=>
     Math.pow(grid[index*3+channel]/255,2.2)*lift);
    const luma=0.2126*linear[0]+0.7152*linear[1]+0.0722*linear[2];
    let lifted=linear;
    if(desaturation>0){
     /* Blend toward the texel's own linear luminance. Mixing toward luma is
      * luma-preserving by construction -- it re-saturates nothing and cannot
      * brighten the piece -- which is exactly the neutral light a real
      * `$env_cubemap` reflection adds on top of the paint. */
     lifted=linear.map(channel=>luma+(channel-luma)*(1-desaturation));
    }
    for(let channel=0;channel<3;channel++){
     const at=index*3+channel;
     grid[at]=Math.min(255,Math.round(Math.pow(Math.min(1,lifted[channel]),1/2.2)*255));
    }
    sumR+=grid[index*3];sumG+=grid[index*3+1];sumB+=grid[index*3+2];
    sumLum+=luma;count++;
   }
   if(count>0){
    material.meanColor=[Math.round(sumR/count),Math.round(sumG/count),Math.round(sumB/count)];
    material.albedoLuminance=Number((sumLum/count).toFixed(5));
   }
  }
 }
 return material;
}

/** MDL texture table (`mstudiotexture_t`, 64 bytes each, relative name
 * offsets). This is the model's own material list and the index the VTX strip
 * groups carry, so a triangle's material is the studio file's own answer
 * rather than a guess from the model's name. */
export function readMdlTextureNames(mdl){
 if(!Buffer.isBuffer(mdl)||mdl.length<220)refuse("VILLA_MDL_TEXTURE","MDL too small");
 if(mdl.toString("latin1",0,4)!=="IDST")refuse("VILLA_MDL_TEXTURE","not a studio model header");
 const count=mdl.readInt32LE(204),tableStart=mdl.readInt32LE(208);
 const cdCount=mdl.readInt32LE(212),cdStart=mdl.readInt32LE(216);
 if(count<0||count>64||cdCount<0||cdCount>32)
  refuse("VILLA_MDL_TEXTURE","model texture or search-path count is not bounded");
 const nameAt=(base,bound)=>{
  if(base<0||base>=bound)refuse("VILLA_MDL_TEXTURE","model string offset outside the file");
  const end=mdl.indexOf(0,base);
  if(end<0||end-base>260)refuse("VILLA_MDL_TEXTURE","unterminated model material name");
  return mdl.toString("utf8",base,end);
 };
 const searchPaths=[];
 if(cdCount>0){
  if(cdStart<0||cdStart+cdCount*4>mdl.length)
   refuse("VILLA_MDL_TEXTURE","model search-path table outside the file");
  /* These name offsets are ABSOLUTE file offsets, unlike the texture table's
   * relative ones -- measured on every installed HL2 prop model. */
  for(let index=0;index<cdCount;index++){
   const offset=mdl.readInt32LE(cdStart+index*4);
   if(offset===0)continue;
   searchPaths.push(nameAt(offset,mdl.length).replace(/\\/g,"/").toLowerCase());
  }
 }
 if(count>0&&(tableStart<0||tableStart+count*64>mdl.length))
  refuse("VILLA_MDL_TEXTURE","model texture table outside the file");
 const names=[];
 for(let index=0;index<count;index++){
  const base=tableStart+index*64;
  const nameOffset=mdl.readInt32LE(base);
  const path=nameAt(base+nameOffset,mdl.length).replace(/\\/g,"/").toLowerCase();
  names.push(path);
 }
 return {names,searchPaths};
}

/* Per-model budgets. The whole villa is ~27 distinct models and 11.7k real
 * triangles at LOD0, so these are generous for the real content yet still
 * bound one hostile model's effect on the Chrome capture. */
const VILLA_MODEL_TRIANGLE_BUDGET=6000,VILLA_MODEL_VERTEX_BUDGET=6000;
const VILLA_MODEL_TOTAL_TRIANGLE_BUDGET=90000,VILLA_MODEL_TOTAL_VERTEX_BUDGET=120000;
const MODEL_MESH_CACHE=new Map();

/* Typed arrays must be serialised by their BYTES, not by copying element
 * values one-per-byte: `Buffer.from(typedArray)` truncates every float. */
const bytesOf=typed=>Buffer.from(
 Buffer.from(typed.buffer,typed.byteOffset,typed.byteLength));

const failMesh=(modelPath,code,reason)=>({ok:false,modelPath,code,reason});

/** Decode REAL LOD0 model-space triangles for one prop model from the installed
 * VPK, using the same audited MDL/VVD/VTX decoder as the native mesh inspector.
 * A model that genuinely lacks a sidecar or exceeds the review budget reports
 * `ok:false` with its reason; the caller then draws its hull instead and counts
 * the substitution, so "furniture is a solid block" is never silently true. */
export function loadVillaModelMesh(modelPath,{vpkIndexes=[]}={}){
 const key=String(modelPath??"").toLowerCase();
 if(!/\.mdl$/.test(key))return failMesh(key,"VILLA_MESH_PATH","not a .mdl prop model");
 const cacheKey=key+"|"+vpkIndexes.join(",");
 if(MODEL_MESH_CACHE.has(cacheKey))return MODEL_MESH_CACHE.get(cacheKey);
 if(vpkIndexes.length===0){
  const result=failMesh(key,"VILLA_MESH_NO_VPK","no VPK index was supplied");
  MODEL_MESH_CACHE.set(cacheKey,result);
  return result;
 }
 const stem=key.slice(0,-4),parts={};
 for(const ext of [".mdl",".vvd",".dx90.vtx"]){
  const located=findInIndexes(vpkIndexes,stem+ext);
  if(!located){
   const result=failMesh(key,"VILLA_MESH_SIDECAR_MISSING",
    "no installed VPK entry for "+stem+ext);
   MODEL_MESH_CACHE.set(cacheKey,result);
   return result;
  }
  parts[ext]=Buffer.from(located.content);
 }
 let result=null;
 try{
  const mdl=parts[".mdl"],vvd=parts[".vvd"],vtx=parts[".dx90.vtx"];
  if(mdl.toString("latin1",0,4)!=="IDST")
   result=failMesh(key,"VILLA_MESH_MDL","installed .mdl is not a studio model");
  else if(vvd.toString("latin1",0,4)!=="IDSV")
   result=failMesh(key,"VILLA_MESH_VVD","installed .vvd is not a vertex file");
  else if(vtx.readInt32LE(0)!==7)
   result=failMesh(key,"VILLA_MESH_VTX","installed .dx90.vtx is not version 7");
  else if(mdl.readUInt32LE(8)!==vvd.readUInt32LE(8)||
   mdl.readUInt32LE(8)!==vtx.readUInt32LE(16))
   result=failMesh(key,"VILLA_MESH_CHECKSUM","model and sidecar checksums disagree");
  else{
   const decoded=inspectModelBuffersForTesting(mdl,vvd,vtx,{body:0});
   const triangles=decoded.topology.triangles;
   const vertices=decoded.pool.vertices,texcoords=decoded.pool.texcoords;
   if(triangles.length<4)
    result=failMesh(key,"VILLA_MESH_EMPTY","decoded model carries no triangles");
   else if(triangles.length>VILLA_MODEL_TRIANGLE_BUDGET||
    vertices.length>VILLA_MODEL_VERTEX_BUDGET)
    result=failMesh(key,"VILLA_MESH_BUDGET","model exceeds the per-model review budget");
   else{
    /* Real bounds of the referenced vertices, and the outward-normal sign. The
     * installed strips are wound clockwise seen from outside, so for these
     * models the geometric normal `cross(b-a,c-a)` points INTO the solid and
     * a closed surface gives a negative signed volume. `winding` records that
     * measured sign directly: multiply the geometric normal by it to get the
     * outward one. This is measured per model, not assumed globally. */
    const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
    let volume=0;
    for(const triangle of triangles){
     const [a,b,c]=triangle.map(index=>vertices[index]);
     volume+=a[0]*(b[1]*c[2]-b[2]*c[1])-a[1]*(b[0]*c[2]-b[2]*c[0])+
      a[2]*(b[0]*c[1]-b[1]*c[0]);
     for(const point of [a,b,c])for(let axis=0;axis<3;axis++){
      if(point[axis]<min[axis])min[axis]=point[axis];
      if(point[axis]>max[axis])max[axis]=point[axis];
     }
    }
    if(min.some((value,axis)=>!Number.isFinite(value)||!Number.isFinite(max[axis])||
     Math.abs(value)>4096||Math.abs(max[axis])>4096))
     result=failMesh(key,"VILLA_MESH_GEOMETRY","decoded model bounds are not reviewable");
    else{
     const {names,searchPaths}=readMdlTextureNames(mdl);
     result={ok:true,modelPath:key,lod:0,
      vertexCount:vertices.length,referencedVertexCount:new Set(triangles.flat()).size,
      triangleCount:triangles.length,stripGroups:decoded.topology.stripGroupCount,
      strips:decoded.topology.stripCount,fixupValidated:decoded.pool.fixupValidated,
      mdlVersion:mdl.readInt32LE(4),studioChecksum:mdl.readUInt32LE(8),
      winding:volume>=0?1:-1,signedVolume:Number((volume/6).toFixed(1)),      modelSpaceBounds:{min:min.map(round3),max:max.map(round3)},
      vertices,texcoords,triangles,
      triangleMaterialIndices:decoded.topology.triangleMaterialIndices,
      materialNames:names,searchPaths,bodySelections:decoded.topology.bodySelections};
    }
   }
  }
 }catch(error){
  if(!(error instanceof VmfError))throw error;
  result=failMesh(key,error.code,error.message);
 }
 MODEL_MESH_CACHE.set(cacheKey,result);
 return result;
}

/** Resolve one studio texture name to real VPK bytes: the model's VMT through
 * its own search paths, then `$basetexture`, then the VTF. Nothing is invented
 * -- when the chain breaks the reason is recorded and the caller uses the VTF
 * that is actually named, or the model colour. */
function resolveModelMaterialName(name,modelPath,searchPaths,vpkIndexes){
 const lower=String(name??"").toLowerCase().replace(/\\/g,"/");
 if(!lower)return {ok:false,reason:"empty studio material name"};
 const modelDir=modelPath.replace(/^models\//,"").replace(/\/[^/]+$/,"");
 const candidates=[];
 const add=path=>{if(path&&!candidates.includes(path))candidates.push(path);};
 if(lower.includes("/")){
  add("materials/"+lower+".vmt");
  add("materials/models/"+lower+".vmt");
 }else{
  for(const dir of searchPaths)add("materials/models/"+dir+"/"+lower+".vmt");
  add("materials/models/"+modelDir+"/"+lower+".vmt");
  add("materials/"+lower+".vmt");
 }
 for(const vmtPath of candidates){
  const vmt=findInIndexes(vpkIndexes,vmtPath);
  if(!vmt)continue;
  const referenced=vmtBaseTexture(vmt.content);
  if(referenced)
   return {ok:true,vmtPath,vtfPath:referenced};
  return {ok:false,reason:"VMT has no $basetexture: "+vmtPath,vmtPath};
 }
 const direct=["materials/models/"+modelDir+"/"+lower+".vtf","materials/"+lower+".vtf"];
 for(const vtfPath of direct){
  if(findInIndexes(vpkIndexes,vtfPath))return {ok:true,vmtPath:null,vtfPath};
 }
 return {ok:false,reason:"no installed VMT or VTF for studio material "+lower};
}

/** Append one decoded material per distinct model VTF and hand back the map
 * from (model, studio material) to the packet material index. */
function buildModelMaterials({modelMeshes,materials,vpkIndexes,mode}){
 const byName=new Map();
 const seen=new Map();
 const textureCache=new Map();
 for(const mesh of modelMeshes){
  if(!mesh.ok)continue;
  const mapping=[];
  for(const name of mesh.materialNames){
   const key=mesh.modelPath+"|"+name;
   if(byName.has(key)){mapping.push(byName.get(key));continue;}
   if(textureCache.has(key)){mapping.push(textureCache.get(key));continue;}
   const resolved=resolveModelMaterialName(name,mesh.modelPath,mesh.searchPaths,vpkIndexes);
   let materialIndex=-1;
   if(resolved.ok){
    if(seen.has(resolved.vtfPath)){
     materialIndex=seen.get(resolved.vtfPath);
    }else{
     const vtf=findInIndexes(vpkIndexes,resolved.vtfPath);
     if(vtf){
      const vtfBytes=Buffer.from(vtf.content);
      const decoded=mode==="flat"?{ok:false,code:"VILLA_FLAT_MODE",reason:"flat mode"}:decodeVtfGrid(vtfBytes,VILLA_TEXTURE_GRID);
      /* The studio material's own VMT is where `$alphatest` lives. Foliage
       * props (`potted_plant`, `planter`) cut their leaf cards out of a quad
       * with it; ignoring the flag painted the discarded texels as magenta and
       * black blocks. Read before the material is recorded, so the shader and
       * the manifest agree about which materials cut out. */
      const modelVmt=resolved.vmtPath?findInIndexes(vpkIndexes,resolved.vmtPath):null;
      const vmtTransparency=parseVmtTransparency(modelVmt?.content??null,
       {materialPath:resolved.vtfPath.replace(/^materials\//i,"").replace(/\.vtf$/i,"")});
      const material={index:materials.length,
       name:resolved.vtfPath.replace(/\.vtf$/i,""),color:[128,128,128],
       width:decoded.ok?decoded.width:256,height:decoded.ok?decoded.height:256,
       source:materials.length>=0?"model-"+ (decoded.ok?"vtf":"reflectivity"):"model",
       detail:{modelPath:mesh.modelPath,studioMaterial:name,
        vmtPath:resolved.vmtPath,vtfPath:resolved.vtfPath,
        path:decoded.ok?decoded.path:null,reason:decoded.ok?null:decoded.reason,
        hasAlpha:decoded.ok?!!decoded.hasAlpha:false},
       transparency:vmtTransparency,role:"model",boundaries:[]};
      material.gridData=decoded.ok?decoded.gridData:
       flatGrid(meanColorOf(material),VILLA_TEXTURE_GRID);
      material.alphaData=decoded.ok?decoded.alphaData:null;
      finishMaterial(material);
      if(!decoded.ok){
       material.gridData=flatGrid(material.meanColor,VILLA_TEXTURE_GRID);
       material.alphaData=null;
       material.boundaries.push("model VTF could not be decoded; mean model colour used");
      }
      materials.push(material);
      seen.set(resolved.vtfPath,material.index);
      materialIndex=material.index;
     }
    }
   }
   if(materialIndex<0){
    const material={index:materials.length,name:"model-fallback:"+mesh.modelPath,color:[150,150,150],
     width:256,height:256,source:"model-missing-texture",role:"model",
     detail:{modelPath:mesh.modelPath,studioMaterial:name,reason:resolved.reason},
     boundaries:["studio material did not resolve to an installed VTF; neutral grey used"]};
    material.gridData=flatGrid(material.color,VILLA_TEXTURE_GRID);
    finishMaterial(material);
    materials.push(material);
    materialIndex=material.index;
   }
   byName.set(key,materialIndex);
   textureCache.set(key,materialIndex);
   mapping.push(materialIndex);
  }
  mesh.materialByStudioIndex=mapping;
 }
 return byName;
}

function meanColorOf(material){
 return material.meanColor??material.color??[128,128,128];
}

/* ------------------------------------------------------------------- props */

const ROLE_RULES=Object.freeze([
 ["door",/^prop_door_rotating$|door0|door02|door_dynamic/],
 ["bed",/bed001|mattress|furniture_bed|bed02/],
 ["seating",/couch|sofa|armchair|chair|bench|stool/],
 ["table",/table|desk|counter|kitchen_counter/],
 ["storage",/shelf|dresser|drawer|cabinet|bookshelf|shelfunit|vanity|file_cabinet/],
 ["appliance",/refrigerator|stove|microwave|oven|dishwasher/],
 ["sanitary",/toilet|bathtub|sink|radiator|shower/],
 ["lighting",/lamp|light|ceiling_light|wall_lamp|lightbulb|lightsconce/],
 ["outdoor",/patio|planter|shrub|ivy|claypot|pot0|tree|foliage/],
 ["decor",/tv|monitor|radio|vending|clock|picture|rug/]
]);

const ROLE_COLORS=Object.freeze({
 seating:[200,127,90], table:[185,139,82], bed:[169,116,143], storage:[138,123,176],
 appliance:[111,162,184], sanitary:[127,196,216], lighting:[240,201,106],
 outdoor:[127,176,105], door:[217,140,63], decor:[154,167,180], fixture:[176,184,192]
});

/** Documented measured hulls (mm: spec §5.3). Used only when the MDL header is
 * unreachable; every use is recorded as `hullSource:"spec-table"`. */
const SPEC_HULLS=Object.freeze({
 "models/props_c17/furniturecouch001a.mdl":{w:45.3,d:77.4,h:33.0,minZ:-16.9},
 "models/props_c17/furniturecouch002a.mdl":{w:32.4,d:57.4,h:37.8,minZ:-19.0},
 "models/props_c17/furniturechair001a.mdl":{w:20.5,d:19.8,h:34.6,minZ:-20.1},
 "models/props_c17/chair_stool01a.mdl":{w:22.6,d:21.5,h:36.1,minZ:0},
 "models/props_c17/furnituretable001a.mdl":{w:49.6,d:49.1,h:37.0,minZ:-18.2},
 "models/props_c17/furnituretable002a.mdl":{w:40.1,d:68.2,h:37.3,minZ:-18.4},
 "models/props_c17/furnituretable003a.mdl":{w:30.8,d:54.0,h:21.7,minZ:-10.8},
 "models/props_c17/furniturebed001a.mdl":{w:80.3,d:42.6,h:36.6,minZ:-18.4},
 "models/props_c17/furnituremattress001a.mdl":{w:75.2,d:37.8,h:6.1,minZ:-3.2},
 "models/props_c17/furnituredresser001a.mdl":{w:35.0,d:59.3,h:81.8,minZ:-40.8},
 "models/props_c17/furnitureshelf001a.mdl":{w:17.2,d:46.2,h:87.0,minZ:-43.5},
 "models/props_c17/shelfunit01a.mdl":{w:79.0,d:21.0,h:93.1,minZ:0},
 "models/props_c17/furnituretoilet001a.mdl":{w:24.9,d:22.6,h:94.0,minZ:-47.1},
 "models/props_c17/furnituresink001a.mdl":{w:22.7,d:27.8,h:45.1,minZ:-22.8},
 "models/props_c17/furniturebathtub001a.mdl":{w:76.3,d:31.5,h:23.6,minZ:-11.6},
 "models/props_c17/furniturestove001a.mdl":{w:35.4,d:53.3,h:40.5,minZ:-20.3},
 "models/props_c17/light_domelight01_off.mdl":{w:32.0,d:32.0,h:7.4,minZ:-6.8},
 "models/props_c17/door01_left.mdl":{w:11.7,d:48.6,h:108.6,minZ:-54.3},
 "models/props_c17/door02_double.mdl":{w:11.7,d:46.4,h:108.6,minZ:-54.3},
 "models/props_interiors/furniture_couch01a.mdl":{w:39.9,d:78.0,h:43.2,minZ:-21.6},
 "models/props_interiors/furniture_couch02a.mdl":{w:37.7,d:46.8,h:43.7,minZ:-21.8},
 "models/props_interiors/furniture_chair01a.mdl":{w:20.8,d:20.7,h:42.5,minZ:-21.2},
 "models/props_interiors/furniture_chair03a.mdl":{w:19.6,d:19.6,h:39.0,minZ:-19.5},
 "models/props_interiors/furniture_desk01a.mdl":{w:36.4,d:67.8,h:39.6,minZ:-19.8},
 "models/props_interiors/furniture_shelf01a.mdl":{w:19.0,d:49.0,h:87.3,minZ:-43.6},
 "models/props_interiors/furniture_cabinetdrawer01a.mdl":{w:23.2,d:57.2,h:58.6,minZ:-29.3},
 "models/props_interiors/furniture_lamp01a.mdl":{w:19.0,d:19.0,h:67.4,minZ:-33.6},
 "models/props_interiors/refrigerator01a.mdl":{w:32.8,d:33.8,h:75.7,minZ:-37.8},
 "models/props_interiors/sinkkitchen01a.mdl":{w:23.9,d:28.1,h:35.6,minZ:-17.8},
 "models/props_interiors/bathtub01a.mdl":{w:98.5,d:39.5,h:38.6,minZ:-10.0},
 "models/props_interiors/furniture_vanity01a.mdl":{w:25.2,d:55.4,h:70.9,minZ:-35.4},
 "models/props_interiors/handrailcluster02a.mdl":{w:5.1,d:98.2,h:59.6,minZ:-29.7},
 "models/props_interiors/pot01a.mdl":{w:13.2,d:14.1,h:10.3,minZ:-5.2},
 "models/props_interiors/radiator01a.mdl":{w:10.6,d:50.3,h:36.8,minZ:-18.5},
 "models/props_wasteland/kitchen_counter001a.mdl":{w:65.3,d:64.6,h:40.6,minZ:-20.3},
 "models/props_lab/desklamp01.mdl":{w:17.6,d:12.3,h:20.6,minZ:-9.1},
 "models/props_foliage/shrub_01a.mdl":{w:82.5,d:65.7,h:71.6,minZ:-1.6},
 "models/props/cs_office/sofa.mdl":{w:45.2,d:105.2,h:45.4,minZ:-0.3},
 "models/props/cs_office/table_coffee.mdl":{w:33.1,d:65.6,h:24.7,minZ:-0.3},
 "models/props/de_tides/patio_table.mdl":{w:85.2,d:98.9,h:116.8,minZ:-0.3},
 "models/props/de_tides/patio_chair.mdl":{w:28.6,d:26.4,h:58.6,minZ:-0.3},
 "models/props/de_tides/planter.mdl":{w:23.8,d:75.3,h:33.9,minZ:-1.6}
});

const MDL_CACHE=new Map();
function mdlHull(modelPath,vpkIndexes){
 if(!modelPath||vpkIndexes.length===0)return null;
 if(MDL_CACHE.has(modelPath))return MDL_CACHE.get(modelPath);
 let hull=null;
 for(const indexPath of vpkIndexes){
  try{
   const located=locateAssetInValveVpk(indexPath,modelPath.replace(/\.mdl$/i,".mdl"));
   if(!located.found)continue;
   const info=inspectSourceMdlHeader(Buffer.from(located.content));
   hull={min:info.headerHullBounds.min.map(round3),max:info.headerHullBounds.max.map(round3),
    source:"mdl-header",mdlSha256:digest(Buffer.from(located.content)),
    archiveIndex:located.archiveIndex};
   break;
  }catch(error){
   if(error instanceof VmfError&&/^VPK_/.test(error.code))continue;
   if(error instanceof VmfError&&/^MDL_/.test(error.code)){hull=null;break;}
   throw error;
  }
 }
 MDL_CACHE.set(modelPath,hull);
 return hull;
}

function resolveHull(modelPath,vpkIndexes,role){
 const measured=mdlHull(modelPath,vpkIndexes);
 if(measured)return measured;
 const spec=modelPath?SPEC_HULLS[modelPath.toLowerCase()]:null;
 if(spec){
  const halfW=spec.w/2,halfD=spec.d/2;
  return {min:[-round3(halfW),-round3(halfD),round3(spec.minZ)],
   max:[round3(halfW),round3(halfD),round3(spec.minZ+spec.h)],
   source:"spec-table",mdlSha256:null,archiveIndex:null};
 }
 const generic={seating:[22,36,42],table:[30,50,40],bed:[40,22,20],storage:[18,32,60],
  appliance:[30,30,70],sanitary:[24,20,40],lighting:[16,16,12],outdoor:[30,30,40],
  door:[6,24,54],decor:[16,16,20],fixture:[24,24,40]}[role]??[24,24,40];
 return {min:[-generic[0],-generic[1],-generic[2]],
  max:[generic[0],generic[1],generic[2]],source:"role-estimate",mdlSha256:null,archiveIndex:null};
}

function roleOf(classname,modelPath){
 const haystack=String(modelPath??"").toLowerCase();
 for(const [role,pattern] of ROLE_RULES)if(pattern.test(haystack))return role;
 if(/door/.test(String(classname??"")))return "door";
 return "fixture";
}

/** A luminaire is a prop whose own model is a lamp fitting: the shade/glass
 * that should glow. It is separate from `role==="lighting"` because some lamp
 * models carry a base/frame the eye expects to stay dark, and because a shade
 * only lights up when the map actually put a light entity inside it. */
const LUMINAIRE_MODEL=/lamp|sconce|light_|domelight|ceiling_light|lightbulb|chandelier|pendant|fixture_light/i;
function isLuminaireModel(modelPath){
 return LUMINAIRE_MODEL.test(String(modelPath??""));
}

/** The nearest real light entity within `reach`, or null. A prop only glows
 * when the map declares a light where it stands -- otherwise an unlit shade
 * would self-illuminate and lie about the scene. */
function nearestLightRig(rig,origin,reach=140){
 const candidates=[];
 for(const light of rig.point)candidates.push({kind:"point",light,
  color:light.color,brightness:light.brightness,
  distance:length(sub(light.origin,origin))});
 for(const light of rig.spot)candidates.push({kind:"spot",light,
  color:light.color,brightness:light.brightness,
  distance:length(sub(light.origin,origin))});
 candidates.sort((left,right)=>left.distance-right.distance);
 const best=candidates[0];
 if(!best||best.distance>reach)return null;
 return {kind:best.kind,distance:Number(best.distance.toFixed(1)),
  color:best.color.map(value=>round3(value)),
  brightness:round3(best.brightness)};
}

function shortModel(modelPath){
 if(!modelPath)return "prop";
 const base=basename(modelPath).replace(/\.mdl$/i,"");
 return base.length>24?base.slice(0,24):base;
}

function num(value,fallback=0){
 const parsed=Number(value);
 return Number.isFinite(parsed)?parsed:fallback;
}

function parseVector3(text){
 if(typeof text!=="string")return null;
 const parts=text.trim().split(/\s+/).map(Number);
 if(parts.length!==3||!parts.every(Number.isFinite))return null;
 return parts;
}

/** Point-in-polygon test on a face's plane, on its dominant axis. */
function pointInFace(face,positions,point){
 const n=face.normal;
 const axis=Math.abs(n[0])>Math.abs(n[1])?(Math.abs(n[0])>Math.abs(n[2])?0:2):
  (Math.abs(n[1])>Math.abs(n[2])?1:2);
 const u=(axis+1)%3,v=(axis+2)%3;
 let inside=false;
 for(let i=0,j=face.count-1;i<face.count;j=i++){
  const ai=(face.first+i)*3,bi=(face.first+j)*3;
  const xi=positions[ai+u],yi=positions[ai+v];
  const xj=positions[bi+u],yj=positions[bi+v];
  if(((yi>point[v])!==(yj>point[v]))&&
   (point[u]<(xj-xi)*(point[v]-yi)/(yj-yi)+xi))inside=!inside;
 }
 return inside;
}

/** Baked light at a world point, sampled from the face whose lightmap covers
 * it. Props have no lightmap of their own (VRAD baked static props only, and
 * the fixture has none), so reading the floor/wall around them is the honest
 * way to put furniture in the same light as the room it stands in. */
function bakedLightAt(point,faces,positions,lightmapLinear){
 /* A vis-only compile has an empty lump 8 (fixtures/compiled/*.bsp are exactly
  * that), so the honest answer is "no baked light here", not a zero sample. */
 if(!lightmapLinear||lightmapLinear.length===0)return null;
 let best=null,bestDistance=Infinity;
 for(const face of faces){
  if(!face.lightmap||face.isSky)continue;
  const planeOffset=dot(point,face.normal)-dot(face.center,face.normal);
  const distance=Math.abs(planeOffset);
  if(distance>24||distance>bestDistance)continue;
  if(!pointInFace(face,positions,point))continue;
  best=face;bestDistance=distance;
 }
 if(!best)return null;
 // Nearest luxel at the projected point; the renderer interpolates, but a
 // single sample per prop face is enough to place furniture in the right zone.
 const lv0=best.lightmapVecs?.[0],lv1=best.lightmapVecs?.[1];
 if(!lv0||!lv1)return null;
 const u=dot(point,lv0)+lv0[3]-best.lightmap.mins[0];
 const v=dot(point,lv1)+lv1[3]-best.lightmap.mins[1];
 const gw=best.lightmap.width+1,gh=best.lightmap.height+1;
 const x=Math.min(gw-1,Math.max(0,Math.round(u)));
 const y=Math.min(gh-1,Math.max(0,Math.round(v)));
 const at=((best.lightmap.offset>>2)+y*gw+x)*3;
 if(at+2>=lightmapLinear.length)return null;
 return [lightmapLinear[at],lightmapLinear[at+1],lightmapLinear[at+2]]
  .map(value=>Number(value.toFixed(3)));
}

/** Every prop in the input, from VMF entities when a VMF is supplied (the
 * authoring truth, and no double counting) and from BSP entities + sprp
 * otherwise. Nothing is filtered by model name: the rendered list is closed
 * over the input and reconciled against propCoverage.missing, so the old
 * "only four hard-coded models were drawn" defect cannot recur.
 */
function collectProps({vmfEntities,bspEntities,staticProps,rig,vpkIndexes,
 faces=[],positions=[],lightmapLinear=null,modelMeshFor=null}){
 const out=[];
 /* A prop is lit by the *space it occupies*, not by the shadowed sliver at its
  * base. Round-3 probed exactly one point -- `box.min[2]+2`, i.e. the floor
  * contact where a VRAD bake is darkest -- so a dark-wood table read 0.009
  * linear light and rendered as burnt black. Three probes at the piece's own
  * mid height (front, centre, back) keep the real room light, and their
  * luminance-ordered result lets the shader add a soft hemisphere fill. */
 const samplePoints=box=>{
  const cx=(box.min[0]+box.max[0])/2, cy=(box.min[1]+box.max[1])/2;
  const height=Math.max(1,box.max[2]-box.min[2]);
  const midZ=box.min[2]+height*0.5;
  const reachX=(box.max[0]-box.min[0])*0.32, reachY=(box.max[1]-box.min[1])*0.32;
  return [[cx,cy,midZ],[cx+reachX,cy-reachY,midZ],[cx-reachX,cy+reachY,midZ]];
 };
 const probe=point=>bakedLightAt(point,faces,positions,lightmapLinear,true);
 const lightFor=box=>{
  const points=samplePoints(box);
  const baked=[];
  for(const point of points){
   const sample=probe(point);
   if(sample)baked.push(sample);
  }
  if(baked.length>0){
   /* Brightest valid probe wins on luminance: the mid-height centre can still
    * fall inside a cupboard's own volume where no floor face faces it, and the
    * honest answer there is the lit surface beside it, not a zero. */
   const scored=baked.map(light=>({light,
    luminance:luminanceOf(light[0],light[1],light[2])}))
    .sort((left,right)=>right.luminance-left.luminance);
   return {light:scored[0].light,lightSource:"bsp-lightmap",
    probeCount:baked.length,probeLuminance:Number(scored[0].luminance.toFixed(4)),
    lightCandidates:scored.slice(0,3).map(row=>row.light)};
  }
  const center=[(box.min[0]+box.max[0])/2,(box.min[1]+box.max[1])/2,
   box.min[2]+(box.max[2]-box.min[2])*0.5];
  return {light:clampFaceLight(irradiance(rig,center,[0,0,1])),
   lightSource:"synthesized",probeCount:0,probeLuminance:null,
   lightCandidates:[clampFaceLight(irradiance(rig,center,[0,0,1]))]};
 };
 /* Real model-space triangles when the installed VPK has them. The prop keeps
  * its hull either way, because camera framing, labels and prop-vs-prop
  * occlusion must stay on the same silhouette the reviewer sees, but
  * `meshSource` is what the renderer draws and it says exactly which path
  * produced it -- "vvd-vtx", or "hull" plus the reason it degraded. */
 const withMesh=row=>{
  const mesh=modelMeshFor?modelMeshFor(row.model):null;
  const ok=!!(mesh&&mesh.ok);
  return {...row,meshSource:ok?"vvd-vtx":"hull",
   meshTriangles:ok?mesh.triangleCount:0,
   meshVertices:ok?mesh.vertexCount:0,
   meshFailure:ok?null:{code:mesh?.code??"VILLA_MESH_NOT_REQUESTED",
    reason:mesh?.reason??"no model mesh resolver was supplied"}};
 };
 const push=row=>{const sampled=lightFor(row.worldAabb);
  /* Emissive eligibility is measured, not assumed from the role: the model must
   * be a luminaire AND a real light entity must stand at it. Recorded per prop
   * so the shader and the manifest cannot disagree about which shades glow. */
  const luminaire=isLuminaireModel(row.model)
   ? nearestLightRig(rig,row.origin??[0,0,0]) : null;
  out.push({...withMesh(row),light:sampled.light,lightSource:sampled.lightSource,
   probeCount:sampled.probeCount,probeLuminance:sampled.probeLuminance,
   lightCandidates:sampled.lightCandidates,
   isLuminaire:!!luminaire,
   emissive:luminaire?{strength:VILLA_LAMP_EMISSIVE.strength,
    rimStrength:VILLA_LAMP_EMISSIVE.rimStrength,
    color:VILLA_LAMP_EMISSIVE.color,
    linearTarget:VILLA_LAMP_EMISSIVE.linearTarget,
    sourceLight:{kind:luminaire.kind,distance:luminaire.distance,
     color:luminaire.color,brightness:luminaire.brightness}}:null});};
 if(Array.isArray(vmfEntities)&&vmfEntities.length>0){
  for(const entity of vmfEntities){
   const values=entity.values??{};
   const classname=values.classname??"";
   if(!/^prop_/.test(classname))continue;
   const origin=parseVector3(values.origin)??[0,0,0];
   const angles=parseVector3(values.angles)??[0,0,0];
   const model=typeof values.model==="string"?values.model.toLowerCase():null;
   const role=roleOf(classname,model);
   const hull=resolveHull(model,vpkIndexes,role);
   const modelscale=num(values.modelscale,1)||1;
   const world=rotateHullBounds(hull,{yawRad:angles[1]*Math.PI/180,modelscale,origin});
   push({id:String(values.id??""),classname,model,short:shortModel(model),
    targetname:typeof values.targetname==="string"?values.targetname:null,
    origin:origin.map(round3),angles:angles.map(round3),yawDeg:round3(angles[1]),
    modelscale,role,color:ROLE_COLORS[role],
    hull:{min:hull.min,max:hull.max},hullSource:hull.source,
    mdlSha256:hull.mdlSha256??null,
    worldAabb:{min:world.min.map(round3),max:world.max.map(round3)},
    source:"vmf",renderamt:num(values.renderamt,255),skin:num(values.skin,0)});
  }
 }else{
  if(Array.isArray(bspEntities)){
   for(const entity of bspEntities){
    const keys=entity.keys??{};
    const classname=entity.classname??"";
    if(!/^prop_/.test(classname))continue;
    const origin=Array.isArray(entity.origin)?entity.origin:[0,0,0];
    const angles=parseVector3(keys.angles)??[0,0,0];
    const model=typeof keys.model==="string"?keys.model.toLowerCase():null;
    const role=roleOf(classname,model);
    const hull=resolveHull(model,vpkIndexes,role);
    const modelscale=num(keys.modelscale,1)||1;
    const world=rotateHullBounds(hull,{yawRad:angles[1]*Math.PI/180,modelscale,origin});
    push({id:String(keys.id??""),classname,model,short:shortModel(model),
     targetname:null,origin:origin.map(round3),angles:angles.map(round3),
     yawDeg:round3(angles[1]),modelscale,role,color:ROLE_COLORS[role],
     hull:{min:hull.min,max:hull.max},hullSource:hull.source,
     mdlSha256:hull.mdlSha256??null,
     worldAabb:{min:world.min.map(round3),max:world.max.map(round3)},
     source:"bsp-entity",renderamt:num(keys.renderamt,255),skin:num(keys.skin,0)});
   }
  }
  for(const prop of staticProps){
   if(!prop.model)continue;
   const role=roleOf("prop_static",prop.model);
   const hull=resolveHull(prop.model.toLowerCase(),vpkIndexes,role);
   const world=rotateHullBounds(hull,{yawRad:prop.angles[1]*Math.PI/180,
    modelscale:prop.modelscale,origin:prop.origin});
   push({id:"static-"+prop.index,classname:"prop_static",
    model:prop.model.toLowerCase(),short:shortModel(prop.model),targetname:null,
    origin:prop.origin.map(round3),angles:prop.angles.map(round3),
    yawDeg:round3(prop.angles[1]),modelscale:prop.modelscale,role,
    color:ROLE_COLORS[role],hull:{min:hull.min,max:hull.max},hullSource:hull.source,
    mdlSha256:hull.mdlSha256??null,
    worldAabb:{min:world.min.map(round3),max:world.max.map(round3)},
    source:"bsp-sprp",renderamt:255,skin:prop.skin});
  }
 }
 return out;
}

/* ------------------------------------------------------------------- views */

function sceneBounds(packet,worldBounds){
 const mins=[...worldBounds.mins],maxs=[...worldBounds.maxs];
 for(const prop of packet){
  for(let axis=0;axis<3;axis++){
   if(prop.worldAabb.min[axis]<mins[axis])mins[axis]=prop.worldAabb.min[axis];
   if(prop.worldAabb.max[axis]>maxs[axis])maxs[axis]=prop.worldAabb.max[axis];
  }
 }
 return {mins,maxs};
}

function floorPatches(faces,positions){
 const patches=[];
 for(const face of faces){
  if(face.normal[2]<0.7)continue;
  if(/^TOOLS\//i.test(face.texture??""))continue;
  const min=[Infinity,Infinity],max=[-Infinity,-Infinity];
  for(let index=face.first;index<face.first+face.count;index++){
   for(let axis=0;axis<2;axis++){
    const value=positions[index*3+axis];
    if(value<min[axis])min[axis]=value;
    if(value>max[axis])max[axis]=value;
   }
  }
  patches.push({material:face.texture??"",z:face.center[2],
   rect:{min,max},area:Math.max(0,max[0]-min[0])*Math.max(0,max[1]-min[1])});
 }
 return patches;
}

function largestPatchFor(patches,matcher){
 let best=null;
 for(const patch of patches){
  if(!matcher.test(patch.material))continue;
  if(!best||patch.area>best.area)best=patch;
 }
 return best;
}

function patchAt(patches,point,{referenceZ=null}={}){
 let best=null;
 for(const patch of patches){
  const {min,max}=patch.rect;
  if(point[0]<min[0]-2||point[0]>max[0]+2||point[1]<min[1]-2||point[1]>max[1]+2)continue;
  /* Horizontal extent alone is not enough: a roof slab spans the whole house
    * and would be chosen over the 40u floor plate the furniture actually stands
    * on, which then made a bedroom camera sample the building's footprint and
    * shoot the bed through a wall. The patch must also be the floor level the
    * subject rests on -- at or below it, inside one storey of it. */
  if(referenceZ!==null&&(patch.z>referenceZ+4||patch.z<referenceZ-200))continue;
  if(!best||patch.area>best.area)best=patch;
 }
 return best;
}

function propCandidates(props,roles,prefer){
 const wanted=Array.isArray(roles)?roles:[roles];
 const scored=props.map((prop,index)=>{
  if(!wanted.includes(prop.role))return null;
  let score=0;
  const model=String(prop.model??"").toLowerCase();
  const base=basename(model);
  for(let rank=0;rank<(prefer??[]).length;rank++)
   if(base.includes(String(prefer[rank]).toLowerCase())||model.includes(String(prefer[rank]).toLowerCase()))
    score=Math.max(score,100-rank);
  const size=(prop.worldAabb.max[0]-prop.worldAabb.min[0])*
   (prop.worldAabb.max[1]-prop.worldAabb.min[1]);
  return {prop,index,score,size};
 }).filter(Boolean);
 scored.sort((left,right)=>right.score-left.score||right.size-left.size||left.index-right.index);
 return scored;
}

/** Cast a ray against the real world polygons and return the nearest hit
 * distance (Infinity when nothing is hit). This is what keeps an interior
 * camera inside the room it is framing instead of inside a wall: the previous
 * behaviour -- a fixed pull-back from a furniture anchor -- put the eye
 * through the plaster on small rooms and produced black frames. */
export function raycastFaces(origin,direction,faces,positions,{maxDistance=8192}={}){
 let best=Infinity;
 for(const face of faces){
  if(face.isSky)continue;
  const n=face.normal;
  const denom=dot(n,direction);
  if(Math.abs(denom)<1e-6)continue;
  const vertex0=(face.first)*3;
  const point0=[positions[vertex0],positions[vertex0+1],positions[vertex0+2]];
  const t=dot(sub(point0,origin),n)/denom;
  if(!(t>0.5)||t>=best||t>maxDistance)continue;
  const hit=add(origin,scale(direction,t));
  // Point-in-polygon on the plane's dominant axis, using the face's real ring.
  const axis=Math.abs(n[0])>Math.abs(n[1])?(Math.abs(n[0])>Math.abs(n[2])?0:2):
   (Math.abs(n[1])>Math.abs(n[2])?1:2);
  const u=(axis+1)%3,v=(axis+2)%3;
  let inside=false;
  for(let i=0,j=face.count-1;i<face.count;j=i++){
   const ai=(face.first+i)*3,bi=(face.first+j)*3;
   const xi=positions[ai+u],yi=positions[ai+v];
   const xj=positions[bi+u],yj=positions[bi+v];
   const intersects=((yi>hit[v])!==(yj>hit[v]))&&
    (hit[u]<(xj-xi)*(hit[v]-yi)/(yj-yi)+xi);
   if(intersects)inside=!inside;
  }
  if(inside)best=t;
 }
 return best;
}

/** Wall-aware camera direction: start from the direction that faces the room
 * centre (so the subject is seen from open floor, not through the wall it
 * stands against) and only deviate as far as needed to find real clearance.
 * Deviations are tried in 15-degree steps out to 90 degrees; the first one with
 * enough clearance wins, otherwise the roomiest one is returned with a warning.
 */
export function bestLookDirection(origin,faces,positions,{prefer=[0,0],minClearance=56}={}){
 const length2=Math.hypot(prefer[0]||0,prefer[1]||0);
 const base=length2>1e-6?Math.atan2(prefer[1],prefer[0]):0;
 let fallback=null;
 for(let step=0;step<=6;step++){
  const deviations=step===0?[0]:[step,-step];
  for(const deviation of deviations){
   const yaw=base+deviation*(Math.PI/12);
   const direction=[Math.cos(yaw),Math.sin(yaw),0];
   const clearance=raycastFaces(origin,direction,faces,positions);
   const distance=Number.isFinite(clearance)?clearance:4096;
   const candidate={yaw,distance,deviationDeg:step*15*Math.sign(deviation||1),
    sufficient:distance>=minClearance};
   if(candidate.sufficient)return candidate;
   if(!fallback||distance>fallback.distance)fallback=candidate;
  }
 }
 return fallback??{yaw:base,distance:0,deviationDeg:0,sufficient:false};
}

/** Segment vs axis-aligned box test (slab method). Used to keep the camera
 * from being placed behind a wardrobe: the wall raycast cannot see props, and a
 * counter standing in the foreground is exactly what made the dining shot a
 * grey slab. */
function boxesIntersect(left,right){
 for(let axis=0;axis<3;axis++){
  if(left.min[axis]>right.max[axis]||right.min[axis]>left.max[axis])return false;
 }
 return true;
}

function segmentHitsBox(from,to,box,{shrink=2}={}){
 const min=[box.min[0]+shrink,box.min[1]+shrink,box.min[2]+shrink];
 const max=[box.max[0]-shrink,box.max[1]-shrink,box.max[2]-shrink];
 let tMin=0,tMax=1;
 for(let axis=0;axis<3;axis++){
  const delta=to[axis]-from[axis];
  if(Math.abs(delta)<1e-9){
   if(from[axis]<min[axis]||from[axis]>max[axis])return false;
   continue;
  }
  let t1=(min[axis]-from[axis])/delta,t2=(max[axis]-from[axis])/delta;
  if(t1>t2){const swap=t1;t1=t2;t2=swap;}
  tMin=Math.max(tMin,t1);tMax=Math.min(tMax,t2);
  if(tMin>tMax)return false;
 }
 return true;
}

/** Resolve one view's anchor to a concrete camera inside the real scene. */
function resolveOneView(view,{bounds,props,patches,faces,positions,warnings}){
 if(Array.isArray(view.eye)&&Array.isArray(view.target))return {...view,anchorSource:"explicit"};
 const kind=view.anchor?.type??"boundary";
 const width=bounds.maxs[0]-bounds.mins[0],depth=bounds.maxs[1]-bounds.mins[1];
 const height=bounds.maxs[2]-bounds.mins[2];
 const center=[(bounds.mins[0]+bounds.maxs[0])/2,(bounds.mins[1]+bounds.maxs[1])/2];
 const framing=view.framing??{};
 const eyeHeight=framing.eyeHeight??64,targetHeight=framing.targetHeight??46;
 const pullBack=framing.pullBack??0.55;
 let anchor=null,anchorSource=null,floorZ=null,rect=null,subjectRadius=null,subjectBox=null;

 if(kind==="prop-role"){
  const candidates=propCandidates(props,view.anchor.roles,view.anchor.prefer);
  const pick=candidates[0];
  if(pick){
   const prop=pick.prop;
   anchor=[(prop.worldAabb.min[0]+prop.worldAabb.max[0])/2,
    (prop.worldAabb.min[1]+prop.worldAabb.max[1])/2];
   floorZ=prop.worldAabb.min[2];
   /* Frame the whole piece, not its centroid: half the largest footprint axis
    * plus its height keeps a 68u dining table from filling the frame. */
   subjectRadius=Math.max(
    (prop.worldAabb.max[0]-prop.worldAabb.min[0])/2,
    (prop.worldAabb.max[1]-prop.worldAabb.min[1])/2,
    (prop.worldAabb.max[2]-prop.worldAabb.min[2])/2)+16;
   subjectBox=prop.worldAabb;
   const patch=patchAt(patches,anchor,{referenceZ:floorZ});
   rect=patch?patch.rect:null;
   if(patch!==null&&patch!==undefined&&patch.z!==undefined&&floorZ===null)floorZ=patch.z;
   anchorSource="prop:"+prop.short+"#"+prop.id;
  }else{
   warnings.push(view.id+": no prop matched roles "+JSON.stringify(view.anchor.roles));
  }
 }else if(kind==="floor-material"){
  const patch=largestPatchFor(patches,view.anchor.match);
  if(patch){
   anchor=[(patch.rect.min[0]+patch.rect.max[0])/2,(patch.rect.min[1]+patch.rect.max[1])/2];
   floorZ=patch.z;rect=patch.rect;
   anchorSource="floor:"+patch.material;
  }else{
   warnings.push(view.id+": no floor patch matched "+String(view.anchor.match));
  }
 }else if(kind==="boundary"){
  const edge=view.anchor.edge??"south";
  const standoff=Math.max(96,Math.round((framing.standoffFrac??0.55)*depth));
  const eyeHeightFrac=framing.eyeHeightFrac??0.45;
  let eye,target;
  if(edge==="south"||edge==="north"){
   const y=edge==="south"?bounds.mins[1]-standoff:bounds.maxs[1]+standoff;
   eye=[center[0],y,bounds.mins[2]+height*eyeHeightFrac];
   target=[center[0],center[1],bounds.mins[2]+height*(framing.targetHeightFrac??0.32)];
  }else if(edge==="east"||edge==="west"){
   const x=edge==="west"?bounds.mins[0]-standoff:bounds.maxs[0]+standoff;
   eye=[x,center[1],bounds.mins[2]+height*eyeHeightFrac];
   target=[center[0],center[1],bounds.mins[2]+height*(framing.targetHeightFrac??0.32)];
  }else{
   const diagonal=Math.hypot(width,depth,height);
   const yaw=(Number(framing.yawDeg)||40)*Math.PI/180,pitch=(Number(framing.pitchDeg)||18)*Math.PI/180;
   eye=[center[0]+Math.cos(yaw)*Math.cos(pitch)*diagonal*1.05,
    center[1]+Math.sin(yaw)*Math.cos(pitch)*diagonal*1.05,
    bounds.mins[2]+height*0.55];
   target=[center[0],center[1],bounds.mins[2]+height*0.3];
  }
  return {...view,eye:eye.map(round3),target:target.map(round3),anchorSource:"bounds:"+edge};
 }else{
  warnings.push(view.id+": unknown anchor type "+String(kind));
 }

 if(!anchor){
  const eye=[center[0],center[1]-depth*0.2,bounds.mins[2]+height*0.5];
  const target=[center[0],center[1],bounds.mins[2]+height*0.35];
  warnings.push(view.id+": fell back to a bounds-relative frame");
  return {...view,eye:eye.map(round3),target:target.map(round3),anchorSource:"fallback-bounds"};
 }

  const roomCenterXY=[((rect?.min[0]??anchor[0]-width*0.25)+
  (rect?.max[0]??anchor[0]+width*0.25))/2,
  ((rect?.min[1]??anchor[1]-depth*0.25)+
  (rect?.max[1]??anchor[1]+depth*0.25))/2];
 const outdoor=view.anchor?.outdoor===true;
 const baseZ=floorZ??bounds.mins[2];
 const eyeZ=baseZ+eyeHeight;
 const targetZ=baseZ+targetHeight;
 /* Establishing-shot placement: stand at the farthest point of the room that
  * still has a clear, unobstructed line to the subject, and look at it. That
  * is how an architectural photograph is composed (wide, two walls, subject in
  * frame), and it is fully determined by the compiled geometry, so two builds
  * of the same BSP produce the same camera. */
 const room=rect??{min:[anchor[0]-width*0.25,anchor[1]-depth*0.25],
  max:[anchor[0]+width*0.25,anchor[1]+depth*0.25]};
 const inset=24;
 const sampleRect=outdoor
  ?{min:[room.min[0]+inset,room.min[1]+inset],max:[room.max[0]-inset,room.max[1]-inset]}
  :{min:[room.min[0]+8,room.min[1]+8],max:[room.max[0]-8,room.max[1]-8]};
 if(sampleRect.max[0]-sampleRect.min[0]<8||sampleRect.max[1]-sampleRect.min[1]<8){
  sampleRect.min=[room.min[0],room.min[1]];sampleRect.max=[room.max[0],room.max[1]];
 }
 const subjectZ=baseZ+Math.max(targetHeight,24);
 const subjectPoint=[anchor[0],anchor[1],subjectZ];
 const candidates=[];
 const steps=9;
 for(let ix=0;ix<steps;ix++)for(let iy=0;iy<steps;iy++){
  const px=sampleRect.min[0]+(sampleRect.max[0]-sampleRect.min[0])*(ix/(steps-1));
  const py=sampleRect.min[1]+(sampleRect.max[1]-sampleRect.min[1])*(iy/(steps-1));
  const eyeCandidate=[px,py,eyeZ];
  const toSubject=sub(subjectPoint,eyeCandidate);
  const distance=Math.hypot(toSubject[0],toSubject[1]);
  if(distance<48)continue;
  /* A shared floor patch (kitchen tile runs under two rooms) must not walk an
   * interior camera into the neighbouring space; the standoff is bounded by the
   * subject, not by the slab. */
  const maxStandoff=outdoor?1400:Math.min(360,Math.max(140,
   subjectRadius!==null?subjectRadius*3.2:200));
  if(distance>maxStandoff)continue;
  if(length(toSubject)<1e-3)continue;
  /* Line of sight to the subject must be clear; otherwise the "farthest"
   * point is just a spot behind a wall with a better number next to it. */
  const blocked=raycastFaces(eyeCandidate,normalize(toSubject),faces,positions,
   {maxDistance:distance-8});
  let visible=!(blocked<distance-8);
  let occluders=0;
  /* Props are not world geometry, so test them separately. A prop between the
   * eye and the subject hides the subject; record how many do, so the ranking
   * can prefer the cleanest standing point instead of all-or-nothing. */
  if(visible){
   /* Samples sit at the subject's own viewing height, spread across its
     * footprint. Sampling down at the base instead reports a desk chair as
     * "blocking the desk" even though the worktop the reviewer needs to see is
     * completely clear -- that is composition, not occlusion. */
   const subjectSamples=[
    [anchor[0],anchor[1],subjectZ],
    [anchor[0]+24,anchor[1],subjectZ],[anchor[0]-24,anchor[1],subjectZ],
    [anchor[0],anchor[1]+24,subjectZ],[anchor[0],anchor[1]-24,subjectZ]];
   for(const prop of props){
    /* Exclude the subject assembly, not just the anchor prop: a mattress sits
     * inside its bed frame, and counting it as an occluder made the bedroom
     * report "blocked" when the only thing in the way was the bed itself. */
    if(subjectBox&&boxesIntersect(prop.worldAabb,subjectBox))continue;
    let occludes=false;
    for(const sample of subjectSamples){
     /* A sample that is itself inside this prop is the subject (or something
      * resting on it), not an occluder: only an intervening prop blocks. */
     const inside=sample[0]>=prop.worldAabb.min[0]&&sample[0]<=prop.worldAabb.max[0]&&
      sample[1]>=prop.worldAabb.min[1]&&sample[1]<=prop.worldAabb.max[1]&&
      sample[2]>=prop.worldAabb.min[2]&&sample[2]<=prop.worldAabb.max[2];
     if(inside)continue;
     if(segmentHitsBox(eyeCandidate,sample,prop.worldAabb)){occludes=true;break;}
    }
    if(occludes){occluders++;visible=false;}
   }
  }
  /* The candidate must be in open space. A point buried in a wall can still
    * report a clear line (the ray escapes along the wall interior), so measure
    * actual free distance around it instead of asking one direction. */
  let freeSpace=Infinity;
  for(let step=0;step<12;step++){
   const angle=step*(Math.PI*2/12);
   const reach=raycastFaces(eyeCandidate,[Math.cos(angle),Math.sin(angle),0],
    faces,positions);
   if(reach<freeSpace)freeSpace=reach;
  }
  const eyeClear=freeSpace>=20;
  candidates.push({eye:eyeCandidate,distance,visible,eyeClear,freeSpace,occluders});
 }
 const inOpenSpace=candidates.filter(candidate=>candidate.eyeClear);
 const pool=inOpenSpace.length>0?inOpenSpace:candidates;
 /* Wall visibility outranks everything, and it is a hard class rather than a
  * tie-breaker: a standing point that cannot see through the wall cannot be
  * saved by being far away or by having no prop in the way. Only inside that
  * class do prop occluders count, and only then does distance decide. */
 pool.sort((left,right)=>(left.visible===right.visible?0:(left.visible?-1:1))||
  left.occluders-right.occluders||
  right.distance-left.distance||left.eye[0]-right.eye[0]||left.eye[1]-right.eye[1]);
 const chosen=pool[0];
 /* The chosen point gives the best sight line, but standing at the far corner
  * makes a 68u table a thumbnail. Keep the direction and shorten the standoff
  * to a framing distance, which stays on the same verified-clear line. */
 const framingDistance=outdoor
  ?null
  :Math.min(190,Math.max(110,subjectRadius!==null?subjectRadius*2.2:140));
 let standingDistance=chosen?chosen.distance:null;
 let eye;
 if(chosen&&framingDistance!==null&&chosen.distance>framingDistance){
  const toward=sub([anchor[0],anchor[1],eyeZ],chosen.eye);
  const planarLength=Math.hypot(toward[0],toward[1]);
  const unit=planarLength>1e-6?[toward[0]/planarLength,toward[1]/planarLength]:[0,1];
  eye=[round3(anchor[0]-unit[0]*framingDistance),
   round3(anchor[1]-unit[1]*framingDistance),round3(eyeZ)];
  standingDistance=framingDistance;
 }else if(chosen){
  eye=[round3(chosen.eye[0]),round3(chosen.eye[1]),round3(eyeZ)];
 }else{
  eye=[round3(anchor[0]),round3(anchor[1]-Math.max(64,
   subjectRadius!==null?subjectRadius*2:120)),round3(eyeZ)];
 }
 let target;
 if(outdoor){
  target=[round3(center[0]),round3(center[1]),round3(baseZ+targetHeight)];
 }else if(subjectRadius!==null){
  target=[round3(anchor[0]),round3(anchor[1]),round3(targetZ)];
 }else{
  target=[round3(anchor[0]),round3(anchor[1]),round3(targetZ)];
 }
 if(!chosen)warnings.push(view.id+": no unobstructed standing point; using a bounds guess");
 return {...view,eye,target,anchorSource,
  standingDistance:standingDistance===null?null:round3(standingDistance),
  sightlineClear:Boolean(chosen&&chosen.visible&&chosen.occluders===0),
  occludingProps:chosen?chosen.occluders:null};
}

/** Deterministic default pyramid (up is +Z), matching Source's Z-up world. */
export function resolveVillaViews({views=VILLA_VIEWS,bounds,props=[],faces=[],positions=[]}={}){
 if(!Array.isArray(views)||views.length<1||views.length>32)
  refuse("VILLA_VIEWS","1..32 views are required");
 const patches=floorPatches(faces,positions);
 const warnings=[];
 const resolved=views.map(view=>{
  if(!view||typeof view.id!=="string"||!/^[a-z0-9-]{2,40}$/.test(view.id))
   refuse("VILLA_VIEW_ID","Each view needs a lowercase id");
  const candidate=resolveOneView(view,{bounds,props,patches,faces,positions,warnings});
  return validateVillaView(candidate,bounds);
 });
 const ids=new Set();
 for(const view of resolved){
  if(ids.has(view.id))refuse("VILLA_VIEW_DUPLICATE","Duplicate view id "+view.id);
  ids.add(view.id);
 }
 return {views:resolved,warnings};
}

export function validateVillaView(view,bounds){
 const eye=Array.isArray(view.eye)?view.eye.map(Number):null;
 const target=Array.isArray(view.target)?view.target.map(Number):null;
 if(!eye||eye.length!==3||!eye.every(Number.isFinite))
  refuse("VILLA_VIEW_EYE","View "+String(view.id)+" needs three finite eye coordinates");
 if(!target||target.length!==3||!target.every(Number.isFinite))
  refuse("VILLA_VIEW_TARGET","View "+String(view.id)+" needs three finite target coordinates");
 const fovDeg=Number(view.fovDeg??65);
 if(!Number.isFinite(fovDeg)||fovDeg<20||fovDeg>120)
  refuse("VILLA_VIEW_FOV","View "+String(view.id)+" fov must be 20..120 degrees");
 const distance=length(sub(target,eye));
 if(!(distance>8))refuse("VILLA_VIEW_DISTANCE","View "+String(view.id)+" eye/target are too close");
 const diagonal=Math.hypot(bounds.maxs[0]-bounds.mins[0],bounds.maxs[1]-bounds.mins[1],
  bounds.maxs[2]-bounds.mins[2]);
 const limits={mins:bounds.mins.map(v=>v-diagonal),maxs:bounds.maxs.map(v=>v+diagonal)};
 for(let axis=0;axis<3;axis++){
  if(eye[axis]<limits.mins[axis]||eye[axis]>limits.maxs[axis])
   refuse("VILLA_VIEW_EYE","View "+String(view.id)+" eye is outside the plausible scene volume");
 }
 return {...view,eye:eye.map(round3),target:target.map(round3),
  fovDeg:round3(fovDeg),up:[0,0,1],distance:round3(distance)};
}

/* ------------------------------------------------------------------- scene */

function clampFaceLight(light){
 return [0,1,2].map(axis=>Number(clamp(light[axis]*0.9+0.05,0,8).toFixed(3)));
}

/** Build the review scene: real geometry, real textures, real baked light,
 * every prop. Pure function of the input bytes, so two builds of the same
 * BSP/VMF are byte-identical (the determinism claim in the manifest). */
export function buildVillaRenderScene({bspPath,vmfPath,vpkIndexPath,mode="textured",
 width=VILLA_DEFAULT_WIDTH,height=VILLA_DEFAULT_HEIGHT,views=VILLA_VIEWS}={}){
 if(!VILLA_MODES.includes(mode))refuse("VILLA_MODE","mode must be one of "+VILLA_MODES.join(","));
 if(!Number.isInteger(width)||width<320||width>3840||
    !Number.isInteger(height)||height<240||height>2160)
  refuse("VILLA_RESOLUTION","width 320..3840 and height 240..2160 are required");
 const bsp=readBoundedFile(bspPath,{label:"BSP",maxBytes:256*1024*1024});
 if(bsp.bytes.subarray(0,4).toString("latin1")!=="VBSP")
  refuse("VILLA_BSP_MAGIC","Expected a Source 1 BSP (VBSP ident)");
 const vmf=readBoundedFile(vmfPath,{label:"VMF",maxBytes:128*1024*1024});
 const vpkIndexes=[];
 const vpkInputs=Array.isArray(vpkIndexPath)?vpkIndexPath:(vpkIndexPath?[vpkIndexPath]:[]);
 for(const candidate of vpkInputs){
  if(typeof candidate!=="string"||!candidate.toLowerCase().endsWith("_dir.vpk"))
   refuse("VILLA_VPK_PATH","vpkIndexPath entries must be *_dir.vpk files");
  if(!existsSync(candidate))refuse("VILLA_VPK_PATH","VPK index does not exist: "+candidate);
  vpkIndexes.push(resolve(candidate));
 }

 const world=buildBspWorld(bsp.bytes);
 const b=Buffer.from(bsp.bytes.buffer,bsp.bytes.byteOffset,bsp.bytes.byteLength);
 const extras=readBspFaceExtras(bsp.bytes,b);
 if(extras.rows.length!==world.geometry.faces.length)
  refuse("VILLA_BSP_FACE_ALIGN","R350 world faces and texinfo rows disagree");

 /* `buildBspWorld` projects entities down to classname/targetname/model/origin,
  * which drops every keyvalue the light rig needs. Re-read the entity lump with
  * the same parser to get the full keys -- without `_light` every lamp in the
  * map collapsed to [1,1,1] at brightness 0.004, so a "lit" lamp had no warm
  * colour to emit and every interior read as grey. */
 const entityLump=(()=>{
  const directory=readBspLumpDirectory(bsp.bytes);
  const entry=directory.lumps[BSP_LUMP.ENTITIES];
  if(!entry||entry.length<2)return null;
  const text=bsp.bytes.toString("utf8",entry.offset,entry.offset+entry.length);
  return parseBspEntities(text);
 })();
 const entities=entityLump?entityLump.map(entity=>({classname:entity.classname,
  targetname:entity.targetname,model:entity.model,origin:entity.origin,
  keys:entity.keys})):world.entities;
 const parsedVmf=parseVmf(vmf.bytes);
 const vmfEntities=parsedVmf.entities.map(node=>{
  const values={};
  for(const child of node.children)if(child.kind==="pair")values[child.key]=child.value;
  return {id:values.id,values};
 });
 const rig=buildLightRig(entities,world.bounds);
 const materialNames=world.textures.map(row=>row.name);
 const materials=buildMaterials({textures:extras.textures,textureNames:materialNames,
  vpkIndexes,mode});
 const materialIndexByName=new Map(materialNames.map((name,index)=>[name,index]));

 const positions=world.geometry.positions;
 const faces=[];
 /* Every distinct prop model is decoded once through the real MDL/VVD/VTX
  * path; the resolver both caches and records which path each model took, so
  * `meshSources` in the manifest is a measured count, not a claim. */
 const modelMeshes=new Map();
 const modelMeshFor=modelPath=>{
  if(!modelPath)return null;
  const key=String(modelPath).toLowerCase();
  if(!modelMeshes.has(key))
   modelMeshes.set(key,loadVillaModelMesh(key,{vpkIndexes}));
  return modelMeshes.get(key);
 };
 const boundaries={
  envmapReflectionImplemented:false,
  skyboxSampled:false,
  displacementTessellated:false,
  modelMeshesParsed:false,
  modelMeshWindingSignVerified:true,
  shadowsFromSunImplemented:false,
  hdrTonemapMatchesEngine:false,
  waterOrFogSurfacesSimulated:false,
  textureFiltering:"128x128 box-filtered DXT1/DXT5 top mip, bilinear",
  lighting:"BSP lump 8 RGBE32 where present, else synthesized warm/cool falloff",
  exposure:"linear albedo x light, gain auto-metered from the scene's own "+
   "radiance, Filmic ACES approximation, sRGB transfer",
  notes:Object.freeze([
   "sky is a fixed vertical gradient (sky.top -> sky.horizon); the map's own "+
    "skybox textures are NOT sampled, so this is not the in-engine sky",
   "env_cubemap reflections are not sampled; glossy surfaces read as diffuse",
   "displacement surfaces are drawn at their base polygon, not tessellated",
   "no runtime shadows: baked lightmap value is the only occlusion cue; models "+
    "are lit by their real world normal against the sampled room light",
   "tonemap is exposure + Filmic ACES + sRGB, not the engine's HDR/auto-exposure pipeline"
  ])
 };
 const missingTextures=[];
 let displacedFaces=0,nodrawFaces=0,skyFaces=0,lightmappedFaces=0;
 const sunDirection=rig.sunDir;
 for(let index=0;index<world.geometry.faces.length;index++){
  const source=world.geometry.faces[index];
  const extra=extras.rows[index];
  const materialIndex=materialIndexByName.get(source.texture??"")??-1;
  const material=materialIndex>=0?materials[materialIndex]:null;
  const flags=extra?.texinfo?.flags??0;
  if((flags&FLAGS.SURF_NODRAW)!==0)nodrawFaces++;
  if((flags&(FLAGS.SURF_SKY|FLAGS.SURF_SKY2D))!==0||/^TOOLS\/TOOLSSKYBOX$/i.test(source.texture??""))
   skyFaces++;
  if((extra?.dispinfo??-1)>=0)displacedFaces++;
  const uv=[],luv=[];
  const texinfo=extra?.texinfo??null;
  const texWidth=material?.width??512,texHeight=material?.height??512;
  let hasLightmap=false;
  for(let vertex=0;vertex<source.count;vertex++){
   const at=(source.first+vertex)*3;
   const point=[positions[at],positions[at+1],positions[at+2]];
   if(texinfo){
    const tv0=texinfo.textureVecs[0],tv1=texinfo.textureVecs[1];
    uv.push([round3((dot(point,tv0)+tv0[3])/texWidth),
     round3((dot(point,tv1)+tv1[3])/texHeight)]);
   }else{
    uv.push([0,0]);
   }
   if(texinfo&&extra.lightofs>=0&&extras.lightingBytes>0){
    const lv0=texinfo.lightmapVecs[0],lv1=texinfo.lightmapVecs[1];
    luv.push([round3(dot(point,lv0)+lv0[3]-extra.mins[0]),
     round3(dot(point,lv1)+lv1[3]-extra.mins[1])]);
    hasLightmap=true;
   }else{
    luv.push([0,0]);
   }
  }
  if(hasLightmap)lightmappedFaces++;
  const light=hasLightmap?[0.7,0.7,0.7]:clampFaceLight(irradiance(rig,source.center,source.normal));
  faces.push({
   first:source.first,count:source.count,
   normal:source.normal.map(round3),center:source.center.map(round3),
   texture:source.texture,materialIndex,uv,luv,
   lightmap:hasLightmap?{offset:extra.lightofs,width:extra.size[0],height:extra.size[1],
    mins:extra.mins.slice()}:null,
   lightmapVecs:texinfo?texinfo.lightmapVecs:null,
   light,flags,
   isSky:(flags&(FLAGS.SURF_SKY|FLAGS.SURF_SKY2D))!==0||
    /^TOOLS\/TOOLSSKYBOX$/i.test(source.texture??""),
   isNoDraw:(flags&FLAGS.SURF_NODRAW)!==0,
   /* Glass is either the material's own `$translucent`/`$alpha` statement or a
    * path under glass/. Keeping both lets the glass pass draw a real blend and
    * the manifest explain which signal classified the surface. */
   isGlass:!!(material?.transparency?.translucent||
    material?.transparency?.glassPath||/^GLASS\//i.test(source.texture??"")),
   glassSource:material?.transparency?.translucent?"vmt":
    (material?.transparency?.glassPath?"path":
     (/^GLASS\//i.test(source.texture??"")?"name":null))
  });
 }
 for(const material of materials){
  if(material.source==="missing-texture"||material.source==="vtf-unsupported")
   missingTextures.push({name:material.name,source:material.source,detail:material.detail});
 }

 /* Static props are only read when the VMF did not supply the prop list:
  * otherwise the same prop would be counted twice (once per source). */
 const gameLump=extrasGameLump(bsp.bytes,b);
 const parsedStatic=readBspStaticProps(b,gameLump);
 const lightmapLinear=materialiseLightmap(b,extras.lighting);
 const props=collectProps({vmfEntities,bspEntities:entities,
  staticProps:parsedStatic.props,rig,vpkIndexes,faces,positions,lightmapLinear,
  modelMeshFor});
 /* Model materials join the same material table the world uses, so a reviewer
  * sees one palette and the Chrome-side sampler has a single code path. */
 const modelMeshList=[...modelMeshes.values()].filter(mesh=>mesh.ok);
 buildModelMaterials({modelMeshes:modelMeshList,materials,vpkIndexes,mode});
 for(const material of materials)finishMaterial(material);
 for(const material of materials){
  if(material.role!=="model")continue;
  if(material.source==="model-missing-texture")
   missingTextures.push({name:material.name,source:material.source,detail:material.detail});
 }
 const meshSources={
  vvdVtx:props.filter(prop=>prop.meshSource==="vvd-vtx").length,
  hullFallback:props.filter(prop=>prop.meshSource!=="vvd-vtx").length
 };
 /* Meter the scene before the views resolve: the number goes into the manifest
  * and into the page, so a reviewer can see the exposure it is judging. */
 /* Meter both kinds separately: a daylight exterior and a VRAD interior are
  * different scenes and must not share one gain. The number goes into the
  * manifest and into the page, so a reviewer can see the exposure it is
  * judging and which kind each view used. */
 const metered={
  interior:measureSceneRadiance({faces,lightmapLinear,materials,kind:"interior"}),
  exterior:measureSceneRadiance({faces,lightmapLinear,materials,kind:"exterior"})
 };
 /* Two units share this packet: a VRAD lightmap holds *radiance* (the art map
  * meters 0.0067 mean, a prop's baked probe ~0.011), while `irradiance()`
  * returns an arbitrary analytic estimate (~0.26 on faces, ~1.6 on props under a
  * lamp). A build that carries both -- a baked map whose props fall back to
  * synthesis, or the handful of faces VRAD skipped -- mixes the two and renders
  * those elements 30-300x the wall beside them, which is what turned round-4's
  * lamp shade into a pure white silhouette and its furniture gold.
  *
  * `irradiance()` has no absolute calibration to recover, so the only honest
  * conversion is a measured one: match the synthesized population's median to
  * the baked population's median, separately for faces and for props (a prop
  * sits closer to a light than a wall does, so the two must not share a factor).
  * A build with no bake at all is internally consistent already and keeps 1. */
 const medianOf=values=>{
  if(values.length===0)return 0;
  const sorted=[...values].sort((left,right)=>left-right);
  return sorted[Math.floor(sorted.length/2)];
 };
 const synthesizedFaceMedian=medianOf(faces.filter(face=>!face.lightmap&&!face.isSky)
  .map(face=>luminanceOf(face.light[0],face.light[1],face.light[2])).filter(v=>v>0));
 /* A baked face's `light` is a constant 0.7 marker, not the luxel value, so the
  * reference has to be read from lump 8 itself -- the same bytes the page
  * samples. Sky faces carry a fixed gradient and are excluded from both sides. */
 const bakedFaceMedian=(()=>{
  if(!lightmapLinear)return 0;
  const values=[];
  for(const face of faces){
   if(!face.lightmap||face.isSky)continue;
   const gw=face.lightmap.width+1,gh=face.lightmap.height+1;
   const base=face.lightmap.offset>>2,total=gw*gh;
   const stride=Math.max(1,Math.ceil(total/16));
   for(let index=0;index<total;index+=stride){
    const at=(base+index)*3;
    if(at+2>=lightmapLinear.length)break;
    values.push(luminanceOf(lightmapLinear[at],lightmapLinear[at+1],lightmapLinear[at+2]));
   }
  }
  return medianOf(values.filter(value=>value>0));
 })();
 const synthesizedPropMedian=medianOf(props.filter(prop=>prop.lightSource==="synthesized")
  .map(prop=>luminanceOf(prop.light[0],prop.light[1],prop.light[2])).filter(v=>v>0));
 const bakedPropMedian=medianOf(props.filter(prop=>prop.lightSource==="bsp-lightmap")
  .map(prop=>luminanceOf(prop.light[0],prop.light[1],prop.light[2])).filter(v=>v>0));
 const faceScale=(lightmappedFaces>0&&bakedFaceMedian>1e-9&&synthesizedFaceMedian>1e-9)
  ?bakedFaceMedian/synthesizedFaceMedian:1;
 const propScale=(bakedPropMedian>1e-9&&synthesizedPropMedian>1e-9)
  ?bakedPropMedian/synthesizedPropMedian:1;
 if(faceScale!==1)
  for(const face of faces){
   if(face.lightmap)continue;
   face.light=face.light.map(channel=>Number((channel*faceScale).toFixed(6)));
  }
 if(propScale!==1)
  for(const prop of props){
   if(prop.lightSource!=="synthesized")continue;
   prop.light=prop.light.map(channel=>Number((channel*propScale).toFixed(6)));
   prop.lightCandidates=prop.lightCandidates.map(row=>
    row.map(channel=>Number((channel*propScale).toFixed(6))));
   if(prop.probeLuminance!==null&&Number.isFinite(prop.probeLuminance))
    prop.probeLuminance=Number((prop.probeLuminance*propScale).toFixed(6));
  }
 const lightScales={interiorMean:metered.interior.mean,
  synthesizedFaceMedian:Number(synthesizedFaceMedian.toExponential(4)),
  bakedFaceMedian:Number(bakedFaceMedian.toExponential(4)),
  faceScale:Number(faceScale.toFixed(4)),
  synthesizedPropMedian:Number(synthesizedPropMedian.toExponential(4)),
  bakedPropMedian:Number(bakedPropMedian.toExponential(4)),
  propScale:Number(propScale.toFixed(4))};
 const propAggregate=sceneBounds(props,world.bounds);
 const distinctModels=[...modelMeshes.keys()];
 const distinctDecoded=modelMeshList.length;
 boundaries.modelMeshesParsed=props.length>0&&meshSources.vvdVtx>0;
 const modelMeshStats={
  distinctModels:distinctModels.length,
  distinctDecoded,
  distinctDecodeFailures:distinctModels.length-distinctDecoded,
  triangles:modelMeshList.reduce((sum,mesh)=>sum+mesh.triangleCount,0),
  referencedVertices:modelMeshList.reduce((sum,mesh)=>sum+mesh.referencedVertexCount,0),
  placedTriangleInstances:props.reduce((sum,prop)=>sum+prop.meshTriangles,0),
  lod:0,bodygroup:0,
  failures:modelMeshList.length===distinctModels?[]:
   [...modelMeshes.values()].filter(mesh=>!mesh.ok)
    .map(mesh=>({model:mesh.modelPath,code:mesh.code,reason:mesh.reason}))
 };
 const resolved=resolveVillaViews({views,bounds:propAggregate,props,faces,
  positions});
 const hullSources=props.reduce((accumulator,prop)=>{
  accumulator[prop.hullSource]=(accumulator[prop.hullSource]??0)+1;return accumulator;
 },{});

 const vmfPropEntities=vmfEntities.filter(entity=>/^prop_/.test(entity.values?.classname??""));
 const missingProps=vmfPropEntities.filter(entity=>{
  const id=String(entity.values?.id??"");
  return !props.some(prop=>prop.id===id&&prop.source==="vmf");
 });
 const propCoverage={
  propSource:vmfEntities.length>0?"vmf":"bsp-entities+sprp",
  vmfPropEntities:vmfPropEntities.length,
  bspStaticProps:parsedStatic.props.length,
  rendered:props.length,
  missing:missingProps.map(entity=>({id:entity.values?.id??null,
   classname:entity.values?.classname??null,model:entity.values?.model??null})),
  hullSources,
  doors:props.filter(prop=>prop.role==="door").length
 };

 const lighting={
  mode:lightmappedFaces>0?"bsp-lightmap":"synthesized-entity-lights",
  lump8Bytes:extras.lightingBytes,
  lightmappedFaces,
  synthesizedFaces:faces.length-lightmappedFaces,
  lightEntities:rig.point.length+rig.spot.length,
  environment:rig.environment?{sunColor:rig.environment.sunColor.map(v=>round3(v)),
   sunBrightness:round3(rig.environment.sunBrightness),
   ambientColor:rig.environment.ambientColor.map(v=>round3(v)),
   ambientBrightness:round3(rig.environment.ambientBrightness),
   sunDir:rig.sunDir.map(v=>round3(v))}:null,
  stylesAppliedOnly:lightmappedFaces>0?["style 0"]:[],
  boundaries:["lightmap styles above 0 are not blended",
   "lightmap samples are (w+1)*(h+1) per face, style 0 only"]
 };

 const scene={
  schema:VILLA_SCENE_SCHEMA,
  mode,width,height,
  source:{bspPath:bsp.path,bspSha256:digest(bsp.bytes),bspBytes:bsp.bytes.length,
   bspVersion:world.source.version,
   vmfPath:vmf.path,vmfSha256:digest(vmf.bytes),vmfBytes:vmf.bytes.length,
   vpkIndexes:[...vpkIndexes],vpkIndexCount:vpkIndexes.length,
   tileEntities:world.stats.entities},
  world:{
   bounds:world.bounds,
   reviewedBounds:propAggregate,
   positions:positions.map(value=>round3(value)),
   faces,
   sky:{top:[90,120,160],horizon:[176,186,196],
    skyname:world.worldspawn?.skyname??null},
   sun:sunDirection.map(round3),
   faceCount:faces.length,
   skippedFaces:world.stats.skippedWorldFaces,
   skyFaces,nodrawFaces,displacedFaces,
   lightmapB64:extras.lightingBytes>0?
    Buffer.from(bsp.bytes.subarray(extras.lighting.offset,
     extras.lighting.offset+extras.lighting.length)).toString("base64"):null
  },
  materials:materials.map(material=>({
   index:material.index,name:material.name,source:material.source,
   width:material.width,height:material.height,color:material.color,
   meanColor:material.meanColor,role:material.role??"world",
   albedoLuminance:material.albedoLuminance,
   albedoLift:material.albedoLift??1,
   albedoDesaturation:material.albedoDesaturation??0,
   transparency:material.transparency??null,
   alphaTest:material.alphaTest??false,
   alphaTestReference:material.alphaTestReference??0.5,
   alphaTestSource:material.alphaTestSource??"none",
   alphaCoverage:material.alphaCoverage??null,
   detail:material.detail,
   boundaries:material.boundaries??[],
   grid:{size:VILLA_TEXTURE_GRID,
    dataBase64:Buffer.from(material.gridData).toString("base64"),
    /* A cutout material needs its alpha bytes in the page; an opaque one sends
     * null rather than 16 KiB of 255s, so the packet stays honest about what
     * the renderer actually reads. */
    alphaBase64:material.alphaTest&&material.alphaData?
     Buffer.from(material.alphaData).toString("base64"):null}
  })),
  props,
  /* Model-space geometry, once per distinct model. Placed instances reference
   * it with their own origin/angles/modelscale, so 50 placements of 27 models
   * cost one copy of the triangles rather than 50. */
  modelMeshes:modelMeshList.map(mesh=>({
   model:mesh.modelPath,
   vertexCount:mesh.vertexCount,referencedVertexCount:mesh.referencedVertexCount,
   triangleCount:mesh.triangleCount,winding:mesh.winding,
   bounds:mesh.modelSpaceBounds,
   materialNames:mesh.materialNames,
   materialByStudioIndex:mesh.materialByStudioIndex??[],
   triangleMaterialIndices:[...new Set(mesh.triangleMaterialIndices)],
   verticesB64:bytesOf(Float32Array.from(mesh.vertices.flat())).toString("base64"),
   texcoordsB64:bytesOf(Float32Array.from(mesh.texcoords.flat())).toString("base64"),
   trianglesB64:bytesOf(Uint32Array.from(mesh.triangles.flat())).toString("base64"),
   triangleMaterialsB64:bytesOf(
    Uint8Array.from(mesh.triangles.map((_,index)=>
     mesh.materialByStudioIndex?.[mesh.triangleMaterialIndices[index]]??0)))
    .toString("base64")
  })),
  modelMeshStats,
  meshSources,
  exposure:{...metered,curve:"filmic-aces-approx",transfer:"srgb",
   targets:{interior:VILLA_INTERIOR_EXPOSURE_TARGET,
    exterior:VILLA_EXTERIOR_EXPOSURE_TARGET},
   spec:VILLA_EXPOSURE_SPEC},
  glass:{opacity:VILLA_GLASS_OPACITY,blendPass:"after-opaque,no-depth-write",
   faces:faces.filter(face=>face.isGlass).length,
   bySource:faces.filter(face=>face.isGlass).reduce((accumulator,face)=>{
    const key=face.glassSource??"unknown";
    accumulator[key]=(accumulator[key]??0)+1;return accumulator;},{})},
  lamp:{emissive:{...VILLA_LAMP_EMISSIVE},fieldGain:VILLA_PROP_FIELD_GAIN,
   bounceFill:VILLA_PROP_BOUNCE_FILL,reflectionFill:VILLA_PROP_REFLECTION_FILL,
   litProps:props.filter(prop=>prop.isLuminaire).length},
  views:resolved.views,
  viewWarnings:resolved.warnings,
  lightRig:{point:rig.point.map(light=>({origin:light.origin.map(round3),
   color:light.color.map(v=>round3(v)),brightness:round3(light.brightness),
   reach:round3(light.reach)})),
   spot:rig.spot.map(light=>({origin:light.origin.map(round3),
    dir:(light.dir??[0,0,-1]).map(round3),
    color:light.color.map(v=>round3(v)),brightness:round3(light.brightness),
    reach:round3(light.reach),outerDeg:round3(light.outer*180/Math.PI)})),
   environment:lighting.environment,ambient:rig.ambient.map(v=>round3(v)),
   lightScale:lightScales},
  lighting,
  propCoverage,
  materialsMissing:missingTextures,
  boundaries,
  stats:{faces:faces.length,props:props.length,views:resolved.views.length,
   materials:materials.length,lightmappedFaces,synthesizedFaces:faces.length-lightmappedFaces,
   vtfDecoded:materials.filter(material=>material.source.startsWith("vtf-")).length,
   modelVtfDecoded:materials.filter(material=>material.role==="model"&&
    material.source.startsWith("model-vtf")).length,
   modelMaterials:materials.filter(material=>material.role==="model").length,
   modelMeshes:modelMeshStats.distinctDecoded,
   modelTriangles:modelMeshStats.triangles,
   propsWithMesh:meshSources.vvdVtx,propsHullFallback:meshSources.hullFallback,
   pixelWidth:width,pixelHeight:height}
 };
 return scene;
}

/** Decode lump 8 into linear RGB exactly as SDK mathlib does:
 * TexLightToLinear(c, exponent) = c * 2^exponent / 255. Returns null when the
 * lump is empty (a vis-only compile), so callers fall back explicitly. */
export function materialiseLightmap(b,lump){
 if(!lump||lump.length===0)return null;
 const count=lump.length>>2;
 const out=new Float32Array(count*3);
 for(let index=0;index<count;index++){
  const at=lump.offset+index*4;
  const scale=Math.pow(2,b.readInt8(at+3))/255;
  out[index*3]=b.readUInt8(at)*scale;
  out[index*3+1]=b.readUInt8(at+1)*scale;
  out[index*3+2]=b.readUInt8(at+2)*scale;
 }
 return out;
}

function extrasGameLump(bytes,b){
 const directory=readBspLumpDirectory(bytes);
 const entry=directory.lumps[35];
 return entry&&entry.length>=4?entry:null;
}

/* -------------------------------------------------------------- page + run */

const VIEWER_SOURCE=`(() => {
"use strict";
const packet = JSON.parse(document.getElementById("villa-scene").textContent);
const canvas = document.getElementById("villa");
const ctx = canvas.getContext("2d", {alpha:false});
canvas.width = packet.width; canvas.height = packet.height;
const W = canvas.width, H = canvas.height;

const stats = {frames:0, faces:0, drawn:0, culled:0, colors:0, coverage:0,
 width:W, height:H, view:null, props:0, triangles:0, labels:true, error:null};
window.__bspWorldStats = stats;

const lightmapLinear = (() => {
  if (!packet.world.lightmapB64) return null;
  const raw = Uint8Array.from(atob(packet.world.lightmapB64), c => c.charCodeAt(0));
  const count = raw.length >> 2;
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const r = raw[i*4], g = raw[i*4+1], b = raw[i*4+2], e = (raw[i*4+3] << 24) >> 24;
    /* SDK mathlib: TexLightToLinear(c, exponent) = c * power2_n[exponent+128]
     * and power2_n[i] = 2^(i-128)/255, i.e. c * 2^exponent / 255. */
    const k = Math.pow(2, e) / 255;
    out[i*3] = r * k; out[i*3+1] = g * k; out[i*3+2] = b * k;
  }
  return out;
})();

const materials = packet.materials.map(m => {
  const bytes = Uint8Array.from(atob(m.grid.dataBase64), c => c.charCodeAt(0));
  /* Alpha is only carried for a cutout material; 0 means "opaque everywhere",
   * which is also the correct answer when the grid has no alpha channel. */
  const alpha = m.grid.alphaBase64
    ? Uint8Array.from(atob(m.grid.alphaBase64), c => c.charCodeAt(0)) : null;
  return {size:m.grid.size, data:bytes, alpha, color:m.color, source:m.source,
    role:m.role || "world", name:m.name,
    alphaTest:!!m.alphaTest, alphaTestReference:m.alphaTestReference ?? 0.5,
    transparency:m.transparency || null};
});

/* Real per-triangle geometry, once per distinct model, decoded from the same
 * MDL/VVD/VTX bytes the scene builder audited. A placement that failed to
 * decode keeps its hull and is counted in packet.meshSources.hullFallback. */
const modelMeshes = new Map();
for (const raw of (packet.modelMeshes || [])) {
  /* Decode the base64 back to a byte view first: the packet carries raw little
   * endian float/uint32 bytes, so the typed array has to be built over a buffer
   * whose byteOffset is aligned for its element size. */
  const bytes = a => {
    const raw64 = atob(a);
    const out = new Uint8Array(raw64.length);
    for (let i = 0; i < raw64.length; i++) out[i] = raw64.charCodeAt(i);
    return out;
  };
  const fl = a => {
    const b = bytes(a), copy = new Uint8Array(b.length);
    copy.set(b);
    return new Float32Array(copy.buffer);
  };
  const u32 = a => {
    const b = bytes(a), copy = new Uint8Array(b.length);
    copy.set(b);
    return new Uint32Array(copy.buffer);
  };
  const u8 = a => bytes(a);
  const vertices = fl(raw.verticesB64), texcoords = fl(raw.texcoordsB64);
  const triangles = u32(raw.trianglesB64), materialsOf = u8(raw.triangleMaterialsB64);
  const triCount = triangles.length / 3;
  const normals = new Float32Array(triCount * 3);
  /* Geometric normal from the strip's own winding. These studio props are open
   * shells (the couch really has 317 unmatched edges), so a culling decision
   * must not rest on winding: the rasteriser shades two-sided and flips the
   * normal toward the eye, exactly like the engine's two-sided prop materials.
   * raw.winding is still recorded as the measured signed-volume orientation. */
  for (let t = 0; t < triCount; t++) {
    const ia = triangles[t*3]*3, ib = triangles[t*3+1]*3, ic = triangles[t*3+2]*3;
    const e1x = vertices[ib]-vertices[ia], e1y = vertices[ib+1]-vertices[ia+1],
      e1z = vertices[ib+2]-vertices[ia+2];
    const e2x = vertices[ic]-vertices[ia], e2y = vertices[ic+1]-vertices[ia+1],
      e2z = vertices[ic+2]-vertices[ia+2];
    const nx = e1y*e2z - e1z*e2y, ny = e1z*e2x - e1x*e2z,
      nz = e1x*e2y - e1y*e2x;
    const len = Math.hypot(nx,ny,nz) || 1;
    normals[t*3] = nx/len; normals[t*3+1] = ny/len; normals[t*3+2] = nz/len;
  }
  modelMeshes.set(raw.model, {vertices, texcoords, triangles, normals,
    materialsOf, triCount, materialByStudioIndex:raw.materialByStudioIndex || []});
}

/* Exposure + Filmic ACES approximation, then sRGB. The table is the same curve
 * the scene's exposure block advertises; the linear input covers 0..32 so a
 * bright window or a direct sun patch still has headroom before it clips. */
const TONE = new Float32Array(4096);
const acesApprox = x => {
  const v = (x*(2.51*x + 0.03))/(x*(2.43*x + 0.59) + 0.14);
  return v < 0 ? 0 : (v > 1 ? 1 : v);
};
for (let i = 0; i < TONE.length; i++) {
  TONE[i] = Math.pow(acesApprox(i / 128), 1/2.2) * 255;
}
const tone = x => TONE[Math.min(TONE.length-1, Math.max(0, Math.round(x * 128)))];
/* Exposure and bounce are measured per build by the scene builder, per view
 * kind: a daylight exterior and a VRAD interior are different scenes. The
 * page reads whichever kind the view being rendered belongs to, so a single
 * global gain can never flatten the sunlit envelope again. */
const EXPOSURE_BY_KIND = {
  interior: (packet.exposure && packet.exposure.interior) || null,
  exterior: (packet.exposure && packet.exposure.exterior) || null
};
function exposureFor(kind) {
  const row = EXPOSURE_BY_KIND[kind === "exterior" ? "exterior" : "interior"];
  return { gain: (row && row.gain) || 1, bounce: (row && row.bounce) || 0,
    kind: kind === "exterior" ? "exterior" : "interior",
    mean: row ? row.mean : 0 };
}
const SUN = packet.world.sun || [0.36,0.48,0.8];
const GLASS_OPACITY = (packet.glass && packet.glass.opacity) || 0.38;
/* Sky as reflected in glass: the same gradient the page paints, cooled a
 * little, so a window shows sky colour rather than a grey film. */
const GLASS_REFLECTION = (() => {
  const top = packet.world.sky.top, horizon = packet.world.sky.horizon;
  return [0,1,2].map(k => Math.pow(((top[k]*0.55 + horizon[k]*0.45)/255), 2.2));
})();
const LAMP = (packet.lamp && packet.lamp.emissive) || {color:[1,0.72,0.42],
  strength:5.2, rimStrength:1.7, linearTarget:0.62};
/* How strong the analytic local light field is relative to the room's own
 * sampled radiance. It is a directionality/shaping cue on top of the bake, so
 * it must stay a fraction of the room term -- see the comment at the call site
 * for the measurement that made this a constant instead of an accident. */
const FIELD_GAIN = (packet.props && packet.props.length)
  ? ((packet.lamp && packet.lamp.fieldGain) || 0.55) : 0.55;
const luminanceOf = (r, g, b) => 0.2126*r + 0.7152*g + 0.0722*b;
/* The indirect pass this renderer does not have, as a multiple of the scene's
 * own metered interior radiance. On a build with no bake at all the metered
 * mean was measured from the synthesized values, so this term is already on the
 * right scale there too, and it stays well under the room term so it can never
 * become the dominant light. */
const SCENE_FILL = ((packet.exposure && packet.exposure.interior &&
  Number.isFinite(packet.exposure.interior.mean) ? packet.exposure.interior.mean : 0) *
  ((packet.lamp && packet.lamp.bounceFill) || 0));
/* The additive stand-in for an env-map reflection: a small radiance added AFTER
 * the albedo multiply, on the same metered scale as everything else. This is
 * what reaches the texels the diffuse fill cannot -- see the declared
 * VILLA_PROP_REFLECTION_FILL for the measurement (a desk whose atlas is 52.7%
 * below linear 0.002). */
const SCENE_REFLECTION = ((packet.exposure && packet.exposure.interior &&
  Number.isFinite(packet.exposure.interior.mean) ? packet.exposure.interior.mean : 0) *
  ((packet.lamp && packet.lamp.reflectionFill) || 0));

/* The review grid holds sRGB bytes; every lighting term below is linear, so
 * the transfer function is applied once, here, and once at the end (tone()). */
const TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) TO_LINEAR[i] = Math.pow(i/255, 2.2);

function sampleMaterial(mat, u, v) {
  const s = mat.size;
  let x = u - Math.floor(u), y = v - Math.floor(v);
  const px = x * s - 0.5, py = y * s - 0.5;
  const x0 = Math.floor(px), y0 = Math.floor(py);
  const fx = px - x0, fy = py - y0;
  const wrap = n => ((n % s) + s) % s;
  const idx = (yy, xx) => (wrap(yy) * s + wrap(xx)) * 3;
  const a = idx(y0, x0), b = idx(y0, x0+1), c = idx(y0+1, x0), d = idx(y0+1, x0+1);
  const w0 = (1-fx)*(1-fy), w1 = fx*(1-fy), w2 = (1-fx)*fy, w3 = fx*fy;
  return [
    TO_LINEAR[mat.data[a]]*w0 + TO_LINEAR[mat.data[b]]*w1 +
      TO_LINEAR[mat.data[c]]*w2 + TO_LINEAR[mat.data[d]]*w3,
    TO_LINEAR[mat.data[a+1]]*w0 + TO_LINEAR[mat.data[b+1]]*w1 +
      TO_LINEAR[mat.data[c+1]]*w2 + TO_LINEAR[mat.data[d+1]]*w3,
    TO_LINEAR[mat.data[a+2]]*w0 + TO_LINEAR[mat.data[b+2]]*w1 +
      TO_LINEAR[mat.data[c+2]]*w2 + TO_LINEAR[mat.data[d+2]]*w3
  ];
}

/* Alpha coverage for a cutout material ($alphatest). Returns 255 for a
 * material that is not a cutout, so the caller can compare one number without
 * branching on the material. This is where a foliage sheet's discarded texels
 * are actually thrown away: without it the transparent part of a leaf card is
 * painted with whatever colour happens to sit in the texture bytes. */
function sampleMaterialAlpha(mat, u, v) {
  if (!mat.alphaTest || !mat.alpha) return 255;
  const s = mat.size;
  const x = u - Math.floor(u), y = v - Math.floor(v);
  const px = x * s - 0.5, py = y * s - 0.5;
  const x0 = Math.floor(px), y0 = Math.floor(py);
  const fx = px - x0, fy = py - y0;
  const wrap = n => ((n % s) + s) % s;
  const idx = (yy, xx) => wrap(yy) * s + wrap(xx);
  const a = mat.alpha[idx(y0, x0)], b = mat.alpha[idx(y0, x0+1)],
    c = mat.alpha[idx(y0+1, x0)], d = mat.alpha[idx(y0+1, x0+1)];
  return (1-fx)*(1-fy)*a + fx*(1-fy)*b + (1-fx)*fy*c + fx*fy*d;
}

function sampleLight(face, lu, lv) {
  if (!face.lightmap || !lightmapLinear) return face.light;
  const w = face.lightmap.width, h = face.lightmap.height;
  const gw = w + 1, gh = h + 1;
  const x = Math.min(gw - 1, Math.max(0, lu));
  const y = Math.min(gh - 1, Math.max(0, lv));
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
  const base = face.lightmap.offset >> 2;
  const at = (yy, xx) => (base + yy * gw + xx) * 3;
  const a = at(y0,x0), b = at(y0,x1), c = at(y1,x0), d = at(y1,x1);
  const w0 = (1-fx)*(1-fy), w1 = fx*(1-fy), w2 = (1-fx)*fy, w3 = fx*fy;
  const out = [0,0,0];
  for (let k = 0; k < 3; k++) {
    out[k] = lightmapLinear[a+k]*w0 + lightmapLinear[b+k]*w1 +
             lightmapLinear[c+k]*w2 + lightmapLinear[d+k]*w3;
  }
  return out;
}

function basis(view) {
  const eye = view.eye, target = view.target;
  const fwd = norm([target[0]-eye[0], target[1]-eye[1], target[2]-eye[2]]);
  let right = norm(cross(fwd, view.up || [0,0,1]));
  if (!isFinite(right[0]) || Math.hypot(right[0],right[1],right[2]) < 1e-6)
    right = norm(cross(fwd, [1,0,0]));
  const up = cross(right, fwd);
  return {eye, fwd, right, up, focal:(H/2)/Math.tan((view.fovDeg*Math.PI/180)/2)};
}
const norm = a => { const l = Math.hypot(a[0],a[1],a[2]) || 1; return [a[0]/l,a[1]/l,a[2]/l]; };
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];

function toCamera(p, cam) {
  const d = [p[0]-cam.eye[0], p[1]-cam.eye[1], p[2]-cam.eye[2]];
  return [d[0]*cam.right[0]+d[1]*cam.right[1]+d[2]*cam.right[2],
          d[0]*cam.up[0]+d[1]*cam.up[1]+d[2]*cam.up[2],
          d[0]*cam.fwd[0]+d[1]*cam.fwd[1]+d[2]*cam.fwd[2]];
}

const NEAR = 1.0;
function clipNear(poly) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i+1) % poly.length];
    const aIn = a.z >= NEAR, bIn = b.z >= NEAR;
    if (aIn) out.push(a);
    if (aIn !== bIn) {
      const t = (NEAR - a.z) / (b.z - a.z);
      /* World position is interpolated too so a clipped model fragment can
       * still sample the local light field at its real place in the room. */
      out.push({x:a.x+(b.x-a.x)*t, y:a.y+(b.y-a.y)*t, z:NEAR,
        u:a.u+(b.u-a.u)*t, v:a.v+(b.v-a.v)*t,
        lu:a.lu+(b.lu-a.lu)*t, lv:a.lv+(b.lv-a.lv)*t,
        wx:(a.wx===undefined?undefined:a.wx+(b.wx-a.wx)*t),
        wy:(a.wy===undefined?undefined:a.wy+(b.wy-a.wy)*t),
        wz:(a.wz===undefined?undefined:a.wz+(b.wz-a.wz)*t)});
    }
  }
  return out;
}

/* Box corner index order matches the quantization loop above:
 * (minX,minY,minZ)(maxX,minY,minZ)(minX,maxY,minZ)(maxX,maxY,minZ) and the same
 * four at maxZ. These twelve edges are the drawn silhouette. */
const PROP_EDGES = [[0,1],[1,3],[3,2],[2,0],[4,5],[5,7],[7,6],[6,4],
 [0,4],[1,5],[2,6],[3,7]];

let camState = null, edgeDepth = null, edgeData = null;

function strokeEdge(pa, pb, rgb) {
  const iza = 1/pa[2], izb = 1/pb[2];
  const ax = W/2 + pa[0]*camState.focal*iza, ay = H/2 - pa[1]*camState.focal*iza;
  const bx = W/2 + pb[0]*camState.focal*izb, by = H/2 - pb[1]*camState.focal*izb;
  const steps = Math.min(2048, Math.ceil(Math.hypot(bx-ax, by-ay)*2) || 1);
  const toneR = tone(rgb[0]), toneG = tone(rgb[1]), toneB = tone(rgb[2]);
  for (let step = 0; step <= steps; step++) {
    const f = step/steps;
    const x = Math.round(ax + (bx-ax)*f), y = Math.round(ay + (by-ay)*f);
    if (x < 0 || x >= W || y < 0 || y >= H) continue;
    const zA = 1/(iza + (izb-iza)*f);
    const at = y*W + x;
    if (zA > edgeDepth[at] * 1.02) continue;
    const px = at*4;
    edgeData[px] = toneR; edgeData[px+1] = toneG; edgeData[px+2] = toneB;
    edgeData[px+3] = 255;
  }
}

function allocate() {
  return {image:ctx.createImageData(W,H), depth:new Float32Array(W*H),
    owner:new Int32Array(W*H), coverage:0};
}

function renderView(viewId, options) {
  const view = packet.views.find(v => v.id === viewId);
  if (!view) throw new Error("VILLA_VIEW_UNKNOWN " + viewId);
  const cam = basis(view);
  const target = allocate();
  const data = target.image.data;
  const depth = target.depth;
  const owner = target.owner;
  depth.fill(Infinity);
  owner.fill(-1);
  camState = cam;
  edgeDepth = depth;
  edgeData = data;
  /* Per-view exposure: the same build carries both metered sets. */
  const meter = exposureFor(view.kind);
  const EXPOSURE = meter.gain, BOUNCE = meter.bounce;
  const skyTop = packet.world.sky.top, skyHorizon = packet.world.sky.horizon;
  for (let y = 0; y < H; y++) {
    const t = Math.pow(y / Math.max(1,H-1), 0.85);
    const r = skyTop[0]*(1-t)+skyHorizon[0]*t;
    const g = skyTop[1]*(1-t)+skyHorizon[1]*t;
    const b = skyTop[2]*(1-t)+skyHorizon[2]*t;
    for (let x = 0; x < W; x++) {
      const at = (y*W+x)*4;
      data[at] = r; data[at+1] = g; data[at+2] = b; data[at+3] = 255;
    }
  }
  let drawn = 0, culled = 0, triangles = 0;
  const showSky = view.kind === "exterior";

  function span(face) {
    return face;
  }

  /* World geometry, in two passes. Opaque surfaces own the depth buffer and the
   * occlusion mask. Glass is drawn afterwards with real alpha blending and is
   * deliberately kept out of both: a window must not occlude the interior
   * behind it, which is exactly the "grey cloth over the window" defect. */
  const glassFaces = [];
  for (const face of packet.world.faces) {
    if (face.isSky && !showSky) { culled++; continue; }
    if (face.isSky) continue;
    if (face.count < 3) continue;
    if (face.isGlass) { glassFaces.push(face); continue; }
    const poly = [];
    for (let i = 0; i < face.count; i++) {
      const p = [(packet.world.positions[(face.first+i)*3]),
                 (packet.world.positions[(face.first+i)*3+1]),
                 (packet.world.positions[(face.first+i)*3+2])];
      const c = toCamera(p, cam);
      poly.push({x:c[0], y:c[1], z:c[2],
        u:(face.uv[i]||[0,0])[0], v:(face.uv[i]||[0,0])[1],
        lu:(face.luv[i]||[0,0])[0], lv:(face.luv[i]||[0,0])[1]});
    }
    const clipped = clipNear(poly);
    if (clipped.length < 3) { culled++; continue; }
    const screen = clipped.map(p => {
      const iz = 1 / p.z;
      return {sx: W/2 + (p.x * cam.focal) * iz, sy: H/2 - (p.y * cam.focal) * iz,
        iz, u:p.u, v:p.v, lu:p.lu, lv:p.lv};
    });
    const material = face.materialIndex >= 0 ? materials[face.materialIndex] : null;
    for (let i = 1; i < screen.length - 1; i++) {
      triangles++;
      rasterTri(screen[0], screen[i], screen[i+1], face, material, 1);
    }
    drawn++;
  }

  /* Props: real VVD/VTX triangles when the model decoded, otherwise the hull
   * box. Both paths feed the same depth buffer, so a sofa genuinely occludes
   * the floor behind it and a hull fallback is drawn as the box it really is,
   * never as an untextured stand-in for the model. */
  let propsDrawn = 0;
  let propsMeshed = 0;
  let propTriangles = 0;
  let propIndex = -1;
  const propScreens = [];
  for (const prop of packet.props) {
    propIndex++;
    const bmin = prop.worldAabb.min, bmax = prop.worldAabb.max;
    const corners = [];
    for (const x of [bmin[0], bmax[0]])
      for (const y of [bmin[1], bmax[1]])
        for (const z of [bmin[2], bmax[2]]) corners.push([x,y,z]);
    const camCorners = corners.map(p => toCamera(p, cam));
    if (camCorners.every(c => c[2] < NEAR)) continue;
    const mesh = prop.meshSource === "vvd-vtx" ? modelMeshes.get(prop.model) : null;
    const center = [(bmin[0]+bmax[0])/2, (bmin[1]+bmax[1])/2, (bmin[2]+bmax[2])/2];
    if (mesh) {
      propTriangles += drawModel(prop, mesh, cam, center);
      propsMeshed++;
    } else {
      drawHull(prop, corners, camCorners, cam, center, propIndex);
    }
    /* Silhouette edges keep a hull readable as a box; a decoded mesh already
     * has its own hundreds of triangles and does not need a drawn wireframe. */
    if (!mesh) {
      for (const [a, b] of PROP_EDGES) {
        const pa = toCamera(corners[a], cam), pb = toCamera(corners[b], cam);
        if (pa[2] < NEAR * 1.5 || pb[2] < NEAR * 1.5) continue;
        strokeEdge(pa, pb, [0.06, 0.07, 0.09]);
      }
    }
    const c = toCamera(center, cam);
    if (c[2] > NEAR) {
      propScreens.push({x: W/2 + (c[0]*cam.focal)/c[2],
        y: H/2 - (c[1]*cam.focal)/c[2], z:c[2], propIndex,
        label: prop.short + " #" + prop.id, role: prop.role});
    }
    propsDrawn++;
  }

  /* Glass pass: last, so it blends over everything already in the framebuffer.
   * A window over an interior wall shows that wall's warm light through it; a
   * window seen from inside shows the sky/courtyard behind it. It writes neither
   * depth nor the owner mask, so it never occludes and never steals a label. */
  let glassDrawn = 0;
  for (const face of glassFaces) {
    const poly = [];
    for (let i = 0; i < face.count; i++) {
      const p = [(packet.world.positions[(face.first+i)*3]),
                 (packet.world.positions[(face.first+i)*3+1]),
                 (packet.world.positions[(face.first+i)*3+2])];
      const c = toCamera(p, cam);
      poly.push({x:c[0], y:c[1], z:c[2],
        u:(face.uv[i]||[0,0])[0], v:(face.uv[i]||[0,0])[1],
        lu:(face.luv[i]||[0,0])[0], lv:(face.luv[i]||[0,0])[1]});
    }
    const clipped = clipNear(poly);
    if (clipped.length < 3) { culled++; continue; }
    const screen = clipped.map(p => {
      const iz = 1 / p.z;
      return {sx: W/2 + (p.x * cam.focal) * iz, sy: H/2 - (p.y * cam.focal) * iz,
        iz, u:p.u, v:p.v, lu:p.lu, lv:p.lv};
    });
    const material = face.materialIndex >= 0 ? materials[face.materialIndex] : null;
    for (let i = 1; i < screen.length - 1; i++) {
      triangles++;
      rasterGlass(screen[0], screen[i], screen[i+1], face, material);
    }
    glassDrawn++;
  }

  /* Glass: real alpha blend of the material's own tint against a sky-tinted
   * reflection, over whatever is already behind it. No depth write and no owner
   * mark -- a window is a filter, not an occluder. The reflection term uses the
   * Fresnel-ish grazing boost so a pane seen edge-on reads brighter than one
   * seen straight on, which is what makes glass read as glass. */
  function rasterGlass(p0, p1, p2, face, material) {
    const area = (p1.sy-p2.sy)*(p0.sx-p2.sx) + (p2.sx-p1.sx)*(p0.sy-p2.sy);
    if (!isFinite(area) || Math.abs(area) < 1e-9) return;
    const minX = Math.max(0, Math.floor(Math.min(p0.sx,p1.sx,p2.sx)));
    const maxX = Math.min(W-1, Math.ceil(Math.max(p0.sx,p1.sx,p2.sx)));
    const minY = Math.max(0, Math.floor(Math.min(p0.sy,p1.sy,p2.sy)));
    const maxY = Math.min(H-1, Math.ceil(Math.max(p0.sy,p1.sy,p2.sy)));
    const inv = 1/area;
    const light = face.light;
    const normal = face.normal;
    const view = cam.eye;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((p1.sy-p2.sy)*(x-p2.sx) + (p2.sx-p1.sx)*(y-p2.sy)) * inv;
        const w1 = ((p2.sy-p0.sy)*(x-p2.sx) + (p0.sx-p2.sx)*(y-p2.sy)) * inv;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        const iz = w0*p0.iz + w1*p1.iz + w2*p2.iz;
        if (iz <= 0) continue;
        const z = 1/iz;
        const at = y*W + x;
        /* Depth test, but no write: nearer opaque geometry still wins, and the
         * glass itself stays transparent to anything drawn later. */
        if (z > depth[at]) continue;
        const u = (w0*p0.u*p0.iz + w1*p1.u*p1.iz + w2*p2.u*p2.iz) * z;
        const v = (w0*p0.v*p0.iz + w1*p1.v*p1.iz + w2*p2.v*p2.iz) * z;
        const tint = material ? sampleMaterial(material, u, v) : [0.5,0.55,0.6];
        /* Grazing angle from the fragment's own ray, clamped so a pane at a
         * glancing angle reflects strongly while a frontal one stays clear. */
        const pixelX = (x - W/2) / cam.focal, pixelY = (H/2 - y) / cam.focal;
        const rayDir = norm([
          cam.fwd[0] + cam.right[0]*pixelX + cam.up[0]*pixelY,
          cam.fwd[1] + cam.right[1]*pixelX + cam.up[1]*pixelY,
          cam.fwd[2] + cam.right[2]*pixelX + cam.up[2]*pixelY]);
        const facing = Math.abs(rayDir[0]*normal[0] + rayDir[1]*normal[1] +
          rayDir[2]*normal[2]);
        const fresnel = 0.16 + 0.72*Math.pow(1 - Math.min(1, facing), 2.2);
        const alpha = Math.min(0.92, Math.max(0.12,
          GLASS_OPACITY*0.45 + fresnel*GLASS_OPACITY*1.15));
        const px = at*4;
        /* Blend in DISPLAY space: the framebuffer already holds tone-mapped
         * bytes, so mixing linear light into it would double-apply the curve.
         * The reflected term is brought through the same tone() as everything
         * else, which keeps a bright sky reflection in the same range as the
         * sky it reflects. */
        for (let k = 0; k < 3; k++) {
          const reflectedLinear = GLASS_REFLECTION[k]*(0.55 + 0.45*light[k]) +
            tint[k]*(0.35 + 0.25*light[k]);
          const reflectedDisplay = tone(Math.max(0, reflectedLinear) * EXPOSURE);
          data[px+k] = data[px+k]*(1 - alpha) + reflectedDisplay*alpha;
        }
        data[px+3] = 255;
      }
    }
  }

  /* Transform one model's triangles by the placement's real origin/angles/
   * modelscale and rasterise them with their own normals. VMF angles is
   * "pitch yaw roll": roll about X, then pitch about Y, then yaw about Z, and
   * positive pitch tilts forward down as the engine's AngleMatrix does. The
   * fixture only yaws, but a pitched or rolled prop must not render upright. */
  function drawModel(prop, mesh, camera, worldCenter) {
    const rad = Math.PI/180;
    const pitchA = (prop.angles[0]||0)*rad, yawA = (prop.angles[1]||0)*rad;
    const rollA = (prop.angles[2]||0)*rad;
    const cr = Math.cos(rollA), sr = Math.sin(rollA);
    const cp = Math.cos(pitchA), sp = Math.sin(pitchA);
    const cy = Math.cos(yawA), sy = Math.sin(yawA);
    const scaleF = prop.modelscale || 1;
    const ox = prop.origin[0], oy = prop.origin[1], oz = prop.origin[2];
    const v = mesh.vertices, nrm = mesh.normals;
    const world = new Float32Array(v.length);
    const wnorm = new Float32Array(nrm.length);
    for (let i = 0; i < v.length; i += 3) {
      const x = v[i]*scaleF, y = v[i+1]*scaleF, z = v[i+2]*scaleF;
      const x1 = x, y1 = y*cr - z*sr, z1 = y*sr + z*cr;
      const x2 = x1*cp + z1*sp, y2 = y1, z2 = -x1*sp + z1*cp;
      world[i] = x2*cy - y2*sy + ox;
      world[i+1] = x2*sy + y2*cy + oy;
      world[i+2] = z2 + oz;
    }
    for (let i = 0; i < nrm.length; i += 3) {
      const x = nrm[i], y = nrm[i+1], z = nrm[i+2];
      const x1 = x, y1 = y*cr - z*sr, z1 = y*sr + z*cr;
      const x2 = x1*cp + z1*sp, y2 = y1, z2 = -x1*sp + z1*cp;
      wnorm[i] = x2*cy - y2*sy;
      wnorm[i+1] = x2*sy + y2*cy;
      wnorm[i+2] = z2;
    }
    const tris = mesh.triangles, mats = mesh.materialsOf, texcoord = mesh.texcoords;
    let drawnTris = 0;
    for (let t = 0; t < mesh.triCount; t++) {
      const ia = tris[t*3], ib = tris[t*3+1], ic = tris[t*3+2];
      const pa = toCamera([world[ia*3],world[ia*3+1],world[ia*3+2]], camera);
      const pb = toCamera([world[ib*3],world[ib*3+1],world[ib*3+2]], camera);
      const pc = toCamera([world[ic*3],world[ic*3+1],world[ic*3+2]], camera);
      /* Two-sided: orient the normal toward the eye, then this flips away from
       * the viewer for a back-facing shell. No triangle is dropped for winding
       * -- an open shell would otherwise show its inside as holes. */
      let nx = wnorm[t*3], ny = wnorm[t*3+1], nz = wnorm[t*3+2];
      const facing = nx*(camera.eye[0]-world[ia*3]) + ny*(camera.eye[1]-world[ia*3+1]) +
        nz*(camera.eye[2]-world[ia*3+2]);
      if (facing < 0) { nx = -nx; ny = -ny; nz = -nz; }
      const poly = [
        {x:pa[0], y:pa[1], z:pa[2], u:texcoord[ia*2], v:texcoord[ia*2+1],
          lu:0, lv:0, nx, ny, nz,
          wx:world[ia*3], wy:world[ia*3+1], wz:world[ia*3+2]},
        {x:pb[0], y:pb[1], z:pb[2], u:texcoord[ib*2], v:texcoord[ib*2+1],
          lu:0, lv:0, nx, ny, nz,
          wx:world[ib*3], wy:world[ib*3+1], wz:world[ib*3+2]},
        {x:pc[0], y:pc[1], z:pc[2], u:texcoord[ic*2], v:texcoord[ic*2+1],
          lu:0, lv:0, nx, ny, nz,
          wx:world[ic*3], wy:world[ic*3+1], wz:world[ic*3+2]}
      ];
      const clipped = clipNear(poly);
      if (clipped.length < 3) continue;
      const screen = clipped.map(p => {
        const iz = 1/p.z;
        return {sx: W/2 + (p.x*camera.focal)*iz, sy: H/2 - (p.y*camera.focal)*iz,
          iz, u:p.u, v:p.v, lu:0, lv:0, nx:p.nx, ny:p.ny, nz:p.nz,
          wx:p.wx, wy:p.wy, wz:p.wz};
      });
      const material = materials[mats[t]] || null;
      for (let i = 1; i < screen.length - 1; i++) {
        triangles++;
        drawnTris++;
        rasterModelTri(screen[0], screen[i], screen[i+1], material, prop, propIndex);
      }
    }
    return drawnTris;
  }

  /* A model triangle: real world normal against the room's own light, the
   * scene's local light field sampled at the fragment's own world position, a
   * soft hemisphere fill, and -- for a luminaire whose placement has a real
   * light entity -- a warm emissive term.
   *
   * Round-3 gave every triangle one constant colour per prop -- room light
   * times a flat shade term, with the room probe taken at the prop's floor
   * contact. That is why dark wood read as burnt black (a dresser's VTF really
   * is sRGB 56,30,15 -- linear 0.014 -- so it needs its own local light, not a
   * flat multiplier) and why a lamp shade was a black silhouette. */
  function rasterModelTri(p0, p1, p2, material, prop, ownerId, world) {
    const area = (p1.sy-p2.sy)*(p0.sx-p2.sx) + (p2.sx-p1.sx)*(p0.sy-p2.sy);
    if (!isFinite(area) || Math.abs(area) < 1e-9) return;
    const minX = Math.max(0, Math.floor(Math.min(p0.sx,p1.sx,p2.sx)));
    const maxX = Math.min(W-1, Math.ceil(Math.max(p0.sx,p1.sx,p2.sx)));
    const minY = Math.max(0, Math.floor(Math.min(p0.sy,p1.sy,p2.sy)));
    const maxY = Math.min(H-1, Math.ceil(Math.max(p0.sy,p1.sy,p2.sy)));
    const inv = 1/area;
    const nx = p0.nx, ny = p0.ny, nz = p0.nz;
    const ndl = Math.max(0, nx*SUN[0] + ny*SUN[1] + nz*SUN[2]);
    const room = prop.light;
    /* Every term below is RELATIVE to the prop's own sampled room light, which
     * is why this shader is now dimensionally consistent no matter whether the
     * room term is a VRAD luxel (0.0067 radiance) or a synthesized estimate
     * (0.5 normalised). Round-4 mixed the units: the normalized light field and
     * the normalized hemisphere fill were added to a baked room term and the
     * sum was multiplied by the metered gain (26.79), which is what turned
     * walnut into clipped gold and pale furniture into 255 white.
     *
     * The fill is therefore expressed as a FRACTION of the room term rather than
     * an absolute radiance: an upward face sees the lit ceiling and bounce, a
     * downward face sees the floor. It still rescues a dark piece from a
     * near-zero probe, because it scales with the room the piece actually
     * stands in instead of with a global constant. */
    const skyTerm = 0.5 + 0.5*nz;
    const fillRatio = 0.22 + 0.20*skyTerm;
    const roomLuma = luminanceOf(room[0], room[1], room[2]);
    const baseLight = [0,1,2].map(k =>
      room[k]*(0.34 + 0.30*skyTerm + 0.22*ndl + fillRatio) +
      SCENE_FILL*(0.30 + 0.34*skyTerm));
    const emissive = prop.emissive || null;
    /* The shade is a light source in the picture, so its brightness is a fixed
     * display target, not a quantity that rides on the metered gain: Round-4's
     * lampTerm x EXPOSURE x 0.055 meant 26.79 x 0.055 = 1.47 multiplied the
     * 5.2-strength term into a pure white lamp silhouette with no shape. The
     * normal term keeps a vertical shade darker than a lid, so the shade still
     * reads as a solid warm object instead of a flat blob. */
    const lampTarget = emissive ? (emissive.linearTarget ?? LAMP.linearTarget ?? 0.62) : 0;
    const lampTerm = emissive
      ? [0,1,2].map(k => emissive.color[k]*lampTarget*
        (0.62 + 0.30*Math.max(0, nz) + 0.20*(1 - Math.abs(nz))))
      : null;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((p1.sy-p2.sy)*(x-p2.sx) + (p2.sx-p1.sx)*(y-p2.sy)) * inv;
        const w1 = ((p2.sy-p0.sy)*(x-p2.sx) + (p0.sx-p2.sx)*(y-p2.sy)) * inv;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        const iz = w0*p0.iz + w1*p1.iz + w2*p2.iz;
        if (iz <= 0) continue;
        const z = 1/iz;
        const at = y*W + x;
        if (z >= depth[at]) continue;
        const u = (w0*p0.u*p0.iz + w1*p1.u*p1.iz + w2*p2.u*p2.iz) * z;
        const v = (w0*p0.v*p0.iz + w1*p1.v*p1.iz + w2*p2.v*p2.iz) * z;
        /* $alphatest cutout: a leaf card's discarded texel must leave the
         * framebuffer untouched *and* leave the depth buffer alone, otherwise
         * the hole would occlude the plant behind it and the magenta/black
         * padding would still be painted. Checked before any shading work. */
        if (material && material.alphaTest &&
            sampleMaterialAlpha(material, u, v) < material.alphaTestReference * 255) continue;
        const albedo = material ? sampleMaterial(material, u, v) : [0.55,0.55,0.55];
        /* The fragment's own world position, so a table top gets the lit air
         * above it and its legs get the darker air near the floor. */
        const wp = [
          w0*p0.wx*p0.iz + w1*p1.wx*p1.iz + w2*p2.wx*p2.iz,
          w0*p0.wy*p0.iz + w1*p1.wy*p1.iz + w2*p2.wy*p2.iz,
          w0*p0.wz*p0.iz + w1*p1.wz*p1.iz + w2*p2.wz*p2.iz
        ].map(value => value * z);
        /* The field is a normalised analytic estimate, so it is converted into
         * this view's own radiance units before it is added. The scale is the
         * metered mean of the view being rendered -- the same quantity the
         * exposure is derived from -- so the term is invariant across builds
         * whose absolute radiance differs by two orders of magnitude (a VRAD
         * bake meters 0.005..0.45 on the maps this renderer serves) and it can
         * never become a second, hotter light source. FIELD_GAIN then keeps it
         * at roughly half the room term: a directionality cue, not a fill. */
        const field = localLightField(wp, nx, ny, nz, prop);
        const fieldScale = Math.max(meter.mean, roomLuma*0.25, 1e-4)*FIELD_GAIN;
        /* Env-map reflection stand-in: additive, normal-shaped, and tinted by
         * the room's own light chroma so a warm interior gives a warm sheen
         * rather than a grey-violet film. A lacquered top catches more of it
         * than a dark side, which is why the desk's grain appears instead of a
         * flat wash. */
        const reflectShape = SCENE_REFLECTION*(0.55 + 0.45*Math.max(0, nz));
        const reflectTint = roomLuma > 1e-6
          ? [room[0]/roomLuma, room[1]/roomLuma, room[2]/roomLuma] : [1,1,1];
        const px = at*4;
        for (let k = 0; k < 3; k++) {
          const lit = albedo[k]*((baseLight[k] + field[k]*fieldScale + BOUNCE)*EXPOSURE) +
            reflectShape*reflectTint[k];
          /* A shade is a diffuser, so its own emission dominates the light it
           * merely reflects -- that is why a real lamp reads as warm cream
           * against a lit wall instead of as a white card. Adding the warm term
           * ON TOP of a bright room term measured 242,240,237 on the study
           * ceiling fixture: mathematically "not clipped", but visually a white
           * blob with no warm body, which is the defect the brief names. So the
           * emission leads and the room light only contributes a residual, and
           * the normal term keeps a vertical shade darker than its lid. */
          data[px+k] = tone(lampTerm ? lampTerm[k] + lit*0.15 : lit);
        }
        data[px+3] = 255;
        depth[at] = z;
        owner[at] = ownerId;
      }
    }
  }

  /* Local light field at a world point: the map's own light entities falling
   * off with distance and N.L, plus a small ambient term. This is what makes a
   * lamp actually light the table under it instead of only its own shade, and
   * it is evaluated per fragment rather than once per prop. */
  function localLightField(point, nx, ny, nz, prop) {
    const out = [0,0,0];
    const lights = packet.lightRig ? packet.lightRig.point : [];
    for (const light of lights) {
      const dx = light.origin[0]-point[0], dy = light.origin[1]-point[1],
        dz = light.origin[2]-point[2];
      const distance = Math.hypot(dx,dy,dz);
      if (distance < 1 || distance > light.reach*2.2) continue;
      const inv = 1/distance;
      const ndl = Math.max(0, (nx*dx + ny*dy + nz*dz)*inv);
      if (ndl <= 0) continue;
      const attenuation = 1/(1 + Math.pow(distance/light.reach, 2)*3.4);
      const strength = light.brightness*ndl*attenuation*0.42;
      for (let k = 0; k < 3; k++) out[k] += light.color[k]*strength;
    }
    for (const light of (packet.lightRig ? packet.lightRig.spot : [])) {
      const dx = point[0]-light.origin[0], dy = point[1]-light.origin[1],
        dz = point[2]-light.origin[2];
      const distance = Math.hypot(dx,dy,dz);
      if (distance < 1 || distance > light.reach*2.2) continue;
      const inv = 1/distance;
      const dirDot = (dx*light.dir[0] + dy*light.dir[1] + dz*light.dir[2])*inv;
      if (dirDot <= Math.cos((light.outerDeg*Math.PI/180))) continue;
      const ndl = Math.max(0, -(nx*dx + ny*dy + nz*dz)*inv);
      if (ndl <= 0) continue;
      const attenuation = 1/(1 + Math.pow(distance/light.reach, 2)*3.4)*dirDot*dirDot;
      const strength = light.brightness*ndl*attenuation*0.5;
      for (let k = 0; k < 3; k++) out[k] += light.color[k]*strength;
    }
    return out;
  }

  function drawHull(prop, corners, camCorners, camera, worldCenter, ownerId) {
    const bmin = prop.worldAabb.min, bmax = prop.worldAabb.max;
    const quads = [
      [0,1,3,2], [4,6,7,5], [0,4,5,1], [2,3,7,6], [0,2,6,4], [1,5,7,3]
    ];
    const shadeLight = prop.light;
    for (const quad of quads) {
      const poly = quad.map(index => {
        const c = camCorners[index];
        return {x:c[0], y:c[1], z:c[2], u:0, v:0, lu:0, lv:0};
      });
      const clipped = clipNear(poly);
      if (clipped.length < 3) continue;
      const screen = clipped.map(p => {
        const iz = 1/p.z;
        return {sx: W/2 + (p.x*camera.focal)*iz, sy: H/2 - (p.y*camera.focal)*iz, iz,
          u:0, v:0, lu:0, lv:0};
      });
      const e1 = [corners[quad[1]][0]-corners[quad[0]][0],
                  corners[quad[1]][1]-corners[quad[0]][1],
                  corners[quad[1]][2]-corners[quad[0]][2]];
      const e2 = [corners[quad[2]][0]-corners[quad[0]][0],
                  corners[quad[2]][1]-corners[quad[0]][1],
                  corners[quad[2]][2]-corners[quad[0]][2]];
      const nn = cross(e1,e2);
      const nnLength = Math.hypot(nn[0],nn[1],nn[2]) || 1;
      const sun = Math.max(0, (nn[0]*SUN[0]+nn[1]*SUN[1]+nn[2]*SUN[2]) / nnLength);
      const up = Math.abs(nn[2]/nnLength);
      const shade = 0.42 + 0.34*sun + 0.24*up;
      const color = [prop.color[0]/255, prop.color[1]/255, prop.color[2]/255]
        .map(channel => Math.pow(channel, 2.2));
      const rgb = [0,1,2].map(k => color[k] * ((shadeLight[k] + BOUNCE) * EXPOSURE) * shade);
      for (let i = 1; i < screen.length - 1; i++) {
        triangles++;
        rasterFlat(screen[0], screen[i], screen[i+1], rgb,
          prop.role === "door" ? 0.92 : 1, ownerId);
      }
    }
  }

  function rasterTri(p0, p1, p2, face, material, alpha) {
    const area = (p1.sy-p2.sy)*(p0.sx-p2.sx) + (p2.sx-p1.sx)*(p0.sy-p2.sy);
    if (!isFinite(area) || Math.abs(area) < 1e-9) return;
    const minX = Math.max(0, Math.floor(Math.min(p0.sx,p1.sx,p2.sx)));
    const maxX = Math.min(W-1, Math.ceil(Math.max(p0.sx,p1.sx,p2.sx)));
    const minY = Math.max(0, Math.floor(Math.min(p0.sy,p1.sy,p2.sy)));
    const maxY = Math.min(H-1, Math.ceil(Math.max(p0.sy,p1.sy,p2.sy)));
    const inv = 1/area;
    const shade = face.light;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((p1.sy-p2.sy)*(x-p2.sx) + (p2.sx-p1.sx)*(y-p2.sy)) * inv;
        const w1 = ((p2.sy-p0.sy)*(x-p2.sx) + (p0.sx-p2.sx)*(y-p2.sy)) * inv;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        const iz = w0*p0.iz + w1*p1.iz + w2*p2.iz;
        if (iz <= 0) continue;
        const z = 1/iz;
        const at = y*W + x;
        if (z >= depth[at]) continue;
        const u = (w0*p0.u*p0.iz + w1*p1.u*p1.iz + w2*p2.u*p2.iz) * z;
        const v = (w0*p0.v*p0.iz + w1*p1.v*p1.iz + w2*p2.v*p2.iz) * z;
        const lu = (w0*p0.lu*p0.iz + w1*p1.lu*p1.iz + w2*p2.lu*p2.iz) * z;
        const lv = (w0*p0.lv*p0.iz + w1*p1.lv*p1.iz + w2*p2.lv*p2.iz) * z;
        const albedo = material ? sampleMaterial(material, u, v) : [0.6,0.6,0.6];
        const light = sampleLight(face, lu, lv);
        const px = at*4;
        for (let k = 0; k < 3; k++) {
          /* Linear albedo x linear light, the labelled bounce fill, then the
           * calibrated exposure. Doing the gamma here (as the old table did)
           * baked the curve into every channel before compositing. */
          const value = tone(albedo[k] * ((light[k] + BOUNCE) * EXPOSURE));
          data[px+k] = alpha >= 1 ? value : data[px+k]*(1-alpha) + value*alpha;
        }
        data[px+3] = 255;
        depth[at] = z;
      }
    }
  }

  function rasterFlat(p0, p1, p2, rgb, alpha, ownerId = -1) {
    const area = (p1.sy-p2.sy)*(p0.sx-p2.sx) + (p2.sx-p1.sx)*(p0.sy-p2.sy);
    if (!isFinite(area) || Math.abs(area) < 1e-9) return;
    const minX = Math.max(0, Math.floor(Math.min(p0.sx,p1.sx,p2.sx)));
    const maxX = Math.min(W-1, Math.ceil(Math.max(p0.sx,p1.sx,p2.sx)));
    const minY = Math.max(0, Math.floor(Math.min(p0.sy,p1.sy,p2.sy)));
    const maxY = Math.min(H-1, Math.ceil(Math.max(p0.sy,p1.sy,p2.sy)));
    const inv = 1/area;
    const toneR = tone(Math.max(0,rgb[0])), toneG = tone(Math.max(0,rgb[1])),
      toneB = tone(Math.max(0,rgb[2]));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((p1.sy-p2.sy)*(x-p2.sx) + (p2.sx-p1.sx)*(y-p2.sy)) * inv;
        const w1 = ((p2.sy-p0.sy)*(x-p2.sx) + (p0.sx-p2.sx)*(y-p2.sy)) * inv;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        const iz = w0*p0.iz + w1*p1.iz + w2*p2.iz;
        if (iz <= 0) continue;
        const z = 1/iz;
        const at = y*W + x;
        if (z >= depth[at]) continue;
        const px = at*4;
        data[px] = alpha >= 1 ? toneR : data[px]*(1-alpha)+toneR*alpha;
        data[px+1] = alpha >= 1 ? toneG : data[px+1]*(1-alpha)+toneG*alpha;
        data[px+2] = alpha >= 1 ? toneB : data[px+2]*(1-alpha)+toneB*alpha;
        data[px+3] = 255;
        depth[at] = z;
        owner[at] = ownerId;
      }
    }
  }

  ctx.putImageData(target.image, 0, 0);
  let covered = 0;
  for (let i = 0; i < depth.length; i++) if (depth[i] < Infinity) covered++;
  const coverage = covered / depth.length;

  /* Labels are legend, not scene content: for each prop anchor they are only
     drawn when the anchor's own pixel was actually written by that prop or by
     something nearer. Without this test an indoor sofa label prints straight
     through an exterior wall and a reviewer reads it as a label for the wall. */
  stats.labelsDrawn = 0;
  stats.labelsOccluded = 0;
  if (options && options.labels === true) {
    ctx.font = "11px 'Segoe UI',system-ui,sans-serif";
    ctx.textBaseline = "middle";
    propScreens.sort((a,b) => a.z - b.z);
    let labelled = 0, hidden = 0;
    for (const item of propScreens) {
      if (item.x < -60 || item.x > W+60 || item.y < -20 || item.y > H+20) { hidden++; continue; }
      const px = Math.round(item.x), py = Math.round(item.y);
      if (px < 0 || px >= W || py < 0 || py >= H) { hidden++; continue; }
      /* The pixel must have been written by this very prop. A plain depth
         compare is not enough: a wall in front is also "nearer", so it would
         pass the test and the label would print through it. */
      if (owner[py*W + px] !== item.propIndex) { hidden++; continue; }
      const text = item.label;
      const width = ctx.measureText(text).width + 8;
      ctx.fillStyle = "rgba(8,12,18,0.62)";
      ctx.fillRect(item.x + 5, item.y - 8, width, 15);
      ctx.fillStyle = "#e8f0f8";
      ctx.fillText(text, item.x + 9, item.y);
      labelled++;
    }
    stats.labelsDrawn = labelled;
    stats.labelsOccluded = hidden;
  }

  const hud = document.getElementById("hud");
  hud.textContent = "";
  const showHud = options?.hud !== false;
  hud.style.display = showHud ? "" : "none";
  if (showHud) {
    const meshLine = packet.meshSources
      ? "props meshed " + propsMeshed + " / hull fallback " + packet.meshSources.hullFallback +
        "  ·  prop tris " + propTriangles
      : "props " + propsDrawn + " (no mesh data)";
    const lines = [
      "AI-Hammer 3D Viewport · " + view.label + " (" + view.id + ")",
      "eye " + view.eye.join(",") + "  →  target " + view.target.join(","),
      "fov " + view.fovDeg + "°  ·  " + W + "x" + H + "  ·  " + packet.mode,
      "faces " + drawn + "/" + packet.world.faces.length + "  ·  props " +
        propsDrawn + "/" + packet.props.length + "  ·  tris " + triangles,
      meshLine,
      "exposure [" + meter.kind + "] ×" + EXPOSURE.toFixed(2) + "  ·  Filmic ACES + sRGB  ·  ambient " +
        BOUNCE.toFixed(5),
      "glass " + glassFaces.length + " alpha faces  ·  luminaires " +
        packet.props.filter(p => p.isLuminaire).length,
      "coverage " + (coverage*100).toFixed(1) + "%  ·  anchor " + view.anchorSource,
      "lighting " + packet.lighting.mode + "  ·  sky gradient (skybox not sampled)"
    ];
    for (const line of lines) {
      const div = document.createElement("div");
      div.textContent = line;
      hud.appendChild(div);
    }
  }

  stats.frames++;
  stats.drawn = drawn;
  stats.faces = packet.world.faces.length;
  stats.culled = culled;
  stats.colors = materials.length;
  stats.coverage = coverage;
  stats.props = propsDrawn;
  stats.propsMeshed = propsMeshed;
  stats.propTriangles = propTriangles;
  stats.triangles = triangles;
  stats.view = view.id;
  stats.error = null;
  return {view:view.id, drawn, props:propsDrawn, propsMeshed, propTriangles,
   triangles, coverage, width:W, height:H, faces:packet.world.faces.length};
}

window.__villaSetView = function view(id, options) {
  return renderView(id, options || {});
};
window.__villaListViews = () => packet.views.map(v => v.id);
window.__bspWorldMeasure = () => JSON.stringify(stats);

renderView(packet.views[0].id, {});
})();`;

/** Assemble a fully self-contained page: scene JSON + raster source, no fetch,
 * no CDN, so a reviewer can open it from disk. */
export function buildVillaRenderHtml(scene){
 if(!scene||scene.schema!==VILLA_SCENE_SCHEMA)
  refuse("VILLA_SCENE","A verified villa scene packet is required");
 if(scene.width<320||scene.height<240)refuse("VILLA_SCENE","Scene resolution is not reviewable");
 const json=JSON.stringify(scene).replace(/</g,"\\u003c");
 const escape=text=>String(text).replace(/[&<>"]/g,ch=>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[ch]));
 return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI-Hammer 3D Viewport · ${scene.source.bspSha256.slice(0,12)}</title>
<style>
html,body{margin:0;height:100%;background:#0d1117;color:#dfe7ef;overflow:hidden}
#villa{display:block;width:100vw;height:100vh}
#hud{position:fixed;left:14px;top:12px;padding:9px 12px;border-radius:8px;
 background:rgba(8,12,18,.72);border:1px solid #27303a;max-width:560px;
 pointer-events:none;font:12px/1.5 "Segoe UI",system-ui,sans-serif;
 font-variant-numeric:tabular-nums;color:#d7e2ec;white-space:pre-wrap}
#stamp{position:fixed;right:14px;bottom:12px;color:#7d8b99;font-size:11px;
 text-align:right;pointer-events:none;font-family:"Segoe UI",system-ui,sans-serif}
</style></head>
<body><canvas id="villa"></canvas><div id="hud"></div>
<div id="stamp">AI-Hammer · ${escape(scene.mode)} · bsp ${escape(scene.source.bspSha256.slice(0,10))}
 · vmf ${escape(scene.source.vmfSha256.slice(0,10))}</div>
<script type="application/json" id="villa-scene">${json}</script>
<script>${VIEWER_SOURCE}</script>
</body></html>`;
}

function sceneDigest(scene){
 // Canonical by construction: arrays keep insertion order and every value is a
 // number/string derived from the input bytes (no timestamps, no Map order).
 return digest(Buffer.from(JSON.stringify(scene),"utf8"));
}

/** Write the durable review artifacts: the scene packet, the page, the
 * per-view PNGs and the manifest. Browser work is only entered when a capture
 * implementation is present; the sandbox path writes `dry-run` artifacts. */
export async function renderVillaViews({root,bspPath,vmfPath,vpkIndexPath,round,
 outDir,views,width=VILLA_DEFAULT_WIDTH,height=VILLA_DEFAULT_HEIGHT,mode="textured",
 labels=false,hud=true,dryRun=false,captureImpl=null}={}){
 const workspace=resolve(root??process.cwd());
 if(!Number.isInteger(round)||round<0||round>999)
  refuse("VILLA_ROUND","round must be an integer 0..999");
 const destination=resolve(outDir??join(workspace,"artifacts","villa-renders","round-"+round));
 const scene=buildVillaRenderScene({bspPath,vmfPath,vpkIndexPath,mode,width,height,views});
 const page=buildVillaRenderHtml(scene);
 mkdirSync(destination,{recursive:true});
 writeFileSync(join(destination,"scene.json"),JSON.stringify(scene,null,1),"utf8");
 writeFileSync(join(destination,"index.html"),page,"utf8");
 const base={
  schema:VILLA_RENDER_SCHEMA,
  round,
  tool:VILLA_RENDER_TOOL,
  mode,
  labels,
  resolution:{width,height},
  bsp:{path:scene.source.bspPath,sha256:scene.source.bspSha256,bytes:scene.source.bspBytes},
  vmf:{path:scene.source.vmfPath,sha256:scene.source.vmfSha256,bytes:scene.source.vmfBytes},
  scene:{path:"scene.json",sha256:sceneDigest(scene)},
  page:{path:"index.html",bytes:Buffer.byteLength(page,"utf8")},
  renderPropCount:scene.propCoverage.rendered,
  propCoverage:scene.propCoverage,
  hullSources:scene.propCoverage.hullSources,
  meshSources:scene.meshSources,
  modelMeshStats:scene.modelMeshStats,
  modelMeshesParsed:scene.boundaries.modelMeshesParsed,
  exposure:scene.exposure,
  glass:scene.glass,
  lamp:scene.lamp,
  darkMaterialLift:{spec:VILLA_DARK_MATERIAL_LIFT,
   lifted:scene.materials.filter(material=>material.albedoLift>1).map(material=>({
    name:material.name,lift:material.albedoLift,
    albedoLuminance:material.albedoLuminance}))},
  materials:{count:scene.materials.length,vtfDecoded:scene.stats.vtfDecoded,
   modelMaterials:scene.stats.modelMaterials,
   modelVtfDecoded:scene.stats.modelVtfDecoded,
   missing:scene.materialsMissing.map(row=>({name:row.name,source:row.source}))},
  lighting:scene.lighting,
  boundaries:scene.boundaries,
  viewWarnings:scene.viewWarnings,
  views:[]
 };
 if(dryRun){
  writeFileSync(join(destination,"manifest.json"),
   JSON.stringify({...base,dryRun:true,
    stats:scene.stats,
    views:scene.views.map(view=>({
     id:view.id,label:view.label,kind:view.kind,
     camera:{eye:view.eye,target:view.target,fovDeg:view.fovDeg,up:view.up,
      anchorSource:view.anchorSource,standingDistance:view.standingDistance,
      sightlineClear:view.sightlineClear,occludingProps:view.occludingProps},
     width,height,png:null
    }))},null,1),"utf8");
  return {dryRun:true,outDir:destination,scene,manifestPath:join(destination,"manifest.json"),
   pagePath:join(destination,"index.html"),scenePath:join(destination,"scene.json"),views:[]};
 }

 // Staged page lives in the repo tmp namespace and must leave nothing behind.
 mkdirSync(join(workspace,"tmp"),{recursive:true});
 const staging=`${VILLA_TMP_PREFIX}${process.pid}-${round}`;
 const stagingDir=join(workspace,"tmp",staging);
 let capture=captureImpl;
 if(!capture){
  const module=await import("./capture-bsp-world-r350.mjs");
  capture=module.captureWorldPage;
 }
 const results=[];
 try{
  mkdirSync(stagingDir,{recursive:true});
  const stagedPage=join(stagingDir,"index.html");
  writeFileSync(stagedPage,page,"utf8");
  for(const view of scene.views){
   const pngPath=join(destination,view.id+".png");
   const captured=await capture({page:stagedPage,out:pngPath,width,height,
    timeoutMs:180000,
    evaluate:`window.__villaSetView(${JSON.stringify(view.id)},${JSON.stringify({labels,hud})})`});
   if(!existsSync(pngPath))refuse("VILLA_CAPTURE_MISSING","No PNG written for view "+view.id);
   const png=readFileSync(pngPath);
   if(png.length<1024)refuse("VILLA_CAPTURE_EMPTY","PNG for "+view.id+" looks empty");
   const coverage=Number(captured?.stats?.coverage??captured?.evaluateResult?.coverage??0);
   if(!(coverage>=0.02))
    refuse("VILLA_CAPTURE_EMPTY","View "+view.id+" rendered almost nothing (coverage "+
     coverage+")");
   const errors=Array.isArray(captured?.errors)?captured.errors:[];
   if(errors.length)refuse("VILLA_CAPTURE_ERROR","View "+view.id+" console: "+errors.join(" | "));
   results.push({id:view.id,label:view.label,kind:view.kind,
    camera:{eye:view.eye,target:view.target,fovDeg:view.fovDeg,up:view.up,
     anchorSource:view.anchorSource},
    width,height,png:{file:view.id+".png",sha256:digest(png),bytes:png.length},
    stats:{coverage:Number(coverage.toFixed(4)),
     drawnFaces:Number(captured?.stats?.drawn??0),
     propsDrawn:Number(captured?.stats?.props??scene.props.length),
     triangles:Number(captured?.stats?.triangles??0)}});
  }
 }finally{
  rmSync(stagingDir,{recursive:true,force:true,maxRetries:3,retryDelay:100});
 }
 const manifest={...base,views:results,
  capture:{engine:"headless-chrome-cdp",
   implementation:"src/capture-bsp-world-r350.mjs#captureWorldPage"}};
 writeFileSync(join(destination,"manifest.json"),JSON.stringify(manifest,null,1),"utf8");
 return {dryRun:false,outDir:destination,scene,manifest,views:results,
  manifestPath:join(destination,"manifest.json"),pagePath:join(destination,"index.html"),
  scenePath:join(destination,"scene.json")};
}

export function describeVillaMultiviewRenderer(){
 return {
  schema:VILLA_RENDER_SCHEMA,
  views:VILLA_VIEWS.map(view=>view.id),
  modes:[...VILLA_MODES],
  textureGrid:VILLA_TEXTURE_GRID,
  defaults:{width:VILLA_DEFAULT_WIDTH,height:VILLA_DEFAULT_HEIGHT,mode:"textured",
   labels:false},
  exposure:{targets:{interior:VILLA_INTERIOR_EXPOSURE_TARGET,
   exterior:VILLA_EXTERIOR_EXPOSURE_TARGET},
   bounceRatio:VILLA_BOUNCE_RATIO,
   curve:"filmic-aces-approx",transfer:"srgb",
   metering:"auto-metered per build, separately for interior and exterior views"},
  glass:{opacity:VILLA_GLASS_OPACITY,blendPass:"after-opaque,no-depth-write"},
  lamp:{emissive:{...VILLA_LAMP_EMISSIVE},fieldGain:VILLA_PROP_FIELD_GAIN},
  modelMeshes:"real LOD0 MDL+VVD+DX90.VTX triangles from the installed VPK; "+
   "a model that cannot be decoded keeps its MDL hull and is counted in meshSources",
  alphaTest:"a model material whose VMT declares $alphatest or $translucent is cut "+
   "out at $alphatestreference; a model VTF alpha channel is also read, but only "+
   "when it is bimodal coverage and the VMT does not declare it as an envmap/gloss "+
   "mask, so solid props with a mask channel keep every texel. Discarded texels "+
   "are not shaded and do not write depth",
  boundaries:["sky is a fixed gradient, the map skybox is not sampled",
   "envmap reflection not sampled","displacement not tessellated",
   "props are real VVD/VTX triangles; a model without a decodable sidecar falls "+
    "back to its MDL hull","no runtime shadows",
   "exposure is auto-metered per scene + Filmic ACES, not the engine HDR pipeline"],
  capture:"src/capture-bsp-world-r350.mjs#captureWorldPage (headless Chrome CDP)"
 };
}
