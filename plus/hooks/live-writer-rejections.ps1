# Claude Code hook (Windows; UserPromptSubmit and PostToolUse): tell Claude which
# changes the user rejected in Live Writer's tracked changes (✗ / Reject all).
# Same behaviour as live-writer-rejections.py: each rejection is told once per
# session, only to sessions whose transcript names the file, for 6 hours, with a
# one-line notice (systemMessage) for the user.
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$claude = Join-Path $env:USERPROFILE '.claude'
$logPath = Join-Path $claude 'live-writer-rejections.json'
$sentPath = Join-Path $claude 'live-writer-rejections.sent.json'
$maxAgeMs = 6 * 3600 * 1000; $maxItems = 30; $maxChars = 8000

if (-not (Test-Path $logPath)) { exit 0 }
$hook = $null
try { $hook = [Console]::In.ReadToEnd() | ConvertFrom-Json } catch {}
$event = if ($hook -and $hook.hook_event_name) { "$($hook.hook_event_name)" } else { 'UserPromptSubmit' }
$session = if ($hook -and $hook.session_id) { "$($hook.session_id)" } else { '' }

try { $entries = @(Get-Content -Raw -Encoding UTF8 $logPath | ConvertFrom-Json) } catch { exit 0 }
$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$entries = @($entries | Where-Object { $_.id -and ($now - [int64]$_.time) -lt $maxAgeMs })

$sent = @{}
if (Test-Path $sentPath) {
  try {
    $obj = Get-Content -Raw -Encoding UTF8 $sentPath | ConvertFrom-Json
    foreach ($p in $obj.PSObject.Properties) { $sent[$p.Name] = @{ ids = @($p.Value.ids); time = [int64]$p.Value.time } }
  } catch {}
}
$seen = if ($session -and $sent.ContainsKey($session)) { @($sent[$session].ids) } else { @() }
$todo = @($entries | Where-Object { $seen -notcontains $_.id })
if ($todo.Count -eq 0) { exit 0 }

# The files the session's transcript names; all of them when it cannot be read.
$data = $null
if ($hook -and $hook.transcript_path) { try { $data = Get-Content -Raw -Encoding UTF8 $hook.transcript_path } catch {} }
$tell = @($todo | Where-Object {
  if ($null -eq $data) { return $true }
  $f = "$($_.file)"
  $data.Contains($f) -or $data.Contains($f.Replace('\', '\\'))
})

# Every entry looked at is settled for this session, told or not.
if ($session) {
  $sent[$session] = @{ ids = @($entries | ForEach-Object { $_.id }); time = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() }
  $keep = [ordered]@{}
  foreach ($e in ($sent.GetEnumerator() | Sort-Object { $_.Value.time } | Select-Object -Last 50)) { $keep[$e.Key] = $e.Value }
  try { [System.IO.File]::WriteAllText($sentPath, ($keep | ConvertTo-Json -Depth 4 -Compress), (New-Object System.Text.UTF8Encoding($false))) } catch {}
}
if ($tell.Count -eq 0) { exit 0 }

function Q($s) { return ("$s" | ConvertTo-Json -Compress) }
$lines = @()
foreach ($e in ($tell | Select-Object -First $maxItems)) {
  $item = "- $($e.file), line $($e.line): removed $(Q $e.removed), restored $(Q $e.restored). The line now reads: $(Q $e.context)"
  if ($e.saved -eq $false) { $item += ' (not saved yet: the file on disk may still hold the rejected text)' }
  $lines += $item
}
if ($tell.Count -gt $maxItems) { $lines += "- ... and $($tell.Count - $maxItems) more; re-read the files." }
$body = $lines -join "`n"
if ($body.Length -gt $maxChars) { $body = $body.Substring(0, $maxChars) + "`n- ... (cut; re-read the files)" }
$context = "The user REJECTED these changes in Live Writer's tracked changes (✗ / Reject all) and restored the earlier text. " +
  "If you made them, the user does not want them: do not make them again, and do not restore them because the file " +
  "no longer matches what you wrote. If you still think one is needed, ask the user first. " +
  "Re-read a file before editing it again.`n" + $body
$names = ($tell | ForEach-Object { Split-Path -Leaf "$($_.file)" } | Sort-Object -Unique) -join ', '
$plural = if ($tell.Count -ne 1) { 's' } else { '' }
$out = [ordered]@{
  systemMessage = "Live Writer: told Claude about $($tell.Count) rejected change$plural in $names"
  hookSpecificOutput = [ordered]@{ hookEventName = $event; additionalContext = $context }
}
Write-Output ($out | ConvertTo-Json -Depth 4 -Compress)
