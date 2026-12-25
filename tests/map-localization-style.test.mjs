import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzeOriginalSignStyle,
  applyVmfEntityTranslations,
  buildVtf74FromRgba,
  discoverSignVtfCandidates,
  extractVmfEntityTexts,
  inpaintSignBackgroundRgba,
} from "../src/source-map-localization.mjs";
import { decodeVtfTopMip } from "../src/core/assets.mjs";
import { lookupTerm, suggestTranslation } from "../scripts/preview-map-signs.mjs";

test("U2.1: extractVmfEntityTexts extracts and losslessly rewrites point_worldtext and env_hudhint", () => {
  const sampleVmf = [
    "versioninfo",
    "{",
    '\t"editorversion" "400"',
    "}",
    "world",
    "{",
    '\t"id" "1"',
    '\t"classname" "worldspawn"',
    "}",
    "entity",
    "{",
    '\t"id" "10"',
    '\t"classname" "point_worldtext"',
    '\t"targetname" "sign_wt_1"',
    '\t"message" "Armory Entrance"',
    "}",
    "entity",
    "{",
    '\t"id" "11"',
    '\t"classname" "env_hudhint"',
    '\t"targetname" "hint_1"',
    '\t"message" "Press E to start climb"',
    "}",
    "",
  ].join("\n");

  const extracted = extractVmfEntityTexts(sampleVmf);
  assert.equal(extracted.count, 2);
  assert.deepEqual(
    extracted.entries.map((e) => ({ classname: e.classname, text: e.originalText })),
    [
      { classname: "point_worldtext", text: "Armory Entrance" },
      { classname: "env_hudhint", text: "Press E to start climb" },
    ],
  );

  const applied = applyVmfEntityTranslations(sampleVmf, {
    "Armory Entrance": "武器库入口",
    "Press E to start climb": "按 E 开始攀岩",
  });
  assert.equal(applied.replacedCount, 2);
  assert.equal(applied.skippedCount, 0);
  assert.match(applied.vmfText, /"classname" "point_worldtext"[\s\S]*?"message" "武器库入口"/);
  assert.match(applied.vmfText, /"classname" "env_hudhint"[\s\S]*?"message" "按 E 开始攀岩"/);
});

test("U2.2: analyzeOriginalSignStyle detects transparent_decal, warm gold glow, serif category, and exact contentRect", () => {
  const w = 512, h = 256;
  const rgba = Buffer.alloc(w * h * 4, 0);

  // Paint 4 thin-stem serif-like vertical bars inside [80..432, 64..192]
  // with a dark crimson core (#781414 -> #4A0A0A) and warm gold semi-transparent outer glow (#E6C068)
  const setPx = (x, y, r, g, b, a) => {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    const o = (y * w + x) * 4;
    if (a > rgba[o + 3]) {
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
    }
  };

  const bars = [
    [96, 110], [180, 194], [264, 278], [348, 362], [412, 426],
  ];
  // Outer warm gold glow halo (semi-transparent alpha 110..155)
  for (const [bx0, bx1] of bars) {
    for (let y = 64; y <= 192; y++) {
      for (let x = bx0 - 6; x <= bx1 + 6; x++) {
        const dist = x < bx0 ? bx0 - x : (x > bx1 ? x - bx1 : 0);
        if (dist > 0) {
          const a = dist <= 3 ? 150 : 95;
          setPx(x, y, 230, 192, 104, a);
        }
      }
    }
  }
  // Dark crimson core (opaque alpha 255)
  for (const [bx0, bx1] of bars) {
    for (let y = 70; y <= 186; y++) {
      const t = (y - 70) / (186 - 70);
      const r = Math.round(124 - t * 44);
      const g = Math.round(22 - t * 10);
      const b = Math.round(22 - t * 10);
      for (let x = bx0; x <= bx1; x++) {
        setPx(x, y, r, g, b, 255);
      }
    }
  }

  const profile = analyzeOriginalSignStyle(rgba, w, h);
  assert.equal(profile.mode, "transparent_decal");
  assert.equal(profile.outlineIsGlow, true);
  assert.equal(profile.hasOutlineOrGlow, true);
  assert.equal(profile.fontCategory, "serif");
  assert.ok(profile.contentRect.x >= 84 && profile.contentRect.x <= 96, `unexpected contentRect.x=${profile.contentRect.x}`);
  assert.ok(profile.contentRect.y >= 60 && profile.contentRect.y <= 68, `unexpected contentRect.y=${profile.contentRect.y}`);
  assert.ok(profile.contentRect.x + profile.contentRect.w >= 426 && profile.contentRect.x + profile.contentRect.w <= 438);
  assert.ok(profile.contentRect.y + profile.contentRect.h >= 188 && profile.contentRect.y + profile.contentRect.h <= 198);
});

