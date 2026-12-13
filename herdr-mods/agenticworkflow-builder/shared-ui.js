// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
/**
 * AgenticWorkflow Herdr GPUI Shared UI Theme Palette & Status Helpers (Pure ESM, Zero Imports).
 *
 * Maps live Herdr theme() tokens (`background`, `foreground`, `chrome`, `raised`,
 * `popover`, `input`, `hover`, `selected`, `border`, `muted`, `dim`, `accent`,
 * `idle`, `working`, `blocked`, `ansi1`..`ansi6`) with accessible fallbacks.
 * Uses #00000000 for clear backgrounds (never string color keywords incompatible with GPUI).
 */

export function getHerdrPalette(t = {}) {
  const safe = t && typeof t === "object" ? t : {};
  const bg = safe.background || "#0c0d10";
  const surface = safe.raised || safe.surface || "#16181d";
  const surfaceAlt = safe.popover || safe.chrome || "#1d2027";
  const surfaceDeep = safe.chrome || safe.background || "#0f1116";
  const surfaceBar = safe.chrome || "#121418";
  const inputBg = safe.input || "#111318";
  const hoverBg = safe.hover || "#242832";
  const selectedBg = safe.selected || "#2c313d";
  const border = safe.border || "#2d323e";
  const borderStrong = safe.muted || "#475569";
  const fg = safe.foreground || "#f3f4f6";
  const fgMuted = safe.dim || "#848c99";
  const fgSubtle = safe.muted || safe.dim || "#64748b";
  const fgSecondary = "#cbd5e1";

  const accent = safe.accent || "#3b82f6";
  const working = safe.working || safe.ansi4 || "#60a5fa";
  const success = safe.idle || safe.ansi2 || "#34d399";
  const warning = safe.blocked || safe.ansi3 || "#f59e0b";
  const warningBright = "#fbbf24";
  const danger = safe.ansi1 || "#f87171";
  const skip = safe.ansi6 || "#38bdf8";

  return {
    bg,
    surface,
    surfaceAlt,
    surfaceDeep,
    surfaceBar,
    inputBg,
    hoverBg,
    selectedBg,
    border,
    borderStrong,
    divider: border,
    fg,
    fgMuted,
    fgSubtle,
    fgSecondary,

    accent,
    working,
    accentBg: "#3b82f62e",
    accentBgStrong: "#1d4ed833",
    accentText: "#93c5fd",

    success,
    successSolid: "#10b981",
    successDarkText: "#052e1c",
    successBg: "#05966933",
    successBgSoft: "#34d39924",
    successBorder: "#10b98166",
    successText: success,

    warning,
    warningBright,
    warningBg: "#d9770633",
    warningText: "#fbbf24",
    warningSoftBg: "#f59e0b14",
    warningSoftBorder: "#f59e0b44",

    danger,
    dangerSolid: "#dc2626",
    dangerHover: "#ef4444",
    dangerBg: "#dc262633",
    dangerBgSoft: "#f8717126",
    dangerBorder: "#f8717166",
    dangerText: "#fca5a5",

    skip,
    skipText: "#7dd3fc",
    skipBgSoft: "#38bdf814",
    skipBorder: "#38bdf844",

    edgeNeutral: safe.muted || "#5b6678",
    badgeNeutralText: "#d1d7e2",
    portBg: surfaceAlt,
    portBorder: borderStrong,
    portText: "#d8e1ee",

    scrollTrack: "#ffffff18",
    scrollThumb: "#94a3b899",
    scrollThumbActive: "#e2e8f0",
    backdrop: "#00000088",
    clearBg: "#00000000",

    runPrimaryBg: fg,
    runPrimaryFg: bg,
  };
}

export function getFlowToneColors(pal) {
  const p = pal || getHerdrPalette();
  return {
    stroke: {
      neutral: p.edgeNeutral,
      pass: p.edgeNeutral,
      fail: p.danger,
      skip: p.skip,
      warn: p.warningBright || p.warning,
    },
    badgeText: {
      neutral: p.badgeNeutralText,
      pass: p.badgeNeutralText,
      fail: p.dangerText,
      skip: p.skipText,
      warn: p.warningText,
    },
  };
}

export function getFlowPillStyles(pal) {
  const p = pal || getHerdrPalette();
  return {
    start: { bg: p.surfaceAlt, border: p.borderStrong, text: p.fg },
    end: { bg: p.surface, border: p.edgeNeutral, text: p.badgeNeutralText },
    abort: { bg: p.surface, border: p.danger, text: p.dangerText },
    escalation: { bg: p.surface, border: p.warningBright || p.warning, text: p.warningText },
  };
}

export function getStepStatusStyle(
  status,
  pal,
  {
    isSelected = false,
    isEscalated = false,
    hasHumanGate = false,
    hasGate = false,
    isPrimaryBtn = false,
  } = {},
) {
  const p = pal || getHerdrPalette();

  const borderColor =
    status === "running"
      ? p.working
      : status === "blocked"
      ? p.warning
      : status === "passed"
      ? p.success
      : status === "waiting_human"
      ? p.warningBright
      : status === "failed"
      ? p.danger
      : isSelected
      ? p.accent
      : p.border;

  const badge =
    status === "running"
      ? { text: "● Running", bg: p.accentBgStrong, fg: p.working }
      : status === "blocked"
      ? { text: "⚠ Input", bg: p.warningBg, fg: p.warningText }
      : status === "passed"
      ? { text: "✓ Pass", bg: p.successBg, fg: p.successText }
      : status === "waiting_human"
      ? isEscalated
        ? { text: "Escalate?", bg: p.dangerBg, fg: p.dangerText }
        : { text: "Approve?", bg: p.warningBg, fg: p.warningText }
      : status === "failed"
      ? { text: "✕ Fail", bg: p.dangerBg, fg: p.danger }
      : hasHumanGate
      ? { text: "Human Gate", bg: p.surface, fg: p.fgMuted }
      : hasGate
      ? { text: "Gate", bg: p.surface, fg: p.fgMuted }
      : null;

  const btnBg =
    status === "running"
      ? p.accentBg
      : status === "passed"
      ? p.successBgSoft
      : status === "failed"
      ? p.dangerBgSoft
      : isPrimaryBtn
      ? p.runPrimaryBg
      : p.surfaceAlt;

  const btnFg =
    status === "running"
      ? p.working
      : status === "passed"
      ? p.successText
      : status === "failed"
      ? p.dangerText
      : isPrimaryBtn
      ? p.runPrimaryFg
      : p.fgSecondary;

  return { borderColor, badge, btnBg, btnFg };
}
