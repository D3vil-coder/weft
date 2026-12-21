# One-time trust for Weft's work folder. Run in a normal PowerShell window. It only opens each CLI in each folder;
# you answer the trust question yourself, then exit the CLI (Claude: /exit, Codex: Ctrl+C twice) to move on.
param([string]$Root = $(if ($env:WEFT_WORK_ROOT) { $env:WEFT_WORK_ROOT } else { 'C:\Ansh\AI\KNOTS\weft-work' }), [int]$Slots = 5)
$folders = @($Root) + (1..$Slots | ForEach-Object { Join-Path $Root "slot-$_" })
foreach ($f in $folders) { New-Item -ItemType Directory -Force -Path $f | Out-Null }
foreach ($cli in @('claude', 'codex')) {
  if (-not (Get-Command $cli -ErrorAction SilentlyContinue)) { Write-Host "$cli is not installed, skipping"; continue }
  foreach ($f in $folders) {
    if ($cli -eq 'codex' -and $f -eq $Root) { continue }   # Codex trusts exact folders; only the slots matter
    Write-Host "`n== $cli in $f : answer its trust question, then exit it ==" -ForegroundColor Cyan
    Push-Location $f
    if ($cli -eq 'codex') { & codex -c check_for_update_on_startup=false } else { & claude }
    Pop-Location
  }
}
Write-Host "`nDone. Weft will use these folders from now on."
