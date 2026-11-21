import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { attribute, formatGB, GrowthTracker, parsePs, parseTop, type Group, type Growth } from './core';

const VISIBLE_MS = 30_000;
const HIDDEN_MS = 120_000;
const EXEC_OPTIONS = { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 };

export interface Row extends Group {
  bytes: number;
  growth?: Growth;
}

/** Runs a command; `pid` is known at once so the snapshot can leave its own `ps` out. */
function run(file: string, args: string[]): { pid: number | undefined; output: Promise<string> } {
  let pid: number | undefined;
  const output = new Promise<string>((resolve, reject) => {
    pid = execFile(file, args, EXEC_OPTIONS, (err, stdout) => (err ? reject(err) : resolve(stdout))).pid;
  });
  return { pid, output };
}

async function takeSnapshot(tracker: GrowthTracker): Promise<Row[]> {
  const ps = run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,command=']);
  const exts = vscode.extensions.all.map((e) => ({ id: e.id, extensionPath: e.extensionPath }));
  const groups = attribute(parsePs(await ps.output), process.pid, exts, ps.pid ? [ps.pid] : []);

  const topText = await run('/usr/bin/top', ['-l', '1', '-stats', 'pid,mem']).output;
  const all = parseTop(topText);
  // Keep only this window's PIDs; a PID missing from top has exited.
  const bytes = new Map(groups.flatMap((g) => g.pids.filter((p) => all.has(p)).map((p) => [p, all.get(p)!] as const)));
  if (!bytes.has(process.pid)) throw new Error(`top output not understood:\n${topText.slice(0, 2000)}`);

  tracker.update(bytes, Date.now());
  return groups
    .map((g) => {
      const pids = g.pids.filter((p) => bytes.has(p));
      return { ...g, pids, bytes: pids.reduce((sum, p) => sum + bytes.get(p)!, 0), growth: tracker.growth(pids, bytes) };
    })
    .filter((row) => row.pids.length > 0)
    .sort((a, b) => b.bytes - a.bytes);
}

export function activate(context: vscode.ExtensionContext): void {
  // HLD section 3: macOS only; in a Remote-SSH window the host runs on Linux.
  if (process.platform !== 'darwin') return;

  const output = vscode.window.createOutputChannel('Memory Monitor');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);
  context.subscriptions.push(output, status);
  output.appendLine(`Activated in extension host ${process.pid}`);

  const tracker = new GrowthTracker();
  let rows: Row[] | undefined; // undefined after a failed snapshot
  let busy = false;
  let timer: NodeJS.Timeout | undefined;
  const panelVisible = false; // Step 7 sets this from the tree view

  const render = () => {
    if (!rows) {
      status.text = '$(pulse) —';
      status.tooltip = 'Memory Monitor: the last measurement failed. See Output → Memory Monitor.';
      status.backgroundColor = undefined;
    } else {
      const total = rows.reduce((sum, r) => sum + r.bytes, 0);
      const warnAboveGB = vscode.workspace.getConfiguration('memoryMonitor').get<number>('warnAboveGB', 3);
      status.text = `$(pulse) ${formatGB(total)}`;
      status.tooltip =
        "Extension processes of this window. Excludes the window's renderer, " +
        "so it is lower than Activity Monitor's total for VS Code.";
      status.backgroundColor =
        total > warnAboveGB * 1024 ** 3 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    }
    status.show();
  };

  const refresh = async () => {
    if (busy) return; // never two snapshots at once
    busy = true;
    try {
      rows = await takeSnapshot(tracker);
    } catch (err) {
      rows = undefined;
      output.appendLine(`${new Date().toISOString()} snapshot failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      busy = false;
    }
    render();
  };

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      await refresh();
      schedule();
    }, panelVisible ? VISIBLE_MS : HIDDEN_MS);
  };

  context.subscriptions.push(
    { dispose: () => clearTimeout(timer) },
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('memoryMonitor') && render()),
  );
  void refresh().then(schedule);
}
