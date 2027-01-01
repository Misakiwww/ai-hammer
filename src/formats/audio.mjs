/**
 * Single-source-of-truth Source 1 audio header inspection helpers (MP3 / WAV).
 * Leaf format module under `src/formats/` with zero internal dependencies.
 */

export const VALID_SOURCE_AUDIO_RATES = Object.freeze(new Set([11025, 22050, 44100]));

const MPEG1_RATES = [44100, 48000, 32000, 0];
const MPEG2_RATES = [22050, 24000, 16000, 0];
const MPEG25_RATES = [11025, 12000, 8000, 0];
const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_L3_TARGET_STEPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];

export function resolveTargetMp3BitrateKbps(sourceBitrateKbps, { maxBitrateKbps = 128, minBitrateKbps = 32 } = {}) {
  const maxAllowed = Number.isFinite(maxBitrateKbps) && maxBitrateKbps > 0 ? maxBitrateKbps : 128;
  const minAllowed = Number.isFinite(minBitrateKbps) && minBitrateKbps > 0 ? Math.min(minBitrateKbps, maxAllowed) : 32;
  if (!Number.isFinite(sourceBitrateKbps) || sourceBitrateKbps <= 0) {
    return maxAllowed;
  }
  const cap = Math.max(minAllowed, Math.min(maxAllowed, sourceBitrateKbps));
  let chosen = minAllowed;
  for (const step of MP3_L3_TARGET_STEPS) {
    if (step > maxAllowed) break;
    // Allow 1 kbps tolerance so 63.8 kbps measured CBR/VBR still maps to 64k instead of dropping to 56k.
    if (step <= cap + 1) chosen = step;
  }
  return chosen;
}

function readSyncsafe32(buf, off) {
  return ((buf[off] & 0x7f) << 21) | ((buf[off + 1] & 0x7f) << 14) | ((buf[off + 2] & 0x7f) << 7) | (buf[off + 3] & 0x7f);
}

/**
 * Walk real ID3v2 frames within `[10, 10 + id3v2Size)` to detect embedded album art
 * (`PIC` in ID3v2.2, `APIC` in ID3v2.3 / ID3v2.4) without false-matching MP3 audio payloads.
 */
function inspectId3v2Tag(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10 || buf.toString("ascii", 0, 3) !== "ID3") {
    return { hasId3v2: false, id3v2Version: 0, id3v2Size: 0, hasEmbeddedCover: false, headerEnd: 0 };
  }
  const majorVer = buf[3];
  const flags = buf[5];
  const tagPayloadSize = readSyncsafe32(buf, 6);
  const tagEnd = Math.min(buf.length, 10 + tagPayloadSize);
  let pos = 10;

  // Skip optional extended header in ID3v2.3 / ID3v2.4
  if ((flags & 0x40) !== 0 && pos + 4 <= tagEnd) {
    const extSize = majorVer >= 4 ? readSyncsafe32(buf, pos) : buf.readUInt32BE(pos);
    if (extSize > 0) {
      pos += majorVer >= 4 ? extSize : 4 + extSize;
    }
  }

  let hasEmbeddedCover = false;
  if (majorVer === 2) {
    // ID3v2.2: 3-byte frame ID + 3-byte big-endian size
    while (pos + 6 <= tagEnd) {
      if (buf[pos] === 0) break;
      const frameId = buf.toString("ascii", pos, pos + 3);
      if (!/^[A-Z0-9]{3}$/.test(frameId)) break;
      const frameSize = (buf[pos + 3] << 16) | (buf[pos + 4] << 8) | buf[pos + 5];
      if (frameId === "PIC" && frameSize > 0) {
        hasEmbeddedCover = true;
        break;
      }
      if (frameSize <= 0) break;
      pos += 6 + frameSize;
    }
  } else if (majorVer === 3 || majorVer === 4) {
    // ID3v2.3: 4-byte frame ID + 4-byte UInt32BE size + 2-byte flags
    // ID3v2.4: 4-byte frame ID + 4-byte syncsafe size + 2-byte flags
    while (pos + 10 <= tagEnd) {
      if (buf[pos] === 0) break;
      const frameId = buf.toString("ascii", pos, pos + 4);
      if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
      const frameSize = majorVer === 4 ? readSyncsafe32(buf, pos + 4) : buf.readUInt32BE(pos + 4);
      if (frameId === "APIC" && frameSize > 0) {
        hasEmbeddedCover = true;
        break;
      }
      if (frameSize <= 0) break;
      pos += 10 + frameSize;
    }
  }

  return {
    hasId3v2: true,
    id3v2Version: majorVer,
    id3v2Size: tagPayloadSize,
    hasEmbeddedCover,
    headerEnd: 10 + tagPayloadSize,
  };
}

