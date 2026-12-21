$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$envFile = Join-Path $root '.env'
$mediaTools = Join-Path $root 'tools\mediamtx'
$mediaExe = Join-Path $mediaTools 'mediamtx.exe'
$mediaVersion = 'v1.22.1'
$archiveName = "mediamtx_$($mediaVersion)_windows_amd64.zip"
$archivePath = Join-Path $mediaTools $archiveName
$archiveUrl = "https://github.com/bluenviron/mediamtx/releases/download/$mediaVersion/$archiveName"
$archiveSha256 = '6E089BAB90E6BC95AC1493665935C27C6F0C317DF085785F14ED704C366B80A2'
$appProcess = $null

function Test-PortAvailable {
  param([int]$Port)
  $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
  try {
    $listener.Start()
    return $true
  } catch {
    return $false
  } finally {
    if ($listener.Server.IsBound) { $listener.Stop() }
  }
}

function Wait-ForPort {
  param(
    [int]$Port,
    [System.Diagnostics.Process]$Process,
    [string]$ServiceName
  )
  for ($attempt = 0; $attempt -lt 40; $attempt += 1) {
    if ($Process.HasExited) { throw "$ServiceName encerrou antes de ficar pronto." }
    $client = [System.Net.Sockets.TcpClient]::new()
    try {
      $client.Connect('127.0.0.1', $Port)
      return
    } catch {
      Start-Sleep -Milliseconds 250
    } finally {
      $client.Dispose()
    }
  }
  throw "$ServiceName não abriu a porta $Port."
}

if (!(Get-Command node -ErrorAction SilentlyContinue) -or !(Get-Command npm -ErrorAction SilentlyContinue)) {
  throw 'Instale o Node.js 22 ou superior antes de iniciar.'
}
if (!(Test-Path -LiteralPath $envFile)) {
  throw 'Arquivo .env não encontrado. Copie .env.example para .env e configure as senhas e tokens.'
}

foreach ($line in Get-Content -LiteralPath $envFile) {
  if ($line -match '^\s*([^#=]+?)\s*=\s*(.*)$') {
    $name = $matches[1].Trim()
    $value = $matches[2].Trim()
    if ($value.Length -ge 2 -and (
      ($value.StartsWith('"') -and $value.EndsWith('"')) -or
      ($value.StartsWith("'") -and $value.EndsWith("'"))
    )) {
      $value = $value.Substring(1, $value.Length - 2)
    }
    [Environment]::SetEnvironmentVariable($name, $value, 'Process')
  }
}

$requiredSecrets = @('DASHBOARD_PASSWORD', 'DJI_RTMP_TOKEN', 'MTX_VIEWER_PASSWORD')
foreach ($name in $requiredSecrets) {
  $value = [Environment]::GetEnvironmentVariable($name, 'Process')
  if ([string]::IsNullOrWhiteSpace($value) -or $value.StartsWith('troque-', [StringComparison]::OrdinalIgnoreCase)) {
    throw "Configure um valor secreto real para $name no arquivo .env."
  }
}
if ($env:DASHBOARD_PASSWORD.Length -lt 12) {
  throw 'DASHBOARD_PASSWORD precisa ter pelo menos 12 caracteres.'
}
if (!$env:PORT) { $env:PORT = '3000' }
$port = [int]$env:PORT
if ($port -lt 1 -or $port -gt 65535) { throw 'PORT deve ser uma porta válida.' }
$recordingsDir = $env:RECORDINGS_DIR
if (!$recordingsDir) { $recordingsDir = Join-Path $root 'recordings' }
$env:RECORDINGS_DIR = $recordingsDir
$env:MTX_RECORDPATH = Join-Path $recordingsDir '%path\%Y-%m-%d_%H-%M-%S-%f'
$env:HOST = '127.0.0.1'
$env:MEDIA_CONTROL_ENABLED = 'true'
$env:VITE_LOCAL_PANEL = 'true'
$env:MEDIAMTX_EXECUTABLE = $mediaExe
$env:MEDIAMTX_CONFIG = Join-Path $root 'mediamtx.yml'
$env:MTX_HLSADDRESS = '127.0.0.1:8888'
$env:MTX_APIADDRESS = '127.0.0.1:9997'
$ffmpegName = $env:FFMPEG_EXECUTABLE
if (!$ffmpegName) { $ffmpegName = 'ffmpeg' }
$ffmpegCommand = Get-Command $ffmpegName -ErrorAction SilentlyContinue
$ffmpegPath = if ($ffmpegCommand) { $ffmpegCommand.Source }
if (!$ffmpegPath -and !$env:FFMPEG_EXECUTABLE) {
  $wingetPackageRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  $wingetPackage = Get-ChildItem -LiteralPath $wingetPackageRoot -Directory -Filter 'Gyan.FFmpeg.Shared*' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1
  if ($wingetPackage) {
    $ffmpegPath = (Get-ChildItem -LiteralPath $wingetPackage.FullName -File -Filter 'ffmpeg.exe' -Recurse |
      Select-Object -First 1).FullName
  }
}
if (!$ffmpegPath) {
  throw 'Instale o FFmpeg para Windows e adicione ffmpeg.exe ao PATH antes de iniciar as variantes HLS.'
}
$env:FFMPEG_EXECUTABLE = $ffmpegPath
$env:HLS_TRANSCODE = 'true'
$env:HLS_CACHE_DIR = Join-Path $root 'hls-cache'

