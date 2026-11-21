import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePs, parseTop } from '../src/core';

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
