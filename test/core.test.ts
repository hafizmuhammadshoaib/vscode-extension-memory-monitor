import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { attribute, parsePs, parseTop, TS_EXTENSION, type Group } from '../src/core';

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
