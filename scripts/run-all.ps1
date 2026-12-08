<#
  Ledgerline: one-command local run for Windows PowerShell.

  Usage (from the project folder, after creating and editing .env):
    powershell -ExecutionPolicy Bypass -File .\scripts\run-all.ps1

  Options:
    -Fresh               Wipe this project's Docker data first (demo data only) for a clean run.
    -OldFolder "C:\..."  Also stop and wipe the stack in an old Ledgerline folder that is holding the ports.
    -Test                After the demo, run type-check, all tests, and the rules eval.
    -Eval                Also run the eval against OpenAI (uses your OPENAI_API_KEY).

  What it does:
    1. Checks Node, Docker and .env
    2. npm install (backend + dashboard)
    3. Starts Postgres, Redis, RabbitMQ and waits until all three are healthy
    4. Prints the effective config (npm run doctor), runs migrations and seeds 3 loans
    5. Opens the API, relay, worker and dashboard in their own windows
    6. Sends the demo webhooks (each twice) and reconciles the demo settlement file
    7. Opens the dashboard in your browser
#>
param(
  [switch]$Fresh,
  [string]$OldFolder = "",
  [switch]$Test,
  [switch]$Eval
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Step($msg) { Write-Host ""; Write-Host "==> $msg" -ForegroundColor Cyan }
function Fail($msg) { Write-Host ""; Write-Host "STOPPED: $msg" -ForegroundColor Red; exit 1 }
function Run($cmd) {
  Write-Host "    $cmd" -ForegroundColor DarkGray
  cmd /c $cmd
  if ($LASTEXITCODE -ne 0) { Fail "'$cmd' failed (exit $LASTEXITCODE). Read the error above." }
}

# Read .env into a hashtable (only to find ports; the app loads .env itself)
function Read-DotEnv {
  $vars = @{}
  foreach ($line in Get-Content ".env") {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') { $vars[$matches[1]] = $matches[2].Trim() }
  }
  return $vars
}

function Wait-Healthy($service, $timeoutSec) {
  $id = (cmd /c "docker compose ps -q $service").Trim()
  if (-not $id) { Fail "Container for $service is not running. Try: docker compose logs $service" }
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    $status = (cmd /c "docker inspect --format {{.State.Health.Status}} $id").Trim()
    if ($status -eq "healthy") { Write-Host "    $service is healthy" -ForegroundColor Green; return }
    Start-Sleep -Seconds 2
  }
  Fail "$service did not become healthy in $timeoutSec s. Check: docker compose logs $service"
}

function Wait-Http($url, $timeoutSec) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    try { $r = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 3; if ($r.StatusCode -eq 200) { return $r.Content } } catch {}
    Start-Sleep -Seconds 2
  }
  Fail "$url did not respond in $timeoutSec s. Check the API window for errors."
}

function Open-Window($title, $command) {
  $full = "`$host.UI.RawUI.WindowTitle = '$title'; Set-Location '$root'; $command"
  Start-Process powershell -ArgumentList "-NoExit", "-Command", $full | Out-Null
  Write-Host "    opened window: $title" -ForegroundColor DarkGray
}

# ---------------------------------------------------------------- 1. checks
Step "Checking prerequisites"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail "Node.js is not installed (need v22)." }
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Fail "Docker is not installed." }
cmd /c "docker info >nul 2>&1"
if ($LASTEXITCODE -ne 0) { Fail "Docker Desktop is not running. Start it and run this again." }
if (-not (Test-Path ".env")) { Fail ".env not found. Copy .env.example to .env and fill it in first." }
$envVars = Read-DotEnv
$apiPort = if ($envVars["PORT"]) { $envVars["PORT"] } else { "4000" }
$dashPort = "3000"
if ($envVars["DASHBOARD_ORIGIN"] -match ':(\d+)\s*$') { $dashPort = $matches[1] }
Write-Host "    node $(node -v), API port $apiPort, dashboard port $dashPort"

# ---------------------------------------------------------------- optional cleanup
if ($OldFolder -ne "") {
  Step "Stopping the old stack in $OldFolder"
  if (-not (Test-Path "$OldFolder\docker-compose.yml")) { Fail "No docker-compose.yml in $OldFolder" }
  Push-Location $OldFolder; cmd /c "docker compose down -v"; Pop-Location
}
if ($Fresh) {
  Step "Wiping this project's Docker data (-Fresh)"
  Run "docker compose down -v"
}

# ---------------------------------------------------------------- 2. install
Step "Installing dependencies (backend)"
Run "npm install --no-fund --no-audit"
Step "Installing dependencies (dashboard)"
Push-Location dashboard; Run "npm install --no-fund --no-audit"; Pop-Location

# ---------------------------------------------------------------- 3. infrastructure
Step "Starting Postgres, Redis and RabbitMQ"
Run "docker compose up -d postgres redis rabbitmq"
Wait-Healthy "postgres" 90
Wait-Healthy "redis" 60
Wait-Healthy "rabbitmq" 180

# ---------------------------------------------------------------- 4. config, schema, data
Step "Effective configuration (check ports and key look right)"
Run "npm run -s doctor"
Step "Migrating and seeding"
Run "npm run -s migrate"
Run "npm run -s seed"

# ---------------------------------------------------------------- 5. processes
Step "Starting API, relay, worker and dashboard in separate windows"
Open-Window "Ledgerline API"    "npm run api"
Open-Window "Ledgerline relay"  "npm run relay"
Open-Window "Ledgerline worker" "npm run worker"
Open-Window "Ledgerline dashboard" "cd dashboard; npm run dev -- -p $dashPort"
$health = Wait-Http "http://localhost:$apiPort/healthz" 90
Write-Host "    API healthy: $health" -ForegroundColor Green
Start-Sleep -Seconds 3   # let the relay and worker connect to RabbitMQ

# ---------------------------------------------------------------- 6. demo
Step "Sending demo webhooks (each twice: expect 'accepted' then 'duplicate')"
Run "npm run -s simulate"
Start-Sleep -Seconds 4   # relay -> RabbitMQ -> worker -> ledger
Step "Loan balances (expect 102755, 62500, 170000 cents on a fresh run)"
Write-Host (Invoke-WebRequest -UseBasicParsing "http://localhost:$apiPort/loans").Content
Step "Reconciling the demo settlement file (expect matched 2, exceptions 6, proposed 6)"
Write-Host "    (409 'already reconciled' just means you ran this before; use -Fresh for a clean run)" -ForegroundColor DarkGray
cmd /c "npm run -s reconcile"

# ---------------------------------------------------------------- optional tests
if ($Test) {
  Step "Type-check, tests, rules eval"
  Run "npm run -s typecheck"
  Run "npm test"
  Run "npm run -s eval"
}
if ($Eval) {
  Step "Eval against OpenAI"
  Run "npm run -s eval -- openai"
}

# ---------------------------------------------------------------- 7. done
Step "Opening the dashboard"
$dashUrl = "http://localhost:$dashPort"
Wait-Http $dashUrl 120 | Out-Null
Start-Process $dashUrl
Write-Host ""
Write-Host "Ledgerline is running." -ForegroundColor Green
Write-Host "  Dashboard:   $dashUrl"
Write-Host "  API:         http://localhost:$apiPort/healthz"
Write-Host "  RabbitMQ UI: http://localhost:15672  (guest / guest)"
Write-Host "To stop: close the four windows, then run: docker compose stop"
