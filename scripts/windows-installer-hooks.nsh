; 只为本应用创建局域网访问规则，不关闭或重设系统防火墙。
!macro NSIS_HOOK_POSTINSTALL
  CreateDirectory "$INSTDIR\地图资源"
  ; 固定 WebView2 运行时在 Win10 的沙盒子进程需要读取和执行权限，只授予该组件目录 RX。
  nsExec::ExecToLog 'icacls "$INSTDIR\tools\webview2" /grant "*S-1-15-2-1:(OI)(CI)(RX)" "*S-1-15-2-2:(OI)(CI)(RX)" /T /Q'
  Pop $0
  StrCmp $0 "0" +4
  DetailPrint "无法配置内置 WebView2 读取权限：$0"
  SetErrorLevel 1
  Quit
  ; 升级安装时清除仅属于本程序的旧入站拒绝规则，避免旧 Block 覆盖新 Allow。
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name=all program="$INSTDIR\tauronic.exe" dir=in'
  Pop $0
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="ExhibitionApp-Local-TCP" program="$INSTDIR\tauronic.exe"'
  Pop $0
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="ExhibitionApp-Local-TCP" dir=in action=allow program="$INSTDIR\tauronic.exe" protocol=TCP localport=1421,1422,8787 remoteip=localsubnet profile=private,public'
  Pop $0
  StrCmp $0 "0" +4
  DetailPrint "无法创建展厅局域网 TCP 规则：$0"
  SetErrorLevel 1
  Quit
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="ExhibitionApp-Local-Discovery" program="$INSTDIR\tauronic.exe"'
  Pop $0
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="ExhibitionApp-Local-Discovery" dir=in action=allow program="$INSTDIR\tauronic.exe" protocol=UDP localport=8789 remoteip=localsubnet profile=private,public'
  Pop $0
  StrCmp $0 "0" +4
  DetailPrint "无法创建展厅局域网发现规则：$0"
  SetErrorLevel 1
  Quit
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="ExhibitionApp-Camera-UDP" program="$INSTDIR\tauronic.exe"'
  Pop $0
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="ExhibitionApp-Camera-UDP" dir=in action=allow program="$INSTDIR\tauronic.exe" protocol=UDP remoteip=localsubnet profile=private,public'
  Pop $0
  StrCmp $0 "0" +4
  DetailPrint "无法创建相机 UDP 规则：$0"
  SetErrorLevel 1
  Quit
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="ExhibitionApp-Local-TCP" program="$INSTDIR\tauronic.exe"'
  Pop $0
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="ExhibitionApp-Local-Discovery" program="$INSTDIR\tauronic.exe"'
  Pop $0
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="ExhibitionApp-Camera-UDP" program="$INSTDIR\tauronic.exe"'
  Pop $0
  ; 用户原图和缓存保留，不随卸载删除。
!macroend
