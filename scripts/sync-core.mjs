#!/usr/bin/env node
/**
 * Sync canonical `core/` modules to every platform surface (Zero-Dependency).
 *
 * Single Source of Truth:
 *   - core/builder-core.js (+ core/builder-core.d.ts)
 *   - core/live-engine.js
 *
 * Sync targets:
 *   - herdr-mods/agenticworkflow-builder/builder-core.js
 *   - herdr-mods/agenticworkflow-canvas/live-engine.js
 *   - paseo-plugin/shared/builder-core.js (+ .d.ts)
 *   - index.html (inline `// === BEGIN CORE: builder-core.js ===` block)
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

function buildBrowserCoreBundle(esmSource) {
  const exportNames = [];
  const stripped = esmSource
    .replace(/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gm, (_m, name) => {
      exportNames.push(name);
      return `function ${name}`;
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
    "    // === BEGIN CORE: builder-core.js ===",
    "    // AUTO-GENERATED FROM core/builder-core.js — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.",
    "    const AWF_BUILDER_CORE = (() => {",
    indented,
    `      return { ${exportNames.join(", ")} };`,
    "    })();",
    "    // === END CORE: builder-core.js ===",
  ].join("\n");
}

export function syncCore({ checkOnly = false, quiet = false } = {}) {
  const builderCoreSrc = fs.readFileSync(path.join(ROOT, "core/builder-core.js"), "utf8");
  const builderCoreDts = fs.readFileSync(path.join(ROOT, "core/builder-core.d.ts"), "utf8");
  const liveEngineSrc = fs.readFileSync(path.join(ROOT, "core/live-engine.js"), "utf8");

  const fileTargets = [
    {
      rel: "herdr-mods/agenticworkflow-builder/builder-core.js",
      content: GENERATED_BANNER + builderCoreSrc,
    },
    {
      rel: "herdr-mods/agenticworkflow-canvas/live-engine.js",
      content: GENERATED_BANNER + liveEngineSrc,
    },
    {
      rel: "paseo-plugin/shared/builder-core.js",
      content: GENERATED_BANNER + builderCoreSrc,
    },
    {
      rel: "paseo-plugin/shared/builder-core.d.ts",
      content:
        GENERATED_BANNER +
        builderCoreDts.replace("../paseo-plugin/shared/contracts", "./contracts"),
    },
  ];

  const drifted = [];

  for (const t of fileTargets) {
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

  // Inline bundle in index.html if markers are present
  const indexPath = path.join(ROOT, "index.html");
  if (fs.existsSync(indexPath)) {
    const html = fs.readFileSync(indexPath, "utf8");
    const beginTag = "    // === BEGIN CORE: builder-core.js ===";
    const endTag = "    // === END CORE: builder-core.js ===";
    const bIdx = html.indexOf(beginTag);
    const eIdx = html.indexOf(endTag);
    if (bIdx >= 0 && eIdx > bIdx) {
      const expectedBlock = buildBrowserCoreBundle(builderCoreSrc);
      const nextHtml =
        html.slice(0, bIdx) + expectedBlock + html.slice(eIdx + endTag.length);
      if (nextHtml !== html) {
        drifted.push("index.html (builder-core.js)");
        if (!checkOnly) {
          fs.writeFileSync(indexPath, nextHtml, "utf8");
          if (!quiet) console.log("  [SYNC] index.html (builder-core.js)");
        }
      } else if (!quiet && !checkOnly) {
        console.log("  [OK]   index.html (builder-core.js)");
      }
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
