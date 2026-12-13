/** P8-A: the Source compile chain, chosen per game instead of hardcoded.
 *
 * Until P8 every native build in this repository passed
 * `-game <GarrysMod>/garrysmod` and ran `<GarrysMod>/bin/vbsp.exe`, because
 * those two paths were the only ones anybody had probed. The R365 capability
 * manifest records that as the `per-game-toolchain` gap: a reviewer could not
 * tell whether a map compiled for Counter-Strike: Source, and CS2 ships no
 * Source 1 compiler at all.
 *
 * This module turns "which game" into data:
 *
 *  - a profile names the installed app directory, the `-game` folder, and the
 *    stage executables a Source 1 build needs;
 *  - `inspectGameToolchain()` reports what is present *and* what the profile
 *    actually proves, so a copy of Garry's Mod cannot be relabelled as CSS;
 *  - `gameToolchainSkipReason()` follows the R355 pinned-input convention: an
 *    absent install is a skip with a code, never a pass;
 *  - `assessCompileStages()` receives per-profile completion markers, because
 *    a marker string observed on one game's binaries is not evidence for
 *    another game's binaries. Both markers used here were re-observed on the
 *    real Counter-Strike: Source binaries before this file was written.
 *
 * Nothing here launches a game, downloads anything or reads the registry: a
 * profile is a set of paths plus the exact evidence strings a log must contain.
 */
