; Tauri restores the previous directory from the registry in .onInit.
; Compare the whole path case-insensitively, leaving custom paths alone.
!define FXSHELL_DEFAULT_DIR "$LOCALAPPDATA\fxshell"
!define MUI_CUSTOMFUNCTION_GUIINIT NormalizeInstallDir
Function NormalizeInstallDir
  ${If} $INSTDIR == "${FXSHELL_DEFAULT_DIR}"
    StrCpy $INSTDIR "${FXSHELL_DEFAULT_DIR}"
  ${EndIf}
FunctionEnd

; Silent installs skip GUIInit. This section runs before Tauri's SetOutPath,
; which creates and enters the directory before NSIS_HOOK_PREINSTALL.
Section -NormalizeInstallDir
  Call NormalizeInstallDir
  ${If} $INSTDIR != "${FXSHELL_DEFAULT_DIR}"
  ${OrIfNot} ${FileExists} "$INSTDIR\*.*"
    Return
  ${EndIf}

  ; FindFirst returns the spelling on disk, even if the registry is lowercase.
  FindFirst $0 $1 "$INSTDIR"
  FindClose $0
  ${If} $1 S!= "FXShell"
    Return
  ${EndIf}

  ; A case-only rename can succeed without changing the stored name.
  ; Use a sibling on the same volume and never replace existing files.
  System::Call 'kernel32::GetCurrentProcessId() i.r0'
  StrCpy $0 "$INSTDIR.rename-$0"
  SetDetailsPrint none
  ClearErrors
  Rename "$LOCALAPPDATA\$1" "$0"
  ${If} ${Errors}
    SetDetailsPrint lastused
    Abort "无法重命名安装目录。请关闭 fxshell 后重试。"
  ${EndIf}
  Rename "$0" "$INSTDIR"
  ${If} ${Errors}
    Rename "$0" "$LOCALAPPDATA\$1"
    SetDetailsPrint lastused
    ${If} ${Errors}
      Abort "无法还原安装目录，原文件保留在 $0。"
    ${EndIf}
    Abort "无法将安装目录重命名为 $INSTDIR，已还原原目录。"
  ${EndIf}
  SetDetailsPrint lastused
SectionEnd
