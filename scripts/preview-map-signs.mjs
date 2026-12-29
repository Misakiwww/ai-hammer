#!/usr/bin/env node
/**
 * W5: Pre-pack map sign & entity text localization preview generator.
 * NEVER modifies or packs the BSP — produces a side-by-side preview manifest,
 * decoded original-sign thumbnails, a 4-column candidates contact sheet,
 * and a Markdown review sheet for human/visual approval first.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  analyzeOriginalSignStyle,
  discoverSignVtfCandidates,
  extractVmfEntityTexts,
} from "../src/source-map-localization.mjs";
import { decodeVtfTopMip } from "../src/core/assets.mjs";
import { extractBspPakfile } from "../src/source-bsp-decompile.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, "..", "..", "..");

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--map" && argv[i + 1]) args.map = argv[++i];
    else if (argv[i] === "--map-dir" && argv[i + 1]) args.mapDir = argv[++i];
    else if (argv[i] === "--glossary" && argv[i + 1]) args.glossary = argv[++i];
  }
  return args;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasWholeWordTerm(text, term) {
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(term)}([^a-z0-9]|$)`, "i");
  return re.test(text);
}

export function lookupTerm(raw, glossary) {
  const trimmed = String(raw || "").trim();
  const lower = trimmed.toLowerCase();
  if (glossary.terms[lower]) return glossary.terms[lower];
  const keys = Object.keys(glossary.terms).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    if (k.length >= 3 && hasWholeWordTerm(trimmed, k)) return glossary.terms[k];
  }
  return trimmed;
}

export function suggestTranslation(rawText, glossary) {
  const trimmed = String(rawText || "").trim();
  const lower = trimmed.toLowerCase();
  if (glossary.terms[lower]) {
    return { suggested: glossary.terms[lower], matchedTerm: lower, needsHumanPolish: false };
  }
  // 1. Pattern rules (countdowns, bomb timers, minigame announcements)
  for (const pat of glossary.patterns || []) {
    const re = new RegExp(pat.regex, "i");
    const m = trimmed.match(re);
    if (m) {
      let out = pat.replace.replace(/\$(\d+)/g, (_, idx) => m[Number(idx)] ?? "");
      out = out.replace(/\{term:([^}]+)\}/g, (_, inner) => lookupTerm(inner, glossary));
      return { suggested: out.trim(), matchedTerm: `pattern:${pat.regex}`, needsHumanPolish: false };
    }
  }
  // 2. Longest whole-word phrase match (strict word boundaries prevent "AJ Tracey" -> "race")
  const keys = Object.keys(glossary.terms).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    if (k.length >= 3 && hasWholeWordTerm(trimmed, k)) {
      return { suggested: `${glossary.terms[k]}（原文：${trimmed}）`, matchedTerm: k, needsHumanPolish: true };
    }
  }
  return { suggested: `（待人工确认：${trimmed}）`, matchedTerm: null, needsHumanPolish: true };
}

function renderCandidateThumbnailsAndSheet(outDir, jobs, contactSheetPath) {
  if (!jobs.length) return;
  const jobsPath = path.join(outDir, "_tmp_preview_jobs.json");
  const psPath = path.join(outDir, "_tmp_preview_render.ps1");
  fs.writeFileSync(jobsPath, JSON.stringify({ jobs, contactSheetPath }, null, 2), "utf8");

  const psScript = [
    'Add-Type -AssemblyName System.Drawing',
    `$cfg = Get-Content -LiteralPath '${jobsPath.replace(/'/g, "''")}' -Raw -Encoding UTF8 | ConvertFrom-Json`,
    '$jobs = @($cfg.jobs)',
    'function Draw-Checkerboard([System.Drawing.Graphics]$g, [int]$x, [int]$y, [int]$w, [int]$h, [int]$cell) {',
    '  $b1 = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 198, 198, 198))',
    '  $b2 = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 152, 152, 152))',
    '  for ($cy = 0; $cy -lt $h; $cy += $cell) {',
    '    $row = [int]($cy / $cell)',
    '    for ($cx = 0; $cx -lt $w; $cx += $cell) {',
    '      $col = [int]($cx / $cell)',
    '      $br = if ((($row + $col) % 2) -eq 0) { $b1 } else { $b2 }',
    '      $cw = [Math]::Min($cell, $w - $cx)',
    '      $ch = [Math]::Min($cell, $h - $cy)',
    '      $g.FillRectangle($br, $x + $cx, $y + $cy, $cw, $ch)',
    '    }',
    '  }',
    '  $b1.Dispose(); $b2.Dispose()',
    '}',
    'function Load-RgbaBitmap([string]$rgbaPath, [int]$w, [int]$h) {',
    '  $raw = [System.IO.File]::ReadAllBytes($rgbaPath)',
    '  for ($i = 0; $i -lt $raw.Length; $i += 4) { $t = $raw[$i]; $raw[$i] = $raw[$i+2]; $raw[$i+2] = $t }',
    '  $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)',
    '  $rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)',
    '  $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::WriteOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)',
    '  [System.Runtime.InteropServices.Marshal]::Copy($raw, 0, $data.Scan0, $raw.Length)',
    '  $bmp.UnlockBits($data)',
    '  return $bmp',
    '}',
    '$thumbs = New-Object System.Collections.ArrayList',
    'foreach ($j in $jobs) {',
    '  $w = [int]$j.width; $h = [int]$j.height',
    '  $src = Load-RgbaBitmap ([string]$j.rgbaPath) $w $h',
    '  $tw = [Math]::Max(256, [Math]::Min(512, $w))',
    '  $scale = [Math]::Min([double]$tw / $w, 256.0 / $h)',
    '  if ($w -le 256 -and $h -le 128) { $scale = [Math]::Max(2.0, [Math]::Floor([Math]::Min(320.0 / $w, 160.0 / $h))) }',
    '  $outW = [Math]::Max(64, [int][Math]::Round($w * $scale))',
    '  $outH = [Math]::Max(48, [int][Math]::Round($h * $scale))',
    '  $thumb = New-Object System.Drawing.Bitmap($outW, $outH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)',
    '  $g = [System.Drawing.Graphics]::FromImage($thumb)',
    '  Draw-Checkerboard $g 0 0 $outW $outH 12',
    '  $g.InterpolationMode = if ($j.isPixelArt) { [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor } else { [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic }',
    '  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half',
    '  $g.DrawImage($src, 0, 0, $outW, $outH)',
    '  $g.Dispose(); $src.Dispose()',
    '  $thumb.Save([string]$j.pngOut, [System.Drawing.Imaging.ImageFormat]::Png)',
    '  [void]$thumbs.Add(@{ job = $j; bmp = $thumb })',
    '}',
    '# Build 4-column candidates contact sheet',
    '$cols = 4',
    '$rows = [int][Math]::Ceiling($thumbs.Count / [double]$cols)',
    '$cellW = 340; $cellH = 220; $pad = 14; $hdrH = 44',
    '$sheetW = $cols * $cellW + ($cols + 1) * $pad',
    '$sheetH = $rows * $cellH + ($rows + 1) * $pad',
    '$sheet = New-Object System.Drawing.Bitmap($sheetW, $sheetH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)',
    '$sg = [System.Drawing.Graphics]::FromImage($sheet)',
    '$sg.Clear([System.Drawing.Color]::FromArgb(255, 28, 32, 38))',
    '$sg.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit',
    '$cardBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 42, 47, 56))',
    '$borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 84, 92, 108), 1)',
    '$txtBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 240, 244, 248))',
    '$subBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 178, 192, 210))',
    '$fTitle = New-Object System.Drawing.Font("Microsoft YaHei", 9.0, [System.Drawing.FontStyle]::Bold)',
    '$fSub = New-Object System.Drawing.Font("Consolas", 8.0, [System.Drawing.FontStyle]::Regular)',
    'for ($idx = 0; $idx -lt $thumbs.Count; $idx++) {',
    '  $item = $thumbs[$idx]',
    '  $j = $item.job; $tb = $item.bmp',
    '  $c = $idx % $cols; $r = [int][Math]::Floor($idx / $cols)',
    '  $x = $pad + $c * ($cellW + $pad)',
    '  $y = $pad + $r * ($cellH + $pad)',
    '  $sg.FillRectangle($cardBg, $x, $y, $cellW, $cellH)',
    '  $sg.DrawRectangle($borderPen, $x, $y, $cellW, $cellH)',
    '  $imgAreaW = $cellW - 16; $imgAreaH = $cellH - $hdrH - 12',
    '  $sc = [Math]::Min($imgAreaW / [double]$tb.Width, $imgAreaH / [double]$tb.Height)',
    '  $dw = [Math]::Max(8, [int][Math]::Round($tb.Width * $sc))',
    '  $dh = [Math]::Max(8, [int][Math]::Round($tb.Height * $sc))',
    '  $dx = $x + 8 + [int][Math]::Floor(($imgAreaW - $dw) / 2.0)',
    '  $dy = $y + 8 + [int][Math]::Floor(($imgAreaH - $dh) / 2.0)',
    '  $sg.InterpolationMode = if ($j.isPixelArt) { [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor } else { [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic }',
    '  $sg.DrawImage($tb, $dx, $dy, $dw, $dh)',
    '  $sg.DrawString("$($j.id) | $($j.name) ($($j.width)x$($j.height))", $fTitle, $txtBrush, ($x + 8), ($y + $cellH - $hdrH + 4))',
    '  $sg.DrawString([string]$j.styleTag, $fSub, $subBrush, ($x + 8), ($y + $cellH - $hdrH + 22))',
    '  $tb.Dispose()',
    '}',
    '$sheet.Save([string]$cfg.contactSheetPath, [System.Drawing.Imaging.ImageFormat]::Png)',
    '$fTitle.Dispose(); $fSub.Dispose(); $cardBg.Dispose(); $borderPen.Dispose(); $txtBrush.Dispose(); $subBrush.Dispose()',
    '$sg.Dispose(); $sheet.Dispose()',
  ].join("\n");

  fs.writeFileSync(psPath, "\uFEFF" + psScript, "utf8");
  try {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psPath], {
      encoding: "utf8",
      timeout: 120_000,
    });
    if (r.status !== 0) {
      throw new Error(`Preview thumbnail render failed (exit ${r.status}): ${r.stderr || r.stdout}`);
    }
  } finally {
    if (fs.existsSync(jobsPath)) fs.unlinkSync(jobsPath);
    if (fs.existsSync(psPath)) fs.unlinkSync(psPath);
    for (const j of jobs) {
      if (j.rgbaPath && fs.existsSync(j.rgbaPath)) fs.unlinkSync(j.rgbaPath);
    }
  }
}

function main() {
  const { map, mapDir: mapDirArg, glossary: glossaryArg } = parseArgs(process.argv);
  if (!map) {
    console.error("Usage: node preview-map-signs.mjs --map <mapName> [--map-dir <dir>] [--glossary <path>]");
    process.exit(1);
  }
  const glossaryPath = glossaryArg ? path.resolve(glossaryArg) : null;
  const glossary = glossaryPath && fs.existsSync(glossaryPath)
    ? JSON.parse(fs.readFileSync(glossaryPath, "utf8"))
    : { terms: {}, exactPhrases: {}, bannedTranslationese: [] };
  const mapDir = mapDirArg
    ? path.resolve(mapDirArg)
    : path.join(process.env.AI_HAMMER_PORTED_ROOT || path.join(WORKSPACE_ROOT, "Ported-Maps"), map);
  const vmfPath = fs.existsSync(path.join(mapDir, `${map}.vmf`))
    ? path.join(mapDir, `${map}.vmf`)
    : path.join(mapDir, `${map}.decompiled.vmf`);
  const assetsDir = path.join(mapDir, "assets");
  const origBakDir = path.join(mapDir, "_orig_signs_bak");
  const outDir = path.join(mapDir, "sign_preview");
  fs.mkdirSync(outDir, { recursive: true });

  const vmfText = fs.existsSync(vmfPath) ? fs.readFileSync(vmfPath, "utf8") : "";
  const extractedRes = vmfText ? extractVmfEntityTexts(vmfText) : { entries: [] };
  const entityTexts = Array.isArray(extractedRes) ? extractedRes : (extractedRes.entries || []);
  const signRes = fs.existsSync(assetsDir)
    ? discoverSignVtfCandidates(assetsDir, { vmfText })
    : { candidates: [] };
  const signVtfs = Array.isArray(signRes) ? signRes : (signRes.candidates || []);

  // Hydrate missing original backups from source CS:GO BSP pakfile if present so preview
  // always inspects untouched original signs rather than previously localized assets.
  const sourceBspPath = path.join(WORKSPACE_ROOT, "Map-Conversion", "csgo-map-to-css", "maps", `${map}.bsp`);
  const sourceBspMarker = path.join(origBakDir, ".hydrated_from_source_bsp");
  if (signVtfs.length > 0 && fs.existsSync(sourceBspPath)) {
    const allRels = signVtfs.map((v) => (typeof v === "string" ? v : v.relPath || v.path || String(v)).toLowerCase());
    let hydratedPaths = new Set();
    if (fs.existsSync(sourceBspMarker)) {
      try {
        const m = JSON.parse(fs.readFileSync(sourceBspMarker, "utf8"));
        if (Array.isArray(m.extractedPaths)) hydratedPaths = new Set(m.extractedPaths);
      } catch {}
    }
    const pathsToExtract = allRels.filter((rel) => !hydratedPaths.has(rel) || !fs.existsSync(path.join(origBakDir, rel)));
    if (pathsToExtract.length > 0) {
      fs.mkdirSync(origBakDir, { recursive: true });
      const res = extractBspPakfile(fs.readFileSync(sourceBspPath), origBakDir, { onlyPaths: pathsToExtract });
      for (const e of res.entries || []) hydratedPaths.add(e.path);
      fs.writeFileSync(sourceBspMarker, JSON.stringify({
        sourceBspPath,
        hydratedAt: new Date().toISOString(),
        writtenCount: res.writtenCount,
        extractedPaths: [...hydratedPaths].sort(),
      }, null, 2), "utf8");
    }
  }

  const textItems = entityTexts.map((item, idx) => {
    const orig = item.originalText || item.text || item.value || "";
    const sug = suggestTranslation(orig, glossary);
    return {
      id: `TXT_${idx + 1}`,
      entityId: item.entityId || item.id || "",
      classname: item.classname || "",
      key: item.output || item.key || "message",
      original: orig,
      suggested: sug.suggested,
      matchedTerm: sug.matchedTerm,
      needsHumanPolish: sug.needsHumanPolish,
      approval: "PENDING_HUMAN_APPROVAL",
    };
  });

  const renderJobs = [];
  const vtfItems = signVtfs.map((v, idx) => {
    const id = `SIGN_${idx + 1}`;
    const rel = typeof v === "string" ? v : v.relPath || v.path || String(v);
    const rawName = path.basename(rel, ".vtf");
    const safeName = rawName.replace(/[^a-z0-9_-]/gi, "_");
    const base = rawName.replace(/[_-]+/g, " ");
    const sug = suggestTranslation(base, glossary);

    const bakPath = path.join(origBakDir, rel);
    const srcVtfPath = fs.existsSync(bakPath) ? bakPath : (v.absPath || path.join(assetsDir, rel));
    let styleProfile = null;
    let thumbnailPng = null;
    let decodeError = null;
    try {
      if (fs.existsSync(srcVtfPath)) {
        const decoded = decodeVtfTopMip(fs.readFileSync(srcVtfPath), { allowAnimatedFirstFrame: true });
        styleProfile = analyzeOriginalSignStyle(decoded.rgba, decoded.width, decoded.height);
        const rgbaPath = path.join(outDir, `_tmp_${id}_${safeName}.rgba`);
        const pngOut = path.join(outDir, `orig_${id}_${safeName}.png`);
        fs.writeFileSync(rgbaPath, decoded.rgba);
        const styleTag = [
          styleProfile.mode,
          styleProfile.fontCategory,
          styleProfile.outlineIsGlow ? `glow:${styleProfile.outlineHex}` : (styleProfile.hasBevelShadow ? `bevel:${styleProfile.bevelHex}` : `fill:${styleProfile.fillHex}`),
        ].join(" | ");
        renderJobs.push({
          id,
          name: rawName,
          width: decoded.width,
          height: decoded.height,
          isPixelArt: Boolean(styleProfile.isPixelArt),
          styleTag,
          rgbaPath,
          pngOut,
        });
        thumbnailPng = path.basename(pngOut);
      }
    } catch (err) {
      decodeError = err?.message || String(err);
    }

    return {
      id,
      vtfPath: rel,
      width: v.width ?? styleProfile?.width ?? null,
      height: v.height ?? styleProfile?.height ?? null,
      usedByOverlay: Boolean(v.usedByOverlay),
      inferredLabel: base,
      suggested: sug.suggested,
      matchedTerm: sug.matchedTerm,
      needsHumanPolish: sug.needsHumanPolish,
      styleProfile,
      thumbnailPng,
      ...(decodeError ? { decodeError } : {}),
      approval: "PENDING_HUMAN_APPROVAL",
    };
  });

  const contactSheetPath = path.join(outDir, "candidates_contact_sheet.png");
  if (renderJobs.length > 0) {
    renderCandidateThumbnailsAndSheet(outDir, renderJobs, contactSheetPath);
  }

  const manifest = {
    schema: "ai-hammer-sign-preview-v2",
    map,
    generatedAt: new Date().toISOString(),
    glossaryPath: GLOSSARY_PATH,
    bspModified: false,
    approvalStatus: "PENDING_HUMAN_APPROVAL",
    contactSheet: renderJobs.length > 0 ? contactSheetPath : null,
    counts: { entityTexts: textItems.length, signVtfs: vtfItems.length, decodedThumbnails: renderJobs.length },
    entityTexts: textItems,
    signVtfs: vtfItems,
  };

  const manifestPath = path.join(outDir, "sign_review_manifest.json");
  const mdPath = path.join(outDir, "sign_review.md");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  const lines = [
    `# ${map} 标牌与文本汉化打包前预审表`,
    "",
    `- 状态：**待人工审核（未修改 BSP）**`,
    `- 词库基准：${glossaryPath ? `\`${glossaryPath}\`` : "（未指定外部词库，采用通用提取模式）"}`,
    `- 实体文本数：${textItems.length} ｜ 标牌贴图候选数：${vtfItems.length} ｜ 已解码原图缩略图：${renderJobs.length}`,
    ...(renderJobs.length > 0 ? [`- 候选原图总览拼图：\`sign_preview/candidates_contact_sheet.png\``] : []),
    "",
    "## 一、地图实体文本（game_text / point_worldtext / env_hudhint 等）",
    "",
    "| 编号 | 实体类 | 原文 | 拟用中文 | 状态 |",
    "|---|---|---|---|---|",
    ...(textItems.length
      ? textItems.map((t) => `| ${t.id} | \`${t.classname}\` | ${t.original.replace(/\|/g, "\\|")} | ${t.suggested.replace(/\|/g, "\\|")} | 待确认 |`)
      : ["| - | - | （无英文实体文本） | - | - |"]),
    "",
    "## 二、标牌贴图候选（VTF）",
    "",
    "| 编号 | VTF 路径 | 尺寸 | 风格档案 | 推测原标牌 | 拟用中文 | 状态 |",
    "|---|---|---|---|---|---|---|",
    ...(vtfItems.length
      ? vtfItems.map((v) => {
          const dim = v.width && v.height ? `${v.width}x${v.height}` : "-";
          const prof = v.styleProfile
            ? `${v.styleProfile.mode}/${v.styleProfile.fontCategory}${v.styleProfile.outlineIsGlow ? "/glow" : ""}${v.styleProfile.hasBevelShadow ? "/bevel" : ""}`
            : (v.decodeError ? `decode_err` : "-");
          return `| ${v.id} | \`${v.vtfPath}\` | ${dim} | \`${prof}\` | ${v.inferredLabel} | ${v.suggested.replace(/\|/g, "\\|")} | 待确认 |`;
        })
      : ["| - | - | - | - | （未发现标牌 VTF 候选） | - | - |"]),
    "",
  ];
  fs.writeFileSync(mdPath, lines.join("\n"), "utf8");
  console.log("SIGN_PREVIEW_WRITTEN:", manifestPath);
  console.log("SIGN_REVIEW_MD:", mdPath);
  if (renderJobs.length > 0) console.log("CONTACT_SHEET:", contactSheetPath);
  console.log("COUNTS:", manifest.counts);
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  main();
}
