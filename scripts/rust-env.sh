# Source in Git Bash to use workspace-local Rust + MSVC environment for the current session only.
# Never modifies global PATH, registry, or system environment variables.

_STRATA_ROOT_POSIX="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
_STRATA_ROOT_WIN="$(cygpath -w "$_STRATA_ROOT_POSIX")"

export RUSTUP_HOME="$_STRATA_ROOT_WIN\\.toolchains\\rustup"
export CARGO_HOME="$_STRATA_ROOT_WIN\\.toolchains\\cargo"
export CARGO_TARGET_DIR="$_STRATA_ROOT_WIN\\.toolchains\\target"

_STRATA_CARGO_BIN_POSIX="$(cygpath -u "$CARGO_HOME")/bin"
_STRATA_PATH_PREFIX="$_STRATA_CARGO_BIN_POSIX"

# Locate MSVC Build Tools via vswhere so link.exe, lib.exe and cl.exe resolve to MSVC
# rather than Git's /usr/bin/link.exe.
_STRATA_VSWHERE="/c/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe"
if [ -x "$_STRATA_VSWHERE" ]; then
  _STRATA_VS_PATH="$("$_STRATA_VSWHERE" -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | tr -d '\r')"
  if [ -n "$_STRATA_VS_PATH" ]; then
    _STRATA_VS_POSIX="$(cygpath -u "$_STRATA_VS_PATH")"
    _STRATA_MSVC_VER="$(ls -1 "$_STRATA_VS_POSIX/VC/Tools/MSVC" | sort -V | tail -1)"
    _STRATA_MSVC_DIR="$_STRATA_VS_POSIX/VC/Tools/MSVC/$_STRATA_MSVC_VER"
    _STRATA_SDK_VER="$(ls -1 /c/Program\ Files\ \(x86\)/Windows\ Kits/10/Include | sort -V | tail -1)"
    _STRATA_SDK_POSIX="/c/Program Files (x86)/Windows Kits/10"
    _STRATA_SDK_WIN="$(cygpath -w "$_STRATA_SDK_POSIX")"

    _STRATA_PATH_PREFIX="$_STRATA_PATH_PREFIX:$(cygpath -u "$_STRATA_MSVC_DIR/bin/Hostx64/x64"):$(cygpath -u "$_STRATA_SDK_POSIX/bin/$_STRATA_SDK_VER/x64")"
    export INCLUDE="$(cygpath -w "$_STRATA_MSVC_DIR/include");${_STRATA_SDK_WIN}\\Include\\${_STRATA_SDK_VER}\\ucrt;${_STRATA_SDK_WIN}\\Include\\${_STRATA_SDK_VER}\\um;${_STRATA_SDK_WIN}\\Include\\${_STRATA_SDK_VER}\\shared"
    export LIB="$(cygpath -w "$_STRATA_MSVC_DIR/lib/x64");${_STRATA_SDK_WIN}\\Lib\\${_STRATA_SDK_VER}\\ucrt\\x64;${_STRATA_SDK_WIN}\\Lib\\${_STRATA_SDK_VER}\\um\\x64"
  fi
fi

export PATH="$_STRATA_PATH_PREFIX:$PATH"
