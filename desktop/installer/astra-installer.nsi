; 星映工坊 AstraFrame AI — Windows 安装程序脚本 (v1.0.2)
; 编译命令: makensis /INPUTCHARSET UTF8 /DAPP_URL=https://your-domain.example.com /DSTAGE_DIR=staging astra-installer.nsi

Unicode true
RequestExecutionLevel user
ManifestDPIAware true

!include "MUI2.nsh"
!include "FileFunc.nsh"

!define APP_NAME "星映工坊 AstraFrame AI"
!define APP_SHORT_NAME "AstraFrame AI"
!define APP_VERSION "1.0.2"
!define APP_VERSION_FULL "1.0.2.0"
!define APP_PUBLISHER "AstraFrame"
!ifndef APP_URL
  !define APP_URL "https://your-domain.example.com"
!endif
!define APP_EXE "AstraFrame.exe"
!define APP_REG_KEY "Software\AstraFrameAI"
!define APP_UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\AstraFrameAI"
!ifndef STAGE_DIR
  !define STAGE_DIR "staging"
!endif

Name "${APP_NAME} ${APP_VERSION}"
OutFile "AstraFrame-AI-Setup-${APP_VERSION}.exe"
InstallDir "$LOCALAPPDATA\Programs\astraframe-ai"
InstallDirRegKey HKCU "${APP_REG_KEY}" "InstallLocation"
BrandingText "${APP_NAME} v${APP_VERSION}"

; 最高压缩比固实 LZMA（无需第三方 nsis7z 插件，避免二次临时解压）
SetCompressor /SOLID lzma
SetCompressorDictSize 32

; Modern UI 2 外观与中文提示
!define MUI_ICON "astra-icon.ico"
!define MUI_UNICON "astra-icon.ico"
!define MUI_ABORTWARNING
!define MUI_ABORTWARNING_TEXT "确定要取消安装 ${APP_NAME} 吗？"

!define MUI_WELCOMEPAGE_TITLE "欢迎安装 ${APP_NAME}"
!define MUI_WELCOMEPAGE_TEXT "本向导将为您安装或升级 ${APP_NAME}（v${APP_VERSION}）桌面客户端。$\r$\n$\r$\n• 极速启动与精简体积，原生窗口体验$\r$\n• 支持断网重试、中文右键菜单与下载完成一键定位$\r$\n• 自动记忆窗口尺寸位置，支持新版本更新提醒$\r$\n$\r$\n若旧版本正在运行，安装程序将自动安全关闭后再继续。"

!define MUI_FINISHPAGE_TITLE "${APP_NAME} 安装完成"
!define MUI_FINISHPAGE_TEXT "${APP_NAME}（v${APP_VERSION}）已成功安装到您的计算机。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "安装完成后立即启动 ${APP_NAME}"

; 安装与卸载页面流
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "SimpChinese"

; 完整 PE 版本元数据（显著提升 Windows 信任度与属性面板完整性）
VIProductVersion "${APP_VERSION_FULL}"
VIFileVersion "${APP_VERSION_FULL}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileDescription" "${APP_NAME} 桌面客户端安装程序"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "LegalCopyright" "Copyright (C) 2026 AstraFrame AI"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileVersion" "${APP_VERSION_FULL}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "OriginalFilename" "AstraFrame-AI-Setup-${APP_VERSION}.exe"

Function CloseRunningApp
  DetailPrint "正在检查并关闭运行中的旧版本进程..."
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM "${APP_EXE}" /T'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM "PrismForge.exe" /T'
  Pop $0
  Pop $1
  Sleep 700
FunctionEnd

Function un.CloseRunningApp
  DetailPrint "正在关闭运行中的 ${APP_SHORT_NAME}..."
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM "${APP_EXE}" /T'
  Pop $0
  Pop $1
  Sleep 700
FunctionEnd

Section "核心程序" SecMain
  SectionIn RO
  Call CloseRunningApp

  SetOutPath "$INSTDIR"

  ; 清理旧版残留的无用目录与冗余语言包，确保升级同样释放空间
  DetailPrint "正在清理旧版本冗余文件..."
  RMDir /r "$INSTDIR\resources\worker"
  RMDir /r "$INSTDIR\resources\runtime"
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\LICENSES.chromium.html"
  Delete "$INSTDIR\resources\elevate.exe"

  ; 释放精简优化后的客户端文件
  DetailPrint "正在安装 ${APP_NAME} v${APP_VERSION}..."
  File /r "${STAGE_DIR}\*.*"

  WriteUninstaller "$INSTDIR\Uninstall AstraFrame AI.exe"

  ; 创建开始菜单与桌面快捷方式
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_SHORT_NAME}.lnk" "$INSTDIR\Uninstall AstraFrame AI.exe" "" "$INSTDIR\Uninstall AstraFrame AI.exe" 0
  CreateShortcut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0

  ; 计算实际安装体积（KB）写入系统应用列表
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0

  WriteRegStr HKCU "${APP_REG_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${APP_REG_KEY}" "Version" "${APP_VERSION}"

  WriteRegStr HKCU "${APP_UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${APP_UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${APP_UNINST_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${APP_UNINST_KEY}" "URLInfoAbout" "${APP_URL}"
  WriteRegStr HKCU "${APP_UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${APP_UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE},0"
  WriteRegStr HKCU "${APP_UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall AstraFrame AI.exe"'
  WriteRegDWORD HKCU "${APP_UNINST_KEY}" "EstimatedSize" $0
  WriteRegDWORD HKCU "${APP_UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${APP_UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  Call un.CloseRunningApp

  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_SHORT_NAME}.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"

  ; 仅显式清理本程序安装的文件与专属子目录，严禁对 $INSTDIR 递归 RMDir /r 以防误删用户父目录
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\chrome_100_percent.pak"
  Delete "$INSTDIR\chrome_200_percent.pak"
  Delete "$INSTDIR\d3dcompiler_47.dll"
  Delete "$INSTDIR\ffmpeg.dll"
  Delete "$INSTDIR\icudtl.dat"
  Delete "$INSTDIR\libEGL.dll"
  Delete "$INSTDIR\libGLESv2.dll"
  Delete "$INSTDIR\LICENSE.electron.txt"
  Delete "$INSTDIR\LICENSES.chromium.html"
  Delete "$INSTDIR\resources.pak"
  Delete "$INSTDIR\snapshot_blob.bin"
  Delete "$INSTDIR\v8_context_snapshot.bin"
  Delete "$INSTDIR\vk_swiftshader.dll"
  Delete "$INSTDIR\vk_swiftshader_icd.json"
  Delete "$INSTDIR\vulkan-1.dll"
  Delete "$INSTDIR\Uninstall AstraFrame AI.exe"
  RMDir /r "$INSTDIR\locales"
  RMDir /r "$INSTDIR\resources"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "${APP_UNINST_KEY}"
  DeleteRegKey HKCU "${APP_REG_KEY}"

  IfSilent skipUserData
  MessageBox MB_YESNO|MB_ICONQUESTION "是否同时清理本地登录缓存、窗口配置与日志文件？$\r$\n（选择「否」可保留登录状态以便下次重装继续使用）" IDNO skipUserData
  RMDir /r "$APPDATA\${APP_NAME}"
  RMDir /r "$APPDATA\AstraFrame AI"
  RMDir /r "$APPDATA\astra-frame-ai-desktop"
  skipUserData:
SectionEnd
