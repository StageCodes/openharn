# OpenHarn dev launcher: renders the local patch overlay (git-ignored) and
# boots the Web UI with the OpenCode bridge.
#
#   powershell -ExecutionPolicy Bypass -File ./scripts/dev.ps1
#
# The bridge spawns `opencode serve` on demand (first prompt), parsing the
# server password from its startup log. If a server is already listening on
# the bridge port, set OPENCODE_PASSWORD before running this script.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

Write-Host "OpenHarn dev: $root"
Write-Host "Web UI will be available at http://127.0.0.1:3080"

Push-Location $root
try {
  node (Join-Path $root 'scripts\render-profile.mjs')
  & (Join-Path $root 'node_modules\.bin\dsh.cmd') web --patch ./profiles/opencode.local.yml @args
}
finally {
  Pop-Location
}
