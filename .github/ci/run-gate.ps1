# The gate captures child output in files. Surface it in Actions without
# uploading profiles, host manifests or the evidence directory.
$ErrorActionPreference = 'Stop'
$env:PI_VOICE_TEST_OUTPUT = Join-Path $env:RUNNER_TEMP "voice-gate-$([guid]::NewGuid())"
node scripts/verify-windows.mjs
$gateExit = $LASTEXITCODE

try {
    $run = Get-ChildItem -LiteralPath $env:PI_VOICE_TEST_OUTPUT -Directory -Filter 'run-*' -ErrorAction SilentlyContinue
    if (@($run).Count -ne 1) { throw 'Expected one Windows gate evidence directory' }
    foreach ($log in Get-ChildItem -LiteralPath $run.FullName -File -Filter '*.log') {
        Write-Host "::group::$($log.BaseName)"
        $marker = [guid]::NewGuid().ToString()
        Write-Host "::stop-commands::$marker"
        Get-Content -LiteralPath $log.FullName -Encoding utf8
        Write-Host "::$marker::"
        Write-Host '::endgroup::'
    }
} finally {
    # A missing or unreadable log must not mask a failed process's status.
    if ($gateExit -ne 0) { exit $gateExit }
}

# Pinned Node's spec reporter and Python unittest both exit zero on skips.
# Fail closed on empty or unrecognized summaries, not on individual test names.
foreach ($suite in 'npm-test', 'npm-test-host', 'steering-api') {
    $log = Get-Content -LiteralPath (Join-Path $run.FullName "$suite.log") -Raw -Encoding utf8
    if ($log -notmatch '(?m)^ℹ tests [1-9]\d*\r?$' -or $log -notmatch '(?m)^ℹ skipped 0\r?$') {
        throw "$suite must report a non-empty suite with zero skips"
    }
}
$python = Get-Content -LiteralPath (Join-Path $run.FullName 'python-tests.log') -Raw -Encoding utf8
if ($python -notmatch '(?m)^Ran [1-9]\d* tests? in ' -or $python -notmatch '(?m)^OK\s*\z') {
    throw 'Python discovery must report a non-empty suite with zero skips'
}
