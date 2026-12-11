#!/usr/bin/env node
/**
 * Sync canonical `core/` modules to every platform surface (Zero-Dependency).
 *
 * Single Source of Truth:
 *   - core/builder-core.js (+ core/builder-core.d.ts)
 *   - core/live-engine.js  (+ core/live-engine.d.ts)
 *
 * Sync targets:
 *   - herdr-mods/agenticworkflow-builder/builder-core.js
 *   - herdr-mods/agenticworkflow-canvas/live-engine.js
 *   - paseo-plugin/shared/builder-core.js (+ .d.ts)
 *   - paseo-plugin/shared/live-engine.js  (+ .d.ts)
 *   - index.html (inline `AWF_BUILDER_CORE` and `AWF_LIVE_ENGINE` blocks)
 *
 * Usage:
 *   node scripts/sync-core.mjs          # sync all targets from core/
 *   node scripts/sync-core.mjs --check  # exit 1 if any target drifted from core/
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const GENERATED_BANNER =
  "// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.\n";

function buildBrowserCoreBundle(esmSource, fileName, globalVarName) {
  const exportNames = [];
  const stripped = esmSource
    .replace(/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gm, (m, name) => {
      exportNames.push(name);
      return m.replace(/^export\s+/, "");
    })
    .replace(/^export\s+const\s+([A-Za-z0-9_$]+)/gm, (_m, name) => {
      exportNames.push(name);
      return `const ${name}`;
    });
  const indented = stripped
    .split("\n")
    .map((line) => (line ? `      ${line}` : ""))
    .join("\n");
  return [
    `    // === BEGIN CORE: ${fileName} ===`,
    `    // AUTO-GENERATED FROM core/${fileName} — DO NOT EDIT DIRECTLY. Run \`node scripts/sync-core.mjs\`.`,
    `    const ${globalVarName} = (() => {`,
    indented,
    `      return { ${exportNames.join(", ")} };`,
    "    })();",
    `    // === END CORE: ${fileName} ===`,
  ].join("\n");
}

export function syncCore({ checkOnly = false, quiet = false } = {}) {
  const coreBuilderPath = path.join(ROOT, "core/builder-core.js");
  if (!fs.existsSync(coreBuilderPath)) {
    return { ok: true, drifted: [] };
  }
  const builderCoreSrc = fs.readFileSync(coreBuilderPath, "utf8");
  const builderCoreDts = fs.readFileSync(path.join(ROOT, "core/builder-core.d.ts"), "utf8");
  const liveEngineSrc = fs.readFileSync(path.join(ROOT, "core/live-engine.js"), "utf8");
  const liveEngineDts = fs.readFileSync(path.join(ROOT, "core/live-engine.d.ts"), "utf8");

  const fileTargets = [
    {
      platformDir: "herdr-mods",
      rel: "herdr-mods/agenticworkflow-builder/builder-core.js",
      content: GENERATED_BANNER + builderCoreSrc,
    },
    {
      platformDir: "herdr-mods",
      rel: "herdr-mods/agenticworkflow-canvas/live-engine.js",
      content: GENERATED_BANNER + liveEngineSrc,
    },
    {
      platformDir: "paseo-plugin",
      rel: "paseo-plugin/shared/builder-core.js",
      content: GENERATED_BANNER + builderCoreSrc,
    },
    {
      platformDir: "paseo-plugin",
      rel: "paseo-plugin/shared/builder-core.d.ts",
      content:
        GENERATED_BANNER +
        builderCoreDts.replace("../paseo-plugin/shared/contracts", "./contracts"),
    },
    {
      platformDir: "paseo-plugin",
      rel: "paseo-plugin/shared/live-engine.js",
      content: GENERATED_BANNER + liveEngineSrc,
    },
    {
      platformDir: "paseo-plugin",
      rel: "paseo-plugin/shared/live-engine.d.ts",
      content: GENERATED_BANNER + liveEngineDts,
    },
  ];

  const drifted = [];

  for (const t of fileTargets) {
    // Respect sparse checkouts: skip targets whose platform root directory isn't checked out
    if (!fs.existsSync(path.join(ROOT, t.platformDir))) continue;
    const abs = path.join(ROOT, t.rel);
    const cur = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
    if (cur !== t.content) {
      drifted.push(t.rel);
      if (!checkOnly) {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, t.content, "utf8");
        if (!quiet) console.log(`  [SYNC] ${t.rel}`);
      }
    } else if (!quiet && !checkOnly) {
      console.log(`  [OK]   ${t.rel}`);
    }
  }

  // Inline bundles in index.html where markers are present
  const indexPath = path.join(ROOT, "index.html");
  if (fs.existsSync(indexPath)) {
    let html = fs.readFileSync(indexPath, "utf8");
    let changed = false;
    const inlineSpecs = [
      { fileName: "builder-core.js", globalName: "AWF_BUILDER_CORE", src: builderCoreSrc },
      { fileName: "live-engine.js", globalName: "AWF_LIVE_ENGINE", src: liveEngineSrc },
    ];
    for (const spec of inlineSpecs) {
      const beginTag = `    // === BEGIN CORE: ${spec.fileName} ===`;
      const endTag = `    // === END CORE: ${spec.fileName} ===`;
      const bIdx = html.indexOf(beginTag);
      const eIdx = html.indexOf(endTag);
      if (bIdx >= 0 && eIdx > bIdx) {
        const expectedBlock = buildBrowserCoreBundle(spec.src, spec.fileName, spec.globalName);
        const nextHtml =
          html.slice(0, bIdx) + expectedBlock + html.slice(eIdx + endTag.length);
        if (nextHtml !== html) {
          drifted.push(`index.html (${spec.fileName})`);
          html = nextHtml;
          changed = true;
          if (!checkOnly && !quiet) console.log(`  [SYNC] index.html (${spec.fileName})`);
        } else if (!quiet && !checkOnly) {
          console.log(`  [OK]   index.html (${spec.fileName})`);
        }
      }
    }
    if (changed && !checkOnly) {
      fs.writeFileSync(indexPath, html, "utf8");
    }
  }

  return { ok: drifted.length === 0, drifted };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const checkOnly = process.argv.includes("--check");
  const res = syncCore({ checkOnly, quiet: false });
  if (checkOnly) {
    if (!res.ok) {
      console.error("\n[DRIFT DETECTED] Out-of-sync targets:");
      for (const d of res.drifted) console.error(`  - ${d}`);
      console.error("Run `node scripts/sync-core.mjs` to synchronize all platforms.");
      process.exit(1);
    }
    console.log("All platform core files are 100% in sync with core/.");
  }
}
