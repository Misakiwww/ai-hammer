import test from "node:test";
import assert from "node:assert/strict";
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync}
 from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {digest,parseVmf,VmfError} from "../src/vmf-lossless.mjs";
import {HAMMER_CHECK_CATALOG,inspectMap,autoFixMap,parsePointfile,parsePortalFile}
 from "../src/core/inspector.mjs";
import {COMPILE_PRESETS,buildCompilePlan,compileMap,parseCompileLogs}
 from "../src/core/compiler.mjs";

const root=resolve(import.meta.dirname,"..");
const fixtures=join(root,"fixtures");
const residential=readFileSync(join(fixtures,"residential-living.vmf"));
const house=readFileSync(join(fixtures,"complex-modern-house-v3.vmf"));
const prtFile=readFileSync(join(fixtures,"compiled/complex-modern-house-v3.prt"));

const tmpRoot=mkdtempSync(join(tmpdir(),"ai-hammer-core-insp-"));
const scratchPrefix="hb046-core-"+process.pid+"-";
const scratch=()=>mkdtempSync(join(tmpRoot,scratchPrefix));
const codes=report=>report.issues.map(issue=>issue.code);
const only=report=>[...new Set(codes(report))].sort();

/* --------------------------------------------------------------- the catalog */

test("HAMMER_CHECK_CATALOG carries all 23 official Alt+P rows with their string ids",()=>{
 assert.equal(HAMMER_CHECK_CATALOG.length,23);
 assert.deepEqual(HAMMER_CHECK_CATALOG.map(row=>row.hammerStrId),
  Array.from({length:23},(_,index)=>"STR_"+String(40000+index)));
 assert.deepEqual(HAMMER_CHECK_CATALOG.map(row=>row.fixStrId),
  Array.from({length:23},(_,index)=>"STR_"+String(40500+index)));
 assert.equal(new Set(HAMMER_CHECK_CATALOG.map(row=>row.code)).size,23);
 for(const row of HAMMER_CHECK_CATALOG){
  assert.ok(["error","warning"].includes(row.severity),row.code);
  assert.equal(typeof row.autoFixable,"boolean",row.code);
  assert.ok(row.fixHint.length>10,row.code);
 }
 // The literal problem strings Hammer ships, including the punctuation.
 const byId=new Map(HAMMER_CHECK_CATALOG.map(row=>[row.hammerStrId,row]));
 assert.equal(byId.get("STR_40000").name,"There is no player start.");
 assert.equal(byId.get("STR_40010").name,"Texture axis perpendicular to face");
 assert.equal(byId.get("STR_40011").name,"Invalid Lightmap Size on Displacement Surface");
 assert.equal(byId.get("STR_40022").name,"Overlay with no assigned faces");
});

/* ------------------------------------------------------- healthy real maps */

test("both shipped villa fixtures pass the official rows with nothing auto-fixable",()=>{
 for(const [name,bytes] of [["residential",residential],["house",house]]){
  const report=inspectMap(bytes,{checkSpatial:false});
  assert.equal(report.ok,true,name);
  assert.equal(report.errorCount,0,name);
  assert.deepEqual(codes(report),[],name);
  // Every catalog row either ran or said why it could not.
  const skipped=report.summary.checksSkipped.map(row=>row.code);
  assert.equal(report.summary.checksRun+skipped.length,23,name);
  for(const row of report.summary.checks){
   assert.equal(row.ran,!skipped.includes(row.code),name+":"+row.code);
  }
 }
});

test("inspectMap reports honest skips instead of silently passing",()=>{
 const report=inspectMap(residential,{checkSpatial:false});
 const skipped=new Map(report.summary.checksSkipped.map(row=>[row.code,row.reason]));
 assert.match(skipped.get("INVALID_TEXTURE"),/no vpkIndexes/);
 assert.match(skipped.get("UNUSED_KEYVALUE"),/no FGD/);
 const withFgd=inspectMap(residential,{checkSpatial:false});
 assert.equal(withFgd.summary.checks.find(row=>row.code==="UNUSED_KEYVALUE").ran,false);
});

/* ------------------------------------------- negative samples per real check */

const sideWith=(overrides,id="3")=>{
 const fields={id,plane:"(-64 64 0) (64 64 0) (64 -64 0)",
  material:"PLASTER/PLASTERWALL005A",uaxis:"[1 0 0 0] 0.25",vaxis:"[0 -1 0 0] 0.25",
  rotation:"0",lightmapscale:"16",smoothing_groups:"0",...overrides};
 return "side\n{\n"+Object.entries(fields)
  .filter(([,value])=>value!==null).map(([key,value])=>"\t\""+key+"\" \""+value+"\"\n").join("")+"}";
};
const boxSolid=(id,sides)=>["solid\n{","\t\"id\" \""+id+"\"",...sides,
 "}"].join("\n");
/** A real 128×128×16 brush. The plane windings are copied from the shipped
 * `residential-living.vmf` floor brush and only translated, so the result passes
 * the same convexity oracle every production map does; hand-written windings get
 * the inward-normal convention wrong and would test the oracle, not the checks. */
