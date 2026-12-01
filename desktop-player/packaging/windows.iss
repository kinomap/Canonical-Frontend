; Build on Windows with Inno Setup 6, after packaging/build.py freezes the app.
; packaging/build.py passes /DAppVersion=<kinosota_player.__version__>; there is no second copy here.
#ifndef AppVersion
  #error Run packaging/build.py (ISCC /DAppVersion=X.Y.Z)
#endif
[Setup]
AppId={{75E1F526-17EE-46D1-A76F-B49889A80145}
AppName=KINOSOTA Player
AppVersion={#AppVersion}
VersionInfoVersion={#AppVersion}
AppPublisher=KINOSOTA
AppPublisherURL=https://watch.scenrix.com
AppSupportURL=https://watch.scenrix.com/player
AppUpdatesURL=https://watch.scenrix.com/player
VersionInfoCompany=KINOSOTA
SetupIconFile=..\build\icons\kinosota.ico
DefaultDirName={localappdata}\Programs\KINOSOTA Player
DefaultGroupName=KINOSOTA Player
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=KINOSOTA-Player-Setup
Compression=lzma2
SolidCompression=yes
UninstallDisplayIcon={app}\kinosota-player.exe
WizardStyle=modern
CloseApplications=yes
[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"
[Files]
Source: "..\dist\kinosota-player\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
[Icons]
Name: "{group}\KINOSOTA Player"; Filename: "{app}\kinosota-player.exe"
Name: "{autodesktop}\KINOSOTA Player"; Filename: "{app}\kinosota-player.exe"; Tasks: desktopicon
; kinosota://watch?launch=<uuid> from the website «▶ Смотреть» button (per-user, no admin rights).
[Registry]
Root: HKCU; Subkey: "Software\Classes\kinosota"; ValueType: string; ValueName: ""; ValueData: "URL:KINOSOTA Player"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\kinosota"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\kinosota\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\kinosota-player.exe,0"
Root: HKCU; Subkey: "Software\Classes\kinosota\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\kinosota-player.exe"" ""%1"""
[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked
[Code]
function HasAdminRights(): Boolean;
begin
  Result := IsAdmin;
end;
[Run]
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""KINOSOTA Player TV Bridge"""; Flags: runhidden; Check: HasAdminRights
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall add rule name=""KINOSOTA Player TV Bridge"" dir=in action=allow program=""{app}\kinosota-player.exe"" protocol=TCP localport=18470-18489 remoteip=localsubnet profile=any enable=yes"; Flags: runhidden; Check: HasAdminRights
Filename: "{app}\kinosota-player.exe"; Description: "Launch KINOSOTA Player"; Flags: nowait postinstall skipifsilent
; In-app update (0.1.9): the player starts the setup with /SILENT and quits; start the new version again.
Filename: "{app}\kinosota-player.exe"; Flags: nowait skipifnotsilent
[UninstallRun]
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""KINOSOTA Player TV Bridge"" program=""{app}\kinosota-player.exe"""; Flags: runhidden; RunOnceId: "RemoveFirewallRule"; Check: HasAdminRights
