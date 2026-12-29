#!/usr/bin/env bash
# Check the actual x64 PE, not the 32-bit NSIS installer stub.
set -euo pipefail

binary=${1:?Pass the path to the x64 fxshell.exe}
LC_ALL=C x86_64-w64-mingw32-objdump -p "$binary" | awk '
  /file format pei-x86-64/ { x64 = 1 }
  /DYNAMIC_BASE/ { aslr = 1 }
  / HIGHLOW$/ { highlow++ }
  / DIR64$/ { dir64++ }
  END {
    printf "x64=%d ASLR=%d DIR64=%d HIGHLOW=%d\n", x64, aslr, dir64, highlow
    # Older MinGW ld relocates 32-bit TLS offsets in x64 Rust code. Under
    # ASLR this can crash std::rt::lang_start_internal before main runs.
    if (!x64 || !aslr || !dir64 || highlow) {
      print "Invalid Windows x64 relocation table" > "/dev/stderr"
      exit 1
    }
  }
'
