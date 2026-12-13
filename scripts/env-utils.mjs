#!/usr/bin/env node
/**
 * Shared Node.js environment & CLI process helpers (Zero-Dependency)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1 || !metaUrl) return false;
  try {
    return path.resolve(argv1) === path.resolve(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

export function getStandardBinDirs(home = os.homedir()) {
  const extraDirs =
    process.platform === "win32"
      ? [
          path.join(home, ".local", "bin"),
          path.join(home, ".kiro", "bin"),
          path.join(home, ".cargo", "bin"),
        ]
      : [
          path.join(home, ".local/agy/bin"),
          path.join(home, ".local/bin"),
          path.join(home, ".kiro/bin"),
          "/Applications/Kiro.app/Contents/Resources/app/bin",
          "/opt/homebrew/bin",
          "/usr/local/bin",
          path.join(home, ".npm-global/bin"),
          path.join(home, ".volta/bin"),
          path.join(home, ".bun/bin"),
          path.join(home, ".cargo/bin"),
          path.join(home, "Library/pnpm"),
        ];
  const seen = new Set();
  const dirs = [];
  for (const dir of [...(process.env.PATH || "").split(path.delimiter), ...extraDirs]) {
    const clean = String(dir || "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    dirs.push(clean);
  }
  return dirs;
}

export function findBinary(candidates, { envVar = null } = {}) {
  const list = Array.isArray(candidates) ? candidates : [candidates];
  if (envVar && process.env[envVar]) {
    const override = String(process.env[envVar]).trim();
    if (override && fs.existsSync(override)) {
      return { name: list[0] || path.basename(override), path: override };
    }
  }

  const pathDirs = getStandardBinDirs();
  for (const bin of list) {
    if (!bin) continue;
    for (const dir of pathDirs) {
      const full = path.join(dir, bin);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return { name: bin, path: full };
        }
      } catch {
        // ignore
      }
      if (process.platform === "win32") {
        for (const ext of [".exe", ".cmd", ".bat"]) {
          const fullExt = full + ext;
          try {
            if (fs.existsSync(fullExt) && fs.statSync(fullExt).isFile()) {
              return { name: bin, path: fullExt };
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  if (process.platform === "win32") {
    for (const bin of list) {
      if (!bin) continue;
      const res = spawnSync("where", [bin], { encoding: "utf8" });
      if (res.status === 0 && res.stdout.trim()) {
        return { name: bin, path: res.stdout.trim().split(/\r?\n/)[0].trim() };
      }
    }
  } else {
    const shell = process.env.SHELL || "/bin/sh";
    for (const bin of list) {
      if (!bin) continue;
      try {
        const resolved = execFileSync(shell, ["-lc", `command -v ${bin}`], {
          encoding: "utf8",
          timeout: 2000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (resolved && resolved.startsWith("/") && fs.existsSync(resolved)) {
          return { name: bin, path: resolved };
        }
      } catch {
        // ignore
      }
    }
  }

  return null;
}

export function findBinaryPath(name, envVar = null) {
  return findBinary([name], { envVar })?.path || null;
}
