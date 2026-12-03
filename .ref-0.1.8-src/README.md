# GPU Monitor (VS Code)

Live monitoring of **integrated and discrete GPUs** inside VS Code:

- Utilization % (per GPU, per engine type: 3D, Copy, Video Decode/Encode, Compute)
- Dedicated VRAM + shared memory usage
- Temperature, power draw / limit, core clock, memory clock, fan speed, memory-bus utilization (NVIDIA via nvidia-smi)
- Per-process GPU usage table (all vendors on Windows, Task Manager style)

## UI

- **Status bar** (right side): `iGPU 12% · dGPU 34% 61°` — click to open the dashboard. `gpuMonitor.statusBar.format: detailed` adds VRAM + clocks.
- **Dashboard panel**: `GPU Monitor: Show Dashboard` from the Command Palette — per-GPU cards with utilization history sparkline, VRAM bars, temp/power/clock chips, engine breakdown, and a live process table.

## Data sources

| OS | Source | Coverage |
|---|---|---|
| Windows | GPU performance counters (`media/gpu-collector.ps1`, long-running PowerShell) | All adapters incl. integrated: util, engines, VRAM, shared mem, per-process |
| Windows + NVIDIA | nvidia-smi (merged automatically) | temp, power, clocks, fan, accurate VRAM |
| Linux | nvidia-smi + amdgpu sysfs | NVIDIA full; AMD util/VRAM/temp/clock; Intel enumeration only |
| macOS | ioreg IOAccelerator | Utilization, in-use memory |

## Build & install

```bash
cd gpu-monitor-vscode
npm install
npm run compile
npx @vscode/vsce package --allow-missing-repository
code --install-extension gpu-monitor-0.1.0.vsix
```

Or press `F5` in VS Code to launch an Extension Development Host.

## Settings

- `gpuMonitor.pollIntervalMs` (default 2000)
- `gpuMonitor.unfocusedPollIntervalMs` (default 30000): sampling interval while the window is in the background
- `gpuMonitor.pauseOnBatteryWhenUnfocused` (default true): no collector at all while in the background on battery
- `gpuMonitor.unfocusedDelayMs` (default 60000): how long the window must be in the background before either kicks in
- `gpuMonitor.statusBar.enabled` (default true)
- `gpuMonitor.statusBar.format` (`compact` | `detailed`)

Every VS Code window runs its own collector. A window you are not using samples every 30 s, and on battery it stops sampling (status bar shows `GPU: paused`) until you switch back to it.

## Notes

- Temperature/power/clocks for AMD & Intel on Windows are not exposed by the OS without kernel drivers; those fields show `—`. NVIDIA values come from nvidia-smi.
- Adapter↔counter mapping uses the DXGI `phys_N` index; on unusual multi-GPU setups names may pair to the wrong stats — file an issue with your setup.
