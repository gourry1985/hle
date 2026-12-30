@echo off
setlocal
cd /d "%~dp0"

set "PORT=8788"
set "NOOPEN=0"
if /i "%~1"=="--no-open" set "NOOPEN=1"

call :isUp
if not errorlevel 1 (
  echo [HLE] 启动页已经在运行：http://127.0.0.1:%PORT%/
  goto :ready
)

if not exist "node_modules\" (
  echo [HLE] 第一次运行，先安装依赖...
  call npm install
  if errorlevel 1 goto :failDep
)

echo [HLE] 正在启动本地服务，端口 %PORT%...
start "HLE launcher" cmd /c "npx tsx bench/scripts/launcher.ts --port %PORT%"

powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 60;$i++){ if(Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue){$ok=$true;break}; Start-Sleep -Milliseconds 500 }; if($ok){exit 0} else {exit 1}"
if errorlevel 1 goto :failStart

:ready
echo [HLE] 已就绪：http://127.0.0.1:%PORT%/
echo       题库页：http://127.0.0.1:%PORT%/datasets
echo       结果页：http://127.0.0.1:%PORT%/reader
if "%NOOPEN%"=="0" start "" "http://127.0.0.1:%PORT%/"
goto :end

:failDep
echo [HLE] 依赖没装成，先手动执行一次 npm install 再双击本文件。
goto :end

:failStart
echo [HLE] 30 秒内没有连上 %PORT%，看新弹出的那个窗口里写了什么报错。
goto :end

:isUp
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
exit /b %errorlevel%

:end
endlocal
