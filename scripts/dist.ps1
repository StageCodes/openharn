# Build a portable Windows distribution of OpenHarn.
#
# Produces dist/OpenHarn-win32-x64/OpenHarn.exe — a double-clickable app that
# bundles the Electron runtime, the DSH web UI and the OpenCode bridge. No
# Node.js installation is required on the target machine.
#
# Why not @electron/packager? It silently exits on Node >= 26 without doing
# anything, so the build is done with plain robocopy, which is equivalent:
# Electron loads resources/app automatically when resources/app.asar is absent.
#
# Requirements (run from the repo root):
#   npm install          # dependencies, including the pinned Electron runtime
#   powershell -ExecutionPolicy Bypass -File ./scripts/dist.ps1

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'dist\OpenHarn-win32-x64'
$app = Join-Path $out 'resources\app'

$electronDist = Join-Path $root 'node_modules\electron\dist'
if (-not (Test-Path (Join-Path $electronDist 'electron.exe'))) {
  # npm may skip postinstall scripts; download the Electron runtime explicitly.
  node (Join-Path $root 'node_modules\electron\install.js')
  if (-not (Test-Path (Join-Path $electronDist 'electron.exe'))) {
    throw 'Electron runtime is missing: node_modules/electron/dist/electron.exe'
  }
}

if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item $app -ItemType Directory -Force | Out-Null

# 1. Electron runtime -> dist root.
robocopy $electronDist $out /E /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }

# 2. Application sources -> resources/app.
#    opencode.local.yml is machine-specific (rendered at first launch) and
#    must never ship in the distribution.
foreach ($name in 'app', 'packages', 'scripts', 'profiles', 'Assets') {
  robocopy (Join-Path $root $name) (Join-Path $app $name) /E /NFL /NDL /NJH /NJS /XF opencode.local.yml | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }
}
if (Test-Path (Join-Path $app 'profiles\opencode.local.yml')) {
  throw 'opencode.local.yml leaked into the distribution — aborting'
}
Copy-Item (Join-Path $root 'package.json') $app

# 3. Production node_modules (exclude the Electron toolchain itself; do NOT
#    exclude "dist" — DSH packages ship their bundles in dist/ folders).
robocopy (Join-Path $root 'node_modules') (Join-Path $app 'node_modules') `
  /E /NFL /NDL /NJH /NJS /XD electron .bin @electron | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }

# 4. Brand the executable.
Rename-Item (Join-Path $out 'electron.exe') 'OpenHarn.exe'

# 5. Bundle the OpenCode engine when it is available locally, so the
#    distribution works out of the box on machines without OpenCode. The
#    shell detects ROOT\engine\opencode.exe and prefers it over a global
#    install (see app/main.cjs). When absent, the engine is resolved from
#    the PATH at runtime.
$engineCandidates = @(
  (Join-Path $env:APPDATA 'npm\node_modules\@opencode\cli\bin\opencode.exe'),
  (Join-Path $env:LOCALAPPDATA '.opencode\bin\opencode.exe')
)
$engine = $engineCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($engine) {
  New-Item (Join-Path $out 'engine') -ItemType Directory -Force | Out-Null
  Copy-Item $engine (Join-Path $out 'engine\opencode.exe') -Force
  Write-Host "Bundled engine: $engine"
} else {
  Write-Host 'No local OpenCode found — the exe will resolve it from PATH'
}

Write-Host "Built $out"
Write-Host ("Size: {0} MB" -f [Math]::Round((Get-ChildItem $out -Recurse | Measure-Object Length -Sum).Sum / 1MB))
Write-Host 'Run dist\OpenHarn-win32-x64\OpenHarn.exe'
