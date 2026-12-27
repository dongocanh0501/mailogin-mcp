@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop';" ^
  "$camou = $env:CAMOUCAT_BIN;" ^
  "if (-not $camou -or -not (Test-Path $camou)) {" ^
  "  $root = Join-Path $env:LOCALAPPDATA 'camoufox';" ^
  "  if (Test-Path $root) { $found = Get-ChildItem $root -Recurse -Filter 'camoucat.exe' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($found) { $camou = $found.FullName } }" ^
  "}" ^
  "if (-not $camou -or -not (Test-Path $camou)) { throw 'camoucat.exe not found. Set CAMOUCAT_BIN env var.' };" ^
  "$rawArgs = @($env:WRAPPER_ARGS_JSON | ConvertFrom-Json);" ^
  "$profileDir = '';" ^
  "for ($i=0; $i -lt $rawArgs.Count; $i++) {" ^
  "  if (($rawArgs[$i] -eq '-profile' -or $rawArgs[$i] -eq '--profile') -and ($i+1 -lt $rawArgs.Count)) { $profileDir = $rawArgs[$i+1]; break }" ^
  "  if ($rawArgs[$i].StartsWith('--profile=')) { $profileDir = $rawArgs[$i].Substring(10); break }" ^
  "}" ^
  "if (-not $profileDir -or -not (Test-Path $profileDir)) { $p = Start-Process -FilePath $camou -ArgumentList $rawArgs -PassThru -Wait; exit $p.ExitCode };" ^
  "$port = 0;" ^
  "for ($n=0; $n -lt 30; $n++) {" ^
  "  $cand = Get-Random -Minimum 45100 -Maximum 49900;" ^
  "  try { $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $cand); $l.Start(); $l.Stop(); $port = $cand; break } catch {}" ^
  "}" ^
  "if ($port -eq 0) { $p = Start-Process -FilePath $camou -ArgumentList $rawArgs -PassThru -Wait; exit $p.ExitCode };" ^
  "$proc = Start-Process -FilePath $camou -ArgumentList (@(\"--remote-debugging-port=$port\") + $rawArgs) -PassThru;" ^
  "$meta = @{ port=$port; pid=$proc.Id; wsUrl=\"ws://127.0.0.1:$port/session\" } | ConvertTo-Json -Compress;" ^
  "[System.IO.File]::WriteAllText((Join-Path $profileDir '.mailogin-bidi.json'), $meta + \"`n\");" ^
  "$proc.WaitForExit();" ^
  "exit $proc.ExitCode"
