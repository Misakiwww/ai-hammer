/** Phase 3: generic Source FGD class model.
 *
 * The earlier R279 module resolved only `base(...)` plus `input`/`output`
 * declarations, so no general entity could be authored from FGD semantics.
 * This module parses the real Hammer FGD grammar shipped with the game:
 *
 *   - class headers with a trailing description  ("= name :" then "desc" then "[")
 *   - class headers with an inline body          ("= name [" ... "]")
 *   - keyvalue declarations   name(type) : "label" : default : "help"
 *   - empty default slots     origin(origin) : "Origin (X Y Z)" : : "help"
 *   - spawnflags without label   spawnflags(flags) =  [ 1 : "label" : 0 ]
 *   - chooser blocks for choices and flags, opened inline or on the next line
 *   - `readonly` modifiers and unknown value types (kept, not rejected)
 *   - @include / @mapsize / unknown directive kinds, tolerated rather than fatal
 *
 * ADVISORY: parsing and validation only. Nothing here edits a map.
 */
import {readFileSync} from "node:fs";
import {digest,VmfError} from "./vmf-lossless.mjs";
import {resolveGameSubpath} from "./steam-paths.mjs";

/** Default installed FGD discovered from the local Steam library. */
export const INSTALLED_FGD_PATH=resolveGameSubpath("GarrysMod","bin","base.fgd");
const MAX_FGD_BYTES=16*1024*1024;
const HASH=/^[0-9a-f]{64}$/;
const fail=(code,msg)=>{throw new VmfError(code,msg);};
const IGNORED_DIRECTIVES=new Set(["include","mapsize","materialexclusion","autovisgroup","visgroup","exclude"]);

/** Strip a trailing `//` comment while respecting quoted strings. */
function stripComment(line){
 let inQuote=false;
 for(let i=0;i<line.length;i++){
  const c=line[i];
  if(c==="\""){inQuote=!inQuote;continue;}
  if(!inQuote&&c==="/"&&line[i+1]==="/")return line.slice(0,i);
 }
 return line;
}

/** Count opening and closing square brackets outside quoted strings. */
function bracketDelta(text){
 let open=0,close=0,inQuote=false;
 for(let i=0;i<text.length;i++){
  const c=text[i];
  if(c==="\""){inQuote=!inQuote;continue;}
  if(inQuote)continue;
  if(c==="[")open++;
  else if(c==="]")close++;
 }
 return [open,close];
}

/** Split on a separator outside quoted strings. */
function splitOutsideQuotes(text,separator){
 const parts=[];
 let cur="",inQuote=false;
 for(let i=0;i<text.length;i++){
  const c=text[i];
  if(c==="\""){inQuote=!inQuote;cur+=c;continue;}
  if(!inQuote&&c===separator){parts.push(cur);cur="";continue;}
  cur+=c;
 }
 parts.push(cur);
 return parts;
}

function unquote(text){
 const trimmed=String(text??"").trim();
 if(trimmed.length>=2&&trimmed.startsWith("\"")&&trimmed.endsWith("\""))
  return trimmed.slice(1,-1).replace(/\\"/g,"\"");
 return trimmed;
}

const VALUE_KINDS=Object.freeze({
 integer:"integer",float:"float",boolean:"boolean",
 vector:"vector",origin:"vector",angle:"vector",angle_negative_pitch:"vector",vecline:"vector",
 color255:"color255",
 sound:"sound","*sound":"sound",
 studio:"model","*studio":"model",
 material:"material",
 sprite:"sprite","*sprite":"sprite",
 decal:"decal","*decal":"decal",
 particlesystem:"particlesystem","*particlesystem":"particlesystem",
 target_destination:"targetname",target_source:"targetname",filterclass:"targetname",node_dest:"targetname",
 choices:"choices","*choices":"choices",
 flags:"flags",
 sidelist:"string",string:"string",instance_file:"string",instance_variable:"string",instance_parm:"string"
});
/** Classify an FGD value type into the editor's small value-kind vocabulary. */
export function classifyFgdType(type){
 const key=String(type??"").toLowerCase();
 if(Object.hasOwn(VALUE_KINDS,key))return VALUE_KINDS[key];
 return "string";
}

