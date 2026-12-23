import { BrowserWindow, app, session, type BrowserWindowConstructorOptions, type ClearStorageDataOptions, type Cookie, type Session } from 'electron';
import { QuiverError, SIGN_IN_URL_REFUSED, isSignInUrl, type WebResponse, type WebSessionsApi, type WebSignInOptions } from '@quiver/core';
import { iconPath } from './window';

/** Product tokens Chromium itself sends; the rest (Electron, the app's name) are dropped. */
const BROWSER_TOKENS = new Set(['Mozilla', 'AppleWebKit', 'Chrome', 'Safari']);

/**
 * Chromium's user agent without the Electron and app tokens. Google's sign-in refuses browsers it
 * takes for an embedded web view ("This browser or app may not be secure"), and that is how it tells.
 */
export function browserUserAgent(ua: string = app.userAgentFallback): string {
  return ua.replace(/\s+([^\s/()]+)\/\S+/g, (token, name: string) => (BROWSER_TOKENS.has(name) ? token : '')).trim();
}

/**
 * Every kind of storage a page can keep in a session. Named rather than left out: "everything" makes Chromium also go
 * through browsing data Quiver's sessions never hold (ad measurement, shared storage), which takes it 2 to 12 seconds
 * and had every sign-out wait for it.
 */
const STORAGES: NonNullable<ClearStorageDataOptions['storages']> = ['cookies', 'filesystem', 'indexdb', 'localstorage', 'shadercache', 'serviceworkers', 'cachestorage'];

/** The window title for a page at `url`: what the window is for and the origin it shows, as there is no address bar. */
function titleFor(title: string, url: string): string {
  try {
    const { origin } = new URL(url);
    return origin && origin !== 'null' ? `${title} — ${origin}` : title;
  } catch {
    return title;
  }
}

/**
 * What every sign-in window, and every popup it (or a popup of it) opens, is held to: it shows only https, or http on
 * this machine (see `isSignInUrl`), whether the page navigates, a server redirects (which `will-navigate` does not see)
 * or a popup opens; a popup may start at about:blank and nothing else. The title says which origin is shown, set before
 * the first load and on every navigation, and a page cannot change it, so a look-alike page can be told apart.
 */
function guardWindow(win: BrowserWindow, options: { title: string; url: string; popup: (parent: BrowserWindow, url: string) => BrowserWindowConstructorOptions; onPopupClosed: () => void }): void {
  win.setTitle(titleFor(options.title, options.url));
  win.on('page-title-updated', (event) => event.preventDefault());
  const refuse = (event: { preventDefault(): void }, url: string) => {
    if (!isSignInUrl(url)) event.preventDefault();
  };
  win.webContents.on('will-navigate', refuse);
  win.webContents.on('will-redirect', refuse);
  // Frames inside the page too (an iframe that navigates itself): the same rule, with the empty documents a page
  // builds its own frames from.
  win.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && (event.url === 'about:blank' || event.url === 'about:srcdoc')) return;
    refuse(event, event.url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url !== 'about:blank' && !isSignInUrl(url)) return { action: 'deny' };
    return { action: 'allow', overrideBrowserWindowOptions: options.popup(win, url) };
  });
  win.webContents.on('did-navigate', (_event, url) => {
    if (!win.isDestroyed()) win.setTitle(titleFor(options.title, url));
  });
  win.webContents.on('did-create-window', (child, details) => {
    guardWindow(child, { ...options, url: details.url });
    child.on('closed', options.onPopupClosed);
  });
}

/**
 * Persistent sessions for services that sign in through a web page (Grafana with Google SSO).
 * Each partition is its own cookie jar under the app's data folder, so nothing lands in a project.
 * The sign-in window runs remote pages sandboxed, without the preload, and grants no permissions.
 */
export class ElectronWebSessions implements WebSessionsApi {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, { win: BrowserWindow; outcome: Promise<boolean> }>();

  constructor(private readonly options: { show: boolean }) {}

