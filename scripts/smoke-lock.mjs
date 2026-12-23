// One smoke at a time on this machine, whichever checkout it was started from. A run opens real windows and times what
// they do, so several at once (one per worktree, say) starve each other and fail checks nobody broke.
//
// The lock is a named pipe (a socket file outside Windows) the running smoke listens on. The system closes it when the
// process ends, however it ends. Those waiting stay connected to it, are told who holds it, and try again when the
// connection closes. Outside Windows a killed run leaves its socket file behind; `clearStale` takes that away.
import { closeSync, lstatSync, mkdirSync, openSync, rmSync, statSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const RETRY_MS = 250;
/** Longest description of a run that is sent, and read from whoever answers on the address. */
const MAX_INFO = 1024;
/** A guard file older than this was left by a process killed while it held it, which is for milliseconds. */
const GUARD_STALE_MS = 10_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function userName() {
  try {
    return os.userInfo().username;
  } catch {
    // A container whose user id has no name.
    return process.env.USER ?? process.env.USERNAME ?? String(process.getuid?.() ?? 'user');
  }
}

/** Per user: another account's smoke has its own screen. */
export function defaultLockAddress() {
  const user = userName().replace(/[^\w-]/g, '_');
  if (process.platform === 'win32') return `\\\\.\\pipe\\quiver-smoke-${user}`;
  // In a folder only this user can write to: in the shared temporary folder anybody could take the name first.
  const dir = path.join(os.tmpdir(), `quiver-smoke-${process.getuid()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error(`${dir} is not a folder only you can use, so the smoke cannot keep its lock there; remove it and run again`);
  }
  return path.join(dir, 'lock.sock');
}

/** One printable line of at most MAX_INFO characters: it comes from another process and goes to a terminal. */
function oneLine(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, MAX_INFO);
}

/** The listening server, or null when another process already listens on `address`. */
function listen(address, info) {
  return new Promise((resolve, reject) => {
    const waiting = new Set();
    const server = net.createServer((socket) => {
      waiting.add(socket);
      socket.on('close', () => waiting.delete(socket));
      // One that stops waiting may go away in the middle of the write.
      socket.on('error', () => {});
      // Neither the lock nor those waiting for it keep the process alive.
      socket.unref();
      socket.resume();
      socket.write(`${oneLine(info)}\n`);
    });
    // Windows says "access denied" for a pipe another account, or this one in an elevated terminal, listens on.
    server.once('error', (err) => (err.code === 'EADDRINUSE' || (process.platform === 'win32' && err.code === 'EACCES') ? resolve(null) : reject(err)));
    server.listen(address, () => {
      server.unref();
      const release = () =>
        new Promise((done) => {
          server.close(() => done());
          for (const socket of waiting) socket.destroy();
        });
      resolve({ release });
    });
  });
}

/** Resolves once the holder is gone: whether anybody answered, and the error code when nobody did. */
function holderGone(address, onInfo, signal) {
  return new Promise((resolve) => {
    let connected = false;
    let told = false;
    let code = null;
    let text = '';
    const socket = net.connect(address);
    const stop = () => socket.destroy();
    signal?.addEventListener('abort', stop, { once: true });
    socket.on('connect', () => (connected = true));
    socket.on('data', (chunk) => {
      if (told) return;
      text += chunk;
      if (!text.includes('\n') && text.length < MAX_INFO) return;
      told = true;
      onInfo(oneLine(text.split('\n')[0]));
    });
    socket.on('error', (err) => (code = err.code ?? 'unknown'));
    socket.on('close', () => {
      signal?.removeEventListener('abort', stop);
      resolve({ connected, code });
    });
  });
}

const refused = async (address) => (await holderGone(address, () => {}, AbortSignal.timeout(1000))).code === 'ECONNREFUSED';

/**
 * Takes away the socket file of a run that was killed. Only one process at a time does (the guard file), and only after
 * nobody answered twice: otherwise a slower one could remove the file a new run has just started to listen on.
 */
async function clearStale(address) {
  const guard = `${address}.guard`;
  try {
    closeSync(openSync(guard, 'wx', 0o600));
  } catch {
    try {
      if (Date.now() - statSync(guard).mtimeMs > GUARD_STALE_MS) rmSync(guard, { force: true });
    } catch {
      // The other one has just finished.
    }
    return;
  }
  try {
    // A run that is just starting has its file a moment before it answers on it.
    await pause(50);
    if (await refused(address)) unlinkSync(address);
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`The lock of a smoke that is gone, ${address}, cannot be removed (${err.code}); delete it and run again`);
  } finally {
    rmSync(guard, { force: true });
  }
}

/**
 * Wait for the lock and take it. `info` says what this run is, for those who wait after it; `onWait` gets the holder's
 * once per holder. Gives up after `maxWaitMs`, so a run nobody waits for any more does not start hours later. Returns
 * `release`: call it before the process ends, or outside Windows the next run finds the file and has to clear it.
 */
export async function takeSmokeLock({ info = '', onWait = () => {}, address = defaultLockAddress(), maxWaitMs = Infinity } = {}) {
  const deadline = Date.now() + maxWaitMs;
  let blockedTold = false;
  for (;;) {
    const held = await listen(address, info || `process ${process.pid}`);
    if (held) return held;
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`gave up after waiting ${Math.round(maxWaitMs / 60_000)} min for the smoke that is running`);
    const { connected, code } = await holderGone(address, onWait, Number.isFinite(left) ? AbortSignal.timeout(Math.min(left, 2 ** 31 - 1)) : undefined);
    if (connected) continue;
    if (code === 'EACCES' || code === 'EPERM') {
      // It is held, but by someone this process may not talk to: say so once, then look again now and then.
      if (process.platform !== 'win32') throw new Error(`${address} belongs to someone else (${code}); remove it and run again`);
      if (!blockedTold) onWait('another account or an elevated terminal, which does not say what it runs');
      blockedTold = true;
      await pause(RETRY_MS * 8);
      continue;
    }
    if (process.platform !== 'win32' && code === 'ECONNREFUSED') await clearStale(address);
    await pause(RETRY_MS);
  }
}
