; Included by electron-builder in the Windows installer.
; Quiver registers quiver:// links for the user when it starts (src/main/link-scheme.ts); uninstalling takes that back,
; while an update, which runs the old uninstaller too, leaves it.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\quiver"
  ${endIf}
!macroend
