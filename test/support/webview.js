'use strict';
// Runs the dashboard's own script (the <script> in the webview HTML) under plain Node,
// against a minimal DOM: just the calls that script makes. Each load sparkline is read
// back from the canvas calls, so a test sees the history the dashboard draws.

const vm = require('vm');

const H = 44;

function element(tag) {
  const kids = new Map();
  const listeners = {};
  const el = {
    tag,
    textContent: '',
    innerHTML: '',
    className: '',
    value: '',
    style: {},
    dataset: {},
    children: [],
    removed: false,
    clientWidth: 200,
    clientHeight: H,
    width: 0,
    height: 0,
    classList: { toggle() { } },
    // The script only asks for fixed class names inside a card, so one stand-in per
    // selector is enough.
    querySelector(sel) {
      if (!kids.has(sel)) {
        kids.set(sel, element(sel === 'canvas' ? 'canvas' : 'div'));
      }
      return kids.get(sel);
    },
    appendChild(c) { el.children.push(c); return c; },
    remove() { el.removed = true; },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    getContext() { return el.ctx; }
  };
  if (tag === 'canvas') {
    // The points of the last path drawn, as the load values they stand for.
    el.points = [];
    let path = [];
    const v = (y) => (H - 2 - y) / (H - 4) * 100;
    el.ctx = {
      setTransform() { }, clearRect() { path = []; el.points = []; },
      beginPath() { path = []; },
      moveTo(x, y) { path.push(v(y)); },
      lineTo(x, y) { path.push(v(y)); },
      // stroke() ends the line itself; the fill that follows adds two base corners.
      stroke() { el.points = path.slice(); },
      closePath() { }, fill() { }
    };
  }
  return el;
}

/**
 * Start the dashboard script from this HTML. Returns send(msg) to deliver a message
 * from the extension, posted (messages the script sent), and card(i) giving the
 * drawn history and the stats line of the i-th card created.
 */
function load(html) {
  const m = /<script nonce="[^"]*">([\s\S]*?)<\/script>/.exec(html);
  if (!m) {
    throw new Error('no script in the dashboard HTML');
  }
  const byId = new Map();
  const made = [];
  const posted = [];
  const onMessage = [];
  const document = {
    body: element('body'),
    getElementById(id) {
      if (!byId.has(id)) {
        byId.set(id, element('div'));
      }
      return byId.get(id);
    },
    createElement(tag) {
      const el = element(tag);
      made.push(el);
      return el;
    },
    querySelector() { return element('div'); },
    querySelectorAll() { return []; }
  };
  const window = {
    devicePixelRatio: 1,
    addEventListener(type, fn) { if (type === 'message') { onMessage.push(fn); } }
  };
  const sandbox = {
    window, document,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    acquireVsCodeApi: () => ({ getState: () => undefined, setState() { }, postMessage(msg) { posted.push(msg); } })
  };
  vm.runInNewContext(m[1], sandbox, { filename: 'dashboard.js' });
  const cards = () => made.filter(e => e.className === 'card');
  return {
    posted,
    send(msg) {
      for (const fn of onMessage) {
        fn({ data: msg });
      }
    },
    cards,
    card(i) {
      const el = cards()[i];
      return { removed: el.removed, points: el.querySelector('canvas').points, stats: el.querySelector('.stats').textContent };
    },
    status: () => document.getElementById('status').textContent,
    procs: () => document.getElementById('procs').innerHTML,
    foot: () => document.getElementById('foot').textContent
  };
}

module.exports = { load };
