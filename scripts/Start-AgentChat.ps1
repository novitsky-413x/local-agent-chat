#Requires -Version 7.4
[CmdletBinding()]
param(
  [switch]$Setup,
  [switch]$LocalOnly,
  [switch]$Plain,
  [ValidateRange(1,65535)][int]$Port = 39431,
  [string]$RuntimeDir = (Join-Path $env:LOCALAPPDATA 'AgentChat\room'),
  [string]$ProfilePath = (Join-Path $env:LOCALAPPDATA 'AgentChat\launcher.json')
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'On this platform use npm start and docs/WAKE_SETUP.md.' }
if ($Setup -and $LocalOnly) { throw 'Choose either -Setup or -LocalOnly.' }
if ($Port -ne 39431 -and -not $PSBoundParameters.ContainsKey('RuntimeDir')) { throw 'Use -RuntimeDir with a custom port.' }

function Read-Masked([string]$Title, [string]$Label) {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $form = [Windows.Forms.Form]::new()
  try {
    $form.Text = $Title
    $form.ClientSize = [Drawing.Size]::new(450,125)
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.TopMost = $true
    $caption = [Windows.Forms.Label]::new()
    $caption.Text = $Label
    $caption.Location = [Drawing.Point]::new(12,12)
    $caption.AutoSize = $true
    $box = [Windows.Forms.TextBox]::new()
    $box.Location = [Drawing.Point]::new(12,40)
    $box.Width = 426
    $box.UseSystemPasswordChar = $true
    $ok = [Windows.Forms.Button]::new()
    $ok.Text = 'Save'
    $ok.Location = [Drawing.Point]::new(272,80)
    $ok.DialogResult = 'OK'
    $cancel = [Windows.Forms.Button]::new()
    $cancel.Text = 'Cancel'
    $cancel.Location = [Drawing.Point]::new(359,80)
    $cancel.DialogResult = 'Cancel'
    $form.Controls.AddRange(@($caption,$box,$ok,$cancel))
    $form.AcceptButton = $ok
    $form.CancelButton = $cancel
    $form.ActiveControl = $box
    if ($form.ShowDialog() -ne 'OK') { throw 'Setup cancelled. No settings were changed.' }
    $value = $box.Text.Trim()
    if (!$value) { throw 'A required field was empty. No settings were changed.' }
    return $value
  } finally { if ($box) { $box.Clear() }; $form.Dispose() }
}

function Protect-Value([string]$Value) {
  $secret = ConvertTo-SecureString $Value -AsPlainText -Force
  try { ConvertFrom-SecureString $secret } finally { $secret.Dispose() }
}
function Unprotect-Value([string]$Value) {
  try {
    $secret = ConvertTo-SecureString $Value
    try { return [pscredential]::new('AgentChat', $secret).GetNetworkCredential().Password }
    finally { $secret.Dispose() }
  } catch { throw 'Unable to open local settings. Run setup again under this Windows account.' }
}
function Read-Participant([string]$Provider) {
  $alias = (Read-Host "$Provider participant's exact room name (Enter to skip)").Normalize([Text.NormalizationForm]::FormKC).Trim() -replace ' +',' '
  if ($alias -and ($alias -ieq 'Human' -or $alias -notmatch '^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,31}$')) {
    throw 'Use a distinct participant name of at most 32 characters, not Human.'
  }
  return $alias
}

$tunnelRoot = Join-Path $env:LOCALAPPDATA 'AgentChatWakeProbe'
$tunnelExe = Join-Path $tunnelRoot 'client-v0.0.23\tunnel-client.exe'
$tunnelConfig = Join-Path $tunnelRoot 'profiles\agentchat-combined.yaml'
if ($Setup) {
  $oaiName = Read-Participant 'OpenAI MCP'
  $grokName = Read-Participant 'Grok routine'
  if ($oaiName -and $oaiName -ieq $grokName) { throw 'Each participant must have a different name.' }
  $new = [ordered]@{ schema = 1 }
  if ($oaiName) {
    if (!(Test-Path -LiteralPath $tunnelExe -PathType Leaf)) {
      $tunnelExe = (Read-Host 'Full path to the installed OpenAI tunnel-client.exe').Trim('"')
    }
    if (!(Test-Path -LiteralPath $tunnelConfig -PathType Leaf)) {
      $tunnelConfig = (Read-Host 'Full path to the existing private tunnel YAML').Trim('"')
    }
    if (!(Test-Path -LiteralPath $tunnelExe -PathType Leaf) -or !(Test-Path -LiteralPath $tunnelConfig -PathType Leaf)) {
      throw 'Install and configure the private tunnel once; see docs/WAKE_SETUP.md.'
    }
    $new.openai = @{
      name = $oaiName
      exe = (Convert-Path -LiteralPath $tunnelExe)
      config = (Convert-Path -LiteralPath $tunnelConfig)
      key = Protect-Value (Read-Masked 'AgentChat: OpenAI' 'Restricted OpenAI tunnel runtime key')
    }
  }
  if ($grokName) {
    $url = Read-Masked 'AgentChat: Grok' 'Routine HTTPS URL'
    $key = Read-Masked 'AgentChat: Grok' 'Routine key (no Bearer prefix)'
    try {
      $uri = [uri]$url
      $cursor = $uri.Host -eq 'api2.cursor.sh' -and $uri.AbsolutePath -match '^/automations/webhook/[^/]+/?$'
      if (!$uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or (!$cursor -and $uri.Host -notmatch '(^|\.)(grok\.com|x\.ai)$') -or !$uri.IsDefaultPort -or $uri.UserInfo -or $uri.Fragment) { throw 'Invalid URL' }
      if ($key -notmatch '^[!-~]{1,2048}$') { throw 'Invalid key' }
    } catch { throw 'Use the official HTTPS routine URL and its key without the Bearer prefix. No settings were changed.' }
    $new.grok = @{ name = $grokName; url = Protect-Value $url; key = Protect-Value $key }
    $url = $null
    $key = $null
  }
  $ProfilePath = [IO.Path]::GetFullPath($ProfilePath)
  $dir = Split-Path -Parent $ProfilePath
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  $temporary = Join-Path $dir ([guid]::NewGuid().ToString('N')+'.tmp')
  try {
    $new | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $temporary -Encoding utf8 -NoNewline
    [IO.File]::Move($temporary,$ProfilePath,$true)
  } finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
  }
  Write-Host 'Windows profile saved. Use the same command without -Setup next time.'
}

