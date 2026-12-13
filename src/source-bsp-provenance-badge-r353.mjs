/** R353: put a BSP's compile provenance on the preview page and at the gate.
 *
 * R351 can audit a BSP against the tracked compile ledger, but the result lives
 * in a CLI a reviewer has to remember to run. A preview page that does not say
 * where its bytes came from invites exactly the confusion the OPEN gate names:
 * a page can look right while rendering a build nobody recorded.
 *
 * This module turns an audit into a small badge:
 *   - the preview page shows it next to the world (label, VMF, toolchain);
 *   - the page build entry point can refuse to render without it
 *     (`--require-provenance`);
 *   - a caller that needs the stricter rule uses `assertBspProvenance`.
 *
 * The badge never upgrades a verdict. UNKNOWN_NO_RECORD stays visible on the
 * page because a Source BSP carries no compiler signature; the honest outcome
 * for an out-of-tree build is "unproven", not a guess.
 */
import {VmfError} from "./vmf-lossless.mjs";
import {
 auditBspProvenance,SOURCE1_R351_PROVENANCE_SCHEMA
} from "./source-bsp-provenance-r351.mjs";
import {compilerIdentity} from "./source-compile-baseline-r349.mjs";

export const SOURCE1_R353_BADGE_SCHEMA="source1-r353-bsp-provenance-badge-v1";

const LABELS=Object.freeze({
 PROVEN_STRONG:"已证明",
 PROVEN_MODERATE:"部分可证",
 PROVEN_WEAK:"仅有声明",
 AMBIGUOUS:"记录互相矛盾",
 RECORD_INCONSISTENT:"记录自相矛盾",
 UNKNOWN_NO_RECORD:"无编译来源记录",
 NOT_A_SOURCE_BSP:"不是 Source BSP"
});

const TOOLCHAIN_TEXT=Object.freeze({
 MATCH:"与本机一致",
 DRIFT:"与本机不一致",
 UNVERIFIABLE:"本机无法核对",
 UNKNOWN:"未记录"
});

function short(sha,length=10){
 if(typeof sha!=="string"||!/^[a-f0-9]+$/.test(sha))return "未记录";
 return sha.slice(0,length);
}

function escapeHtml(text){
 return String(text??"").replace(/[&<>"']/g,ch=>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
}

/** Reduce a R351 audit to the fields a page and a gate need. */
export function provenanceBadge({audit}={}){
 if(!audit||audit.schema!==SOURCE1_R351_PROVENANCE_SCHEMA)
  throw new VmfError("R353_BADGE_INPUT","A R351 provenance audit is required");
 const best=audit.bestRecord??null;
 const verdict=audit.verdict??"UNKNOWN_NO_RECORD";
 return {
  schema:SOURCE1_R353_BADGE_SCHEMA,
  verdict,
  label:LABELS[verdict]??verdict,
  ok:Boolean(audit.ok),
  proven:Boolean(audit.proven),
  strength:audit.strength??null,
  bsp:{sha256:audit.sha256,bytes:audit.bytes,
   version:audit.bsp?.version??null},
  vmf:best?{path:best.vmf??null,sha256:best.vmfSha256??null,
   state:best.vmfState??"UNKNOWN",verified:Boolean(best.vmfVerified)}:null,
  toolchain:best?{sha256:best.toolchainSha256??null,
   state:best.toolchainState??"UNKNOWN",
   text:TOOLCHAIN_TEXT[best.toolchainState??"UNKNOWN"]??String(best.toolchainState)}:null,
  record:best?{id:best.id??null,origin:best.origin??null,status:best.status??null}:null,
  notes:(audit.notes??[]).slice(0,3)
 };
}

/** Audit one BSP and return both the audit and its badge. */
export function resolveBspProvenance({root,bytes,bspPath,records=null,
 installedToolchain=null}={}){
 const audit=auditBspProvenance({root,bytes,bspPath,records,
  installedToolchain:installedToolchain??compilerIdentity({})});
 return {schema:SOURCE1_R353_BADGE_SCHEMA,audit,badge:provenanceBadge({audit})};
}

/** Fail closed for callers that require a recorded, self-consistent build. */
export function assertBspProvenance(resolved){
 if(!resolved?.badge?.ok){
  const verdict=resolved?.badge?.verdict??"UNKNOWN_NO_RECORD";
  throw new VmfError("R353_BSP_UNPROVEN",
   "BSP compile provenance is not proven ("+verdict+"); the preview would "+
   "render bytes no recorded chain claims");
 }
 return resolved;
}

/** The panel text the world page embeds. Pure string, caller supplies nothing. */
export function provenancePanel(badge){
 if(!badge||badge.schema!==SOURCE1_R353_BADGE_SCHEMA)return "";
 const cls=badge.ok?"ok":(badge.verdict.startsWith("PROVEN_")?"warn":"bad");
 const vmf=badge.vmf?`${short(badge.vmf.sha256)} · ${badge.vmf.state==="PRESENT"?
  (badge.vmf.verified?"字节一致":"字节已变"):"文件缺失"}`:"未记录";
 const toolchain=badge.toolchain?`${short(badge.toolchain.sha256)} · ${badge.toolchain.text}`:
  "未记录";
 const note=badge.notes.length?`<p>${escapeHtml(badge.notes[0])}</p>`:"";
 return `<div id="provenance" class="prov ${cls}">
<h2>编译来源 · ${escapeHtml(badge.label)}</h2>
<dl><dt>判定</dt><dd>${escapeHtml(badge.verdict)}</dd>
<dt>VMF</dt><dd>${escapeHtml(vmf)}</dd>
<dt>工具链</dt><dd>${escapeHtml(toolchain)}</dd></dl>${note}</div>`;
}
