; VoxStorm: uninstalling also removes "VoxStorm ile aç" from Explorer's right-click menu
; (written by the app itself for this user, src/main/openwith.js). An update keeps it.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\*\shell\VoxStorm"
    DeleteRegKey HKCU "Software\Classes\Directory\shell\VoxStorm"
    DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\VoxStorm"
  ${endIf}
!macroend
