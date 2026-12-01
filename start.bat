@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem За PIN защита на управлението махни "rem" от следващия ред:
rem set PIN=1234
node server.js
pause
