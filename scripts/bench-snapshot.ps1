# Use the optimized Rust test executables from cargo test --lib --release --no-run.
# Prints one JSON object per fresh process, then a median / nearest-rank p95 summary.
param([Parameter(Mandatory)][string]$Baseline, [string]$Candidate)
$ErrorActionPreference = 'Stop'
$builds = @{ baseline = (Resolve-Path -LiteralPath $Baseline).Path }
if ($Candidate) { $builds.candidate = (Resolve-Path -LiteralPath $Candidate).Path }
$runs = foreach ($i in 1..10) {
    $order = if ($i % 2) { 'baseline', 'candidate' } else { 'candidate', 'baseline' }
    foreach ($label in $order) {
        if (!$builds.ContainsKey($label)) { continue }
        $info = [Diagnostics.ProcessStartInfo]::new($builds[$label])
        $info.Arguments = 'performance::large_library_baseline --exact --ignored --nocapture'
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardOutput = $true
        $process = [Diagnostics.Process]::Start($info)
        try {
            $output = $process.StandardOutput.ReadToEndAsync()
            $peak = 0
            while (!$process.WaitForExit(50)) {
                $process.Refresh()
                $peak = [Math]::Max([long]$peak, $process.PeakWorkingSet64)
            }
            if ($process.ExitCode -or $output.Result -notmatch '(?m)^MIMIKIT_BENCH (\{.*\})') {
                throw "Benchmark failed for $label, run $i"
            }
            $sample = $Matches[1] | ConvertFrom-Json
            $sample | Add-Member -NotePropertyMembers @{ peak_bytes = $peak; build = $label; run = $i }
            $sample
        } finally {
            $process.Dispose()
        }
    }
}
$runs | ForEach-Object { $_ | ConvertTo-Json -Compress }
foreach ($label in $builds.Keys) {
    $samples = $runs | Where-Object build -EQ $label
    foreach ($key in $samples[0].PSObject.Properties.Name) {
        if ($key -in 'build','run') { continue }
        $values = $samples.$key | Sort-Object
        "$label $key median=$(($values[4] + $values[5]) / 2) p95=$($values[9])"
    }
}
