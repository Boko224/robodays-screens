@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem За PIN защита на управлението махни "rem" от следващия ред:
rem set PIN=1234
rem PIN само за съдиите (/judge) — могат да въвеждат резултати, но не управляват екраните:
rem set JUDGE_PIN=5678
rem Първото пускане: инсталира библиотеката за QR кодовете
if not exist node_modules\qrcode call npm install --no-fund --no-audit
node server.js
pause
