# WebView2 ignores user-supplied test settings in elevated processes.
# Keep the browser and both apps at standard user integrity on the hosted VM.
param([switch]$Worker)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'The upgrade rehearsal requires a disposable GitHub-hosted Windows runner.'
}

# Each installation uses the real app ID. Use distinct profiles and working
# directories even though the two rehearsals share one optimized binary.
$direct = $env:MIMIKIT_DIRECT_101 -eq 'true'
$name = if ($direct) { 'MimikitTest101' } else { 'MimikitTest' }
if ($Worker) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($identity.Name -ne "$env:COMPUTERNAME\$name" -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Expected a standard test user.'
    }
    if ([Environment]::GetFolderPath('UserProfile') -ne $env:USERPROFILE -or
        (Split-Path $env:USERPROFILE -Leaf) -ne $name) { throw 'Unexpected test profile.' }
    $env:TEMP = $env:TMP = Join-Path $env:LOCALAPPDATA 'Temp'
    New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null
    $env:RUNNER_TEMP = $PWD.Path
    $env:GITHUB_STEP_SUMMARY = Join-Path $PWD 'summary.md'
    node scripts/validate-upgrade.mjs *> check.log
    exit $LASTEXITCODE
}

$work = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP "upgrade-$name")
$password = ConvertTo-SecureString ("Aa1!" + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
$user = New-LocalUser -Name $name -Password $password
try {
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    icacls $work.FullName /grant "${name}:(OI)(CI)M"
    if ($LASTEXITCODE) { throw 'Cannot grant access to the disposable fixture directory.' }
    foreach ($path in @('scripts', 'docs/first-export', 'src-tauri/icons', 'src-tauri/target/release')) {
        New-Item -ItemType Directory -Path (Join-Path $work $path) | Out-Null
    }
    Copy-Item scripts/validate-upgrade.* "$work/scripts/"
    Copy-Item scripts/upgrade-baselines.mjs "$work/scripts/"
    Copy-Item -Recurse docs/first-export/harbor-props "$work/docs/first-export/"
    Copy-Item src-tauri/icons/32x32.png "$work/src-tauri/icons/"
    Copy-Item src-tauri/tauri.conf.json "$work/src-tauri/"
    Copy-Item src-tauri/target/release/mimikit.exe "$work/src-tauri/target/release/"
    $credential = [pscredential]::new(".\$name", $password)
    # Set these before PowerShell starts. Otherwise Windows can cache the
    # administrator's AppData paths even after loading the test user's profile.
    $homeDir = Join-Path (Split-Path $env:USERPROFILE -Parent) $name
    $environment = @{
        USERNAME = $name
        USERPROFILE = $homeDir
        APPDATA = "$homeDir\AppData\Roaming"
        LOCALAPPDATA = "$homeDir\AppData\Local"
        TEMP = $work.FullName
        TMP = $work.FullName
        MIMIKIT_RELEASE_REF = $env:MIMIKIT_RELEASE_REF
        MIMIKIT_LEGACY = $env:MIMIKIT_LEGACY
        MIMIKIT_DIRECT_101 = $env:MIMIKIT_DIRECT_101
    }
    $process = Start-Process -FilePath "$PSHOME/pwsh.exe" -Credential $credential -LoadUserProfile `
        -Environment $environment `
        -RedirectStandardError "$work/worker.err" `
        -WindowStyle Hidden -WorkingDirectory $work.FullName -Wait -PassThru `
        -ArgumentList '-NoProfile', '-NonInteractive', '-File', 'scripts/validate-upgrade.ps1', '-Worker'
    Get-Content "$work/worker.err"
    if (Test-Path "$work/check.log") { Get-Content "$work/check.log" }
    if ($process.ExitCode) { throw "Upgrade rehearsal failed ($($process.ExitCode))." }
    Get-Content "$work/summary.md" | Add-Content $env:GITHUB_STEP_SUMMARY
} finally {
    Remove-LocalUser -InputObject $user
}
