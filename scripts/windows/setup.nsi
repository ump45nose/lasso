Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
Name "Lasso"
OutFile "${SETUP}"
InstallDir "$LOCALAPPDATA\Programs\Lasso"
RequestExecutionLevel user
!ifdef CI_FAST
  SetCompressor zlib
!else
  SetCompressor /SOLID lzma
!endif
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Lasso"
VIAddVersionKey "FileDescription" "Lasso 安装程序"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Lasso contributors"
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Lasso"
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\Lasso.exe"
!define MUI_FINISHPAGE_TEXT "在任务栏托盘点击 Lasso 即可截图，右键可设置快捷键、划词和开机启动。"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "请使用 64 位 Windows。" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

!macro checkClosed
  IfFileExists "$INSTDIR\Lasso.exe" 0 done
  ClearErrors
  FileOpen $0 "$INSTDIR\Lasso.exe" a
  IfErrors busy
  FileClose $0
  Goto done
  busy:
    MessageBox MB_ICONSTOP "无法更新文件。请先从托盘退出 Lasso，然后重试。" /SD IDOK
    Abort
  done:
!macroend

Section
  !insertmacro checkClosed
  SetOutPath "$INSTDIR"
  File /r "${SOURCE}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\Lasso.lnk" "$INSTDIR\Lasso.exe"
  WriteRegStr HKCU "${KEY}" "DisplayName" "Lasso"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\Lasso.exe"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  !insertmacro checkClosed
  Delete "$SMPROGRAMS\Lasso.lnk"
  DeleteRegKey HKCU "${KEY}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.yuwk.lasso"
  !include "${LIST}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
