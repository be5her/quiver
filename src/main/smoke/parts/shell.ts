import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { app, session, type BrowserWindow } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_PALETTE, resolvePalette } from '@quiver/core';
import type { BackgroundStatus, UpdateState } from '@quiver/core';
import { externalUrlRefused } from '../../external';
import { loginItemCalls } from '../fake-login-item';
import { linkHostChecks, linkUiChecks } from '../link-checks';
import { closeServer, definePart, outcomeOf, until } from '../part';

/** A host nothing resolves: where a page in a sign-in window tries to go. */
const EVIL = 'http://evil.example.invalid';

/**
 * What a hostile sign-in page tries, all in one window: a title of its own, a download, popups to a file and to plain
 * http, a popup of its own that asks for no title bar, a tiny size and to stay on top, then leaving for plain http
 * directly and through a redirect, while a frame in it does the same.
 */
const SIGN_IN_PAGES: Record<string, string> = {
  '/': `<!doctype html><title>Fake</title><iframe src="/inner"></iframe><script>
    document.title = 'Totally Google';
    setTimeout(() => {
      const a = Object.assign(document.createElement('a'), { href: '/file', download: 'planted.bin' });
      document.body.appendChild(a);
      a.click();
      window.open('file:///C:/Windows/win.ini');
      window.open('${EVIL}/popup');
      window.open('/child', '', 'frame=no,titleBarStyle=hidden,alwaysOnTop=yes,minWidth=1,minHeight=1,width=20,height=20');
      location.href = '${EVIL}/nav';
      setTimeout(() => (location.href = '/redirect'), 200);
    }, 50);
  </script>`,
  '/inner': `<!doctype html><p>inner</p><script>setTimeout(() => (location.href = '${EVIL}/frame'), 50)</script>`,
  '/child': '<!doctype html><title>Child</title><p>child</p>',
};

