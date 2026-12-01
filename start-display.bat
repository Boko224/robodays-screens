@echo off
rem Отваря дисплея в Chrome на цял екран (kiosk), със звук без нужда от клик.
rem Ако сървърът е на друг компютър, смени localhost с неговия IP.
set URL=http://localhost:3000/display?kiosk
set CHROME="%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist %CHROME% set CHROME="%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
start "" %CHROME% --kiosk --autoplay-policy=no-user-gesture-required --disable-session-crashed-bubble --noerrdialogs --user-data-dir="%TEMP%\robotics-display" %URL%
