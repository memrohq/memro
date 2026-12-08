param(
    [ValidateSet('baseline', 'cap-only', 'mmr', 'time-updates', 'decomposition', 'rerank', 'abstention')]
    [string]$Arm = 'baseline',
    [string]$Binary = 'C:\Users\subal\Documents\research\LongMemEval\memro-api.exe',
    [string]$DataDir = 'C:\Users\subal\Documents\research\LongMemEval'
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Binary)) { throw "API binary not found: $Binary" }
$listener = Get-NetTCPConnection -LocalPort 18090 -State Listen -ErrorAction SilentlyContinue
if ($listener) { throw 'Port 18090 is already in use; stop the existing process before switching arms.' }

$env:PORT = '18090'
$env:DATABASE_URL = 'postgres://memro:memro@127.0.0.1:55451/memro?sslmode=disable'
$env:OPENAI_API_KEY = 'local-test-only'
$env:EMBEDDING_BASE_URL = 'http://127.0.0.1:18091'
$env:EMBEDDING_MODEL = 'text-embedding-3-small'
$env:RATE_LIMIT_MAX = '50000'
$env:MEMORY_SOFT_CAP = '100000'
$env:FILE_STORAGE_PATH = Join-Path $DataDir 'files'
$env:MIGRATE_ON_STARTUP = 'true'
$env:SEARCH_MAX_PER_SESSION = if ($Arm -eq 'baseline') { '0' } else { '2' }
$env:SEARCH_MMR_ENABLED = if ($Arm -in @('baseline', 'cap-only')) { 'false' } else { 'true' }
$env:MEMORY_UPDATE_DETECTION = if ($Arm -eq 'time-updates') { 'true' } else { 'false' }
$env:SEARCH_QUERY_DECOMPOSITION = if ($Arm -eq 'decomposition') { 'true' } else { 'false' }
$env:SEARCH_RERANK_ENABLED = if ($Arm -eq 'rerank') { 'true' } else { 'false' }
$env:SEARCH_RERANK_URL = if ($Arm -eq 'rerank') { 'http://127.0.0.1:18092/rerank' } else { '' }
$env:SEARCH_MIN_SIMILARITY = if ($Arm -eq 'abstention') { '0.35' } else { '0' }

$stdout = Join-Path $DataDir "memro-api-$Arm.log"
$stderr = Join-Path $DataDir "memro-api-$Arm.err.log"
$process = Start-Process -FilePath $Binary -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
Set-Content -LiteralPath (Join-Path $DataDir 'memro-api.pid') -Value $process.Id
"Started local Memro API arm '$Arm' with PID $($process.Id). Logs are in $DataDir."