/** Parse `name(args)` modifier calls from a class header, preserving case. */
export function parseFgdModifiers(text){
 const modifiers=[];
 for(const m of text.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*\(([^()]*)\)/g)){
  const args=splitOutsideQuotes(m[2],",").map(x=>unquote(x)).filter(Boolean);
  modifiers.push({name:m[1].toLowerCase(),
   args,rawArgs:m[2].trim(),
   rawArgsPreserved:args.some(x=>x!==x.toLowerCase())?args.map(x=>x.toLowerCase()):[]});
  modifiers.at(-1).args=args;
 }
 return modifiers;
}

function parseClassHeader(directive,rest,line){
 const eq=splitOutsideQuotes(rest,"=");
 if(eq.length<2)fail("FGD_CLASS_HEADER","Malformed class declaration at line "+line);
 const modifierText=eq[0];
 const after=eq.slice(1).join("=");
 const nameMatch=after.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)/);
 if(!nameMatch)fail("FGD_CLASS_NAME","Class declaration without a classname at line "+line);
 const name=nameMatch[1];
 const tail=after.slice(nameMatch[0].length);
 const modifiers=parseFgdModifiers(modifierText);
 const base=modifiers.filter(x=>x.name==="base").flatMap(x=>x.args);
 const studio=modifiers.find(x=>x.name==="studio"||x.name==="studioprop");
 return {
  name,kind:directive,line,
  base,
  modifiers,
  declaredStudioModel:studio&&studio.args.length?studio.args[0]??null:null,
  declaresModelSlot:Boolean(studio),
  description:"",
  properties:new Map(),
  inputs:new Map(),
  outputs:new Map(),
  redefinitions:[],
  tail
 };
}

