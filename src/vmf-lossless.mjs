import { createHash } from "node:crypto";

export class VmfError extends Error {
  constructor(code, detail) {
    super(code + ": " + detail);
    this.name = "VmfError";
    this.code = code;
  }
}

export function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export const MAX_VMF_BYTES = 128 * 1024 * 1024;
const maxBytes = MAX_VMF_BYTES;
export function decodeVmf(bytes, {limitBytes = maxBytes} = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.length > limitBytes) {
    throw new VmfError("INPUT_LIMIT", "Expected <= " + Math.round(limitBytes / (1024 * 1024)) + " MiB byte buffer");
  }
  let text;
  try { text = new TextDecoder("utf-8", { fatal:true,ignoreBOM:true }).decode(bytes); }
  catch { throw new VmfError("UNSUPPORTED_ENCODING", "Only UTF-8 source is accepted; never rewrite unknown encoding"); }
  if (text.includes("\u0000")) throw new VmfError("NUL_INPUT", "NUL is not a valid VMF character");
  return text;
}

function lex(text) {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const tokens = [];
  const add = (type,start,end,value)=>tokens.push({type,start,end,value});
  while (i < text.length) {
    const c=text[i];
    if (/\s/.test(c)) {i++;continue;}
    if (c==="/"&&text[i+1]==="/") {
      i+=2;
      while(i<text.length&&text[i]!=="\n")i++;
      continue;
    }
    if(c==="{"||c==="}") {add(c,i,i+1,c);i++;continue;}
    if(c==='"') {
      const start=i;
      i++;
      let result="";
      let closed=false;
      while(i<text.length) {
        const now=text[i++];
        if(now==='"'){closed=true;break;}
        if(now==="\\") {
          if(i>=text.length)throw new VmfError("TOKEN_UNCLOSED","Trailing escape at "+(i-1));
          const esc=text[i++];
          if(esc==='"'||esc==="\\")result+=esc;
          else {result+="\\"+esc;} // Preserve unknown escapes as uninterpreted source text.
        } else result+=now;
      }
      if(!closed)throw new VmfError("TOKEN_UNCLOSED","Unterminated quoted token at "+start);
      add("word",start,i,result);
      continue;
    }
    if(c==="/"&&text[i+1]==="*") throw new VmfError("UNSUPPORTED_COMMENT","Block-style comment unsupported");
    const start=i;
    while(i<text.length && !/\s/.test(text[i]) && text[i]!=="{" && text[i]!=="}" && !(text[i]==="/"&&text[i+1]==="/"))i++;
    if(i===start)throw new VmfError("TOKEN_INVALID","Invalid character at "+start);
    add("word",start,i,text.slice(start,i));
  }
  return tokens;
}

export function parseVmf(bytes) {
  const text=decodeVmf(bytes);
  const tokens=lex(text);
  let position=0;
  function parseNodes(nested=false,depth=0) {
    if(depth>128)throw new VmfError("NESTING_LIMIT","Too many nested blocks");
    const nodes=[];
    while(position<tokens.length) {
      const key=tokens[position++];
      if(key.type==="}") {
        if(!nested)throw new VmfError("BRACE_MISMATCH","Unexpected closing brace at "+key.start);
        return {nodes,close:key};
      }
      if(key.type!=="word")throw new VmfError("EXPECTED_KEY","Expected KeyValues key at "+key.start);
      const next=tokens[position++];
      if(!next)throw new VmfError("TOKEN_MISSING","Missing value or opening brace for "+key.value);
      if(next.type==="{") {
        const inner=parseNodes(true,depth+1);
        nodes.push({kind:"block",name:key.value,nameSpan:[key.start,key.end],span:[key.start,inner.close.end],children:inner.nodes});
      } else if(next.type==="word") {
        nodes.push({kind:"pair",key:key.value,value:next.value,keySpan:[key.start,key.end],valueSpan:[next.start,next.end],span:[key.start,next.end]});
      } else throw new VmfError("EXPECTED_VALUE","Invalid token after "+key.value);
    }
    if(nested)throw new VmfError("BRACE_MISMATCH","Unclosed block");
    return {nodes,close:null};
  }
  const {nodes}=parseNodes();
  const allEntities=nodes.filter(n=>n.kind==="block"&&n.name==="entity");
  const knownIds=new Set();
  for(const entity of allEntities){
    const ids=entity.children.filter(x=>x.kind==="pair"&&x.key==="id");
    if(ids.length!==1||!/^[0-9]+$/.test(ids[0].value))throw new VmfError("ENTITY_ID","Entity ID absent, duplicated or invalid");
    if(knownIds.has(ids[0].value))throw new VmfError("DUPLICATE_ENTITY_ID","Duplicate entity ID "+ids[0].value);
    knownIds.add(ids[0].value);
  }
  return {text,tokens,nodes,entities:allEntities};
}

