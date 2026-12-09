param(
    [Parameter(Mandatory = $true)] [string] $Kubeconfig,
    [string] $ApiUrl = 'http://127.0.0.1:8093',
    [ValidateRange(30, 900)] [int] $TimeoutSeconds = 180
)
$ErrorActionPreference = 'Stop'

function Invoke-Kube {
    $result = & kubectl --kubeconfig $Kubeconfig -n jieshou-logistics @args
    if ($LASTEXITCODE -ne 0) { throw "kubectl failed: $($args -join ' ')" }
    return $result
}

function Read-Cluster {
    return Invoke-Kube get cluster jieshou-db -o json | ConvertFrom-Json
}

function Send-Order([string] $Key, [string] $Body) {
    return Invoke-RestMethod -Uri "$ApiUrl/api/orders" -Method Post -Headers @{
        Authorization = "Bearer $token"
        'Idempotency-Key' = $Key
    } -ContentType 'application/json; charset=utf-8' -Body $Body -TimeoutSec 5
}

if ((Invoke-Kube config current-context) -ne 'kind-jieshou-ha') {
    throw 'Run this drill against the dedicated kind-jieshou-ha cluster.'
}
$cluster = Read-Cluster
if ($cluster.status.readyInstances -ne 3) { throw 'All three PostgreSQL instances must be ready before the drill.' }
$ready = Invoke-WebRequest -UseBasicParsing "$ApiUrl/readyz" -TimeoutSec 5
if ($ready.StatusCode -ne 204) { throw 'The API must be ready before the drill.' }

$batch = 'failover-' + [Guid]::NewGuid().ToString('N')
$token = & kubectl --kubeconfig $Kubeconfig -n jieshou-logistics exec deploy/jieshou-logistics -- /logistics issue-token $batch erp
if ($LASTEXITCODE -ne 0 -or !$token) { throw 'Could not issue the test account token.' }
$order = @{id = $batch; revision = 1; product = 'fertilizer'; formula_version = 'test-v1'; formula = '15-15-15'; total_kg = 1000}
$body = $order | ConvertTo-Json -Compress
$initial = Send-Order "$batch-first" $body
if ($initial.id -ne $batch -or $initial.revision -ne 1) { throw 'The initial order was not acknowledged.' }

$primary = $cluster.status.currentPrimary
$null = Invoke-Kube delete pod $primary --wait=false
$elapsed = [Diagnostics.Stopwatch]::StartNew()
$promoted = ''
$readGap = $false
$lastError = ''
while ($elapsed.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
    $cluster = Read-Cluster
    try { $null = Invoke-WebRequest -UseBasicParsing "$ApiUrl/readyz" -TimeoutSec 3 } catch { $readGap = $true }
    if ($cluster.status.currentPrimary -and $cluster.status.currentPrimary -ne $primary) {
        $promoted = $cluster.status.currentPrimary
        try {
            $replay = Send-Order "$batch-first" $body
            if ($replay.id -ne $batch -or $replay.revision -ne 1) { throw 'The replay returned an unexpected result.' }
            $order.revision = 2
            $next = Send-Order "$batch-after" ($order | ConvertTo-Json -Compress)
            if ($next.id -ne $batch -or $next.revision -ne 2) { throw 'The new primary did not persist the write.' }
            # The application must reject stale ERP revisions even with fresh idempotency keys.
            try { $null = Send-Order "$batch-stale" $body; throw 'Stale revision was accepted.' }
            catch {
                if ($null -eq $_.Exception.Response -or [int] $_.Exception.Response.StatusCode -ne 409) { throw }
            }
            [pscustomobject] @{OldPrimary=$primary; NewPrimary=$promoted; VerifiedSeconds=[math]::Round($elapsed.Elapsed.TotalSeconds, 1); ReadinessInterruptionObserved=$readGap}
            return
        } catch {
            $lastError = $_.Exception.Message
        }
    }
    Start-Sleep -Seconds 2
}
throw "Failover drill timed out. Promoted instance: $promoted. Last error: $lastError"
