export interface GpuAdapter {
  id: number;
  name: string;
  vendor: 'nvidia' | 'amd' | 'intel' | 'other' | string;
  integrated: boolean;
  util: number;
  engines: Record<string, number>;
  memUsedMB: number | null;
  memSharedMB: number | null;
  memTotalMB: number | null;
  /** DXGI shared-system-memory budget; the meaningful capacity for an iGPU. */
  memSharedTotalMB?: number | null;
  memUtil: number | null;
  tempC: number | null;
  powerW: number | null;
  powerLimitW: number | null;
  coreClockMHz: number | null;
  memClockMHz: number | null;
  fanPct: number | null;
  driver?: string;
  source?: string;
}

export interface GpuProcess {
  pid: number;
  name: string;
  util: number;
  memMB: number;
}

export interface GpuSnapshot {
  ts: number;
  platform: string;
  adapters: GpuAdapter[];
  processes: GpuProcess[];
  /**
   * Whether per-process counters were part of this sample. Absent on
   * snapshots from collectors that predate the flag; the dashboard treats
   * that as true.
   */
  procDetail?: boolean;
  /**
   * true on battery, false on AC, null/absent if unknown. Reported by the
   * Windows collector; drives pausing a background window on battery.
   */
  onBattery?: boolean | null;
}