/** Locate the `= [ ... ]` chooser tail of a declaration, ignoring quoted text. */
function chooserTail(rest){
 let inQuote=false;
 for(let i=0;i<rest.length;i++){
  const c=rest[i];
  if(c==="\""){inQuote=!inQuote;continue;}
  if(inQuote||c!=="=")continue;
  const after=rest.slice(i+1);
  if(/^\s*(?:\[|$)/.test(after))return after;
 }
 return null;
}

const CHOOSER_ENTRY=/(?:^|[\s\[])(?:(-?[0-9]{1,10})|"((?:[^"\\]|\\.){0,120})")\s*:\s*"((?:[^"\\]|\\.){0,300})"(?:\s*:\s*(-?[0-9]{1,10}))?/g;
/** Record chooser entries from a `value : "label"` list body. */
function recordChooserEntries(property,body){
 let count=0;
 for(const entry of body.matchAll(CHOOSER_ENTRY)){
  const rawValue=entry[1]??unquote("\""+entry[2]+"\"");
  const label=entry[3].replace(/\\"/g,"\"");
  const defaultColumn=entry[4];
  if(property.kind==="flags"){
   const bit=Number(rawValue);
   if(!Number.isInteger(bit)||bit<0||bit>2**30)
    fail("FGD_FLAG_VALUE","spawnflags bit must be a non-negative integer, got "+JSON.stringify(rawValue));
   if(property.flags.some(x=>x.bit===bit))
    fail("FGD_FLAG_DUPLICATE","Duplicate spawnflags bit "+bit+" in "+property.name);
   property.flags.push({bit,label,defaultOn:defaultColumn!==undefined&&defaultColumn.trim()==="1"});
  }else{
   if(property.choices.some(x=>x.value===rawValue))
    fail("FGD_CHOICE_DUPLICATE","Duplicate chooser value "+rawValue+" in "+property.name);
   property.choices.push({value:rawValue,label});
  }
  count++;
 }
 // base.fgd:5316 declares `spawnflags(flags) =` with a genuinely empty `[ ]`
 // body (phys_ballsocket) — an empty chooser is legal, unreadable text is not.
 const blank=body.replace(/[\s,]/g,"").length===0;
 if(!count&&!blank)fail("FGD_CHOOSER_EMPTY","Chooser declaration "+property.name+" has no readable entries");
 if(!count)property.chooserEmpty=true;
 return count;
}

function recordProperty(cls,key,type,readonly,rest,line){
 // Real shipped FGDs redeclare a key inside one class (base.fgd:3106 and
 // base.fgd:3113 both declare `pitch` on light_environment). Hammer keeps the
 // last declaration, so the parser does the same and records the shadowing.
 if(cls.properties.has(key))cls.redefinitions.push({key,line});
 // `rest` starts with the ":" that follows the type; drop the empty leading
 // field so [0] is the label, [1] the default and [2] the help text.
 const fieldText=rest.replace(/=\s*$/,"");
 const parts=splitOutsideQuotes(fieldText,":").slice(1);
 const label=unquote(parts[0]??"");
 const hasDefault=parts[1]!==undefined&&unquote(parts[1]).length>0;
 const rawDefault=hasDefault?unquote(parts[1]):"";
 // A wrapped help string ends with a `+` continuation marker outside the quote;
 // dropping it before unquoting keeps the help text free of stray quotes.
 const help=parts.length>2?unquote(parts.slice(2).join(":").replace(/\+\s*$/,"")).trim()
  :"";
 const typeKey=String(type).toLowerCase();
 const property={
  name:key,type:typeKey,kind:classifyFgdType(typeKey),
  label,defaultValue:hasDefault?rawDefault:null,help,
  readonly:Boolean(readonly),
  choices:[],flags:[],
  line
 };
 cls.properties.set(key,property);
 return property;
}

/** Parse an FGD file into a class index. `expectedSha256` pins the exact file. */
export function parseFgdSource(bytes,{expectedSha256}={}){
 if(!(bytes instanceof Uint8Array)||bytes.byteLength<64||bytes.byteLength>MAX_FGD_BYTES)
  fail("FGD_INPUT","Expected an installed Source FGD byte buffer");
 if(expectedSha256!==undefined){
  if(!HASH.test(expectedSha256??""))fail("FGD_IDENTITY","FGD hash is not a SHA-256");
  if(digest(bytes)!==expectedSha256)fail("FGD_IDENTITY","FGD bytes do not match the pinned hash");
 }
 const text=Buffer.from(bytes).toString("latin1").replace(/\r\n/g,"\n");
 const lines=text.split("\n");
 const classes=new Map(),order=[],includes=[];
 let mapsize=null,state="top",current=null,pending=null,chooserBody=null;
 let description=[],lastProperty=null;
 const finish=()=>{
  if(!current)return;
  current.description=description.join(" ").trim();
  classes.set(current.name,current);
  order.push(current.name);
  current=null;pending=null;chooserBody=null;description=[];lastProperty=null;
 };
 for(let index=0;index<lines.length;index++){
  const lineNo=index+1;
  const stripped=stripComment(lines[index]).trim();
  if(!stripped)continue;
  if(state==="top"){
   const head=stripped.match(/^@([A-Za-z_][A-Za-z0-9_]*)(.*)$/);
   if(!head)continue;
   const directive=head[1],rest=head[2];
   if(directive.toLowerCase()==="include"){includes.push(unquote(rest));continue;}
   const sizeArgs=rest.match(/^\s*\(([^)]*)\)/);
   if(directive.toLowerCase()==="mapsize"&&sizeArgs){
    mapsize=sizeArgs[1].split(",").map(x=>Number(x.trim()));
    continue;
   }
   if(IGNORED_DIRECTIVES.has(directive.toLowerCase()))continue;
   const header=parseClassHeader(directive,rest,lineNo);
   if(classes.has(header.name))
    fail("FGD_DUPLICATE_CLASS","Duplicate FGD classname "+header.name);
   current=header;description=[];lastProperty=null;
   const tail=(header.tail??"").replace(/^\s*:/,"");
   const [open,close]=bracketDelta(tail);
   if(open>0){
    finish();
    if(close<open)state="body";
    continue;
   }
   state="desc";
   continue;
  }
  if(state==="desc"){
   if(stripped.startsWith("[")){
    const [open,close]=bracketDelta(stripped);
    if(close>=open){finish();state="top";}
    else state="body";
    continue;
   }
   if(stripped==="]"){finish();state="top";continue;}
   const cleaned=stripped.replace(/\+\s*$/,"").trim();
   if(cleaned.startsWith("\"")){
    // Shipped FGDs pad wrapping quotes with a trailing space; trimming each
    // fragment keeps the joined description free of doubled spaces.
    const fragment=unquote(cleaned).trim();
    if(fragment)description.push(fragment);
   }
   continue;
  }
  if(state==="chooser"){
   if(stripped.startsWith("]")){
    if(pending&&chooserBody!==null)recordChooserEntries(pending,chooserBody);
    pending=null;chooserBody=null;state="body";
    continue;
   }
   chooserBody=chooserBody===null?stripped:chooserBody+" "+stripped;
   continue;
  }
  if(state==="body"&&stripped==="]"){finish();state="top";continue;}
  if(state==="body"&&stripped.startsWith("[")&&pending){
   const [open,close]=bracketDelta(stripped);
   const inner=stripped.slice(stripped.indexOf("[")+1,close>0?stripped.lastIndexOf("]"):undefined);
   if(open>close){
    chooserBody=inner;state="chooser";
   }else{
    recordChooserEntries(pending,inner);pending=null;
   }
   continue;
  }
  const io=stripped.match(/^(input|output)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*([*A-Za-z_][A-Za-z0-9_]*)\s*\)/i);
  if(io){
   const map=io[1].toLowerCase()==="input"?current.inputs:current.outputs;
   const key=io[2],type=io[3].toLowerCase();
   const previous=map.get(key);
   if(previous&&previous!==type)
    fail("FGD_IO_CONFLICT","Conflicting signature for "+key+" in "+current.name);
   map.set(key,type);
   pending=null;lastProperty=null;
   continue;
  }
  const declaration=stripped.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*([*A-Za-z_][A-Za-z0-9_]*)\s*\)\s*(readonly\b)?\s*(.*)$/);
  if(declaration){
   const property=recordProperty(current,declaration[1],declaration[2],
    declaration[3],declaration[4],lineNo);
   pending=null;lastProperty=property;
   const tail=chooserTail(declaration[4]);
   if(tail!==null){
    if(!tail.trim())pending=property;
    else{
     const [open,close]=bracketDelta(tail);
     if(open>close){pending=property;chooserBody=tail.slice(tail.indexOf("[")+1);state="chooser";}
     else if(open>0)recordChooserEntries(property,tail.slice(tail.indexOf("[")+1,tail.lastIndexOf("]")));
    }
   }
   continue;
  }
  if(lastProperty&&stripped.startsWith("\"")){
   // A wrapped help string can carry the chooser `=` on its own line, e.g.
   // base.fgd:3057-3059 (useairlinkradius) and base.fgd:7143-7145.
   const cleaned=stripped.replace(/\+\s*$/,"").trim();
   const assigns=/=\s*$/.test(cleaned);
   const extra=unquote(assigns?cleaned.replace(/=\s*$/,"").trim():cleaned).trim();
   // Fragments are quoted with their own padding; join them as one sentence so
   // the help text never grows the doubled spaces the file uses for wrapping.
   if(extra)lastProperty.help=lastProperty.help?lastProperty.help.trimEnd()+" "+extra:extra;
   if(assigns)pending=lastProperty;
   continue;
  }
  pending=null;
 }
 if(chooserBody!==null&&pending)recordChooserEntries(pending,chooserBody);
 if(state!=="top")fail("FGD_UNTERMINATED","FGD class body not closed: "+(current?.name??"?"));
 if(classes.size<1)fail("FGD_EMPTY","No FGD class declarations parsed");
 return {
  schema:"source1-fgd-class-index-v1",
  sourceSha256:digest(bytes),
  sourceBytes:bytes.length,
  includes,mapsize,order,classes
 };
}