foreach ($portToCheck in @($port)) {
  if (!(Test-PortAvailable -Port $portToCheck)) {
    throw "A porta $portToCheck já está em uso. Feche o serviço que está usando essa porta e tente novamente."
  }
}

New-Item -ItemType Directory -Path $mediaTools -Force | Out-Null
if (!(Test-Path -LiteralPath $mediaExe)) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Write-Host "Baixando MediaMTX $mediaVersion do release oficial..."
  Invoke-WebRequest -Uri $archiveUrl -OutFile $archivePath
  $actualHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash
  if ($actualHash -ne $archiveSha256) {
    Remove-Item -LiteralPath $archivePath -Force
    throw 'A verificação SHA-256 do MediaMTX falhou; o arquivo baixado foi descartado.'
  }
  Expand-Archive -LiteralPath $archivePath -DestinationPath $mediaTools -Force
  Remove-Item -LiteralPath $archivePath -Force
  if (!(Test-Path -LiteralPath $mediaExe)) {
    throw "O arquivo mediamtx.exe não foi encontrado no release baixado."
  }
}

New-Item -ItemType Directory -Path $recordingsDir -Force | Out-Null
Push-Location $root
try {
  if (!(Test-Path -LiteralPath (Join-Path $root 'node_modules'))) {
    npm ci
    if ($LASTEXITCODE -ne 0) { throw 'Não foi possível instalar as dependências do painel.' }
  }
  npm run build
  if ($LASTEXITCODE -ne 0) { throw 'Não foi possível compilar o painel.' }

  Write-Host 'Iniciando o painel local. Use o botao do painel para testar as portas e iniciar o MediaMTX.'
  $appProcess = Start-Process -FilePath (Get-Command node).Source -ArgumentList 'server.js' -WorkingDirectory $root -NoNewWindow -PassThru
  Wait-ForPort -Port $port -Process $appProcess -ServiceName 'Painel web'
  Start-Process "http://localhost:$port"
  Write-Host "Painel pronto em http://localhost:$port"

  while (!$appProcess.HasExited) {
    Start-Sleep -Seconds 1
  }
  throw 'O processo do painel foi encerrado.'
} finally {
  if ($null -ne $appProcess -and !$appProcess.HasExited) {
    try {
      $loginBody = @{ username = $env:DASHBOARD_USER; password = $env:DASHBOARD_PASSWORD } | ConvertTo-Json -Compress
      $loginResponse = Invoke-WebRequest -Method Post -Uri "http://127.0.0.1:$port/api/login" -ContentType 'application/json' -Body $loginBody -UseBasicParsing
      $sessionCookie = ($loginResponse.Headers['Set-Cookie'] -split ';')[0]
      Invoke-WebRequest -Method Post -Uri "http://127.0.0.1:$port/api/media/stop" -Headers @{ Cookie = $sessionCookie } -UseBasicParsing | Out-Null
    } catch {
      Write-Warning 'Nao foi possivel pedir ao painel para encerrar o MediaMTX; confira se o processo foi encerrado.'
    }
    Stop-Process -Id $appProcess.Id -ErrorAction SilentlyContinue
  }
  Pop-Location
}