export default definePart({
  name: 'shell',
  summary: 'Shell: updater, sign-in windows, background, links out and quiver:// links in, theme, tabs, the activity bar and settings',
  async run(t) {
    const { host, check, run, ws } = t;

    const update = await run<UpdateState>('app.update.check', {}, null);
    check('update: a dev build says it cannot update itself and follows stable', update.supported === false && update.status === 'idle' && update.current === host.api.version && Boolean(update.reason) && update.channel === 'stable', update);
    const gated: Record<string, string | undefined> = {};
    for (const [id, input] of [
      ['app.update.channel', { channel: 'beta' }],
      ['app.update.download', {}],
      ['app.update.install', {}],
      ['app.background.set', { startAtLogin: true, keepRunning: true }],
      ['workspace.reveal', { id: ws.id }],
    ] as const) gated[id] = (await outcomeOf(t, id, input, 'mcp')).code;
    const { updates, background } = host.config.get();
    check(
      'shell: an agent is refused changing the update channel, downloading or installing an update, changing the background settings and opening the file manager',
      Object.entries(gated).every(([id, code]) => code === (id === 'workspace.reveal' ? 'INVALID_INPUT' : 'MUTATION_BLOCKED')) && updates.channel === 'stable' && !background.startAtLogin && !background.keepRunning,
      { gated, updates, background },
    );

    // Sign-in windows show https, or http on this machine, only, and the title names the origin shown, whatever the page
    // does. One window is held to all of it.
    if (host.api.web) {
      const web = host.api.web;
      const server = createServer((req, res) => {
        const url = req.url ?? '/';
        if (url === '/redirect') return void res.writeHead(302, { location: `${EVIL}/landed` }).end();
        if (url === '/file') return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="planted.bin"' }).end('planted');
        res.writeHead(SIGN_IN_PAGES[url] ? 200 : 404, { 'content-type': 'text/html' }).end(SIGN_IN_PAGES[url]);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const windows: BrowserWindow[] = [];
      /** Every attempt to leave for EVIL, and whether the app had stopped it by the time its own listeners ran. */
      const left: { path: string; stopped: boolean }[] = [];
      const onWindow = (_event: unknown, win: BrowserWindow) => {
        windows.push(win);
        // The window is created before the app puts its guard on it, and these have to run after the guard.
        queueMicrotask(() => {
          const note = (e: { url: string; defaultPrevented: boolean }) => {
            if (e.url.startsWith(EVIL)) left.push({ path: e.url.slice(EVIL.length), stopped: e.defaultPrevented });
          };
          win.webContents.on('will-navigate', (e) => note(e));
          win.webContents.on('will-redirect', (e) => note(e));
          win.webContents.on('will-frame-navigate', (e) => note(e));
        });
      };
      const downloads: boolean[] = [];
      const onDownload = (event: { defaultPrevented: boolean }) => void downloads.push(event.defaultPrevented);
      app.on('browser-window-created', onWindow);
      try {
        const pages: string[] = [];
        const outcome = web.signIn({ partition: 'smoke-guard', url: `${base}/`, title: 'Smoke guard', done: (at) => (pages.push(at), false) }).then(String, (err: Error) => err.message);
        // After the sign-in set up its session, so the app's own handler has decided by the time this one runs.
        session.fromPartition('smoke-guard').on('will-download', onDownload);
        const tried = await until(() => ['/nav', '/landed', '/frame'].every((p) => left.some((l) => l.path === p)) && downloads.length > 0 && windows[1]?.webContents.getURL() === `${base}/child`);
        const refused = await web.signIn({ partition: 'smoke-guard-http', url: `${EVIL}/login`, title: 'Smoke guard', done: () => false }).then(String, (err: Error) => err.message);
        check(
          'sign-in window: navigation, redirects, frames and popups to anything but https or loopback http are stopped, and a plain http address is not opened',
          tried && left.every((l) => l.stopped) && windows.length === 2 && pages.length > 0 && pages.every((p) => p.startsWith(base)) && refused.includes('must be https'),
          { tried, left, windows: windows.length, pages, refused },
        );
        const [win, popup] = windows;
        const look = tried && { titles: windows.map((w) => w.getTitle()), onTop: popup.isAlwaysOnTop(), titleBar: popup.getBounds().height > popup.getContentBounds().height, wide: popup.getBounds().width >= 300 };
        check(
          'sign-in window: the title names the origin whatever the page sets, a popup keeps its title bar and size whatever the page asks for, and a download is cancelled',
          look !== false && look.titles.every((title) => title === `Smoke guard — ${base}`) && !look.onTop && look.titleBar && look.wide && downloads.every(Boolean),
          { look, downloads },
        );
        // Closing the window while its popup is open: the popup closes with the page that opened it already gone, which must
        // not throw in the main process. Chromium only asks about leaving a page the user did something on: `true` counts as that.
        await win.webContents.executeJavaScript(`addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'stay'; }); document.body.click()`, true);
        win.close();
        const gone = await until(() => windows.every((w) => w.isDestroyed()));
        for (const w of windows) if (!w.isDestroyed()) w.destroy();
        const result = await outcome;
        check('sign-in window: closing it ends the sign-in and closes its popup, though the page asks to stay', gone && result === 'false', { gone, result });
      } finally {
        app.off('browser-window-created', onWindow);
        session.fromPartition('smoke-guard').off('will-download', onDownload);
        for (const w of windows) if (!w.isDestroyed()) w.destroy();
        await closeServer(server);
        await web.clear('smoke-guard').catch(() => {});
      }
    }

    // Startup & background, through a recorder in place of the login item: the smoke never registers a real one.
    {
      const on = await run<BackgroundStatus>('app.background.set', { startAtLogin: true, keepRunning: true }, null);
      const registered = loginItemCalls.at(-1);
      const onDisk = JSON.parse(await fs.readFile(path.join(host.api.dataDir ?? '', 'config.json'), 'utf8')) as { background?: unknown };
      await run('app.background.set', { startAtLogin: false, keepRunning: false }, null);
      const removed = loginItemCalls.at(-1);
      check(
        'background: Start at login registers a login item that starts hidden and turning it off removes it, and both settings are saved in the global config',
        on.startAtLogin && on.keepRunning && JSON.stringify(onDisk.background) === JSON.stringify({ startAtLogin: true, keepRunning: true }) &&
          (process.platform === 'linux'
            ? registered?.kind === 'autostart' && Boolean(registered.entry?.includes(' --hidden\n')) && removed?.kind === 'autostart' && removed.entry === null
            : registered?.kind === 'settings' && registered.openAtLogin && registered.args.join() === '--hidden' && removed?.kind === 'settings' && !removed.openAtLogin),
        { on, onDisk: onDisk.background, registered, removed },
      );
    }

    await linkHostChecks(t);

    return {
      renderer: async (win) => {
        // The page has the host bridge, so it never leaves the app's own page, and a file: link (which could start a
        // program) is not handed to the system, whether the page opens it or an anchor navigates to it.
        const [opened, navigated] = ['open', 'navigation'].map((how) => pathToFileURL(path.join(os.tmpdir(), `quiver-smoke-refused-${how}.txt`)).href);
        const appUrl = win.webContents.getURL();
        await win.webContents.executeJavaScript(`void window.open(${JSON.stringify(opened)}, '_blank', 'noopener'); location.href = ${JSON.stringify(navigated)}`);
        const refused = await until(() => externalUrlRefused(opened) && externalUrlRefused(navigated));
        check('links: a file: URL the page opens or navigates to is refused, and the window stays on the app', refused && win.webContents.getURL() === appUrl, { refused, url: win.webContents.getURL() });

        const accent = () => win.webContents.executeJavaScript(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()`) as Promise<string>;
        const mode = (await win.webContents.executeJavaScript(`document.documentElement.classList.contains('dark')`)) ? 'dark' : 'light';
        const before = await accent();
        await run('config.update', { patch: { palette: 'signal-blue' } }, null);
        const recoloured = await until(async () => (await accent()) === resolvePalette('signal-blue')[mode].accent);
        await run('config.update', { patch: { palette: DEFAULT_PALETTE } }, null);
        check('theme: the default palette applies, and one saved in the config recolours the running UI', before === resolvePalette(DEFAULT_PALETTE)[mode].accent && recoloured, { mode, before, recoloured });
      },
      ui: async (u) => {
        const { win, js, wait, see, shot } = u;
        const titles = () => js(`[...document.querySelectorAll('[data-testid=tab]')].map((t) => t.getAttribute('data-title'))`) as Promise<string[]>;
        const rightClick = (selector: string) =>
          js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 })); })()`);
        const pick = async (item: string) => {
          await see(`!!document.querySelector('[data-testid=${item}]')`);
          await js(`document.querySelector('[data-testid=${item}]').click()`);
        };
        const at = (x: number, y: number) => ({ x: Math.round(x), y: Math.round(y) });
        const press = (type: 'mouseDown' | 'mouseUp', x: number, y: number, button: 'left' | 'middle') => win.webContents.sendInputEvent({ type, ...at(x, y), button, clickCount: 1 });
        const move = (x: number, y: number) => win.webContents.sendInputEvent({ type: 'mouseMove', ...at(x, y) });

        await js(`document.querySelector('[data-testid=activity-item][data-drag-id=api]').click()`);
        for (const name of ['shell tab 1', 'shell tab 2', 'shell tab 3', 'shell tab 4']) {
          await run('api.request.create', { name, url: '{{baseUrl}}/tabs' }, ws.id);
          const row = `[...document.querySelectorAll('[role=button]')].find((r) => r.textContent.includes(${JSON.stringify(name)}))`;
          await see(`!!${row}`);
          await js(`${row}.click()`);
          await see(`!!document.querySelector('[data-testid=tab][data-title=${JSON.stringify(name)}]')`);
        }
        // Dragging a tab with the mouse reorders the strip, and the order is saved with the workspace.
        await js(`document.querySelector('[data-testid=tab]').parentElement.scrollLeft = 0`);
        await wait(300);
        const before = await titles();
        const rects = (await js(`[...document.querySelectorAll('[data-testid=tab]')].map((t) => { const r = t.getBoundingClientRect(); return { x: r.left + 16, right: r.right, y: r.top + r.height / 2 }; })`)) as { x: number; right: number; y: number }[];
        const [from, to] = [rects[0], rects[2].right - 4];
        move(from.x, from.y);
        press('mouseDown', from.x, from.y, 'left');
        for (let step = 1; step <= 8; step++) {
          win.webContents.sendInputEvent({ type: 'mouseMove', ...at(from.x + ((to - from.x) * step) / 8, from.y), button: 'left', modifiers: ['leftbuttondown'] });
          await wait(30);
        }
        const marker = await see(`!!document.querySelector('[data-testid=tab-drop-marker]')`);
        await shot('24g-tab-drag-light');
        press('mouseUp', to, from.y, 'left');
        const order = [before[1], before[2], before[0], ...before.slice(3)];
        const dragged = await until(async () => {
          const saved = await run<{ value: { tabs: { title: string }[] } | null }>('workspace.state.get', { key: 'ui.tabs' }, ws.id);
          return [await titles(), saved.value?.tabs.map((tab) => tab.title)].every((list) => JSON.stringify(list) === JSON.stringify(order));
        });
        check('ui: dragging a tab past its neighbours reorders the tabs and saves the order', marker && dragged, { before, after: await titles(), marker });

        // A middle click closes the tab under the pointer; the scrollable strip must not start the browser's autoscroll instead.
        await js(`document.querySelector('[data-testid=tab]').parentElement.scrollLeft = 0`);
        await wait(100);
        const first = (await js(`(() => { const r = document.querySelector('[data-testid=tab]').getBoundingClientRect(); return { x: r.left + 24, y: r.top + r.height / 2 }; })()`)) as { x: number; y: number };
        move(first.x, first.y);
        press('mouseDown', first.x, first.y, 'middle');
        await wait(50);
        press('mouseUp', first.x, first.y, 'middle');
        const middle = await until(async () => JSON.stringify(await titles()) === JSON.stringify(order.slice(1)));
        await rightClick(`[data-testid=tab][data-title=${JSON.stringify(order[1])}]`);
        await pick('tab-menu-close-others');
        const others = await until(async () => JSON.stringify(await titles()) === JSON.stringify([order[1]]));
        check('ui: a middle click closes a tab, and Close Others in its menu leaves only the clicked one', middle && others, { order, middle, left: await titles() });

        // The activity bar: right-click to hide modules (VS Code's ticked list) and to bring them back.
        const modules = () => js(`[...document.querySelectorAll('[data-testid=activity-item]')].map((b) => b.getAttribute('data-drag-id'))`) as Promise<string[]>;
        const all = await modules();
        await rightClick('[data-testid=activity-item]');
        await pick(`activity-menu-${all[1]}`);
        const hidden = await until(async () => !(await modules()).includes(all[1]) && host.config.get().activityBar.hidden.join() === all[1]);
        await rightClick('[data-testid=activity-bar]');
        await pick('activity-menu-reset');
        const back = await until(async () => JSON.stringify(await modules()) === JSON.stringify(all) && host.config.get().activityBar.hidden.length === 0);
        check('ui: unticking a module in the activity bar menu hides it and keeps that in the config, and Reset brings it back', all.length > 2 && hidden && back, { all, hidden, back });

        await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true }))`);
        const version = await see(`!!document.querySelector('[data-testid=about-version]')?.textContent.includes(${JSON.stringify(host.api.version)})`);
        const sections = (await js(`[['[data-testid=settings-nav-item]', 'data-section'], ['[data-settings-section]', 'data-settings-section']].map(([s, a]) => [...document.querySelectorAll(s)].map((e) => e.getAttribute(a)).join())`)) as string[];
        check('ui: Settings opens with a section for each entry of its navigation, and About shows the running version', version && sections[0].includes('agents') && sections[0] === sections[1], { version, sections });
        await js(`document.querySelector('[data-testid=palette-option][data-palette=ember]').click()`);
        const ember = await until(() => host.config.get().palette === 'ember');
        const painted = await see(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === (document.documentElement.classList.contains('dark') ? '${resolvePalette('ember').dark.accent}' : '${resolvePalette('ember').light.accent}')`);
        await js(`document.querySelector('[data-testid=settings-keep-running] input').click()`);
        const keeps = await until(() => host.config.get().background.keepRunning);
        check('ui: a palette clicked in Settings applies at once, and it and Keep running are saved', ember && painted && keeps, { ember, painted, keeps });
        await js(`document.documentElement.classList.add('dark')`);
        await wait(200);
        await shot('27-settings-palette-ember-dark');
        await js(`document.documentElement.classList.remove('dark')`);
        await run('config.update', { patch: { palette: DEFAULT_PALETTE } }, null);
        await run('app.background.set', { keepRunning: false }, null);

        await linkUiChecks(t, u);
      },
    };
  },
});
