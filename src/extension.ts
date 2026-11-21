import * as vscode from 'vscode';

export function activate(context: vscode.ExtensionContext): void {
  // HLD section 3: macOS only; in a Remote-SSH window the host runs on Linux.
  if (process.platform !== 'darwin') return;

  const output = vscode.window.createOutputChannel('Memory Monitor');
  context.subscriptions.push(output);
  output.appendLine(`Activated in extension host ${process.pid}`);
}
