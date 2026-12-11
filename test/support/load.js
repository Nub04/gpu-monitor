'use strict';
// Loads the compiled extension against a fresh vscode stand-in each time.

const path = require('path');
const stub = require('./vscode');

const OUT = path.resolve(process.env.GPU_MONITOR_OUT || path.join(__dirname, '..', '..', 'out'));

function fresh() {
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(OUT + path.sep)) {
      delete require.cache[k];
    }
  }
  const vscode = stub.install();
  // The /proc scan for GPU users inside WSL looks for a device that does not exist, so
  // no test lists the programs of the machine it runs on. Tests of the scan set their own.
  const wsl = require(path.join(OUT, 'wsl.js'));
  if (wsl.DXG_DEFAULTS) {
    wsl.DXG_DEFAULTS.dev = path.join(__dirname, 'no-such-device');
  }
  return vscode;
}

/** The gpuService module, with require('vscode') answered by a new stand-in. */
function service() {
  const vscode = fresh();
  const mod = require(path.join(OUT, 'gpuService.js'));
  return { ...mod, vscode };
}

/** The extension module and its stand-in, not yet activated. */
function extension() {
  const vscode = fresh();
  const ext = require(path.join(OUT, 'extension.js'));
  const context = stub.context(path.join(__dirname, '..', '..'));
  return { ext, vscode, context };
}

module.exports = { service, extension, OUT };

/**
 * Put the fake nvidia-smi first on PATH. Returns a function that lists the argument
 * lines of every start so far, and one that sets the compute-app rows it reports.
 */
function fakeSmi() {
  const fs = require('fs');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-smi-'));
  fs.symlinkSync(path.join(__dirname, 'fake-nvidia-smi'), path.join(dir, 'nvidia-smi'));
  const log = path.join(dir, 'starts.log');
  fs.writeFileSync(log, '');
  process.env.PATH = dir + path.delimiter + process.env.PATH;
  process.env.FAKE_SMI_LOG = log;
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    starts: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
    apps: (rows) => { process.env.FAKE_SMI_APPS = rows.join('\n'); }
  };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

module.exports.fakeSmi = fakeSmi;
module.exports.sleep = sleep;
