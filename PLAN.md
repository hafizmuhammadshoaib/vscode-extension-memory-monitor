# Build Plan: VS Code Memory Monitor

Design: [`HLD.md`](HLD.md). Each step ends with a check. Claude stops after each step; the user runs the check and commits.

## Technology

| Part | Choice |
|---|---|
| Language | TypeScript, compiled with plain `tsc` to `out/` |
| Runtime | VS Code extension API (`engines.vscode: ^1.90`) and Node's `child_process.execFile` |
| Commands run | `ps -axww -o pid=,ppid=,command=` and `top -l 1 -stats pid,mem` |
| Tests | Node's built-in `node:test` and `node:assert`, run on compiled files |
| Packaging | `npx @vscode/vsce package` produces a `.vsix` |
| Runtime dependencies | None |
| Dev dependencies | `typescript`, `@types/vscode`, `@types/node` |

Build and test with Node 26.13.1 LTS, pinned in `.nvmrc` (run `nvm use` in this folder). This Node is only for building and testing: the extension itself runs on the Node bundled inside VS Code. `@types/node` stays at 18 so the code uses no Node API newer than VS Code 1.90 ships.

## Folder structure

```
vscode-ext-mem-monitor/
├── HLD.md
├── HANDOFF.md
├── PLAN.md
├── package.json          manifest: activation, view, commands, menus, setting, scripts
├── tsconfig.json
├── .nvmrc                Node 26.13.1 LTS for building and testing
├── .gitignore            node_modules/, out/, *.vsix
├── .vscodeignore         keeps src/, test/ and fixtures out of the .vsix
├── .vscode/
│   └── launch.json       F5 opens an Extension Development Host
├── src/
│   ├── core.ts           parsePs, parseTop, attribute, growth (no vscode import)
│   └── extension.ts      activate, polling, tree view, status bar, restart/kill
└── test/
    ├── core.test.ts
    └── fixtures/
        ├── ps.txt        real ps -axww output from this machine
        └── top.txt       real top output from this machine
```

npm scripts: `compile` (`tsc`), `test` (`tsc && node --test out/test/*.test.js`), `package` (`npx @vscode/vsce package`).

## Steps

### Step 1: Project skeleton

**What:** the empty extension, so pressing F5 starts it.

- **In scope:** `package.json`, `tsconfig.json`, `.gitignore`, `.vscodeignore`, `.vscode/launch.json`, and an `extension.ts` with an `activate` that does nothing except check for macOS.
- **Out of scope:** any real logic, the panel, the status bar, and `git init` (the user does that).
- **Check:** `npm install && npm run compile`, then press F5. The extension loads with no errors.

### Step 2: Capture real output

**What:** save real `ps` and `top` output from this machine to use as test data.

- **In scope:** `test/fixtures/ps.txt` and `top.txt`. Also checking how `top` prints a dead PID and values in `G`, and how long an unfiltered `top` takes.
- **Out of scope:** any code. These commands only read; nothing is killed.
- **Check:** the user looks at both files.

### Step 3: Parsers

**What:** turn the `ps` and `top` text into data.

- **In scope:** `parsePs` (PID, parent PID, command line), `parseTop` (PID to bytes, including `K`/`M`/`G` and `+`/`-`), and their tests.
- **Out of scope:** attribution, growth, and running the commands.
- **Check:** `npm test`

### Step 4: Attribution

**What:** decide which extension owns each process.

- **In scope:** `attribute`. It finds the host's descendants, leaves out our own `ps`, and applies the tsserver rule, the `extensionPath` match, inheritance from parents, and "Other". Tests included.
- **Out of scope:** memory figures and the VS Code UI. Tests pass in a fake extension list.
- **Check:** `npm test`

### Step 5: Growth

**What:** tell a leaking server from a large one.

- **In scope:** `growth`. It handles the 10-minute settle period, the 50 MB threshold, a restart resetting the baseline, and rows with several PIDs. Tests included.
- **Out of scope:** the UI.
- **Check:** `npm test`

### Step 6: Polling and status bar

**What:** live numbers in the status bar.

- **In scope:**
  - running `ps` and `top` with a timeout, every 30 s or 120 s, never two runs at once
  - the status bar total, its warning color, its tooltip, and `—` on failure
  - the output channel and the `warnAboveGB` setting
- **Out of scope:** the panel and the restart or kill actions.
- **Check:** press F5 and compare the status bar total with Activity Monitor.

### Step 7: Panel

**What:** the sidebar list of processes.

- **In scope:** the tree view rows (name, memory, growth), tooltips with PIDs and command lines, the list of extensions sharing the host, and a refresh button.
- **Out of scope:** the restart and kill buttons.
- **Check:** press F5 and compare Pylance's figure with Activity Monitor (within 5 %).

### Step 8: Restart and kill

**What:** the action buttons.

- **In scope:**
  - the restart map, with each command ID confirmed on this machine
  - restart host with a confirmation
  - kill with a fresh snapshot and a confirmation that lists the command lines
  - a new snapshot 5 s after any action
- **Out of scope:** automatic restarts.
- **Check:** press F5. The user presses **Restart** on Pylance and sees the figure drop and the PID change. Claude never presses it.

### Step 9: Clean-up and packaging

**What:** review the code, then build the `.vsix`.

- **In scope:** running `/simplify` and `/code-review`, and the `package` script.
- **Out of scope:** publishing to the Marketplace.
- **Check:** `npm run package`, then install the `.vsix` in normal VS Code.
