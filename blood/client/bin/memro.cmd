@echo off
rem Copyright 2026 Memro (https://memro.co), subal@memro.co
rem SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
if not "%~2"=="--local-json" goto fallback
if not exist "%~dp0memro-client.exe" goto fallback
"%~dp0memro-client.exe" %*
if not errorlevel 1 exit /b 0
:fallback
node "%~dp0..\fallback.mjs" %*
