<#
.SYNOPSIS
  One-time setup of a Windows 10/11 machine for LocalPilot development.

.DESCRIPTION
  Installs whatever is missing (via winget): Git, Node.js LTS, pnpm (version pinned in
  package.json), Rust (toolchain pinned in apps/desktop/src-tauri/rust-toolchain.toml),
  Visual Studio 2022 Build Tools with the C++ workload, the WebView2 runtime and Ollama.
  Then installs workspace dependencies, builds every package and pulls the local models.
  Anything already present is skipped, so it is safe to re-run.

  Run it from inside the cloned repo, or copy just this file to a new machine and run it
  anywhere: it clones the repo to ~\Agentic-ide first.

  Run:
    powershell -ExecutionPolicy Bypass -File .\install.ps1

.PARAMETER Models
  Ollama models to pull. Default depends on this machine's RAM: under 6 GB qwen2.5-coder:1.5b,
  under 12 GB qwen2.5-coder:3b, otherwise qwen2.5-coder:7b.

.PARAMETER SkipDesktop
  Skip Rust, the MSVC Build Tools and WebView2 (enough for agent/CLI work).

.PARAMETER SkipModels
  Don't install Ollama or pull models.

.PARAMETER SkipBuild
  Don't run pnpm install / pnpm build.
#>
[CmdletBinding()]
param(
  [string[]]$Models = @(),
  [switch]$SkipDesktop,
  [switch]$SkipModels,
  [switch]$SkipBuild
)

# Native tools write progress to stderr; check exit codes explicitly instead of failing on it.
$ErrorActionPreference = 'Continue'
$RepoUrl = 'https://github.com/Ameya-Chandwadkar/Agentic-ide.git'
$RepoRoot = $PSScriptRoot
$MinNode = [version]'20.19.0'
$OllamaUrl = 'http://localhost:11434'

function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message) { Write-Host "    $Message" -ForegroundColor Green }
function Write-Info([string]$Message) { Write-Host "    $Message" }

function Test-Command([string]$Name) { [bool](Get-Command $Name -ErrorAction SilentlyContinue) }

function Update-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $extra = @("$env:USERPROFILE\.cargo\bin", "$env:LOCALAPPDATA\Programs\Ollama", "$env:APPDATA\npm")
  $env:Path = (@($machine, $user) + $extra) -join ';'
}

function Assert-ExitCode([string]$What, [int[]]$OkCodes = @(0)) {
  if ($OkCodes -notcontains $LASTEXITCODE) { throw "$What failed (exit code $LASTEXITCODE)" }
}

