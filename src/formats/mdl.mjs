/**
 * Single-source-of-truth Source 1 StudioMDL (.mdl) binary header & companion integrity audit.
 * Leaf format module under `src/formats/` with zero internal dependencies.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export const MDL_MIN_HEADER_BYTES = 240; // covers studiohdr_t through numbodyparts/bodypartindex (offsets 232..239)

/**
 * Inspect a Source 1 `.mdl` buffer for structural header integrity.
 * Validates IDST magic, version, declared length, and bodypart table bounds.
 */
export function inspectMdlHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) {
    return {
      valid: false,
      reason: "truncated_header",
      version: 0,
      declaredLength: 0,
      flags: 0,
      numBones: 0,
      numLocalAnim: 0,
      numLocalSeq: 0,
      numBodyparts: 0,
      bodypartIndex: 0,
    };
  }
  if (buf.toString("ascii", 0, 4) !== "IDST") {
    return {
      valid: false,
      reason: "invalid_mdl_magic",
      version: 0,
      declaredLength: 0,
      flags: 0,
      numBones: 0,
      numLocalAnim: 0,
      numLocalSeq: 0,
      numBodyparts: 0,
      bodypartIndex: 0,
    };
  }
  const version = buf.readInt32LE(4);
  if (buf.length < MDL_MIN_HEADER_BYTES) {
    return {
      valid: false,
      reason: "header_too_small",
      version,
      declaredLength: 0,
      flags: 0,
      numBones: 0,
      numLocalAnim: 0,
      numLocalSeq: 0,
      numBodyparts: 0,
      bodypartIndex: 0,
    };
  }
  const declaredLength = buf.readInt32LE(76);
  const flags = buf.readInt32LE(152);
  const numBones = buf.readInt32LE(156);
  const numLocalAnim = buf.readInt32LE(180);
  const numLocalSeq = buf.readInt32LE(188);
  const numBodyparts = buf.readInt32LE(232);
  const bodypartIndex = buf.readInt32LE(236);

  if (declaredLength <= 0 || declaredLength > buf.length) {
    return {
      valid: false,
      reason: "truncated_payload",
      version,
      declaredLength,
      actualLength: buf.length,
      flags,
      numBones,
      numLocalAnim,
      numLocalSeq,
      numBodyparts,
      bodypartIndex,
    };
  }
  if (numBodyparts < 0 || numBodyparts > 4096) {
    return {
      valid: false,
      reason: "invalid_bodypart_count",
      version,
      declaredLength,
      actualLength: buf.length,
      flags,
      numBones,
      numLocalAnim,
      numLocalSeq,
      numBodyparts,
      bodypartIndex,
    };
  }
  if (numBodyparts > 0 && (bodypartIndex < MDL_MIN_HEADER_BYTES || bodypartIndex + numBodyparts * 16 > buf.length)) {
    return {
      valid: false,
      reason: "bodypart_index_out_of_bounds",
      version,
      declaredLength,
      actualLength: buf.length,
      flags,
      numBones,
      numLocalAnim,
      numLocalSeq,
      numBodyparts,
      bodypartIndex,
    };
  }

  return {
    valid: true,
    reason: null,
    version,
    declaredLength,
    actualLength: buf.length,
    flags,
    numBones,
    numLocalAnim,
    numLocalSeq,
    numBodyparts,
    bodypartIndex,
  };
}

/**
 * Returns true if the MDL is a valid multi-bone StudioMDL v49+ model (`numBones > 1`).
 * GMod x64 `studiorender.dll` natively parses multi-bone animated v49 models as v49;
 * blindly patching their header version down to 48 causes an out-of-bounds crash
 * (`studiorender.dll + 0x6e7ac`, 0xC0000005). Only single-bone static v49 models
 * (`numBones <= 1`) should be header-patched to v48.
 */
export function isMultiBoneV49Mdl(bufOrHeader) {
  const hdr = Buffer.isBuffer(bufOrHeader) ? inspectMdlHeader(bufOrHeader) : bufOrHeader;
  return Boolean(hdr && hdr.valid && hdr.version >= 49 && hdr.numBones > 1);
}

function isAnimationOnlyMdl(relPath, header) {
  if (!header.valid) return false;
  if (header.numBodyparts === 0) return true;
  const base = relPath.split("/").pop()?.toLowerCase() || "";
  return /_anm\.mdl$|_animations\.mdl$|_shared\.mdl$/i.test(base);
}

/**
 * Audit all embedded `.mdl` files under `assetDir` (typically `models/`) for:
 *  - High version (`version >= maxVersion + 1`, default v49+ incompatible with stock GMod)
 *    with optional exemption (`allowMultiBoneV49 = true`) for valid multi-bone v49 models
 *    that GMod x64 renders natively and must NOT be header-patched to v48
 *  - Corrupted/truncated StudioMDL binary headers
 *  - Missing non-empty `.vvd` or `.dx90.vtx` (or `.vtx`) companion files for mesh-bearing models
 *    (explicitly exempting animation-only `*_anm.mdl` / `numBodyparts === 0` routing models)
 */
export function auditEmbeddedModelsIntegrity(assetDir, { maxVersion = 48, allowMultiBoneV49 = true } = {}) {
  const root = resolve(assetDir);
  const mdlV49List = [];
  const preservedMultiBoneV49List = [];
  const corruptedModels = [];
  const missingModelCompanions = [];
  let mdlScanned = 0;

  if (!existsSync(root)) {
    return { mdlScanned: 0, mdlV49List, preservedMultiBoneV49List, corruptedModels, missingModelCompanions };
  }

  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!ent.name.toLowerCase().endsWith(".mdl")) continue;
      mdlScanned++;
      const rel = relative(root, full).replaceAll("\\", "/");
      const buf = readFileSync(full);
      const hdr = inspectMdlHeader(buf);
      if (hdr.version > maxVersion) {
        if (allowMultiBoneV49 && isMultiBoneV49Mdl(hdr)) {
          preservedMultiBoneV49List.push({ file: rel, version: hdr.version, numBones: hdr.numBones });
        } else {
          mdlV49List.push({ file: rel, version: hdr.version, numBones: hdr.numBones });
        }
      }
      if (!hdr.valid) {
        corruptedModels.push({ file: rel, reason: hdr.reason, version: hdr.version, actualLength: buf.length });
        continue;
      }
      if (isAnimationOnlyMdl(rel, hdr)) continue;

      const stem = full.slice(0, -4);
      const vvdPath = `${stem}.vvd`;
      const dx90VtxPath = `${stem}.dx90.vtx`;
      const genericVtxPath = `${stem}.vtx`;
      const missing = [];
      if (!existsSync(vvdPath) || statSync(vvdPath).size === 0) {
        missing.push(".vvd");
      }
      const hasDx90 = existsSync(dx90VtxPath) && statSync(dx90VtxPath).size > 0;
      const hasGenericVtx = existsSync(genericVtxPath) && statSync(genericVtxPath).size > 0;
      if (!hasDx90 && !hasGenericVtx) {
        missing.push(".dx90.vtx");
      }
      if (missing.length > 0) {
        missingModelCompanions.push({ file: rel, version: hdr.version, numBodyparts: hdr.numBodyparts, missing });
      }
    }
  };

  walk(root);
  return { mdlScanned, mdlV49List, preservedMultiBoneV49List, corruptedModels, missingModelCompanions };
}
