// Windows PowerShell 5.1-compatible scripts (research §3–§4). Every script writes UTF-8 JSON lines.

const PRELUDE = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`;

/** `powershell.exe` arguments running `script` via -EncodedCommand (UTF-16LE base64; no quoting issues). */
export function powershellArgs(script: string): string[] {
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ];
}

/** A PowerShell single-quoted string literal. */
export function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** One JSON object: volumes, partitions, disks, physicalDisks, networkDrives — enums as raw numbers. */
export const INVENTORY_SCRIPT = `${PRELUDE}
$ns = 'root/Microsoft/Windows/Storage'
function Raw($o, $n) { $p = $o.CimInstanceProperties[$n]; if ($p) { $p.Value } else { $null } }
function Letter($c) { if ($null -eq $c) { return $null }; $i = [int][char]$c; if ($i -eq 0) { $null } else { [string][char]$c } }
$serials = @{}; Get-CimInstance Win32_Volume | ForEach-Object { $serials[$_.DeviceID] = $_.SerialNumber }
$out = [ordered]@{
  volumes = @(Get-CimInstance -Namespace $ns -ClassName MSFT_Volume | ForEach-Object { [ordered]@{
      path = $_.Path; driveLetter = Letter $_.DriveLetter; label = $_.FileSystemLabel; fileSystem = $_.FileSystem
      driveType = [int](Raw $_ 'DriveType'); size = [uint64]$_.Size; sizeRemaining = [uint64]$_.SizeRemaining
      serialNumber = $serials[$_.Path] } })
  partitions = @(Get-CimInstance -Namespace $ns -ClassName MSFT_Partition | ForEach-Object { [ordered]@{
      diskNumber = [int]$_.DiskNumber; partitionNumber = [int]$_.PartitionNumber; accessPaths = @($_.AccessPaths)
      isSystem = $_.IsSystem; isBoot = $_.IsBoot; isReadOnly = $_.IsReadOnly } })
  disks = @(Get-CimInstance -Namespace $ns -ClassName MSFT_Disk | ForEach-Object { [ordered]@{
      number = [int]$_.Number; busType = [int](Raw $_ 'BusType'); friendlyName = $_.FriendlyName
      uniqueId = $_.UniqueId; isSystem = $_.IsSystem; isBoot = $_.IsBoot; isReadOnly = $_.IsReadOnly
      size = [uint64]$_.Size; operationalStatus = @(Raw $_ 'OperationalStatus') } })
  physicalDisks = @(Get-CimInstance -Namespace $ns -ClassName MSFT_PhysicalDisk | ForEach-Object { [ordered]@{
      deviceId = [string]$_.DeviceId; mediaType = [int](Raw $_ 'MediaType'); busType = [int](Raw $_ 'BusType')
      spindleSpeed = [int64](Raw $_ 'SpindleSpeed') } })
  networkDrives = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=4' | ForEach-Object { [ordered]@{
      deviceId = $_.DeviceID; providerName = $_.ProviderName; volumeName = $_.VolumeName
      fileSystem = $_.FileSystem; size = [uint64]$_.Size; freeSpace = [uint64]$_.FreeSpace } })
}
[Console]::Out.WriteLine((ConvertTo-Json -InputObject $out -Depth 6 -Compress))`;

/** Long-lived agent: prints a volume-set signature line every `intervalMs` (exits when Node goes away). */
export function watchScript(intervalMs: number): string {
  return `${PRELUDE}
while ($true) {
  $v = @(Get-CimInstance Win32_Volume | ForEach-Object { "$($_.DeviceID)|$($_.DriveLetter)|$($_.Label)|$($_.Capacity)|$($_.FileSystem)" })
  $v += @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=4' | ForEach-Object { "net|$($_.DeviceID)|$($_.ProviderName)" })
  [Console]::Out.WriteLine((($v | Sort-Object) -join ';'))
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds ${String(Math.max(500, Math.trunc(intervalMs)))}
}`;
}

/**
 * Safe eject via CM_Request_Device_EjectW (research §3.9): never forces; a busy volume yields a veto.
 * Flushes the volume cache first. Prints {ok, stage?, cr?, vetoType?, vetoName?}.
 */
export function ejectScript(volumePath: string): string {
  return `${PRELUDE}
$volPath = ${psQuote(volumePath)}
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class DitEject {
  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)] public static extern int CM_Locate_DevNodeW(out uint dn, string id, uint flags);
  [DllImport("cfgmgr32.dll")] public static extern int CM_Get_Parent(out uint parent, uint dn, uint flags);
  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)] public static extern int CM_Request_Device_EjectW(uint dn, out int vetoType, StringBuilder vetoName, uint nameLen, uint flags);
}
'@
function Emit($o) { [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $o)) }
$part = Get-Partition | Where-Object { @($_.AccessPaths) -contains $volPath } | Select-Object -First 1
if (-not $part) { Emit @{ ok = $false; stage = 'partition' }; exit 0 }
$letter = (Get-Volume | Where-Object { $_.Path -eq $volPath } | Select-Object -First 1).DriveLetter
if ($letter) { try { Write-VolumeCache -DriveLetter $letter } catch { } }
$dd = Get-CimInstance Win32_DiskDrive -Filter "Index=$([int]$part.DiskNumber)"
if (-not $dd) { Emit @{ ok = $false; stage = 'diskdrive' }; exit 0 }
$dn = [uint32]0; $cr = [DitEject]::CM_Locate_DevNodeW([ref]$dn, [string]$dd.PNPDeviceID, 0)
if ($cr -ne 0) { Emit @{ ok = $false; stage = 'locate'; cr = $cr }; exit 0 }
$parent = [uint32]0; $cr = [DitEject]::CM_Get_Parent([ref]$parent, $dn, 0)
if ($cr -ne 0) { Emit @{ ok = $false; stage = 'parent'; cr = $cr }; exit 0 }
$veto = 0; $name = ''
for ($i = 0; $i -lt 3; $i++) {
  $sb = New-Object System.Text.StringBuilder 260
  $cr = [DitEject]::CM_Request_Device_EjectW($parent, [ref]$veto, $sb, 260, 0)
  $name = $sb.ToString()
  if ($cr -eq 0 -and $veto -eq 0) { Emit @{ ok = $true }; exit 0 }
  Start-Sleep -Milliseconds 500
}
Emit @{ ok = $false; stage = 'eject'; cr = $cr; vetoType = $veto; vetoName = $name }`;
}

/**
 * Sleep holder (research §4.2): SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED) and the
 * blocking stdin read run on the same thread; any input line (or Node dying) releases it.
 */
export const SLEEP_HOLDER_SCRIPT = `${PRELUDE}
$k = Add-Type -Name P -Namespace Dit -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'
if ($k::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 1 }
[Console]::Out.WriteLine('held'); [Console]::Out.Flush()
[void][Console]::In.ReadLine()
[void]$k::SetThreadExecutionState([uint32]2147483648)`;

export const MACHINE_KIND_SCRIPT = `${PRELUDE}
$c = @(Get-CimInstance Win32_SystemEnclosure | ForEach-Object { $_.ChassisTypes } | ForEach-Object { [int]$_ })
$b = @(Get-CimInstance Win32_Battery).Count
[Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject ([ordered]@{ chassis = $c; batteries = $b })))`;
