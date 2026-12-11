'use strict';
// A small stand-in for the 'vscode' module, enough to load and drive the extension
// under plain Node: settings, window focus, the status bar item, the dashboard panel,
// commands and dialogs. install() makes require('vscode') return it.

const Module = require('module');

// Listeners registered and not yet disposed, over every emitter of every stand-in. The
// soak script (scripts/soak.js) reads it to see that nothing is left registered.
let live = 0;

class EventEmitter {
  constructor() {
    this.listeners = new Set();
    this.event = (fn) => {
      if (!this.listeners.has(fn)) {
        live++;
      }
      this.listeners.add(fn);
      return {
        dispose: () => {
          if (this.listeners.delete(fn)) {
            live--;
          }
        }
      };
    };
  }
  fire(v) {
    for (const fn of Array.from(this.listeners)) {
      fn(v);
    }
  }
  dispose() {
    live -= this.listeners.size;
    this.listeners.clear();
  }
}

function create() {
  const config = new Map();
  const commands = new Map();
  const messages = [];
  const panels = [];
  const windowState = new EventEmitter();
  const configChange = new EventEmitter();
  const vscode = {
    EventEmitter,
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Beside: -2 },
    ThemeColor: class { constructor(id) { this.id = id; } },
    MarkdownString: class { constructor(value) { this.value = value; } },
    workspace: {
      getConfiguration: () => ({
        get: (key, def) => (config.has(key) ? config.get(key) : def)
      }),
      onDidChangeConfiguration: configChange.event
    },
    window: {
      state: { focused: true },
      onDidChangeWindowState: windowState.event,
      createOutputChannel: () => ({
        lines: [],
        appendLine(l) { this.lines.push(l); vscode.log.push(l); },
        show() { },
        dispose() { }
      }),
      createStatusBarItem: () => ({
        text: '', tooltip: undefined, visible: false,
        show() { this.visible = true; },
        hide() { this.visible = false; },
        dispose() { }
      }),
      // The answer of the next modal dialog: set vscode.answer before triggering one.
      showWarningMessage: (text, ...rest) => {
        messages.push({ kind: 'warning', text, modal: typeof rest[0] === 'object' && !!rest[0]?.modal });
        return Promise.resolve(typeof rest[0] === 'object' ? vscode.answer : undefined);
      },
      showErrorMessage: (text) => {
        messages.push({ kind: 'error', text });
        return Promise.resolve(undefined);
      },
      createWebviewPanel: () => {
        const dispose = new EventEmitter();
        const view = new EventEmitter();
        const receive = new EventEmitter();
        const panel = {
          visible: true,
          posted: [],
          webview: {
            html: '',
            postMessage(m) { panel.posted.push(m); return Promise.resolve(true); },
            onDidReceiveMessage: (fn, thisArg, list) => { const d = receive.event(fn); list?.push(d); return d; }
          },
          onDidDispose: (fn, thisArg, list) => { const d = dispose.event(fn); list?.push(d); return d; },
          onDidChangeViewState: (fn, thisArg, list) => { const d = view.event(fn); list?.push(d); return d; },
          reveal() { panel.setVisible(true); },
          dispose() { dispose.fire(); },
          // Test helpers.
          setVisible(v) { panel.visible = v; view.fire({ webviewPanel: panel }); },
          receive(msg) { receive.fire(msg); }
        };
        panels.push(panel);
        return panel;
      }
    },
    commands: {
      registerCommand: (id, fn) => {
        commands.set(id, fn);
        return { dispose: () => commands.delete(id) };
      },
      executeCommand: (id, ...args) => commands.get(id)(...args)
    },
    // Test helpers.
    config,
    messages,
    panels,
    log: [],
    answer: undefined,
    commandCount: () => commands.size,
    setFocused(focused) {
      vscode.window.state.focused = focused;
      windowState.fire({ focused });
    },
    changeConfig(values) {
      for (const [k, v] of Object.entries(values)) {
        config.set(k, v);
      }
      configChange.fire({ affectsConfiguration: (s) => s === 'gpuMonitor' });
    }
  };
  return vscode;
}

let current;

/** Make require('vscode') return a fresh stand-in, and return it. */
function install() {
  current = create();
  if (!Module._gpuMonitorStub) {
    const load = Module._load;
    Module._load = function (request, parent, isMain) {
      if (request === 'vscode') {
        return current;
      }
      return load.call(this, request, parent, isMain);
    };
    Module._gpuMonitorStub = true;
  }
  return current;
}

function context(root) {
  const state = new Map();
  return {
    subscriptions: [],
    asAbsolutePath: (p) => require('path').join(root, p),
    globalStorageUri: { fsPath: require('path').join(require('os').tmpdir(), 'gpu-monitor-test-storage') },
    globalState: {
      get: (k) => state.get(k),
      update: (k, v) => { state.set(k, v); return Promise.resolve(); },
      keys: () => Array.from(state.keys())
    }
  };
}

module.exports = { install, context, EventEmitter, liveListeners: () => live };
