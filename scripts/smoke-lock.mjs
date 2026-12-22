// One smoke at a time on this machine, whichever checkout it was started from. A run opens real windows and times what
// they do, so several at once (one per worktree, say) starve each other and fail checks nobody broke.
//
// The lock is a named pipe (a socket file outside Windows) the running smoke listens on. The system closes it when the
// process ends, however it ends, so there is no stale lock to clean up. Those waiting stay connected to it, are told
// who holds it, and try again when the connection closes.
import { unlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** Per user: another account's smoke has its own screen, and its pipe cannot be opened from here. */
const user = os.userInfo().username.replace(/[^\w-]/g, '_');
const DEFAULT_ADDRESS = process.platform === 'win32' ? `\\\\.\\pipe\\quiver-smoke-${user}` : path.join(os.tmpdir(), `quiver-smoke-${user}.sock`);

const RETRY_MS = 250;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The listening server, or null when another process already listens on `address`. */
function listen(address, info) {
  return new Promise((resolve, reject) => {
    const waiting = new Set();
    const server = net.createServer((socket) => {
      waiting.add(socket);
      socket.on('close', () => waiting.delete(socket));
      // One that stops waiting may go away in the middle of the write.
      socket.on('error', () => {});
      socket.resume();
      socket.write(info);
    });
    server.once('error', (err) => (err.code === 'EADDRINUSE' ? resolve(null) : reject(err)));
    server.listen(address, () => {
      // Holding the lock does not keep the process alive.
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

/** Resolves once the holder is gone: true when somebody held the lock, false when nobody answered. */
function holderGone(address, onInfo) {
  return new Promise((resolve) => {
    let connected = false;
    let text = '';
    const socket = net.connect(address);
    socket.on('connect', () => (connected = true));
    socket.on('data', (chunk) => {
      text += chunk;
      onInfo(text);
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve(connected));
  });
}

/**
 * Wait for the lock and take it. `info` says what this run is, for those who wait after it; `onWait` gets the holder's
 * once per holder. Returns `release`, which a process about to exit does not need to call.
 */
export async function takeSmokeLock({ info = '', onWait = () => {}, address = DEFAULT_ADDRESS } = {}) {
  for (;;) {
    const held = await listen(address, info || `process ${process.pid}`);
    if (held) return held;
    let told = false;
    const answered = await holderGone(address, (text) => {
      if (!told) onWait(text);
      told = true;
    });
    if (!answered) {
      // Outside Windows a killed process leaves its socket file behind, which nobody answers on.
      if (process.platform !== 'win32') {
        try {
          unlinkSync(address);
        } catch {
          // Somebody else was faster.
        }
      }
      await pause(RETRY_MS);
    }
  }
}
