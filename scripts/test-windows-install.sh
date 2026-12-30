#!/usr/bin/env bash
# Run with xvfb-run -a bash scripts/test-windows-install.sh /path/to/setup.exe
# Wine on a case-sensitive Linux filesystem exposes the actual directory name.
set -euo pipefail
installer=$(realpath "${1:?Pass the path to the NSIS installer}")
WINEPREFIX=$(mktemp -d "${TMPDIR:-/tmp}/fxshell-wine.XXXXXXXX")
export WINEPREFIX
export WINEDLLOVERRIDES="mscoree,mshtml,winemenubuilder.exe="
trap 'wineserver -k || true; rm -rf -- "$WINEPREFIX"' EXIT

local_appdata=$(wine cmd /c 'echo %LOCALAPPDATA%' | tr -d '\r')
local_dir=$(winepath -u "$local_appdata")
[[ $local_dir == "$WINEPREFIX"/* ]]
key='HKCU\Software\zhlio\fxshell'
uninstall='HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\fxshell'

check_install() {
  local expected=$1 path
  path="$local_dir/${expected//\\//}"
  # Skip the WebView2 download and never launch the desktop application.
  wine "$installer" /S /UPDATE
  wine reg query "$key" /ve | tr -d '\r' | grep -F "$local_appdata\\$expected"
  wine reg query "$uninstall" /v InstallLocation | grep -F "\"$local_appdata\\$expected\""
  test -f "$path/fxshell.exe"
  test -f "$path/uninstall.exe"
}

echo "Reinstall with a stale registry value"
wine reg add "$key" /ve /d "$local_appdata\FXShell" /f
check_install fxshell

echo "Upgrade an existing default directory and preserve its contents"
mv "$local_dir/fxshell" "$local_dir/FXShell"
touch "$local_dir/FXShell/keep.txt"
wine reg add "$key" /ve /d "$local_appdata\FXShell" /f
check_install fxshell
test ! -e "$local_dir/FXShell"
test -f "$local_dir/fxshell/keep.txt"

echo "Preserve a custom path ending in the old product name"
wine reg add "$key" /ve /d "$local_appdata\Custom\FXShell" /f
check_install 'Custom\FXShell'
