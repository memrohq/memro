param(
    [switch]$Run,
    [int]$Questions = 500,
    [double]$MaxSpendUsd = 5.00,
    [string]$Model = 'gpt-4o-mini'
)

$ErrorActionPreference = 'Stop'

# Conservative planning allowance per question. Actual spend is tracked by
# common.py and stopped at MaxSpendUsd. Values match its listed model prices.
$answerInputTokens = 30000
$answerOutputTokens = 500
$judgeInputTokens = 2500
$judgeOutputTokens = 15
if ($Model -ne 'gpt-4o-mini') {
    throw "This one-command pilot estimates only gpt-4o-mini; requested model was '$Model'."
}
$inputPricePerMillion = 0.15
$outputPricePerMillion = 0.60
$answerCost = $Questions * (($answerInputTokens * $inputPricePerMillion + $answerOutputTokens * $outputPricePerMillion) / 1000000)
$judgeCost = $Questions * (($judgeInputTokens * $inputPricePerMillion + $judgeOutputTokens * $outputPricePerMillion) / 1000000)
$estimate = [math]::Round($answerCost + $judgeCost, 2)

Write-Host "LongMemEval answer + judge preflight (no calls made yet)"
Write-Host "Questions: $Questions; model: $Model; estimated total: `$$estimate USD"
Write-Host "Estimate assumes up to $answerInputTokens answer-input tokens + $answerOutputTokens output tokens, then $judgeInputTokens judge-input tokens + $judgeOutputTokens output tokens per question."
Write-Host ('Pricing assumption from bench/longmemeval/common.py: $0.15/M input, $0.60/M output. Actual tokens and provider billing may differ.')
Write-Host "Hard run budget: `$$MaxSpendUsd USD. Retrieval/indexing cost is excluded; this stage uses provider calls only for answer generation and judging."

if (-not $Run) {
    Write-Host "Preflight only. To run later after setting OPENAI_API_KEY, use: .\bench\longmemeval\run_full_answer_judge.ps1 -Run"
    exit 0
}
if ([string]::IsNullOrWhiteSpace($env:OPENAI_API_KEY) -or $env:OPENAI_API_KEY -eq 'local-test-only') {
    throw 'Set your real OPENAI_API_KEY in the environment before running. The key is never printed by this script.'
}
if ($estimate -gt $MaxSpendUsd) {
    throw "Estimated spend `$$estimate exceeds the configured hard budget `$$MaxSpendUsd; increase MaxSpendUsd only after reviewing the estimate."
}
$confirmation = Read-Host "Type RUN to approve up to `$$MaxSpendUsd USD"
if ($confirmation -cne 'RUN') {
    Write-Host 'Stopped before any provider call.'
    exit 0
}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$runName = 'full-500-answer-judge'
$runDir = Join-Path $here "runs\$runName"
$python = if ($env:PYTHON) { $env:PYTHON } else { 'python' }
$env:ANSWER_MODEL = $Model
$env:BENCH_BUDGET_USD = [string]$MaxSpendUsd

Write-Host 'Running the 500 answers sequentially; then the 500 judgments sequentially.'
& $python (Join-Path $here 'run.py') --all --name $runName --workers 1
if ($LASTEXITCODE -ne 0) { throw "Answer stage stopped with exit code $LASTEXITCODE. Rerun the same command to resume." }
& $python (Join-Path $here 'judge.py') $runDir --model $Model --workers 1
if ($LASTEXITCODE -ne 0) { throw "Judge stage stopped with exit code $LASTEXITCODE. Rerun the same command to resume." }
Write-Host "Completed answers and judging: $runDir"