function props(node) {
  return node.children.filter(n=>n.kind==="pair");
}
export function inspectVmf(bytes) {
  const parsed=parseVmf(bytes);
  const entities=parsed.entities.map(node=>{
    const values=Object.fromEntries(props(node).map(p=>[p.key,p.value]));
    return {id:values.id,classname:values.classname??null,targetname:values.targetname??null,model:values.model??null,origin:values.origin??null,angles:values.angles??null};
  });
  return {
    sourceSha256:digest(bytes),sizeBytes:bytes.length,topLevelBlocks:parsed.nodes.filter(n=>n.kind==="block").map(n=>n.name),
    entityCount:entities.length,entities
  };
}

const formats={origin:{min:-16384,max:16384},angles:{min:-360,max:360}};
export function previewEntityVector(bytes,{entityId,field,vector,expectedSourceSha256}) {
  if(!/^[a-f0-9]{64}$/.test(expectedSourceSha256??""))throw new VmfError("EXPECTED_HASH_REQUIRED","Source hash is mandatory");
  const sourceSha=digest(bytes);
  if(sourceSha!==expectedSourceSha256)throw new VmfError("SOURCE_CONFLICT","Source changed since planning");
  if(!Object.hasOwn(formats,field))throw new VmfError("OPERATION_NOT_ALLOWED","Only origin and angles are supported");
  if(!Array.isArray(vector)||vector.length!==3||vector.some(x=>typeof x!=="number"||!Number.isFinite(x)||Math.abs(x)>formats[field].max)){
    throw new VmfError("INVALID_VECTOR","Expected three finite coordinates within bounded range");
  }
  if(field==="origin"&&vector.some(x=>x<formats.origin.min))throw new VmfError("INVALID_VECTOR","Origin outside limit");
  const formatted=vector.map(x=>Number.isInteger(x)?String(Object.is(x,-0)?0:x):String(x)).join(" ");
  const parsed=parseVmf(bytes);
  const entity=parsed.entities.find(n=>props(n).some(x=>x.key==="id"&&x.value===entityId));
  if(!entity)throw new VmfError("ENTITY_NOT_FOUND","Entity id not found "+entityId);
  const values=props(entity).filter(x=>x.key===field);
  if(values.length!==1)throw new VmfError("AMBIGUOUS_FIELD","Field missing or duplicate for id "+entityId);
  const target=values[0];
  const original=parsed.text.slice(...target.valueSpan);
  if(!original.startsWith('"')||!original.endsWith('"'))throw new VmfError("FIELD_NOT_QUOTED","Refusing to edit unquoted field");
  const replacement='"'+formatted+'"';
  const updated=parsed.text.slice(0,target.valueSpan[0])+replacement+parsed.text.slice(target.valueSpan[1]);
  const output=new TextEncoder().encode(updated);
  const originalUtf8=new TextEncoder().encode(parsed.text);
  if(!Buffer.from(originalUtf8).equals(Buffer.from(bytes)))throw new VmfError("ENCODING_ROUNDTRIP","Input encoding not reversible; no write");
  const after=parseVmf(output);
  if(after.entities.length!==parsed.entities.length)throw new VmfError("ENTITY_SET_CHANGED","Entity count changed unexpectedly");
  const beforePrefix=parsed.text.slice(0,target.valueSpan[0]),beforeSuffix=parsed.text.slice(target.valueSpan[1]);
  if(!after.text.startsWith(beforePrefix)||!after.text.endsWith(beforeSuffix))throw new VmfError("EXTRANEOUS_EDIT","Unexpected changes");
  return {
    sourceSha256:sourceSha,outputSha256:digest(output),entityId,field,previous:target.value,next:formatted,
    characterEditSpan:target.valueSpan,deltaBytes:output.length-bytes.length,
    transactionId:digest(Buffer.from(JSON.stringify({sourceSha,entityId,field,formatted}))),
    bytes:Buffer.from(output),changeCount:original===replacement?0:1
  };
}