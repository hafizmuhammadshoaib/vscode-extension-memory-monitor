import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import {
  attribute,
  formatBytes,
  formatGrowth,
  GrowthTracker,
  parsePs,
  parseTop,
  TS_EXTENSION,
  type Growth,
} from './core';

const VISIBLE_MS = 30_000;
const HIDDEN_MS = 120_000;
const EXEC_OPTIONS = { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 };
const VIEW_ID = 'memoryMonitor.processes';

// HLD section 8. Each is checked with getCommands before Restart is offered; otherwise the row offers Kill.
// Pylance's command is registered by ms-python.python, which is fine: only the command id matters.
const RESTART: Record<string, string> = {
  'ms-python.vscode-pylance': 'python.analysis.restartLanguageServer',
  [TS_EXTENSION]: 'typescript.restartTsServer',
  'dbaeumer.vscode-eslint': 'eslint.restart',
};

export interface Row {
  key: string;
  label: string;
  procs: { pid: number; bytes: number; command: string }[];
  bytes: number;
  growth?: Growth;
  /** Which inline button the row gets (matches `viewItem` in package.json). */
  action: 'restart' | 'restartHost' | 'kill';
}

/** Runs a command; `pid` is known at once so the snapshot can leave its own `ps` out. */
function run(file: string, args: string[]): { pid: number | undefined; output: Promise<string> } {
  let pid: number | undefined;
  const output = new Promise<string>((resolve, reject) => {
    pid = execFile(file, args, EXEC_OPTIONS, (err, stdout) => (err ? reject(err) : resolve(stdout))).pid;
  });
  return { pid, output };
}

function label(key: string, otherName?: string): string {
  if (key === 'host') return 'Extension host';
  if (key === TS_EXTENSION) return 'TypeScript server';
  if (otherName !== undefined) return `Other: ${otherName}`;
  const displayName = vscode.extensions.getExtension(key)?.packageJSON.displayName;
  // Built-in extensions have an untranslated "%displayName%" here.
  return typeof displayName === 'string' && !displayName.startsWith('%') ? displayName : key;
}

async function takeSnapshot(tracker: GrowthTracker): Promise<Row[]> {
  const ps = run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,command=']);
  const procs = parsePs(await ps.output);
  const commandOf = new Map(procs.map((p) => [p.pid, p.command]));
  const exts = vscode.extensions.all.map((e) => ({ id: e.id, extensionPath: e.extensionPath }));
  const groups = attribute(procs, process.pid, exts, ps.pid ? [ps.pid] : []);

  const topText = await run('/usr/bin/top', ['-l', '1', '-stats', 'pid,mem']).output;
  const all = parseTop(topText);
  // Keep only this window's PIDs; a PID missing from top has exited.
  const bytes = new Map(groups.flatMap((g) => g.pids.filter((p) => all.has(p)).map((p) => [p, all.get(p)!] as const)));
  if (!bytes.has(process.pid)) throw new Error(`top output not understood:\n${topText.slice(0, 2000)}`);

  tracker.update(bytes, Date.now());
  const commands = new Set(await vscode.commands.getCommands(true));
  return groups
    .map((g): Row => {
      const live = g.pids
        .filter((pid) => bytes.has(pid))
        .map((pid) => ({ pid, bytes: bytes.get(pid)!, command: commandOf.get(pid) ?? '' }));
      return {
        key: g.key,
        label: label(g.key, g.name),
        procs: live,
        bytes: live.reduce((sum, p) => sum + p.bytes, 0),
        growth: tracker.growth(live.map((p) => p.pid), bytes),
        action: g.key === 'host' ? 'restartHost' : commands.has(RESTART[g.key] ?? '') ? 'restart' : 'kill',
      };
    })
    .filter((row) => row.procs.length > 0)
    .sort((a, b) => b.bytes - a.bytes);
}

