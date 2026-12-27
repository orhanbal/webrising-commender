# WECOMMANDER test environments (sandboxes) for Windows.
# Usage (PowerShell, as yourself; not as administrator):
#   irm https://wecommander.app/install/sandbox.ps1 | iex
#   & ([scriptblock]::Create((irm https://wecommander.app/install/sandbox.ps1))) -Location D:\WECOMMANDER-Sandbox
#   & ([scriptblock]::Create((irm https://wecommander.app/install/sandbox.ps1))) disable   # keeps sandboxes
#   & ([scriptblock]::Create((irm https://wecommander.app/install/sandbox.ps1))) purge     # removes them
#   ... -Unattended [-AllowWslConfig]   # no questions (the app's "Bu cihazda kur"): the fixed drive
#                                      # with the most free space; .wslconfig only with -AllowWslConfig
# Sandboxes run in WECOMMANDER's own WSL2 distro (WECOMMANDER-Sandbox, Ubuntu
# 24.04) whose disk sits on the drive you choose, with the same sandbox
# service as on Linux servers. Windows drives are not mounted in it and it
# cannot start Windows programs. The WECOMMANDER agent reaches the service with
# `wsl.exe -d WECOMMANDER-Sandbox -u wcagent`; it never runs this script.
# Needs Windows 10 2004 or newer / Windows 11, WSL2 and virtualization.
param(
  [ValidateSet('enable', 'disable', 'purge')][string]$Action = 'enable',
  [string]$Location = '',
  [switch]$Unattended,
  [switch]$AllowWslConfig
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Distro = 'WECOMMANDER-Sandbox'
$Repo = 'orhanbal/wecommander-releases'
$Tag = 'sandbox-latest'
$Marker = Join-Path $env:LOCALAPPDATA 'WECOMMANDER\sandbox-disabled'   # read by the agent (sandbox_ops.rs)
$env:WSL_UTF8 = '1'
# GitHub and Canonical need TLS 1.2 (Windows PowerShell 5.1 may default lower).
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
$Ask = [Environment]::UserInteractive -and -not $Unattended

function Fail([string]$Text) { Write-Host $Text -ForegroundColor Red; throw $Text }
function DistroExists {
  $list = (& wsl.exe --list --quiet 2>$null) -replace "`0", ''
  return [bool]($list | Where-Object { $_.Trim() -ieq $Distro })
}

if ([Environment]::OSVersion.Version.Build -lt 19041) { Fail 'Sandboxes need Windows 10 version 2004 (build 19041) or newer.' }
if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) { Fail 'wsl.exe was not found on this Windows.' }

if ($Action -ne 'enable') {
  if (-not (DistroExists)) { Write-Host 'Sandboxes are not set up on this computer.'; return }
  & wsl.exe --terminate $Distro | Out-Null
  if ($Action -eq 'purge') {
    & wsl.exe --unregister $Distro | Out-Null
    Remove-Item -Force -ErrorAction SilentlyContinue $Marker
    Write-Host "Sandboxes removed: the $Distro distro and every sandbox in it are gone."
  } else {
    New-Item -ItemType Directory -Force -Path (Split-Path $Marker) | Out-Null
    Set-Content -Path $Marker -Value 'Sandboxes turned off by the owner.'
    Write-Host "Sandboxes turned off: the distro is stopped and kept with its sandboxes. Run the command again to turn them back on, or with 'purge' to remove them."
  }
  return
}

# WSL itself. `wsl --status` fails while no distro is installed, so ask for
# the version first (Store WSL); the inbox WSL of older Windows 10 has no
# --version and answers --status once a distro exists.
& wsl.exe --version *> $null
$wslOk = $LASTEXITCODE -eq 0
if (-not $wslOk) { & wsl.exe --status *> $null; $wslOk = $LASTEXITCODE -eq 0 }
if (-not $wslOk) {
  Write-Host 'WSL is not installed on this computer.' -ForegroundColor Yellow
  Write-Host 'Open PowerShell as administrator, run:  wsl --install --no-distribution'
  Write-Host 'restart the computer, then run this command again.'
  if ($Unattended) { Fail 'wsl_missing: WSL is not installed.' }
  return
}

