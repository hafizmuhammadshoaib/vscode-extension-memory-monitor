import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { attribute, formatBytes, formatGrowth, GrowthTracker, parsePs, parseTop, TS_EXTENSION, type Group } from '../src/core';

// Compiled to out/test/, so fixtures are two levels up.
const fixture = (name: string) => readFileSync(join(__dirname, '../../test/fixtures', name), 'utf8');

const MB = 1024 ** 2;

test('parsePs reads every line of real ps output', () => {
  const procs = parsePs(fixture('ps.txt'));
  assert.equal(procs.length, 85);

  const pylance = procs.find((p) => p.pid === 39092)!;
  assert.equal(pylance.ppid, 12892);
  // Spaces inside "Code Helper (Plugin)" stay part of the command line.
  assert.match(pylance.command, /^\/Applications\/Visual Studio Code\.app\/.*Code Helper \(Plugin\) /);
  // The extension path after the long helper path is not cut off.
  assert.match(pylance.command, /ms-python\.vscode-pylance-2026\.1\.1\/dist\/server\.bundle\.js/);
  assert.match(pylance.command, /--clientProcessId=12892$/);

  // Leading spaces before short PIDs (" 1231  ...").
  assert.equal(procs.find((p) => p.pid === 1231)!.ppid, 63781);
});

test('parsePs skips blank and malformed lines', () => {
  assert.deepEqual(parsePs('\n  PID PPID COMMAND\nnot a process\n 42  1 /bin/zsh -l \n'), [
    { pid: 42, ppid: 1, command: '/bin/zsh -l' },
  ]);
});

test('parseTop reads real top output and skips the header', () => {
  const bytes = parseTop(fixture('top.txt'));
  assert.equal(bytes.size, 85); // one row per fixture process; header lines ignored
  assert.equal(bytes.get(13541), 4221 * MB); // the 4.2 GB Pylance
  assert.equal(bytes.get(39092), 1756 * MB);
  assert.equal(bytes.get(1403), 4496 * 1024);
});

test('parseTop handles every unit and the +/- suffix', () => {
  const bytes = parseTop('1   512B\n2   12K-\n3   958M+\n4   1.5G\n');
  assert.deepEqual([...bytes], [
    [1, 512],
    [2, 12 * 1024],
    [3, 958 * MB],
    [4, 1.5 * 1024 * MB],
  ]);
});

test('parseTop accepts an architecture marker after the PID (man top)', () => {
  // `*` = non-native (an Intel binary under Rosetta), `+`/`-` = 64/32-bit native.
  assert.deepEqual([...parseTop('2470*  512M\n2471+  1M\n2472-  2M\n')], [
    [2470, 512 * MB],
    [2471, 1 * MB],
    [2472, 2 * MB],
  ]);
});

test('parseTop leaves out a PID that is not in the output', () => {
  assert.equal(parseTop(fixture('top.txt')).has(999999), false);
});

test('parseTop returns nothing for an unknown format', () => {
  assert.equal(parseTop('PID MEM\n13541 4.2 GB\n').size, 0);
});

// --- attribute ---

const USER_EXT = '/Users/shoaibsilat/.vscode/extensions';
const BUILTIN_EXT = '/Applications/Visual Studio Code.app/Contents/Resources/app/extensions';

// What vscode.extensions.all reports, for the extensions in the fixture. openai.chatgpt is left out on purpose.
const EXTS = [
  { id: 'ms-python.vscode-pylance', extensionPath: `${USER_EXT}/ms-python.vscode-pylance-2026.1.1` },
  { id: 'dbaeumer.vscode-eslint', extensionPath: `${USER_EXT}/dbaeumer.vscode-eslint-3.0.34` },
  { id: 'streetsidesoftware.code-spell-checker', extensionPath: `${USER_EXT}/streetsidesoftware.code-spell-checker-4.10.0` },
  { id: 'kisstkondoros.vscode-codemetrics', extensionPath: `${USER_EXT}/kisstkondoros.vscode-codemetrics-1.26.1` },
  { id: 'charliermarsh.ruff', extensionPath: `${USER_EXT}/charliermarsh.ruff-2026.98.0-darwin-arm64` },
  { id: 'ms-python.vscode-python-envs', extensionPath: `${USER_EXT}/ms-python.vscode-python-envs-1.44.0-darwin-arm64` },
  { id: 'ms-python.pylint', extensionPath: `${USER_EXT}/ms-python.pylint-2026.8.0` },
  { id: 'anthropic.claude-code', extensionPath: `${USER_EXT}/anthropic.claude-code-2.1.330-darwin-arm64` },
  { id: 'vscode.markdown-language-features', extensionPath: `${BUILTIN_EXT}/markdown-language-features` },
];

const byKey = (groups: Group[]) =>
  Object.fromEntries(groups.map((g) => [g.key, [...g.pids].sort((a, b) => a - b)]));

