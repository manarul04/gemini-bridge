@echo off
rem setup.bat - pasang gemini-bridge di PC baru.
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js belum terpasang. Install dulu dari https://nodejs.org lalu jalankan lagi.
  pause
  exit /b 1
)

echo [1/3] npm install ...
call npm install --no-fund --no-audit
if errorlevel 1 (
  echo npm install gagal.
  pause
  exit /b 1
)

echo [2/3] Login Google - jendela Edge terbuka, sign-in sekali.
node bridge.mjs login

echo [3/3] Gambar tes ...
node bridge.mjs gen "tes setup: kucing oranye duduk di dekat jendela" --out setup-tes.png
if errorlevel 1 (
  echo Tes gambar gagal - cek logs\fail-*.png
  pause
  exit /b 1
)

echo Selesai. Gambar tes: images\setup-tes.png
pause