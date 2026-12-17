# Exercise only the fixed local demo. This script starts no services.
[CmdletBinding()]
param([ValidateSet('direct','mcp')][string]$Mode='direct')
$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8936'
$session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
function Invoke-TracePilotDemo([string]$Path, [hashtable]$Payload) {
    $options = @{
        Uri="$base/v1/$Path"; WebSession=$session; MaximumRedirection=0; TimeoutSec=30
    }
    if ($Payload) {
        $options.Method='POST'
        $options.Headers=@{'Idempotency-Key'=[guid]::NewGuid().ToString('N')}
        $options.ContentType='application/json'
        $options.Body=($Payload|ConvertTo-Json -Compress)
    }
    Invoke-RestMethod @options
}
$null = Invoke-TracePilotDemo 'demo' @{name='developer'}
try {
    $actor = Invoke-TracePilotDemo 'me'
    if (-not $actor.demo -or $actor.live -or $actor.user.name -ne 'developer') { throw 'Only the offline exercise environment is supported' }
    foreach ($scenario in 'timeout','pool','rate','release','empty') {
        $new = Invoke-TracePilotDemo 'runs?service=gateway' @{ source='monitor'; mode=$Mode; live=$false; case=$scenario }
        $deadline = [datetime]::UtcNow.AddSeconds(70)
        do {
            Start-Sleep -Milliseconds 300
            $task = Invoke-TracePilotDemo ("runs/"+$new.run_id+"?service=gateway")
        } while ($task.status -in 'queued','running' -and [datetime]::UtcNow -lt $deadline)
        if ($task.status -ne 'succeeded' -or $task.profile.source -ne 'monitor') { throw "Task $scenario failed: $($task.status)" }
        $ids = @($task.report.refs)
        if ($scenario -eq 'empty') {
            if ($task.report.status -ne 'insufficient') { throw 'Empty incident must be inconclusive' }
        } else {
            $selected = @($task.evidence | Where-Object { $_.id -in $ids })
            $log = @($selected | Where-Object { $_.id -match '^L\d+$' })
            $span = @($selected | Where-Object { $_.id -match '^T\d+$' })
            if ($task.report.status -ne 'hypothesis' -or $log.Count -ne 1 -or $span.Count -ne 1 -or
                -not $log[0].trace_id -or $log[0].trace_id -ne $span[0].trace_id -or
                $ids -notcontains 'M1' -or $ids -notcontains 'K1' -or
                ($scenario -eq 'release' -and $ids -notcontains 'C1')) { throw "Missing correlated evidence for $scenario" }
            foreach ($item in $selected) {
                if ($item.id -like 'K*') { continue }
                $at=[DateTimeOffset]::Parse($item.at)
                if ($at -lt [DateTimeOffset]::Parse($task.window_start) -or $at -ge [DateTimeOffset]::Parse($task.window_end)) { throw 'Outside time window' }
            }
        }
        [pscustomobject]@{Case=$scenario;Run=$task.run_id;Status=$task.report.status;Refs=($ids -join ',')}
    }
} finally {
    $null = Invoke-TracePilotDemo 'logout' @{end=$true}
}
