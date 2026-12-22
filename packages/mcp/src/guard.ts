import type { IncomingMessage, ServerResponse } from 'node:http';

/** A JSON error for a request refused before it reached an endpoint; never cached. */
export function replyJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }).end(JSON.stringify(body));
}

/** The Host values a request to this server may carry: the loopback names on the port it is bound to (port-less only on 80). */
export function allowedHosts(port: number): Set<string> {
  const names = ['127.0.0.1', 'localhost', '[::1]'];
  return new Set([...names.map((name) => `${name}:${port}`), ...(port === 80 ? names : [])]);
}

/**
 * Why a request is refused before any routing, or null when it may go on. Only local programs talk to this
 * server: a Host other than the loopback address and port is DNS rebinding, and an `Origin` header or a
 * `Sec-Fetch-Site` other than `none` (a page sent it, not the address bar) means a web page in a browser.
 */
export function refusal(req: IncomingMessage, hosts: Set<string>): string | null {
  const host = req.headers.host;
  // Node keeps the first of several Host headers and drops the rest; a request with more than one names two servers.
  let hostHeaders = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === 'host') hostHeaders++;
  if (hostHeaders > 1) return 'Requests must carry one Host header';
  if (typeof host !== 'string' || !hosts.has(host.toLowerCase())) return 'Requests must be addressed to 127.0.0.1 or localhost on this port';
  if (req.headers.origin !== undefined) return 'Browser requests are refused';
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'none') return 'Browser requests are refused';
  return null;
}

/** The body, or null as soon as it is over `max` bytes (by its Content-Length, before reading, or while it arrives). */
export function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  if (Number(req.headers['content-length']) > max) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => {
      req.off('data', onData).off('end', onEnd).off('error', onError).off('close', onClose);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        done();
        req.pause();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      done();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err: Error) => {
      done();
      reject(err);
    };
    // The connection went away while the body was arriving.
    const onClose = () => onError(new Error('The request was aborted'));
    req.on('data', onData).on('end', onEnd).on('error', onError).on('close', onClose);
  });
}

/** Connections answered 413: what still arrives on them is dropped, never taken for another request. */
const cutOff = new WeakSet<object>();

/** Whether this request came in on a connection that was already refused for its size; such a request must not run. */
export function onCutOffConnection(req: IncomingMessage): boolean {
  return cutOff.has(req.socket);
}

/** How long a connection refused for its size may still drop what the client sends before it is cut. */
const LINGER_MS = 1000;

/**
 * Answers a body over the cap and closes the connection, so the unread rest is never taken for a next request on a
 * kept-alive socket. Node destroys the socket as soon as an answer with `Connection: close` is sent; with the body
 * still arriving, that resets the connection and the client may never read the answer. So the socket is half-closed
 * instead, what still arrives is dropped, and it is destroyed when the client hangs up or after LINGER_MS.
 */
export function replyTooLarge(req: IncomingMessage, res: ServerResponse, body: unknown): void {
  const socket = req.socket;
  cutOff.add(socket);
  socket.destroySoon = () => {
    socket.end();
    const timer = setTimeout(() => socket.destroy(), LINGER_MS);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  };
  req.resume();
  replyJson(res, 413, body, { connection: 'close' });
}
