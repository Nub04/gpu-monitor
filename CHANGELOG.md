# Changelog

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