test('attribute groups one window of real ps output by extension', () => {
  const groups = attribute(parsePs(fixture('ps.txt')), 1231, EXTS);
  assert.deepEqual(byKey(groups), {
    host: [1231],
    'ms-python.vscode-python-envs': [1403], // native binary, not a Code Helper
    'other:1638': [1638], // codex: its extension is not in EXTS
    'streetsidesoftware.code-spell-checker': [1639],
    'dbaeumer.vscode-eslint': [2122],
    'vscode.markdown-language-features': [2134], // built-in extension
    'ms-python.vscode-pylance': [2443],
    'charliermarsh.ruff': [2470],
    'anthropic.claude-code': [2669, 2703], // codegraph 2703 inherits from claude 2669
    [TS_EXTENSION]: [12028, 12029, 12033], // both tsservers + typingsInstaller child
    'kisstkondoros.vscode-codemetrics': [12031],
  });
  assert.equal(groups.find((g) => g.key === 'other:1638')!.name, 'codex');
  // Nothing from the other two windows (hosts 12892, 54059), e.g. their Pylance 39092 and 13541.
  assert.ok(!groups.some((g) => g.pids.includes(39092) || g.pids.includes(13541)));
});

test('attribute matches by extension path even when the program is not in it', () => {
  // Pylint runs as stellic-app_2/.venv/bin/python with the script from the extension.
  const groups = attribute(parsePs(fixture('ps.txt')), 12892, EXTS);
  assert.deepEqual(groups.find((g) => g.key === 'ms-python.pylint')!.pids, [70042]);
});

test('attribute: workspace tsserver, Other with a child, own ps excluded', () => {
  const ps = [
    '100     1 /Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --type=utility',
    '101   100 /Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --max-old-space-size=3072 /repo/node_modules/typescript/lib/tsserver.js --serverMode partialSemantic',
    '102   100 /usr/bin/git status',
    '103   102 /usr/bin/ssh git@github.com',
    '104   100 ps -axww -o pid=,ppid=,command=',
    '105   100 /Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --inspect /tmp/unknown/server.js',
    '200     1 /some/other/program',
  ].join('\n');
  const groups = attribute(parsePs(ps), 100, EXTS, [104]);
  assert.deepEqual(byKey(groups), {
    host: [100],
    [TS_EXTENSION]: [101],
    'other:102': [102, 103], // ssh joins its unmatched parent's row
    'other:105': [105],
  });
  assert.equal(groups.find((g) => g.key === 'other:102')!.name, 'git');
  assert.equal(groups.find((g) => g.key === 'other:105')!.name, 'server.js');
});

// --- growth ---

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 21, 13, 0); // 13:00
const at = (minutes: number) => T0 + minutes * MIN;
const mem = (entries: [number, number][]) => new Map(entries.map(([pid, mb]) => [pid, mb * MB]));
/** Readings every 2 minutes from `from` to `to` (inclusive), as the poller takes them. */
const poll = (g: GrowthTracker, from: number, to: number, entries: [number, number][]) => {
  for (let m = from; m <= to; m += 2) g.update(mem(entries), at(m));
};

test('growth: a leak shows after the settle period (HLD example 1)', () => {
  const g = new GrowthTracker();
  g.update(mem([[39092, 150]]), at(0)); // 13:00 first seen
  poll(g, 2, 8, [[39092, 1400]]); // indexing
  assert.equal(g.growth([39092], mem([[39092, 1400]])), undefined); // no baseline yet

  g.update(mem([[39092, 1536]]), at(10)); // 13:10 baseline 1.5 GB
  assert.equal(g.growth([39092], mem([[39092, 1536]])), undefined); // 0 growth

  const now = mem([[39092, 3174]]); // 16:10, 3.1 GB
  g.update(now, at(190));
  assert.deepEqual(g.growth([39092], now), { bytes: 1638 * MB, baseline: 1536 * MB, since: at(10) }); // +1.6 GB in 3 h
});

test('growth: a large but flat server shows nothing (HLD example 2)', () => {
  const g = new GrowthTracker();
  g.update(mem([[39092, 150]]), at(0));
  poll(g, 2, 8, [[39092, 1500]]);
  g.update(mem([[39092, 1536]]), at(10)); // baseline after indexing
  const now = mem([[39092, 1556]]); // +20 MB, under 50 MB
  g.update(now, at(190));
  assert.equal(g.growth([39092], now), undefined);
});

test('growth: time asleep does not count toward settling', () => {
  const g = new GrowthTracker();
  g.update(mem([[1, 150]]), at(0)); // 22:00, then the lid closes
  for (const h of [1, 2, 3, 4]) g.update(mem([[1, 160]]), at(h * 60)); // lid opened briefly each hour
  g.update(mem([[1, 160]]), at(600)); // 08:00
  const now = mem([[1, 1500]]); // indexing resumes
  g.update(now, at(605));
  assert.equal(g.growth([1], now), undefined); // 0 min observed: no false "+1.3 GB in 6 h"

  poll(g, 607, 613, [[1, 1500]]); // 8 min observed
  g.update(mem([[1, 1510]]), at(615)); // 10 min observed: baseline 1510
  const later = mem([[1, 1700]]);
  g.update(later, at(640));
  assert.deepEqual(g.growth([1], later), { bytes: 190 * MB, baseline: 1510 * MB, since: at(615) });
});

