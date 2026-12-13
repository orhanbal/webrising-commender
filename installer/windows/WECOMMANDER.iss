; WECOMMANDER Windows Setup — packaged on a Windows GitHub runner with Inno Setup
#define AppName "WECOMMANDER"
#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
[Setup]
AppId={{A4B3727B-DC86-4350-9287-27A6DAE1109D}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=WECOMMANDER
DefaultDirName={autopf}\WECOMMANDER
DefaultGroupName=WECOMMANDER
UninstallDisplayName=WECOMMANDER Agent
; The installer is still elevated to migrate existing legacy services.
; No password is requested for running the new signed-in-user agent.
OutputDir=output
OutputBaseFilename=WECOMMANDER-Setup-windows-x64
Compression=lzma2
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
WizardStyle=modern
DisableProgramGroupPage=yes
[Languages]
Name: "turkish"; MessagesFile: "compiler:Languages\Turkish.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"
[Files]
Source: "webrising-commender.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "WECOMMANDER-Onboarding.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "Install-User-Agent.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "Run-User-Agent.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "Uninstall-User-Agent.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "Migrate-Legacy-Service.ps1"; DestDir: "{app}"; Flags: ignoreversion
[Icons]
Name: "{group}\WECOMMANDER Cihaz Bağlantısı"; Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\WECOMMANDER-Onboarding.ps1"" -Reconnect"; WorkingDir: "{app}"
Name: "{group}\WECOMMANDER Panel"; Filename: "https://wecommander.app/dashboard"
[Run]
; One-time elevated migration. Stops/deletes only the known legacy service,
; while preserving each user's enrolled device config in AppData.
Filename: "powershell.exe"; Parameters: "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""{app}\Migrate-Legacy-Service.ps1"""; Flags: runhidden waituntilterminated
; Upgrade: when the admin helper (WECOMMANDER-Helper) is installed, copy the
; new exe to %ProgramFiles%\WECOMMANDER Helper and restart it for the same
; owners (helper.json). Does nothing when the helper is not installed.
Filename: "{app}\webrising-commender.exe"; Parameters: "helper update"; Flags: runhidden waituntilterminated
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\WECOMMANDER-Onboarding.ps1"""; Description: "Cihazımı bağla / Connect my device"; Flags: postinstall skipifsilent nowait runasoriginaluser
[UninstallRun]
; Remove the admin helper service and its folders when it exists (a no-op otherwise).
Filename: "{app}\webrising-commender.exe"; Parameters: "helper uninstall"; Flags: runhidden waituntilterminated; RunOnceId: "remove-admin-helper"
Filename: "powershell.exe"; Parameters: "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""{app}\Uninstall-User-Agent.ps1"""; Flags: runhidden; RunOnceId: "remove-user-agent-task"