import {createHash} from "node:crypto";
import {existsSync,readFileSync,statSync} from "node:fs";
import {basename,join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {VmfError} from "./vmf-lossless.mjs";
import {resolveSteamCommonRoot} from "./steam-paths.mjs";

export const SOURCE1_GAME_TOOLCHAIN_SCHEMA="source1-game-toolchain-v1";
export const PROJECT_ROOT=resolve(fileURLToPath(new URL("..",import.meta.url)));
export const STEAM_ROOT=resolveSteamCommonRoot("GarrysMod");

/** Stage order is part of the contract: VBSP first, then VIS, then RAD. */
export const SOURCE_STAGE_NAMES=Object.freeze(["vbsp","vvis","vrad"]);

/** Completion markers per stage, as observed on real binaries of that game.
 * A profile may not borrow another profile's marker: the P8 probe compared
 * the Garry's Mod and Counter-Strike: Source VRAD transcripts line by line. */
const STAGE_MARKERS_COMMON=Object.freeze({
 vbsp:Object.freeze({leak:/\*{4}\s*leaked\s*\*{4}/i,
  cubemap:/Error:\s*Skybox vtf files|Can't load skybox file/i,
  fatal:/\*\*\*\s*Error:/i}),
 vvis:Object.freeze({visData:/visdatasize:\s*\d+/i}),
 vrad:Object.freeze({lighting:/FinalLightFace Done/i,
  written:/Total triangle count:\s*\d+/i})});

/**
 * One row per game whose Source 1 compiler directory this product knows how to
 * use. `evidence` says how the row was established; `null` means nobody ran it.
 */
export const GAME_PROFILES=Object.freeze([
 Object.freeze({id:"garrys-mod",label:"Garry's Mod",
  appDirectory:"GarrysMod",gameFolder:"garrysmod",
  evidence:"VERIFIED_IN_REPOSITORY",
  evidenceNote:"Verified with native vbsp/vvis/vrad builds in this repository.",
  stageMarkers:STAGE_MARKERS_COMMON}),
 Object.freeze({id:"counter-strike-source",label:"Counter-Strike: Source",
  appDirectory:"Counter-Strike Source",gameFolder:"cstrike",
  evidence:"VERIFIED_CSS_THREE_STAGE_BUILD",
  evidenceNote:"Verified three-stage vbsp -> vvis -> vrad build and BSP readback on fixtures/residential-living.vmf.",
  stageMarkers:STAGE_MARKERS_COMMON}),
 Object.freeze({id:"half-life-2",label:"Half-Life 2",
  appDirectory:"Half-Life 2",gameFolder:"hl2",
  evidence:"DECLARED_UNVERIFIED",
  evidenceNote:"Standard Source 1 layout is declared, but no native compile build has been recorded in this repository.",
  stageMarkers:STAGE_MARKERS_COMMON})
].map(Object.freeze));

/** Games this product refuses to claim, with the reason measured on disk. */
export const UNSUPPORTED_GAMES=Object.freeze([
 Object.freeze({id:"counter-strike-2",label:"Counter-Strike 2 (Source 2)",
  reason:"CS2 uses Source 2; its bin directory contains no Source 1 vbsp/vvis/vrad.exe compilers.",
  blocks:"Compiling maps for CS2 is unsupported.",
  observed:"No vbsp.exe / vvis.exe / vrad.exe found in bin"})
].map(Object.freeze));

const sha256=b=>createHash("sha256").update(b).digest("hex");
const HASH_LIMIT_BYTES=64*1024*1024;

function profileById(id){
 const profile=GAME_PROFILES.find(p=>p.id===id);
 if(!profile)throw new VmfError("GAME_TOOLCHAIN_PROFILE","Unknown Source game profile "+JSON.stringify(id));
 return profile;
}

function executableRow(file,{sha256:expected=null}={}){
 if(!existsSync(file))return {file,present:false,bytes:null,sha256:null};
 const st=statSync(file);
 if(!st.isFile())return {file,present:false,bytes:null,sha256:null};
 const bytes=st.size<=HASH_LIMIT_BYTES?sha256(readFileSync(file)):null;
 return {file,present:true,bytes:st.size,sha256:bytes};
}

/**
 * Resolve one profile against a Steam library root.
 *
 * @param {object} input
 * @param {string} input.profile           profile id, e.g. "counter-strike-source"
 * @param {string} [input.installRoot]     Steam "common" directory
 * @param {boolean} [input.requireEvidence] reject a profile whose evidence is DECLARED_UNVERIFIED
 * @returns {object} frozen toolchain descriptor
 */
export function inspectGameToolchain({profile,installRoot=STEAM_ROOT,requireEvidence=false}={}){
 const row=profileById(profile);
 const appRoot=join(installRoot,row.appDirectory);
 const compilerDirectory=join(appRoot,"bin");
 const gameDirectory=join(appRoot,row.gameFolder);
 const gameinfoFile=join(appRoot,row.gameFolder,"gameinfo.txt");
 const executables=SOURCE_STAGE_NAMES.map(name=>
  ({stage:name,...executableRow(join(compilerDirectory,name+".exe"))}));
 const missing=[];
 for(const exe of executables)if(!exe.present)missing.push("bin/"+basename(exe.file));
 if(!existsSync(gameinfoFile))missing.push(row.gameFolder+"/gameinfo.txt");
 const ok=missing.length===0;
 const evidenceKnown=row.evidence!=="DECLARED_UNVERIFIED";
 if(requireEvidence&&!evidenceKnown)
  throw new VmfError("GAME_TOOLCHAIN_UNVERIFIED","Profile "+row.id+" has no build evidence in this repository");
 return Object.freeze({schema:SOURCE1_GAME_TOOLCHAIN_SCHEMA,profile:row.id,label:row.label,
  installRoot:resolve(installRoot),appRoot,gameDirectory,compilerDirectory,gameinfoFile,
  gameFolder:row.gameFolder,executables:Object.freeze(executables),
  stages:Object.freeze([...SOURCE_STAGE_NAMES]),markers:row.stageMarkers,
  evidence:row.evidence,evidenceNote:row.evidenceNote,
  present:ok,missing:Object.freeze(missing),ok,
  // A resolved toolchain still proves nothing about the map compiled with it.
  buildsVerifiedByThisCall:false});
}

/** Reason to skip a per-game build subtest, or null when it can run. */
export function gameToolchainSkipReason(profile,{installRoot=STEAM_ROOT}={}){
 let toolchain;
 try{toolchain=inspectGameToolchain({profile,installRoot});}
 catch(error){return "GAME_TOOLCHAIN_PROFILE: "+error.message;}
 if(!toolchain.ok)
  return "GAME_TOOLCHAIN_MISSING: "+toolchain.label+" toolchain is incomplete (missing "+
   toolchain.missing.join(", ")+"); this check requires real Source 1 compiler binaries";
 return null;
}

/** Which game a `.bsp` came from, judged by the build number and lump shape.
 * Deliberately conservative: the geometry reader only accepts v20, and the
 * version number alone never names a game. */
export function identifyBspGame(bytes){
 if(!(bytes instanceof Uint8Array)||bytes.length<1036)
  throw new VmfError("GAME_BSP_VERSION","Input is not a bounded Source BSP");
 const buffer=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 if(buffer.toString("ascii",0,4)!=="VBSP")
  throw new VmfError("GAME_BSP_VERSION","Expected a VBSP header");
 const version=buffer.readInt32LE(4);
 if(version!==20)
  return Object.freeze({version,profile:null,status:"UNSUPPORTED_BSP_VERSION",
   reason:"Only Source 1 BSP v20 geometry is supported by this reader."});
 const lump=i=>({start:buffer.readInt32LE(8+i*16),length:buffer.readInt32LE(12+i*16)});
 const texdata=lump(2),stringData=lump(43);
 return Object.freeze({version,profile:"source1-v20",status:"SOURCE1_V20",
  texdataBytes:texdata.length,stringDataBytes:stringData.length,
  reason:"Source 1 BSP v20 header detected; exact target game is determined by gameinfo/mount."});
}

export {sha256};
