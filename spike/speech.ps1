param([Parameter(Mandatory=$true)][ValidateSet('list','speak')][string]$Mode)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
    if ($Mode -eq 'list') {
        $voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { [pscustomobject]@{ name = $_.VoiceInfo.Name; culture = $_.VoiceInfo.Culture.Name } })
        ConvertTo-Json -InputObject $voices -Compress
    } else {
        $stream = [Console]::OpenStandardInput()
        $buffer = [byte[]]::new(8193)
        $total = 0
        while ($total -lt $buffer.Length) {
            $n = $stream.Read($buffer, $total, $buffer.Length - $total)
            if ($n -eq 0) { break }
            $total += $n
        }
        if ($total -gt 8192) { throw 'Input too large' }
        $json = [System.Text.UTF8Encoding]::new($false, $true).GetString($buffer, 0, $total)
        $payload = ConvertFrom-Json -InputObject $json
        if (($payload.text -isnot [string]) -or ($payload.voice -isnot [string]) -or [string]::IsNullOrWhiteSpace($payload.text) -or [string]::IsNullOrWhiteSpace($payload.voice) -or $payload.text.Length -gt 1200 -or $payload.voice.Length -gt 200) { throw 'Invalid input' }
        $synth.SelectVoice($payload.voice)
        $synth.Speak($payload.text)
    }
} finally { $synth.Dispose() }
