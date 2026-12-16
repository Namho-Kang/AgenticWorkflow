# AgenticWorkflow Selective Installer (Windows PowerShell)
# Downloads ONLY the folders needed for your chosen target using git sparse-checkout.
#
# Examples:
#   irm https://raw.githubusercontent.com/Namho-Kang/AgenticWorkflow/main/install.ps1 | iex
#   .\install.ps1 -Mode web -Global
#   .\install.ps1 -Mode skills -Global
#   .\install.ps1 -Mode paseo
#   .\install.ps1 -Mode herdr

param(
  [ValidateSet("web", "herdr", "paseo", "skills", "all")]
  [string]$Mode = "web",
  [string]$Dir = (Join-Path $env:USERPROFILE ".agenticworkflow-app"),
  [switch]$Global,
  [string]$Target = "",
  [string]$RepoUrl = "https://github.com/Namho-Kang/AgenticWorkflow.git",
  [string]$Branch = "main"
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  throw "git is required."
}

function Apply-Sparse([string]$RepoPath) {
  if ($Mode -eq "all") {
    git -C $RepoPath sparse-checkout disable 2>$null
    return
  }
  git -C $RepoPath sparse-checkout init --no-cone
  switch ($Mode) {
    "herdr"  { git -C $RepoPath sparse-checkout set "/core/" "/spec/" "/scripts/" "/herdr-mods/" "/rust/" "/examples/" "/skills/" }
    "paseo"  { git -C $RepoPath sparse-checkout set "/paseo-plugin/" "/rust/" "/spec/" "/examples/" "/skills/" }
    "web"    { git -C $RepoPath sparse-checkout set "/index.html" "/core/" "/spec/" "/scripts/" "/rust/" "/skills/" "/examples/" }
    "skills" { git -C $RepoPath sparse-checkout set "/rust/" "/spec/" "/examples/" "/skills/" }
  }
}

function Ensure-Awf([string]$RepoPath) {
  $localBinDir = Join-Path $env:USERPROFILE ".local\bin"
  $localBin = Join-Path $localBinDir "awf.exe"
  $releaseBin = Join-Path $RepoPath "rust\target\release\awf.exe"
  $cmd = Get-Command awf -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  if (Test-Path $localBin) { return $localBin }
  if (Test-Path $releaseBin) {
    New-Item -ItemType Directory -Force -Path $localBinDir | Out-Null
    Copy-Item $releaseBin $localBin -Force
    return $localBin
  }
  $cargo = Get-Command cargo -ErrorAction SilentlyContinue
  if (-not $cargo) {
    $fallbackCargo = Join-Path $env:USERPROFILE ".cargo\bin\cargo.exe"
    if (Test-Path $fallbackCargo) { $cargo = @{ Source = $fallbackCargo } }
  }
  if (-not $cargo) {
    throw "awf binary not found and Rust cargo is not installed (https://rustup.rs)."
  }
  Write-Host "Building awf release binary..."
  & $cargo.Source build --release --manifest-path (Join-Path $RepoPath "rust\Cargo.toml")
  if ($LASTEXITCODE -ne 0) { throw "Failed to build awf binary." }
  New-Item -ItemType Directory -Force -Path $localBinDir | Out-Null
  Copy-Item $releaseBin $localBin -Force
  return $localBin
}

Write-Host "`nAgenticWorkflow Installer (mode=$Mode)"
Write-Host "Directory: $Dir`n"

if (Test-Path (Join-Path $Dir ".git")) {
  Apply-Sparse $Dir
  git -C $Dir fetch --depth 1 origin $Branch
  git -C $Dir checkout -q FETCH_HEAD -B $Branch
} else {
  if ($Mode -eq "all") {
    git clone --depth 1 --branch $Branch $RepoUrl $Dir
  } else {
    git clone --filter=blob:none --no-checkout --depth 1 --branch $Branch $RepoUrl $Dir
    Apply-Sparse $Dir
    git -C $Dir checkout -q $Branch
  }
}

switch ($Mode) {
  "paseo" {
    $null = Ensure-Awf $Dir
    if (Get-Command paseo -ErrorAction SilentlyContinue) {
      paseo plugin reload agenticworkflow 2>$null
      if ($LASTEXITCODE -ne 0) {
        paseo plugin install (Join-Path $Dir "paseo-plugin")
      }
    } else {
      Write-Host "Paseo plugin checked out to $(Join-Path $Dir 'paseo-plugin')"
    }
  }
  "skills" {
    $awfBin = Ensure-Awf $Dir
    $argsList = @("install", "skill")
    if ($Global -or (-not $Target)) { $argsList += "--global" }
    elseif ($Target) { $argsList += @("--target", $Target) }
    & $awfBin @argsList
  }
  default {
    $null = Ensure-Awf $Dir
    $argsList = @((Join-Path $Dir "scripts\setup.mjs"), "--only", $Mode)
    if ($Global) { $argsList += "--global" }
    elseif ($Target) { $argsList += @("--target", $Target) }
    node @argsList
  }
}

Write-Host "Done! Installed mode=$Mode into $Dir (only required files downloaded)."
