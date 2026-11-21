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

const UNIT = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };
const TOP_ROW = /^(\d+)\s+(\d+(?:\.\d+)?)([BKMG])[+-]?\s*$/;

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
