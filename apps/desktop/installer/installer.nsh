; Extra steps for the Windows (NSIS) installer, wired in by
; electron-builder.config.js (nsis.include).
;
; electron-builder records the install folder under its own app key but leaves
; the "InstallLocation" value of the Add/Remove Programs (Uninstall) entry
; empty, and software-inventory and packaging tools read that value. Fill it
; in, in the same registry hive the installer used (per-user or all users).
!macro customInstall
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"
!macroend
