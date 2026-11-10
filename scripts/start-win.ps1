# DIT Ingest — Windows launcher.
# Installs dependencies if needed, builds when the checkout changed, starts the engine and opens the UI.
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$Root = (Get-Location).Path

function Fail($msg) {
  Write-Host ''
  Write-Host "ERROR: $msg" -ForegroundColor Red
  Read-Host 'Press Enter to close'
  exit 1
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js 24 or newer is required (https://nodejs.org).' }
$major = [int](node -p "process.versions.node.split('.')[0]")
if ($major -lt 24) { Fail "Node.js 24 or newer is required (found $(node -v))." }

$pnpm = @('pnpm')
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  if (Get-Command corepack -ErrorAction SilentlyContinue) { $pnpm = @('corepack', 'pnpm') }
  else { Fail 'pnpm is required (npm install -g pnpm, or enable corepack).' }
}
function Invoke-Pnpm([string[]]$argv) {
  $exe = $pnpm[0]
  $rest = @($pnpm | Select-Object -Skip 1) + $argv
  & $exe @rest
  if ($LASTEXITCODE -ne 0) { Fail "pnpm $($argv -join ' ') failed" }
}

if (-not (Test-Path 'node_modules')) {
  Write-Host 'Installing dependencies...'
  Invoke-Pnpm @('install', '--frozen-lockfile')
}

$stamp = Join-Path $Root '.build-stamp'
$head = 'unknown'
try { $head = (git rev-parse HEAD 2>$null) } catch { }
$built = (Test-Path 'packages\server\dist\main.js') -and (Test-Path 'packages\web\dist\index.html') -and (Test-Path 'packages\cli\dist\index.js')
$same = (Test-Path $stamp) -and ((Get-Content $stamp -Raw).Trim() -eq "$head")
if (-not ($built -and $same)) {
  Write-Host 'Building DIT Ingest...'
  Invoke-Pnpm @('build')
  Set-Content -Path $stamp -Value $head
}

Write-Host 'Starting the engine...'
node packages\cli\dist\index.js server start --pretty
if ($LASTEXITCODE -ne 0) { Fail 'the engine did not start (see %APPDATA%\DIT Ingest\logs)' }
node packages\cli\dist\index.js open --pretty
Write-Host ''
Write-Host 'DIT Ingest is running at http://127.0.0.1:47811 - you can close this window.'
Write-Host "Stop it with: node `"$Root\packages\cli\dist\index.js`" server stop"
