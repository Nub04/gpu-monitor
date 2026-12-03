# GPU Monitor - shared Windows collector
# Streams one JSON snapshot per line to stdout every -IntervalMs milliseconds.
# Adapter identity via DXGI (exact LUID mapping), stats via GPU performance
# counters (all adapters incl. integrated), NVIDIA extras via nvidia-smi.
param(
    [int]$IntervalMs = 2000,
    [switch]$Once,
    [switch]$DebugDump,
    # PID of the extension host. When it disappears, so do we. Without this the
    # collector outlives a crashed host and keeps sampling counters forever.
    [int]$ParentPid = 0,
    # Per-process GPU counters are only needed by the dashboard, and they are
    # the expensive part of the sample: '\GPU Engine(*)' and
    # '\GPU Process Memory(*)' expand to one instance per PID per engine type,
    # which on a busy machine is well over a thousand instances.
    [switch]$Processes,
    # Never sample more than this share of one core. A full sample can take
    # tens of seconds on a machine with many GPU clients; without a cap the
    # loop simply runs flat out.
    [int]$MaxDutyPct = 15,
    # Absolute floor between samples, whatever the arithmetic says.
    [int]$MinSleepMs = 500
)

$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$EngRe  = 'luid_(0x[0-9A-Fa-f]+_0x[0-9A-Fa-f]+)_phys_(\d+)_.*engtype_(.+)$'
$PidRe  = '^pid_(\d+)_'
$LuidRe = 'luid_(0x[0-9A-Fa-f]+_0x[0-9A-Fa-f]+)_phys_(\d+)'

function Get-NumOrNull([string]$v) {
    if ($null -ne $v -and $v.Trim() -match '^[0-9]+(\.[0-9]+)?$') { return [double]$v.Trim() }
    return $null
}

function Get-CanonLuid([string]$raw) {
    # Normalize any '0xHIGH_0xLOW' (any padding/case) to unpadded 'high_low'
    $parts = $raw.ToLower() -split '_'
    if ($parts.Count -ne 2) { return $raw.ToLower() }
    try {
        $h = [Convert]::ToUInt64($parts[0], 16)
        $l = [Convert]::ToUInt64($parts[1], 16)
        return ('{0:x}_{1:x}' -f $h, $l)
    } catch { return $raw.ToLower() }
}

# ---- DXGI adapter enumeration: name + LUID + VRAM, exactly as counters see them ----
$DxgiSrc = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct DXGI_ADAPTER_DESC1 {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
    public uint VendorId; public uint DeviceId; public uint SubSysId; public uint Revision;
    public IntPtr DedicatedVideoMemory; public IntPtr DedicatedSystemMemory; public IntPtr SharedSystemMemory;
    public long AdapterLuid; public uint Flags;
}

[ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDXGIAdapter1 {
    void _SetPrivateData(); void _SetPrivateDataInterface(); void _GetPrivateData(); void _GetParent();
    void _EnumOutputs(); void _GetDesc(); void _CheckInterfaceSupport();
    [PreserveSig]
    int GetDesc1(out DXGI_ADAPTER_DESC1 pDesc);
}

[ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDXGIFactory1 {
    void _SetPrivateData(); void _SetPrivateDataInterface(); void _GetPrivateData(); void _GetParent();
    void _EnumAdapters(); void _MakeWindowAssociation(); void _GetWindowAssociation();
    void _CreateSwapChain(); void _CreateSoftwareAdapter();
    [PreserveSig]
    int EnumAdapters1(uint index, out IDXGIAdapter1 ppAdapter);
    bool IsCurrent();
}

public static class DxgiEnum {
    [DllImport("dxgi.dll")]
    private static extern int CreateDXGIFactory1(ref Guid riid, out IDXGIFactory1 ppFactory);

    public static List<object[]> GetAdapters() {
        var list = new List<object[]>();
        Guid g = typeof(IDXGIFactory1).GUID;
        IDXGIFactory1 factory;
        if (CreateDXGIFactory1(ref g, out factory) != 0) return list;
        try {
            for (uint i = 0; ; i++) {
                IDXGIAdapter1 adapter;
                int hr;
                try {
                    // EnumAdapters1 signals end-of-list via DXGI_ERROR_NOT_FOUND (0x887A0002).
                    // Despite [PreserveSig], some hosts (Windows PowerShell 5.1's COM interop)
                    // still throw a COMException here instead of returning the HRESULT -- catch
                    // it locally so it just ends the loop instead of discarding everything found.
                    hr = factory.EnumAdapters1(i, out adapter);
                } catch (COMException) {
                    break;
                }
                if (hr != 0) break;
                try {
                    DXGI_ADAPTER_DESC1 d;
                    int dhr;
                    try { dhr = adapter.GetDesc1(out d); } catch (COMException) { dhr = -1; d = default(DXGI_ADAPTER_DESC1); }
                    if (dhr == 0) {
                        list.Add(new object[] {
                            d.Description, d.VendorId,
                            (long)d.DedicatedVideoMemory, (long)d.SharedSystemMemory,
                            d.AdapterLuid, d.Flags
                        });
                    }
                } finally { Marshal.ReleaseComObject(adapter); }
            }
        } finally { Marshal.ReleaseComObject(factory); }
        return list;
    }
}

// AC/battery state for the extension's background throttling. A plain kernel32
// call: WMI (Win32_Battery / BatteryStatus) would cost more than the sample it
// is attached to.
public static class GpuMonPower {
    [StructLayout(LayoutKind.Sequential)]
    private struct SYSTEM_POWER_STATUS {
        public byte ACLineStatus; public byte BatteryFlag; public byte BatteryLifePercent;
        public byte SystemStatusFlag; public int BatteryLifeTime; public int BatteryFullLifeTime;
    }
    [DllImport("kernel32.dll")]
    private static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS status);

    // 1 = on battery, 0 = on AC, -1 = unknown (desktop without a battery reports AC).
    public static int OnBattery() {
        SYSTEM_POWER_STATUS s;
        if (!GetSystemPowerStatus(out s)) return -1;
        if (s.ACLineStatus == 0) return 1;
        if (s.ACLineStatus == 1) return 0;
        return -1;
    }
}
'@
$script:DxgiAddTypeErr = $null
try { Add-Type -TypeDefinition $DxgiSrc -ErrorAction Stop } catch { $script:DxgiAddTypeErr = $_.Exception.Message }

$DxgiAdapters = @()
try {
    foreach ($row in [DxgiEnum]::GetAdapters()) {
        $flags = [uint32]$row[5]
        if ($flags -band 2) { continue } # DXGI_ADAPTER_FLAG_SOFTWARE
        $luid = [long]$row[4]
        $high = [uint64](($luid -shr 32) -band 0xFFFFFFFF)
        $low  = [uint64]($luid -band 0xFFFFFFFF)
        $vid  = [uint32]$row[1]
        $vendor = 'other'
        if ($vid -eq 0x10DE) { $vendor = 'nvidia' }
        elseif ($vid -eq 0x8086) { $vendor = 'intel' }
        elseif ($vid -eq 0x1002) { $vendor = 'amd' }
        $DxgiAdapters += [pscustomobject]@{
            name     = [string]$row[0]
            vendor   = $vendor
            vramMB   = [math]::Round([long]$row[2] / 1MB, 0)
            # DXGI's shared-system-memory budget: for an integrated GPU this IS
            # its usable memory, so the dashboard can draw a meaningful bar.
            sharedMB = [math]::Round([long]$row[3] / 1MB, 0)
            luidKey  = ('{0:x}_{1:x}' -f $high, $low)
        }
    }
} catch { $script:DxgiEnumErr = $_.Exception.Message }

# Driver versions by adapter name (best effort)
$DriverByName = @{}
foreach ($c in @(Get-CimInstance Win32_VideoController)) {
    if ($c.Name -and -not $DriverByName.ContainsKey($c.Name)) { $DriverByName[$c.Name] = [string]$c.DriverVersion }
}

# Fallback inventory if DXGI failed
$Controllers = @()
if ($DxgiAdapters.Count -eq 0) {
    $Controllers = @(Get-CimInstance Win32_VideoController |
        Where-Object { $_.Name -and $_.Name -notmatch 'Microsoft Basic|Remote Display|Virtual Desktop' })
}

# nvidia-smi location
$NvExe = $null
$cmd = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($cmd) { $NvExe = $cmd.Source }
elseif (Test-Path "$env:ProgramFiles\NVIDIA Corporation\NVSMI\nvidia-smi.exe") { $NvExe = "$env:ProgramFiles\NVIDIA Corporation\NVSMI\nvidia-smi.exe" }
elseif (Test-Path "$env:SystemRoot\System32\nvidia-smi.exe") { $NvExe = "$env:SystemRoot\System32\nvidia-smi.exe" }

function Get-NvidiaRows {
    if (-not $NvExe) { return @() }
    $q = 'index,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,power.limit,clocks.sm,clocks.mem,fan.speed'
    $lines = & $NvExe "--query-gpu=$q" '--format=csv,noheader,nounits' 2>$null
    $rows = @()
    foreach ($ln in @($lines)) {
        if (-not $ln) { continue }
        $f = @($ln -split ',' | ForEach-Object { $_.Trim() })
        if ($f.Count -lt 12) { continue }
        $rows += [pscustomobject]@{
            name = $f[1]
            util = Get-NumOrNull $f[2];  memUtil     = Get-NumOrNull $f[3]
            memUsedMB = Get-NumOrNull $f[4]; memTotalMB = Get-NumOrNull $f[5]
            tempC = Get-NumOrNull $f[6]; powerW      = Get-NumOrNull $f[7]
            powerLimitW = Get-NumOrNull $f[8]
            coreClockMHz = Get-NumOrNull $f[9]; memClockMHz = Get-NumOrNull $f[10]
            fanPct = Get-NumOrNull $f[11]
        }
    }
    return ,$rows
}

# The counter paths this collector samples.
#
# '\GPU Process Memory(*)' is read only by the dashboard's process table and
# expands to one instance per PID, so it is skipped unless asked for.
function Get-CounterPaths {
    $paths = @('\GPU Engine(*)\Utilization Percentage',
               '\GPU Adapter Memory(*)\Dedicated Usage',
               '\GPU Adapter Memory(*)\Shared Usage')
    if ($Processes) { $paths += '\GPU Process Memory(*)\Dedicated Usage' }
    return ,$paths
}

# Build one snapshot from an already-collected set of counter samples.
#
# This deliberately does NOT call Get-Counter. '\GPU Engine(*)' expands to ~1500
# instances on a busy machine, and a fresh Get-Counter re-enumerates all of them
# every call — measured at ~14 s per sample here, which is why the old loop
# pegged a core. The caller keeps ONE streaming query open instead, where
# enumeration is paid once and later samples cost only the sample interval
# (~14 s first, then ~1 s).
function Get-Snapshot {
    param([object[]]$samples = @())

    $engByLuid = @{}; $physByLuid = @{}
    $procUtil = @{}; $procMem = @{}
    $dedByLuid = @{}; $shrByLuid = @{}

    foreach ($s in $samples) {
        $inst = $s.InstanceName
        $path = $s.Path
        $v = [double]$s.CookedValue
        if ($inst -match 'engtype_') {
            if ($inst -match $EngRe) {
                $luid = Get-CanonLuid $Matches[1]; $physByLuid[$luid] = [int]$Matches[2]; $et = $Matches[3]
                if (-not $engByLuid.ContainsKey($luid)) { $engByLuid[$luid] = @{} }
                $engByLuid[$luid][$et] = [double]$engByLuid[$luid][$et] + $v
                if ($inst -match $PidRe) {
                    $procId = [int]$Matches[1]
                    if (-not $procUtil.ContainsKey($procId)) { $procUtil[$procId] = @{} }
                    $procUtil[$procId][$et] = [double]$procUtil[$procId][$et] + $v
                }
            }
        }
        elseif ($inst -match $PidRe) {
            $procId = [int]$Matches[1]
            if ($path -notmatch 'shared') { $procMem[$procId] = [double]$procMem[$procId] + $v }
        }
        elseif ($inst -match $LuidRe) {
            $luid = Get-CanonLuid $Matches[1]; $physByLuid[$luid] = [int]$Matches[2]
            if ($path -match 'shared') { $shrByLuid[$luid] = [double]$shrByLuid[$luid] + $v }
            else { $dedByLuid[$luid] = [double]$dedByLuid[$luid] + $v }
        }
    }

    $nv = @(Get-NvidiaRows)
    $nvUsed = @{}

    $adapters = @()
    $i = 0

    if ($DxgiAdapters.Count -gt 0) {
        # Some machines enumerate the same physical adapter twice, the second
        # time under a LUID the performance counters have never heard of (a
        # stale or indirect-display registration). Such a ghost can only ever
        # render as 0% with every field dashed out, so a duplicate-named
        # adapter with no counter presence at all is dropped.
        $activeLuids = @{}
        foreach ($k in @($engByLuid.Keys)) { $activeLuids[$k] = $true }
        foreach ($k in @($dedByLuid.Keys)) { $activeLuids[$k] = $true }
        foreach ($k in @($shrByLuid.Keys)) { $activeLuids[$k] = $true }
        $nameCount = @{}
        foreach ($dx in $DxgiAdapters) { $nameCount[$dx.name] = [int]$nameCount[$dx.name] + 1 }
        # Pass 1: unique names and counter-backed LUIDs stay. Pass 2: a
        # duplicated name where NO copy has counter data (e.g. the counter-free
        # inventory snapshot) keeps its first copy, so the ghost never shows
        # but the real adapter is never lost. Original DXGI order is preserved
        # so adapter ids stay stable between snapshots.
        $keep = @{}
        $namesKept = @{}
        foreach ($dx in $DxgiAdapters) {
            if ($nameCount[$dx.name] -eq 1 -or $activeLuids.ContainsKey($dx.luidKey)) {
                $keep[$dx.luidKey] = $true; $namesKept[$dx.name] = $true
            }
        }
        foreach ($dx in $DxgiAdapters) {
            if (-not $keep.ContainsKey($dx.luidKey) -and -not $namesKept.ContainsKey($dx.name)) {
                $keep[$dx.luidKey] = $true; $namesKept[$dx.name] = $true
            }
        }
        $visible = @()
        foreach ($dx in $DxgiAdapters) { if ($keep.ContainsKey($dx.luidKey)) { $visible += $dx } }

        foreach ($dx in $visible) {
            $luid = $dx.luidKey
            $engOut = @{}; $engMax = 0.0
            if ($engByLuid.ContainsKey($luid)) {
                foreach ($k in @($engByLuid[$luid].Keys)) {
                    $val = [math]::Round([math]::Min(100, $engByLuid[$luid][$k]), 1)
                    if ($val -gt 0) { $engOut[$k] = $val }
                    if ($val -gt $engMax) { $engMax = $val }
                }
            }
            $memTotal = $null
            if ($dx.vramMB -gt 512) { $memTotal = $dx.vramMB }

            $a = [ordered]@{
                id          = $i
                name        = $dx.name
                vendor      = $dx.vendor
                integrated  = [bool]($dx.vendor -eq 'intel' -or $dx.vramMB -le 512)
                util        = [math]::Round($engMax, 1)
                engines     = $engOut
                memUsedMB   = $null
                memSharedMB = $null
                memTotalMB  = $memTotal
                memSharedTotalMB = $(if ($dx.sharedMB -gt 0) { $dx.sharedMB } else { $null })
                memUtil     = $null
                tempC       = $null
                powerW      = $null
                powerLimitW = $null
                coreClockMHz = $null
                memClockMHz = $null
                fanPct      = $null
                driver      = $null
                source      = 'dxgi+perf-counters'
            }
            if ($dedByLuid.ContainsKey($luid)) { $a.memUsedMB = [math]::Round($dedByLuid[$luid] / 1MB, 0) }
            if ($shrByLuid.ContainsKey($luid)) { $a.memSharedMB = [math]::Round($shrByLuid[$luid] / 1MB, 0) }
            if ($DriverByName.ContainsKey($dx.name)) { $a.driver = $DriverByName[$dx.name] }

            if ($dx.vendor -eq 'nvidia') {
                $match = $null
                foreach ($n in $nv) {
                    if ($nvUsed.ContainsKey($n.name)) { continue }
                    if ($n.name -eq $dx.name -or $dx.name -match [regex]::Escape($n.name) -or $n.name -match [regex]::Escape($dx.name)) {
                        $match = $n; break
                    }
                }
                if (-not $match) { foreach ($n in $nv) { if (-not $nvUsed.ContainsKey($n.name)) { $match = $n; break } } }
                if ($match) {
                    $nvUsed[$match.name] = $true
                    # counters and nvidia-smi sample different windows; show the busier one
                    if ($null -ne $match.util) { $a.util = [math]::Max([double]$a.util, [double]$match.util) }
                    $a.memUtil = $match.memUtil; $a.tempC = $match.tempC
                    $a.powerW = $match.powerW;   $a.powerLimitW = $match.powerLimitW
                    $a.coreClockMHz = $match.coreClockMHz; $a.memClockMHz = $match.memClockMHz
                    $a.fanPct = $match.fanPct
                    if ($null -ne $match.memUsedMB)  { $a.memUsedMB = $match.memUsedMB }
                    if ($null -ne $match.memTotalMB) { $a.memTotalMB = $match.memTotalMB }
                    $a.source = 'dxgi+nvidia-smi+perf-counters'
                }
            }
            $adapters += $a
            $i++
        }
    }
    else {
        foreach ($ctrl in $Controllers) {
            $luid = $null
            foreach ($l in $physByLuid.Keys) { if ($physByLuid[$l] -eq $i) { $luid = $l; break } }
            $engOut = @{}; $engMax = 0.0
            if ($luid -and $engByLuid.ContainsKey($luid)) {
                foreach ($k in @($engByLuid[$luid].Keys)) {
                    $val = [math]::Round([math]::Min(100, $engByLuid[$luid][$k]), 1)
                    if ($val -gt 0) { $engOut[$k] = $val }
                    if ($val -gt $engMax) { $engMax = $val }
                }
            }
            $vendor = 'other'
            if ($ctrl.PNPDeviceID -match 'VEN_10DE' -or $ctrl.Name -match 'NVIDIA') { $vendor = 'nvidia' }
            elseif ($ctrl.PNPDeviceID -match 'VEN_8086' -or $ctrl.Name -match 'Intel') { $vendor = 'intel' }
            elseif ($ctrl.PNPDeviceID -match 'VEN_1002' -or $ctrl.Name -match 'AMD|Radeon') { $vendor = 'amd' }
            $a = [ordered]@{
                id = $i; name = $ctrl.Name; vendor = $vendor
                integrated = [bool]($vendor -eq 'intel')
                util = [math]::Round($engMax, 1); engines = $engOut
                memUsedMB = $null; memSharedMB = $null; memTotalMB = $null; memUtil = $null
                tempC = $null; powerW = $null; powerLimitW = $null
                coreClockMHz = $null; memClockMHz = $null; fanPct = $null
                driver = [string]$ctrl.DriverVersion; source = 'perf-counters'
            }
            if ($null -ne $luid -and $dedByLuid.ContainsKey($luid)) { $a.memUsedMB = [math]::Round($dedByLuid[$luid] / 1MB, 0) }
            if ($null -ne $luid -and $shrByLuid.ContainsKey($luid)) { $a.memSharedMB = [math]::Round($shrByLuid[$luid] / 1MB, 0) }
            if ($vendor -eq 'nvidia' -and $nv.Count -gt 0) {
                $n = $nv[0]
                if ($null -ne $n.util) { $a.util = [math]::Max([double]$a.util, [double]$n.util) }
                $a.memUtil = $n.memUtil; $a.tempC = $n.tempC
                $a.powerW = $n.powerW; $a.powerLimitW = $n.powerLimitW
                $a.coreClockMHz = $n.coreClockMHz; $a.memClockMHz = $n.memClockMHz; $a.fanPct = $n.fanPct
                if ($null -ne $n.memUsedMB)  { $a.memUsedMB = $n.memUsedMB }
                if ($null -ne $n.memTotalMB) { $a.memTotalMB = $n.memTotalMB }
                $a.source = 'nvidia-smi+perf-counters'
            }
            $adapters += $a
            $i++
        }
    }

    # Per-process GPU usage (all vendors, Task Manager style: max engine type)
    $procs = @()
    $ids = @(@($procUtil.Keys) + @($procMem.Keys) | Select-Object -Unique)
    foreach ($procId in $ids) {
        $u = 0.0
        if ($procUtil.ContainsKey($procId)) {
            foreach ($k in @($procUtil[$procId].Keys)) {
                if ($procUtil[$procId][$k] -gt $u) { $u = $procUtil[$procId][$k] }
            }
        }
        $memMB = 0
        if ($procMem.ContainsKey($procId)) { $memMB = [math]::Round($procMem[$procId] / 1MB, 0) }
        if ($u -lt 0.05 -and $memMB -lt 8) { continue }
        $pname = $null
        $gp = Get-Process -Id $procId -ErrorAction SilentlyContinue
        if ($gp) { $pname = $gp.ProcessName }
        if (-not $pname) { $pname = "pid $procId" }
        $procs += [ordered]@{
            pid   = $procId
            name  = $pname
            util  = [math]::Round([math]::Min(100, $u), 1)
            memMB = $memMB
        }
    }
    $procs = @($procs | Sort-Object -Property @{Expression={$_.util}; Descending=$true}, @{Expression={$_.memMB}; Descending=$true} | Select-Object -First 15)

    return [ordered]@{
        ts        = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
        platform  = 'windows'
        adapters  = $adapters
        processes = $procs
        # Whether per-process counters were part of this sample, so the
        # dashboard can say "collecting" instead of "no GPU activity" while a
        # process-detail collector is still warming up.
        procDetail = [bool]$Processes
        # true on battery, false on AC, null if unknown. The extension pauses a
        # background window's collector on battery.
        onBattery = $(try { $ob = [GpuMonPower]::OnBattery(); if ($ob -lt 0) { $null } else { [bool]$ob } } catch { $null })
    }
}

if ($DebugDump) {
    Write-Output ("PSVersion: " + $PSVersionTable.PSVersion + "  64bit: " + [Environment]::Is64BitProcess)
    if ($script:DxgiAddTypeErr) { Write-Output ("AddType ERROR: " + $script:DxgiAddTypeErr) }
    if ($script:DxgiEnumErr)    { Write-Output ("DxgiEnum ERROR: " + $script:DxgiEnumErr) }
    Write-Output '--- DXGI adapters ---'
    foreach ($dx in $DxgiAdapters) {
        Write-Output ("name={0} | vendor={1} | vramMB={2} | luidKey={3}" -f $dx.name, $dx.vendor, $dx.vramMB, $dx.luidKey)
    }
    Write-Output '--- Counter LUIDs (one sample) ---'
    $cd = Get-Counter -Counter '\GPU Engine(*)\Utilization Percentage','\GPU Adapter Memory(*)\Dedicated Usage','\GPU Adapter Memory(*)\Shared Usage' -ErrorAction SilentlyContinue
    $seen = @{}
    foreach ($sm in @($cd.CounterSamples)) {
        if ($sm.InstanceName -match $LuidRe) {
            $k = (Get-CanonLuid $Matches[1]) + '  phys=' + $Matches[2]
            if (-not $seen.ContainsKey($k)) { $seen[$k] = $sm.InstanceName }
        }
    }
    foreach ($k in @($seen.Keys)) {
        Write-Output ("canon={0}  example={1}" -f $k, $seen[$k])
    }
    exit
}

if ($MinSleepMs -lt 0) { $MinSleepMs = 0 }

# Emit one snapshot. Returns $false when the read end is gone, which is how the
# collector notices that the extension host died without killing it:
# $ErrorActionPreference is SilentlyContinue, so the broken-pipe IOException
# would otherwise be swallowed and this process would run forever.
function Write-Snapshot {
    param([object[]]$samples, [int]$sampleMs, [switch]$NoCounters)
    $snap = Get-Snapshot -samples $samples
    # A counter-free snapshot carries no per-process data whatever the
    # -Processes switch says, so don't let it claim otherwise.
    if ($NoCounters) { $snap['procDetail'] = $false }
    # Surface the real cost of a sample, so a machine too busy to hit the
    # requested interval says so instead of silently drifting.
    try { $snap['sampleMs'] = $sampleMs } catch {}
    $json = ConvertTo-Json -InputObject $snap -Depth 8 -Compress
    try {
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
    } catch {
        return $false
    }
    return $true
}

function Test-ParentAlive {
    if ($ParentPid -le 0) { return $true }
    $alive = $null
    try { $alive = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue } catch {}
    return [bool]$alive
}

$paths = Get-CounterPaths

if ($Once) {
    $c = Get-Counter -Counter $paths -ErrorAction SilentlyContinue
    [void](Write-Snapshot -samples @($c.CounterSamples) -sampleMs 0)
    exit 0
}

# First paint: a counter-free snapshot, on stdout within a few seconds of
# spawn. It already carries adapter identity from DXGI plus live NVIDIA stats
# from nvidia-smi; only the counter-derived fields (engine %, adapter memory,
# per-process rows) are missing. The streaming query below pays its full
# wildcard enumeration BEFORE its first sample — ~30 s on an idle machine and
# several minutes on a loaded one — and until now the extension showed nothing
# at all for that whole window.
if (-not (Write-Snapshot -samples @() -sampleMs 0 -NoCounters)) { exit 0 }
if (-not (Test-ParentAlive)) { exit 0 }

# ONE streaming query for the whole session. Get-Counter enumerates the ~1500
# '\GPU Engine(*)' instances when the query opens and reuses that expansion for
# every later sample, so cost per snapshot drops from ~14 s to the sample
# interval itself. The old loop called Get-Counter afresh each iteration, paid
# the full enumeration every time, overran its own interval by ~7x, and — since
# it only slept when the interval had budget left over — then never slept at
# all. That is what pinned a core at 84%.
$intervalSec = [int][Math]::Max(1, [Math]::Round($IntervalMs / 1000.0))
$sw = [System.Diagnostics.Stopwatch]::StartNew()

Get-Counter -Counter $paths -SampleInterval $intervalSec -MaxSamples ([int]::MaxValue) -ErrorAction SilentlyContinue |
    ForEach-Object {
        $elapsed = [int]$sw.ElapsedMilliseconds
        $sw.Restart()
        if (-not (Write-Snapshot -samples @($_.CounterSamples) -sampleMs $elapsed)) { exit 0 }
        if (-not (Test-ParentAlive)) { exit 0 }
    }

# Falling out of the pipeline means the query failed to open at all (no GPU
# counters on this machine, or the performance counter service is unavailable).
# Exit non-zero so the extension's backoff notices rather than assuming success.
exit 1
