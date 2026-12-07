'use strict';
// What the smoke test in real VS Code (run.js, suite.js) requires of the logs. Kept apart
// so that the unit tests can check these rules without VS Code (test/smoke-check.test.js).

/**
 * Lines of the extension's own log that mean the bundled helper did not do the job on
 * its own: it was skipped, failed, was restarted, or another collector took over.
 * Runners have the .NET SDK, so a fall-through would build a helper and still deliver
 * snapshots; only the log tells.
 */
const NOT_BUNDLED = [
  [/bundled helper not used/, 'the bundled helper was not used'],
  [/not tried again until the collector is restarted/, 'the bundled helper failed'],
  [/helper built on this machine/, 'a helper built on this machine was used'],
  [/collector built as|could not be built|Native AOT build failed/, 'a helper was built on this machine'],
  [/PowerShell collector/, 'the PowerShell collector was used'],
  [/bundled helper error:/, 'the bundled helper could not be started'],
  [/\] bundled helper: /, 'the bundled helper wrote error output'],
  [/restarting in \d+ s/, 'a collector ended and was restarted']
];
const ALWAYS_BAD = [[/collector start failed/, 'the collector could not be started']];

/**
 * Problems in the extension's log (its "GPU Monitor" output channel), after Show Log.
 * expect: { collector: 'bundled', rid } on Windows, { collector: 'poll', platform } elsewhere.
 */
function checkLog(text, expect) {
  const lines = String(text).split(/\r?\n/).filter(l => l.trim());
  const problems = [];
  const status = expect.collector === 'bundled'
    ? `collector: bundled helper (bin/${expect.rid}/gpumon.exe, SHA-256 checked before each start)`
    : `collector: polling (${expect.platform})`;
  if (expect.collector === 'bundled') {
    const started = lines.filter(l => /\] bundled helper started \(pid \d+/.test(l)).length;
    if (started !== 1) {
      problems.push(started ? `the bundled helper was started ${started} times` : 'no "bundled helper started" line');
    }
  }
  if (!lines.some(l => l.includes(status))) {
    problems.push(`Show Log does not say "${status}"`);
  }
  for (const [re, what] of expect.collector === 'bundled' ? [...NOT_BUNDLED, ...ALWAYS_BAD] : ALWAYS_BAD) {
    for (const l of lines.filter(x => re.test(x))) {
      problems.push(`${what}: ${l.trim()}`);
    }
  }
  return problems;
}

/**
 * The snapshots seen inside VS Code: { count, latest, pdh, sources }. count is every
 * snapshot the extension published (GpuDashboardPanel.stamp), latest the last one seen,
 * pdh how many came from the bundled helper (collector 'native') with source 'pdh', the
 * Windows GPU counters, and sources the distinct sources seen. On Windows the bundled
 * helper must have sent its second snapshot, which makes it count as working, and one with
 * counter data. Elsewhere one polled snapshot is enough.
 */
function snapshotsReady(seen, expect) {
  return expect.collector === 'bundled'
    ? seen.count >= 2 && seen.pdh >= 1 && seen.latest?.collector === 'native'
    : seen.count >= 1 && !!seen.latest;
}

/** What is missing from the snapshots after waiting waitMs. */
function snapshotProblems(seen, expect, waitMs) {
  const within = `within ${waitMs / 1000} s`;
  const need = expect.collector === 'bundled' ? 2 : 1;
  const problems = [];
  if (seen.count < need || !seen.latest) {
    problems.push(`${seen.count} snapshot(s) published ${within}, ${need} needed${seen.latest ? '' : ', and none seen after the test started watching'}`);
  }
  const want = expect.collector === 'bundled' ? 'native' : 'poll';
  if (seen.latest && seen.latest.collector !== want) {
    problems.push(`the latest snapshot came from the ${seen.latest.collector} collector, not ${want}`);
  }
  if (expect.collector === 'bundled' && seen.latest && !seen.pdh) {
    problems.push(`no snapshot with GPU counter data (source pdh) ${within}; the snapshots seen had source ${seen.sources.map(String).join(', ') || 'none'}, so this runner's Windows may give the helper no GPU counters`);
  }
  return problems;
}

/**
 * Errors in the extension host's log that concern this extension: an entry logged as
 * [error] that names the extension id or the installed folder (which starts with the id
 * in lower case), anywhere in the entry, its stack included.
 */
function checkHostLog(text, id) {
  const entries = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d/.test(line) || !entries.length) {
      entries.push([line]);
    }
    else {
      entries[entries.length - 1].push(line);
    }
  }
  const mine = id.toLowerCase();
  return entries.filter(e => /\[error\]/.test(e[0]) && e.join('\n').toLowerCase().includes(mine))
    .map(e => `the extension host logged an error for this extension: ${e.slice(0, 6).join(' | ').trim()}`);
}

module.exports = { checkLog, checkHostLog, snapshotsReady, snapshotProblems };