test('growth: a 151 s gap from hiding the panel mid-cycle still counts', () => {
  const g = new GrowthTracker();
  g.update(mem([[1, 100]]), at(0));
  poll(g, 2, 6, [[1, 100]]); // 6 min observed
  g.update(mem([[1, 100]]), at(6) + 151_000); // 8.5 min observed
  g.update(mem([[1, 100]]), at(6) + 271_000); // 10.5 min observed: baseline
  const now = mem([[1, 200]]);
  g.update(now, at(20));
  assert.equal(g.growth([1], now)?.since, at(6) + 271_000);
});

test('growth: setting the clock back does not undo settling', () => {
  const g = new GrowthTracker();
  g.update(mem([[1, 100]]), at(0));
  poll(g, 2, 8, [[1, 100]]); // 8 min observed
  g.update(mem([[1, 100]]), at(-52)); // clock set back 1 h: gap ignored
  g.update(mem([[1, 100]]), at(-50)); // 10 min observed: baseline 100
  const now = mem([[1, 200]]);
  g.update(now, at(-40));
  assert.deepEqual(g.growth([1], now), { bytes: 100 * MB, baseline: 100 * MB, since: at(-50) });
});

test('growth: a restart gives a new PID that starts over', () => {
  const g = new GrowthTracker();
  g.update(mem([[39092, 150]]), at(0));
  poll(g, 2, 8, [[39092, 1400]]);
  g.update(mem([[39092, 1536]]), at(10));
  g.update(mem([[39092, 3174]]), at(190));

  const after = mem([[50000, 3200]]); // Restart: old PID gone, new one already big
  g.update(after, at(191));
  assert.equal(g.growth([50000], after), undefined); // not settled yet
  assert.equal(g.growth([39092], after), undefined); // old PID forgotten

  poll(g, 193, 199, [[50000, 250]]);
  g.update(mem([[50000, 200]]), at(201)); // settled: baseline 200 MB
  const later = mem([[50000, 300]]);
  g.update(later, at(260));
  assert.deepEqual(g.growth([50000], later), { bytes: 100 * MB, baseline: 200 * MB, since: at(201) });
});

test('growth: a row with two PIDs sums them and uses the oldest baseline', () => {
  const g = new GrowthTracker();
  g.update(mem([[12028, 50]]), at(0));
  g.update(mem([[12028, 80]]), at(2));
  poll(g, 4, 8, [[12028, 100], [12029, 40]]); // 12029 first seen at 4
  g.update(mem([[12028, 100], [12029, 50]]), at(10)); // 12028 baseline 100
  g.update(mem([[12028, 110], [12029, 60]]), at(12));
  g.update(mem([[12028, 120], [12029, 300]]), at(14)); // 12029 baseline 300
  const now = mem([[12028, 200], [12029, 400]]);
  g.update(now, at(60));
  assert.deepEqual(g.growth([12028, 12029], now), { bytes: 200 * MB, baseline: 400 * MB, since: at(10) }); // 100 + 100, from 100 + 300
});

test('growth: a PID without a baseline does not count toward its row', () => {
  const g = new GrowthTracker();
  g.update(mem([[1, 100]]), at(0));
  poll(g, 2, 8, [[1, 100]]);
  g.update(mem([[1, 100], [2, 10]]), at(10)); // 1 baseline 100; 2 just seen
  const now = mem([[1, 160], [2, 900]]);
  g.update(now, at(12));
  assert.deepEqual(g.growth([1, 2], now), { bytes: 60 * MB, baseline: 100 * MB, since: at(10) });
});

// --- formatting ---

test('formatBytes uses GB from 1 GB up, MB below', () => {
  assert.equal(formatBytes(4221 * MB), '4.1 GB');
  assert.equal(formatBytes(1024 * MB), '1.0 GB');
  assert.equal(formatBytes(560 * MB), '560 MB');
  assert.equal(formatBytes(1023.7 * MB), '1.0 GB'); // not "1024 MB"
});

test('formatGrowth shows hours from 60 minutes up', () => {
  assert.equal(formatGrowth({ bytes: 1638 * MB, baseline: 1536 * MB, since: at(10) }, at(190)), '+1.6 GB in 3 h');
  assert.equal(formatGrowth({ bytes: 100 * MB, baseline: 0, since: at(10) }, at(55)), '+100 MB in 45 min');
  assert.equal(formatGrowth({ bytes: 100 * MB, baseline: 0, since: at(60) }, at(10)), '+100 MB in 0 min'); // clock set back
});
