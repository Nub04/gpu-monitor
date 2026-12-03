"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.GpuService = void 0;
const vscode = require("vscode");
const cp = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const nvidia_1 = require("./nvidia");
const wsl_1 = require("./wsl");

/**
 * Collects GPU snapshots.
 *
 * Windows: a compiled collector (media/gpumon.cs, built once per version with the
 * installed .NET SDK, as a Native AOT program where possible) reads the GPU performance
 * counters through PDH and is steered over stdin, so interval and process-detail
 * changes never restart it. NVIDIA extras come from nvidia-smi. If the collector cannot
 * be built or run (no SDK, or blocked by Smart App Control or AppLocker), the
 * PowerShell collector is used.
 *
 * Linux/macOS: nvidia-smi, amdgpu sysfs and ioreg, polled.
 */
class GpuService {
    context;
    emitter = new vscode.EventEmitter();
    onSnapshot = this.emitter.event;
    channel;
    nv;
    wsl;
    child;
    backend = process.platform === 'win32' ? 'native' : 'poll';
    epoch = 0;
    restartTimer;
    pollTimer;
    failures = 0;
    disposed = false;
    wantProcesses = false;
    last;
    macNames = [];
    _mode = 'normal';
    _onBattery;
    conf;
    building;
    polling = false;
    kills = new Map();
    /** Told 'building' while the collector is being compiled, which can take a minute the first time. */
    onState;
    /** A visible dashboard keeps the full rate even when the window is in the background. */
    watched = false;
    // NVIDIA sensor state: 'on', or 'resting' while nvidia-smi is held back so the GPU can sleep.
    nvState = 'on';
    nvIdleSince = 0;
    nvRestAt = 0;
    nvRestEnded = 0;
    nvAwakeSince = 0;
    nvAsleepSince = 0;
    nvUnknownSince = 0;
    nvStartedAt = 0;
    nvPower;
    nvPowerLogged = 0;
    nvLastAt = 0;
    nvTallyFrom = 0;
    nvRunningBefore = false;
    nvTally = { awake: 0, asleep: 0, unknown: 0, sensors: 0 };
    nvWakers = new Map();
    constructor(context) {
        this.context = context;
        const log = (m) => this.log(m);
        this.nv = new nvidia_1.NvidiaSource(log);
        this.nv.onSpawn = (pid) => this.send(`guard ${pid}`);
        this.wsl = new wsl_1.WslResolver(log);
        this.readConfig();
    }
    get lastSnapshot() { return this.last; }
    get mode() { return this._mode; }
    get onBattery() { return this._onBattery; }
    /** Settings are read once and again when they change, not on every sample. */
    readConfig() {
        const c = vscode.workspace.getConfiguration('gpuMonitor');
        const n = (key, def, lo, hi) => {
            const v = Number(c.get(key, def));
            return Math.max(lo, Math.min(hi, isFinite(v) ? v : def));
        };
        this.conf = {
            interval: n('pollIntervalMs', 2000, 500, 600000),
            slowInterval: n('unfocusedPollIntervalMs', 30000, 500, 600000),
            rows: n('processes.maxRows', 30, 5, 200),
            eco: c.get('collector.efficiencyMode', true) !== false,
            aot: c.get('collector.nativeAot', true) !== false,
            allowSleep: c.get('nvidia.allowSleep', true) !== false
        };
        const lookup = c.get('wsl.processLookup', 'user');
        this.wsl.lookup = lookup === 'off' || lookup === 'root' ? lookup : 'user';
    }
    get normalIntervalMs() { return this.conf.interval; }
    get slow() { return this._mode === 'slow' && !this.watched; }
    get intervalMs() { return this.slow ? Math.max(this.conf.interval, this.conf.slowInterval) : this.conf.interval; }
    get rows() { return this.conf.rows; }
    setWatched(on) {
        if (this.watched !== on) {
            this.watched = on;
            if (this._mode === 'slow') {
                this.applyRates();
            }
        }
    }
    log(message) {
        this.channel ??= vscode.window.createOutputChannel('GPU Monitor');
        this.channel.appendLine(`[${new Date().toISOString()}] ${message}`);
    }
    showLog() {
        this.log(`backend ${this.backend}, mode ${this._mode}, interval ${this.intervalMs} ms, process detail ${this.wantProcesses}`);
        this.channel?.show(true);
    }
    // ---------------------------------------------------------------- control
    start() {
        if (this.disposed || this._mode === 'paused') {
            return;
        }
        this.stop();
        const epoch = ++this.epoch;
        this.applied = this.intervalMs;
        if (process.platform === 'win32') {
            this.startWindows(epoch).catch(e => this.log(`collector start failed: ${e?.message ?? e}`));
        }
        else {
            this.startPoll();
        }
    }
    restart() {
        this.failures = 0;
        if (process.platform === 'win32' && this.backend === 'legacy') {
            this.backend = 'native';
        }
        this.start();
    }
    stop() {
        this.epoch++;
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = undefined;
        }
        for (const k of this.kills.values()) {
            k('the collector stopped');
        }
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
        if (this.child) {
            const c = this.child;
            this.child = undefined;
            try { c.kill(); } catch { /* gone */ }
        }
        this.nv.stop();
    }
    dispose() {
        this.disposed = true;
        this.stop();
        this.emitter.dispose();
        this.channel?.dispose();
    }
    /** 'normal' (focused), 'slow' (background) or 'paused' (no collector at all). */
    setMode(mode) {
        if (this.disposed || mode === this._mode) {
            return;
        }
        const previous = this._mode;
        this._mode = mode;
        const label = (m) => m === 'normal' ? 'focused' : m === 'slow' ? 'background' : 'paused';
        this.log(`window ${label(previous)} -> ${label(mode)}${mode === 'slow' ? (this.watched ? ', dashboard visible so the rate stays' : `, sampling every ${this.intervalMs} ms`) : ''}`);
        if (mode === 'paused') {
            this.stop();
        }
        else if (previous === 'paused' || !this.child && !this.pollTimer) {
            this.failures = 0;
            this.start();
        }
        else {
            this.applyRates();
        }
    }
    /** Per-process detail is only needed while the dashboard is open. */
    setProcessDetail(enabled) {
        if (this.wantProcesses === enabled) {
            return;
        }
        this.wantProcesses = enabled;
        if (this.backend === 'native') {
            this.send(`processes ${enabled ? 1 : 0}`);
        }
        else if (this.backend === 'legacy') {
            this.start();
        }
    }
    /** Re-read interval and row settings and pass them on without a restart. */
    applyRates() {
        if (this._mode === 'paused') {
            return;
        }
        if (this.backend === 'native') {
            this.send(`interval ${this.intervalMs}`);
            this.send(`rows ${this.rows}`);
            if (this.nv.isRunning) {
                this.nv.start(this.intervalMs, !this.slow);
            }
        }
        else if ((this.backend === 'legacy' || this.pollTimer) && this.applied !== this.intervalMs) {
            // These collectors take their interval at start, and restarting the PowerShell
            // one is slow, so it only happens when the interval really changed.
            this.start();
        }
    }
    send(line) {
        const c = this.child;
        if (c?.stdin?.writable) {
            c.stdin.write(line + '\n');
        }
    }
    killWsl(distro, pid) {
        return this.wsl.kill(distro, pid);
    }
    /**
     * End a Windows process. The compiled collector does it by handle after checking the
     * process creation time from the snapshot, so a PID that has been reused since is
     * refused. The PowerShell fallback has no creation time and ends it by PID.
     */
    kill(pid, start) {
        if (this.backend !== 'native' || !this.child?.stdin?.writable) {
            process.kill(pid);
            return Promise.resolve();
        }
        if (!/^\d{1,20}$/.test(String(start ?? ''))) {
            return Promise.reject(new Error('this process cannot be ended from here'));
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => done('no answer from the collector'), 4000);
            const done = (err) => {
                clearTimeout(timer);
                this.kills.delete(pid);
                if (err) {
                    reject(new Error(err));
                }
                else {
                    resolve();
                }
            };
            this.kills.get(pid)?.('superseded');
            this.kills.set(pid, done);
            this.send(`kill ${pid} ${start}`);
        });
    }
    // ---------------------------------------------------------------- Windows
    async startWindows(epoch) {
        if (this.backend === 'native') {
            let exe;
            try {
                exe = await this.ensureCollector();
            }
            catch (e) {
                this.log(`compiled collector unavailable (${e?.message ?? e}); using the PowerShell collector`);
                this.backend = 'legacy';
            }
            if (epoch !== this.epoch) {
                return;
            }
            if (exe) {
                this.spawnNative(exe, epoch);
                return;
            }
        }
        this.spawnLegacy(epoch);
    }
    /** dotnet.exe of the machine-wide .NET SDK, by absolute path, or nothing. */
    dotnetPath() {
        for (const pf of [process.env.ProgramW6432, process.env.ProgramFiles, 'C:\\Program Files']) {
            const p = pf && path.join(pf, 'dotnet', 'dotnet.exe');
            if (p && fs.existsSync(p) && fs.existsSync(path.join(path.dirname(p), 'sdk'))) {
                return p;
            }
        }
        return null;
    }
    rid() { return process.arch === 'arm64' ? 'win-arm64' : 'win-x64'; }
    exeName() { return 'gpumon.exe'; }
    /** One build per window at a time, shared by overlapping starts. */
    ensureCollector() {
        this.building ??= this.buildCollector().finally(() => { this.building = undefined; });
        return this.building;
    }
    async sha(file) {
        return crypto.createHash('sha256').update(await fs.promises.readFile(file)).digest('hex');
    }
    /** Name and hash of every file in a folder, or nothing if it holds a subfolder. */
    async manifest(folder) {
        const files = {};
        for (const e of await fs.promises.readdir(folder, { withFileTypes: true })) {
            if (!e.isFile()) {
                return undefined;
            }
            files[e.name] = await this.sha(path.join(folder, e.name));
        }
        return files;
    }
    /**
     * Build media/gpumon.cs with the installed .NET SDK, once per collector source and
     * SDK version, into a folder of its own in global storage.
     *
     * The folder is checked against a recorded manifest before every start: every file
     * must have the recorded hash and there must be no other file in it, so a library or
     * config file dropped next to the program makes the folder invalid and it is rebuilt.
     * That catches corruption, stale builds and stray files. It is not a defence against
     * another program running as the same user, which can rewrite this folder, the
     * manifest and the extension itself.
     */
    async buildCollector() {
        const dotnet = this.dotnetPath();
        if (!dotnet) {
            throw new Error('the .NET SDK was not found');
        }
        const media = this.context.asAbsolutePath('media');
        const sources = ['gpumon.cs', 'gpumon.csproj'];
        const h = crypto.createHash('sha256');
        for (const f of sources) {
            h.update(await fs.promises.readFile(path.join(media, f)));
        }
        // A new SDK means a new runtime to build for, so it gets a build of its own.
        const sdks = (await fs.promises.readdir(path.join(path.dirname(dotnet), 'sdk')).catch(() => [])).sort().join(',');
        const tag = h.update(`${sdks}|${this.rid()}|${this.conf.aot}`).digest('hex').slice(0, 16);
        const dir = this.context.globalStorageUri.fsPath;
        await fs.promises.mkdir(dir, { recursive: true });
        const home = path.join(dir, `collector-${tag}`);
        const exe = path.join(home, this.exeName());
        const stateKey = `gpumon.${tag}`;
        const valid = async () => {
            const expected = this.context.globalState.get(stateKey);
            if (!expected || typeof expected !== 'object' || !fs.existsSync(exe)) {
                return false;
            }
            const actual = await this.manifest(home).catch(() => undefined);
            return !!actual && JSON.stringify(Object.entries(actual).sort()) === JSON.stringify(Object.entries(expected).sort());
        };
        await this.tidy(dir, path.basename(home));
        if (await valid()) {
            return exe;
        }
        // Several windows start together and would all build at once. The first one to
        // create the lock folder builds; the others wait for its result.
        const lock = path.join(dir, 'build.lock');
        let locked = false;
        this.onState?.('building');
        for (let i = 0; i < 1500 && !locked; i++) {
            try {
                await fs.promises.mkdir(lock);
                locked = true;
            }
            catch {
                const age = Date.now() - (await fs.promises.stat(lock).then(st => st.mtimeMs, () => 0));
                if (age > 720000) {
                    await fs.promises.rmdir(lock).catch(() => { });
                    continue;
                }
                await new Promise(r => setTimeout(r, 500));
                if (await valid()) {
                    return exe;
                }
            }
        }
        const work = path.join(dir, `work-${process.pid}-${Date.now()}`);
        try {
            if (await valid()) {
                return exe;
            }
            const started = Date.now();
            await fs.promises.mkdir(work);
            for (const f of sources) {
                await fs.promises.copyFile(path.join(media, f), path.join(work, f));
            }
            // MSBuild, NuGet and the SDK resolver all pick up settings from files in parent
            // folders. Files of our own here end that search inside the build folder.
            await fs.promises.writeFile(path.join(work, 'Directory.Build.props'), '<Project />\n');
            await fs.promises.writeFile(path.join(work, 'Directory.Build.targets'), '<Project />\n');
            await fs.promises.writeFile(path.join(work, 'Directory.Packages.props'), '<Project />\n');
            await fs.promises.writeFile(path.join(work, 'Directory.Build.rsp'), '');
            await fs.promises.writeFile(path.join(work, 'global.json'), '{}\n');
            const out = path.join(work, 'out');
            const publish = (extra) => new Promise(resolve => {
                cp.execFile(dotnet, ['publish', 'gpumon.csproj', '-c', 'Release', '-r', this.rid(), '-o', out, '--nologo', '-v', 'q', ...extra], { timeout: 900000, windowsHide: true, cwd: work, env: this.buildEnv(), maxBuffer: 8 << 20 }, (e, stdout, stderr) => resolve(e ? `${stdout}\n${stderr}\n${e.message}`.trim().slice(-1200) : undefined));
            });
            let kind;
            let failure;
            if (this.conf.aot) {
                // Native AOT needs Microsoft's ILCompiler package, which the SDK fetches from
                // nuget.org the first time, and the C++ build tools for linking.
                await fs.promises.writeFile(path.join(work, 'NuGet.config'), this.nugetConfig(true));
                failure = await publish(['-p:PublishAot=true']);
                if (!failure && fs.existsSync(path.join(out, this.exeName()))) {
                    kind = 'Native AOT';
                }
                else {
                    this.log(`Native AOT build failed, building a normal .NET program instead: ${failure ?? 'no output'}`);
                    for (const d of ['out', 'obj', 'bin']) {
                        await fs.promises.rm(path.join(work, d), { force: true, recursive: true }).catch(() => { });
                    }
                }
            }
            if (!kind) {
                // Needs nothing beyond the SDK itself, so it is built with no package source.
                await fs.promises.writeFile(path.join(work, 'NuGet.config'), this.nugetConfig(false));
                failure = await publish(['-p:PublishAot=false', '--self-contained', 'false']);
                if (failure || !fs.existsSync(path.join(out, this.exeName()))) {
                    throw new Error(`the collector could not be built: ${failure ?? 'no output'}`);
                }
                kind = '.NET';
            }
            for (const e of await fs.promises.readdir(out, { withFileTypes: true })) {
                if (!e.isFile() || /\.(pdb|dbg|xml)$/i.test(e.name)) {
                    await fs.promises.rm(path.join(out, e.name), { force: true, recursive: true });
                }
            }
            const files = await this.manifest(out);
            await fs.promises.rm(home, { force: true, recursive: true });
            await fs.promises.rename(out, home);
            await this.context.globalState.update(stateKey, files);
            // Manifests recorded for earlier builds are no longer needed.
            for (const k of this.context.globalState.keys?.() ?? []) {
                if (k.startsWith('gpumon.') && k !== stateKey) {
                    await this.context.globalState.update(k, undefined);
                }
            }
            this.log(`collector built as ${kind} in ${Math.round((Date.now() - started) / 1000)} s`);
            return exe;
        }
        finally {
            await fs.promises.rm(work, { force: true, recursive: true }).catch(() => { });
            if (locked) {
                await fs.promises.rmdir(lock).catch(() => { });
            }
        }
    }
    nugetConfig(online) {
        return '<?xml version="1.0" encoding="utf-8"?>\n<configuration>\n  <packageSources>\n    <clear />\n'
            + (online ? '    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" protocolVersion="3" />\n' : '')
            + '  </packageSources>\n  <disabledPackageSources>\n    <clear />\n  </disabledPackageSources>\n</configuration>\n';
    }
    /**
     * Remove everything from global storage except the current collector folder: builds
     * for earlier versions, and build folders left by a window that was closed mid-build.
     */
    async tidy(dir, keep) {
        for (const f of await fs.promises.readdir(dir).catch(() => [])) {
            if (f === keep || f === 'build.lock') {
                continue;
            }
            const full = path.join(dir, f);
            const age = Date.now() - (await fs.promises.stat(full).then(st => st.mtimeMs, () => Date.now()));
            if (/^work-/.test(f) ? age > 1200000 : /^(collector-|gpumon-|build-)/.test(f)) {
                await fs.promises.rm(full, { force: true, recursive: true }).catch(() => { });
            }
        }
    }
    cleanEnv() {
        const env = {};
        for (const [k, v] of Object.entries(process.env)) {
            if (!/^(COMPLUS_|COR_|CORECLR_|DOTNET_|APPDOMAIN_MANAGER_|MSBUILD|NUGET_)/i.test(k)) {
                env[k] = v;
            }
        }
        return env;
    }
    buildEnv() {
        return { ...this.cleanEnv(), DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1', DOTNET_CLI_UI_LANGUAGE: 'en' };
    }
    /**
     * The collector's environment, without the variables that make .NET, MSBuild or NuGet
     * load extra code or look elsewhere (cleanEnv, above).
     */
    spawnNative(exe, epoch) {
        const args = ['--interval', String(this.intervalMs), '--rows', String(this.rows)];
        if (this.wantProcesses) {
            args.push('--processes');
        }
        if (this.conf.eco) {
            args.push('--eco');
        }
        const child = cp.spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this.cleanEnv(), cwd: path.dirname(exe) });
        this.watch(child, epoch, 'collector');
    }
    /** The system PowerShell by absolute path, or nothing. A bare name is never run. */
    powershellPath() {
        const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
        const p = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        return fs.existsSync(p) ? p : null;
    }
    spawnLegacy(epoch) {
        const script = this.context.asAbsolutePath(path.join('media', 'gpu-collector.ps1'));
        const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
            '-IntervalMs', String(this.intervalMs), '-ParentPid', String(process.pid)];
        if (this.wantProcesses) {
            args.push('-Processes');
        }
        const ps = this.powershellPath();
        if (!ps) {
            this.log('Windows PowerShell was not found; no collector can run');
            return;
        }
        const child = cp.spawn(ps, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        this.watch(child, epoch, 'PowerShell collector');
    }
    watch(child, epoch, what) {
        this.child = child;
        const spawnedAt = Date.now();
        let first = false;
        this.log(`${what} started (pid ${child.pid ?? '?'}${this.wantProcesses ? ', process detail' : ''})`);
        child.stdin?.on('error', () => { });
        if (child.stderr) {
            let err = 0;
            child.stderr.on('data', d => {
                if (err < 4000) {
                    err += d.length;
                    this.log(`${what}: ${String(d).trim().slice(0, 1000)}`);
                }
            });
        }
        const rl = readline.createInterface({ input: child.stdout });
        rl.on('line', line => {
            if (epoch !== this.epoch) {
                return;
            }
            let obj;
            try {
                obj = JSON.parse(line);
            }
            catch {
                return;
            }
            if (obj?.diag) {
                this.log(`adapter mapping: ${JSON.stringify(obj.diag)}`);
                return;
            }
            if (typeof obj?.killed === 'number') {
                this.kills.get(obj.killed)?.(obj.error || undefined);
                return;
            }
            if (!obj || !Array.isArray(obj.adapters)) {
                return;
            }
            if (!first) {
                first = true;
                this.log(`first snapshot after ${Date.now() - spawnedAt} ms`);
            }
            this.failures = 0;
            this.handle(this.normalize(obj));
        });
        let ended = false;
        const onEnd = (code) => {
            if (ended) {
                return;
            }
            ended = true;
            rl.close();
            if (this.disposed || this.child !== child) {
                return;
            }
            this.child = undefined;
            this.failures++;
            if (this.backend === 'native' && !first && this.failures >= 2) {
                this.log('compiled collector keeps exiting before its first snapshot; switching to the PowerShell collector');
                this.backend = 'legacy';
            }
            const delay = Math.min(3000 * 2 ** (this.failures - 1), 300000);
            this.log(`${what} exited (code ${code ?? '?'}); restarting in ${Math.round(delay / 1000)} s`);
            this.restartTimer = setTimeout(() => {
                this.restartTimer = undefined;
                if (epoch === this.epoch && this._mode !== 'paused') {
                    this.startWindows(epoch).catch(() => { });
                }
            }, delay);
        };
        // A process that could not be created at all (blocked by Smart App Control,
        // AppLocker or antivirus) reports only 'error', never 'exit'.
        child.on('error', e => {
            this.log(`${what} error: ${e.message}`);
            if (child.pid === undefined) {
                onEnd(e.code);
            }
        });
        child.on('exit', code => onEnd(code));
    }
    normalize(s) {
        if (s.adapters && !Array.isArray(s.adapters)) {
            s.adapters = [s.adapters];
        }
        if (!Array.isArray(s.processes)) {
            s.processes = s.processes ? [s.processes] : [];
        }
        return s;
    }
    /** Merge nvidia-smi and WSL detail into a collector snapshot, then publish it. */
    handle(snap) {
        snap.collector = this.backend;
        if (this.backend === 'native') {
            const nvidia = snap.adapters.filter(a => a.vendor === 'nvidia');
            // The first snapshot has no counter data yet, so nothing can be decided from it.
            if (nvidia.length && snap.source !== 'dxgi') {
                this.nvidiaPolicy(nvidia);
                if (this.nvState === 'on') {
                    nvidia_1.mergeNvidia(snap.adapters, this.nv.latest(this.intervalMs * 3 + 5000));
                }
                else {
                    for (const a of nvidia) {
                        a.sensors = nvidia.some(x => x.power === 'D0') ? 'resting' : 'asleep';
                    }
                }
            }
            else if (nvidia.length && !this.nv.isRunning) {
                for (const a of nvidia) {
                    if (typeof a.power === 'string' && a.power !== 'D0') {
                        a.sensors = 'asleep';
                    }
                }
            }
        }
        if (snap.procDetail) {
            this.wsl.apply(snap, Math.max(20000, this.intervalMs * 2));
        }
        this.publish(snap);
    }
    /**
     * Decide whether nvidia-smi may run. Any NVML client wakes a sleeping discrete GPU, and
     * the GPU then stays awake for minutes before Windows powers it down again, so every
     * needless start is expensive. Load and memory come from the Windows counters
     * throughout, which is also how a return to work is noticed.
     *
     * Nothing here acts on a single power reading. The device power state changes on its
     * own schedule and the reading right after nvidia-smi starts or stops cannot be
     * trusted, so every decision is based on how long a state has held:
     *
     *  - Sensors on -> paused: after 30 s without load. If the GPU is already asleep and
     *    nvidia-smi is not running, it is simply not started. While nvidia-smi is running
     *    and delivering readings the GPU is awake by definition, whatever the device
     *    state says, so an "asleep" reading does not pause anything then.
     *  - Paused -> on: when the GPU does work. Or when it has been awake for five minutes
     *    without a break while paused, which is well past the point where Windows would
     *    have powered an idle GPU down: something else is holding it awake, the pause
     *    gains nothing, and it is not tried again for half an hour.
     *
     * Without a device power state there is no way to tell, and the sensors stay on.
     */
    nvidiaPolicy(nvidia) {
        const now = Date.now();
        const known = nvidia.every(a => typeof a.power === 'string');
        const awake = known && nvidia.some(a => a.power === 'D0');
        const busy = nvidia.some(a => (a.util ?? 0) >= 1);
        const allow = this.conf.allowSleep;
        // How long each condition has held without a break.
        this.nvAwakeSince = awake ? (this.nvAwakeSince || now) : 0;
        this.nvAsleepSince = known && !awake ? (this.nvAsleepSince || now) : 0;
        this.nvUnknownSince = known ? 0 : (this.nvUnknownSince || now);
        this.nvIdleSince = busy || !known || !allow ? 0 : (this.nvIdleSince || now);
        const power = known ? nvidia.map(a => a.power).join(',') : 'unknown';
        if (power !== this.nvPower) {
            // Kept short: a state that flips often would otherwise fill the log.
            if (this.nvPowerLogged < 200) {
                this.nvPowerLogged++;
                const name = (p) => p === 'unknown' ? 'unknown' : p.split(',').map(x => x === 'D0' ? 'D0 (awake)' : `${x} (asleep)`).join(', ');
                this.log(this.nvPower === undefined
                    ? `NVIDIA GPU power state at start: ${name(power)}`
                    : `NVIDIA GPU power state ${name(this.nvPower)} -> ${name(power)} (sensors ${this.nvState === 'on' && this.nv.isRunning ? 'on' : 'paused'})`);
            }
            this.nvPower = power;
        }
        // Once an hour, how the time was spent, so that a GPU that never sleeps is visible.
        const bucket = known ? (awake ? 'awake' : 'asleep') : 'unknown';
        const step = this.nvLastAt ? Math.min(now - this.nvLastAt, 120000) : 0;
        this.nvLastAt = now;
        this.nvTally[bucket] += step;
        if (this.nvRunningBefore) {
            this.nvTally.sensors += step;
        }
        this.nvRunningBefore = this.nv.isRunning;
        if (!this.nvTallyFrom) {
            this.nvTallyFrom = now;
        }
        else if (now - this.nvTallyFrom >= 3600000) {
            const total = Math.max(1, now - this.nvTallyFrom);
            const pct = (ms) => `${Math.round(100 * ms / total)}%`;
            this.log(`NVIDIA GPU over the last hour: awake ${pct(this.nvTally.awake)}, asleep ${pct(this.nvTally.asleep)}${this.nvTally.unknown ? `, unknown ${pct(this.nvTally.unknown)}` : ''}; sensors read ${pct(this.nvTally.sensors)} of the time; ${this.nvWakers.size ? `used by ${Array.from(this.nvWakers.entries()).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([n, c]) => `${n} (${c}x)`).join(', ')}` : 'no process used it'}`);
            this.nvTally = { awake: 0, asleep: 0, unknown: 0, sensors: 0 };
            this.nvWakers.clear();
            this.nvTallyFrom = now;
        }
        const top = nvidia.map(a => a.top).filter(t => t && typeof t.util === 'number').sort((a, b) => b.util - a.util)[0];
        const who = top ? `${String(top.title || top.name).slice(0, 60)}` : undefined;
        if (busy && who && this.nvWakers.size < 64) {
            this.nvWakers.set(who, (this.nvWakers.get(who) ?? 0) + 1);
        }
        const start = () => {
            if (this._mode !== 'paused') {
                if (!this.nv.isRunning) {
                    this.nvStartedAt = now;
                }
                this.nv.start(this.intervalMs, !this.slow);
            }
        };
        if (this.nvState === 'on') {
            const reading = this.nv.isRunning && (now - this.nvStartedAt < 15000 || this.nv.latest(this.intervalMs * 2 + 3000).length > 0);
            const asleep = !!this.nvAsleepSince && !reading && now - this.nvAsleepSince >= (this.nv.isRunning ? 10000 : 0);
            const idle = !!this.nvIdleSince && now - this.nvIdleSince >= 30000 && now - this.nvRestEnded >= 1800000;
            if (allow && known && !busy && (asleep || idle)) {
                this.nvState = 'resting';
                this.nvRestAt = now;
                this.nv.stop();
                this.nv.clear();
                this.log(asleep ? 'NVIDIA GPU is asleep; sensors left off' : 'NVIDIA GPU idle for 30 s; sensors paused so it can sleep');
                return;
            }
            if (!this.nv.isRunning) {
                start();
            }
            return;
        }
        const heldAwake = !!this.nvAwakeSince && now - Math.max(this.nvAwakeSince, this.nvRestAt) >= 300000;
        const lost = !!this.nvUnknownSince && now - this.nvUnknownSince >= 10000;
        if (busy || lost || !allow || heldAwake) {
            if (heldAwake && !busy) {
                this.nvRestEnded = now;
                this.log('NVIDIA GPU has been awake for 5 minutes with the sensors paused; something else is using it, sensors resumed');
            }
            else if (busy) {
                this.log(`NVIDIA GPU is working${who ? ` (busiest: ${who}, PID ${top.pid | 0}, ${top.util.toFixed(1)}%)` : ''}; sensors resumed`);
            }
            this.nvState = 'on';
            this.nvIdleSince = 0;
            start();
        }
    }
    publish(snap) {
        this.last = snap;
        if (typeof snap.onBattery === 'boolean') {
            this._onBattery = snap.onBattery;
        }
        this.emitter.fire(snap);
    }
    // ---------------------------------------------------------------- Linux / macOS
    startPoll() {
        if (process.platform === 'darwin') {
            this.loadMacNames();
        }
        const epoch = this.epoch;
        const tick = () => this.pollOnce(epoch).catch(() => { });
        tick();
        this.pollTimer = setInterval(tick, this.intervalMs);
    }
    async pollOnce(epoch) {
        // A slow nvidia-smi must not let polls pile up behind each other.
        if (this.polling) {
            return;
        }
        this.polling = true;
        try {
            await this.pollNow(epoch);
        }
        finally {
            this.polling = false;
        }
    }
    async pollNow(epoch) {
        const adapters = [];
        let processes = [];
        if (process.platform === 'linux') {
            const smi = this.smi ??= new nvidia_1.NvidiaSource(() => { });
            let out = await this.exec('nvidia-smi', smi.args());
            while (!out && smi.nextFields()) {
                out = await this.exec('nvidia-smi', smi.args());
            }
            for (const line of out.split('\n')) {
                smi.parse(line);
            }
            smi.latest(60000).forEach((r, i) => adapters.push(nvidia_1.rowToAdapter(r, i)));
            if (adapters.length && this.wantProcesses) {
                processes = await this.linuxProcesses();
            }
            adapters.push(...this.collectLinuxSysfs(adapters.length));
        }
        else if (process.platform === 'darwin') {
            adapters.push(...await this.collectMac());
        }
        if (epoch !== this.epoch) {
            return;
        }
        this.publish({ ts: Date.now(), platform: process.platform, adapters, processes, procDetail: this.wantProcesses, collector: 'poll' });
    }
    exec(cmd, args) {
        return new Promise(resolve => {
            cp.execFile(cmd, args, { timeout: 8000, maxBuffer: 4 << 20 }, (err, stdout) => resolve(err ? '' : stdout));
        });
    }
    async linuxProcesses() {
        const out = await this.exec('nvidia-smi', ['--query-compute-apps=pid,process_name,used_memory', '--format=csv,noheader,nounits']);
        const rows = [];
        for (const line of out.split('\n')) {
            const f = line.split(',').map(s => s.trim());
            if (f.length < 3 || !/^\d+$/.test(f[0])) {
                continue;
            }
            const pid = parseInt(f[0], 10);
            let detail = null;
            try {
                // Only a leading sub-command or script name; full argument lists can hold secrets.
                const arg = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[1] ?? '';
                detail = /^[^-][^\s=]{0,59}$/.test(arg) ? path.basename(arg) : null;
            }
            catch { /* other user or gone */ }
            const name = path.basename(f[1]);
            rows.push({ pid, name, title: name, detail, path: f[1], util: null, memMB: parseFloat(f[2]) || 0, sharedMB: 0, gpu: 0 });
        }
        return rows;
    }
    collectLinuxSysfs(startId) {
        const adapters = [];
        let cards = [];
        try {
            cards = fs.readdirSync('/sys/class/drm').filter(d => /^card\d+$/.test(d));
        }
        catch {
            return adapters;
        }
        for (const card of cards) {
            const dev = `/sys/class/drm/${card}/device`;
            const read = (f) => {
                try {
                    return fs.readFileSync(path.join(dev, f), 'utf8').trim();
                }
                catch {
                    return null;
                }
            };
            const vendorId = read('vendor');
            const isAmd = vendorId === '0x1002';
            const isIntel = vendorId === '0x8086';
            if (!isAmd && !isIntel) {
                continue;
            }
            const busy = read('gpu_busy_percent');
            const used = read('mem_info_vram_used');
            const total = read('mem_info_vram_total');
            let tempC = null;
            try {
                const hw = fs.readdirSync(path.join(dev, 'hwmon'));
                if (hw.length) {
                    tempC = parseInt(fs.readFileSync(path.join(dev, 'hwmon', hw[0], 'temp1_input'), 'utf8'), 10) / 1000;
                }
            }
            catch { /* no sensor */ }
            let coreClockMHz = null;
            const m = read('pp_dpm_sclk')?.split('\n').find(l => l.includes('*'))?.match(/(\d+)\s*Mhz/i);
            if (m) {
                coreClockMHz = parseInt(m[1], 10);
            }
            adapters.push({
                id: startId + adapters.length, name: isAmd ? `AMD GPU (${card})` : `Intel GPU (${card})`,
                vendor: isAmd ? 'amd' : 'intel', integrated: isIntel, util: busy !== null ? parseFloat(busy) : null, engines: {},
                memUsedMB: used !== null ? Math.round(parseInt(used, 10) / 1048576) : null,
                memTotalMB: total !== null ? Math.round(parseInt(total, 10) / 1048576) : null,
                memSharedMB: null, tempC, coreClockMHz
            });
        }
        return adapters;
    }
    loadMacNames() {
        cp.execFile('system_profiler', ['SPDisplaysDataType', '-json'], { timeout: 15000 }, (err, stdout) => {
            if (err) {
                return;
            }
            try {
                this.macNames = (JSON.parse(stdout).SPDisplaysDataType ?? []).map(d => d.sppci_model ?? d._name ?? 'GPU');
            }
            catch { /* ignore */ }
        });
    }
    async collectMac() {
        const out = await this.exec('ioreg', ['-r', '-d', '1', '-c', 'IOAccelerator']);
        const adapters = [];
        let i = 0;
        for (const b of out.split('+-o ').slice(1)) {
            const util = b.match(/"Device Utilization %"\s*=\s*(\d+)/) ?? b.match(/"GPU Activity\(%\)"\s*=\s*(\d+)/);
            const mem = b.match(/"In use system memory"\s*=\s*(\d+)/);
            if (!util && !mem) {
                continue;
            }
            adapters.push({
                id: i, name: this.macNames[i] ?? `GPU ${i}`, vendor: 'other', integrated: true,
                util: util ? parseInt(util[1], 10) : null, engines: {},
                memUsedMB: null, memTotalMB: null, memSharedMB: mem ? Math.round(parseInt(mem[1], 10) / 1048576) : null
            });
            i++;
        }
        return adapters;
    }
}
exports.GpuService = GpuService;
