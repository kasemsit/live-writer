# Live Writer installer for Windows. Run from the unzipped release folder:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
# 1. installs the .vsix (the CSS theme ships inside it and switches on by itself)
# 2. copies the Claude Code hooks to %USERPROFILE%\.claude\hooks\
# 3. registers the hook in %USERPROFILE%\.claude\settings.json (other settings kept)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

# 1. extension
$vsix = Get-ChildItem -Path $here -Filter 'live-writer-*.vsix' | Select-Object -First 1
if (-not $vsix) { throw "No .vsix next to install.ps1" }
$code = Get-Command code -ErrorAction SilentlyContinue
if (-not $code) { $code = Get-Command code.cmd -ErrorAction SilentlyContinue }
if ($code) {
  # Windows PowerShell 5.1 turns redirected stderr into a terminating error under
  # 'Stop', and 'code' writes there when the old extension is not installed.
  $ErrorActionPreference = 'Continue'
  foreach ($old in 't-shoot.markdown-live-preview-editor', 'local.markdown-live-preview-editor-claude') { & $code.Source --uninstall-extension $old 2>$null | Out-Null }
  $ErrorActionPreference = 'Stop'
  & $code.Source --install-extension $vsix.FullName --force
} else {
  Write-Warning "VS Code 'code' command not found. Install $($vsix.Name) by hand: Extensions > ... > Install from VSIX."
}

# 2. hook script
$claude = Join-Path $env:USERPROFILE '.claude'
$hooks = Join-Path $claude 'hooks'
New-Item -ItemType Directory -Force -Path $hooks | Out-Null
foreach ($f in 'live-preview-selection.ps1', 'live-writer-rejections.ps1') {
  Copy-Item -Force (Join-Path $here "hooks\$f") (Join-Path $hooks $f)
}

# 3. register in settings.json (UTF-8 without BOM; idempotent). The rejection
# hook also runs after file tools, so Claude hears of a rejection mid-turn.
$settingsPath = Join-Path $claude 'settings.json'
$settings = if (Test-Path $settingsPath) { Get-Content -Raw -Encoding UTF8 $settingsPath | ConvertFrom-Json } else { [pscustomobject]@{} }
if (-not $settings.PSObject.Properties['hooks']) { $settings | Add-Member -NotePropertyName hooks -NotePropertyValue ([pscustomobject]@{}) }
$want = @(
  @{ event = 'UserPromptSubmit'; matcher = $null; script = 'live-preview-selection.ps1' },
  @{ event = 'UserPromptSubmit'; matcher = $null; script = 'live-writer-rejections.ps1' },
  @{ event = 'PostToolUse'; matcher = 'Read|Edit|MultiEdit|Write'; script = 'live-writer-rejections.ps1' }
)
$changed = $false
foreach ($w in $want) {
  if (-not $settings.hooks.PSObject.Properties[$w.event]) { $settings.hooks | Add-Member -NotePropertyName $w.event -NotePropertyValue @() }
  $existing = @($settings.hooks.($w.event))
  $base = [System.IO.Path]::GetFileNameWithoutExtension($w.script)
  $already = $existing | Where-Object { $_.hooks | Where-Object { $_.command -like "*$base*" } }
  if ($already) { continue }
  $cmd = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $hooks $w.script)`""
  $entry = [pscustomobject]@{ hooks = @([pscustomobject]@{ type = 'command'; shell = 'powershell'; command = $cmd; timeout = 5 }) }
  if ($w.matcher) { $entry | Add-Member -NotePropertyName matcher -NotePropertyValue $w.matcher }
  $settings.hooks.($w.event) = @($existing + $entry)
  $changed = $true
  Write-Host "Hook registered: $($w.event) $($w.script)"
}
if ($changed) {
  $json = $settings | ConvertTo-Json -Depth 32
  [System.IO.File]::WriteAllText($settingsPath, $json, (New-Object System.Text.UTF8Encoding $false))
} else {
  Write-Host "Hooks already registered in $settingsPath"
}

Write-Host ""
Write-Host "Done. Reload VS Code (Ctrl+Shift+P > Developer: Reload Window) and start a new Claude Code session."
Write-Host "Check: select text in a Live Preview, then this file should update:"
Write-Host "  $claude\live-preview-selection.json"
