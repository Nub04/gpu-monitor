# GPU Monitor

Source code, releases and issues: [github.com/Nub04/gpu-monitor](https://github.com/Nub04/gpu-monitor)

GPU Monitor shows live load, engine use, VRAM, temperature, power and clocks for integrated and discrete GPUs, and it lists the processes using each GPU by their real program names.

## What it shows

The status bar item shows each GPU's load and temperature, for example `iGPU 3% · dGPU 97% 69°`. Click it to open the dashboard.

The dashboard has one card per GPU with a load history graph, average and peak load, memory bars and an engine breakdown (3D, Compute, Copy, Video Decode and so on). NVIDIA cards also show temperature, power against the power limit, core clock against its maximum, memory clock, memory bus load, SM load, P-state, PCIe link, encoder and decoder load, driver version and what is currently limiting the clocks (power cap, thermal slowdown).

The process table lists the program description from the executable, for example "Desktop Window Manager" or "Visual Studio Code", with the executable name under it. Under that, it adds what the process is doing when that can be found: the services a `svchost.exe` hosts, the role of a Chromium or Electron child ("GPU process", "Renderer"), or the script a Python, Node or Java process is running. Work done inside WSL 2 normally shows up only as `vmwp.exe`. When that VM is using the GPU, the dashboard lists the Linux processes behind it, with their distribution, as rows under the `vmwp` row.

In a VS Code window connected to WSL, the extension normally runs on Windows: its `extensionKind` is `["ui", "workspace"]`, so VS Code runs it on the local side when it is installed there, and the Linux processes show up as rows under `vmwp` as above. It runs inside the distribution only when it is installed in WSL and not on Windows, or when your settings ask for that with `"remote.extensionKind": { "Nub04.gpu-monitor": ["workspace"] }` and it is installed in WSL (Extensions view, Install in WSL). Inside the distribution nvidia-smi lists no processes, so there the table lists the processes that have the GPU device `/dev/dxg` open, with the same name and short detail as the rows under `vmwp`. Their GPU load and memory columns stay empty, because WSL does not give these per process: Windows counts all of WSL's GPU work under `vmwp.exe`, and nvidia-smi in WSL does not list compute processes. A row there means that the process has `/dev/dxg` open, not that it is using the GPU at that moment, and at most `gpuMonitor.processes.maxRows` such rows are listed.

You can sort the table by any column, filter it by name, PID or detail, and end a process from its row after a confirmation. Windows system processes are protected from this.

## Settings

- `gpuMonitor.pollIntervalMs` (2000): sampling interval while the window is focused or the dashboard is visible.
- `gpuMonitor.unfocusedPollIntervalMs` (30000): sampling interval while the window is in the background and the dashboard is hidden.
- `gpuMonitor.unfocusedDelayMs` (15000): how long the window must be in the background before the slower interval starts.
- `gpuMonitor.pauseOnBatteryWhenUnfocused` (true): stop sampling in a background window while on battery.
- `gpuMonitor.nvidia.allowSleep` (true): do not read NVIDIA sensors while the discrete GPU is asleep, and pause them after 30 s of idleness so that it can go to sleep.
- `gpuMonitor.wsl.processLookup` (`user`): `off`, `user` or `root`. With `user`, Linux processes owned by other users, such as a service running as root, are not listed. When the extension runs inside WSL, `off` leaves the table to what nvidia-smi reports, and `user` and `root` both list the processes VS Code may read, which are your own. When VS Code runs as root, `user` lists root's own processes and `root` lists all of them.
- `gpuMonitor.processes.maxRows` (30): rows in the process table.
- `gpuMonitor.collector.nativeAot` (true): when the helper has to be built on your machine, build it as a Native AOT program.
- `gpuMonitor.collector.efficiencyMode` (true): run the Windows collector at below-normal priority with EcoQoS.
- `gpuMonitor.statusBar.enabled`, `gpuMonitor.statusBar.format` (`compact` or `detailed`), `gpuMonitor.statusBar.adapters` (`all`, `discrete` or `integrated`).
- `gpuMonitor.alerts.temperatureC` and `gpuMonitor.alerts.vramPercent` (0 is off): warn once when a GPU crosses the limit, and color the status bar item until it drops back.

All settings are user settings. A workspace cannot change them.

With the status bar item turned off, the dashboard closed and no alert set, nothing uses the readings, so the extension collects nothing and runs no helper process.

Commands: Show Dashboard, Pause/Resume, Restart Collector and Show Log.

## How it works

On Windows a small helper program, `gpumon.exe`, built from `media/gpumon.cs`, collects the readings. The extension uses the first of these that works:

1. The helper that comes with the extension, in `bin/win-x64` or `bin/win-arm64`. Each Windows package carries the one for its CPU only (see Install). It is a Native AOT program: one native file of about 1.1 MB that needs no .NET runtime. Nothing has to be installed for it, on x64 or on Arm.
2. A helper built on your machine with the installed .NET SDK, as in earlier versions. This happens when the bundled helper is missing, fails its check (see Security notes), or cannot start or work (see below). The build runs once per version and stores the result in the extension's global storage folder. It builds a Native AOT program first, which downloads Microsoft's ILCompiler package from nuget.org the first time and needs the Visual Studio C++ build tools. If that fails, or with `gpuMonitor.collector.nativeAot` turned off, a normal .NET program is built instead, with no download. The first build can take a minute or two, and the status bar shows "building collector" while it runs. Builds left in that folder by earlier versions are removed before the helper built on your machine starts, or once the bundled helper has given its first counter reading. A build for the current version is kept.
3. The PowerShell collector, `media/gpu-collector.ps1`, when no helper can be built or started. It samples in whole seconds, has no process descriptions and reads `nvidia-smi` on every sample.

If Windows will not start the bundled helper, for example under Smart App Control or AppLocker, or it exits before its first counter reading, or it sends nothing for 30 s, or it sends its first snapshot and then nothing more by a second limit, the next one starts right away. (The first snapshot a helper sends has no counter data yet, so it does not count.) The second limit runs from the helper's start: 30 s for the first snapshot, plus 30 s or two sampling intervals, whichever is longer, at the interval in use when the helper started. With the default settings that is about a minute after the start, 90 s in a background window, and about 20 minutes at the largest interval the settings allow (10 minutes). If the first snapshot came late, as after a sleep, at least 30 s or two intervals are left after it. The bundled helper is then not tried again until you run Restart Collector. A helper that sends more snapshots by the second limit, but none with counter data, is not ended while it is still sending: see "A machine without GPU performance counters" below. A helper built on your machine that fails twice in a row in these ways gives way to the PowerShell collector, which gets 120 s for its first snapshot. These times are measured with a clock that a change of the system time does not move. A limit that runs out more than 5 s late, as when the computer was asleep, is given once more before the helper is ended, so a reading the helper sent just before the sleep is not lost. Show Log names the collector in use and, when the bundled helper was not used, says why. When Windows refuses to start the bundled helper, Show Log says so once per session and names the collector that runs instead. When Node reports UNKNOWN, as it did for a Smart App Control block, it says that Smart App Control and other application control policies, such as AppLocker, refuse programs that are not signed. When it reports EPERM, which libuv gives for access denied, it lists the possible causes: an application control policy, an antivirus program or the file's permissions. When it reports EACCES, which libuv gives when a program needs to run as administrator or Windows cannot open its file, it says that. Either way it says that the bundled helper is not signed. If the PowerShell collector runs instead, it costs more memory: in the table below, it used 110 MB working set where the helper used 3 MB.

What each one costs, measured on one laptop on 2026-12-06 with a 2-second interval, over one minute each, counting the collector process alone (not `nvidia-smi`):

| Collector | Working set | Private memory | CPU in the first minute | First reading |
|---|---|---|---|---|
| Helper (`gpumon.exe`, Native AOT) | 3 MB | 7 MB | 0.2 s | 0.2 s |
| PowerShell collector | 110 MB | 91 MB | 7.2 to 7.8 s | 1.5 to 3.7 s |

The helper reads the GPU performance counters through PDH and is controlled over stdin, so a change of interval or opening the dashboard never restarts it. It exits when its stdin closes, which happens when the extension host goes away. Per-process detail, the most expensive part of a sample, is collected only while the dashboard is visible, not while it sits in a background tab. A GPU's load, and a process's load, is that of its busiest engine, which is how Task Manager reports it.

NVIDIA sensors come from `nvidia-smi`, which wakes a sleeping discrete GPU, and a GPU that has been woken stays awake for minutes before Windows powers it down again. For that reason the collector reads the device power state from Windows first, and `nvidia-smi` is not started while the GPU is asleep. After 30 s without load the sensors are paused, and they return when the GPU does work. If the GPU has stayed awake for five minutes while the sensors were paused, another program is holding it, so the sensors return and the pause is not tried again for half an hour. No decision is taken from a single power reading, only from a state that has held for a while. The card shows "Sensors paused" or "Asleep" during these periods, and load and memory stay live because they come from the Windows counters. Show Log lists the power state at start and each change, names the busiest process whenever load brings the sensors back, and once an hour sums up how long the GPU was awake and which processes used it. Each GPU card also shows its busiest process.

The lookup inside WSL runs only while the WSL virtual machine is doing GPU work, at most every 20 s, because each lookup counts as activity in the distribution and would stop an idle one from shutting down.

Which GPUs are listed: both paths list the GPUs in the order DXGI gives them, by the same rule. DXGI can list a GPU more than once. In Windows Sandbox, for example, the display-only and Remote Display adapters carry the name of the integrated GPU. An adapter is listed when its name appears once or when the GPU counters name it. Of several with one name that the counters do not name, one is listed. Once counter data has come in, a listed GPU that the counters do not name shows 0% load unless nvidia-smi reads it. That 0% means no reading, not a measured idle GPU. Where the two paths differ:

- Load of a GPU the counters name: the helper path shows the counter load; the PowerShell collector shows the larger of that and nvidia-smi's.
- An NVIDIA GPU the counters do not name, awake, with nvidia-smi reading a load: the helper path shows nvidia-smi's load at first. Since the counters show no load for it, it counts as idle, so with `gpuMonitor.nvidia.allowSleep` on and a known power state its sensors are paused after 30 s and it shows 0% with "Sensors paused". After 5 minutes awake with the sensors paused, they return and show nvidia-smi's load for 30 minutes. Then they are paused again, as the GPU still counts as idle. With `allowSleep` off, or without a power state, the sensors are not paused and it shows nvidia-smi's load.
- An NVIDIA GPU that is asleep and that the counters do not name: the helper path shows it as asleep with 0% load. Without nvidia-smi, the PowerShell collector shows 0% with no sleep state. With nvidia-smi installed it runs it on every sample, which wakes the GPU, and shows its load.
- The first snapshot, before any counter reading: the helper path shows the GPUs as waiting for counter data. The PowerShell collector shows 0%, and for an NVIDIA GPU that nvidia-smi reads, nvidia-smi's values.
- Of several adapters with one name that the counters do not name, the PowerShell collector always lists the first. The helper path lists the one it listed in the previous sample if it is still there, else the first, so the GPU keeps its id and its graph. This holds only while the counters name no adapter of that name: of two identical cards, one that drops out of the counters while the other is named is left out for that sample on both paths.
- Ids: the helper path keeps DXGI's position as a GPU's id, the PowerShell collector numbers the listed GPUs from 0. They differ when a left-out adapter comes before a listed one.
- Process table: the helper path lists up to `gpuMonitor.processes.maxRows` processes, with their description, detail and program path where it can read them. The PowerShell collector lists at most 15, busiest first, whatever that setting says, by process name only. The Linux rows under its `vmwp` row keep their name and detail.
- When the PowerShell collector cannot read DXGI (Show Log says why, once), it lists the video controllers Windows reports, which carry no LUID, the id by which the counters name a GPU. The counters' adapter number does not help: it is 0 for every GPU on most machines. So a GPU's load and memory come from the counters only when the tie is certain: its model is listed once, and Windows' DirectX entries in the registry (`HKLM\SOFTWARE\Microsoft\DirectX`, which are not a documented interface) give that model exactly one LUID the counters name and give that LUID to no other model; or it is the only GPU listed, the counters name one LUID, and the registry neither marks that LUID as a software or display-only adapter nor gives it to another PCI vendor and device pair (for a GPU without such a pair, such as one on Arm, only when the registry lists that LUID for a GPU). Otherwise its load and memory show as not available, never another GPU's, unless nvidia-smi reads them; without a load from nvidia-smi, the dashboard and the status bar tooltip say that it could not be matched to the counters without DXGI. The first snapshot, before any counter reading, shows such a GPU as waiting for counter data. nvidia-smi's readings still go to the NVIDIA GPU of that name.
- A machine without GPU performance counters: the helper keeps sending snapshots without counter data. At the second limit (see above) it is kept running and nothing else is started, if its last snapshot came within 30 s or two sampling intervals, whichever is longer, at the interval in force then. If its last snapshot is older, as after a sleep or when the interval changed, the extension asks the helper for a sample at once and waits one more such window: the helper is kept if a snapshot comes in it and ended if none does. A helper that is still running samples when asked, at most 250 ms after its last snapshot plus the time a sample takes, so only one that has hung is ended this way. A helper that sent only its first snapshot and nothing after it is ended at the second limit itself, with no extra window, as described above. A helper that has sent nothing for a whole window by the second limit is so ended one window later: about 90 s after its start with the default settings, and about 4.5 minutes when it started in a background window at a 60 s interval. Show Log says that Windows' GPU performance counters could not be read, so load, per-process figures and memory use are not available, and that the GPU list and each GPU's power state are. It says so each time the state begins: at the second limit, and again after a counter reading cleared it or after a restart of the collector (Restart Collector, or a change of `gpuMonitor.collector.efficiencyMode` or `gpuMonitor.collector.nativeAot`). The state, and nothing new in the log, carries over when the helper exits and is started again by itself, and across pause and resume. The status bar tooltip and the dashboard say that load is not available and why, at once, and show no load figure and no graph. The load history is dropped, so a graph after counter readings return starts from them. If counter readings arrive later, they are shown and the message goes. Restart Collector starts over; while monitoring is paused it only resumes. nvidia-smi still running from before is stopped when the state begins. An NVIDIA GPU is listed with its power state and shows no sensors: the NVIDIA rules above do not run on snapshots without counter data, so the extension does not start nvidia-smi for them. The PowerShell collector, where it runs, sends its first snapshot and exits when its counter query cannot open, and is started again with a growing delay.

In Windows Sandbox (2026-12-07, one run, the host's two GPUs passed through) the counters named neither GPU, and the PowerShell collector showed both at 0%. The helper path, then still without this rule, showed four entries with no load. In the simulated day below (Windows Sandbox again, its virtual GPU turned off), the helper path with this rule listed the same two GPUs once each, both at 0%.

Ending a process from the dashboard goes through the helper, which opens the process, compares its creation time with the one in the table and only then ends it. A PID that has been reused in the meantime is refused. On Linux, and for Linux processes inside WSL, the start time from `/proc` is compared the same way. Nothing is ended while monitoring is paused, while the collector is not running or when the table is out of date, and the extension host, the VS Code window behind it and any process running VS Code's own executable, such as its GPU process, are refused. A protected name such as `svchost` counts only for the program in System32 or SysWOW64, or for WSL's service in its folder under Program Files, so another program cannot avoid the End button by taking such a name. The PowerShell fallback collector reports neither creation times nor program paths, so while it is running none of the processes it lists can be ended from the dashboard. The Linux processes listed under its `vmwp` row can still be ended, because their start time is checked inside WSL. When the extension runs inside WSL, VS Code's own executable is the VS Code server's `node`, so the server and its extension hosts are refused, and so is every process the extension host was started from. Any VS Code server's `node` is refused too, also another window's, and that of an editor built on VS Code: a program named `node` under a `.<name>-server` folder (such as `.vscode-server`, `.vscode-server-insiders` or `.cursor-server`) or under `cli/servers/<name>/server`. Ending a process inside WSL needs `sed` and `cut` in the distribution, and runs as its default user, so with `gpuMonitor.wsl.processLookup` set to `root` a process of another user is listed but cannot be ended. End sends a Linux process SIGTERM only, so a program that catches or ignores that signal keeps running.

On Linux, including inside WSL, the extension reads `nvidia-smi` and the amdgpu sysfs files, and on macOS it reads `ioreg`. As on Windows, a focused window keeps one `nvidia-smi` running in loop mode instead of starting one per sample, and a background window makes one-shot calls at the slower rate. On Linux each sample is taken when a reading arrives, so the status bar and alerts are never a whole interval behind. On Windows the background `nvidia-smi` reading and the collector run on separate timers, so in a background window the NVIDIA temperature and power can be up to one slow interval old. Without `nvidia-smi` on PATH or in `/usr/lib/wsl/lib`, none is started; the one found is also used for the process list. When it runs inside WSL, the extension also reads `/proc` at most every 10 s (about every 12 s at the default 2 s interval) while the dashboard's process table is visible, also when nvidia-smi gives no readings (none installed, or a GPU it does not read); nvidia-smi is asked for its compute processes only when it gives readings. `gpuMonitor.wsl.processLookup` set to `off` turns the reading of `/proc` off. For each process it may read, it reads the links in its `fd` folder until the first one that points to `/dev/dxg`. It starts no program for this, and reads nothing while the table is hidden or closed. For a process whose `fd` folder gives a size of 0, as on kernels before 6.2 or when it has no open files, it also reads `FDSize` from its `status` file. Only for the processes it finds does it read the name (`comm`), the first 1 KB of the command line, the start time (`stat`) and the program path (the `exe` link). For the processes nvidia-smi lists, the extension reads the same `comm`, command line and start time, and shows the detail by the same rules; their name is the file name nvidia-smi gives.

## Performance

Bitwise operators alone do not speed up much in JavaScript. The gains come from packing whole numbers and from compact arrays, so each change in the 0.3.5 pass was benchmarked before and after, and any change without a measurable gain was reverted. The search looked at the code that runs once per sample.

- The load history behind the graphs is a fixed ring of 120 two-byte samples per GPU (tenths of a percent in a `Uint16Array`) instead of an array that is shifted on every sample. Recording a sample for two GPUs went from 158 ns to 38 ns, and each GPU's history uses about half the memory.
- Numbers in the nvidia-smi output are checked with a character scan instead of a regular expression: 882 ns to 606 ns per line.

Both were already small next to reading the collector's JSON line (about 11 µs per poll), so the monitor's own CPU use barely changes. Normalising adapter names once per merge was tried and reverted, since it made no measurable difference.

### The WSL process list (0.4.0)

The `/proc` scan behind the process table when the extension runs inside WSL was measured with `bench/poll-cost.js` (`node --expose-gc bench/poll-cost.js out scan 1000 <sleepers>`) on WSL2 with Node 26.12.1, reading the real `/proc`, 1000 scans in a row, once for each row below. For the larger counts the bench first started that many `sleep` processes of the same user, and ended them afterwards.

| Processes (of this user) | CPU per scan, median | CPU per scan, 95th percentile | Longest time the extension host was held | Resident set |
|---|---|---|---|---|
| 112 (74) | 2.4 ms | 4.0 ms | 2.6 ms | 59 to 62 MB |
| 412 (374) | 4.2 ms | 6.8 ms | 2.7 ms | 62 to 67 MB |
| 1112 (1074) | 10.1 ms | 14.3 ms | 3.6 ms | 67 to 74 MB |

The wall time of a scan was within 0.1 ms of its CPU time. Over the 1000 scans, heap used after garbage collection stayed within 0.1 MB, and the resident set grew in the first third of the run and then stayed flat. The scan uses synchronous reads in slices of about 2 ms, with a `setImmediate` between them; a slice ends after the read that passes 2 ms, so it can run a little longer, as the table shows. The same walk written with `fs.promises`, 16 processes at a time, took about 9 times the CPU (21.3 ms against 2.4 ms per scan, with 107 processes). Listing every `fd` folder with `fs.opendirSync` made V8 grow its young generation to about 54 MB over 1500 scans in a row (resident set 125 MB against 63 MB), so a folder of up to 4,096 open files is listed with one `fs.readdirSync` call.

A process with more open files is read entry by entry with `fs.opendirSync`, checking the slice every 32 entries; its count comes from the size of its `fd` folder (Linux 6.2 and later). Older kernels give 0 there, and the `FDSize` line of its `status` file, the size of its file table and so at least its number of open files, stands in for it. One synthetic process of the same user holding N open files (all `/dev/null`, and no GPU device, so every scan reads its whole list), on the same machine (`node --expose-gc`, 10 scans each, 3 at a million), read by the scan that listed every folder in one call and by the one that reads a long list entry by entry:

| Open files of one process | Longest hold, one call | Longest hold, entry by entry | CPU per scan (median), one call | CPU per scan (median), entry by entry | Resident set, one call | Resident set, entry by entry |
|---|---|---|---|---|---|---|
| 10,000 | 10.1 ms | 5.0 ms | 24 ms | 23 ms | 66 MB | 60 MB |
| 100,000 | 100 ms | 5.5 ms | 192 ms | 160 ms | 124 MB | 61 MB |
| 1,000,000 | 1102 ms | 5.6 ms | 2409 ms | 1736 ms | 241 MB | 64 MB |

Reading entry by entry took no more CPU than one call (and less from 100,000 open files on), held the extension host for 5.6 ms at most in these runs, and kept the resident set flat. A process that has `/dev/dxg` open is read only up to it.

With the dashboard open (`node bench/poll-cost.js <out> dashboard 30`, three runs each without this scan and with it, on the same machine and Node, the tests' stand-in for nvidia-smi), the extension's CPU went from 37 to 45 ms per minute to 71 to 76 ms per minute, so +26 to +39 ms per minute, and it still started 10 processes per minute. With only the status bar (`focused`) nothing is scanned: 26 to 29 ms per minute, and no process started.

### Memory over a long day (0.4.0)

`npm run soak` replays a day of use in rounds and checks that nothing grows with use or stays held after it. It runs on Linux only (WSL2 works): its stand-ins are shell scripts and it reads `/proc`. It loads the built extension under plain Node with the tests' stand-ins for VS Code and nvidia-smi. It does not run in VS Code and starts no real GPU tool. It replays four days:

- `linux`, 200 rounds on the Linux path (nvidia-smi). Each round opens the dashboard, shows its process table, hides it, shows it again and closes it. Rounds also lose and regain focus, change settings, pause and resume, run Restart Collector, end listed processes, and kill nvidia-smi so that it is restarted. As when the extension runs inside WSL, the day also scans a fake `/proc` whose `/dev/dxg` holders change every round, and fails if none is ever listed.
- `helper`, 200 rounds of the same on the Windows path, with stand-ins for `gpumon.exe`, the helper built on the machine, the PowerShell collector and `wsl.exe`. Rounds also pause on battery and make the bundled helper fail in five ways, so that the next collector takes over.
- `idle` and `idle-helper`, 72 rounds each with an idle stretch in every round: throttled in the background, nothing visible, the dashboard in a background tab, or paused on battery.

Short settings stand in for the long delays. After each round the script forces garbage collection and records the heap, timers, other handles, child processes, listeners, commands, the extension's tables (load history, process rows, nvidia-smi readings, WSL processes) and the lines it logged. For each it takes the slope per round over the second half of the run and fails when a slope is above its limit. The limits are in `scripts/soak.js`.

Measured with Node 26.3.1 on Linux (WSL2), median of 5 runs, with the two fixes below:

| Day | Samples | Heap used, first and last round | Heap used, slope per round | Old space, slope per round |
|---|---|---|---|---|
| `linux` | 1649 | 5364 KB, 6416 KB | 1.56 KB | 0.16 KB |
| `helper` | 2547 | 5568 KB, 6773 KB | 1.34 KB | 0.12 KB |
| `idle` | 246 | 5251 KB, 5965 KB | 2.86 KB | 0.20 KB |
| `idle-helper` | 1115 | 5568 KB, 6176 KB | 2.39 KB | 0.15 KB |

Heap used includes Node's own heap and the script's, about 4.2 MB before the extension is loaded.

- No count grew on any day: timers, child processes, listeners, commands, open dashboards, load history (120 samples per GPU), process rows, nvidia-smi readings, WSL processes, modules, and log lines per round. After deactivation no timer, child process, listener, command or open handle was left.
- Heap used rose by 1.3 to 2.9 KB per round. Heap snapshots taken halfway and at the end of each day show V8's compiled code and its metadata growing. The extension's objects, arrays and strings stayed the same: within 3 KB over 100 rounds.
- The `/dev/dxg` rows kept and the `/proc` scans running were added to the counts after these runs. In one run of the `linux` and `idle` days with Node 26.12.1, every count stayed flat, those two included, and `/dev/dxg` rows were listed in 849 and 72 samples.
- The extension keeps no log in memory. It wrote 2.5 lines per round on the Linux path and 5 on the Windows path to VS Code's output channel, at the same rate at the end as at the start.

Found and fixed:

- On Linux, the wait for nvidia-smi's first reading (1.5 s) was not cleared when polling stopped. When polling stopped or restarted within 1.5 s of starting, for example at a quick focus change, the timer stayed until it ran out, and then did nothing. It is now cleared. The soak restarts polling far more often than real use does: timers waiting at the end of a round on the `linux` day went from a median of 9 (1 to 16) to 2 (1 to 2). The change in heap is within noise.
- On Linux, the list of processes on the GPU was kept after the dashboard was closed or moved to a background tab, although it is read again when the dashboard is shown. It is now let go: 8.2 KB for the 40 processes of the soak, about 200 bytes per process.

Heap held by the extension (heap used after garbage collection, minus the heap before it was loaded), default settings, median of 5 runs each:

| | Before | After |
|---|---|---|
| After activation, first reading in | 670 KB | 671 KB |
| After first use: dashboard and process table | 877 KB | 878 KB |
| After closing it, past the idle delay | 1053 KB | 1045 KB |

From activation to after closing, heap held rises by 374 KB, of which 266 KB is compiled code and bytecode (211 KB, then 477 KB).

What the script cannot see: it runs the Windows path through stand-ins, so the memory of `gpumon.exe`, PowerShell and nvidia-smi is not measured. Neither are the dashboard's webview or VS Code's own processes, and the extension host in VS Code may behave differently from plain Node. The collectors were first measured on Windows: in Windows Sandbox with real VS Code 1.149 and the win32-x64 package, on 2026-12-07, one run, at the 2-second interval:

| Collector | Working set | Private memory | Peak working set | Peak private memory | First reading |
|---|---|---|---|---|---|
| `gpumon.exe`, after one minute | 3.1 MB | 6.4 MB | 13.2 MB | not recorded | 0.5 s |
| PowerShell collector | about 98 MB | about 70 MB | 143 MB | 116 MB | 3.1 s |

VS Code's own processes and the dashboard's webview are not in these figures.

A simulated day of use was then run in VS Code 1.149.0 in Windows Sandbox (4096 MB of memory, the Sandbox's virtual GPU turned off: the extension listed the host's two GPUs, at 0% load) on 2026-12-07 and 2026-12-08. Each pass is 20 rounds (about 13 minutes) that open the dashboard, use it, close it and move the focus away and back, followed by 1.5 idle minutes. The heap is the extension host's heap after a forced garbage collection, minus the same rounds with no extension installed; two identical passes differed by up to 0.02 MB. The collector figures are for its process alone. These figures vary by machine.

| | Extension host heap, median | Collector working set | Collector private memory | Collector CPU | Collector starts |
|---|---|---|---|---|---|
| 0.4.0, bundled helper | +0.88 MB | 1.3 MB median, 13.7 MB maximum | about 6 MB | 0.64 s in about 15 minutes | 1 |
| 0.3.8, PowerShell collector | +0.86 MB | about 102 MB (median) | about 75 MB | 412.5 s in 15.6 minutes | 81 in 15.6 minutes |
| 0.4.0, helper refused, partial pass (18 of 20 rounds) | +1.10 MB | 134.5 MB (median) | 106.8 MB | not captured | 73 in about 12 minutes |

With the helper, the collector used about 101 MB less working set and 69 MB less private memory than 0.3.8's PowerShell collector, and 0.64 s of CPU against 412.5 s. The extension host's heap was about the same as with 0.3.8, and its growth slowed to about 5 KB a round by the end of the pass (0.3.8: about 11 KB). When Windows refuses the unsigned helper, as Smart App Control does when it is enforcing, and the .NET SDK is not installed, the extension runs the PowerShell collector instead (see How it works). That is the collector 0.3.8 used, and it is restarted as often: on every focus or dashboard change. In the one partial pass in that state, PowerShell used more memory than in the 0.3.8 pass, but the partial pass ran with Smart App Control enforcing and in an earlier session, while the 0.3.8 and helper passes ran in evaluation mode, in which Windows let the helper run. The passes with no extension ran with it enforcing.

## Known limits

- On a Windows machine without GPU performance counters, the state above needs a helper. With the universal package (which has no bundled helper) or a blocked bundled helper, a machine with the .NET SDK builds a helper and reaches that state. Without the .NET SDK the PowerShell collector runs, exits after its first snapshot and is started again after 3, 6, 12 s and so on, up to 5 minutes, as it has been since release 0.3.6; a focus change while it waits starts it at once and the delay again from 3 s.

## Security notes

The bundled helper runs only when its SHA-256 matches the value recorded in the extension's own compiled code, and only from a folder that holds nothing but `gpumon.exe`. The check runs right before every start, restarts included, and its result is never kept. If it fails, the extension uses the next collector and Show Log says why. This catches a damaged or replaced file, and a file that is not the one this version was released with. It is not a signature: the helper is not code-signed, and a program already running under your account could change the extension itself, including the recorded hash.

The helper tells Windows to load the libraries it calls, such as `dxgi.dll` and `pdh.dll`, from System32 only. That does not cover the libraries Windows loads when the program starts, before any of its code runs. Most of those always come from System32, but for some (in the current Native AOT build, `bcrypt.dll` and `version.dll`) Windows looks in the program's own folder first. This is why the helper's folder must hold nothing else.

A helper built on your machine goes into a folder that your own user account can write to. Before every start that folder is compared with a recorded list of files and hashes, and a changed, missing or extra file means the folder is rebuilt instead of run. The build sees only a short list of environment variables. Its work folder holds its own `Directory.Build.props`, `Directory.Build.targets`, `Directory.Packages.props`, `Directory.Build.rsp` and `global.json`, so files of those names in parent folders are not read. It also holds its own `NuGet.config`, which clears the package sources and fallback package folders and keeps the NuGet packages and download cache in the work folder. That is not full isolation. NuGet still reads the `NuGet.config` files in parent folders, your own user `NuGet.config` and the machine-wide ones, and their other settings, such as credentials and proxy settings, still apply. MSBuild still imports the files in your per-user ImportBefore and ImportAfter folders (under `%LOCALAPPDATA%\Microsoft\MSBuild`). The C# compiler still reads `.editorconfig` and `.globalconfig` files in parent folders. No code runs from them, but they can change warnings and errors, and so make the build fail. None of this protects against another program already running under your account, which could also change the extension itself.

Names of GPUs, processes and WSL distributions come from outside the extension. They are escaped before they reach the dashboard, the tooltip or a notification, and line breaks and other control characters are turned into spaces before they reach the log.

## Install

Each release has three packages. Install the one for your system:

| System | Package |
|---|---|
| Windows x64 | `gpu-monitor-win32-x64-0.4.0.vsix` |
| Windows on Arm | `gpu-monitor-win32-arm64-0.4.0.vsix` |
| macOS and Linux | `gpu-monitor-0.4.0.vsix` |

```
code --install-extension gpu-monitor-win32-x64-0.4.0.vsix
```

The two Windows packages carry the helper for their CPU. The macOS and Linux package carries no helper, since those systems do not use one. Installed on Windows, it works without the bundled helper: the helper is built on your machine, or the PowerShell collector is used. The SHA-256 of each package is listed in `SHA256SUMS`, and each helper's build is recorded in `BUILDINFO-<rid>.txt`. Both are published with the release, next to the packages; neither is inside a .vsix.

Temperature, power and clocks for Intel and AMD GPUs on Windows are not available without a kernel driver, so those cards show load and memory only.

## Building

```
npm install
npm test          # compiles, then runs the tests with node --test
npx @vscode/vsce package --no-dependencies
```

A build from source carries no bundled helper. `src/helperHashes.ts` is empty in git, so on Windows such a build builds the helper on your machine, as before 0.4.0. Run the `vsce package` line above only with no `bin/` folder, since it packs whatever is in `bin/`.

A release build puts each helper at `bin/<rid>/gpumon.exe` and runs `node scripts/write-helper-hashes.js --require win-x64,win-arm64 .` before it compiles, which records their SHA-256 in `src/helperHashes.ts`. With `--require`, the script stops and writes nothing if one of the named helpers is missing. Then `npm run package` (`node scripts/package-platforms.js dist`) builds the three packages into `dist/`, each with only the helper for its platform, and stops if a helper is missing or its SHA-256 is not the one compiled in.

The release packages are built by GitHub Actions (`.github/workflows/ci.yml`), which publishes nothing and creates no release:

- The tests run on Linux, Windows x64, Windows on Arm and macOS.
- `gpumon.exe` is built from `media/gpumon.cs` as Native AOT with the .NET SDK 11.0.100 and the same publish settings as the build on your machine: on a Windows x64 runner for `win-x64` and on a Windows Arm runner for `win-arm64`. Right after the build, `node scripts/build-info.js` writes `BUILDINFO-<rid>.txt`, also shown in the job summary: the commit, ref, event and run (on a pull request also `head commit:`, the branch's own commit, since `commit:` is then the merge GitHub makes for the test); the runner image and label; the SHA-256 of `gpumon.exe` and of its two source files; `global.json` and the NuGet source; `dotnet --version`; the `link.exe` the build used and its version; and every NuGet package the build restored, with its version and the SHA-512 from its `.nupkg.sha512`. The build restores into an empty folder of its own beside the build folder, so that list is complete. Each runner then checks its own build with `node scripts/smoke-helper.js`: the folder holds `gpumon.exe` only, the program is built for that CPU, it sends two snapshots within 15 s, and it exits with code 0 within 2 s of its input closing. The SHA-256 goes into the job summary.
- The packaging job puts both helpers in `bin/`, records their SHA-256 with `write-helper-hashes.js`, compiles, and runs `node scripts/package-platforms.js`. That builds the three packages from the same compiled code, reads each one back to check what it holds and that its helper has the hash compiled into it, and writes `SHA256SUMS`, which starts with the commit and ref as comment lines (`sha256sum -c` skips them). The job checks that each helper's BUILDINFO names that helper and this commit, and uploads the three packages, `SHA256SUMS` and both BUILDINFO files as one artifact named `gpu-monitor-vsix-<short commit>` (on a pull request, the short commit of that merge). The BUILDINFO files are not inside the packages; they go with the release next to `SHA256SUMS`.
- Each package is then installed into VS Code on its own platform by `node test/smoke/run.js`. It checks that the extension activates with no error, and on Windows that the bundled helper started, reached its second snapshot and sent one with GPU counter data (source `pdh`). The same command runs locally with a package or a folder of packages; it downloads VS Code 1.149.0 (`VSCODE_VERSION` in `test/smoke/run.js`, raised by hand) into `.vscode-test/`, and on Linux it needs a display.

`npm run bench -- out focused 30` measures what the extension costs on Linux or WSL: processes started per minute, CPU of the extension and of the processes it starts, and memory. The other scenarios are `background`, `dashboard` and `hidden-dashboard`. The bench uses the tests' stand-in for nvidia-smi, so it never wakes the GPU; `BENCH_REAL_SMI=1` uses the real one. `node --expose-gc bench/poll-cost.js out scan 1000 300` measures the WSL `/proc` scan alone, 1000 times, with 300 `sleep` processes started first and ended afterwards.

`npm run soak` replays a simulated day against the built extension and reports what grows or stays held; see Memory over a long day under Performance. It needs Linux, since its stand-ins are shell scripts and it reads `/proc`; on other systems it stops with a message. It takes about 6 minutes and is not part of `npm test`. `npm run soak -- --variants linux` replays one day (about 1.5 minutes), `--out <file>` saves a run and `--median <files>` prints the median of saved runs. With fewer rounds than the default, the heap is still warming up in the second half of the run, so the heap checks can fail.