const plainBox=(id=2,start=3,overrides={})=>{
 const faces=[
  ["(-64 64 0) (64 64 0) (64 -64 0)","[1 0 0 0] 0.25","[0 -1 0 0] 0.25"],
  ["(-64 -64 -16) (64 -64 -16) (64 64 -16)","[1 0 0 0] 0.25","[0 -1 0 0] 0.25"],
  ["(-64 -64 0) (64 -64 0) (64 -64 -16)","[1 0 0 0] 0.25","[0 0 -1 0] 0.25"],
  ["(64 64 0) (-64 64 0) (-64 64 -16)","[1 0 0 0] 0.25","[0 0 -1 0] 0.25"],
  ["(-64 -64 -16) (-64 64 -16) (-64 64 0)","[0 1 0 0] 0.25","[0 0 -1 0] 0.25"],
  ["(64 -64 0) (64 64 0) (64 64 -16)","[0 1 0 0] 0.25","[0 0 -1 0] 0.25"]];
 return boxSolid(id,faces.map((face,index)=>sideWith({
  id:String(start+index),plane:face[0],uaxis:face[1],vaxis:face[2],
  material:overrides.material??"PLASTER/PLASTERWALL005A"},String(start+index))));
};
const entity=(fields,children=[])=>["entity\n{",
 ...Object.entries(fields).map(([key,value])=>"\t\""+key+"\" \""+value+"\""),
 ...children,"}"].join("\n");
const document=(worldChildren,extraEntities=[])=>[
 "world\n{","\t\"id\" \"1\"","\t\"classname\" \"worldspawn\"",
 ...worldChildren.flatMap(line=>line.split("\n").map(text=>"\t"+text)),"}",
 ...extraEntities.flatMap(entity=>entity.split("\n")),
 "visgroups\n{","}",""].join("\n");
const spawnEntity=(overrides={})=>entity({id:"2000",classname:"info_player_start",
 origin:"0 0 8",angles:"0 0 0",...overrides});

/** A sealed room built by rescaling the shipped fixture's own verified brush into
 * six axis-aligned slabs. Re-deriving plane windings by hand silently inverts an
 * inward normal and the convexity oracle rightly rejects the brush; rescaling a
 * brush this repository already compiles keeps the geometry honest. */
const roomBox=(id,startId,min,max)=>{
 const baseText=readFileSync(join(fixtures,"residential-living.vmf"),"utf8");
 const baseSolid=parseVmf(Buffer.from(baseText)).nodes
  .find(node=>node.kind==="block"&&node.name==="world").children
  .find(node=>node.kind==="block"&&node.name==="solid");
 const source=baseText.slice(...baseSolid.span);
 const axes={x:[-320,320],y:[-240,240],z:[-16,0]};
 const mapAxis=(axis,value)=>{
  const [from,to]=axes[axis];
  const index="xyz".indexOf(axis);
  return Number((min[index]+((value-from)/(to-from))*(max[index]-min[index])).toFixed(6));
 };
 let next=startId;
 return source.replace(/"id" "2"/,`"id" "${id}"`)
  .replace(/"plane" "\(([^)]*)\) \(([^)]*)\) \(([^)]*)\)"/g,(match,a,b,c)=>{
   const shift=point=>{
    const [x,y,z]=point.trim().split(/\s+/).map(Number);
    return [mapAxis("x",x),mapAxis("y",y),mapAxis("z",z)].join(" ");
   };
   return '"plane" "('+shift(a)+") ("+shift(b)+") ("+shift(c)+')"';
  })
  .replace(/"id" "(\d+)"/g,(match,old)=>old===String(id)?match:'"id" "'+(next++)+'"');
};

const sealedRoom=()=>document([
 roomBox(2,3,[-320,-240,-16],[320,240,0]),
 roomBox(9,10,[-320,-240,176],[320,240,192]),
 roomBox(16,17,[-336,-240,0],[-320,240,176]),
 roomBox(23,24,[320,-240,0],[336,240,176]),
 roomBox(30,31,[-320,-256,0],[320,-240,176]),
 roomBox(37,38,[-320,240,0],[320,256,176])],[spawnEntity({origin:"0 0 8"})]);

const inspectText=text=>inspectMap(Buffer.from(text),{checkSpatial:false});

test("STR_40010: a texture axis perpendicular to the face is caught and repaired",()=>{
 // The fourth face's plane winding resolves to normal (0 -1 0). Giving it a
 // vaxis of [0 1 0] collapses the projection onto the normal: the exact Round-1
 // red-wall cause, and the shape a rotate-with-texture-lock-off produces.
 const broken=plainBox(2,3)
  .replace('\t"plane" "(64 64 0) (-64 64 0) (-64 64 -16)"\n'+
   '\t"material" "PLASTER/PLASTERWALL005A"\n'+
   '\t"uaxis" "[1 0 0 0] 0.25"\n'+
   '\t"vaxis" "[0 0 -1 0] 0.25"',
   '\t"plane" "(64 64 0) (-64 64 0) (-64 64 -16)"\n'+
   '\t"material" "PLASTER/PLASTERWALL005A"\n'+
   '\t"uaxis" "[1 0 0 0] 0.25"\n'+
   '\t"vaxis" "[0 1 0 0] 0.25"');
 assert.ok(broken.includes('"vaxis" "[0 1 0 0] 0.25"'),"the broken axis must be in the fixture");
 const text=document([broken],[spawnEntity()]);
 const report=inspectText(text);
 const hit=report.issues.find(row=>row.code==="TEXTURE_AXIS_PERPENDICULAR");
 assert.ok(hit,"the perpendicular axis must be reported");
 assert.equal(hit.hammerStrId,"STR_40010");
 assert.equal(hit.severity,"error");
 assert.equal(hit.autoFixable,true);

 const fixed=autoFixMap(Buffer.from(text),{codes:["TEXTURE_AXIS_PERPENDICULAR"]});
 assert.ok(fixed.fixedCount>0);
 assert.deepEqual(fixed.fixedCodes,["TEXTURE_AXIS_PERPENDICULAR"]);
 assert.deepEqual(codes(inspectMap(fixed.bytes,{checkSpatial:false})),[]);
});

