// GPU Monitor collector.
//
// Shipped ready-built in the extension package as bin/<rid>/gpumon.exe, a Native AOT
// program (one small native file, no JIT, a few megabytes of memory). When that one
// cannot be used, the extension builds this file once per version with the installed
// .NET SDK: as a Native AOT program when the C++ build tools are present, otherwise as a
// normal .NET program. It writes one JSON object per line to stdout and reads commands
// from stdin:
//   interval <ms>        change the sampling interval (from the next sample on)
//   processes <0|1>      turn per-process counters and name resolution on or off
//   rows <n>             maximum number of process rows per snapshot
//   sample               take a sample now
//   kill <pid> <start>   end a process, if it is still the one with that creation time
//   guard <pid>          an nvidia-smi to take along when the extension host goes away
// End of stdin means the extension host is gone, so the process exits.
//
// Counters are read through PDH with wildcard instances, so nothing is enumerated up
// front. A GPU's load, and a process's load, is that of its busiest engine, which is how
// Task Manager reports it; an engine's load is the sum over the processes using it.
//
// Everything here is Native AOT compatible: no COM interop, no reflection, and structures
// are read through pointers.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// The libraries this program calls through DllImport (dxgi, pdh, cfgmgr32, ntdll and so
// on) are loaded from System32 only, not from the program's own folder. This does not
// cover the libraries in the program's import table, which Windows loads before any of
// this code runs. KnownDLLs such as kernel32 always come from System32, but for the
// others (in a Native AOT build: bcrypt.dll and version.dll) Windows looks in the
// program's folder first. That is why the extension runs this program only from a
// folder that holds nothing else.
[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace GpuMon
{
    internal sealed class Adapter
    {
        public int Id;
        public string Name;
        public string Vendor;
        public long Luid;
        public long VramMB;
        public long SharedMB;
        public uint VendorId;
        public uint DeviceId;
        public bool Integrated;
        // Software and Microsoft basic/remote adapters: their counters are claimed so they
        // are never mistaken for another adapter's, but they are never shown.
        public bool Hidden;
        // Hidden as a duplicate registration; shown again if its counters ever appear.
        public bool Ghost;
        public int SeenGen = -1;
        public bool HasMem;
        public double Util;
        // The process with the busiest single engine on this adapter, which is the
        // process with the highest load by Task Manager's rule. Tracked whether or not
        // per-process detail is on, since it costs one comparison per counter instance.
        public int TopPid, LastTopPid;
        public double TopUtil;
        public double DedBytes;
        public double SharedBytes;
        public int Power = -1;
        public readonly Dictionary<string, double> Engines = new Dictionary<string, double>();
    }

    // ---------------------------------------------------------------- DXGI
    [StructLayout(LayoutKind.Sequential)]
    internal unsafe struct DXGI_ADAPTER_DESC1
    {
        public fixed char Description[128];
        public uint VendorId, DeviceId, SubSysId, Revision;
        public nuint DedicatedVideoMemory, DedicatedSystemMemory, SharedSystemMemory;
        public uint LuidLow;
        public int LuidHigh;
        public uint Flags;
    }

    // DXGI is called through the COM vtables directly. Slots: IUnknown 0-2, IDXGIObject 3-6,
    // IDXGIFactory 7-11, IDXGIFactory1::EnumAdapters1 12; IDXGIAdapter 7-9,
    // IDXGIAdapter1::GetDesc1 10.
    internal static unsafe class Dxgi
    {
        [DllImport("dxgi.dll")]
        private static extern int CreateDXGIFactory1(Guid* riid, void** factory);

        private static void Release(void* unknown)
        {
            ((delegate* unmanaged[Stdcall]<void*, uint>)(*(void***)unknown)[2])(unknown);
        }

        public static List<Adapter> Enumerate()
        {
            List<Adapter> list = new List<Adapter>();
            void* factory = null;
            try
            {
                Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387"); // IDXGIFactory1
                if (CreateDXGIFactory1(&iid, &factory) != 0 || factory == null) return list;
            }
            catch { return list; }
            try
            {
                for (uint i = 0; i < 64; i++)
                {
                    void* a = null;
                    int hr = ((delegate* unmanaged[Stdcall]<void*, uint, void**, int>)(*(void***)factory)[12])(factory, i, &a);
                    if (hr != 0 || a == null) break; // DXGI_ERROR_NOT_FOUND ends the list
                    try
                    {
                        DXGI_ADAPTER_DESC1 d;
                        if (((delegate* unmanaged[Stdcall]<void*, DXGI_ADAPTER_DESC1*, int>)(*(void***)a)[10])(a, &d) != 0) continue;
                        long luid = ((long)d.LuidHigh << 32) | d.LuidLow;
                        bool dup = false;
                        foreach (Adapter x in list) if (x.Luid == luid) { dup = true; break; }
                        if (dup) continue;
                        string name = new string(d.Description, 0, 128);
                        int end = name.IndexOf('\0');
                        Adapter ad = new Adapter();
                        ad.Id = list.Count;
                        ad.Name = (end >= 0 ? name.Substring(0, end) : name).Trim();
                        ad.Luid = luid;
                        ad.VramMB = (long)((ulong)d.DedicatedVideoMemory / 1048576UL);
                        ad.SharedMB = (long)((ulong)d.SharedSystemMemory / 1048576UL);
                        ad.Vendor = VendorName(d.VendorId);
                        ad.VendorId = d.VendorId;
                        ad.DeviceId = d.DeviceId;
                        ad.Hidden = (d.Flags & 2) != 0 || d.VendorId == 0x1414;
                        // NVIDIA parts are never integrated on Windows. Everything else with a
                        // small carve-out is: Intel iGPUs report ~128 MB, AMD APUs 512 MB to
                        // 2 GB by default, while discrete Arc/Radeon cards start at 4 GB.
                        ad.Integrated = ad.Vendor != "nvidia" && ad.VramMB <= 2048;
                        list.Add(ad);
                    }
                    finally { Release(a); }
                }
            }
            finally { Release(factory); }
            return list;
        }

        private static string VendorName(uint id)
        {
            switch (id)
            {
                case 0x10DE: return "nvidia";
                case 0x8086: return "intel";
                case 0x1002:
                case 0x1022: return "amd";
                case 0x5143: return "qualcomm";
                case 0x1414: return "microsoft";
                default: return "other";
            }
        }
    }

    // ---------------------------------------------------------------- PDH
    [StructLayout(LayoutKind.Sequential)]
    internal struct PdhFmtValue { public uint CStatus; public double Value; }

    [StructLayout(LayoutKind.Sequential)]
    internal struct PdhFmtItem { public IntPtr Name; public PdhFmtValue Fmt; }

    internal static class PdhApi
    {
        public const uint PDH_MORE_DATA = 0x800007D2;
        public const uint PDH_INVALID_ARGUMENT = 0xC0000BBD;
        public const uint PDH_FMT_DOUBLE = 0x00000200;

        [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
        public static extern uint PdhOpenQueryW(string source, IntPtr user, out IntPtr query);
        [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
        public static extern uint PdhAddEnglishCounterW(IntPtr query, string path, IntPtr user, out IntPtr counter);
        [DllImport("pdh.dll")]
        public static extern uint PdhRemoveCounter(IntPtr counter);
        [DllImport("pdh.dll")]
        public static extern uint PdhCloseQuery(IntPtr query);
        [DllImport("pdh.dll")]
        public static extern uint PdhCollectQueryData(IntPtr query);
        [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
        public static extern uint PdhGetFormattedCounterArrayW(IntPtr counter, uint format, ref uint bufferSize, out uint itemCount, IntPtr buffer);
    }

    internal unsafe sealed class PdhCounter
    {
        public IntPtr Handle;
        private IntPtr buf;
        private uint cap;
        public PdhFmtItem* Items;
        public int Count;

        public static PdhCounter Add(IntPtr query, string path)
        {
            IntPtr h;
            if (PdhApi.PdhAddEnglishCounterW(query, path, IntPtr.Zero, out h) != 0) return null;
            PdhCounter c = new PdhCounter();
            c.Handle = h;
            return c;
        }

        // The buffer is kept and grown, never freed per sample, and the usual case is one
        // call into it. Only when it turns out too small is the required size asked for,
        // with an empty buffer: the size PDH reports back for a non-empty buffer that is
        // too small is not reliable, and some Windows versions fail that call outright.
        public bool Read()
        {
            Count = 0;
            for (int attempt = 0; attempt < 3; attempt++)
            {
                uint size, n, st;
                if (cap != 0)
                {
                    size = cap;
                    st = PdhApi.PdhGetFormattedCounterArrayW(Handle, PdhApi.PDH_FMT_DOUBLE, ref size, out n, buf);
                    if (st == 0) { Items = (PdhFmtItem*)buf; Count = (int)n; return true; }
                    if (st != PdhApi.PDH_MORE_DATA && st != PdhApi.PDH_INVALID_ARGUMENT) return false;
                }
                size = 0;
                st = PdhApi.PdhGetFormattedCounterArrayW(Handle, PdhApi.PDH_FMT_DOUBLE, ref size, out n, IntPtr.Zero);
                if (st != PdhApi.PDH_MORE_DATA || size == 0) return false;
                uint want = Math.Max(size, cap);
                want += want / 4 + 4096;
                if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
                buf = IntPtr.Zero; cap = 0;
                buf = Marshal.AllocHGlobal((int)want);
                cap = want;
            }
            return false;
        }

        public void Free()
        {
            if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
            buf = IntPtr.Zero; cap = 0; Count = 0;
        }

        public void Remove()
        {
            PdhApi.PdhRemoveCounter(Handle);
            Free();
        }
    }

    // One PDH query with its wildcard counters.
    internal sealed class QuerySet
    {
        public IntPtr Query;
        public PdhCounter Engine, AdDed, AdShr, PrDed, PrShr;

        public static QuerySet Open(bool procs)
        {
            QuerySet q = new QuerySet();
            try
            {
                if (PdhApi.PdhOpenQueryW(null, IntPtr.Zero, out q.Query) != 0) return null;
            }
            catch { return null; }
            q.Engine = PdhCounter.Add(q.Query, @"\GPU Engine(*)\Utilization Percentage");
            q.AdDed = PdhCounter.Add(q.Query, @"\GPU Adapter Memory(*)\Dedicated Usage");
            q.AdShr = PdhCounter.Add(q.Query, @"\GPU Adapter Memory(*)\Shared Usage");
            if (q.Engine == null && q.AdDed == null) { q.Close(); return null; }
            if (procs) q.AddProcs();
            return q;
        }

        public void AddProcs()
        {
            if (PrDed != null) return;
            PrDed = PdhCounter.Add(Query, @"\GPU Process Memory(*)\Dedicated Usage");
            PrShr = PdhCounter.Add(Query, @"\GPU Process Memory(*)\Shared Usage");
        }

        public void RemoveProcs()
        {
            if (PrDed != null) { PrDed.Remove(); PrDed = null; }
            if (PrShr != null) { PrShr.Remove(); PrShr = null; }
        }

        public void Close()
        {
            foreach (PdhCounter c in new PdhCounter[] { Engine, AdDed, AdShr, PrDed, PrShr }) if (c != null) c.Free();
            if (Query != IntPtr.Zero) PdhApi.PdhCloseQuery(Query);
            Query = IntPtr.Zero;
        }
    }

    // Parses counter instance names in place, without allocating a string per instance.
    internal unsafe struct Cur
    {
        public char* P;
        public Cur(char* p) { P = p; }

        public bool Lit(string s)
        {
            for (int i = 0; i < s.Length; i++) if (P[i] != s[i]) return false;
            P += s.Length;
            return true;
        }

        public bool Int(out int v)
        {
            v = 0;
            char* s = P;
            uint d;
            while ((d = (uint)(*P - '0')) <= 9) { v = v * 10 + (int)d; P++; }
            return P != s;
        }

        public bool Hex(out uint v)
        {
            v = 0;
            if (P[0] != '0' || (P[1] != 'x' && P[1] != 'X')) return false;
            P += 2;
            char* s = P;
            while (true)
            {
                uint ch = *P;
                uint d = ch - '0';
                if (d > 9)
                {
                    // ch | 0x20 folds 'A'-'F' onto 'a'-'f'; one unsigned compare covers the range.
                    d = (ch | 0x20u) - 'a';
                    if (d > 5) break;
                    d += 10;
                }
                v = (v << 4) | d;
                P++;
            }
            return P != s;
        }

        public bool Luid(out long luid)
        {
            uint hi, lo;
            luid = 0;
            if (!Lit("luid_") || !Hex(out hi) || !Lit("_") || !Hex(out lo)) return false;
            luid = ((long)hi << 32) | lo;
            return true;
        }

        public string Rest() { return new string(P); }
    }

    internal struct EngKey : IEquatable<EngKey>
    {
        public long Luid; public int Phys; public int Eng;
        public EngKey(long luid, int phys, int eng) { Luid = luid; Phys = phys; Eng = eng; }
        public bool Equals(EngKey o) { return Luid == o.Luid && Phys == o.Phys && Eng == o.Eng; }
        public override bool Equals(object o) { return o is EngKey && Equals((EngKey)o); }
        public override int GetHashCode()
        {
            // LUIDs differ only in their low bits and engine indices are small, so fold the
            // halves together and spread phys/eng into the high bits.
            return ((int)Luid ^ (int)(Luid >> 32)) ^ (Phys << 24) ^ (Eng * unchecked((int)0x9E3779B1));
        }
    }

    internal sealed class Engine { public long Luid; public string Type; public double Sum, Max; public int Gen, MaxPid; }

    internal sealed class ProcAgg
    {
        public int Pid, Gen;
        public bool Continuous;
        public double Util; public long UtilLuid; public string Engine;
        public double Ded, DedMax; public long DedLuid;
        public double Shared, SharedMax; public long SharedLuid;
    }

    // ---------------------------------------------------------------- Collector
    internal unsafe sealed class Collector
    {
        private const double MB = 1048576.0;
        private readonly List<Adapter> adapters;
        private readonly Dictionary<long, Adapter> byLuid = new Dictionary<long, Adapter>();
        private readonly Dictionary<EngKey, Engine> engines = new Dictionary<EngKey, Engine>();
        private readonly Dictionary<int, ProcAgg> procs = new Dictionary<int, ProcAgg>();
        private readonly HashSet<long> seenLuids = new HashSet<long>();
        private readonly List<ProcAgg> rows = new List<ProcAgg>();
        private readonly List<string> notes = new List<string>();
        private readonly List<long> unknown = new List<long>();
        private readonly HashSet<long> triedUnknown = new HashSet<long>();
        // Counters are rebuilt on a fresh query every so often. A wildcard counter is
        // expected to pick up new instances by itself, but that is not documented, and a
        // rebuild also releases whatever PDH keeps for instances that are long gone.
        private const int RebuildEvery = 150;
        private QuerySet qs, pending;
        private int sinceRebuild;
        private int gen;
        private bool mapped;
        private int nextEnum = 30, enumStep = 30;
        public bool Processes;
        public bool HasCounters;
        public bool DiagPending;
        public int Samples;

        public Collector(List<Adapter> list)
        {
            adapters = list;
            foreach (Adapter a in list) byLuid[a.Luid] = a;
        }

        public bool Open()
        {
            qs = QuerySet.Open(Processes);
            HasCounters = qs != null;
            return HasCounters;
        }

        public void SetProcesses(bool on)
        {
            Processes = on;
            if (pending != null) { pending.Close(); pending = null; }
            if (qs == null) return;
            if (on) qs.AddProcs();
            else { qs.RemoveProcs(); procs.Clear(); }
        }

        public void Collect()
        {
            Begin();
            if (pending != null)
            {
                // Primed at the end of the previous sample, so its rates cover one interval.
                if (qs != null) qs.Close();
                qs = pending;
                pending = null;
            }
            if (qs != null && PdhApi.PdhCollectQueryData(qs.Query) == 0)
            {
                Feed(qs.Engine, 0); Feed(qs.AdDed, 1); Feed(qs.AdShr, 2);
                if (Processes) { Feed(qs.PrDed, 3); Feed(qs.PrShr, 4); }
            }
            End();
            if (qs != null && ++sinceRebuild >= RebuildEvery)
            {
                sinceRebuild = 0;
                QuerySet fresh = QuerySet.Open(Processes);
                if (fresh != null) { PdhApi.PdhCollectQueryData(fresh.Query); pending = fresh; }
            }
        }

        private void Feed(PdhCounter c, int kind)
        {
            if (c == null || !c.Read()) return;
            PdhFmtItem* it = c.Items;
            for (int i = 0; i < c.Count; i++, it++)
            {
                if (it->Fmt.CStatus > 1 || it->Name == IntPtr.Zero) continue;
                double v = it->Fmt.Value;
                if (double.IsNaN(v) || v < 0) v = 0;
                if (v == 0 && kind >= 3) continue;
                switch (kind)
                {
                    case 0: FeedEngine((char*)it->Name, v); break;
                    case 1: FeedAdapterMem((char*)it->Name, v, false); break;
                    case 2: FeedAdapterMem((char*)it->Name, v, true); break;
                    case 3: FeedProcMem((char*)it->Name, v, false); break;
                    case 4: FeedProcMem((char*)it->Name, v, true); break;
                }
            }
        }

        public void Begin()
        {
            gen++;
            seenLuids.Clear();
            foreach (Adapter a in adapters) { a.Util = 0; a.DedBytes = 0; a.SharedBytes = 0; a.HasMem = false; a.Engines.Clear(); a.TopPid = 0; a.TopUtil = 0; }
        }

        // pid_<n>_luid_0x<hi>_0x<lo>_phys_<n>_eng_<n>_engtype_<type>
        public void FeedEngine(char* name, double v)
        {
            Cur c = new Cur(name);
            int pid, phys, eng;
            long luid;
            if (!c.Lit("pid_") || !c.Int(out pid) || !c.Lit("_") || !c.Luid(out luid) ||
                !c.Lit("_phys_") || !c.Int(out phys) || !c.Lit("_eng_") || !c.Int(out eng) || !c.Lit("_engtype_")) return;
            EngKey k = new EngKey(luid, phys, eng);
            Engine e;
            if (!engines.TryGetValue(k, out e))
            {
                e = new Engine();
                e.Luid = luid;
                e.Type = c.Rest();
                engines[k] = e;
            }
            if (e.Gen != gen) { e.Gen = gen; e.Sum = 0; e.Max = 0; e.MaxPid = 0; }
            if (v <= 0) return;
            e.Sum += v;
            if (v > e.Max) { e.Max = v; e.MaxPid = pid; }
            if (!Processes) return;
            ProcAgg p = Proc(pid);
            if (v > p.Util) { p.Util = v; p.UtilLuid = luid; p.Engine = e.Type; }
        }

        // luid_0x<hi>_0x<lo>_phys_<n>
        public void FeedAdapterMem(char* name, double v, bool shared)
        {
            Cur c = new Cur(name);
            long luid;
            if (!c.Luid(out luid)) return;
            seenLuids.Add(luid);
            Adapter a = Find(luid);
            if (a == null) return;
            a.SeenGen = gen;
            a.HasMem = true;
            if (shared) a.SharedBytes += v; else a.DedBytes += v;
        }

        // pid_<n>_luid_0x<hi>_0x<lo>_phys_<n>
        public void FeedProcMem(char* name, double v, bool shared)
        {
            Cur c = new Cur(name);
            int pid;
            long luid;
            if (!c.Lit("pid_") || !c.Int(out pid) || !c.Lit("_") || !c.Luid(out luid)) return;
            ProcAgg p = Proc(pid);
            if (shared)
            {
                p.Shared += v;
                if (v > p.SharedMax) { p.SharedMax = v; p.SharedLuid = luid; }
            }
            else
            {
                p.Ded += v;
                if (v > p.DedMax) { p.DedMax = v; p.DedLuid = luid; }
            }
        }

        public void End()
        {
            foreach (Engine e in engines.Values)
            {
                if (e.Gen != gen) continue;
                seenLuids.Add(e.Luid);
                Adapter a = Find(e.Luid);
                if (a == null) continue;
                a.SeenGen = gen;
                double s = Math.Min(100.0, e.Sum);
                if (s > a.Util) a.Util = s;
                if (e.Max > a.TopUtil) { a.TopUtil = e.Max; a.TopPid = e.MaxPid; }
                double cur;
                if (!a.Engines.TryGetValue(e.Type, out cur) || s > cur) a.Engines[e.Type] = s;
            }
            foreach (Adapter a in adapters)
            {
                if (a.Ghost && a.SeenGen == gen)
                {
                    a.Ghost = false; a.Hidden = false;
                    Note("showing " + a.Name + " " + LuidHex(a.Luid) + " again: its counters appeared");
                }
            }
            ReadPower();
            if (seenLuids.Count > 0)
            {
                Samples++;
                if (!mapped) Map();
                else if (Samples >= nextEnum)
                {
                    // Adapters that have stopped matching the counters usually mean a driver
                    // update or GPU reset handed out new LUIDs. Checked with a growing gap.
                    // Reading the adapter list touches every GPU driver and may wake a sleeping
                    // GPU, so an unknown counter LUID is looked into once, not periodically.
                    bool news = Unmatched().Count > 0;
                    if (triedUnknown.Count > 64) triedUnknown.Clear();
                    foreach (long l in Unknown3D()) if (triedUnknown.Add(l)) news = true;
                    if (news)
                    {
                        if (Reenumerate()) { enumStep = 30; triedUnknown.Clear(); } else { Map(); enumStep = Math.Min(enumStep * 2, 1920); }
                    }
                    else enumStep = 30;
                    nextEnum = Samples + enumStep;
                }
            }
            if ((gen & 63) == 0) Prune();
        }

        public void ReadPower()
        {
            foreach (Adapter a in adapters) if (!a.Hidden) a.Power = DevPower.State(a.VendorId, a.DeviceId);
        }

        private Adapter Find(long luid)
        {
            Adapter a;
            return byLuid.TryGetValue(luid, out a) ? a : null;
        }

        private ProcAgg Proc(int pid)
        {
            ProcAgg p;
            if (!procs.TryGetValue(pid, out p)) { p = new ProcAgg(); p.Pid = pid; procs[pid] = p; }
            if (p.Gen != gen)
            {
                // Present in the previous sample too: same process, since a PID's counter
                // instances disappear when it exits.
                p.Continuous = p.Gen == gen - 1;
                p.Gen = gen; p.Util = 0; p.UtilLuid = 0; p.Engine = null;
                p.Ded = 0; p.DedMax = 0; p.DedLuid = 0; p.Shared = 0; p.SharedMax = 0; p.SharedLuid = 0;
            }
            return p;
        }

        private List<Adapter> Unmatched()
        {
            List<Adapter> r = new List<Adapter>();
            foreach (Adapter a in adapters) if (!a.Hidden && a.SeenGen != gen) r.Add(a);
            return r;
        }

        // Counter LUIDs that belong to no known adapter and have a 3D engine, which rules
        // out NPUs and other compute-only devices.
        private List<long> Unknown3D()
        {
            unknown.Clear();
            foreach (long l in seenLuids)
            {
                if (byLuid.ContainsKey(l)) continue;
                foreach (Engine e in engines.Values)
                    if (e.Gen == gen && e.Luid == l && e.Type != null && e.Type.StartsWith("3D", StringComparison.OrdinalIgnoreCase)) { unknown.Add(l); break; }
            }
            return unknown;
        }

        private void Note(string text)
        {
            if (notes.Count >= 16) notes.RemoveAt(0);
            notes.Add(text);
            DiagPending = true;
        }

        // Normally every DXGI LUID appears in the counters. Two exceptions are handled:
        //  - a ghost: a second registration of an adapter under a LUID the counters never
        //    report, alongside a same-named adapter that they do. It is hidden until its
        //    counters appear.
        //  - a single adapter whose LUID is missing while the counters report exactly one
        //    unknown LUID with a 3D engine. The two are treated as the same adapter.
        private void Map()
        {
            if (!mapped) DiagPending = true;
            mapped = true;
            List<Adapter> missing = Unmatched();
            if (missing.Count == 0) return;
            for (int i = missing.Count - 1; i >= 0; i--)
            {
                Adapter m = missing[i];
                foreach (Adapter a in adapters)
                {
                    if (a != m && !a.Hidden && a.Name == m.Name && a.SeenGen == gen)
                    {
                        m.Hidden = true; m.Ghost = true;
                        Note("hid duplicate " + m.Name + " " + LuidHex(m.Luid));
                        missing.RemoveAt(i);
                        break;
                    }
                }
            }
            if (missing.Count != 1) return;
            List<long> u = Unknown3D();
            if (u.Count == 1)
            {
                byLuid[u[0]] = missing[0];
                Note("mapped counter LUID " + LuidHex(u[0]) + " to " + missing[0].Name + " " + LuidHex(missing[0].Luid));
            }
        }

        // Reads the adapter list again. Returns true if it changed.
        private bool Reenumerate()
        {
            List<Adapter> fresh = Dxgi.Enumerate();
            if (fresh.Count == 0) return false;
            bool same = fresh.Count == adapters.Count;
            if (same)
            {
                for (int i = 0; i < fresh.Count; i++) if (fresh[i].Luid != adapters[i].Luid) { same = false; break; }
            }
            if (same) return false;
            adapters.Clear();
            adapters.AddRange(fresh);
            byLuid.Clear();
            foreach (Adapter a in adapters) byLuid[a.Luid] = a;
            mapped = false;
            DevPower.Reset();
            Note("adapter list changed; read again");
            return true;
        }

        private void Prune()
        {
            List<EngKey> deadE = null;
            foreach (KeyValuePair<EngKey, Engine> kv in engines)
                if (gen - kv.Value.Gen > 64) { if (deadE == null) deadE = new List<EngKey>(); deadE.Add(kv.Key); }
            if (deadE != null) foreach (EngKey k in deadE) engines.Remove(k);
            List<int> deadP = null;
            foreach (KeyValuePair<int, ProcAgg> kv in procs)
                if (gen - kv.Value.Gen > 64) { if (deadP == null) deadP = new List<int>(); deadP.Add(kv.Key); }
            if (deadP != null) foreach (int k in deadP) procs.Remove(k);
            ProcNames.Prune(gen);
        }

        public static string LuidHex(long l) { return "0x" + l.ToString("x", CultureInfo.InvariantCulture); }

        private int AdapterId(long luid)
        {
            Adapter a = Find(luid);
            return a == null || a.Hidden ? -1 : a.Id;
        }

        // ------------------------------------------------------------ JSON
        public string Snapshot(StringBuilder sb, bool counters, int sampleMs, int maxRows, int onBattery)
        {
            Fill(sb, counters, sampleMs, maxRows, onBattery);
            return sb.ToString();
        }

        // Writes the snapshot into sb. The caller sends sb straight to stdout, so no string
        // is made per sample.
        public void Fill(StringBuilder sb, bool counters, int sampleMs, int maxRows, int onBattery)
        {
            sb.Length = 0;
            sb.Append("{\"v\":2,\"ts\":"); Json.Int(sb, Json.Now());
            sb.Append(",\"platform\":\"windows\",\"source\":\"").Append(counters && HasCounters ? "pdh" : "dxgi").Append('"');
            sb.Append(",\"sampleMs\":"); Json.Int(sb, sampleMs);
            sb.Append(",\"procDetail\":").Append(counters && Processes && HasCounters ? "true" : "false");
            sb.Append(",\"onBattery\":").Append(onBattery < 0 ? "null" : (onBattery == 1 ? "true" : "false"));
            sb.Append(",\"adapters\":[");
            bool first = true;
            foreach (Adapter a in adapters)
            {
                if (a.Hidden) continue;
                if (!first) sb.Append(',');
                first = false;
                bool live = counters && (a.SeenGen == gen || a.HasMem || a.Util > 0);
                sb.Append("{\"id\":"); Json.Int(sb, a.Id);
                sb.Append(",\"name\":"); Json.Str(sb, a.Name);
                sb.Append(",\"vendor\":"); Json.Str(sb, a.Vendor);
                sb.Append(",\"integrated\":").Append(a.Integrated ? "true" : "false");
                sb.Append(",\"luid\":\"").Append(LuidHex(a.Luid)).Append('"');
                sb.Append(",\"util\":"); if (live) Json.Num(sb, a.Util); else sb.Append("null");
                sb.Append(",\"engines\":{");
                if (live)
                {
                    bool ef = true;
                    foreach (KeyValuePair<string, double> kv in a.Engines)
                    {
                        if (kv.Value < 0.05) continue;
                        if (!ef) sb.Append(',');
                        ef = false;
                        Json.Str(sb, kv.Key); sb.Append(':'); Json.Num(sb, kv.Value);
                    }
                }
                sb.Append('}');
                sb.Append(",\"memUsedMB\":"); if (live && a.HasMem) Json.Int(sb, (long)Math.Round(a.DedBytes / MB)); else sb.Append("null");
                sb.Append(",\"memSharedMB\":"); if (live && a.HasMem) Json.Int(sb, (long)Math.Round(a.SharedBytes / MB)); else sb.Append("null");
                sb.Append(",\"memTotalMB\":"); if (a.VramMB > 512) Json.Int(sb, a.VramMB); else sb.Append("null");
                sb.Append(",\"memSharedTotalMB\":"); if (a.SharedMB > 0) Json.Int(sb, a.SharedMB); else sb.Append("null");
                sb.Append(",\"power\":"); if (a.Power >= 0) sb.Append("\"D").Append((char)('0' + a.Power)).Append('"'); else sb.Append("null");
                sb.Append(",\"top\":");
                if (live && a.TopPid > 0 && a.TopUtil >= 0.5)
                {
                    ProcEntry te = ProcNames.Get(a.TopPid, gen, a.TopPid == a.LastTopPid);
                    sb.Append("{\"pid\":"); Json.Int(sb, a.TopPid);
                    sb.Append(",\"name\":"); Json.Str(sb, te.Name);
                    sb.Append(",\"title\":"); Json.Str(sb, te.Title);
                    sb.Append(",\"util\":"); Json.Num(sb, Math.Min(100.0, a.TopUtil));
                    sb.Append('}');
                }
                else sb.Append("null");
                a.LastTopPid = a.TopPid;
                sb.Append('}');
            }
            sb.Append("],\"processes\":[");
            if (counters && Processes) AppendProcesses(sb, maxRows);
            sb.Append("]}");
        }

        private void AppendProcesses(StringBuilder sb, int maxRows)
        {
            rows.Clear();
            foreach (ProcAgg p in procs.Values)
            {
                if (p.Gen != gen) continue;
                if (p.Util >= 0.05 || p.Ded >= 4 * MB || p.Shared >= 64 * MB) rows.Add(p);
            }
            rows.Sort(delegate (ProcAgg x, ProcAgg y)
            {
                int c = y.Util.CompareTo(x.Util);
                if (c != 0) return c;
                c = y.Ded.CompareTo(x.Ded);
                return c != 0 ? c : y.Shared.CompareTo(x.Shared);
            });
            int n = Math.Min(rows.Count, Math.Max(1, maxRows));
            for (int i = 0; i < n; i++)
            {
                ProcAgg p = rows[i];
                ProcEntry e = ProcNames.Get(p.Pid, gen, p.Continuous);
                long luid = p.Util > 0 ? p.UtilLuid : (p.Ded > 0 ? p.DedLuid : p.SharedLuid);
                if (i > 0) sb.Append(',');
                sb.Append("{\"pid\":"); Json.Int(sb, p.Pid);
                sb.Append(",\"name\":"); Json.Str(sb, e.Name);
                sb.Append(",\"title\":"); Json.Str(sb, e.Title);
                sb.Append(",\"detail\":"); Json.Str(sb, e.Detail);
                sb.Append(",\"path\":"); Json.Str(sb, e.Image);
                // Creation time as a string (it does not fit a JSON number exactly). It
                // identifies the process for the kill command, so a reused PID is refused.
                sb.Append(",\"start\":"); if (e.Created != 0) { sb.Append('"'); Json.Int(sb, e.Created); sb.Append('"'); } else sb.Append("null");
                sb.Append(",\"util\":"); Json.Num(sb, Math.Min(100.0, p.Util));
                sb.Append(",\"engine\":"); Json.Str(sb, p.Engine);
                sb.Append(",\"memMB\":"); Json.Int(sb, (long)Math.Round(p.Ded / MB));
                sb.Append(",\"sharedMB\":"); Json.Int(sb, (long)Math.Round(p.Shared / MB));
                int id = AdapterId(luid);
                sb.Append(",\"gpu\":"); if (id >= 0) Json.Int(sb, id); else sb.Append("null");
                sb.Append('}');
            }
        }

        public string Diag(StringBuilder sb)
        {
            FillDiag(sb);
            return sb.ToString();
        }

        public void FillDiag(StringBuilder sb)
        {
            DiagPending = false;
            sb.Length = 0;
            sb.Append("{\"diag\":{\"dxgi\":[");
            for (int i = 0; i < adapters.Count; i++)
            {
                Adapter a = adapters[i];
                if (i > 0) sb.Append(',');
                sb.Append("{\"id\":").Append(a.Id).Append(",\"name\":"); Json.Str(sb, a.Name);
                sb.Append(",\"luid\":\"").Append(LuidHex(a.Luid)).Append("\",\"vramMB\":").Append(a.VramMB);
                sb.Append(",\"hidden\":").Append(a.Hidden ? "true" : "false");
                sb.Append(",\"inCounters\":").Append(a.SeenGen == gen ? "true" : "false").Append('}');
            }
            sb.Append("],\"counterLuids\":[");
            bool f = true;
            foreach (long l in seenLuids) { if (!f) sb.Append(','); f = false; sb.Append('"').Append(LuidHex(l)).Append('"'); }
            sb.Append("],\"notes\":[");
            for (int i = 0; i < notes.Count; i++) { if (i > 0) sb.Append(','); Json.Str(sb, notes[i]); }
            sb.Append("]}}");
        }
    }

    // ---------------------------------------------------------------- process names
    internal sealed class ProcEntry
    {
        public long Created;
        public long CheckedAt;
        public int LastGen, CheckedGen;
        public string Name, Title, Detail, Image;
        // Path used only to read the file description when no drive-letter path is known.
        public string DescribeFrom;
    }

    internal static unsafe class ProcNames
    {
        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        private static readonly Dictionary<int, ProcEntry> cache = new Dictionary<int, ProcEntry>();
        private static readonly Dictionary<string, string> descByPath = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        private static Dictionary<int, List<string>> services;
        private static long servicesAt = -1000000;
        private static readonly Stopwatch clock = Stopwatch.StartNew();

        private static readonly HashSet<string> Interpreters = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "python", "pythonw", "py", "pyw", "node", "java", "javaw", "deno", "bun", "ruby", "perl", "php",
            "dotnet", "powershell", "pwsh", "wscript", "cscript", "rscript", "julia", "lua", "luajit"
        };

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageNameW(IntPtr h, uint flags, char* buf, ref uint size);
        [DllImport("kernel32.dll")]
        private static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
        [DllImport("ntdll.dll")]
        private static extern int NtQueryInformationProcess(IntPtr h, int infoClass, IntPtr info, int length, out int returned);
        [DllImport("ntdll.dll")]
        private static extern int NtQuerySystemInformation(int infoClass, ref SystemProcessIdInformation info, int length, out int returned);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint QueryDosDeviceW(string device, char* target, uint max);
        [DllImport("kernel32.dll")]
        private static extern bool TerminateProcess(IntPtr h, uint exitCode);

        [StructLayout(LayoutKind.Sequential)]
        private struct SystemProcessIdInformation
        {
            public IntPtr ProcessId;
            public ushort Length, MaximumLength;
            public IntPtr Buffer;
        }

        private static bool noSystemQuery;
        private static Dictionary<string, string> devices;
        private static long devicesAt;

        // Ends a process only if it is still the one the dashboard showed: the handle is
        // opened first and its creation time compared, so a reused PID is never killed.
        public static string Kill(int pid, long created)
        {
            if (pid <= 4 || created == 0) return "not a killable process";
            IntPtr h = IntPtr.Zero;
            try
            {
                h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | 0x0001, false, pid);
                if (h == IntPtr.Zero) return "access denied or process already gone";
                long c, x, k, u;
                if (!GetProcessTimes(h, out c, out x, out k, out u) || c != created) return "the process has exited";
                return TerminateProcess(h, 1) ? null : "Windows refused to end it";
            }
            catch (Exception ex) { return ex.Message; }
            finally { if (h != IntPtr.Zero) CloseHandle(h); }
        }

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr OpenSCManagerW(string machine, string database, uint access);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        private static extern bool EnumServicesStatusExW(IntPtr scm, int level, uint type, uint state, IntPtr buf, uint size,
            out uint needed, out uint returned, ref uint resume, string group);
        [DllImport("advapi32.dll")]
        private static extern bool CloseServiceHandle(IntPtr h);

        [StructLayout(LayoutKind.Sequential)]
        private struct ServiceStatusProcess
        {
            public IntPtr ServiceName, DisplayName;
            public uint Type, State, Controls, Win32Exit, SpecificExit, CheckPoint, WaitHint, ProcessId, Flags;
        }

        public static ProcEntry Get(int pid, int gen, bool continuous)
        {
            ProcEntry e;
            cache.TryGetValue(pid, out e);
            // A PID that was also in the previous sample is the same process, so its entry
            // is reused without opening it. It is still checked every 16th sample.
            if (continuous && e != null && e.Created != 0 && gen - e.CheckedGen < 16) { e.LastGen = gen; return e; }
            // A process that could not be opened is not tried again for 30 s.
            long now = clock.ElapsedMilliseconds;
            if (e != null && e.Created == 0 && now - e.CheckedAt < 30000) { e.LastGen = gen; return e; }
            IntPtr h = IntPtr.Zero;
            try { h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid); } catch { }
            if (h != IntPtr.Zero)
            {
                try
                {
                    long created, x, k, u;
                    if (!GetProcessTimes(h, out created, out x, out k, out u)) created = 0;
                    // Same PID and same creation time: the same process, nothing to resolve.
                    if (e != null && created != 0 && e.Created == created) { e.LastGen = gen; e.CheckedGen = gen; return e; }
                    e = new ProcEntry();
                    e.Created = created;
                    e.Image = ImagePath(h);
                    Fill(e, pid, e.Image != null ? Path.GetFileNameWithoutExtension(e.Image) : null, CommandLine(h));
                }
                finally { CloseHandle(h); }
            }
            else
            {
                // Protected processes (System, csrss, dwm, some anti-cheat and DRM hosts)
                // cannot be opened even for limited queries. Their image path is asked of
                // the system instead, and re-checked every 30 s.
                e = new ProcEntry();
                e.CheckedAt = now;
                string name = null;
                if (pid == 4) name = "System";
                else
                {
                    string nt = NtImagePath(pid);
                    if (nt != null)
                    {
                        name = Path.GetFileNameWithoutExtension(nt.Substring(nt.LastIndexOf('\\') + 1));
                        e.Image = DosPath(nt);
                        if (e.Image == null) e.DescribeFrom = @"\\?\GLOBALROOT" + nt;
                    }
                    if (string.IsNullOrEmpty(name))
                    {
                        name = SnapshotName(pid);
                    }
                }
                Fill(e, pid, name, null);
            }
            e.LastGen = gen;
            e.CheckedGen = gen;
            cache[pid] = e;
            return e;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessEntry32W
        {
            public uint Size, Usage, ProcessId;
            public nuint DefaultHeapId;
            public uint ModuleId, Threads, ParentProcessId;
            public int PriClassBase;
            public uint Flags;
            public fixed char ExeFile[260];
        }

        [DllImport("kernel32.dll")]
        private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll")]
        private static extern bool Process32FirstW(IntPtr snapshot, ProcessEntry32W* entry);
        [DllImport("kernel32.dll")]
        private static extern bool Process32NextW(IntPtr snapshot, ProcessEntry32W* entry);

        // Last resort for a process that cannot be opened: its executable name from a
        // process snapshot. Used at most every 30 s per such process.
        private static string SnapshotName(int pid)
        {
            IntPtr snap = IntPtr.Zero;
            try
            {
                snap = CreateToolhelp32Snapshot(0x2, 0);
                if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return null;
                ProcessEntry32W e;
                e.Size = (uint)sizeof(ProcessEntry32W);
                for (bool ok = Process32FirstW(snap, &e); ok; ok = Process32NextW(snap, &e))
                {
                    if (e.ProcessId != (uint)pid) continue;
                    string exe = new string(e.ExeFile);
                    return exe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? exe.Substring(0, exe.Length - 4) : exe;
                }
            }
            catch { }
            finally { if (snap != IntPtr.Zero && snap != new IntPtr(-1)) CloseHandle(snap); }
            return null;
        }

        // Ends the process with this PID if its executable has the given name.
        public static void KillIfNamed(int pid, string exeName)
        {
            if (pid <= 4) return;
            IntPtr h = IntPtr.Zero;
            try
            {
                h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | 0x0001, false, pid);
                if (h == IntPtr.Zero) return;
                string image = ImagePath(h);
                if (image != null && string.Equals(Path.GetFileName(image), exeName, StringComparison.OrdinalIgnoreCase)) TerminateProcess(h, 1);
            }
            catch { }
            finally { if (h != IntPtr.Zero) CloseHandle(h); }
        }

        // SystemProcessIdInformation (88) returns the NT path of a process image by PID,
        // without opening the process. It is undocumented, so every failure means "unknown".
        private static string NtImagePath(int pid)
        {
            if (noSystemQuery) return null;
            IntPtr b = IntPtr.Zero;
            try
            {
                const int Max = 1024;
                b = Marshal.AllocHGlobal(Max);
                SystemProcessIdInformation info = new SystemProcessIdInformation();
                info.ProcessId = new IntPtr(pid);
                info.Length = 0;
                info.MaximumLength = Max;
                info.Buffer = b;
                int ret;
                if (NtQuerySystemInformation(88, ref info, sizeof(SystemProcessIdInformation), out ret) != 0) return null;
                if (info.Length == 0 || info.Length > Max || info.Buffer != b) return null;
                string path = Marshal.PtrToStringUni(b, info.Length / 2);
                return path.Length > 1 && path[0] == '\\' ? path : null;
            }
            catch (EntryPointNotFoundException) { noSystemQuery = true; return null; }
            catch (DllNotFoundException) { noSystemQuery = true; return null; }
            catch { return null; }
            finally { if (b != IntPtr.Zero) Marshal.FreeHGlobal(b); }
        }

        // \Device\HarddiskVolume3\Windows\x.exe -> C:\Windows\x.exe
        private static string DosPath(string nt)
        {
            try
            {
                long now = clock.ElapsedMilliseconds;
                const int Max = 512;
                char* target = stackalloc char[Max];
                for (int pass = 0; pass < 2; pass++)
                {
                    if (devices != null)
                    {
                        foreach (KeyValuePair<string, string> kv in devices)
                            if (nt.Length > kv.Key.Length && nt[kv.Key.Length] == '\\' && nt.StartsWith(kv.Key, StringComparison.OrdinalIgnoreCase))
                                return kv.Value + nt.Substring(kv.Key.Length);
                        if (now - devicesAt < 60000) return null;
                    }
                    Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    foreach (string drive in Environment.GetLogicalDrives())
                    {
                        if (drive.Length < 2) continue;
                        string letter = drive.Substring(0, 2);
                        // The result is a list of null-terminated strings; the first is current.
                        if (QueryDosDeviceW(letter, target, Max) != 0) map[new string(target)] = letter;
                    }
                    devices = map;
                    devicesAt = now;
                }
            }
            catch { }
            return null;
        }

        public static void Prune(int gen)
        {
            List<int> dead = null;
            foreach (KeyValuePair<int, ProcEntry> kv in cache)
                if (gen - kv.Value.LastGen > 128) { if (dead == null) dead = new List<int>(); dead.Add(kv.Key); }
            if (dead != null) foreach (int k in dead) cache.Remove(k);
            if (descByPath.Count > 512) descByPath.Clear();
        }

        private static void Fill(ProcEntry e, int pid, string name, string cmd)
        {
            e.Name = string.IsNullOrEmpty(name) ? "pid " + pid : name;
            string desc = Describe(e.Image ?? e.DescribeFrom);
            e.DescribeFrom = null;
            e.Title = string.IsNullOrEmpty(desc) ? e.Name : desc;
            e.Detail = Detail(e.Name, cmd, pid);
        }

        private static string Describe(string path)
        {
            if (string.IsNullOrEmpty(path)) return null;
            string d;
            if (descByPath.TryGetValue(path, out d)) return d;
            d = null;
            try
            {
                FileVersionInfo v = FileVersionInfo.GetVersionInfo(path);
                d = Clean(v.FileDescription);
                if (d == null) d = Clean(v.ProductName);
            }
            catch { }
            descByPath[path] = d;
            return d;
        }

        // Text from another program's version resource. Control characters (\x00-\x1f,
        // \x7f-\x9f) and Unicode line breaks become one space, so a description cannot
        // start a new line in the extension's log or anywhere else it is shown.
        private static string Clean(string s)
        {
            if (s == null) return null;
            StringBuilder b = null;
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (char.IsControl(c) || c == '\u2028' || c == '\u2029')
                {
                    if (b == null) b = new StringBuilder(s, 0, i, s.Length);
                    if (b.Length > 0 && b[b.Length - 1] != ' ') b.Append(' ');
                }
                else if (b != null) b.Append(c);
            }
            if (b != null) s = b.ToString();
            s = s.Trim();
            if (s.Length == 0) return null;
            return s.Length > 80 ? s.Substring(0, 80) : s;
        }

        private static string ImagePath(IntPtr h)
        {
            try
            {
                const int Max = 1024;
                char* buf = stackalloc char[Max];
                uint size = Max;
                if (QueryFullProcessImageNameW(h, 0, buf, ref size) && size > 0 && size < Max) return new string(buf, 0, (int)size);
            }
            catch { }
            return null;
        }

        // ProcessCommandLineInformation (60), Windows 8.1 and later. Needs only
        // PROCESS_QUERY_LIMITED_INFORMATION, so it works without reading foreign memory.
        private static string CommandLine(IntPtr h)
        {
            IntPtr b = IntPtr.Zero;
            try
            {
                int len;
                NtQueryInformationProcess(h, 60, IntPtr.Zero, 0, out len);
                if (len <= 0 || len > (1 << 20)) return null;
                b = Marshal.AllocHGlobal(len);
                if (NtQueryInformationProcess(h, 60, b, len, out len) != 0) return null;
                int chars = (ushort)Marshal.ReadInt16(b) / 2;
                IntPtr s = Marshal.ReadIntPtr(b, IntPtr.Size);
                return s == IntPtr.Zero || chars == 0 ? null : Marshal.PtrToStringUni(s, chars);
            }
            catch { return null; }
            finally { if (b != IntPtr.Zero) Marshal.FreeHGlobal(b); }
        }

        internal static string Detail(string name, string cmd, int pid)
        {
            string n = name.ToLowerInvariant();
            if (n == "svchost") return Services(pid);
            if (n == "vmwp") return "Virtual machine";
            if (cmd == null) return null;
            List<string> t = Tokens(cmd);
            string type = Flag(t, "--type=");
            if (type != null)
            {
                switch (type)
                {
                    case "gpu-process": return "GPU process";
                    case "renderer": return "Renderer";
                    case "crashpad-handler": return "Crash handler";
                    case "utility":
                        string sub = Flag(t, "--utility-sub-type=");
                        if (sub == null) return "Utility";
                        int m = sub.IndexOf(".mojom.", StringComparison.Ordinal);
                        return "Utility: " + (m >= 0 ? sub.Substring(m + 7) : sub);
                    default: return type;
                }
            }
            if (Interpreters.Contains(n)) return Script(n, t);
            if (n == "rundll32" && t.Count > 1) return Short(t[1]);
            return null;
        }

        private static string Script(string n, List<string> t)
        {
            for (int i = 1; i < t.Count; i++)
            {
                string a = t[i];
                if (a == "-m" && i + 1 < t.Count) return "-m " + Short(t[i + 1]);
                if ((a == "-jar" || a == "-File" || a == "-file") && i + 1 < t.Count) return Short(t[i + 1]);
                if (a == "-c" || a == "-Command" || a == "-command") return a;
                if (a == "-cp" || a == "-classpath" || a == "-W" || a == "-X") { i++; continue; }
                if (a.Length > 0 && (a[0] == '-' || (a[0] == '/' && n != "node" && n != "python"))) continue;
                return Short(a);
            }
            return null;
        }

        private static string Short(string a)
        {
            int s = Math.Max(a.LastIndexOf('\\'), a.LastIndexOf('/'));
            if (s >= 0 && s < a.Length - 1) a = a.Substring(s + 1);
            return a.Length > 60 ? a.Substring(0, 60) : a;
        }

        private static string Flag(List<string> t, string prefix)
        {
            foreach (string a in t)
                if (a.StartsWith(prefix, StringComparison.Ordinal)) return a.Substring(prefix.Length);
            return null;
        }

        internal static List<string> Tokens(string cmd)
        {
            List<string> r = new List<string>();
            StringBuilder cur = new StringBuilder();
            bool q = false, any = false;
            foreach (char ch in cmd)
            {
                if (ch == '"') { q = !q; any = true; continue; }
                if (!q && (ch == ' ' || ch == '\t'))
                {
                    if (any) { r.Add(cur.ToString()); cur.Length = 0; any = false; }
                    continue;
                }
                cur.Append(ch);
                any = true;
                if (r.Count > 64) break;
            }
            if (any) r.Add(cur.ToString());
            return r;
        }

        private static string Services(int pid)
        {
            long now = clock.ElapsedMilliseconds;
            bool known = services != null && services.ContainsKey(pid);
            if (services == null || now - servicesAt > 15000 || (!known && now - servicesAt > 2000))
            {
                servicesAt = now;
                Dictionary<int, List<string>> map = LoadServices();
                if (map != null) services = map;
            }
            List<string> list;
            if (services == null || !services.TryGetValue(pid, out list) || list.Count == 0) return null;
            return list.Count == 1 ? list[0] : list[0] + " +" + (list.Count - 1);
        }

        private static Dictionary<int, List<string>> LoadServices()
        {
            IntPtr scm = IntPtr.Zero, buf = IntPtr.Zero;
            try
            {
                scm = OpenSCManagerW(null, null, 0x0004);
                if (scm == IntPtr.Zero) return null;
                uint needed, count, resume = 0;
                EnumServicesStatusExW(scm, 0, 0x30, 1, IntPtr.Zero, 0, out needed, out count, ref resume, null);
                if (needed == 0) return null;
                uint size = needed + 8192;
                buf = Marshal.AllocHGlobal((int)size);
                resume = 0;
                if (!EnumServicesStatusExW(scm, 0, 0x30, 1, buf, size, out needed, out count, ref resume, null)) return null;
                Dictionary<int, List<string>> map = new Dictionary<int, List<string>>();
                ServiceStatusProcess* all = (ServiceStatusProcess*)buf;
                for (int i = 0; i < count; i++)
                {
                    ServiceStatusProcess s = all[i];
                    if (s.ProcessId == 0) continue;
                    string dn = Marshal.PtrToStringUni(s.DisplayName);
                    if (string.IsNullOrEmpty(dn)) dn = Marshal.PtrToStringUni(s.ServiceName);
                    List<string> l;
                    if (!map.TryGetValue((int)s.ProcessId, out l)) { l = new List<string>(); map[(int)s.ProcessId] = l; }
                    l.Add(dn);
                }
                return map;
            }
            catch { return null; }
            finally
            {
                if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
                if (scm != IntPtr.Zero) CloseServiceHandle(scm);
            }
        }
    }

    // ---------------------------------------------------------------- helpers
    internal static class Json
    {
        private static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        public static long Now() { return (DateTime.UtcNow - Epoch).Ticks / TimeSpan.TicksPerMillisecond; }

        [ThreadStatic] private static char[] digits;

        // One decimal place, written digit by digit: no string, no culture lookup.
        public static void Num(StringBuilder sb, double v)
        {
            if (!(v > -1e15 && v < 1e15)) v = 0; // also catches NaN
            long t = (long)Math.Round(v * 10.0, MidpointRounding.AwayFromZero);
            if (t < 0) { sb.Append('-'); t = -t; }
            Int(sb, t / 10);
            long f = t % 10;
            if (f != 0) sb.Append('.').Append((char)('0' + f));
        }

        public static void Int(StringBuilder sb, long v)
        {
            if (v < 0) { sb.Append('-'); v = -v; }
            if (v < 10) { sb.Append((char)('0' + v)); return; }
            char[] d = digits ?? (digits = new char[20]);
            int i = d.Length;
            while (v != 0) { d[--i] = (char)('0' + v % 10); v /= 10; }
            sb.Append(d, i, d.Length - i);
        }

        public static void Str(StringBuilder sb, string s)
        {
            if (s == null) { sb.Append("null"); return; }
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20 || c == '\u2028' || c == '\u2029') sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }
    }

    internal static unsafe class Power
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct SYSTEM_POWER_STATUS
        {
            public byte ACLineStatus, BatteryFlag, BatteryLifePercent, SystemStatusFlag;
            public int BatteryLifeTime, BatteryFullLifeTime;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct POWER_THROTTLING_STATE { public uint Version, ControlMask, StateMask; }

        [DllImport("kernel32.dll")]
        private static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS s);
        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll")]
        private static extern bool SetProcessInformation(IntPtr h, int infoClass, ref POWER_THROTTLING_STATE info, uint size);

        // 1 battery, 0 AC, -1 unknown.
        public static int OnBattery()
        {
            try
            {
                SYSTEM_POWER_STATUS s;
                if (!GetSystemPowerStatus(out s)) return -1;
                return s.ACLineStatus == 0 ? 1 : (s.ACLineStatus == 1 ? 0 : -1);
            }
            catch { return -1; }
        }

        [DllImport("kernel32.dll")]
        private static extern bool SetPriorityClass(IntPtr h, uint priority);
        [DllImport("kernel32.dll")]
        private static extern bool SetProcessWorkingSetSize(IntPtr h, nint min, nint max);

        public static void BelowNormal()
        {
            try { SetPriorityClass(GetCurrentProcess(), 0x4000); } catch { }
        }

        // Hands back the pages that were only needed to start up or to serve the dashboard.
        // Whatever is still in use comes straight back from the standby list.
        public static void Trim()
        {
            try { SetProcessWorkingSetSize(GetCurrentProcess(), -1, -1); } catch { }
        }

        // EcoQoS (Windows 11): the scheduler may run this process on efficiency cores at
        // lower clocks. Sampling accuracy is unaffected, since PDH rates use timestamps.
        public static void Eco()
        {
            try
            {
                POWER_THROTTLING_STATE st;
                st.Version = 1; st.ControlMask = 1; st.StateMask = 1;
                SetProcessInformation(GetCurrentProcess(), 4, ref st, (uint)sizeof(POWER_THROTTLING_STATE));
            }
            catch { }
        }
    }

    // Device power state (D0 to D3) of a GPU, read from the PnP manager's cached power
    // data. Nothing is sent to the device, so reading it does not wake a sleeping GPU.
    internal static class DevPower
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct DevPropKey { public Guid Fmtid; public uint Pid; }

        [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
        private static extern int CM_Get_Device_ID_List_SizeW(out uint len, string filter, uint flags);
        [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
        private static extern int CM_Get_Device_ID_ListW(string filter, [Out] char[] buffer, uint len, uint flags);
        [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
        private static extern int CM_Locate_DevNodeW(out uint devInst, string id, uint flags);
        [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
        private static extern int CM_Get_DevNode_PropertyW(uint devInst, ref DevPropKey key, out uint type, [Out] byte[] buffer, ref uint size, uint flags);

        private const string DisplayClass = "{4d36e968-e325-11ce-bfc1-08002be10318}";
        private const uint FilterPresentClass = 0x100 | 0x200;
        // DEVPKEY_Device_PowerData
        private static DevPropKey powerData = new DevPropKey { Fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), Pid = 32 };
        private static readonly Dictionary<long, uint> nodes = new Dictionary<long, uint>();
        private static readonly byte[] buf = new byte[128];
        private static bool dead;

        public static void Reset() { nodes.Clear(); }

        // 0 to 3 for D0 to D3, or -1 when unknown.
        public static int State(uint vendor, uint device)
        {
            if (dead || vendor == 0) return -1;
            try
            {
                long key = ((long)vendor << 32) | device;
                uint inst;
                if (!nodes.TryGetValue(key, out inst)) { inst = Locate(vendor, device); nodes[key] = inst; }
                if (inst == 0) return -1;
                uint type, size = (uint)buf.Length;
                if (CM_Get_DevNode_PropertyW(inst, ref powerData, out type, buf, ref size, 0) != 0 || size < 8) return -1;
                // CM_POWER_DATA: PD_Size, then PD_MostRecentPowerState (D0 = 1 ... D3 = 4).
                int st = BitConverter.ToInt32(buf, 4);
                return st >= 1 && st <= 4 ? st - 1 : -1;
            }
            catch { dead = true; return -1; }
        }

        // The devnode of the one present display device with this PCI vendor and device ID.
        // Two identical cards cannot be told apart this way, so that case reports unknown.
        private static uint Locate(uint vendor, uint device)
        {
            uint len;
            if (CM_Get_Device_ID_List_SizeW(out len, DisplayClass, FilterPresentClass) != 0 || len < 2 || len > (1 << 20)) return 0;
            char[] ids = new char[len];
            if (CM_Get_Device_ID_ListW(DisplayClass, ids, len, FilterPresentClass) != 0) return 0;
            string want = "PCI\\VEN_" + vendor.ToString("X4") + "&DEV_" + device.ToString("X4");
            string found = null;
            foreach (string id in new string(ids).Split(new char[] { '\0' }, StringSplitOptions.RemoveEmptyEntries))
            {
                if (!id.StartsWith(want, StringComparison.OrdinalIgnoreCase)) continue;
                if (found != null) return 0;
                found = id;
            }
            uint inst;
            return found != null && CM_Locate_DevNodeW(out inst, found, 0) == 0 ? inst : 0;
        }
    }

    internal static class Program
    {
        private static volatile int intervalMs = 2000;
        private static volatile bool wantProcs;
        private static volatile int maxRows = 30;
        private static volatile int guardPid;
        private static int force;
        private static readonly AutoResetEvent wake = new AutoResetEvent(false);
        private static readonly object outLock = new object();
        private static StreamWriter output;

        [DllImport("kernel32.dll")]
        private static extern bool SetDefaultDllDirectories(uint flags);

        private static int Main(string[] args)
        {
            // LOAD_LIBRARY_SEARCH_SYSTEM32 for every library loaded from here on, also by
            // system libraries on their own. The import table was resolved before this.
            try { SetDefaultDllDirectories(0x800); } catch { }
            bool eco = false;
            for (int i = 0; i < args.Length; i++)
            {
                int n;
                if (args[i] == "--interval" && i + 1 < args.Length && int.TryParse(args[++i], out n)) intervalMs = Clamp(n);
                else if (args[i] == "--rows" && i + 1 < args.Length && int.TryParse(args[++i], out n)) maxRows = Math.Max(1, Math.Min(200, n));
                else if (args[i] == "--processes") wantProcs = true;
                else if (args[i] == "--eco") eco = true;
            }
            Power.BelowNormal();
            if (eco) Power.Eco();

            output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false), 1 << 14);
            output.AutoFlush = false;

            // Stdin is watched before DXGI and the counter query are opened, which can take
            // seconds: if the extension host goes away meanwhile, the process still exits.
            Thread reader = new Thread(ReadCommands);
            reader.IsBackground = true;
            reader.Start();

            Collector col = new Collector(Dxgi.Enumerate());
            col.Processes = wantProcs;
            bool counters = col.Open();
            StringBuilder sb = new StringBuilder(16384);

            // First paint within milliseconds: adapter identity and power state only. The
            // power state is in it so that a sleeping GPU is known to be asleep from the start.
            col.ReadPower();
            col.Fill(sb, false, 0, maxRows, Power.OnBattery());
            if (!Write(sb)) return 0;
            col.Collect(); // rate counters need a previous sample

            Stopwatch sw = Stopwatch.StartNew();
            long last = 0;
            int cost = 0;
            bool first = true, forced = false;
            // The working set is trimmed once start-up is over, and again after the
            // dashboard has been closed.
            long samples = 0, trimAt = 3;
            while (true)
            {
                if (Interlocked.Exchange(ref force, 0) == 1) forced = true;
                // A sample is never allowed to take more than about a sixth of the time.
                int gap = first ? Math.Min(intervalMs, 1000) : Math.Max(Math.Max(250, intervalMs), cost * 6);
                long due = last + (forced ? Math.Min(gap, 250) : gap);
                long now = sw.ElapsedMilliseconds;
                if (now < due) { wake.WaitOne((int)Math.Min(due - now, 600000)); continue; }
                first = false; forced = false;
                if (wantProcs != col.Processes)
                {
                    col.SetProcesses(wantProcs);
                    if (!wantProcs) trimAt = samples + 2;
                }
                last = sw.ElapsedMilliseconds;
                col.Collect();
                col.Fill(sb, counters, cost, maxRows, Power.OnBattery());
                cost = (int)(sw.ElapsedMilliseconds - last);
                if (!Write(sb)) return 0;
                if (col.DiagPending) { col.FillDiag(sb); if (!Write(sb)) return 0; }
                if (++samples == trimAt) Power.Trim();
            }
        }

        private static int Clamp(int ms) { return Math.Max(250, Math.Min(600000, ms)); }

        private static bool Write(StringBuilder line)
        {
            try
            {
                lock (outLock) { output.Write(line); output.Write('\n'); output.Flush(); }
                return true;
            }
            catch (IOException) { return false; }
            catch (ObjectDisposedException) { return false; }
        }

        private static void ReadCommands()
        {
            try
            {
                TextReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false), false, 256);
                string line;
                while ((line = input.ReadLine()) != null)
                {
                    string[] p = line.Trim().Split(' ');
                    int n = 0;
                    bool num = p.Length > 1 && int.TryParse(p[1], out n);
                    switch (p[0])
                    {
                        // A new interval wakes the loop, which works out its wait again
                        // from it: a shorter interval whose gap since the last sample has
                        // already passed gives a sample at the next loop turn. It does not
                        // force one as `sample` does, because a sample over a very short
                        // window is noisy.
                        case "interval": if (num) intervalMs = Clamp(n); break;
                        case "rows": if (num) maxRows = Math.Max(1, Math.Min(200, n)); break;
                        case "processes": if (num) { wantProcs = n != 0; Interlocked.Exchange(ref force, 1); } break;
                        case "sample": Interlocked.Exchange(ref force, 1); break;
                        case "guard": if (num) guardPid = n; continue;
                        case "kill":
                            long created;
                            if (num && p.Length > 2 && long.TryParse(p[2], out created))
                            {
                                string err = ProcNames.Kill(n, created);
                                StringBuilder sb = new StringBuilder(96);
                                sb.Append("{\"killed\":").Append(n).Append(",\"error\":");
                                Json.Str(sb, err);
                                sb.Append('}');
                                Write(sb);
                            }
                            continue;
                        default: continue;
                    }
                    wake.Set();
                }
            }
            catch { }
            // The extension host is gone. Take the nvidia-smi it started along, if that PID
            // is still an nvidia-smi.
            ProcNames.KillIfNamed(guardPid, "nvidia-smi.exe");
            Environment.Exit(0);
        }
    }
}