export function inspectMp3Header(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) {
    return { valid: false, sampleRate: 0, isStereo: false, channelMode: -1, bitrateKbps: 0, id3v2Size: 0, hasEmbeddedCover: false };
  }
  const id3 = inspectId3v2Tag(buf);
  const off = id3.headerEnd;
  for (let i = off; i + 4 <= Math.min(buf.length, off + 8192); i++) {
    if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0) {
      const verBits = (buf[i + 1] >> 3) & 0x3;
      const layerBits = (buf[i + 1] >> 1) & 0x3; // 1 = Layer III
      const brIdx = (buf[i + 2] >> 4) & 0xf;
      const srBits = (buf[i + 2] >> 2) & 0x3;
      const chMode = (buf[i + 3] >> 6) & 0x3; // 3 = Single Channel (Mono)
      const table = verBits === 3 ? MPEG1_RATES : verBits === 2 ? MPEG2_RATES : verBits === 0 ? MPEG25_RATES : null;
      const sampleRate = table ? table[srBits] : 0;
      if (sampleRate > 0) {
        const brTable = layerBits === 1 ? (verBits === 3 ? MPEG1_L3_BITRATES : MPEG2_L3_BITRATES) : null;
        const bitrateKbps = brTable ? brTable[brIdx] : 0;
        return {
          valid: true,
          sampleRate,
          isStereo: chMode !== 3,
          channelMode: chMode,
          bitrateKbps,
          id3v2Size: id3.id3v2Size,
          hasEmbeddedCover: id3.hasEmbeddedCover,
        };
      }
    }
  }
  return {
    valid: false,
    sampleRate: 0,
    isStereo: false,
    channelMode: -1,
    bitrateKbps: 0,
    id3v2Size: id3.id3v2Size,
    hasEmbeddedCover: id3.hasEmbeddedCover,
  };
}

/**
 * Pure binary, 100% bit-exact lossless MP3 leading ID3v2 (APIC/PIC/GEOB/padding) stripper.
 *
 * Safety invariants (Blueprint v3 S1 + RS2):
 *   1. Hard leading "ID3" guard: after optional leading 0x00 bytes, if the buffer does not start
 *      with an "ID3" tag, immediately returns `{ changed: false, bytesSaved: 0, buffer: buf }`
 *      (never scans or truncates raw tagless MPEG streams).
 *   2. Skips consecutive leading ID3v2 tags (honoring ID3v2.4 footer flag 0x10 -> +10 bytes)
 *      and trailing 0x00 zero-padding bytes.
 *   3. Dual-frame MPEG Layer III lock: requires `verBits !== 1`, `layerBits === 1` (Layer III),
 *      `brIdx in [1..14]`, `srBits in [0..2]`, computes exact frame length (`144000` for MPEG-1,
 *      `72000` for MPEG-2 / MPEG-2.5), and verifies a valid second Layer III sync frame at
 *      `firstFrameOffset + frameLen` with matching `(verBits, layerBits, srBits)` while allowing
 *      a different `brIdx` so VBR `Xing` / `Info` / `VBRI` header frames are 100% preserved.
 */
