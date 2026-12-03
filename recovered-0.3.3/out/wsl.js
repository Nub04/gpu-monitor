"use strict";
// Resolves what is behind vmwp.exe.
//
// Windows attributes all GPU work of a WSL 2 distribution to the VM worker process,
// so the process table shows "vmwp" instead of the program actually using the GPU.
// This lists the running distributions and, inside each, the processes holding
// /dev/dxg (the GPU paravirtualization device every D3D12, DirectML and CUDA client
// in WSL opens). Only running distributions are queried, so WSL is never started,
// and only while the dashboard is open and the VM is using the GPU.
Object.defineProperty(exports, "__esModule", { value: true });
exports.WslResolver = void 0;
const cp = require("child_process");
const fs = require("fs");
const path = require("path");

const SCRIPT = [
    'for p in $(find /proc/[0-9]*/fd -maxdepth 1 -lname /dev/dxg 2>/dev/null | cut -d/ -f3 | sort -un); do',
    '  [ -r /proc/$p/comm ] || continue',
    // Control characters become spaces: a tab or newline in a process name or argument
    // must not be able to forge another row.
    '  c=$(tr "\\001-\\037" " " < /proc/$p/comm 2>/dev/null)',
    '  a=$(tr "\\000-\\037" " " < /proc/$p/cmdline 2>/dev/null | cut -c1-240)',
    '  printf "P\\t%s\\t%s\\t%s\\n" "$p" "$c" "$a"',
    'done',
    's=$(command -v nvidia-smi 2>/dev/null); [ -z "$s" ] && [ -x /usr/lib/wsl/lib/nvidia-smi ] && s=/usr/lib/wsl/lib/nvidia-smi',
    '[ -n "$s" ] && "$s" --query-compute-apps=pid,used_memory --format=csv,noheader,nounits 2>/dev/null | sed "s/^/M,/"',
    'exit 0',
    ''
].join('\n');

// Distribution names are passed to wsl.exe as an argument, so only plain names are used.
const DISTRO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ROW = /^P\t(\d{1,10})\t([^\t]{0,64})\t([^\t]*)$/;
const INTERPRETERS = new Set(['python', 'python3', 'node', 'java', 'ruby', 'perl', 'php', 'bash', 'sh', 'deno', 'bun', 'julia', 'lua']);

function wslExe() {
    const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const p = path.join(root, 'System32', 'wsl.exe');
    return fs.existsSync(p) ? p : null;
}

function decode(buf) {
    // wsl.exe writes UTF-16LE unless WSL_UTF8 is honoured (newer builds).
    const text = buf.length > 1 && buf.indexOf(0) !== -1 ? buf.toString('utf16le') : buf.toString('utf8');
    return text.replace(/^\uFEFF/, '');
}

function run(exe, args, input, timeoutMs) {
    return new Promise(resolve => {
        let out = [];
        let size = 0;
        let done = false;
        const child = cp.spawn(exe, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, WSL_UTF8: '1' } });
        const finish = (code) => {
            if (done) {
                return;
            }
            done = true;
            clearTimeout(timer);
            resolve({ code, out: Buffer.concat(out) });
        };
        const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(-1); }, timeoutMs);
        child.stdout.on('data', d => { if (size < 262144) { out.push(d); size += d.length; } });
        child.on('error', () => finish(-1));
        child.on('close', code => finish(code ?? -1));
        child.stdin.on('error', () => { });
        child.stdin.end(input ?? '');
    });
}