test("U2.3: inpaintSignBackgroundRgba erases narrow black strokes on two-tone wood planks (<8 diff) and detects 1px bevel shadow", () => {
  const w = 128, h = 64;
  const origWood = Buffer.alloc(w * h * 4);
  // Two-tone horizontal oak plank bands (8px tall each)
  for (let y = 0; y < h; y++) {
    const band = (y >> 3) & 1;
    const r = band === 0 ? 168 : 152;
    const g = band === 0 ? 136 : 120;
    const b = band === 0 ? 84 : 72;
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      origWood[o] = r; origWood[o + 1] = g; origWood[o + 2] = b; origWood[o + 3] = 255;
    }
  }

  const withGlyphs = Buffer.from(origWood);
  const glyphCoords = [];
  // Draw narrow 3px black vertical/horizontal letter strokes + 1px light beige bevel shadow underneath
  const drawStroke = (x0, y0, x1, y1) => {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const o = (y * w + x) * 4;
        withGlyphs[o] = 18; withGlyphs[o + 1] = 14; withGlyphs[o + 2] = 10; withGlyphs[o + 3] = 255;
        glyphCoords.push([x, y]);
      }
    }
    // 1px light bevel shadow directly below the stroke
    for (let x = x0; x <= x1; x++) {
      const sy = y1 + 1;
      if (sy < h) {
        const o = (sy * w + x) * 4;
        withGlyphs[o] = 224; withGlyphs[o + 1] = 198; withGlyphs[o + 2] = 150; withGlyphs[o + 3] = 255;
      }
    }
  };
  drawStroke(24, 18, 26, 44);
  drawStroke(24, 18, 38, 20);
  drawStroke(50, 18, 52, 44);
  drawStroke(50, 30, 64, 32);
  drawStroke(78, 18, 80, 44);
  drawStroke(96, 18, 98, 44);

  const profile = analyzeOriginalSignStyle(withGlyphs, w, h);
  assert.equal(profile.mode, "opaque_inpaint");
  assert.equal(profile.isPixelArt, true);
  assert.equal(profile.hasBevelShadow, true);

  const { rgba: inpainted, inpaintedPixels } = inpaintSignBackgroundRgba(withGlyphs, w, h);
  assert.ok(inpaintedPixels >= glyphCoords.length);

  let maxDiff = 0;
  let sumDiff = 0;
  for (const [x, y] of glyphCoords) {
    const o = (y * w + x) * 4;
    const diff = Math.hypot(
      inpainted[o] - origWood[o],
      inpainted[o + 1] - origWood[o + 1],
      inpainted[o + 2] - origWood[o + 2],
    );
    if (diff > maxDiff) maxDiff = diff;
    sumDiff += diff;
  }
  const avgDiff = sumDiff / glyphCoords.length;
  assert.ok(avgDiff < 8, `expected erased region color diff < 8, got avg=${avgDiff.toFixed(2)}, max=${maxDiff.toFixed(2)}`);
});