/** Merge one FGD class with its superclass chain (ancestors first). */
export function resolveFgdClass(index,name){
 if(typeof name!=="string"||!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
  fail("FGD_CLASS_ARGUMENT","Invalid FGD classname");
 const visited=new Set(),active=new Set(),ancestry=[];
 const properties=new Map(),inputs=new Map(),outputs=new Map();
 const walk=(item,depth)=>{
  if(depth>24||active.has(item))fail("FGD_BASE_CYCLE","FGD inheritance cycle at "+item);
  if(visited.has(item))return;
  const cls=index.classes.get(item);
  if(!cls)fail("FGD_BASE_MISSING","Superclass not declared in this FGD: "+item);
  active.add(item);
  for(const base of cls.base)walk(base,depth+1);
  for(const property of cls.properties.values())properties.set(property.name,property);
  for(const [key,type] of cls.inputs)inputs.set(key,type);
  for(const [key,type] of cls.outputs)outputs.set(key,type);
  active.delete(item);
  visited.add(item);
  ancestry.push(item);
 };
 walk(name,0);
 const self=index.classes.get(name);
 const ownNames=self.modifiers.map(x=>x.name);
 return {
  name,kind:self.kind,description:self.description,
  ancestry,
  modifiers:self.modifiers,
  declaresModelSlot:ownNames.includes("studioprop")||ownNames.includes("studio"),
  properties,inputs,outputs,
  spawnflags:properties.get("spawnflags")?.flags??[],
  pointClass:self.kind.toLowerCase()==="pointclass",
  solidClass:self.kind.toLowerCase()==="solidclass"
 };
}

/** Flatten a resolved class into a digestible, order-stable record. */
export function summarizeFgdClass(resolved){
 const propertyList=[...resolved.properties.values()]
  .map(p=>({name:p.name,type:p.type,kind:p.kind,label:p.label,
   defaultValue:p.defaultValue,readonly:p.readonly,
   choices:p.choices.length,flags:p.flags.length}))
  .sort((a,b)=>a.name.localeCompare(b.name));
 return {
  name:resolved.name,kind:resolved.kind,ancestry:resolved.ancestry,
  propertyCount:propertyList.length,properties:propertyList,
  spawnflags:resolved.spawnflags.map(f=>({bit:f.bit,label:f.label,defaultOn:f.defaultOn})),
  inputs:[...resolved.inputs].map(([name,type])=>({name,type})).sort((a,b)=>a.name.localeCompare(b.name)),
  outputs:[...resolved.outputs].map(([name,type])=>({name,type})).sort((a,b)=>a.name.localeCompare(b.name)),
  declaresModelSlot:resolved.declaresModelSlot
 };
}

const integerPattern=/^-?(?:0|[1-9][0-9]{0,8})$/;
const numberPattern=/^-?(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,6})?$/;
const vectorPattern=/^-?[0-9]{1,6}(?:\.[0-9]{1,6})?(?:\s+-?[0-9]{1,6}(?:\.[0-9]{1,6})?){2}$/;

