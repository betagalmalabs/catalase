// Catalase — the backend's process tree, read from /proc (Linux only).
//
// The Linux ai-backend is a PyInstaller --onefile binary: the process the app
// starts is only a launcher, and the real Python server runs as its child. So
//   * killing just the launcher leaves the server running (an orphan that keeps
//     port 7432 and the user's CPU), and
//   * the launcher's own CPU time says nothing about whether the server is busy.
// Both need the launcher plus everything below it.
//
// Pure functions over injected readers, so they can be tested without a /proc.
const fs = require('node:fs');

// "<pid> (<name>) <state> <ppid> ... <utime> <stime> ..." -- the name may itself
// contain spaces and parentheses, so fields are counted from the LAST ")".
function parseStat(text) {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const rest = text.slice(close + 2).split(' ');
  // rest[0] is field 3 (state), so field N is rest[N - 3]: ppid = 4, utime = 14, stime = 15.
  const ppid = Number(rest[1]);
  const ticks = Number(rest[11]) + Number(rest[12]);
  if (![pid, ppid, ticks].every(Number.isFinite)) return null;
  return { pid, ppid, ticks };
}

// pid -> { ppid, ticks } for every readable process.
function snapshot({ readdir = (d) => fs.readdirSync(d), readFile = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  const table = new Map();
  let entries;
  try { entries = readdir('/proc'); } catch { return table; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const parsed = parseStat(readFile(`/proc/${name}/stat`));
      if (parsed) table.set(parsed.pid, { ppid: parsed.ppid, ticks: parsed.ticks });
    } catch { /* exited while we looked, or not ours to read */ }
  }
  return table;
}

// Every process below `pid`, nearest first.
function descendantsOf(pid, table) {
  const children = new Map();
  for (const [child, info] of table) {
    if (!children.has(info.ppid)) children.set(info.ppid, []);
    children.get(info.ppid).push(child);
  }
  const out = [];
  const queue = [pid];
  const seen = new Set([pid]);
  while (queue.length) {
    for (const child of children.get(queue.shift()) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}

// CPU time (clock ticks) used so far by `pid` and everything below it, or null
// when `pid` is gone.
function treeTicks(pid, table) {
  const self = table.get(pid);
  if (!self) return null;
  let total = self.ticks;
  for (const child of descendantsOf(pid, table)) total += table.get(child).ticks;
  return total;
}

// Answers "did the process tree use CPU since the last call?". The first call
// (and any call after the pid changes) has nothing to compare with and says no.
// Linux reports CPU time in 1/100 s ticks (USER_HZ is fixed at 100 there).
function createCpuSampler({ getPid, take = snapshot, ticksPerSecond = 100, minSeconds = 0.25 } = {}) {
  let last = null; // { pid, ticks }
  return async function isWorking() {
    const pid = getPid();
    if (!pid) { last = null; return false; }
    const ticks = treeTicks(pid, take());
    if (ticks === null) { last = null; return false; }
    const previous = last;
    last = { pid, ticks };
    if (!previous || previous.pid !== pid) return false;
    return (ticks - previous.ticks) / ticksPerSecond >= minSeconds;
  };
}

module.exports = { parseStat, snapshot, descendantsOf, treeTicks, createCpuSampler };