  private get(partition: string): Session {
    let ses = this.sessions.get(partition);
    if (!ses) {
      ses = session.fromPartition(partition);
      ses.setUserAgent(browserUserAgent());
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      ses.setPermissionCheckHandler(() => false);
      // A sign-in page has nothing to save on this machine: a download it (or a popup of it) starts is cancelled.
      ses.on('will-download', (event, item) => {
        event.preventDefault();
        item.cancel();
      });
      this.sessions.set(partition, ses);
    }
    return ses;
  }

  signIn(options: WebSignInOptions): Promise<boolean> {
    const open = this.pending.get(options.partition);
    if (open && !open.win.isDestroyed()) {
      // A window that waits to be revealed stays hidden; whoever started it decides when it shows.
      if (this.options.show && open.win.isVisible()) {
        open.win.show();
        open.win.focus();
      }
      return open.outcome;
    }

    if (!isSignInUrl(options.url)) {
      return Promise.reject(new QuiverError('INVALID_INPUT', SIGN_IN_URL_REFUSED, { url: options.url, reason: 'sign-in-not-https' }));
    }
    const parent = BrowserWindow.getFocusedWindow() ?? undefined;
    const webPreferences = { session: this.get(options.partition), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false };
    const win = new BrowserWindow({
      width: 520,
      height: 720,
      title: titleFor(options.title, options.url),
      show: false,
      parent,
      autoHideMenuBar: true,
      icon: process.platform === 'darwin' ? undefined : iconPath,
      webPreferences,
    });
    // A hidden-first window shows only when the sign-in waits for the user (see `reveal`).
    if (this.options.show && !options.reveal) win.once('ready-to-show', () => win.show());

    const outcome = new Promise<boolean>((resolve, reject) => {
      let settled = false;
      let checking = false;
      let committed = false;
      const settle = (ok: boolean, error?: Error) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        if (revealTimer) clearTimeout(revealTimer);
        options.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(options.partition);
        void this.get(options.partition).cookies.flushStore().catch(() => {});
        if (error) reject(error);
        else resolve(ok);
        // A hidden-first window nobody saw is destroyed, not closed: its page cannot veto that with beforeunload and leave
        // an invisible window behind. A window the user saw closes normally, letting its page finish what it was doing.
        if (!win.isDestroyed()) {
          if (options.reveal && !win.isVisible()) win.destroy();
          else win.close();
        }
      };
      const check = async (url: string) => {
        if (settled || checking || !url) return;
        checking = true;
        try {
          if (await options.done(url)) settle(true);
        } catch {
          // Not there yet; the next page that loads is checked again.
        } finally {
          checking = false;
        }
      };

      win.on('closed', () => {
        clearInterval(poll);
        settle(false);
      });
      const onAbort = () => settle(false);
      if (options.signal?.aborted) queueMicrotask(onAbort);
      else options.signal?.addEventListener('abort', onAbort, { once: true });
      // Not done in time: the page waits for the user. Show it if that is allowed now, else give up quietly. The time
      // counts from when a page finished loading, so a slow network or redirect chain is not mistaken for a page that
      // waits; while a page loads, only a much longer wait (five times as long) counts as waiting.
      let revealed = false;
      let revealTimer: ReturnType<typeof setTimeout> | null = null;
      const armReveal = (ms: number) => {
        if (!options.reveal || revealed || settled) return;
        if (revealTimer) clearTimeout(revealTimer);
        revealTimer = setTimeout(() => {
            if (settled || win.isDestroyed()) return;
            const reveal = options.reveal!;
            let allowed = false;
            try {
              allowed = reveal.allowed();
            } catch {
              allowed = false;
            }
            if (!allowed) return settle(false);
            revealed = true;
            if (this.options.show) {
              win.show();
              win.focus();
              // A popup the page opened while hidden is shown with it, or the page would wait for a window nobody sees.
              for (const child of win.getChildWindows()) child.show();
            }
            try {
              reveal.onReveal?.();
            } catch {
              // the window is shown either way
            }
          }, ms);
      };
      const loadingMs = (options.reveal?.afterMs ?? 0) * 5;
      armReveal(loadingMs);
      // Identity providers open popups (Google's sign-in button does) and post the outcome back to the
      // page that opened them, so a popup gets a window of its own, sandboxed the same way, held to the same
      // addresses and title (and so are its own popups), and closed with this one.
      guardWindow(win, {
        title: options.title,
        url: options.url,
        popup: (opener, url) => ({ parent: opener, title: titleFor(options.title, url), show: this.options.show && opener.isVisible(), autoHideMenuBar: true, icon: process.platform === 'darwin' ? undefined : iconPath, webPreferences }),
        // A popup that signs the page in without the page navigating (a posted message) is still noticed.
        onPopupClosed: () => void check(win.isDestroyed() ? '' : win.webContents.getURL()),
      });
      win.webContents.on('did-navigate', (_event, url) => {
        committed = true;
        void check(url);
      });
      if (options.reveal) {
        const idleMs = options.reveal.afterMs;
        win.webContents.on('did-start-loading', () => armReveal(loadingMs));
        win.webContents.on('did-stop-loading', () => armReveal(idleMs));
      }
      win.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => isMainFrame && void check(url));
      // A page can still report that it finished while its window closes, and by then there is nothing left to ask.
      const page = win.webContents;
      const checkPage = () => {
        if (!settled && !page.isDestroyed()) void check(page.getURL());
      };
      page.on('did-finish-load', checkPage);
      win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
        // Only an address that never loads is an error; -3 is an aborted load, which redirects produce.
        if (isMainFrame && !committed && code !== -3) settle(false, new Error(`Could not open ${url}: ${description}`));
      });
      // A sign-in that finishes without a navigation this window sees (a single-page app that only
      // swaps its view, a popup that posted back) is caught by looking again every couple of seconds.
      const poll = setInterval(() => {
        if (settled || win.isDestroyed()) return clearInterval(poll);
        if (committed) checkPage();
      }, 2000);
      void win.loadURL(options.url).catch(() => {});
    });
    this.pending.set(options.partition, { win, outcome });
    return outcome;
  }

  async fetch(partition: string, url: string, init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; binary?: boolean } = {}): Promise<WebResponse> {
    const controller = new AbortController();
    const timeoutMs = init.timeoutMs ?? 60_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.get(partition).fetch(url, { method: init.method ?? 'GET', headers: init.headers, body: init.body, signal: controller.signal });
      const headers = Object.fromEntries(res.headers);
      if (init.binary) return { status: res.status, headers, text: '', bytes: new Uint8Array(await res.arrayBuffer()) };
      return { status: res.status, headers, text: await res.text() };
    } catch (err) {
      if (controller.signal.aborted) throw new Error(`${url} did not answer within ${Math.round(timeoutMs / 1000)} s`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async cookie(partition: string, url: string, name: string): Promise<string | null> {
    const [found] = await this.get(partition).cookies.get({ url, name });
    return found?.value ?? null;
  }

  async keepCookie(partition: string, url: string, name: string, maxAgeS: number): Promise<boolean> {
    const cookies = this.get(partition).cookies;
    // A server that upgrades http to https sets a Secure cookie, which Chromium only matches on the https address.
    const urls = url.startsWith('http:') ? [url, `https:${url.slice('http:'.length)}`] : [url];
    let at = url;
    let found: Cookie | undefined;
    for (const candidate of urls) {
      [found] = await cookies.get({ url: candidate, name });
      at = candidate;
      if (found) break;
    }
    if (!found) return false;
    if (!found.session) return true;
    // Set again with an expiry, which is what makes Chromium write it to disk; a host-only cookie stays host-only.
    await cookies.set({
      url: at,
      name: found.name,
      value: found.value,
      domain: found.hostOnly ? undefined : found.domain,
      path: found.path,
      secure: found.secure,
      httpOnly: found.httpOnly,
      sameSite: found.sameSite,
      expirationDate: Date.now() / 1000 + maxAgeS,
    });
    await cookies.flushStore();
    return true;
  }

  async clear(partition: string): Promise<void> {
    const open = this.pending.get(partition);
    if (open && !open.win.isDestroyed()) open.win.close();
    const ses = this.get(partition);
    await Promise.all([ses.clearStorageData({ storages: STORAGES }), ses.clearCache(), ses.clearAuthCache()]);
  }
}
