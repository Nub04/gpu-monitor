# GPU Monitor

Source code, releases and issues: [github.com/Nub04/gpu-monitor](https://github.com/Nub04/gpu-monitor)

GPU Monitor shows live load, engine use, VRAM, temperature, power and clocks for integrated and discrete GPUs, and it lists the processes using each GPU by their real program names.

## What it shows

The status bar item shows each GPU's load and temperature, for example `iGPU 3% · dGPU 97% 69°`. Click it to open the dashboard.

The dashboard has one card per GPU with a load history graph, average and peak load, memory bars and an engine breakdown (3D, Compute, Copy, Video Decode and so on). NVIDIA cards also show temperature, power against the power limit, core clock against its maximum, memory clock, memory bus load, SM load, P-state, PCIe link, encoder and decoder load, driver version and what is currently limiting the clocks (power cap, thermal slowdown).

The process table lists the program description from the executable, for example "Desktop Window Manager" or "Visual Studio Code", with the executable name under it. Under that, it adds what the process is doing when that can be found: the services a `svchost.exe` hosts, the role of a Chromium or Electron child ("GPU process", "Renderer"), or the script a Python, Node or Java process is running. Work done inside WSL 2 normally shows up only as `vmwp.exe`. When that VM is using the GPU, the dashboard lists the Linux processes behind it, with their distribution, as rows under the `vmwp` row.

You can sort the table by any column, filter it by name, PID or detail, and end a process from its row after a confirmation. Windows system processes are protected from this.

## Settings

- `gpuMonitor.pollIntervalMs` (2000): sampling interval while the window is focused or the dashboard is visible.
- `gpuMonitor.unfocusedPollIntervalMs` (30000): sampling interval while the window is in the background and the dashboard is hidden.
- `gpuMonitor.unfocusedDelayMs` (15000): how long the window must be in the background before the slower interval starts.
- `gpuMonitor.pauseOnBatteryWhenUnfocused` (true): stop sampling in a background window while on battery.
- `gpuMonitor.nvidia.allowSleep` (true): do not read NVIDIA sensors while the discrete GPU is asleep, and pause them after 30 s of idleness so that it can go to sleep.
- `gpuMonitor.wsl.processLookup` (`user`): `off`, `user` or `root`. With `user`, Linux processes owned by other users, such as a service running as root, are not listed.
- `gpuMonitor.processes.maxRows` (30): rows in the process table.
- `gpuMonitor.collector.nativeAot` (true): build the collector as a Native AOT program.
- `gpuMonitor.collector.efficiencyMode` (true): run the Windows collector at below-normal priority with EcoQoS.
- `gpuMonitor.statusBar.enabled`, `gpuMonitor.statusBar.format` (`compact` or `detailed`), `gpuMonitor.statusBar.adapters` (`all`, `discrete` or `integrated`).
- `gpuMonitor.alerts.temperatureC` and `gpuMonitor.alerts.vramPercent` (0 is off): warn once when a GPU crosses the limit, and color the status bar item until it drops back.

All settings are user settings. A workspace cannot change them.

With the status bar item turned off, the dashboard closed and no alert set, nothing uses the readings, so the extension collects nothing and runs no helper process.

Commands: Show Dashboard, Pause/Resume, Restart Collector and Show Log.

## How it works

On Windows the extension builds `media/gpumon.cs` once per version with the installed .NET SDK and stores the result in its global storage folder. It builds a Native AOT program first, which is one native file that starts at once and needs a few megabytes of memory. That build downloads Microsoft's ILCompiler package from nuget.org the first time and needs the Visual Studio C++ build tools. If it fails, or with `gpuMonitor.collector.nativeAot` turned off, a normal .NET program is built instead, with no download. The first build can take a minute or two, and the status bar shows "building collector" while it runs. Show Log names the kind of build that was made.

The collector reads the GPU performance counters through PDH and is controlled over stdin, so a change of interval or opening the dashboard never restarts it. Per-process detail, the most expensive part of a sample, is collected only while the dashboard is visible, not while it sits in a background tab. A GPU's load, and a process's load, is that of its busiest engine, which is how Task Manager reports it.

NVIDIA sensors come from `nvidia-smi`, which wakes a sleeping discrete GPU, and a GPU that has been woken stays awake for minutes before Windows powers it down again. For that reason the collector reads the device power state from Windows first, and `nvidia-smi` is not started while the GPU is asleep. After 30 s without load the sensors are paused, and they return when the GPU does work. If the GPU has stayed awake for five minutes while the sensors were paused, another program is holding it, so the sensors return and the pause is not tried again for half an hour. No decision is taken from a single power reading, only from a state that has held for a while. The card shows "Sensors paused" or "Asleep" during these periods, and load and memory stay live because they come from the Windows counters. Show Log lists the power state at start and each change, names the busiest process whenever load brings the sensors back, and once an hour sums up how long the GPU was awake and which processes used it. Each GPU card also shows its busiest process.

The lookup inside WSL runs only while the WSL virtual machine is doing GPU work, at most every 20 s, because each lookup counts as activity in the distribution and would stop an idle one from shutting down.

Ending a process from the dashboard goes through the collector, which opens the process, compares its creation time with the one in the table and only then ends it. A PID that has been reused in the meantime is refused. On Linux, and for Linux processes inside WSL, the start time from `/proc` is compared the same way. Nothing is ended while monitoring is paused, while the collector is not running or when the table is out of date, and the extension host, the VS Code window behind it and any process running VS Code's own executable, such as its GPU process, are refused. The PowerShell fallback collector reports neither creation times nor program paths, so while it is running nothing can be ended from the dashboard. Ending a process inside WSL needs `sed` and `cut` in the distribution, and runs as its default user, so with `gpuMonitor.wsl.processLookup` set to `root` a process of another user is listed but cannot be ended.

If there is no .NET SDK, or the collector cannot be started, for example under Smart App Control or AppLocker, the extension falls back to `media/gpu-collector.ps1`, the older PowerShell collector. It samples in whole seconds, has no process descriptions and reads `nvidia-smi` on every sample. Show Log reports which collector is running.

On Linux, including a VS Code window connected to WSL, the extension reads `nvidia-smi` and the amdgpu sysfs files, and on macOS it reads `ioreg`. As on Windows, a focused window keeps one `nvidia-smi` running in loop mode instead of starting one per sample, and a background window makes one-shot calls at the slower rate. On Linux each sample is taken when a reading arrives, so the status bar and alerts are never a whole interval behind. On Windows the background `nvidia-smi` reading and the collector run on separate timers, so in a background window the NVIDIA temperature and power can be up to one slow interval old. Without `nvidia-smi` on PATH or in `/usr/lib/wsl/lib`, none is started; the one found is also used for the process list.

## Performance

Bitwise operators alone do not speed up much in JavaScript. The gains come from packing whole numbers and from compact arrays, so each change in the 0.3.5 pass was benchmarked before and after, and any change without a measurable gain was reverted. The search looked at the code that runs once per sample.

- The load history behind the graphs is a fixed ring of 120 two-byte samples per GPU (tenths of a percent in a `Uint16Array`) instead of an array that is shifted on every sample. Recording a sample for two GPUs went from 158 ns to 38 ns, and each GPU's history uses about half the memory.
- Numbers in the nvidia-smi output are checked with a character scan instead of a regular expression: 882 ns to 606 ns per line.

Both were already small next to reading the collector's JSON line (about 11 µs per poll), so the monitor's own CPU use barely changes. Normalising adapter names once per merge was tried and reverted, since it made no measurable difference.

## Security notes

The collector is built into a folder that your own user account can write to. It loads system libraries from System32 only. Before every start its folder is compared with a recorded list of files and hashes, and a changed, missing or extra file means the folder is rebuilt instead of run. The build ignores MSBuild, NuGet and SDK settings from parent folders. None of this protects against another program already running under your account, which could also change the extension itself.

Names of GPUs, processes and WSL distributions come from outside the extension. They are escaped before they reach the dashboard, the tooltip or a notification.

## Install

```
code --install-extension gpu-monitor-0.3.8.vsix
```

Temperature, power and clocks for Intel and AMD GPUs on Windows are not available without a kernel driver, so those cards show load and memory only.

## Building

```
npm install
npm test          # compiles, then runs the tests with node --test
npx @vscode/vsce package --no-dependencies --skip-license
```

`npm run bench -- out focused 30` measures what the extension costs on Linux or WSL: processes started per minute, CPU of the extension and of the processes it starts, and memory. The other scenarios are `background`, `dashboard` and `hidden-dashboard`.
