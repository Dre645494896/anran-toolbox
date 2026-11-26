@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoLogo -NoProfile -STA -Command "$ErrorActionPreference='Stop'; try { $key=([string](Get-Clipboard -Raw)).Trim(); if ($key -cnotmatch '^sk-[A-Za-z0-9_-]{12,}$') { Write-Host 'Clipboard does not contain a full Muze AI API key. Nothing was saved.'; exit 2 }; $path=Join-Path (Get-Location).Path '.env'; if (Test-Path -LiteralPath $path) { Write-Host 'Local .env already exists. Nothing was overwritten.'; exit 3 }; $bytes=[Text.Encoding]::UTF8.GetBytes(('MUZE_API_KEY='+$key+[Environment]::NewLine+'PORT=3000'+[Environment]::NewLine)); $file=[IO.File]::Open($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None); try { $file.Write($bytes,0,$bytes.Length) } finally { $file.Dispose() }; Write-Host 'Muze AI key saved locally. Close this window.' } catch { Write-Host 'Could not read the desktop clipboard or save the local config.'; exit 1 }"
pause
