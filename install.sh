#!/usr/bin/env bash
set -euo pipefail

# AgenticWorkflow Selective Installer (macOS / Linux)
# Downloads ONLY the folders needed for your chosen target using git sparse-checkout.
#
# Examples:
#   curl -fsSL https://raw.githubusercontent.com/Namho-Kang/AgenticWorkflow/main/install.sh | bash -s -- --herdr
#   curl -fsSL https://raw.githubusercontent.com/Namho-Kang/AgenticWorkflow/main/install.sh | bash -s -- --paseo
#   curl -fsSL https://raw.githubusercontent.com/Namho-Kang/AgenticWorkflow/main/install.sh | bash -s -- --web
#   curl -fsSL https://raw.githubusercontent.com/Namho-Kang/AgenticWorkflow/main/install.sh | bash -s -- --skills --global
#   curl -fsSL https://raw.githubusercontent.com/Namho-Kang/AgenticWorkflow/main/install.sh | bash -s -- --all

REPO_URL="${AWF_REPO_URL:-https://github.com/Namho-Kang/AgenticWorkflow.git}"
BRANCH="${AWF_BRANCH:-main}"
INSTALL_DIR="${AWF_INSTALL_DIR:-$HOME/.agenticworkflow-app}"
MODE=""
GLOBAL_SKILLS=0
TARGET_DIR=""

usage() {
  cat <<'EOF'
AgenticWorkflow Selective Installer (sparse checkout — downloads only what you need)

Usage:
  install.sh [target] [options]

Targets (pick one; default auto-detects):
  --web             Web Studio only (NO herdr-mods, NO paseo-plugin)
  --herdr           Herdr GPUI mods + skills only (NO paseo-plugin, NO index.html)
  --paseo           Paseo plugin only (NO herdr-mods, NO index.html, NO scripts)
  --skills          Agent skills (author + runner) only
  --all             Full repository

Options:
  --dir <path>      Install directory (default: ~/.agenticworkflow-app)
  --global          Install skills globally (~/.claude, ~/.kiro, ~/.codex, etc.)
  --target <path>   Project directory for skills (when not using --global)
  -h, --help        Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --web) MODE="web"; shift ;;
    --herdr) MODE="herdr"; shift ;;
    --paseo) MODE="paseo"; shift ;;
    --skills) MODE="skills"; shift ;;
    --all) MODE="all"; shift ;;
    --global) GLOBAL_SKILLS=1; shift ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --target) TARGET_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

# Auto-detect mode if omitted
if [[ -z "$MODE" ]]; then
  if [[ -d "${HERDR_APP_HOME:-$HOME/.config/herdr-app}" ]] && ! command -v paseo >/dev/null 2>&1; then
    MODE="herdr"
  elif command -v paseo >/dev/null 2>&1 && [[ ! -d "${HERDR_APP_HOME:-$HOME/.config/herdr-app}" ]]; then
    MODE="paseo"
  else
    MODE="web"
  fi
  echo "Auto-selected target: --${MODE} (pass --web | --herdr | --paseo | --skills | --all to override)"
fi

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required." >&2
  exit 1
fi

echo ""
echo "AgenticWorkflow Installer (mode=${MODE})"
echo "Directory: ${INSTALL_DIR}"
echo ""

# Configure sparse checkout patterns (strictly minimal!)
apply_sparse() {
  local repo="$1"
  if [[ "$MODE" == "all" ]]; then
    git -C "$repo" sparse-checkout disable >/dev/null 2>&1 || true
    return
  fi

  git -C "$repo" sparse-checkout init --no-cone
  case "$MODE" in
    herdr)
      git -C "$repo" sparse-checkout set \
        "/core/" \
        "/spec/" \
        "/scripts/" \
        "/herdr-mods/" \
        "/rust/" \
        "/examples/" \
        "/skills/"
      ;;
    paseo)
      git -C "$repo" sparse-checkout set \
        "/paseo-plugin/" \
        "/rust/" \
        "/spec/" \
        "/examples/" \
        "/skills/"
      ;;
    web)
      git -C "$repo" sparse-checkout set \
        "/index.html" \
        "/core/" \
        "/spec/" \
        "/scripts/" \
        "/rust/" \
        "/skills/" \
        "/examples/"
      ;;
    skills)
      git -C "$repo" sparse-checkout set \
        "/rust/" \
        "/spec/" \
        "/examples/" \
        "/skills/"
      ;;
  esac
}

