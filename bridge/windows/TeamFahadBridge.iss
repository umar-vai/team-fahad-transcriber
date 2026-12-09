; Inno Setup script: builds one TeamFahadBridge-Setup.exe that installs the desktop app for the current user
; (no administrator needed).
; Build: ISCC.exe /DAppVersion=2.0.0 /DStage=<dist\stage from scripts/stage.mjs> TeamFahadBridge.iss
#ifndef AppVersion
  #define AppVersion "2.0.0"
#endif
#ifndef Stage
  #define Stage "..\..\dist\stage"
#endif

[Setup]
; Same AppId as the versions before 2.0, so the desktop app installs over them and keeps their settings.
AppId={{6E1F2B3C-5A47-4D2E-9B7A-3F4C8D1E6A52}
AppName=TEAMCRIBER Bridge
AppVersion={#AppVersion}
AppVerName=TEAMCRIBER Bridge {#AppVersion}
AppPublisher=Team Fahad
DefaultDirName={localappdata}\Programs\TeamFahadBridge
DisableProgramGroupPage=yes
DisableDirPage=auto
PrivilegesRequired=lowest
OutputDir=..\..\dist
OutputBaseFilename=TeamFahadBridge-Setup
SetupIconFile=bridge.ico
UninstallDisplayIcon={app}\bridge.ico
UninstallDisplayName=TEAMCRIBER Bridge
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=no

[InstallDelete]
; Files of the versions before 2.0 (Node + a browser window). The desktop app replaces them.
Type: files; Name: "{app}\node.exe"
Type: filesandordirs; Name: "{app}\src"
Type: filesandordirs; Name: "{app}\ffmpeg"
Type: filesandordirs; Name: "{app}\island"
Type: files; Name: "{app}\open-window.vbs"
Type: files; Name: "{app}\start-bridge.vbs"
Type: files; Name: "{app}\package.json"
; A clean program folder on every update (settings live in %APPDATA%\TeamFahadBridge and are kept).
Type: filesandordirs; Name: "{app}\resources"
Type: filesandordirs; Name: "{app}\locales"
; Shortcuts of the versions before 2.0 (they had another name).
Type: files; Name: "{autoprograms}\Team Fahad Bridge.lnk"
Type: files; Name: "{autodesktop}\Team Fahad Bridge.lnk"
Type: files; Name: "{userstartup}\Team Fahad Bridge.lnk"

[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "stop-bridge.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "stop-bridge.ps1"; Flags: dontcopy

[Icons]
Name: "{autoprograms}\TEAMCRIBER Bridge"; Filename: "{app}\TeamFahadBridge.exe"; IconFilename: "{app}\bridge.ico"; AppUserModelID: "com.teamfahad.bridge"
Name: "{autodesktop}\TEAMCRIBER Bridge"; Filename: "{app}\TeamFahadBridge.exe"; IconFilename: "{app}\bridge.ico"
; Starts by itself (tray icon only) every time this user signs in.
Name: "{userstartup}\TEAMCRIBER Bridge"; Filename: "{app}\TeamFahadBridge.exe"; Parameters: "--hidden"; IconFilename: "{app}\bridge.ico"

[Registry]
; teamcriber://join?code=... links (the join link from the website) open the app with the code filled in.
Root: HKCU; Subkey: "Software\Classes\teamcriber"; ValueType: string; ValueName: ""; ValueData: "URL:TEAMCRIBER Bridge"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\teamcriber"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\teamcriber\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\bridge.ico"""
Root: HKCU; Subkey: "Software\Classes\teamcriber\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\TeamFahadBridge.exe"" ""%1"""

[Run]
; Silent installs and updates: start in the tray (the window opens by itself if the PC is not connected yet).
Filename: "{app}\TeamFahadBridge.exe"; Parameters: "--hidden"; Flags: nowait runasoriginaluser; Check: WizardSilent
; At the end of the normal installer: open the app to connect this computer.
Filename: "{app}\TeamFahadBridge.exe"; Description: "Open TEAMCRIBER Bridge"; Flags: nowait postinstall skipifsilent runasoriginaluser

[Code]
procedure StopBridge(ScriptPath: String);
var
  Code: Integer;
begin
  Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "' + ScriptPath + '"', '', SW_HIDE, ewWaitUntilTerminated, Code);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  ExtractTemporaryFile('stop-bridge.ps1');
  StopBridge(ExpandConstant('{tmp}\stop-bridge.ps1'));
  Result := '';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    StopBridge(ExpandConstant('{app}\stop-bridge.ps1'));
end;