$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
$kitArch = if ($arch -eq 'arm64') { 'aarch64' } else { 'x86_64' }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("wecommander-sandbox-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  function Get-Verified([string]$Url, [string]$SumsUrl, [string]$Name) {
    $file = Join-Path $tmp $Name
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $file
    $sums = (Invoke-WebRequest -UseBasicParsing -Uri $SumsUrl).Content
    if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
    $expected = ($sums -split "`n" | ForEach-Object { $p = $_.Trim() -split '\s+'; if ($p.Count -ge 2 -and $p[1].TrimStart('*') -eq $Name) { $p[0] } } | Select-Object -First 1)
    $actual = (Get-FileHash -Algorithm SHA256 -Path $file).Hash.ToLowerInvariant()
    if (-not $expected -or $expected.ToLowerInvariant() -ne $actual) { Fail "$Name does not match its published checksum; nothing was changed." }
    return $file
  }

  if (-not (DistroExists)) {
    if (-not $Location) {
      $drives = Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Root -match '^[A-Z]:\\$' -and $_.Free -gt 20GB -and (New-Object IO.DriveInfo $_.Root).DriveType -eq 'Fixed' } | Sort-Object Free -Descending
      if (-not $drives) { Fail 'No fixed drive has 20 GB free for sandboxes.' }
      $default = $drives[0].Name
      Write-Host 'Drives with room for sandboxes:'
      foreach ($d in $drives) { Write-Host ("  {0}:  {1:N0} GB free" -f $d.Name, ($d.Free / 1GB)) }
      $answer = ''
      if ($Ask) { $answer = (Read-Host "Drive letter [$default]").Trim().TrimEnd(':') }
      if (-not $answer) { $answer = $default }
      Write-Host "Sandboxes go on drive $($answer.ToUpper()):"
      if (-not ($drives | Where-Object { $_.Name -ieq $answer })) { Fail "Drive $answer is not one of the listed drives." }
      $Location = "$($answer.ToUpper()):\WECOMMANDER-Sandbox"
    }
    if ((Test-Path $Location) -and (Get-ChildItem -Force $Location | Select-Object -First 1)) { Fail "$Location is not empty; choose another folder with -Location." }
    New-Item -ItemType Directory -Force -Path $Location | Out-Null

    Write-Host 'Downloading Ubuntu 24.04 for WSL...'
    $base = 'https://cloud-images.ubuntu.com/wsl/releases/24.04/current'
    $rootfsName = "ubuntu-noble-wsl-$arch-wsl.rootfs.tar.gz"
    $rootfs = Get-Verified "$base/$rootfsName" "$base/SHA256SUMS" $rootfsName
    Write-Host "Creating the $Distro distro in $Location..."
    & wsl.exe --import $Distro $Location $rootfs --version 2
    if ($LASTEXITCODE -ne 0) { Fail 'WSL could not create the distro. WSL2 needs virtualization turned on in the BIOS/UEFI and the Virtual Machine Platform feature.' }
    Remove-Item -Force $rootfs
  }

  # No Windows drives, no Windows programs, systemd for the sandbox service.
  $conf = '[boot]\nsystemd=true\n[user]\ndefault=root\n[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n'
  & wsl.exe -d $Distro -u root --exec sh -c "printf '$conf' > /etc/wsl.conf"
  & wsl.exe --terminate $Distro | Out-Null
  & wsl.exe -d $Distro -u root --exec systemctl is-system-running --wait *> $null

  $cg = ((& wsl.exe -d $Distro -u root --exec stat -fc %T /sys/fs/cgroup) -replace "`0", '').Trim()
  if ($cg -ne 'cgroup2fs') {
    $wslconfig = Join-Path $env:USERPROFILE '.wslconfig'
    Write-Host 'Sandbox limits need cgroup v2 in WSL. This adds "kernelCommandLine = cgroup_no_v1=all" to' -ForegroundColor Yellow
    Write-Host "$wslconfig (all WSL distros of this user) and restarts WSL, which stops running distros."
    $ok = if ($AllowWslConfig) { 'y' } else { 'n' }
    if ($Ask -and -not $AllowWslConfig) { $ok = Read-Host 'Continue? [y/N]' }
    if ($ok -notmatch '^[yYeE]') { Fail 'Stopped; nothing else was changed. Add the line yourself and run the command again.' }
    $text = if (Test-Path $wslconfig) { Get-Content -Raw $wslconfig } else { '' }
    if ($text -match '(?m)^\s*kernelCommandLine\s*=') { Fail "$wslconfig already sets kernelCommandLine; add cgroup_no_v1=all to it and run the command again." }
    if ($text -match '(?m)^\s*\[wsl2\]\s*$') { $text = $text -replace '(?m)^(\s*\[wsl2\]\s*)$', "`$1`r`nkernelCommandLine = cgroup_no_v1=all" }
    else { $text = $text.TrimEnd() + "`r`n[wsl2]`r`nkernelCommandLine = cgroup_no_v1=all`r`n" }
    Set-Content -Path $wslconfig -Value $text.TrimStart()
    & wsl.exe --shutdown | Out-Null
    & wsl.exe -d $Distro -u root --exec systemctl is-system-running --wait *> $null
  }

  Write-Host 'Downloading the WECOMMANDER sandbox kit...'
  $kitName = "WECOMMANDER-Sandbox-linux-$kitArch.tar.gz"
  $kit = Get-Verified "https://github.com/$Repo/releases/download/$Tag/$kitName" "https://github.com/$Repo/releases/download/$Tag/SHA256SUMS.txt" $kitName
  # Binary-safe copy into the distro through cmd's redirection (no Windows drive is mounted there).
  # Relative names only, so a non-ASCII user folder in the path cannot break cmd.
  Set-Content -Encoding ASCII -Path (Join-Path $tmp 'copy-kit.cmd') -Value "@wsl.exe -d $Distro -u root --exec sh -c `"cat > /tmp/wecommander-sandbox-kit.tar.gz`" < $kitName"
  $copied = Start-Process -FilePath cmd.exe -ArgumentList '/d', '/c', 'copy-kit.cmd' -WorkingDirectory $tmp -NoNewWindow -Wait -PassThru
  if ($copied.ExitCode -ne 0) { Fail 'Could not copy the sandbox kit into the distro.' }
  Write-Host 'Setting up the sandbox service (installs Podman; takes a few minutes)...'
  $setup = 'set -e; kit=$(mktemp -d); tar -xzf /tmp/wecommander-sandbox-kit.tar.gz -C $kit --no-same-owner; rm -f /tmp/wecommander-sandbox-kit.tar.gz; id wcagent >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin wcagent; bash $kit/install-linux-sandbox.sh enable $kit/wecommander-sandboxd --agent-user wcagent --storage /srv --install-podman; rm -rf $kit'
  & wsl.exe -d $Distro -u root --exec bash -c $setup
  if ($LASTEXITCODE -ne 0) { Fail 'The sandbox service could not be set up (see the messages above).' }
  Remove-Item -Force -ErrorAction SilentlyContinue $Marker
  Write-Host ''
  Write-Host 'WECOMMANDER sandboxes are on for this computer. The WECOMMANDER app notices within two minutes.' -ForegroundColor Green
} finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $tmp
}
