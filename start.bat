@echo off
chcp 65001 >nul
echo.
echo ========================================
echo    門市排班系統 啟動中...
echo ========================================
echo.

cd /d "%~dp0"

where node >nul 2>&1
if %errorlevel% neq 0 (
  echo [錯誤] 找不到 Node.js，請先安裝 Node.js
  echo 下載網址: https://nodejs.org/
  pause
  exit /b 1
)

if not exist node_modules (
  echo 首次啟動，安裝套件中...
  npm install
  echo.
)

echo 系統啟動中，請稍候...
echo.
echo 管理員帳號: admin
echo 管理員密碼: admin123
echo.
echo 瀏覽器將自動開啟，若未開啟請手動前往:
echo http://localhost:3000
echo.
echo 關閉此視窗即可停止系統
echo ========================================
echo.

start "" "http://localhost:3000/login.html"
node --no-warnings server.js

pause
