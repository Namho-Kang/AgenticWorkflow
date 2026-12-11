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
    "herdr"  { git -C $RepoPath sparse-checkout set "/core/" "/spec/" "/scripts/" "/herdr-mods/" "/skills/" }
    "paseo"  { git -C $RepoPath sparse-checkout set "/paseo-plugin/" }
    "web"    { git -C $RepoPath sparse-checkout set "/index.html" "/core/" "/spec/" "/scripts/" "/skills/" "/examples/" }
    "skills" { git -C $RepoPath sparse-checkout set "/spec/" "/scripts/install-skill.mjs" "/scripts/spec-version.mjs" "/skills/" }
  }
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
    $argsList = @((Join-Path $Dir "scripts\install-skill.mjs"))
    if ($Global -or (-not $Target)) { $argsList += "--global" }
    elseif ($Target) { $argsList += @("--target", $Target) }
    node @argsList
  }
  default {
    $argsList = @((Join-Path $Dir "scripts\setup.mjs"), "--only", $Mode)
    if ($Global) { $argsList += "--global" }
    elseif ($Target) { $argsList += @("--target", $Target) }
    node @argsList
  }
}

Write-Host "Done! Installed mode=$Mode into $Dir (only required files downloaded)."