/** Upper bound for the optional fourth `color255` component. VRAD's own parser
 * calls it a scaler and every shipped `_light` uses 0..2048. */
export const COLOR255_SCALER_MAX=2048;

/** Classify one `color255` value. A Valve FGD declares three channels, but VRAD's
 * `LightForString` (`utils/vrad/lightmap.cpp`) reads 1, 3, 4 or 8 numbers and uses
 * the fourth as the brightness scaler for exactly these light keyvalues. Gating on
 * three alone rejects `_light "255 226 190 280"` — the form every shipped Valve map
 * uses — and leaves a light created by `fgd-entity-create` untunable afterwards,
 * because `entity-light-color` requires the four-number source form. Accepting the
 * fourth component closes that loop without widening any other colour use: the three
 * channels stay bounded 0..255 and the scaler stays bounded 0..2048.
 *
 * `-1 -1 -1` and `-1 -1 -1 1` are the documented "HDR undefined, fall back to the
 * SDR values" sentinel (`LightForString` special-cases exactly those two arities).
 * That sentinel belongs to the light/HDR keyvalue family alone: a `rendercolor` of
 * `-1 -1 -1` is not a colour, it is a caller mistake, so the exemption is gated on
 * the field name. */
const HDR_SENTINEL_FIELD=/^_(?:light|ambient)/i;

/** True when this keyvalue name is one VRAD reads through `LightForString`. */
export function isLightHdrField(field){return typeof field==="string"&&HDR_SENTINEL_FIELD.test(field);}

export function describeColor255(raw,{field=null}={}){
 const parts=String(raw).trim().split(/\s+/);
 if(parts.length!==3&&parts.length!==4)
  return {ok:false,reason:"expects three numbers, or three plus a 0.."+COLOR255_SCALER_MAX+
   " brightness, got "+JSON.stringify(raw)};
 if(parts.some(part=>!integerPattern.test(part)))
  return {ok:false,reason:"expects integers, got "+JSON.stringify(raw)};
 const numbers=parts.map(Number),channels=numbers.slice(0,3);
 const hasBrightness=parts.length===4;
 const negativeSentinel=(hasBrightness?channels.every(c=>c===-1)&&numbers[3]===1
  :channels.every(c=>c===-1));
 /* The sentinel only exists for `_light`/`_lightHDR`/`_ambient`/`_ambientHDR`. */
 const hdrSentinel=negativeSentinel&&isLightHdrField(field);
 if(!hdrSentinel&&channels.some(channel=>channel<0||channel>255))
  return {ok:false,reason:"colour channel outside 0..255"};
 if(hasBrightness&&(numbers[3]<0||numbers[3]>COLOR255_SCALER_MAX))
  return {ok:false,reason:"brightness outside 0.."+COLOR255_SCALER_MAX};
 return {ok:true,channels,hasBrightness,brightness:hasBrightness?numbers[3]:null,hdrSentinel};
}

/** Validate one candidate keyvalue against a resolved FGD declaration.
 *
 * Returns the normalised value string, which is what every existing caller consumes.
 * Pass `{detail:true}` to get `{value, hasBrightness, brightness, hdrSentinel}`
 * instead — `hasBrightness` is what tells a caller whether a `color255` keyvalue
 * already carries its own scaler, which is the precondition for editing it later. */
