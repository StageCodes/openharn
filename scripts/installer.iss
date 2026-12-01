; OpenHarn installer script (Inno Setup 7).
; Build:  ISCC.exe scripts\installer.iss
; Output: dist\installer\OpenHarn-Setup-<version>.exe
;
; The installer packages the distribution produced by scripts\dist.ps1
; (Electron runtime + app + bundled OpenCode engine) as a per-user
; installation: no admin rights, no UAC prompt, standard uninstaller.

#define AppName "OpenHarn"
#define AppVersion "0.1.1"
#define AppPublisher "OpenHarn contributors"
#define AppExe "OpenHarn.exe"

[Setup]
AppId={{7C0F2A9E-4B1D-4E8A-9F6C-2D5E8B1A3C7F}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\{#AppExe}
SetupIconFile=..\app\openharn.ico
Compression=lzma2/max
SolidCompression=yes
LZMAUseSeparateProcess=yes
LZMANumBlockThreads=4
PrivilegesRequired=lowest
OutputDir=..\dist\installer
OutputBaseFilename=OpenHarn-Setup-{#AppVersion}
WizardStyle=modern
DisableProgramGroupPage=yes
CloseApplicationsFilter=*.exe
ChangesAssociations=no

[Messages]
WelcomeLabel2=This will install [name/ver] on your computer.%n%nIt bundles the OpenCode engine, so no additional tools are required.%n%nThe first launch takes about a minute while the engine boots.

[Files]
Source: "..\dist\OpenHarn-win32-x64\*"; DestDir: "{app}"; \
  Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{group}\Uninstall {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; \
  GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Run]
Filename: "{app}\{#AppExe}"; Description: "{cm:LaunchProgram,{#AppName}}"; \
  Flags: nowait postinstall skipifsilent
