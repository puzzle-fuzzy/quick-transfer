!include "FileFunc.nsh"
!include "LogicLib.nsh"
!define QT_SHELL_HOOK_DIR "${__FILEDIR__}"
!define QT_SHELL_CLASS "{B9D45E8C-E983-4DBA-A07E-786DEACF401F}"
!define QT_SHELL_VERB "QuickTransfer.SendFiles"

!macro QT_SHELL_REGVIEW
  !if "${ARCH}" == "x86"
    SetRegView 32
  !else
    SetRegView 64
  !endif
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; This integration is deliberately current-user only. No directory/background verb.
  !insertmacro QT_SHELL_REGVIEW
  SetOutPath "$INSTDIR\shell-integration"
  ; Versioned filename avoids replacing a DLL still loaded inside Explorer.
  File /oname=quick-transfer-shell-${VERSION}.dll "${QT_SHELL_HOOK_DIR}\dist\${ARCH}\quick-transfer-shell.dll"
  ClearErrors
  WriteRegStr HKCU "Software\Classes\CLSID\${QT_SHELL_CLASS}" "" "Quick Transfer Explorer command"
  WriteRegStr HKCU "Software\Classes\CLSID\${QT_SHELL_CLASS}" "AppPath" "$INSTDIR\${MAINBINARYNAME}.exe"
  WriteRegStr HKCU "Software\Classes\CLSID\${QT_SHELL_CLASS}\InprocServer32" "" "$INSTDIR\shell-integration\quick-transfer-shell-${VERSION}.dll"
  WriteRegStr HKCU "Software\Classes\CLSID\${QT_SHELL_CLASS}\InprocServer32" "ThreadingModel" "Apartment"
  WriteRegStr HKCU "Software\Classes\*\shell\${QT_SHELL_VERB}" "MUIVerb" "发送到其他设备"
  WriteRegStr HKCU "Software\Classes\*\shell\${QT_SHELL_VERB}" "ExplorerCommandHandler" "${QT_SHELL_CLASS}"
  WriteRegStr HKCU "Software\Classes\*\shell\${QT_SHELL_VERB}" "MultiSelectModel" "Player"
  WriteRegStr HKCU "Software\Classes\*\shell\${QT_SHELL_VERB}" "Icon" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0'
  ${If} ${Errors}
    Abort "无法注册文件右键菜单，请重新安装。"
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'

  ; Only our updater tag starts the app here. No $LaunchArgs, %1, /ARGS or files
  ; from the old process are reused. Passive updates skip the finish page, too.
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} "$0" "/QUICKTRANSFERUPDATE" $1
  ${IfNot} ${Errors}
    Exec '$\"$INSTDIR\${MAINBINARYNAME}.exe$\"'
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro QT_SHELL_REGVIEW
  ; Do not unregister a newer/other installation's same class.
  ReadRegStr $0 HKCU "Software\Classes\CLSID\${QT_SHELL_CLASS}" "AppPath"
  ${If} $0 == "$INSTDIR\${MAINBINARYNAME}.exe"
    DeleteRegKey HKCU "Software\Classes\*\shell\${QT_SHELL_VERB}"
    DeleteRegKey HKCU "Software\Classes\CLSID\${QT_SHELL_CLASS}"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${EndIf}
  ; Explorer may hold the loaded DLL. Defer only this owned file when necessary.
  Delete /REBOOTOK "$INSTDIR\shell-integration\quick-transfer-shell-*.dll"
  RMDir "$INSTDIR\shell-integration"
!macroend
