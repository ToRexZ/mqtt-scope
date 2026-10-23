// Release gate for the AppImage self-update: updates a real packaged AppImage
// of this version to a fake next patch release, end to end, and checks it comes
// back as the new version under the new file name with its settings intact.
// Two passes, each in a fresh folder: Restart to update (connected to a broker,
// so through the inline confirm, then the Installing dialog), and install on
// quit.
// The app's menu entry and icons (main/desktopIntegration.js) go to the pass
// folder too (XDG_DATA_HOME): this version must add them, and in both passes
// the entry must point at the new file once the update is installed.
//
// On a machine with MQTT Scope installed (the Arch package's
// /usr/share/applications/mqtt-scope.desktop), the relaunched version would
// see that launcher (AppRun always adds /usr/share to XDG_DATA_DIRS) and, by
// design, make way for it. So the gate then runs itself in a user and mount
// namespace (unshare, as the same user) where an empty file hides it.
//
// The app's update traffic only goes to a feed on 127.0.0.1 (through
// MQTTSCOPE_UPDATE_URL), which logs every request with its headers; a request
// that carries an install ID (x-user-staging-id other than the nil UUID) fails
// the pass. The builds use electron-builder's caches (a machine's first build
// downloads Electron).
// By default no FUSE is needed (APPIMAGE_EXTRACT_AND_RUN=1): Playwright starts
// the unpacked 0.3.0 binary, and each AppImage unpacks itself in the pass folder.
// Linux x64 in a desktop session: electron-updater starts the new version
// itself, without Playwright's headless switch (its windows stay hidden).
//
// --fuse runs the AppImages as a double-click does. Playwright starts the
// 0.3.0 AppImage file; its runtime mounts it (FUSE, through libfuse.so.2: the
// fuse2 package) at /tmp/.mount_* (the app gets no TMPDIR) and runs the app
// from there, and Restart starts the new file, which mounts again. The
// relaunched version is found through its AppImage runtime (the process
// started from the new file in app/, which serves the mount: fuse_connection
// in the fdinfo of its /dev/fuse) and the app main process running from that
// mount. Each pass prints a timeline: runtimes, mounts, app main processes,
// the single-instance lock (Chromium's data/SingletonLock names its owner),
// main.log's start and install lines, and 0.3.0's exit. Every process and
// mount the run started ends with it, on success or failure (fusermount -u
// for a mount whose runtime was killed; only mounts this run's runtimes
// served). Without libfuse.so.2 it fails with "fuse2 missing". With an
// installed MQTT Scope it uses one namespace as the user that keeps its
// capabilities (unshare --keep-caps): fusermount, set-user-ID root, has no
// privileges in a user namespace, so libfuse mounts with the namespace's
// own instead, and the app's processes hold them (in that namespace only).
//
//   node scripts/update-dry-run.mjs [--fuse] [--keep]
//
// Prints PASS restart-to-update and PASS install-on-quit, or FAIL with the
// reason and exits non-zero. --keep leaves the scratch folder (under $TMPDIR).

import { _electron as electron } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { profile } from '../test/helpers/app.mjs';
import { startBroker, sleep, until } from '../test/helpers/broker.mjs';

const { desktopEntry, providesApp, isOurs } = createRequire(import.meta.url)('../main/desktopIntegration.js');
const FUSE = process.argv.includes('--fuse');

// Desktop entries of an installed MQTT Scope (the Arch package's) in the data
// dirs AppRun always appends to XDG_DATA_DIRS.
function installedLaunchers() {
  const found = [];
  for (const dir of ['/usr/share/gnome', '/usr/local/share', '/usr/share']) {
    const apps = path.join(dir, 'applications');
    let names = [];
    try {
      names = readdirSync(apps).filter((n) => n.endsWith('.desktop'));
    } catch {}
    for (const name of names) {
      let text = '';
      try {
        text = readFileSync(path.join(apps, name), 'utf8');
      } catch {}
      if (providesApp(text) && !isOurs(text)) found.push(path.join(apps, name));
    }
  }
  return found;
}

// Runs the gate again with the installed launchers hidden, and exits with its
// code; returns the hidden files in that run ([] when nothing needs hiding).
// Step 1: unshare makes this user root in a new user and mount namespace,
// where `mount --bind /dev/null` hides each file. Step 2: a nested user
// namespace maps the user back to itself, so the app does not run as root.
// With --fuse, step 1 maps the user to itself and keeps the namespace's
// capabilities (--keep-caps) for `mount` and for the AppImage runtime, which
// cannot mount through fusermount in a user namespace; it then goes on as
// the gate: there is no step 2.
// MQTTSCOPE_GATE_MASK carries the step (the app never gets MQTTSCOPE_ variables).
async function hideInstalledLaunchers() {
  const stage = process.env.MQTTSCOPE_GATE_MASK ? JSON.parse(process.env.MQTTSCOPE_GATE_MASK) : null;
  if (stage?.step === 'hidden') return stage.files;
  const files = stage ? stage.files : installedLaunchers();
  if (!files.length) return [];
  const self = [...process.execArgv, process.argv[1], ...process.argv.slice(2)];
  let args;
  let next;
  if (!stage) {
    const user = FUSE ? ['--map-current-user', '--keep-caps'] : ['--map-root-user'];
    args = ['--user', ...user, '--mount', process.execPath, ...self];
    next = { step: 'mount', files, uid: process.getuid(), gid: process.getgid() };
  } else {
    try {
      for (const file of files) execFileSync('mount', ['--bind', '/dev/null', file], { stdio: 'pipe' });
    } catch (err) {
      console.log(`FAIL: could not hide ${files.join(', ')} (an installed MQTT Scope) from the app: ${String(err.stderr || err.message).trim()}`);
      process.exit(1);
    }
    if (FUSE) return files;
    args = ['--user', `--map-user=${stage.uid}`, `--map-group=${stage.gid}`, process.execPath, ...self];
    next = { step: 'hidden', files };
  }
  const child = spawn('unshare', args, { stdio: 'inherit', env: { ...process.env, MQTTSCOPE_GATE_MASK: JSON.stringify(next) } });
  // Ctrl+C and a closed terminal reach the whole process group, the gate
  // included; a SIGTERM to this process is passed on.
  process.on('SIGINT', () => {});
  process.on('SIGHUP', () => {});
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  const code = await new Promise((resolve) => {
    child.on('error', (err) => {
      console.log(`FAIL: could not hide ${files.join(', ')} (an installed MQTT Scope) from the app: unshare: ${err.message}`);
      resolve(1);
    });
    child.on('exit', (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
  });
  process.exit(code);
}

const hidden = await hideInstalledLaunchers();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FROM = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const TO = FROM.replace(/\d+$/, (patch) => String(Number(patch) + 1)); // the fake next release
const appImage = (version) => `MQTT-Scope-${version}-linux-x86_64.AppImage`;
const KEEP = process.argv.includes('--keep');

// Every wait has a limit: a hung step fails the gate rather than hanging it.
const BUILD_MS = 15 * 60_000;
const STEP_MS = 60_000; // launching, connecting, the notice, a click
const DOWNLOAD_MS = 3 * 60_000;
const RELAUNCH_MS = 60_000; // from Restart to `start <TO>` in main.log
const QUIT_MS = 2 * 60_000; // quitting, which may unpack the new AppImage to install it
const TOTAL_MS = 45 * 60_000;

// Settings that differ from the defaults; the update must keep them.
const SETTINGS = { historyLimit: 250, autoExpand: false, checkForUpdates: true };
const CONFIRM = 'Restarting disconnects 1 broker.';
const NIL_UUID = '00000000-0000-0000-0000-000000000000'; // the x-user-staging-id the app sends
const startLine = new RegExp(` INFO start ${TO.replaceAll('.', '\\.')} `);

// Short names: Chromium's singleton socket goes in $TMPDIR/scoped_dir<6>/, and
// a Unix socket path must fit in 107 characters (checked before the builds).
// With --fuse its real path: the runtime sets APPIMAGE to its file's.
const scratch = FUSE ? realpathSync(mkdtempSync(path.join(tmpdir(), 'mqttscope-'))) : mkdtempSync(path.join(tmpdir(), 'mqttscope-'));
const PASSES = [
  { name: 'restart-to-update', folder: 'restart', finish: (ctx) => restartToUpdate(ctx) },
  { name: 'install-on-quit', folder: 'quit', finish: (ctx) => installOnQuit(ctx) },
];
const MAX_SOCKET_PATH = 107;
const longestTmp = Math.max(...PASSES.map((p) => path.join(scratch, p.folder, 'tmp/scoped_dirXXXXXX/SingletonSocket').length));
const feedDir = path.join(scratch, 'feed');
const groups = new Set(); // process groups of running commands (see run)
const fuseMounts = new Map(); // --fuse: mount point -> { dir (the pass folder), file }, every mount this run's runtimes served
let feedSha512 = null;
let stepClock = Date.now();

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const step = (text) => console.log(`  [${secs(Date.now() - stepClock)}] ${text}`);
const readText = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
const tail = (file, n) => readText(file).trimEnd().split('\n').slice(-n).join('\n');
const indent = (text) => text.replace(/^/gm, '    ');

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${secs(ms)}: ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Polls `fn` until it returns true or `ms` pass; returns whether it did.
async function settle(fn, ms) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) return false;
    await sleep(100);
  }
  return true;
}

function killGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {}
}

// Runs a command with its output in `log`, as its own process group so that a
// timeout (or an abort) ends everything it started.
function run(cmd, args, { log, cwd = root, env = process.env, timeout = BUILD_MS }) {
  return new Promise((resolve, reject) => {
    const out = openSync(log, 'w');
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', out, out], detached: true });
    closeSync(out);
    if (child.pid) groups.add(child.pid);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeout);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Could not run ${cmd}: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      groups.delete(child.pid);
      if (code === 0) return resolve();
      const why = timedOut ? `timed out after ${secs(timeout)}` : signal ? `was killed (${signal})` : `exited with ${code}`;
      reject(new Error(`${cmd} ${args.join(' ')} ${why}. End of its output:\n${indent(tail(log, 30))}`));
    });
  });
}

// 'bytes=0-99, 200-' -> [[0, 99], [200, size - 1]]; null for no header or one
// this server does not understand (it then sends the whole file, as HTTP allows).
function parseRanges(header, size) {
  const m = /^bytes=(.+)$/.exec(header || '');
  if (!m) return null;
  const ranges = m[1].split(',').map((part) => {
    const r = /^\s*(\d+)-(\d*)\s*$/.exec(part);
    if (!r) return null;
    const start = Number(r[1]);
    const end = r[2] ? Math.min(Number(r[2]), size - 1) : size - 1;
    return start <= end ? [start, end] : null;
  });
  return ranges.every(Boolean) ? ranges : null;
}