export function stripMp3MetadataLossless(buf, { minBytesToStrip = 4096 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) {
    return { changed: false, bytesSaved: 0, firstFrameOffset: 0, hasEmbeddedCover: false, buffer: buf };
  }
  let pos = 0;
  while (pos < buf.length && pos < 4096 && buf[pos] === 0x00) pos++;
  if (pos + 10 > buf.length || buf.toString("ascii", pos, pos + 3) !== "ID3") {
    return { changed: false, bytesSaved: 0, firstFrameOffset: 0, hasEmbeddedCover: false, buffer: buf };
  }

  let tagCount = 0;
  let anyCover = false;
  while (pos + 10 <= buf.length && buf.toString("ascii", pos, pos + 3) === "ID3") {
    const majorVer = buf[pos + 3];
    const revVer = buf[pos + 4];
    const flags = buf[pos + 5];
    if (majorVer < 2 || majorVer > 4 || revVer === 0xff) break;
    if ((buf[pos + 6] | buf[pos + 7] | buf[pos + 8] | buf[pos + 9]) & 0x80) break;
    const payloadSize = readSyncsafe32(buf, pos + 6);
    const footerBytes = (majorVer >= 4 && (flags & 0x10) !== 0) ? 10 : 0;
    const tagTotal = 10 + payloadSize + footerBytes;
    if (pos + tagTotal > buf.length) {
      return { changed: false, bytesSaved: 0, firstFrameOffset: 0, hasEmbeddedCover: false, reason: "truncated_id3v2", buffer: buf };
    }
    const subTag = inspectId3v2Tag(buf.subarray(pos, pos + 10 + payloadSize));
    if (subTag.hasEmbeddedCover) anyCover = true;
    pos += tagTotal;
    tagCount++;
    while (pos < buf.length && buf[pos] === 0x00) pos++;
  }

  if (tagCount === 0 || pos <= 0) {
    return { changed: false, bytesSaved: 0, firstFrameOffset: 0, hasEmbeddedCover: false, buffer: buf };
  }
  if (!anyCover && pos < minBytesToStrip) {
    return { changed: false, bytesSaved: 0, firstFrameOffset: pos, hasEmbeddedCover: false, reason: "below_threshold", buffer: buf };
  }

  const parseLayer3FrameAt = (off) => {
    if (off + 4 > buf.length) return null;
    if (buf[off] !== 0xff || (buf[off + 1] & 0xe0) !== 0xe0) return null;
    const verBits = (buf[off + 1] >> 3) & 0x3;
    const layerBits = (buf[off + 1] >> 1) & 0x3;
    if (verBits === 1 || layerBits !== 1) return null; // strictly MPEG-1/2/2.5 Layer III
    const brIdx = (buf[off + 2] >> 4) & 0xf;
    const srBits = (buf[off + 2] >> 2) & 0x3;
    const padBit = (buf[off + 2] >> 1) & 0x1;
    if (brIdx < 1 || brIdx > 14 || srBits > 2) return null;
    const srTable = verBits === 3 ? MPEG1_RATES : verBits === 2 ? MPEG2_RATES : MPEG25_RATES;
    const brTable = verBits === 3 ? MPEG1_L3_BITRATES : MPEG2_L3_BITRATES;
    const sampleRate = srTable[srBits];
    const bitrateKbps = brTable[brIdx];
    if (!(sampleRate > 0 && bitrateKbps > 0)) return null;
    const coeff = verBits === 3 ? 144000 : 72000;
    const frameLen = Math.floor((coeff * bitrateKbps) / sampleRate) + padBit;
    if (frameLen < 24) return null;
    return { verBits, layerBits, srBits, sampleRate, bitrateKbps, frameLen };
  };

  let firstFrameOffset = -1;
  const searchLimit = Math.min(buf.length - 4, pos + 16384);
  for (let i = pos; i <= searchLimit; i++) {
    const f1 = parseLayer3FrameAt(i);
    if (!f1) continue;
    const nextOff = i + f1.frameLen;
    const f2 = parseLayer3FrameAt(nextOff);
    if (f2 && f2.verBits === f1.verBits && f2.layerBits === f1.layerBits && f2.srBits === f1.srBits) {
      firstFrameOffset = i;
      break;
    }
  }

  if (firstFrameOffset <= 0 || firstFrameOffset >= buf.length - 32) {
    return { changed: false, bytesSaved: 0, firstFrameOffset: 0, hasEmbeddedCover: anyCover, reason: "dual_frame_sync_not_found", buffer: buf };
  }

  const out = Buffer.from(buf.subarray(firstFrameOffset));
  const check = inspectMp3Header(out);
  if (!check.valid || check.hasEmbeddedCover || out.length >= buf.length) {
    return { changed: false, bytesSaved: 0, firstFrameOffset: 0, hasEmbeddedCover: anyCover, reason: "post_strip_check_failed", buffer: buf };
  }
  return {
    changed: true,
    bytesSaved: buf.length - out.length,
    firstFrameOffset,
    hasEmbeddedCover: anyCover,
    sampleRate: check.sampleRate,
    bitrateKbps: check.bitrateKbps,
    buffer: out,
  };
}

export function inspectWavHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return { valid: false, sampleRate: 0, channels: 0, bitsPerSample: 0 };
  }
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4);
    const sz = buf.readUInt32LE(pos + 4);
    if (id === "fmt " && pos + 24 <= buf.length) {
      return {
        valid: true,
        audioFormat: buf.readUInt16LE(pos + 8),
        channels: buf.readUInt16LE(pos + 10),
        sampleRate: buf.readUInt32LE(pos + 12),
        bitsPerSample: buf.readUInt16LE(pos + 22),
      };
    }
    pos += 8 + sz + (sz % 2);
  }
  return { valid: false, sampleRate: 0, channels: 0, bitsPerSample: 0 };
}
