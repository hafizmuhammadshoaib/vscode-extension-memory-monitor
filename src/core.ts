// Pure logic: no `vscode` import, so it runs under `node --test`.

export interface Proc {
  pid: number;
  ppid: number;
  command: string;
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/;

/** Parses `ps -axww -o pid=,ppid=,command=`. Lines that do not match are skipped. */
export function parsePs(text: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of text.split('\n')) {
    const m = PS_LINE.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return procs;
}

/** The slice of `vscode.Extension` that attribution needs. */
export interface Ext {
  id: string;
  extensionPath: string;
}

export interface Group {
  /** 'host', an extension id, or 'other:<pid>' for an unmatched direct child of the host. */
  key: string;
  /** Executable name; set only for 'other' groups. */
  name?: string;
  pids: number[];
}

export const TS_EXTENSION = 'vscode.typescript-language-features';

/**
 * Groups the host and its descendants by owning extension (HLD section 6).
 * `excludePids` drops processes the monitor spawned itself, such as its own `ps`.
 */
export function attribute(procs: Proc[], hostPid: number, exts: Ext[], excludePids: number[] = []): Group[] {
  const children = new Map<number, Proc[]>();
  for (const p of procs) {
    const list = children.get(p.ppid);
    if (list) list.push(p);
    else children.set(p.ppid, [p]);
  }

  const groups = new Map<string, Group>([['host', { key: 'host', pids: [hostPid] }]]);
  const ownerOf = new Map<number, string>([[hostPid, 'host']]);

  // Breadth-first, so a parent's owner is known before its children are visited.
  const queue = [hostPid];
  for (const parent of queue) {
    for (const p of children.get(parent) ?? []) {
      if (excludePids.includes(p.pid)) continue;
      let key = matchExtension(p.command, exts);
      let name: string | undefined;
      if (!key && parent === hostPid) {
        key = `other:${p.pid}`;
        name = exeName(p.command);
      }
      key ??= ownerOf.get(parent)!; // inherit from the nearest matched ancestor

      ownerOf.set(p.pid, key);
      const group = groups.get(key);
      if (group) group.pids.push(p.pid);
      else groups.set(key, { key, name, pids: [p.pid] });
      queue.push(p.pid);
    }
  }
  return [...groups.values()];
}

function matchExtension(command: string, exts: Ext[]): string | undefined {
  // Built-in tsserver and a workspace one ("Use Workspace Version") alike.
  if (command.includes('/typescript/lib/tsserver.js')) return TS_EXTENSION;
  // Earliest path in the command line wins: that is the program being run, not an argument.
  let best: string | undefined;
  let at = Infinity;
  for (const e of exts) {
    const i = command.indexOf(e.extensionPath + '/');
    if (i >= 0 && i < at) {
      best = e.id;
      at = i;
    }
  }
  return best;
}

/** "…/MacOS/Code Helper (Plugin) --flag /x/server.js" → "server.js"; "/usr/bin/git status" → "git". */
// ponytail: splits on spaces, so a path with a space ("/Applications/Visual Studio Code.app/…") names it "Visual".
// Only Other rows use this, and the tooltip shows the full command; parse quoting-free paths properly if it matters.
function exeName(command: string): string {
  const rest = command.replace(/^.*Code Helper \(Plugin\)\s*/, '');
  const token = rest.split(/\s+/).find((t) => !t.startsWith('-')) ?? rest;
  return token.slice(token.lastIndexOf('/') + 1);
}

const UNIT = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };
// `man top`: the PID may end in an architecture marker, `*` meaning non-native (Rosetta).
const TOP_ROW = /^(\d+)[*+-]?\s+(\d+(?:\.\d+)?)([BKMG])[+-]?\s*$/;

/**
 * Parses `top -l 1 -stats pid,mem` into PID → bytes. Header lines are skipped.
 * A PID missing from the result has exited; callers must not treat it as 0.
 */
export function parseTop(text: string): Map<number, number> {
  const bytes = new Map<number, number>();
  for (const line of text.split('\n')) {
    const m = TOP_ROW.exec(line);
    if (m) bytes.set(Number(m[1]), Math.round(Number(m[2]) * UNIT[m[3] as keyof typeof UNIT]));
  }
  return bytes;
}

export const SETTLE_MS = 10 * 60_000;
export const MIN_GROWTH_BYTES = 50 * 1024 ** 2;
/** Longest gap between readings that counts toward settling: the 120 s hidden interval, plus up to 30 s
 * when the panel is hidden mid-cycle, plus slack for `ps` and `top`.
 * A longer gap means the Mac slept (or timers stalled), so it counts as 0. */
export const MAX_GAP_MS = 180_000;

export interface Growth {
  bytes: number;
  /** Sum of the baselines growth is measured from, shown in the tooltip so a bad one is visible. */
  baseline: number;
  /** When the oldest baseline in the row was taken (ms since epoch). */
  since: number;
}

/**
 * Remembers, per PID, how long it has been observed and its baseline: the first measurement
 * after SETTLE_MS of observation, so start-up indexing never counts as growth (HLD section 7).
 * Gaps longer than MAX_GAP_MS (the Mac asleep) or negative (clock set back) count as 0.
 * In memory only; a restarted server has a new PID and so starts over.
 */
export class GrowthTracker {
  private pids = new Map<number, { lastSeen: number; observed: number; baseline?: { bytes: number; at: number } }>();

  /** Records one snapshot (PID → bytes) and forgets PIDs that are gone. */
  update(bytes: Map<number, number>, now: number): void {
    for (const pid of this.pids.keys()) if (!bytes.has(pid)) this.pids.delete(pid);
    for (const [pid, b] of bytes) {
      const entry = this.pids.get(pid);
      if (!entry) {
        this.pids.set(pid, { lastSeen: now, observed: 0 });
        continue;
      }
      const gap = now - entry.lastSeen;
      if (gap >= 0 && gap <= MAX_GAP_MS) entry.observed += gap;
      entry.lastSeen = now;
      if (!entry.baseline && entry.observed >= SETTLE_MS) entry.baseline = { bytes: b, at: now };
    }
  }

  /** A row's growth over its PIDs that have a baseline; undefined when there is nothing worth showing. */
  growth(pids: number[], bytes: Map<number, number>): Growth | undefined {
    let total = 0;
    let from = 0;
    let since = Infinity;
    for (const pid of pids) {
      const baseline = this.pids.get(pid)?.baseline;
      const current = bytes.get(pid);
      if (!baseline || current === undefined) continue;
      total += current - baseline.bytes;
      from += baseline.bytes;
      since = Math.min(since, baseline.at);
    }
    return since !== Infinity && total >= MIN_GROWTH_BYTES ? { bytes: total, baseline: from, since } : undefined;
  }
}

/** 4221 MiB → "4.1 GB", 560 MiB → "560 MB". Binary units, as Activity Monitor uses. */
export function formatBytes(bytes: number): string {
  const mb = Math.round(bytes / 1024 ** 2);
  return mb >= 1024 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${mb} MB`;
}

/** → "+1.6 GB in 3 h" or "+100 MB in 45 min". */
export function formatGrowth(growth: Growth, now: number): string {
  const minutes = Math.max(0, Math.round((now - growth.since) / 60_000)); // clock set back: not negative
  return `+${formatBytes(growth.bytes)} in ${minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`}`;
}