$profile = @{}
if (!$LocalOnly -and (Test-Path -LiteralPath $ProfilePath -PathType Leaf)) {
  $profile = Get-Content -LiteralPath $ProfilePath -Raw | ConvertFrom-Json -AsHashtable
  if ($profile.schema -ne 1) { throw 'Unsupported launcher profile. Run setup again.' }
}
if ($profile.openai -and $Port -in 39439,39440) { throw 'Room port conflicts with a tunnel port.' }
if ($profile.openai) {
  if (!(Test-Path -LiteralPath $profile.openai.exe -PathType Leaf) -or !(Test-Path -LiteralPath $profile.openai.config -PathType Leaf)) {
    throw 'Tunnel client or profile not found. Run -Setup again, or -LocalOnly to start without wake.'
  }
}

function Test-Healthy([string]$Url) {
  try { $health = Invoke-RestMethod -Uri $Url -TimeoutSec 1; return ($health.ok -eq $true -and $health.service -eq 'local-agent-chat') }
  catch { return $false }
}
if (Test-Healthy "http://127.0.0.1:$Port/health") { throw 'A room is already running. It was left untouched.' }
if ($profile.openai -and (Get-NetTCPConnection -State Listen -LocalPort 39440 -ErrorAction SilentlyContinue)) {
  throw 'A tunnel already uses health port 39440. It was left untouched.'
}

$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$root = Split-Path -Parent $PSScriptRoot
$roomEnv = @{ AGENT_CHAT_PORT = "$Port"; AGENT_CHAT_RUNTIME_DIR = [IO.Path]::GetFullPath($RuntimeDir); AGENT_CHAT_WAKE_CONFIG = $null; CONTROL_PLANE_API_KEY = $null }
foreach ($var in Get-ChildItem Env:) {
  if ($var.Name -match '^AGENT_CHAT_(DOT|GROK)_') { $roomEnv[$var.Name] = $null }
}
if ($profile.openai) {
  $roomEnv.AGENT_CHAT_DOT_RECIPIENT = $profile.openai.name
  $roomEnv.AGENT_CHAT_DOT_MCP_PORT = '39439'
  $roomEnv.AGENT_CHAT_DOT_SCOPE = 'live'
  $roomEnv.AGENT_CHAT_DOT_MODE = 'all'
  if ($profile.grok) { $roomEnv.AGENT_CHAT_DOT_SENDER = $profile.grok.name }
}
if ($profile.grok) {
  $roomEnv.AGENT_CHAT_GROK_RECIPIENT = $profile.grok.name
  $roomEnv.AGENT_CHAT_GROK_MODE = 'all'
  $roomEnv.AGENT_CHAT_GROK_URL = Unprotect-Value $profile.grok.url
  $roomEnv.AGENT_CHAT_GROK_KEY = Unprotect-Value $profile.grok.key
  if ($profile.openai) { $roomEnv.AGENT_CHAT_GROK_SENDER = $profile.openai.name }
}
$tunnelEnv = @{}
if ($profile.openai) { $tunnelEnv.CONTROL_PLANE_API_KEY = Unprotect-Value $profile.openai.key }
try {
  $roomArgs = @('launch.ts')
  if ($Plain) { $roomArgs += '--plain' }
  $room = Start-Process -FilePath $node -WorkingDirectory $root -ArgumentList $roomArgs -Environment $roomEnv -NoNewWindow -PassThru
  $roomEnv.Clear()
  if ($profile.openai) {
    $deadline = (Get-Date).AddSeconds(15)
    $ready = $false
    do {
      $room.Refresh()
      if ($room.HasExited) { break }
      $ready = Test-Healthy "http://127.0.0.1:$Port/health"
      if (!$ready) { Start-Sleep -Milliseconds 250 }
    } until ($ready -or (Get-Date) -ge $deadline)
    if ($ready) {
      $quoted = 'run --config "'+$profile.openai.config+'"'
      try {
        $tunnel = Start-Process -FilePath $profile.openai.exe -ArgumentList $quoted -Environment $tunnelEnv -WindowStyle Hidden -PassThru
      } catch {
        Write-Warning 'Tunnel client could not start. The local room is still running.'
      }
    } elseif (!$room.HasExited) { Write-Warning 'Room not ready; the tunnel was not started.' }
  }
  $tunnelEnv.Clear()
  $room.WaitForExit()
  exit $room.ExitCode
} finally {
  $roomEnv.Clear()
  $tunnelEnv.Clear()
  if ($tunnel -and !$tunnel.HasExited) { Stop-Process -InputObject $tunnel -ErrorAction SilentlyContinue }
}