function label(comm, cmd) {
    const argv = cmd.trim().split(/\s+/).filter(Boolean);
    const base = (s) => s.replace(/^.*\//, '');
    const exe = argv.length ? base(argv[0]) : comm;
    const key = exe.replace(/\d+(\.\d+)*$/, '');
    if (INTERPRETERS.has(exe) || INTERPRETERS.has(key)) {
        for (let i = 1; i < argv.length; i++) {
            if (argv[i] === '-m' && argv[i + 1]) {
                return { name: comm || exe, detail: `-m ${argv[i + 1]}`.slice(0, 60) };
            }
            if (!argv[i].startsWith('-')) {
                return { name: comm || exe, detail: base(argv[i]).slice(0, 60) };
            }
        }
    }
    // Other programs: only a leading sub-command such as "serve". Full argument lists can
    // hold tokens and paths, so they are not shown.
    const sub = argv[1] && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(argv[1]) ? argv[1] : null;
    return { name: comm || exe, detail: sub };
}

class WslResolver {
    log;
    exe;
    at = 0;
    inflight = false;
    result = { running: [], distros: [] };
    /** 'off', 'user' (the distribution's default user) or 'root' (also sees other users' processes). */
    lookup = 'user';
    constructor(log) {
        this.log = log;
        this.exe = process.platform === 'win32' ? wslExe() : null;
    }
    /**
     * Annotate the vmwp row of a process-detail snapshot with the Linux processes behind
     * it. vmwp.exe is the worker of any Hyper-V VM (WSL, Docker Desktop, Windows Sandbox),
     * so the row is only called WSL when the lookup found GPU clients in a distribution.
     *
     * The lookup runs wsl.exe inside each running distribution, which counts as activity
     * and would keep an otherwise idle distribution from shutting down. It therefore runs
     * only while the VM is doing GPU work, and no more often than minAgeMs.
     */
    apply(snap, minAgeMs) {
        if (!this.exe || !snap.procDetail || this.lookup === 'off') {
            return;
        }
        let host;
        for (const p of snap.processes) {
            if (String(p.name).toLowerCase() === 'vmwp' && (!host || p.util > host.util || (p.util === host.util && p.memMB > host.memMB))) {
                host = p;
            }
        }
        if (!host) {
            return;
        }
        if (host.util >= 1 && !this.inflight && Date.now() - this.at >= minAgeMs) {
            this.refresh();
        }
        const withGpu = this.result.distros.filter(d => d.procs.length);
        if (Date.now() - this.at > Math.max(90000, minAgeMs * 3) || withGpu.length === 0) {
            return;
        }
        host.title = 'WSL 2';
        host.detail = withGpu.map(d => d.name).join(', ');
        host.children = [];
        for (const d of withGpu) {
            for (const c of d.procs) {
                host.children.push({ ...c, distro: d.name });
            }
        }
    }
    async refresh() {
        this.inflight = true;
        try {
            const list = await run(this.exe, ['-l', '--running', '-q'], '', 4000);
            const running = list.code === 0
                ? decode(list.out).split(/\r?\n/).map(s => s.replace(/\0/g, '').trim()).filter(s => DISTRO.test(s) && s !== 'docker-desktop-data')
                : [];
            const distros = [];
            const user = this.lookup === 'root' ? ['-u', 'root'] : [];
            for (const name of running.slice(0, 6)) {
                const r = await run(this.exe, ['-d', name, ...user, '-e', 'sh', '-s'], SCRIPT, 6000);
                distros.push({ name, procs: r.code === 0 ? this.parse(decode(r.out)) : [] });
            }
            this.result = { running, distros };
        }
        catch (e) {
            this.log(`WSL lookup failed: ${e?.message ?? e}`);
        }
        finally {
            this.at = Date.now();
            this.inflight = false;
        }
    }
    parse(text) {
        const procs = new Map();
        const mem = new Map();
        for (const line of text.split('\n')) {
            const m = ROW.exec(line);
            if (m) {
                const n = parseInt(m[1], 10);
                const comm = m[2].trim();
                if (n > 0 && comm) {
                    const l = label(comm, m[3]);
                    procs.set(n, { pid: n, name: l.name, title: l.name, detail: l.detail, memMB: null });
                }
            }
            else if (/^M,\s*\d{1,10},\s*\d{1,7}\s*$/.test(line)) {
                const f = line.split(',');
                mem.set(parseInt(f[1], 10), parseInt(f[2], 10));
            }
        }
        for (const [pid, m] of mem) {
            const p = procs.get(pid);
            if (p) {
                p.memMB = m;
            }
        }
        return Array.from(procs.values()).sort((a, b) => (b.memMB ?? 0) - (a.memMB ?? 0) || a.pid - b.pid).slice(0, 20);
    }
    /** End a process inside a distribution (the dashboard confirms first). */
    kill(distro, pid) {
        if (!this.exe || !DISTRO.test(String(distro)) || !(pid > 1)) {
            return Promise.reject(new Error('WSL is not available'));
        }
        return run(this.exe, ['-d', distro, '-e', 'kill', '-TERM', String(pid | 0)], '', 5000).then(r => {
            if (r.code !== 0) {
                throw new Error(`kill exited with code ${r.code}`);
            }
        });
    }
}
exports.WslResolver = WslResolver;