test("U2.4: discoverSignVtfCandidates excludes _n.vtf, $bumpmap, and large tiled wall panels while keeping overlay signs", () => {
  const dir = mkdtempSync(join(tmpdir(), "u2-discover-"));
  try {
    const matDir = join(dir, "materials", "custom");
    mkdirSync(matDir, { recursive: true });
    const dummyRgba = Buffer.alloc(16 * 16 * 4, 200);
    const dummyVtf = buildVtf74FromRgba(dummyRgba, 16, 16, { generateMipmaps: false });

    // Verify decodeVtfTopMip (core/assets.mjs) decodes VTF 7.4 cleanly as well
    const decoded = decodeVtfTopMip(dummyVtf);
    assert.equal(decoded.width, 16);
    assert.equal(decoded.height, 16);
    assert.equal(decoded.minor, 4);

    // 1) Genuine sign VTF
    writeFileSync(join(matDir, "deathrun_sign.vtf"), dummyVtf);
    // 2) Normal map with _n.vtf suffix
    writeFileSync(join(matDir, "deathrun_sign_n.vtf"), dummyVtf);
    // 3) Bump map referenced by $bumpmap (even without _n suffix)
    writeFileSync(join(matDir, "panel_relief.vtf"), dummyVtf);
    writeFileSync(
      join(matDir, "deathrun_sign.vmt"),
      '"LightmappedGeneric"\n{\n  "$basetexture" "custom/deathrun_sign"\n  "$bumpmap" "custom/panel_relief"\n}\n',
    );
    // 4) Large tiled structural wall panel ("dark_wood_board") used on >=12 brush faces across >=8 large solids
    writeFileSync(join(matDir, "dark_wood_board.vtf"), dummyVtf);
    // 5) Non-English overlay sign ("01.vtf") referenced by info_overlay
    writeFileSync(join(matDir, "01.vtf"), dummyVtf);

    const wallSolids = Array.from({ length: 12 }, (_, idx) => [
      "solid",
      "{",
      `\t"id" "${100 + idx}"`,
      "\tside",
      "\t{",
      '\t\t"plane" "(0 0 0) (512 0 0) (512 512 0)"',
      '\t\t"material" "custom/dark_wood_board"',
      "\t}",
      "}",
    ].join("\n")).join("\n");

    const vmfText = [
      "world",
      "{",
      wallSolids,
      "}",
      "entity",
      "{",
      '\t"id" "500"',
      '\t"classname" "info_overlay"',
      '\t"material" "custom/01"',
      '\t"StartU" "0"',
      '\t"EndU" "1"',
      '\t"StartV" "0"',
      '\t"EndV" "1"',
      "}",
    ].join("\n");

    const found = discoverSignVtfCandidates(dir, { vmfText });
    const rels = found.candidates.map((c) => c.relPath);
    assert.ok(rels.includes("materials/custom/deathrun_sign.vtf"), "genuine sign should be kept");
    assert.ok(rels.includes("materials/custom/01.vtf"), "info_overlay non-English sign should be discovered");
    assert.ok(!rels.includes("materials/custom/deathrun_sign_n.vtf"), "_n.vtf normal map must be excluded");
    assert.ok(!rels.includes("materials/custom/panel_relief.vtf"), "$bumpmap VTF must be excluded");
    assert.ok(!rels.includes("materials/custom/dark_wood_board.vtf"), "heavily tiled structural wall board must be excluded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2.5: preview-map-signs strict word-boundary glossary matching avoids substring false hits", () => {
  const glossary = {
    terms: {
      race: "赛跑",
      hard: "困难",
      deathrun: "死跑",
    },
    patterns: [],
  };
  assert.equal(lookupTerm("AJ Tracey", glossary), "AJ Tracey");
  assert.equal(lookupTerm("HardDrive", glossary), "HardDrive");
  assert.equal(suggestTranslation("Now Playing: AJ Tracey - Butterflies", glossary).matchedTerm, null);
  assert.equal(suggestTranslation("Hardcore Mode", glossary).matchedTerm, null);
  assert.equal(suggestTranslation("Deathrun Race", glossary).matchedTerm, "deathrun");
});