// The update feed: serves the files in `dir` by name on 127.0.0.1, with byte
// ranges (electron-updater downloads only the changed blocks of an AppImage,
// many ranges per request), and records every request with its headers.
async function startFeed(dir) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const entry = { method: req.method, url: req.url, headers: req.headers, status: 404, bytes: 0 };
    requests.push(entry);
    const closed = new Promise((resolve) => res.once('close', resolve));
    const send = async (file, start, end) => {
      for await (const chunk of createReadStream(file, { start, end })) {
        entry.bytes += chunk.length;
        if (!res.write(chunk)) await Promise.race([new Promise((resolve) => res.once('drain', resolve)), closed]);
        if (res.destroyed) return;
      }
    };
    try {
      const name = decodeURIComponent(new URL(req.url, 'http://feed').pathname.slice(1));
      const file = path.join(dir, name);
      if (req.method !== 'GET' || !/^[\w.-]+$/.test(name) || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end();
      const { size } = statSync(file);
      const type = name.endsWith('.json') ? 'application/json' : 'application/octet-stream';
      const ranges = parseRanges(req.headers.range, size);
      if (!ranges) {
        res.writeHead((entry.status = 200), { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes' });
        await send(file, 0, size - 1);
      } else if (ranges.length === 1) {
        const [[start, end]] = ranges;
        res.writeHead((entry.status = 206), { 'content-type': type, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}` });
        await send(file, start, end);
      } else {
        const boundary = randomBytes(12).toString('hex');
        res.writeHead((entry.status = 206), { 'content-type': `multipart/byteranges; boundary=${boundary}` });
        for (const [i, [start, end]] of ranges.entries()) {
          res.write(`${i ? '\r\n' : ''}--${boundary}\r\ncontent-type: ${type}\r\ncontent-range: bytes ${start}-${end}/${size}\r\n\r\n`);
          await send(file, start, end);
        }
        res.write(`\r\n--${boundary}--\r\n`);
      }
      res.end();
    } catch (err) {
      entry.error = err.message;
      res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// What the feed saw, for the review of what the app sends: every request with
// all its headers, then where x-user-staging-id (electron-updater's) went and
// whether anything sent the install ID electron-updater keeps in
// data/.updaterId. Returns false if a request identified the install.
function printFeed(requests, updaterIdFile) {
  const pathOf = (r) => r.url.split('?')[0];
  const paths = (rs) => (rs.length ? ` (${[...new Set(rs.map(pathOf))].join(', ')})` : '');
  console.log(`  feed requests (${requests.length}):`);
  for (const r of requests) {
    const { range, ...headers } = r.headers;
    const ranges = range ? `, ${range.split(',').length} range(s)` : '';
    console.log(`    ${r.method} ${r.url} -> ${r.status}${ranges}, ${r.bytes} bytes${r.error ? `, error: ${r.error}` : ''}`);
    for (const [k, v] of Object.entries(headers)) console.log(`      ${k}: ${v}`);
  }
  const staged = requests.filter((r) => 'x-user-staging-id' in r.headers);
  const nil = staged.filter((r) => r.headers['x-user-staging-id'] === NIL_UUID);
  const other = staged.filter((r) => r.headers['x-user-staging-id'] !== NIL_UUID);
  const otherIds = [...new Set(other.map((r) => r.headers['x-user-staging-id']))];
  console.log(
    `  x-user-staging-id: the nil UUID on ${nil.length} of ${requests.length} requests${paths(nil)}; absent on ${requests.length - staged.length}; ` +
      (other.length ? `ANOTHER VALUE (an install ID) on ${other.length}${paths(other)}: ${otherIds.join(', ')}` : 'any other value: on none'),
  );
  const saved = readText(updaterIdFile).trim() || null;
  const sentSaved = !!saved && requests.some((r) => Object.values(r.headers).some((v) => String(v).includes(saved)));
  console.log(`  data/.updaterId: ${saved ? `${saved}, ${sentSaved ? 'SENT with a request' : 'kept locally, sent with no request'}` : 'absent'}`);
  return other.length === 0 && !sentSaved;
}

// The processes of this run under `dir`: everything whose executable or
// command line starts there (the unpacked 0.3.0 binary, the installed
// AppImage's runtime, the copy of the app it unpacks under <dir>/tmp, and
// their helper processes). `cmd` is the command line as one string: Chromium
// rewrites its processes' titles that way.
function processesUnder(dir) {
  const prefix = dir + path.sep;
  return allProcesses().filter((p) => p.exe.startsWith(prefix) || p.cmd.startsWith(prefix));
}

// Every process but this one: { pid, exe, cmd } (see processesUnder).
function allProcesses() {
  const found = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    let cmd;
    let exe = '';
    try {
      cmd = readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0+$/, '').replaceAll('\0', ' ');
    } catch {
      continue; // gone meanwhile
    }
    try {
      exe = readlinkSync(`/proc/${entry}/exe`).replace(/ \(deleted\)$/, '');
    } catch {} // unreadable for sandboxed helpers; their command line still tells
    found.push({ pid: Number(entry), exe, cmd });
  }
  return found;
}

const program = (p) => p.exe || p.cmd.split(' ')[0];
const isAppMain = (p) => path.basename(program(p)) === 'mqtt-scope' && !/ --type=/.test(p.cmd);
const isInside = (file, dir) => file.startsWith(dir + path.sep);
function describeProcesses(procs) {
  const describe = (p) => {
    const type = / --type=(\S+)/.exec(p.cmd)?.[1];
    const where = FUSE && !isInside(program(p), scratch) ? program(p) : path.relative(scratch, program(p)); // --fuse: in a mount
    return `${p.pid} ${where}${type ? ` (${type})` : ''}`;
  };
  return procs.map(describe).join('; ') || 'none';
}

// --- --fuse: the AppImage runtimes, their mounts and what runs from them ---
// The runtime started from an AppImage forks the FUSE server (which keeps the
// AppImage's path as its program and command line), waits for the mount and
// becomes AppRun, then the app. The server unmounts and exits once the read
// end of a pipe it shares with that process is closed everywhere.

// The FUSE mounts of AppImage runtimes (mount point .mount_*) in this mount
// namespace, by FUSE connection (the device minor): conn -> { point, type }.
// A mount whose server was killed stays listed until it is unmounted.
function runtimeMounts() {
  const mounts = new Map();
  for (const line of readText('/proc/self/mountinfo').split('\n')) {
    const f = line.split(' ');
    const sep = f.indexOf('-', 6);
    if (sep < 0) continue;
    const point = f[4].replace(/\\([0-7]{3})/g, (_m, octal) => String.fromCharCode(parseInt(octal, 8)));
    const [major, minor] = f[2].split(':').map(Number);
    if (major === 0 && f[sep + 1].startsWith('fuse.') && /\/\.mount_[^/]+$/.test(point)) mounts.set(minor, { point, type: f[sep + 1] });
  }
  return mounts;
}

// The FUSE connection a process serves: fuse_connection in the fdinfo of its
// /dev/fuse ('unknown' on a kernel that does not show it), or null.
function fuseConnection(pid) {
  let fds;
  try {
    fds = readdirSync(`/proc/${pid}/fd`);
  } catch {
    return null;
  }
  for (const fd of fds) {
    try {
      if (readlinkSync(`/proc/${pid}/fd/${fd}`) !== '/dev/fuse') continue;
      const m = /^fuse_connection:\s*(\d+)$/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'));
      return m ? Number(m[1]) : 'unknown';
    } catch {}
  }
  return null;
}

// The pipes a process holds (their inodes).
function pipesOf(pid) {
  const pipes = new Set();
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const m = /^pipe:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (m) pipes.add(m[1]);
      } catch {}
    }
  } catch {}
  return pipes;
}

// The AppImage runtimes (FUSE servers) among `procs`, each with the mount it
// serves: [{ pid, file, mount: { point, type } | null }]. Without
// fuse_connection, the one mount named after the file (type fuse.<name>).
function runtimesIn(procs) {
  const mounts = runtimeMounts();
  return procs.flatMap((p) => {
    const conn = fuseConnection(p.pid);
    if (conn === null) return [];
    const file = program(p);
    const named = [...mounts.values()].filter((m) => m.type === `fuse.${path.basename(file)}`);
    return [{ pid: p.pid, file, mount: conn === 'unknown' ? (named.length === 1 ? named[0] : null) : mounts.get(conn) || null }];
  });
}

const runtimesUnder = (dir) => runtimesIn(processesUnder(dir));

// Notes the mounts that the runtimes under `dir` serve now, for the cleanup.
function registerMounts(dir) {
  for (const r of runtimesUnder(dir)) if (r.mount) fuseMounts.set(r.mount.point, { dir, file: r.file });
}

// This run's mount points under the pass folder `dir` (or the scratch folder).
const mountsOf = (dir) => [...fuseMounts].filter(([, m]) => m.dir === dir || isInside(m.dir, dir)).map(([point]) => point);

// Those of them still mounted.
function mountedUnder(dir) {
  const listed = new Set([...runtimeMounts().values()].map((m) => m.point));
  return mountsOf(dir).filter((point) => listed.has(point));
}

// This run's processes under `dir` (see processesUnder) and, with --fuse,
// those running from its mounts (AppRun's shell names the mount in its
// command line).
function processesOf(dir) {
  const procs = processesUnder(dir);
  if (!FUSE) return procs;
  const points = mountsOf(dir).map((point) => point + path.sep);
  const pids = new Set(procs.map((p) => p.pid));
  const fromMount = (p) => points.some((pt) => p.exe.startsWith(pt) || p.cmd.startsWith(pt) || p.cmd.includes(` ${pt}`));
  return [...procs, ...allProcesses().filter((p) => !pids.has(p.pid) && fromMount(p))];
}

// Unmounts this run's mounts under `dir` that are still there (their runtime
// was killed), and removes the empty mount points a killed runtime leaves.
// Returns { unmounted, still } (still mounted after fusermount -u).
function unmountLeftovers(dir) {
  const unmounted = mountedUnder(dir);
  for (const point of unmounted) {
    for (const [cmd, opt] of [['fusermount', '-u'], ['fusermount3', '-u'], ['fusermount', '-uz'], ['fusermount3', '-uz']]) {
      try {
        execFileSync(cmd, [opt, point], { stdio: 'ignore', timeout: 10_000 });
        break;
      } catch {}
    }
  }
  const still = mountedUnder(dir);
  for (const point of mountsOf(dir)) {
    try {
      if (!still.includes(point)) rmdirSync(point); // only if empty
    } catch {}
  }
  return { unmounted, still };
}

// Ends this run's processes under `dir`: SIGTERM to the app's main processes
// (Electron quits cleanly and the AppImage runtime then deletes its unpacked
// copy, or unmounts it), SIGKILL for whatever is left after 15 s; with --fuse
// then unmounts what a killed runtime left. Says how it went.
async function endProcesses(dir) {
  if (!FUSE) return endRunning(dir);
  registerMounts(dir);
  let ended;
  let failure = null;
  try {
    ended = await endRunning(dir);
  } catch (err) {
    failure = err;
  }
  const { unmounted, still } = unmountLeftovers(dir); // also after a failure
  if (still.length) failure ||= new Error(`Still mounted after fusermount -u: ${still.join(', ')}`);
  if (failure) throw failure;
  return unmounted.length ? `${ended}; unmounted leftover ${unmounted.join(', ')}` : ended;
}

async function endRunning(dir) {
  const signal = (procs, sig) => {
    for (const p of procs) {
      try {
        process.kill(p.pid, sig);
      } catch {}
    }
  };
  const gone = () => processesOf(dir).length === 0;
  if (gone()) return 'none running';
  const t = Date.now();
  signal(processesOf(dir).filter(isAppMain), 'SIGTERM');
  if (await settle(gone, 15_000)) return `quit on SIGTERM in ${secs(Date.now() - t)}`;
  const left = processesOf(dir);
  signal(left, 'SIGKILL');
  if (await settle(gone, 5_000)) return `needed SIGKILL for ${describeProcesses(left)}`;
  throw new Error(`Processes survived SIGKILL: ${describeProcesses(processesOf(dir))}`);
}

// Last resort (Ctrl+C, the overall time limit, an unexpected error): kill
// everything this run started, unmount what it mounted, and leave.
function abort(reason, code) {
  console.log(`FAIL: ${reason}`);
  for (const pid of groups) killGroup(pid);
  if (FUSE) registerMounts(scratch);
  for (const p of processesOf(scratch)) {
    try {
      process.kill(p.pid, 'SIGKILL');
    } catch {}
  }
  if (FUSE) {
    const { still } = unmountLeftovers(scratch);
    if (still.length) console.log(`Still mounted: ${still.join(', ')}`);
  }
  try {
    if (!KEEP) rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
  process.exit(code);
}

function sha512(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512');
    createReadStream(file)
      .on('error', reject)
      .on('data', (d) => hash.update(d))
      .on('end', () => resolve(hash.digest('base64')));
  });
}

// The gate's environment without what must not reach the app: MQTTSCOPE_
// variables, an AppImage's (a terminal started from one passes them on) and,
// with --fuse, TMPDIR (the runtime then mounts under /tmp, as for a double-click).
const inheritedEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(MQTTSCOPE_|APPIMAGE|APPDIR$|ARGV0$|OWD$)/.test(k) && !(FUSE && k === 'TMPDIR')));

const FUSE2_MISSING = 'fuse2 missing: install fuse2 or run without --fuse';

// Whether libfuse.so.2 (x86-64), which the AppImage runtime loads to mount, is
// installed; null if ldconfig cannot tell.
function hasLibfuse2() {
  for (const cmd of ['ldconfig', '/sbin/ldconfig']) {
    try {
      return /^\s*libfuse\.so\.2 \(libc6,x86-64\)/m.test(execFileSync(cmd, ['-p'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch {}
  }
  return null;
}

// --fuse: mounts `file` as its runtime does for a double-click
// (`--appimage-mount` prints the mount point and waits), then unmounts it.
// Fails clearly when the runtime cannot mount. Returns the mount point.
async function checkFuse(file) {
  const child = spawn(file, ['--appimage-mount'], { env: inheritedEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  if (child.pid) groups.add(child.pid);
  let out = '';
  let exit = null;
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  child.on('error', (err) => (exit = { error: err.message }));
  child.on('exit', (code, signal) => (exit = { code, signal }));
  const mountLine = () => /^(\/\S*\/\.mount_\S+)$/m.exec(out)?.[1];
  await settle(() => mountLine() || exit, 30_000);
  const point = mountLine();
  if (!point) {
    killGroup(child.pid);
    groups.delete(child.pid);
    if (/libfuse\.so\.2/.test(out)) throw new Error(FUSE2_MISSING);
    const how = !exit ? 'no mount within 30 s' : exit.error || `exited with ${exit.code ?? exit.signal}`;
    throw new Error(`The AppImage runtime could not mount ${path.basename(file)} (${how}): ${out.trim() || '(no output)'}`);
  }
  child.kill('SIGTERM'); // its FUSE server then unmounts
  const listed = () => [...runtimeMounts().values()].some((m) => m.point === point);
  const unmounted = await settle(() => exit && !listed(), 10_000);
  groups.delete(child.pid);
  if (!unmounted) {
    killGroup(child.pid);
    for (const r of runtimesIn(allProcesses().filter((p) => program(p) === file))) {
      try {
        process.kill(r.pid, 'SIGKILL');
      } catch {}
    }
    for (const cmd of ['fusermount', 'fusermount3']) {
      try {
        execFileSync(cmd, ['-uz', point], { stdio: 'ignore', timeout: 10_000 });
        break;
      } catch {}
    }
    throw new Error(`The AppImage runtime's check mount ${point} did not go away when it was stopped${listed() ? ', not even with fusermount -u' : ' (unmounted with fusermount -u)'}`);
  }
  return point;
}

// --fuse: every 100 ms, notes each change to the pass's runtimes, their
// mounts, the app main processes running from them and the single-instance
// lock (data/SingletonLock: <host>-<pid> of its owner) for the timeline, and
// registers each mount for the cleanup. Returns stop().
function watchFuse(ctx) {
  const version = (file) => (file === ctx.oldFile ? FROM : TO);
  let state = { runtimes: new Map(), mounts: new Map(), mains: new Map() };
  let lock = null;
  const diff = (before, now, started, ended) => {
    for (const [key, label] of now) if (!before.has(key)) ctx.note(`${label} ${started}`);
    for (const [key, label] of before) if (!now.has(key)) ctx.note(`${label} ${ended}`);
  };
  const tick = () => {
    const now = { runtimes: new Map(), mounts: new Map(), mains: new Map() };
    for (const r of runtimesUnder(ctx.dir)) {
      now.runtimes.set(r.pid, `AppImage runtime ${r.pid} (app/${path.basename(r.file)})`);
      if (!r.mount) continue;
      fuseMounts.set(r.mount.point, { dir: ctx.dir, file: r.file });
      now.mounts.set(r.mount.point, `${r.mount.point} (${version(r.file)}, ${r.mount.type}, served by ${r.pid})`);
    }
    const listed = new Set([...runtimeMounts().values()].map((m) => m.point));
    for (const [point, label] of state.mounts) if (!now.mounts.has(point) && listed.has(point)) now.mounts.set(point, label); // its server is gone
    const ours = [...fuseMounts].filter(([, m]) => m.dir === ctx.dir);
    for (const p of allProcesses()) {
      const mount = isAppMain(p) && ours.find(([point]) => isInside(program(p), point));
      if (mount) now.mains.set(p.pid, `${version(mount[1].file)} main process ${p.pid} (from ${mount[0]})`);
    }
    diff(state.runtimes, now.runtimes, 'started serving', 'exited');
    diff(state.mounts, now.mounts, 'mounted', 'unmounted');
    diff(state.mains, now.mains, 'running', 'gone');
    let target = null;
    try {
      target = readlinkSync(path.join(ctx.dataDir, 'SingletonLock'));
    } catch {}
    if (target !== lock) {
      const pid = Number(/-(\d+)$/.exec(target || '')?.[1]);
      const owner = (now.mains.get(pid) || state.mains.get(pid))?.replace(/ \(from .*$/, '');
      ctx.note(target ? `single-instance lock: held by ${target}${owner ? ` (${owner})` : ''}` : 'single-instance lock: free');
      lock = target;
    }
    state = now;
  };
  tick();
  const timer = setInterval(tick, 100);
  return () => {
    clearInterval(timer);
    tick();
  };
}

// --fuse: the pass's timeline from the launch of FROM, with main.log's start,
// install and desktop lines and every warning or error (both versions write
// to it).
function printTimeline(ctx) {
  const events = [...ctx.timeline];
  for (const line of readText(ctx.log).split('\n')) {
    const m = /^(\S+Z) (INFO|WARN|ERROR) (.*)$/.exec(line);
    if (m && (m[2] !== 'INFO' || /^start |^desktop |quitAndInstall|Auto install update on quit|Executing: /.test(m[3]))) events.push({ at: Date.parse(m[1]), text: `main.log: ${m[2]} ${m[3]}` });
  }
  events.sort((a, b) => a.at - b.at);
  console.log(`  timeline (from the launch of ${FROM}):`);
  for (const e of events) console.log(`    ${e.at >= ctx.launchedAt ? '+' : '-'}${secs(Math.abs(e.at - ctx.launchedAt))}  ${e.text}`);
}

// Steps 1 and 2 of the gate: this version's AppImage in dist/, and the feed:
// the same app built as TO, its latest-linux.yml and a release.json for it.
// Their temporary files go in the scratch folder too (electron-builder leaves some).
async function build() {
  const env = { ...process.env, TMPDIR: path.join(scratch, 'build-tmp') };
  mkdirSync(env.TMPDIR);
  rmSync(path.join(root, 'dist', appImage(FROM)), { force: true }); // an older build must not stand in for this one
  await run('npm', ['run', 'dist:linux', '--', '--publish', 'never'], { log: path.join(scratch, `build-${FROM}.log`), env });
  if (!existsSync(path.join(root, 'dist', appImage(FROM)))) throw new Error(`The build made no dist/${appImage(FROM)}`);
  step(`built dist/${appImage(FROM)}`);
  const args = ['electron-builder', '--linux', 'AppImage', '--publish', 'never', `-c.extraMetadata.version=${TO}`, `-c.directories.output=${feedDir}`];
  await run('npx', args, { log: path.join(scratch, `build-${TO}.log`), env });
  const yml = readText(path.join(feedDir, 'latest-linux.yml'));
  feedSha512 = /^sha512: (\S+)$/m.exec(yml)?.[1];
  if (/^version: (\S+)$/m.exec(yml)?.[1] !== TO) throw new Error(`The ${TO} build made no latest-linux.yml for ${TO}:\n${indent(yml || '(none)')}`);
  if (!feedSha512 || !existsSync(path.join(feedDir, appImage(TO)))) throw new Error(`The ${TO} build is incomplete: ${readdirSync(feedDir).join(', ')}`);
  writeFileSync(path.join(feedDir, 'release.json'), JSON.stringify({ tag_name: `v${TO}`, body: 'Dry run' }));
  step(`built the feed: ${appImage(TO)}, latest-linux.yml, release.json`);
}

const panelButton = (page, name) => page.locator('#update-panel').getByRole('button', { name, exact: true });

async function waitForUpdateButton(page, text, timeout) {
  try {
    await page.waitForFunction(
      (t) => {
        const b = document.querySelector('#btn-update');
        return !!b && !b.hidden && b.textContent === t;
      },
      text,
      { timeout, polling: 250 },
    );
  } catch (err) {
    const shown = await page.evaluate(() => document.querySelector('#btn-update')?.textContent).catch(() => '?');
    const state = await page.evaluate(() => window.api.updateState()).catch(() => null);
    throw new Error(`The update button never showed "${text}" (it shows "${shown}"; update state ${JSON.stringify(state)}): ${err.message.split('\n')[0]}`, { cause: err });
  }
}

// The menu entry in the pass's share/ must be the one for `file` (Exec and
// TryExec point at it). Returns its Exec and TryExec lines.
function expectEntry(ctx, file) {
  const text = readText(ctx.entryFile);
  const lines = (text.match(/^(Exec|TryExec)=.*$/gm) || []).join(', ') || '(no entry)';
  if (text !== desktopEntry({ appImage: file })) throw new Error(`${path.relative(ctx.dir, ctx.entryFile)} is not the entry for app/${path.basename(file)}: ${lines}`);
  return lines;
}

// share/icons/hicolor has the icon at every size the AppImage ships. Returns the sizes.
function expectIcons(ctx) {
  const sizes = (dir) =>
    (existsSync(dir) ? readdirSync(dir) : []).filter((size) => existsSync(path.join(dir, size, 'apps', 'mqtt-scope.png'))).sort((a, b) => parseInt(a) - parseInt(b));
  const shipped = sizes(path.join(ctx.dir, 'extract', 'squashfs-root', 'usr', 'share', 'icons', 'hicolor'));
  const copied = sizes(path.join(ctx.dir, 'share', 'icons', 'hicolor'));
  if (!shipped.length || !isDeepStrictEqual(copied, shipped)) throw new Error(`share/icons/hicolor has ${copied.join(', ') || 'no icons'}; the AppImage ships ${shipped.join(', ') || 'none'}`);
  return copied;
}

// The lines of main.log where the app wrote the menu entry for `file`.
const entryWrites = (ctx, file) =>
  readText(ctx.log)
    .split('\n')
    .filter((l) => l.includes(` INFO desktop menu entry for ${file}: wrote `));

// Steps 3 and 4 up to the downloaded update: connects to the broker, then
// ↑ Update <TO> → Download update → Restart to update.
async function upToRestart(ctx) {
  const page = await ctx.app.firstWindow({ timeout: STEP_MS });
  await page.waitForFunction(() => !!window.__mqttscope, null, { timeout: STEP_MS });
  await page.click('.conn-dialog .connect-btn', { timeout: STEP_MS });
  await page.waitForFunction(() => window.__mqttscope.status.state === 'connected', null, { timeout: STEP_MS, polling: 250 });
  step(`${FROM} is up and connected to the broker`);
  // The app writes them before its first window.
  step(`${FROM} added its menu entry (${expectEntry(ctx, ctx.oldFile)}) and icons ${expectIcons(ctx).join(', ')}`);
  await waitForUpdateButton(page, `↑ Update ${TO}`, STEP_MS);
  step(`the top bar shows "↑ Update ${TO}"; opening the panel and clicking Download update`);
  await page.click('#btn-update', { timeout: STEP_MS });
  await panelButton(page, 'Download update').click({ timeout: STEP_MS });
  await waitForUpdateButton(page, 'Restart to update', DOWNLOAD_MS);
  step('downloaded: the top bar shows "Restart to update"');
  return page;
}

// The update replaced app/<FROM file> with app/<TO file>, byte for byte the feed's.
async function expectInstalled(ctx) {
  const files = readdirSync(ctx.appDir);
  step(`app/ now: ${files.join(', ') || '(empty)'}`);
  if (files.length !== 1 || files[0] !== appImage(TO)) throw new Error(`app/ holds ${files.join(', ') || 'nothing'}; expected just ${appImage(TO)}`);
  if (!(statSync(ctx.newFile).mode & 0o111)) throw new Error(`${appImage(TO)} is not executable`);
  if ((await sha512(ctx.newFile)) !== feedSha512) throw new Error(`${appImage(TO)} is not the feed's (sha512 differs from latest-linux.yml)`);
  step(`${appImage(TO)} is executable and matches latest-linux.yml's sha512`);
}

// TO runs from the new file: its main process from the copy that file's
// AppImage runtime unpacked under the pass's tmp/.
function relaunchedUnpacked(ctx) {
  const procs = processesUnder(ctx.dir);
  const main = procs.find((p) => isAppMain(p) && program(p).startsWith(ctx.tmpDir + path.sep));
  if (!main) throw new Error(`main.log shows \`start ${TO}\`, but no ${TO} process runs: ${describeProcesses(procs)}`);
  const runtime = procs.find((p) => program(p) === ctx.newFile);
  const rel = (p) => path.relative(ctx.dir, p);
  // (Its APPIMAGE cannot be checked from outside: Chromium's process-title
  // rewriting blanks the main process's /proc/<pid>/environ.)
  if (!runtime) throw new Error(`The ${TO} main process ${main.pid} runs, but not under ${rel(ctx.newFile)}'s AppImage runtime: ${describeProcesses(procs)}`);
  step(`relaunched by electron-updater: ${TO} main process ${main.pid} (${rel(program(main))}), under AppImage runtime ${runtime.pid} (${rel(program(runtime))})`);
}

// --fuse: TO runs from the new file: the AppImage runtime started from it
// serves a mount under /tmp, and TO's main process runs from that mount.
// Also says where FROM's runtime is (it serves FROM's mount until every
// holder of its pipe, possibly inherited by TO, is gone).
function relaunchedFromMount(ctx) {
  registerMounts(ctx.dir);
  const runtimes = runtimesUnder(ctx.dir);
  const describeRuntimes = () => runtimes.map((r) => `${r.pid} app/${path.basename(r.file)} serving ${r.mount?.point ?? 'no mount'}`).join('; ') || 'none';
  const runtime = runtimes.find((r) => r.file === ctx.newFile && r.mount);
  if (!runtime) throw new Error(`main.log shows \`start ${TO}\`, but no AppImage runtime started from app/${appImage(TO)} serves a mount. Runtimes: ${describeRuntimes()}`);
  const { point, type } = runtime.mount;
  if (!point.startsWith('/tmp/.mount_')) throw new Error(`${TO}'s runtime ${runtime.pid} mounted it at ${point}, not at /tmp/.mount_*`);
  const procs = allProcesses();
  const main = procs.find((p) => isAppMain(p) && program(p) === path.join(point, 'mqtt-scope'));
  if (!main) throw new Error(`${TO}'s runtime ${runtime.pid} serves ${point}, but no ${TO} main process runs from it: ${describeProcesses(processesOf(ctx.dir))}`);
  step(`relaunched by electron-updater: ${TO} main process ${main.pid} (${program(main)}), from ${point} (${type}), served by AppImage runtime ${runtime.pid} (app/${appImage(TO)})`);
  const old = runtimes.find((r) => r.file === ctx.oldFile);
  if (!old) {
    const left = mountedUnder(ctx.dir).filter((pt) => fuseMounts.get(pt).file === ctx.oldFile);
    return step(`${FROM}'s runtime has exited; ${left.length ? `its mount is still there: ${left.join(', ')}` : 'its mount is gone'}`);
  }
  const pipes = pipesOf(old.pid);
  const holders = processesOf(ctx.dir).filter((p) => p.pid !== old.pid && [...pipesOf(p.pid)].some((pipe) => pipes.has(pipe)));
  step(`${FROM}'s runtime ${old.pid} still serves ${old.mount?.point ?? 'no mount'}; its pipe is held by ${describeProcesses(holders)}`);
}

// Restart to update while connected: the inline confirm, then Restart; the
// Installing dialog shows before FROM quits, and the app must come back as TO
// from the new file, with its settings, within 60 s.
async function restartToUpdate(ctx) {
  const page = await upToRestart(ctx);
  await page.click('#btn-update', { timeout: STEP_MS });
  await page.waitForFunction((t) => document.querySelector('#update-panel .update-message')?.textContent === t, CONFIRM, { timeout: STEP_MS, polling: 250 });
  step(`clicked Restart to update; the panel asks "${CONFIRM}"`);
  // The page reports the dialog's title on the console as it opens: polling
  // from here is throttled in the hidden window, and the window soon closes.
  const dialogTitle = new Promise((resolve) => {
    page.on('console', (m) => {
      const [, title] = /^installing dialog: (.*)$/.exec(m.text()) || [];
      if (title !== undefined) resolve(title);
    });
  });
  await page.evaluate(() => {
    new MutationObserver((_records, observer) => {
      const title = document.querySelector('.installing-overlay .installing-title');
      if (!title) return;
      observer.disconnect();
      console.log(`installing dialog: ${title.textContent}`);
    }).observe(document.body, { childList: true, subtree: true });
  });
  const settingsBefore = JSON.parse(readText(ctx.settingsFile) || 'null');
  if (!Object.entries(SETTINGS).every(([k, v]) => settingsBefore?.[k] === v)) throw new Error(`settings.json lost the seeded values before the update: ${JSON.stringify(settingsBefore)}`);
  const clicked = Date.now();
  ctx.note('clicked Restart');
  // The app quits as soon as main hears this, so the page may go mid-click.
  await panelButton(page, 'Restart')
    .click({ timeout: STEP_MS })
    .catch((err) => {
      if (!/closed/i.test(err.message)) throw err;
    });
  step('clicked Restart');
  const shownTitle = await withTimeout(dialogTitle, STEP_MS, 'the Installing dialog');
  if (shownTitle !== `Installing MQTT Scope ${TO}`) throw new Error(`The Installing dialog says "${shownTitle}"`);
  step(`the window showed the dialog "${shownTitle}"`);
  await until(() => startLine.test(readText(ctx.log)), {
    timeout: Math.max(0, clicked + RELAUNCH_MS - Date.now()), // RELAUNCH_MS from the click
    interval: 100,
    message: `\`start ${TO}\` in main.log within ${secs(RELAUNCH_MS)} of Restart`,
  });
  const relaunchedAt = Date.now();
  const old = await withTimeout(ctx.exited, QUIT_MS, `${FROM} to quit after Restart`);
  step(`${FROM} exited ${secs(old.at - clicked)} after Restart (code ${old.code}, signal ${old.signal}); main.log showed \`start ${TO}\` ${secs(relaunchedAt - clicked)} after Restart`);

  if (FUSE) {
    const loggedStart = Date.parse(readText(ctx.log).split('\n').find((l) => startLine.test(l)).split(' ')[0]);
    const overlap = old.at - loggedStart;
    step(overlap > 0 ? `${TO} logged its start ${secs(overlap)} before ${FROM} exited: both ran for that long` : `${TO} logged its start ${secs(-overlap)} after ${FROM} exited: no overlap`);
    relaunchedFromMount(ctx);
  } else {
    relaunchedUnpacked(ctx);
  }
  await expectInstalled(ctx);

  // TO's startup update check proves it got through start(), and it reads settings.json.
  await until(() => ctx.feed.requests.some((r) => r.url === '/release.json' && r.headers['user-agent'] === `MQTT-Scope/${TO}`), {
    timeout: STEP_MS,
    message: `${TO}'s startup update check at the feed`,
  });
  step(`${TO} is running: its startup update check reached the feed`);
  // FROM moved the entry to the new file while installing, before TO started;
  // TO (which checks it before its startup check) found it current.
  const lines = readText(ctx.log).split('\n');
  const writes = entryWrites(ctx, ctx.newFile);
  const started = lines.findIndex((l) => startLine.test(l));
  if (writes.length !== 1 || lines.indexOf(writes[0]) > started) {
    throw new Error(`main.log should show ${FROM} writing the entry for app/${appImage(TO)} once, before \`start ${TO}\`: ${writes.join(' | ') || 'no such line'}`);
  }
  step(`the menu entry follows the update: ${expectEntry(ctx, ctx.newFile)}`);
  step(`main.log: ${writes[0]} (before \`start ${TO}\`; ${TO} found it current)`);
  const settingsAfter = JSON.parse(readText(ctx.settingsFile) || 'null');
  if (!isDeepStrictEqual(settingsAfter, settingsBefore)) throw new Error(`settings.json changed across the update: ${JSON.stringify(settingsBefore)} -> ${JSON.stringify(settingsAfter)}`);
  step(`settings intact: ${JSON.stringify(settingsAfter)}`);
  step(`ended ${TO}: ${await endProcesses(ctx.dir)}`);
}

// Quitting with a downloaded update installs it (electron-updater's
// autoInstallOnAppQuit) without starting the new version.
async function installOnQuit(ctx) {
  await upToRestart(ctx);
  const t = Date.now();
  await withTimeout(ctx.app.close(), QUIT_MS, `${FROM} to quit and install ${TO}`);
  step(`${FROM} quit in ${secs(Date.now() - t)}`);
  await expectInstalled(ctx);
  const log = readText(ctx.log);
  const installLine = log.split('\n').find((l) => l.includes('Auto install update on quit'));
  if (installLine) step(`main.log: ${installLine}`);
  if (startLine.test(log)) throw new Error(`Installing on quit also started ${TO}`);
  // The new version does not start, so FROM moved the entry while installing.
  const writes = entryWrites(ctx, ctx.newFile);
  if (writes.length !== 1) throw new Error(`main.log should show ${FROM} writing the entry for app/${appImage(TO)} once: ${writes.join(' | ') || 'no such line'}`);
  step(`the menu entry follows the update: ${expectEntry(ctx, ctx.newFile)}`);
  step(`main.log: ${writes[0]}`);
  if (!FUSE) {
    if (!(await settle(() => processesUnder(ctx.dir).length === 0, 10_000))) throw new Error(`Still running after the quit: ${describeProcesses(processesUnder(ctx.dir))}`);
    return step('nothing left running');
  }
  // The install ran the new file (APPIMAGE_EXIT_AFTER_INSTALL: AppRun exits
  // without starting the app), so its runtime mounted it briefly.
  registerMounts(ctx.dir);
  const seen = mountsOf(ctx.dir).filter((point) => fuseMounts.get(point).file === ctx.newFile);
  step(`${TO}'s runtime mounted it during the install: ${seen.join(', ') || 'not seen (under 100 ms)'}`);
  const settled = await settle(() => processesOf(ctx.dir).length === 0 && mountedUnder(ctx.dir).length === 0, 10_000);
  if (!settled) throw new Error(`Still running or mounted after the quit: ${describeProcesses(processesOf(ctx.dir))}; mounted: ${mountedUnder(ctx.dir).join(', ') || 'nothing'}`);
  step('nothing left running or mounted');
}

// One pass in a fresh folder (<scratch>/<folder>): app/ (the AppImage the update replaces), data/
// (user data), tmp/ (where the AppImages unpack themselves), cache/
// (electron-updater's download), extract/ (the unpacked FROM binary Playwright
// starts), share/ (XDG_DATA_HOME: the menu entry and icons), sys/ (FROM's
// XDG_DATA_DIRS, empty: no installed launcher keeps it from adding its entry).
// With --fuse, Playwright starts app/'s AppImage itself, and tmp/ stays empty
// (the runtimes mount under /tmp); extract/ only tells the icons it ships.
// `finish(ctx)` drives it from the launched app onwards.
async function runPass({ folder, finish }) {
  const dir = path.join(scratch, folder);
  const sub = (d) => path.join(dir, d);
  for (const d of ['app', 'data', 'tmp', 'cache', 'extract', 'share', 'sys']) mkdirSync(sub(d), { recursive: true });
  const ctx = {
    dir,
    appDir: sub('app'),
    tmpDir: sub('tmp'),
    dataDir: sub('data'),
    oldFile: path.join(sub('app'), appImage(FROM)),
    newFile: path.join(sub('app'), appImage(TO)),
    settingsFile: path.join(sub('data'), 'settings.json'),
    log: path.join(sub('data'), 'logs', 'main.log'),
    entryFile: path.join(sub('share'), 'applications', 'mqtt-scope.desktop'),
    timeline: [], // --fuse: { at, text }
    note: FUSE ? (text) => ctx.timeline.push({ at: Date.now(), text }) : () => {},
  };
  copyFileSync(path.join(root, 'dist', appImage(FROM)), ctx.oldFile);
  step(`app/ before: ${readdirSync(ctx.appDir).join(', ')}`);
  await run(ctx.oldFile, ['--appimage-extract'], { cwd: sub('extract'), log: path.join(dir, 'extract.log'), timeout: 2 * 60_000 });

  let broker;
  let failure = null;
  let stopWatching = () => {};
  try {
    broker = await startBroker();
    ctx.feed = await startFeed(feedDir);
    writeFileSync(ctx.settingsFile, JSON.stringify(SETTINGS));
    writeFileSync(path.join(sub('data'), 'profiles.json'), JSON.stringify([profile(broker.port)]));
    // Passed on to the new version too (electron-updater starts it with this
    // process's environment), so it also stays inside the pass folder. With
    // --fuse, the runtime sets APPIMAGE itself (to the file it was started from).
    const env = {
      ...inheritedEnv(),
      ...(FUSE ? {} : { APPIMAGE: ctx.oldFile, APPIMAGE_EXTRACT_AND_RUN: '1', TMPDIR: ctx.tmpDir }),
      MQTTSCOPE_UPDATE_URL: ctx.feed.url,
      MQTTSCOPE_USER_DATA: sub('data'),
      MQTTSCOPE_HIDDEN: '1',
      XDG_CACHE_HOME: sub('cache'),
      XDG_DATA_HOME: sub('share'),
      XDG_DATA_DIRS: sub('sys'),
    };
    if (FUSE) stopWatching = watchFuse(ctx);
    ctx.launchedAt = Date.now();
    const executablePath = FUSE ? ctx.oldFile : path.join(sub('extract'), 'squashfs-root', 'mqtt-scope');
    ctx.app = await electron.launch({ executablePath, args: ['--ozone-platform=headless'], env, timeout: STEP_MS });
    const proc = ctx.app.process();
    ctx.exited = new Promise((resolve) =>
      proc.once('exit', (code, signal) => {
        ctx.note(`${FROM} main process ${proc.pid} exited (code ${code}, signal ${signal})`);
        resolve({ code, signal, at: Date.now() });
      }),
    );
    await finish(ctx);
  } catch (err) {
    failure = err;
    console.log(`  main.log (end):\n${indent(tail(ctx.log, 25) || '(none)')}`);
    console.log(`  app/ now: ${readdirSync(ctx.appDir).join(', ') || '(empty)'}`);
  }
  if (ctx.feed && !printFeed(ctx.feed.requests, path.join(sub('data'), '.updaterId'))) {
    failure ||= new Error('An update request identified the install (see x-user-staging-id and data/.updaterId above)');
  }
  try {
    const ended = await endProcesses(dir);
    if (ended !== 'none running') step(`left running, now ended: ${ended}`);
  } catch (err) {
    failure ||= err;
  }
  stopWatching();
  if (FUSE) printTimeline(ctx);
  await ctx.feed?.close();
  await broker?.close().catch(() => {});
  if (failure) throw failure;
}

process.on('SIGINT', () => abort('interrupted', 130));
process.on('SIGTERM', () => abort('terminated', 143));
process.on('SIGHUP', () => abort('hung up (the terminal went away)', 129));
process.on('uncaughtException', (err) => abort(`unexpected error: ${err.stack || err}`, 1));
process.on('unhandledRejection', (err) => abort(`unexpected error: ${err?.stack || err}`, 1));
setTimeout(() => abort(`the dry run took over ${TOTAL_MS / 60_000} min`, 1), TOTAL_MS).unref();

// Which code this run tested: the commit, and whether the tree had changes on top.
function sourceState() {
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const changed = git('status', '--porcelain').split('\n').filter(Boolean).length;
    return `commit ${git('rev-parse', 'HEAD')}, ${changed ? `tree DIRTY (${changed} changed files)` : 'tree clean'}`;
  } catch (err) {
    return `commit unknown (${err.message.split('\n')[0]})`;
  }
}

console.log(`MQTT Scope AppImage update dry run, ${FROM} -> ${TO}${FUSE ? ', FUSE mode (the AppImages mount themselves)' : ''} (scratch: ${scratch})`);
console.log(sourceState());
if (hidden.length) console.log(`Hidden from the app in this run (an installed MQTT Scope): ${hidden.join(', ')}${FUSE ? ' (in a namespace that keeps its capabilities: the runtime mounts without fusermount)' : ''}`);
let failed = false;
try {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error(`Linux x64 only (this is ${process.platform} ${process.arch})`);
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) throw new Error('Needs a desktop session (DISPLAY or WAYLAND_DISPLAY) for the version electron-updater starts');
  const visible = installedLaunchers();
  if (visible.length) throw new Error(`The app would see ${visible.join(', ')} (an installed MQTT Scope), which makes it leave its menu entry alone`);
  // (With --fuse the app gets no TMPDIR: its sockets go under /tmp.)
  if (!FUSE && longestTmp > MAX_SOCKET_PATH) throw new Error(`TMPDIR is too long (${tmpdir()}): the app's sockets under it would exceed ${MAX_SOCKET_PATH} characters. Run with a shorter one, e.g. TMPDIR=/tmp`);
  if (FUSE && hasLibfuse2() === false) throw new Error(FUSE2_MISSING);
  console.log('\n== builds');
  stepClock = Date.now();
  await build();
  if (FUSE) step(`the AppImage runtime can mount here (FUSE): mounted dist/${appImage(FROM)} at ${await checkFuse(path.join(root, 'dist', appImage(FROM)))} and unmounted it`);
  for (const pass of PASSES) {
    console.log(`\n== ${pass.name}`);
    stepClock = Date.now();
    try {
      await runPass(pass);
      console.log(`PASS ${pass.name}`);
    } catch (err) {
      failed = true;
      console.log(`FAIL ${pass.name}: ${err.message}`);
    }
  }
} catch (err) {
  failed = true;
  console.log(`FAIL: ${err.message}`);
}
try {
  const ended = await endProcesses(scratch);
  if (ended !== 'none running') console.log(`Leftover processes ended: ${ended}`);
} catch (err) {
  failed = true;
  console.log(`FAIL: ${err.message}`);
}
if (KEEP) console.log(`Scratch folder kept: ${scratch}`);
else rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
process.exit(failed ? 1 : 0);
