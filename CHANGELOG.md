# Changelog

## 0.4.0

- On Windows the extension comes with a ready-built helper, `gpumon.exe` (Native AOT, about 1.1 MB), for x64 and Arm, so the .NET SDK is no longer needed. It runs only if its SHA-256 matches the value recorded in the extension and its folder holds nothing else. This is checked before every start. If it is refused, blocked (for example by Smart App Control or AppLocker), exits before its first counter reading, sends nothing for 30 s, or sends its first snapshot and then no counter reading for 30 s more, the extension builds the helper on your machine as before, and failing that uses the PowerShell collector. Show Log names the collector in use and why the bundled helper was not used.
- The helpers are built by GitHub Actions from `media/gpumon.cs`, as Native AOT with the .NET SDK 11.0.100: the x64 one on a Windows x64 runner, the Arm one on a Windows Arm runner. Each is started and checked on the runner that built it. There are three packages: `gpu-monitor-win32-x64-0.4.0.vsix` and `gpu-monitor-win32-arm64-0.4.0.vsix`, each with the helper for its CPU only, and `gpu-monitor-0.4.0.vsix` for macOS and Linux, with no helper. The SHA-256 of each package is listed in `SHA256SUMS`, published with the release. Each helper's build is recorded in `BUILDINFO-<rid>.txt`, published with the release next to `SHA256SUMS` and not inside the .vsix: the commit, the runner image, the .NET SDK, the linker and every NuGet package the build used.
- Measured on one laptop (2-second interval, one minute, the collector process alone): the helper used 3 MB working set, 7 MB private memory and 0.2 s of CPU, with its first reading after 0.2 s. The PowerShell collector used 110 MB, 91 MB and 7.2 to 7.8 s, with its first reading after 1.5 to 3.7 s.
- A collector that Windows refused to start could leave the extension with no collector at all, because Node throws for most such failures instead of reporting them as an event (seen with a file that is not a program). The next collector is now tried. The same goes for a collector started without its output pipe, which Node does when it runs out of file handles.
- When Windows refuses to start the bundled helper (Node reports UNKNOWN, EPERM or EACCES), Show Log now says so in plain words, once per session: Smart App Control or another application control policy refuses programs that are not signed, the helper is not signed, and it names the collector that runs instead. Before, it said only "could not be started (UNKNOWN)". Seen in Windows Sandbox with Smart App Control on, where Windows answered "An Application Control policy has blocked this file". There is no notification.
- A helper built on your machine that sent its first snapshot, which has no counter data, and then exited was restarted for good. It now gives way to the PowerShell collector after two such failures in a row; an exit after it has given counter readings is not one of them. A helper that sends nothing for 30 s, or the PowerShell collector after 120 s, is ended and counted as a failure. So is a helper that sends its first snapshot and then no counter reading within 30 s more (or two sampling intervals, if longer). These limits use a clock that a change of the system time does not move, and one that runs out more than 5 s late, as after the computer slept, is given once more. Resuming from pause starts both failure counts from zero.
- Builds of the helper left by earlier versions are removed once the bundled helper has given its first counter reading. A build for the current version is kept.
- On Linux, the wait for nvidia-smi's first reading (1.5 s) is now cleared when polling stops. When polling stopped or restarted within 1.5 s of starting, for example at a quick focus change, that timer stayed until it ran out, and then did nothing. In the soak below, which restarts polling far more often than real use, the median number of timers waiting at the end of a round on the Linux path went from 9 to 2.
- On Linux, the list of processes on the GPU is now let go when the dashboard is closed or moved to a background tab. It is read again when the dashboard is shown, as before. It held about 200 bytes per process: 8.2 KB for the 40 processes of the soak.
- `npm run soak` (`scripts/soak.js`) replays a simulated day against the built extension under plain Node, with the tests' stand-ins for VS Code, nvidia-smi and the Windows collectors: 200 rounds on the Linux path, 200 on the Windows path and two days of 72 rounds with idle stretches. Measured with Node 26.3.1 on Linux (WSL2), median of 5 runs: no timer, child process, listener, table or log rate grew, and nothing was left after deactivation. Heap used rose by 1.3 to 2.9 KB per round; heap snapshots show this is V8's compiled code, while the extension's objects stayed the same. Heap held by the extension after closing the dashboard went from 1053 KB to 1045 KB (670 KB after activation, 878 KB after first use). The script does not measure the Windows helper processes, the webview or VS Code itself; the readme says what it covers.
- Fixes from a security review:
  - The build on your machine sees only a short list of environment variables, since MSBuild turns every variable into a property. It no longer reuses MSBuild nodes or the compiler server.
  - That build keeps its NuGet packages and download cache in its own work folder and uses no fallback package folders.
  - On macOS, `system_profiler` and `ioreg` are run by absolute path.
  - A protected process name such as `svchost` counts only for the program in System32 or SysWOW64, or for WSL's service in its folder under Program Files. Another program can no longer avoid the End button by taking such a name.
  - Process descriptions and other names from outside the extension can no longer add lines to Show Log.
- The readme now says what the helper's System32 rule covers: the libraries it loads while running, not the ones Windows loads when the program starts.
- Added the MIT license file.

## 0.3.8

- The extension's details page links to its GitHub repository and issue tracker.

## 0.3.7

- The publisher is now `Nub04`, matching the GitHub account, instead of `Nub-04`. This changes the extension id to `Nub04.gpu-monitor`, so VS Code treats it as a new extension: install this version, then uninstall the old copy listed under `Nub-04`. Settings are kept, since they are stored under the extension's setting names, not under the id. The compiled collector is rebuilt once on first start, because its cache was stored under the old id.

## 0.3.6

- The PowerShell collector works again when the Windows `LIB` variable names a folder that does not exist. Windows PowerShell 5.1 turned the resulting compiler warning into an error, so the collector lost its DXGI data: shared memory totals, the adapter matching and the on-battery check, which meant pause-on-battery never worked with this collector.
- A collector that exits right after its first reading is now restarted after 3, 6, 12 s and so on, up to 5 minutes, instead of every 3 s.
- nvidia-smi in loop mode:
  - It is retried when it cannot be started at all, not only when it exits.
  - It is stopped and started again when it stops sending readings. The first reading gets 30 s, later ones three intervals plus 5 s.
  - After a run of failures it goes back to the full set of readings instead of staying on the basic set, and a hang no longer makes it drop readings.
- New tests for the dashboard's load graphs, nvidia-smi recovery and the PowerShell collector. The live PowerShell test is opt-in: `GPU_MONITOR_PS_TEST=1 npm test`.