export function validateFgdKeyvalue(property,value,{detail=false}={}){
 if(typeof value!=="string"||value.length>1024||/[\r\n]/.test(value))
  fail("FGD_VALUE_TEXT","Keyvalue "+property.name+" must be a single line of text");
 const raw=value.trim();
 if(property.kind==="integer"){
  if(!integerPattern.test(raw))
   fail("FGD_VALUE_INTEGER",property.name+" expects an integer, got "+JSON.stringify(value));
  return raw;
 }
 if(property.kind==="float"){
  if(!numberPattern.test(raw)||!Number.isFinite(Number(raw)))
   fail("FGD_VALUE_FLOAT",property.name+" expects a float, got "+JSON.stringify(value));
  return raw;
 }
 if(property.kind==="boolean"){
  if(raw!=="0"&&raw!=="1")
   fail("FGD_VALUE_BOOLEAN",property.name+" expects 0 or 1, got "+JSON.stringify(value));
  return raw;
 }
 if(property.kind==="vector"){
  if(!vectorPattern.test(raw))
   fail("FGD_VALUE_VECTOR",property.name+" expects three numbers, got "+JSON.stringify(value));
  return raw;
 }
 if(property.kind==="color255"){
  const colour=describeColor255(raw,{field:property.name});
  if(!colour.ok)fail("FGD_VALUE_COLOR",property.name+" "+colour.reason);
  return detail?{value:raw,hasBrightness:colour.hasBrightness,
   brightness:colour.brightness,hdrSentinel:colour.hdrSentinel}:raw;
 }
 if(property.kind==="choices"){
  if(!property.choices.length)
   fail("FGD_VALUE_CHOICE",property.name+" has no declared chooser values");
  if(!property.choices.some(choice=>choice.value===raw))
   fail("FGD_VALUE_CHOICE",property.name+" value "+JSON.stringify(raw)+" is not declared in the FGD chooser");
  return raw;
 }
 if(property.kind==="flags"){
  if(!/^[0-9]{1,10}$/.test(raw))
   fail("FGD_VALUE_FLAGS",property.name+" expects a spawnflag bitmask");
  const mask=Number(raw),declared=property.flags.reduce((a,f)=>a|f.bit,0);
  if((mask&~declared)!==0)
   fail("FGD_VALUE_FLAGS",property.name+" sets bits the FGD does not declare: "+(mask&~declared));
  return raw;
 }
 if(property.kind==="model"){
  if(!/^models\/[a-z0-9_/-]+\.mdl$/.test(raw)||raw.includes(".."))
   fail("FGD_VALUE_MODEL",property.name+" expects a lowercase models/*.mdl path");
  return raw;
 }
 if(property.kind==="material"){
  if(!/^materials\/[a-z0-9_/-]+\.vmt$/.test(raw)||raw.includes(".."))
   fail("FGD_VALUE_MATERIAL",property.name+" expects a lowercase materials/*.vmt path");
  return raw;
 }
 if(property.kind==="sound"){
  if(!raw.length)fail("FGD_VALUE_SOUND",property.name+" expects a sound path or name");
  return raw;
 }
 return raw;
}

const fgdCache=new Map();

/** Load and parse the installed FGD once per exact pinned hash.
 *
 * Callers that must carry a class index through a serializable operation pass
 * only `fgdSha256`; the bytes are re-read here and re-verified, so a transaction
 * can never act on an index that no longer matches the installed file.
 */
export function loadInstalledFgd({fgdSha256=null,path=INSTALLED_FGD_PATH}={}){
 if(typeof path!=="string"||!path.toLowerCase().endsWith(".fgd"))
  fail("FGD_PATH","Expected an installed .fgd path");
 const bytes=readFileSync(path);
 if(fgdSha256!==null){
  if(!HASH.test(fgdSha256??""))fail("FGD_IDENTITY","FGD hash is not a SHA-256");
  if(digest(bytes)!==fgdSha256)
   fail("FGD_IDENTITY","Installed FGD no longer matches the pinned hash");
 }
 const key=digest(bytes);
 const cached=fgdCache.get(key);
 if(cached)return cached;
 const index=parseFgdSource(bytes,{expectedSha256:key});
 fgdCache.set(key,index);
 return index;
}

/** Built-in VMF keys that exist outside the FGD keyvalue declarations. */
export const VMF_BUILTIN_ENTITY_KEYS=Object.freeze([
 "id","classname","origin","angles","spawnflags","targetname"
]);
