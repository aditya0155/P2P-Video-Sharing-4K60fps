@echo off
setlocal
cd /d "%~dp0"
if not exist ".studio-runtime\pyaudiowpatch\__init__.py" (
    echo Preparing Windows speaker capture for this folder...
    python -m pip install --only-binary=:all: --target ".studio-runtime" PyAudioWPatch==0.2.12.9
    if errorlevel 1 goto failed
)
python windows_studio.py
if not errorlevel 1 exit /b 0
:failed
pause
exit /b 1