function Install-WingetPackage([string]$Id, [string[]]$ExtraArgs = @()) {
  Write-Info "installing $Id via winget (this can take a while) ..."
  winget install --id $Id --exact --source winget --silent `
    --accept-package-agreements --accept-source-agreements @ExtraArgs
  # 0x8A15002B: no applicable upgrade, 0x8A150061: already installed.
  Assert-ExitCode "winget install $Id" @(0, -1978335189, -1978335135)
  Update-SessionPath
  Write-Ok "$Id installed"
}

function Get-JsonField([string]$File, [string]$Field) {
  (Get-Content -Raw -Path $File | ConvertFrom-Json).$Field
}

function Test-Ollama {
  try {
    Invoke-RestMethod -Uri "$OllamaUrl/api/version" -TimeoutSec 3 | Out-Null
    return $true
  } catch { return $false }
}

Update-SessionPath

# --- Get the code if this file was copied on its own ------------------------------------------
if (-not (Test-Path (Join-Path $RepoRoot 'pnpm-workspace.yaml'))) {
  Write-Step "Cloning $RepoUrl"
  if (-not (Test-Command 'git')) {
    winget install --id Git.Git --exact --source winget --silent --accept-package-agreements --accept-source-agreements
    Update-SessionPath
    $env:Path += ";$env:ProgramFiles\Git\cmd"
  }
  $RepoRoot = Join-Path $HOME 'Agentic-ide'
  if (-not (Test-Path (Join-Path $RepoRoot '.git'))) { git clone $RepoUrl $RepoRoot }
  Assert-ExitCode 'git clone'
}
Set-Location $RepoRoot

if (-not (Test-Command 'winget')) {
  throw 'winget not found. Install "App Installer" from the Microsoft Store, then re-run.'
}

# --- Git ---------------------------------------------------------------------------------------
Write-Step 'Git'
if (Test-Command 'git') { Write-Ok (git --version) } else { Install-WingetPackage 'Git.Git' }

# --- Node.js -----------------------------------------------------------------------------------
Write-Step "Node.js (>= $MinNode)"
$nodeOk = $false
if (Test-Command 'node') {
  $nodeVersion = [version]((node --version).TrimStart('v'))
  $nodeOk = $nodeVersion -ge $MinNode
  if ($nodeOk) { Write-Ok "node $nodeVersion" } else { Write-Info "node $nodeVersion is too old" }
}
if (-not $nodeOk) { Install-WingetPackage 'OpenJS.NodeJS.LTS' }

# --- pnpm (exact version from package.json "packageManager") ------------------------------------
$pnpmSpec = Get-JsonField (Join-Path $RepoRoot 'package.json') 'packageManager' # e.g. pnpm@10.34.9
$pnpmVersion = $pnpmSpec.Split('@')[1]
Write-Step "pnpm $pnpmVersion"
$havePnpm = (Test-Command 'pnpm') -and ((pnpm --version) -eq $pnpmVersion)
if ($havePnpm) { Write-Ok "pnpm $pnpmVersion" } else {
  npm install --global "pnpm@$pnpmVersion"
  Assert-ExitCode 'npm install -g pnpm'
  Update-SessionPath
  Write-Ok "pnpm $(pnpm --version)"
}

# --- Desktop toolchain: Rust, MSVC, WebView2 ------------------------------------------------------
if ($SkipDesktop) {
  Write-Step 'Desktop toolchain skipped (-SkipDesktop)'
} else {
  Write-Step 'Rust (rustup + pinned toolchain)'
  if (-not (Test-Command 'rustup')) { Install-WingetPackage 'Rustlang.Rustup' }
  Push-Location (Join-Path $RepoRoot 'apps\desktop\src-tauri')
  rustup toolchain install # installs the toolchain named in rust-toolchain.toml
  Assert-ExitCode 'rustup toolchain install'
  Write-Ok (rustc --version)
  Pop-Location

  Write-Step 'Visual Studio 2022 Build Tools (C++ workload)'
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
  $vcPath = $null
  if (Test-Path $vswhere) {
    $vcPath = & $vswhere -latest -products * `
      -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  }
  if ($vcPath) { Write-Ok "found at $vcPath" } else {
    Write-Info 'a UAC prompt will appear; the install takes 5-15 minutes'
    Install-WingetPackage 'Microsoft.VisualStudio.2022.BuildTools' @(
      '--override',
      '--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'
    )
  }

  Write-Step 'WebView2 runtime'
  $webview2Keys = @(
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  )
  if ($webview2Keys | Where-Object { Test-Path $_ }) { Write-Ok 'present' } else {
    Install-WingetPackage 'Microsoft.EdgeWebView2Runtime'
  }
}

# --- Workspace dependencies + build --------------------------------------------------------------
if ($SkipBuild) {
  Write-Step 'Install/build skipped (-SkipBuild)'
} else {
  Write-Step 'pnpm install'
  pnpm install --frozen-lockfile
  Assert-ExitCode 'pnpm install'
  Write-Step 'pnpm build'
  pnpm build
  Assert-ExitCode 'pnpm build'
}

# --- Ollama + models ---------------------------------------------------------------------------
if ($SkipModels) {
  Write-Step 'Ollama skipped (-SkipModels)'
} else {
  Write-Step 'Ollama'
  if (-not (Test-Command 'ollama')) { Install-WingetPackage 'Ollama.Ollama' }
  Write-Ok (ollama --version | Select-Object -Last 1)

  if (-not (Test-Ollama)) {
    Write-Info "starting the Ollama server at $OllamaUrl ..."
    Start-Process -FilePath (Get-Command ollama).Source -ArgumentList 'serve' -WindowStyle Hidden
    for ($i = 0; $i -lt 60 -and -not (Test-Ollama); $i++) { Start-Sleep -Seconds 1 }
    if (-not (Test-Ollama)) { throw "Ollama server did not come up at $OllamaUrl" }
  }
  Write-Ok "server reachable at $OllamaUrl"

  if ($Models.Count -eq 0) {
    $ramGb = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB
    $default = if ($ramGb -lt 6) { 'qwen2.5-coder:1.5b' } elseif ($ramGb -lt 12) { 'qwen2.5-coder:3b' } else { 'qwen2.5-coder:7b' }
    Write-Info ("{0:N1} GB RAM -> default model {1}" -f $ramGb, $default)
    $Models = @($default)
  }

  $installed = (Invoke-RestMethod -Uri "$OllamaUrl/api/tags").models | ForEach-Object { $_.name }
  foreach ($model in $Models) {
    $name = if ($model.Contains(':')) { $model } else { "${model}:latest" }
    if ($installed -contains $name) { Write-Ok "$name already pulled"; continue }
    Write-Step "ollama pull $name"
    ollama pull $name
    Assert-ExitCode "ollama pull $name"
  }
}

Write-Step 'Done'
Write-Host @'
    Next:
      pnpm check        # build, typecheck, lint, format check, tests
      pnpm llm:smoke    # talk to the local model server
      pnpm tauri dev    # run the desktop app
'@
