@echo off
REM Starts the print agent and restarts it if it ever stops. Put a shortcut to this file in
REM  shell:startup  (press Win+R, type shell:startup) so it runs whenever the laptop starts.
cd /d "%~dp0"
:loop
node print-agent.js
timeout /t 5 >nul
goto loop
