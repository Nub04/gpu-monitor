# Security policy

## Supported versions

Only the latest release gets security fixes. Releases are listed at https://github.com/Nub04/gpu-monitor/releases.

## Reporting a vulnerability

Please report it privately, not in a public issue. On GitHub, open this repository's Security tab and choose "Report a vulnerability". Include the version of the extension, your VS Code version and operating system, and the steps or the file that cause the problem. A fix goes into a new release, and the changelog says what was fixed.

## What counts

It starts helper processes on your machine: on Windows the collector that comes with it (or, when that one cannot run, one it builds with the .NET SDK, or a PowerShell script), `nvidia-smi` from its known install paths, and `wsl.exe` to see Linux processes. It can end a process you choose in the dashboard, and it checks that the process is still the one in the table first. A way to make it run another program, end the wrong process, or start one without being asked is a vulnerability.