test("STR_40012: a duplicate face id is caught and renumbered uniquely",()=>{
 const broken=plainBox(2,3).replace("\t\"id\" \"5\"","\t\"id\" \"3\"");
 const text=document([broken],[spawnEntity()]);
 const report=inspectText(text);
 const hit=report.issues.find(row=>row.code==="DUPLICATE_FACE_ID");
 assert.ok(hit,"the duplicate face id must be reported");
 assert.equal(hit.hammerStrId,"STR_40012");
 assert.equal(hit.autoFixable,true);

 const fixed=autoFixMap(Buffer.from(text),{codes:["DUPLICATE_FACE_ID"]});
 assert.equal(fixed.fixedCount,1);
 assert.deepEqual(codes(inspectMap(fixed.bytes,{checkSpatial:false})),[]);
 const ids=[...parseVmf(fixed.bytes).text
  .matchAll(/^\s*"id" "(\d+)"$/gm)].map(match=>match[1]);
 assert.equal(new Set(ids).size,ids.length);
});

test("STR_40003: a keyvalue pointing at a missing targetname is caught",()=>{
 const text=document([plainBox()],[
  spawnEntity(),
  entity({id:"2100",classname:"logic_auto",target:"ghost_target"})]);
 const report=inspectText(text);
 const hit=report.issues.find(row=>row.code==="MISSING_TARGET");
 assert.ok(hit,"the dangling target must be reported");
 assert.equal(hit.hammerStrId,"STR_40003");
 assert.equal(hit.detail.value,"ghost_target");
 assert.equal(hit.autoFixable,false);

 // A resolvable target is accepted, and no false positive appears.
 const okText=document([plainBox()],[
  spawnEntity(),
  entity({id:"2100",classname:"logic_auto",target:"real_target"}),
  entity({id:"2200",classname:"logic_relay",targetname:"real_target"})]);
 assert.ok(!codes(inspectText(okText)).includes("MISSING_TARGET"));
});