ensure_awf() {
  local local_bin="$HOME/.local/bin/awf"
  local release_bin="${INSTALL_DIR}/rust/target/release/awf"
  if command -v awf >/dev/null 2>&1; then
    AWF_BIN="$(command -v awf)"
    return 0
  fi
  if [[ -x "$local_bin" ]]; then
    AWF_BIN="$local_bin"
    return 0
  fi
  if [[ -x "$release_bin" ]]; then
    mkdir -p "$HOME/.local/bin"
    cp "$release_bin" "$local_bin"
    chmod +x "$local_bin"
    AWF_BIN="$local_bin"
    return 0
  fi
  local cargo_bin=""
  if command -v cargo >/dev/null 2>&1; then
    cargo_bin="$(command -v cargo)"
  elif [[ -x "$HOME/.cargo/bin/cargo" ]]; then
    cargo_bin="$HOME/.cargo/bin/cargo"
  fi
  if [[ -z "$cargo_bin" ]]; then
    echo "Error: awf binary not found and Rust cargo is not installed (https://rustup.rs)." >&2
    exit 1
  fi
  echo "Building awf release binary..."
  "$cargo_bin" build --release --manifest-path "${INSTALL_DIR}/rust/Cargo.toml"
  mkdir -p "$HOME/.local/bin"
  cp "$release_bin" "$local_bin"
  chmod +x "$local_bin"
  AWF_BIN="$local_bin"
}

if [[ -d "${INSTALL_DIR}/.git" ]]; then
  echo "Updating existing checkout in ${INSTALL_DIR}..."
  apply_sparse "$INSTALL_DIR"
  git -C "$INSTALL_DIR" fetch --depth 1 origin "$BRANCH"
  git -C "$INSTALL_DIR" checkout -q FETCH_HEAD -B "$BRANCH"
else
  mkdir -p "$(dirname "$INSTALL_DIR")"
  if [[ "$MODE" == "all" ]]; then
    git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  else
    git clone --filter=blob:none --no-checkout --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
    apply_sparse "$INSTALL_DIR"
    git -C "$INSTALL_DIR" checkout -q "$BRANCH"
  fi
fi

# Run ONLY the setup for the chosen mode
case "$MODE" in
  paseo)
    ensure_awf
    if ! command -v paseo >/dev/null 2>&1; then
      echo "Paseo plugin checked out to ${INSTALL_DIR}/paseo-plugin"
      echo "Install Paseo CLI, then run: paseo plugin install \"${INSTALL_DIR}/paseo-plugin\""
      exit 0
    fi
    if ! paseo plugin reload agenticworkflow >/dev/null 2>&1; then
      paseo plugin install "${INSTALL_DIR}/paseo-plugin"
    else
      echo "  [OK]   Reloaded Paseo plugin (agenticworkflow)"
    fi
    ;;
  skills)
    ensure_awf
    SKILL_ARGS=("install" "skill")
    if [[ "$GLOBAL_SKILLS" -eq 1 ]]; then
      SKILL_ARGS+=("--global")
    elif [[ -n "$TARGET_DIR" ]]; then
      SKILL_ARGS+=("--target" "$TARGET_DIR")
    else
      SKILL_ARGS+=("--global")
    fi
    "$AWF_BIN" "${SKILL_ARGS[@]}"
    ;;
  herdr|web|all)
    ensure_awf
    SETUP_ARGS=("${INSTALL_DIR}/scripts/setup.mjs" "--only" "$MODE")
    if [[ "$GLOBAL_SKILLS" -eq 1 ]]; then
      SETUP_ARGS+=("--global")
    elif [[ -n "$TARGET_DIR" ]]; then
      SETUP_ARGS+=("--target" "$TARGET_DIR")
    fi
    node "${SETUP_ARGS[@]}"
    ;;
esac

echo "Done! Installed mode=${MODE} into ${INSTALL_DIR} (only required files downloaded)."