function treeItem(row: Row): vscode.TreeItem {
  const count = row.procs.length > 1 ? ` (${row.procs.length})` : '';
  const item = new vscode.TreeItem(row.label + count);
  item.contextValue = row.action;
  item.description = formatBytes(row.bytes) + (row.growth ? ` · ${formatGrowth(row.growth, Date.now())}` : '');

  const lines = [row.label];
  if (row.growth) {
    const since = new Date(row.growth.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    lines.push(
      `Grew ${formatBytes(row.growth.bytes)} since ${since} (from ${formatBytes(row.growth.baseline)}), ` +
        'its first measurement after start-up.',
    );
  }
  for (const p of row.procs) lines.push('', `PID ${p.pid} · ${formatBytes(p.bytes)}`, p.command.slice(0, 300));
  if (row.key === 'host') {
    const shared = vscode.extensions.all
      .filter((e) => e.isActive && !e.id.startsWith('vscode.'))
      .map((e) => label(e.id))
      .sort((a, b) => a.localeCompare(b));
    lines.push('', `Shared by: ${shared.join(', ')}`);
  }
  item.tooltip = lines.join('\n');
  return item;
}

export function activate(context: vscode.ExtensionContext): void {
  // HLD section 3: macOS only; in a Remote-SSH window the host runs on Linux.
  if (process.platform !== 'darwin') return;
  void vscode.commands.executeCommand('setContext', 'memoryMonitor.active', true); // shows the view (package.json)

  const output = vscode.window.createOutputChannel('Memory Monitor');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);
  status.command = `${VIEW_ID}.focus`;
  const changed = new vscode.EventEmitter<void>();
  const tracker = new GrowthTracker();
  let rows: Row[] | undefined; // undefined after a failed snapshot
  let busy = false;
  let timer: NodeJS.Timeout | undefined;

  // All snapshots run one after another, so none sees another's `ps` or `top` as an Other row.
  let queue: Promise<unknown> = Promise.resolve();
  const snapshot = (): Promise<Row[]> => {
    const next = queue.then(() => takeSnapshot(tracker));
    queue = next.catch(() => undefined);
    return next;
  };

  const view = vscode.window.createTreeView<Row>(VIEW_ID, {
    treeDataProvider: {
      onDidChangeTreeData: changed.event,
      getChildren: (row) => (row ? [] : rows ?? []),
      getTreeItem: treeItem,
    },
  });
  view.description = vscode.workspace.name;
  context.subscriptions.push(output, status, changed, view);
  output.appendLine(`Activated in extension host ${process.pid}`);

  const render = () => {
    changed.fire();
    if (!rows) {
      status.text = '$(pulse) —';
      status.tooltip = 'Memory Monitor: the last measurement failed. See Output → Memory Monitor.';
      status.backgroundColor = undefined;
      view.message = 'The last measurement failed. See Output → Memory Monitor.';
    } else {
      const total = rows.reduce((sum, r) => sum + r.bytes, 0);
      const warnAboveGB = vscode.workspace.getConfiguration('memoryMonitor').get<number>('warnAboveGB', 3);
      status.text = `$(pulse) ${formatBytes(total)}`;
      status.tooltip =
        "Extension processes of this window. Excludes the window's renderer, " +
        "so it is lower than Activity Monitor's total for VS Code.";
      status.backgroundColor =
        total > warnAboveGB * 1024 ** 3 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
      view.message = undefined;
    }
    status.show();
  };

  const refresh = async () => {
    if (busy) return; // never two snapshots at once
    busy = true;
    try {
      rows = await snapshot();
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
    }, view.visible ? VISIBLE_MS : HIDDEN_MS);
  };

  // After an action, measure again so the user sees the memory drop.
  const refreshSoon = () => setTimeout(() => void refresh(), 5_000);

  const restart = async (row: Row) => {
    await vscode.commands.executeCommand(RESTART[row.key]);
    refreshSoon();
  };

  const restartHost = async () => {
    const ok = await vscode.window.showWarningMessage(
      'Restart the extension host?',
      { modal: true, detail: 'Every extension in this window restarts, including GitLens, Copilot and Claude Code.' },
      'Restart',
    );
    if (ok) await vscode.commands.executeCommand('workbench.action.restartExtensionHost');
  };

  // Kill acts on fresh data, never on a snapshot up to 120 s old (HLD section 8).
  const kill = async (clicked: Row) => {
    const fresh = (await snapshot()).find((r) => r.key === clicked.key);
    if (!fresh) return void vscode.window.showInformationMessage(`${clicked.label} is no longer running.`);
    const ok = await vscode.window.showWarningMessage(
      `Kill ${fresh.label}?`,
      {
        modal: true,
        detail:
          'Its extension may not start it again until you reload the window.\n\n' +
          fresh.procs.map((p) => `PID ${p.pid}: ${p.command.slice(0, 200)}`).join('\n\n'),
      },
      'Kill',
    );
    if (!ok) return;
    // The dialog may have stayed open a while: kill only PIDs still in this row now.
    const confirmed = new Set(fresh.procs.map((p) => p.pid));
    const now = (await snapshot()).find((r) => r.key === clicked.key);
    for (const p of now?.procs ?? []) {
      if (!confirmed.has(p.pid)) continue;
      try {
        process.kill(p.pid, 'SIGTERM');
        output.appendLine(`${new Date().toISOString()} killed PID ${p.pid} (${fresh.label})`);
      } catch (err) {
        output.appendLine(`Could not kill PID ${p.pid}: ${err instanceof Error ? err.message : err}`); // already gone
      }
    }
    refreshSoon();
  };

  context.subscriptions.push(
    { dispose: () => clearTimeout(timer) },
    vscode.commands.registerCommand('memoryMonitor.refresh', refresh),
    vscode.commands.registerCommand('memoryMonitor.restart', restart),
    vscode.commands.registerCommand('memoryMonitor.restartHost', restartHost),
    vscode.commands.registerCommand('memoryMonitor.kill', kill),
    view.onDidChangeVisibility(() => {
      if (view.visible) void refresh();
      schedule(); // switch between the 30 s and 120 s interval
    }),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('memoryMonitor') && render()),
  );
  void refresh().then(schedule);
}