test("STR_40014: bad I/O connections are caught and deleted",()=>{
 const connections=["connections\n{",
  "\t\"OnTrigger\" \"nobody SetHealth 0 0\"",
  "\t\"OnTrigger\" \"#relay FireUser1 0 0\"","}"].join("\n");
 const broken=document([plainBox()],[spawnEntity(),
  entity({id:"2100",classname:"logic_auto"},[connections]),
  entity({id:"2200",classname:"logic_relay",targetname:"#relay"})]);
 const report=inspectText(broken);
 const hits=report.issues.filter(row=>row.code==="BAD_IO_CONNECTIONS");
 assert.equal(hits.length,1,"the missing-target connection must be reported");
 assert.equal(hits[0].hammerStrId,"STR_40014");
 const fixed=autoFixMap(Buffer.from(broken),{codes:["BAD_IO_CONNECTIONS"]});
 assert.equal(fixed.fixedCount,1);
 assert.ok(!codes(inspectMap(fixed.bytes,{checkSpatial:false}))
  .includes("BAD_IO_CONNECTIONS"));
 assert.match(parseVmf(fixed.bytes).text,/#relay FireUser1/);
});

test("STR_40021: a Kill input sharing a delay is caught and delayed by 0.01s",()=>{
 const connections=["connections\n{",
  "\t\"OnTrigger\" \"#relay Kill 0 0\"",
  "\t\"OnTrigger\" \"#relay FireUser1 0 0\"","}"].join("\n");
 const broken=document([plainBox()],[spawnEntity(),
  entity({id:"2100",classname:"logic_auto"},[connections]),
  entity({id:"2200",classname:"logic_relay",targetname:"#relay"})]);
 const report=inspectText(broken);
 const hit=report.issues.find(row=>row.code==="KILL_RACE");
 assert.ok(hit,"the Kill race must be reported");
 assert.equal(hit.hammerStrId,"STR_40021");
 assert.deepEqual(hit.detail.competitors,["FireUser1"]);

 const fixed=autoFixMap(Buffer.from(broken),{codes:["KILL_RACE"]});
 assert.equal(fixed.fixedCount,1);
 const repaired=parseVmf(fixed.bytes).text;
 assert.match(repaired,/"#relay Kill 0\.01 0"/);
 assert.match(repaired,/"#relay FireUser1 0 0"/);
 assert.ok(!codes(inspectMap(fixed.bytes,{checkSpatial:false})).includes("KILL_RACE"));
});

test("STR_40007: an empty solid entity is caught and deleted",()=>{
 const broken=document([plainBox()],[spawnEntity(),
  entity({id:"2100",classname:"func_detail"})]);
 const report=inspectText(broken);
 const hit=report.issues.find(row=>row.code==="EMPTY_SOLID_ENTITY");
 assert.ok(hit,"the brushless func_detail must be reported");
 assert.equal(hit.hammerStrId,"STR_40007");
 // A point class with no brushes is legal and must not be flagged.
 assert.ok(!codes(inspectText(document([plainBox()],[spawnEntity()])))
  .includes("EMPTY_SOLID_ENTITY"));

 const fixed=autoFixMap(Buffer.from(broken),{codes:["EMPTY_SOLID_ENTITY"]});
 assert.equal(fixed.fixedCount,1);
 const after=parseVmf(fixed.bytes);
 assert.equal(after.entities.length,1,"only the player start should remain");
 assert.ok(!codes(inspectMap(fixed.bytes,{checkSpatial:false}))
  .includes("EMPTY_SOLID_ENTITY"));
});

test("STR_40001/40009: mixed and conflicting face contents are distinguished",()=>{
 const mixed=plainBox(2,3,{}).replace("\t\"material\" \"PLASTER/PLASTERWALL005A\"",
  "\t\"material\" \"TOOLS/TOOLSSKYBOX\"");
 const mixedReport=inspectText(document([mixed],[spawnEntity()]));
 assert.ok(codes(mixedReport).includes("MIXED_FACE_CONTENTS"));
 assert.ok(!codes(mixedReport).includes("INVALID_SOLID_CONTENTS"));

 // Two different non-solid contents and no solid face at all.
 const water=plainBox(2,3,{}).replaceAll("\t\"material\" \"PLASTER/PLASTERWALL005A\"",
  "\t\"material\" \"WATER/WATER_MOVINGPLANE\"");
 const conflicting=water.replace("\t\"material\" \"WATER/WATER_MOVINGPLANE\"",
  "\t\"material\" \"TOOLS/TOOLSSKYBOX\"");
 const conflictReport=inspectText(document([conflicting],[spawnEntity()]));
 assert.ok(codes(conflictReport).includes("INVALID_SOLID_CONTENTS"));
 assert.ok(!codes(conflictReport).includes("MIXED_FACE_CONTENTS"));
});

test("STR_40022: an overlay with no assigned faces is caught and removed",()=>{
 const overlay=["overlay\n{","\t\"id\" \"3000\"","\t\"material\" \"decals/custom\"",
  "\t\"startu\" \"0\"","\t\"endu\" \"1\"","}"].join("\n");
 const broken=document([plainBox(),overlay],[spawnEntity()]);
 const report=inspectText(broken);
 const hit=report.issues.find(row=>row.code==="OVERLAY_NO_FACES");
 assert.ok(hit,"the faceless overlay must be reported");
 assert.equal(hit.hammerStrId,"STR_40022");

 const fixed=autoFixMap(Buffer.from(broken),{codes:["OVERLAY_NO_FACES"]});
 assert.equal(fixed.fixedCount,1);
 assert.ok(!parseVmf(fixed.bytes).text.includes("overlay"));
 assert.ok(!codes(inspectMap(fixed.bytes,{checkSpatial:false}))
  .includes("OVERLAY_NO_FACES"));
});

test("STR_40000: a map without a spawn is refused, and one spawn clears it",()=>{
 const missing=document([plainBox()],[]);
 const report=inspectText(missing);
 assert.equal(report.ok,false);
 assert.deepEqual(codes(report),["NO_PLAYER_START"]);
 assert.equal(report.issues[0].hammerStrId,"STR_40000");
 assert.equal(report.issues[0].autoFixable,false);

 const fixed=document([plainBox()],[spawnEntity()]);
 assert.equal(inspectText(fixed).ok,true);
});

test("STR_40008/40006: duplicate keyvalues and FGD-unused keys are detected",()=>{
 const fgd=["@PointClass = info_player_start : \"spawn\" [","\t\"only\" \"string\" : \"x\" : \"\"",
  "]","","@PointClass = logic_auto : \"auto\" [","\t\"target\" \"target_destination\" : \"t\" : \"\"",
  "]",""].join("\n");
 // Object keys cannot repeat, so the duplicated pair is written as literal text.
 const duplicated=["entity","{","\t\"id\" \"2100\"","\t\"classname\" \"logic_auto\"",
  "\t\"target\" \"a\"","\t\"target\" \"b\"","}"].join("\n");
 const text=document([plainBox()],[spawnEntity({origin:"0 0 8"}),duplicated]);
 const report=inspectMap(Buffer.from(text),{fgd,checkSpatial:false});
 const duplicates=report.issues.find(row=>row.code==="DUPLICATE_KEYVALUES");
 assert.ok(duplicates,"the repeated key must be reported");
 assert.equal(duplicates.hammerStrId,"STR_40008");
 assert.equal(duplicates.detail.count,2);

 const fixed=autoFixMap(Buffer.from(text),{codes:["DUPLICATE_KEYVALUES"]});
 assert.equal(fixed.fixedCount,1);
 // Hammer keeps the last declaration.
 assert.match(parseVmf(fixed.bytes).text,/"target" "b"/);
 assert.ok(!codes(inspectMap(fixed.bytes,{fgd,checkSpatial:false}))
  .includes("DUPLICATE_KEYVALUES"));

 // A key the class does not declare.
 const unused=document([plainBox()],[spawnEntity({bogus_key:"1"})]);
 const unusedReport=inspectMap(Buffer.from(unused),{fgd,checkSpatial:false});
 const hit=unusedReport.issues.find(row=>row.code==="UNUSED_KEYVALUE");
 assert.ok(hit,"the undeclared key must be reported");
 assert.equal(hit.hammerStrId,"STR_40006");
 assert.equal(hit.detail.key,"bogus_key");
});

test("autoFixMap refuses codes with no deterministic repair instead of pretending",()=>{
 for(const code of ["NO_PLAYER_START","MIXED_FACE_CONTENTS","DUPLICATE_PLANES",
  "INVALID_SOLID_STRUCTURE","INVALID_TEXTURE","INVALID_DISPLACEMENT_LIGHTMAP"]){
  assert.throws(()=>autoFixMap(residential,{codes:[code]}),
   error=>error instanceof VmfError&&error.code==="AUTO_FIX_UNSUPPORTED",code);
 }
 assert.throws(()=>autoFixMap(residential,{codes:"TEXTURE_AXIS_PERPENDICULAR"}),
  error=>error instanceof VmfError&&error.code==="AUTO_FIX_OPTIONS");
});

test("autoFixMap on a clean map is a byte-identical no-op",()=>{
 const fixed=autoFixMap(residential);
 assert.equal(fixed.fixedCount,0);
 assert.deepEqual(fixed.fixedCodes,[]);
 assert.equal(digest(fixed.bytes),digest(residential));
});

test("autoFixMap preserves every byte it does not have to touch",()=>{
 // Two faces share id 3; exactly one id token may change.
 const duplicate=plainBox(2,3,{})
  .replace('\t"id" "5"','\t"id" "3"');
 const text=document([duplicate],[spawnEntity()]);
 const fixed=autoFixMap(Buffer.from(text),{codes:["DUPLICATE_FACE_ID"]});
 assert.equal(fixed.fixedCount,1);
 const before=parseVmf(Buffer.from(text)).text;
 const after=Buffer.from(fixed.bytes).toString("utf8");
 // Mask every id token and the two documents must be identical again.
 const mask=value=>value.replace(/"id" "\d+"/g,'"id" "#"');
 assert.equal(mask(after),mask(before));
});

/* ------------------------------------------------------ pointfile / portalfile */

test(".lin pointfiles parse into ordered points with a measured polyline",()=>{
 const parsed=parsePointfile("0 0 0\n96 0 0\n96 0 128\n");
 assert.equal(parsed.pointCount,3);
 assert.deepEqual(parsed.start,[0,0,0]);
 assert.deepEqual(parsed.end,[96,0,128]);
 assert.equal(parsed.polylineLengthUnits,224);
 // A leak file attached to inspectMap is reported, not merely stored.
 const broken=document([plainBox()],[]);
 const report=inspectMap(Buffer.from(broken),{pointfilePath:"0 0 0\n512 0 0",checkSpatial:false});
 assert.equal(report.pointfile.pointCount,2);
 assert.equal(report.summary.leak.source,"pointfile");
 assert.equal(report.summary.leak.detected,true);

 for(const bad of ["","1 2 3","a b c 4 5 6","1 2 3 4"]){
  assert.throws(()=>parsePointfile(bad),
   error=>error instanceof VmfError&&error.code==="INSPECT_POINTFILE",JSON.stringify(bad));
 }
});

test(".prt portal files parse through the reviewed reader",()=>{
 const parsed=parsePortalFile(prtFile);
 assert.equal(parsed.format,"PRT1");
 assert.equal(parsed.clusterCount,183);
 assert.equal(parsed.portalCount,458);
 assert.ok(parsed.visRegionCount>=1);
 assert.throws(()=>parsePortalFile("QUAKE1\n0\n0\n"),
  error=>error instanceof VmfError&&error.code==="INSPECT_PORTALFILE");
});

/* ---------------------------------------------------------- spatial AI checks */

test("spatial checks flag a sealed room with no furnishing layer",()=>{
 const report=inspectMap(Buffer.from(sealedRoom()),{});
 const gap=report.issues.find(row=>row.code==="ROOM_LAYER_GAP");
 assert.ok(gap,"an empty room must report its missing layers");
 assert.equal(gap.severity,"info");
 // AI rows never carry a Valve string id.
 assert.equal(gap.hammerStrId,null);
 assert.equal(gap.autoFixable,false);
 assert.deepEqual(gap.detail.missing,["fitting","furniture","accent"]);
 assert.equal(report.summary.leak.sealed,true);
 // And the real, furnished map is clean.
 const houseReport=inspectMap(house,{});
 assert.equal(houseReport.errorCount,0);
 assert.ok(!houseReport.issues.some(row=>row.code==="BRUSH_OVERLAP"),
  "abutted brushes must not read as interpenetration");
});

test("two genuinely interpenetrating world brushes are reported",()=>{
 // The same verified brush twice, the second shifted 64 units in x and 8 in z, so
 // the shared volume is 64 units thick on every axis: a clash, not a wall lap.
 const first=roomBox(2,3,[-320,-240,-64],[320,240,0]);
 const second=roomBox(9,10,[-256,-240,-32],[384,240,32]);
 const report=inspectMap(Buffer.from(document([first,second],[spawnEntity()])),{});
 const hit=report.issues.find(row=>row.code==="BRUSH_OVERLAP");
 assert.ok(hit,"overlapping brushes must be reported, got "+codes(report).join(","));
 assert.equal(hit.severity,"warning");
 assert.equal(hit.hammerStrId,null);
 assert.deepEqual(hit.objectIds,["2","9"]);
 assert.ok(hit.detail.volume>0);
});

test("thin wall laps are not reported as clashes",()=>{
 // Two brushes that abut with an 8-unit corner lap, the way the shipped villa maps
 // join their walls: deliberate overlap that compiles cleanly.
 const first=roomBox(2,3,[-320,-240,-16],[320,240,0]);
 const second=roomBox(9,10,[312,-240,-16],[328,240,0]);
 const report=inspectMap(Buffer.from(document([first,second],[spawnEntity()])),{});
 assert.ok(!report.issues.some(row=>row.code==="BRUSH_OVERLAP"),
  "an 8-unit lap must not be reported, got "+codes(report).join(","));
});

test("an open box reports a leak risk from the six-axis probe",()=>{
 // One floor only: no wall stands in any horizontal direction.
 const open=document([plainBox()],[spawnEntity({origin:"0 0 8"})]);
 const report=inspectMap(Buffer.from(open),{});
 const risk=report.issues.find(row=>row.code==="LEAK_RISK");
 assert.ok(risk,"an unsealed spawn must be reported");
 assert.equal(report.summary.leak.sealed,false);
 assert.ok(report.summary.leak.openAxes.length>0);
 // A sealed room with a spawn in it is not flagged.
 const sealed=inspectMap(Buffer.from(sealedRoom()),{});
 assert.equal(sealed.summary.leak.sealed,true);
 assert.ok(!sealed.issues.some(row=>row.code==="LEAK_RISK"));
});

/* --------------------------------------------------------------- compilation */

test("COMPILE_PRESETS exposes the three documented tiers with real vrad flags",()=>{
 assert.deepEqual(Object.keys(COMPILE_PRESETS),["draft","standard","final-art"]);
 assert.deepEqual(COMPILE_PRESETS.draft.stages.vvis,["-fast"]);
 assert.deepEqual(COMPILE_PRESETS.draft.stages.vrad,["-fast","-bounce","2"]);
 assert.deepEqual(COMPILE_PRESETS.standard.stages.vvis,[]);
 assert.deepEqual(COMPILE_PRESETS.standard.stages.vrad,["-bounce","4"]);
 for(const flag of ["-StaticPropLighting","-StaticPropPolys","-textureshadows",
  "-ambientocclusion","-softsun","-final"]){
  assert.ok(COMPILE_PRESETS["final-art"].stages.vrad.includes(flag),flag);
 }
 assert.ok(COMPILE_PRESETS["final-art"].stages.vrad.includes("-bounce"));
});

test("buildCompilePlan is pure and generates the three ordered stages",()=>{
 const plan=buildCompilePlan({vmfPath:"C:/maps/test.vmf",preset:"standard"});
 assert.deepEqual(plan.stages.map(stage=>stage.stage),["vbsp","vvis","vrad"]);
 assert.equal(plan.stages[0].input,"C:/maps/test.vmf");
 assert.equal(plan.stages[1].input,"C:/maps/test");
 assert.equal(plan.stages[1].exe,"vvis.exe");
 assert.equal(plan.expectedArtifacts.bsp,"C:/maps/test.bsp");
 assert.equal(plan.expectedArtifacts.prt,"C:/maps/test.prt");
 assert.equal(plan.expectedArtifacts.lin,"C:/maps/test.lin");
 assert.equal(plan.assertions.runsNoCompiler,true);
 assert.equal(plan.assertions.doesNotTouchDisk,true);
 // Determinism: the same inputs yield the same plan.
 assert.deepEqual(plan,buildCompilePlan({vmfPath:"C:/maps/test.vmf",preset:"standard"}));
 assert.throws(()=>buildCompilePlan({vmfPath:"C:/maps/test.vmf",preset:"turbo"}),
  error=>error instanceof VmfError&&error.code==="COMPILE_PRESET");
 assert.throws(()=>buildCompilePlan({vmfPath:""}),
  error=>error instanceof VmfError&&error.code==="COMPILE_OPTIONS");
});

test("buildCompilePlan refuses argv that is not a flag or a value",()=>{
 assert.throws(()=>buildCompilePlan({vmfPath:"C:/a.vmf",
  extraArgs:{vrad:["rm -rf /"]}}),
  error=>error instanceof VmfError&&error.code==="COMPILE_OPTIONS");
 assert.throws(()=>buildCompilePlan({vmfPath:"C:/a.vmf",extraArgs:{hack:["-x"]}}),
  error=>error instanceof VmfError&&error.code==="COMPILE_OPTIONS");
 assert.throws(()=>buildCompilePlan({vmfPath:"C:/a.vmf",extraArgs:{vrad:"-fast"}}),
  error=>error instanceof VmfError&&error.code==="COMPILE_OPTIONS");
 assert.throws(()=>buildCompilePlan({vmfPath:"C:/a.vmf",extraArgs:"-fast"}),
  error=>error instanceof VmfError&&error.code==="COMPILE_OPTIONS");
 const plan=buildCompilePlan({vmfPath:"C:/a.vmf",preset:"draft",
  extraArgs:{vrad:["-dumpstaticprop"]}});
 assert.deepEqual(plan.stages[2].argv,["-fast","-bounce","2","-dumpstaticprop"]);
 assert.equal(plan.extraArgsApplied,true);
});

test("parseCompileLogs recognises the real compiler signatures",()=>{
 const vbsp=[ "Brush 12: WARNING, microbrush",
  "**** leaked ****","Entity func_detail (12.00 0.00 8.00) leaked!",
  "Error: Skybox vtf files for sky_day01_01 weren't compiled",
  "   ! Run buildcubemaps in the engine to get the correct cube maps."].join("\n");
 const vrad=["Face 4: Error Building Samples and Luxels",
  "Brush 9: areaportal brush doesn't touch two areas",
  "Error! To use model \"props/x.mdl\" with prop_static, it must be compiled with $staticprop!"].join("\n");
 const parsed=parseCompileLogs([{name:"vbsp",log:vbsp},{name:"vvis",log:""},
  {name:"vrad",log:vrad}]);
 const found=new Set(parsed.findings.map(row=>row.code));
 for(const code of ["WORLD_LEAK","LEAK_DETAIL","MICROBRUSH","MISSING_SKYBOX",
  "LUXEL_ERROR","AREAPORTAL","STATICPROP_ERROR"]){
  assert.ok(found.has(code),code);
 }
 // The cubemap notice is suppressed once a real skybox error is reported.
 assert.ok(!found.has("CUBEMAP_DEFAULT"));
 assert.ok(parsed.errorCount>=3);
 const clean=parseCompileLogs([{name:"vbsp",log:"ProcessBlock_Thread: done"},
  {name:"vrad",log:"FinalLightFace Done"}]);
 assert.deepEqual(clean.findings,[]);
 assert.equal(clean.errorCount,0);
});

/* A 1036-byte minimal BSP v20 header with the required lumps non-empty, so the
 * reviewed stage assessor accepts it exactly as it accepts a real build. */
function fakeBsp(){
 const header=Buffer.alloc(1036);
 header.write("VBSP",0,"ascii");
 header.writeInt32LE(20,4);
 const lumps=[3,4,8,29];
 let cursor=1036;
 for(const lump of lumps){
  header.writeInt32LE(cursor,8+lump*16);
  header.writeInt32LE(4,12+lump*16);
  cursor+=4;
 }
 const body=Buffer.alloc(cursor-1036);
 return Buffer.concat([header,body]);
}

test("compileMap succeeds through an injected launcher and never starts a compiler",()=>{
 const work=scratch();
 const vmfPath=join(work,"clean.vmf");
 writeFileSync(vmfPath,residential);
 const bsp=fakeBsp();
 let launched=0;
 const report=compileMap({vmfPath,preset:"standard",outputDir:join(work,"out"),
  launcher:({bytes,preset})=>{
   launched++;
   assert.equal(preset,"standard");
   assert.ok(bytes.length>0);
   return {stages:[
    {name:"vbsp",exitCode:0,log:"ProcessBlock_Thread: done\nBuilding Faces...done",bspBytes:bsp},
    {name:"vvis",exitCode:0,log:"visdatasize: 1024 compressed",bspBytes:bsp},
    {name:"vrad",exitCode:0,log:"FinalLightFace Done\nTotal triangle count: 450",bspBytes:bsp}]};
  }});
 assert.equal(launched,1);
 assert.equal(report.ok,true);
 assert.equal(report.blocked,false);
 assert.equal(report.errorCount,0);
 assert.deepEqual(report.logFindings,[]);
 assert.equal(report.leak,null);
 assert.equal(report.boundary.runsRealCompiler,false);
 assert.equal(report.boundary.artifactsVerified,false);
 assert.equal(report.sourceSha256,digest(residential));
 assert.deepEqual(report.stages.map(stage=>stage.name),["vbsp","vvis","vrad"]);
 rmSync(work,{recursive:true,force:true});
});

test("compileMap surfaces a leak with the parsed .lin escape point",()=>{
 const work=scratch();
 const vmfPath=join(work,"leaky.vmf");
 writeFileSync(vmfPath,residential);
 // The compiler writes a .lin beside the candidate; emulate that pairing.
 const linPath=join(work,"leaky.lin");
 writeFileSync(linPath,"16 0 8\n512 0 8\n1024 0 8\n");
 const report=compileMap({vmfPath,preset:"draft",
  launcher:()=>({stages:[
   {name:"vbsp",exitCode:0,log:"**** leaked ****\nEntity info_player_start (0 0 8) leaked!"},
   {name:"vvis",exitCode:0,log:"visdatasize: 12 compressed"},
   {name:"vrad",exitCode:0,log:"FinalLightFace Done"}],
   pointfilePath:linPath})});
 assert.equal(report.ok,false);
 assert.equal(report.blocked,true);
 assert.ok(report.errorCount>=1);
 assert.ok(report.logFindings.some(row=>row.code==="WORLD_LEAK"));
 assert.ok(report.logFindings.some(row=>row.code==="LEAK_DETAIL"));
 assert.equal(report.leak.detected,true);
 assert.equal(report.leak.path,linPath);
 assert.deepEqual(report.leak.escapePoint,[1024,0,8]);
 assert.equal(report.leak.pointCount,3);
 rmSync(work,{recursive:true,force:true});
});

test("compileMap reports a leak even when no .lin file can be found",()=>{
 const work=scratch();
 const vmfPath=join(work,"nowhere.vmf");
 writeFileSync(vmfPath,residential);
 const report=compileMap({vmfPath,preset:"draft",launcher:()=>({stages:[
  {name:"vbsp",exitCode:0,log:"**** leaked ****"},
  {name:"vvis",exitCode:0,log:"visdatasize: 12 compressed"},
  {name:"vrad",exitCode:0,log:"FinalLightFace Done"}]})});
 assert.equal(report.leak.detected,true);
 assert.equal(report.leak.path,null);
 assert.match(report.leak.note,/no \.lin pointfile/);
 rmSync(work,{recursive:true,force:true});
});

test("compileMap treats a failed stage as a hard block, not a partial success",()=>{
 const work=scratch();
 const vmfPath=join(work,"fails.vmf");
 writeFileSync(vmfPath,residential);
 const report=compileMap({vmfPath,preset:"draft",launcher:()=>({stages:[
  {name:"vbsp",exitCode:1,log:"*** Error: material not found"},
  {name:"vvis",exitCode:0,log:"visdatasize: 12 compressed"},
  {name:"vrad",exitCode:0,log:"FinalLightFace Done"}]})});
 assert.equal(report.ok,false);
 assert.equal(report.blocked,true);
 assert.ok(report.errorCount>=1);
 assert.ok(report.logFindings.some(row=>row.code==="FATAL"));
 rmSync(work,{recursive:true,force:true});
});

test("compileMap writes the BSP only when an output directory is requested",()=>{
 const work=scratch();
 const vmfPath=join(work,"produces.vmf");
 writeFileSync(vmfPath,residential);
 const bsp=fakeBsp();
 const report=compileMap({vmfPath,preset:"standard",outputDir:join(work,"out"),
  launcher:()=>({stages:[
   {name:"vbsp",exitCode:0,log:"done",bspBytes:bsp},
   {name:"vvis",exitCode:0,log:"visdatasize: 8"},
   {name:"vrad",exitCode:0,log:"FinalLightFace Done"}],
   outputBytes:bsp})});
 assert.ok(report.outputBsp,"the BSP should be written");
 assert.equal(report.outputBsp.bytes,bsp.length);
 assert.equal(report.outputBsp.sha256,digest(bsp));
 assert.ok(existsSync(join(work,"out","produces.bsp")));

 const noOutput=compileMap({vmfPath,preset:"standard",launcher:()=>({stages:[
  {name:"vbsp",exitCode:0,log:"done",bspBytes:bsp},
  {name:"vvis",exitCode:0,log:"visdatasize: 8"},
  {name:"vrad",exitCode:0,log:"FinalLightFace Done"}]})});
 assert.equal(noOutput.outputBsp,undefined);
 rmSync(work,{recursive:true,force:true});
});

test("compileMap refuses a missing or non-VMF path before any launch",()=>{
 const work=scratch();
 assert.throws(()=>compileMap({vmfPath:join(work,"absent.vmf"),
  launcher:()=>assert.fail("launcher must not run")}),
  error=>error instanceof VmfError&&error.code==="COMPILE_SOURCE_MISSING");
 assert.throws(()=>compileMap({vmfPath:work,
  launcher:()=>assert.fail("launcher must not run")}),
  error=>error instanceof VmfError&&error.code==="COMPILE_SOURCE");
 assert.throws(()=>compileMap({vmfPath:"C:/a.vmf",preset:"nope",
  launcher:()=>assert.fail("launcher must not run")}),
  error=>error instanceof VmfError&&error.code==="COMPILE_PRESET");
 rmSync(work,{recursive:true,force:true});
});

/* ------------------------------------------------------------------- cleanup */

test("the suite leaves no scratch directory behind",()=>{
 const leftovers=readdirSync(tmpRoot).filter(name=>name.startsWith(scratchPrefix));
 assert.deepEqual(leftovers,[],"temporary workspaces must be cleaned up");
});

// Every test cleans its own workspace; this is the backstop for an assertion that
// throws before reaching its rmSync, so a failing run cannot leak directories.
process.on("exit",()=>{
 for(const name of readdirSync(tmpRoot).filter(entry=>entry.startsWith(scratchPrefix))){
  try{rmSync(join(tmpRoot,name),{recursive:true,force:true});}catch{/* best effort */}
 }
});
