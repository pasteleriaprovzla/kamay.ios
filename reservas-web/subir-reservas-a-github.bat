@echo off
chcp 65001 >nul
setlocal EnableExtensions

cd /d "%~dp0"

echo ==================================================
echo   WEB RESERVAS - Subir a GitHub (1-Click)
echo ==================================================
echo.

where git >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Git no esta instalado o no esta en el PATH.
    pause
    exit /b 1
)

where gh >nul 2>&1
if not errorlevel 1 (
    gh auth setup-git >nul 2>&1
)

if exist ".git" goto :CHECK_REMOTE

echo [1/4] Configuracion inicial de Git (solo se hace una vez)...
git init -b main
if errorlevel 1 (
    echo [ERROR] No se pudo inicializar Git.
    pause
    exit /b 1
)

where gh >nul 2>&1
if errorlevel 1 goto :ASK_URL
echo.
echo Tus repositorios recientes en GitHub:
gh repo list --limit 15
echo.

:ASK_URL
set "REPO_URL="
set /p "REPO_URL=Pega la URL o nombre del repo de reservas (ej: pasteleriaprovzla/reservas): "
if "%REPO_URL%"=="" (
    echo [CANCELADO] No ingresaste un repositorio.
    rmdir /s /q ".git" >nul 2>&1
    pause
    exit /b 1
)

echo %REPO_URL% | findstr /i /b "http:// https:// git@" >nul
if errorlevel 1 (
    set "REPO_URL=https://github.com/%REPO_URL%.git"
)

git remote add origin "%REPO_URL%"
echo.
echo [2/4] Conectando con GitHub (%REPO_URL%)...
git fetch origin >nul 2>&1

set "TARGET_BRANCH=main"
git show-ref --verify --quiet refs/remotes/origin/main
if errorlevel 1 (
    git show-ref --verify --quiet refs/remotes/origin/master
    if not errorlevel 1 set "TARGET_BRANCH=master"
)

git show-ref --verify --quiet "refs/remotes/origin/%TARGET_BRANCH%"
if not errorlevel 1 (
    git checkout -B "%TARGET_BRANCH%"
    git reset --mixed "origin/%TARGET_BRANCH%" >nul 2>&1
)

:CHECK_REMOTE
set "CUR_BRANCH="
for /f "delims=" %%B in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "CUR_BRANCH=%%B"
if "%CUR_BRANCH%"=="" set "CUR_BRANCH=main"

echo [3/4] Preparando archivos de la web de reservas...
git add -A

git diff --cached --quiet
if not errorlevel 1 (
    echo No hay cambios nuevos pendientes de commit.
    goto :PUSH_CHANGES
)

set "NOW_TS="
for /f "delims=" %%T in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd_HH-mm"') do set "NOW_TS=%%T"
git commit -m "Actualizacion Web Reservas (%NOW_TS%)"
if errorlevel 1 (
    echo [ERROR] No se pudo crear el commit.
    pause
    exit /b 1
)

:PUSH_CHANGES
echo [4/4] Subiendo a GitHub (rama: %CUR_BRANCH%)...
git push -u origin "%CUR_BRANCH%"
if not errorlevel 1 goto :SUCCESS

echo.
echo [AVISO] Sincronizando cambios remotos...
git pull --rebase origin "%CUR_BRANCH%"
if errorlevel 1 (
    echo [ERROR] Hubo un conflicto al sincronizar. Resuelvelo manualmente.
    pause
    exit /b 1
)

git push -u origin "%CUR_BRANCH%"
if errorlevel 1 (
    echo [ERROR] No se pudo subir a GitHub.
    pause
    exit /b 1
)

:SUCCESS
echo.
echo ==================================================
echo   [OK] Web de reservas subida a GitHub!
echo ==================================================
echo.
pause
