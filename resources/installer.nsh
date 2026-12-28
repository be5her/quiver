; Included by electron-builder in the Windows installer.
; Quiver registers quiver:// links for the user when it starts (src/main/link-scheme.ts); uninstalling takes that back,
; unless another program (or another Quiver) has the links by now. An update runs the old uninstaller too and leaves it.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ReadRegStr $R0 HKCU "Software\Classes\quiver\shell\open\command" ""
    ${if} $R0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" -- "%1"'
      DeleteRegKey HKCU "Software\Classes\quiver"
    ${endIf}
  ${endIf}
!macroend
