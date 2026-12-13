#!/usr/bin/env node
/**
 * Sync canonical `core/` modules to every platform surface (Zero-Dependency).
 *
 * Single Source of Truth:
 *   - spec/{workflow.schema.json,runtime-profiles.json,events.schema.json} -> core/spec-meta.js (+ .d.ts)
 *   - core/yaml-core.js    (+ core/yaml-core.d.ts)
 *   - core/builder-core.js (+ core/builder-core.d.ts)
 *   - core/live-engine.js  (+ core/live-engine.d.ts)
 *
 * Sync targets:
 *   - herdr-mods/agenticworkflow-builder/{spec-meta,yaml-core,builder-core}.js
 *   - herdr-mods/agenticworkflow-canvas/{spec-meta,live-engine}.js
 *   - paseo-plugin/shared/{spec-meta,yaml-core,builder-core,live-engine}.{js,d.ts}
 *   - index.html (inline `AWF_SPEC_META`, `AWF_YAML_CORE`, `AWF_BUILDER_CORE`, `AWF_LIVE_ENGINE` blocks)
 *
 * Usage:
 *   node scripts/sync-core.mjs          # sync all targets from spec/ + core/
 *   node scripts/sync-core.mjs --check  # exit 1 if any target drifted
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

function buildSpecMetaFiles(root) {
  const wfSchemaPath = path.join(root, "spec/workflow.schema.json");
  const rtProfilesPath = path.join(root, "spec/runtime-profiles.json");
  const evSchemaPath = path.join(root, "spec/events.schema.json");
  if (!fs.existsSync(wfSchemaPath) || !fs.existsSync(rtProfilesPath) || !fs.existsSync(evSchemaPath)) {
    return null;
  }

  const wfSchema = JSON.parse(fs.readFileSync(wfSchemaPath, "utf8"));
  const rtProfiles = JSON.parse(fs.readFileSync(rtProfilesPath, "utf8"));
  const evSchema = JSON.parse(fs.readFileSync(evSchemaPath, "utf8"));

  const specVersion = String(
    wfSchema?.properties?.specVersion?.default || wfSchema?.properties?.specVersion?.const || "0.4",
  );
  const specVersionPattern = String(wfSchema?.properties?.specVersion?.pattern || "^\\d+\\.\\d+$");
  const stepIdPattern = String(wfSchema?.$defs?.stepId?.pattern || "^[a-zA-Z0-9][a-zA-Z0-9_-]*$");
  const artifactNamePattern = String(
    wfSchema?.$defs?.outputArtifact?.properties?.name?.pattern ||
      "^[a-zA-Z0-9_{}*][a-zA-Z0-9._\\-{}*]*\\.[a-zA-Z0-9]+$",
  );
  const terminalStates = wfSchema?.$defs?.terminalState?.enum || ["END", "ABORT", "HUMAN_ESCALATION"];
  const standardEfforts = rtProfiles?.standardEfforts || [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ];
  const allowedEfforts = wfSchema?.$defs?.executor?.properties?.effort?.enum || [
    "orchestrator",
    "auto",
    ...standardEfforts,
  ];
  const escalateEfforts = wfSchema?.$defs?.failEdge?.properties?.escalate?.properties?.effort?.enum || [
    "+1",
    ...standardEfforts,
  ];
  const allowedTopKeys = Object.keys(wfSchema?.properties || {});
  const allowedStepKeys = Object.keys(wfSchema?.$defs?.step?.properties || {});
  const allowedTriggerTypes = wfSchema?.$defs?.trigger?.properties?.type?.enum || [
    "manual",
    "after_step",
    "webhook",
    "schedule",
  ];
  const allowedVerTypes = wfSchema?.$defs?.verificationGate?.properties?.type?.enum || [
    "deterministic",
    "judge",
    "human",
  ];
  const allowedModelPolicies = wfSchema?.$defs?.executor?.properties?.modelPolicy?.enum || [
    "fast",
    "balanced",
    "reasoning",
  ];
  const validEventTypes = evSchema?.properties?.type?.enum || [];
  const runtimeProfiles = rtProfiles?.runtimes || {};

  const header =
    "// AUTO-GENERATED FROM spec/*.json BY scripts/sync-core.mjs — DO NOT EDIT DIRECTLY.\n\n";

  const js =
    header +
    `export const SPEC_VERSION = ${JSON.stringify(specVersion)};\n` +
    `export const SPEC_VERSION_PATTERN = new RegExp(${JSON.stringify(specVersionPattern)});\n` +
    `export const STEP_ID_PATTERN = new RegExp(${JSON.stringify(stepIdPattern)});\n` +
    `export const ARTIFACT_NAME_PATTERN = new RegExp(${JSON.stringify(artifactNamePattern)});\n` +
    `export const TERMINAL_STATES = ${JSON.stringify(terminalStates)};\n` +
    `export const STANDARD_EFFORTS = ${JSON.stringify(standardEfforts)};\n` +
    `export const ALLOWED_EFFORTS = ${JSON.stringify(allowedEfforts)};\n` +
    `export const ESCALATE_EFFORTS = ${JSON.stringify(escalateEfforts)};\n` +
    `export const ALLOWED_TOP_KEYS = ${JSON.stringify(allowedTopKeys)};\n` +
    `export const ALLOWED_STEP_KEYS = ${JSON.stringify(allowedStepKeys)};\n` +
    `export const ALLOWED_TRIGGER_TYPES = ${JSON.stringify(allowedTriggerTypes)};\n` +
    `export const ALLOWED_VER_TYPES = ${JSON.stringify(allowedVerTypes)};\n` +
    `export const ALLOWED_MODEL_POLICIES = ${JSON.stringify(allowedModelPolicies)};\n` +
    `export const VALID_EVENT_TYPES = ${JSON.stringify(validEventTypes)};\n` +
    `export const RUNTIME_PROFILES = ${JSON.stringify(runtimeProfiles, null, 2)};\n` +
    `export const RUNTIME_REGISTRY = {\n  standardEfforts: STANDARD_EFFORTS,\n  runtimes: RUNTIME_PROFILES,\n};\n`;

  const dts =
    header +
    `export interface RuntimeInstallSpec {\n` +
    `  strategy: string;\n` +
    `  summary: string;\n` +
    `  workflowPath?: string;\n` +
    `  agentDir?: string;\n` +
    `  entrypointFile?: string;\n` +
    `  commandsDir?: string;\n` +
    `  promptsDir?: string;\n` +
    `  skillDir?: string;\n` +
    `  skillsDir?: string;\n` +
    `  adapterPath?: string;\n` +
    `}\n\n` +
    `export interface RuntimeProfileSpec {\n` +
    `  id: string;\n` +
    `  name: string;\n` +
    `  shortName: string;\n` +
    `  description: string;\n` +
    `  defaultModel: string;\n` +
    `  defaultEffort: string;\n` +
    `  models: string[];\n` +
    `  evergreenAliases?: string[];\n` +
    `  noEffortModels?: string[];\n` +
    `  modelNotes?: Record<string, string>;\n` +
    `  efforts: string[];\n` +
    `  effortNotes: Record<string, string>;\n` +
    `  effortFallbackMap: Record<string, string>;\n` +
    `  modelTierMap: Record<string, string>;\n` +
    `  modelAliasMap: Record<string, string>;\n` +
    `  install: RuntimeInstallSpec;\n` +
    `}\n\n` +
    `export declare const SPEC_VERSION: string;\n` +
    `export declare const SPEC_VERSION_PATTERN: RegExp;\n` +
    `export declare const STEP_ID_PATTERN: RegExp;\n` +
    `export declare const ARTIFACT_NAME_PATTERN: RegExp;\n` +
    `export declare const TERMINAL_STATES: string[];\n` +
    `export declare const STANDARD_EFFORTS: string[];\n` +
    `export declare const ALLOWED_EFFORTS: string[];\n` +
    `export declare const ESCALATE_EFFORTS: string[];\n` +
    `export declare const ALLOWED_TOP_KEYS: string[];\n` +
    `export declare const ALLOWED_STEP_KEYS: string[];\n` +
    `export declare const ALLOWED_TRIGGER_TYPES: string[];\n` +
    `export declare const ALLOWED_VER_TYPES: string[];\n` +
    `export declare const ALLOWED_MODEL_POLICIES: string[];\n` +
    `export declare const VALID_EVENT_TYPES: string[];\n` +
    `export declare const RUNTIME_PROFILES: Record<string, RuntimeProfileSpec>;\n` +
    `export declare const RUNTIME_REGISTRY: {\n  standardEfforts: string[];\n  runtimes: Record<string, RuntimeProfileSpec>;\n};\n`;

  return { specVersion, js, dts };
}

export function syncCore({ checkOnly = false, quiet = false } = {}) {
  const coreBuilderPath = path.join(ROOT, "core/builder-core.js");
  if (!fs.existsSync(coreBuilderPath)) {
    return { ok: true, drifted: [] };
  }

  const drifted = [];
  const generatedMeta = buildSpecMetaFiles(ROOT);
  const specMetaJsPath = path.join(ROOT, "core/spec-meta.js");
  const specMetaDtsPath = path.join(ROOT, "core/spec-meta.d.ts");

  if (generatedMeta) {
    for (const [abs, expected, rel] of [
      [specMetaJsPath, generatedMeta.js, "core/spec-meta.js"],
      [specMetaDtsPath, generatedMeta.dts, "core/spec-meta.d.ts"],
    ]) {
      const cur = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
      if (cur !== expected) {
        drifted.push(rel);
        if (!checkOnly) {
          fs.writeFileSync(abs, expected, "utf8");
          if (!quiet) console.log(`  [GEN]  ${rel}`);
        }
      } else if (!quiet && !checkOnly) {
        console.log(`  [OK]   ${rel}`);
      }
    }

    const curBuilder = fs.readFileSync(coreBuilderPath, "utf8");
    const syncedBuilder = curBuilder.replace(
      /^export const DEFAULT_SPEC_VERSION = .*?;/m,
      `export const DEFAULT_SPEC_VERSION = ${JSON.stringify(generatedMeta.specVersion)};`,
    );
    if (syncedBuilder !== curBuilder) {
      drifted.push("core/builder-core.js (DEFAULT_SPEC_VERSION)");
      if (!checkOnly) {
        fs.writeFileSync(coreBuilderPath, syncedBuilder, "utf8");
        if (!quiet) console.log(`  [SYNC] core/builder-core.js (DEFAULT_SPEC_VERSION)`);
      }
    }
  }

  const specMetaSrc = fs.existsSync(specMetaJsPath) ? fs.readFileSync(specMetaJsPath, "utf8") : null;
  const specMetaDts = fs.existsSync(specMetaDtsPath) ? fs.readFileSync(specMetaDtsPath, "utf8") : null;
  const yamlCorePath = path.join(ROOT, "core/yaml-core.js");
  const yamlCoreDtsPath = path.join(ROOT, "core/yaml-core.d.ts");
  const yamlCoreSrc = fs.existsSync(yamlCorePath) ? fs.readFileSync(yamlCorePath, "utf8") : null;
  const yamlCoreDts = fs.existsSync(yamlCoreDtsPath) ? fs.readFileSync(yamlCoreDtsPath, "utf8") : null;

  const coreFlowPath = path.join(ROOT, "core/flow-layout.js");
  const coreFlowDtsPath = path.join(ROOT, "core/flow-layout.d.ts");
  const flowLayoutSrc = fs.existsSync(coreFlowPath) ? fs.readFileSync(coreFlowPath, "utf8") : null;
  const flowLayoutDts = fs.existsSync(coreFlowDtsPath) ? fs.readFileSync(coreFlowDtsPath, "utf8") : null;

  const coreEnvPath = path.join(ROOT, "core/env-parsers.js");
  const coreEnvDtsPath = path.join(ROOT, "core/env-parsers.d.ts");
  const envParsersSrc = fs.existsSync(coreEnvPath) ? fs.readFileSync(coreEnvPath, "utf8") : null;
  const envParsersDts = fs.existsSync(coreEnvDtsPath) ? fs.readFileSync(coreEnvDtsPath, "utf8") : null;

  const coreHerdrUiPath = path.join(ROOT, "core/herdr-shared-ui.js");
  const herdrSharedUiSrc = fs.existsSync(coreHerdrUiPath) ? fs.readFileSync(coreHerdrUiPath, "utf8") : null;

  const builderCoreSrc = fs.readFileSync(coreBuilderPath, "utf8");
  const builderCoreDts = fs.readFileSync(path.join(ROOT, "core/builder-core.d.ts"), "utf8");
  const liveEngineSrc = fs.readFileSync(path.join(ROOT, "core/live-engine.js"), "utf8");
  const liveEngineDts = fs.readFileSync(path.join(ROOT, "core/live-engine.d.ts"), "utf8");

  const fileTargets = [
    ...(specMetaSrc && specMetaDts
      ? [
          {
            platformDir: "herdr-mods",
            rel: "herdr-mods/agenticworkflow-builder/spec-meta.js",
            content: specMetaSrc,
          },
          {
            platformDir: "herdr-mods",
            rel: "herdr-mods/agenticworkflow-canvas/spec-meta.js",
            content: specMetaSrc,
          },
          {
            platformDir: "paseo-plugin",
            rel: "paseo-plugin/shared/spec-meta.js",
            content: specMetaSrc,
          },
          {
            platformDir: "paseo-plugin",
            rel: "paseo-plugin/shared/spec-meta.d.ts",
            content: specMetaDts,
          },
        ]
      : []),
    ...(yamlCoreSrc && yamlCoreDts
      ? [
          {
            platformDir: "herdr-mods",
            rel: "herdr-mods/agenticworkflow-builder/yaml-core.js",
            content: GENERATED_BANNER + yamlCoreSrc,
          },
          {
            platformDir: "paseo-plugin",
            rel: "paseo-plugin/shared/yaml-core.js",
            content: GENERATED_BANNER + yamlCoreSrc,
          },
          {
            platformDir: "paseo-plugin",
            rel: "paseo-plugin/shared/yaml-core.d.ts",
            content:
              GENERATED_BANNER +
              yamlCoreDts.replace("../paseo-plugin/shared/contracts", "./contracts"),
          },
        ]
      : []),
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
    ...(flowLayoutSrc && flowLayoutDts
      ? [
          {
            platformDir: "herdr-mods",
            rel: "herdr-mods/agenticworkflow-canvas/flow-layout.js",
            content: GENERATED_BANNER + flowLayoutSrc,
          },
          {
            platformDir: "paseo-plugin",
            rel: "paseo-plugin/shared/flow-layout.js",
            content: GENERATED_BANNER + flowLayoutSrc,
          },
          {
            platformDir: "paseo-plugin",
            rel: "paseo-plugin/shared/flow-layout.d.ts",
            content:
              GENERATED_BANNER +
              flowLayoutDts.replace("../paseo-plugin/shared/contracts", "./contracts"),
          },
        ]
      : []),
    ...(envParsersSrc && envParsersDts
      ? [
          {
            platformDir: "paseo-plugin",
            rel: "paseo-plugin/shared/env-parsers.js",
            content: GENERATED_BANNER + envParsersSrc,
          },
          {
            platformDir: "paseo-plugin",
            rel: "paseo-plugin/shared/env-parsers.d.ts",
            content: GENERATED_BANNER + envParsersDts,
          },
        ]
      : []),
    ...(herdrSharedUiSrc
      ? [
          {
            platformDir: "herdr-mods",
            rel: "herdr-mods/agenticworkflow-canvas/shared-ui.js",
            content: GENERATED_BANNER + herdrSharedUiSrc,
          },
          {
            platformDir: "herdr-mods",
            rel: "herdr-mods/agenticworkflow-builder/shared-ui.js",
            content: GENERATED_BANNER + herdrSharedUiSrc,
          },
        ]
      : []),
  ];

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
      ...(specMetaSrc
        ? [{ fileName: "spec-meta.js", globalName: "AWF_SPEC_META", src: specMetaSrc }]
        : []),
      ...(yamlCoreSrc
        ? [{ fileName: "yaml-core.js", globalName: "AWF_YAML_CORE", src: yamlCoreSrc }]
        : []),
      ...(flowLayoutSrc
        ? [{ fileName: "flow-layout.js", globalName: "AWF_FLOW_LAYOUT", src: flowLayoutSrc }]
        : []),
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
