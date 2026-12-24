# Smoke test

`npm run smoke` builds the app, starts Electron with `QUIVER_SMOKE=1` and runs every check against local fakes: an echo server, a GraphQL endpoint, WebSocket and SSE servers, a RESP server standing in for Redis, a fake Grafana and a fake VictoriaLogs sharing its log entries, a UDP DNS responder on 127.0.0.1 with a small zone, a fake `tsh` and MCP servers. Nothing outside the machine is touched, user data goes to a temporary folder and Quiver's MCP server listens on a private port, so a Quiver you have open is left alone. The run prints one `PASS` or `FAIL` line per check, a table of checks and time per part, and exits non-zero when a check failed.

Only one smoke runs at a time on a machine. Several at once slow each other down until checks time out, so a run started while another is going, from any checkout or worktree, says which one it waits for and starts when that ends (`scripts/smoke-lock.mjs`). You can keep using the computer meanwhile: the smoke's window lets the real mouse through, never takes the keyboard focus and opens without coming to the front (`settle.ts`); the checks send their input straight to the page. An uncaught exception in the main process ends the run as failed, with its stack, rather than opening Electron's error dialog and waiting for someone to close it; `scripts/smoke-crash.cjs` does the same for an error while the app is still loading. A run that hangs is stopped after 45 minutes (`QUIVER_SMOKE_TIMEOUT_MIN`), one that waits for another run gives up after 3 hours (`QUIVER_SMOKE_MAX_WAIT_MIN`), and stopping `npm run smoke` stops the app it started and lets the next run begin.

## Running part of it

The checks are split into parts, one per module plus `shell` for the app around them and `cli` for the `quiver` command line. While working on a change, run the parts it touches; before committing, run the whole smoke once, because a change in one place can break another.

```
npm run smoke                       every part (CI runs this)
npm run smoke -- db                 the db part only
npm run smoke -- db teleport        several parts
npm run smoke -- git/sync           one section of a part that has them (git, queues, runner)
npm run smoke -- --skip logs,mcp    every part but these
npm run smoke -- db --shots         with the UI checks, screenshots in out/smoke-shots
npm run smoke -- db --shots <dir>   screenshots somewhere else
npm run smoke -- --jobs 1           in one process, printing as it goes
npm run smoke -- --rebuild          builds everything first, also what did not change
npm run smoke -- --slowest          lists the sections and checks that took longest at the end
npm run smoke -- --list             the parts and what each covers
```

Every run first builds what changed since the last build (`scripts/build.mjs`; the main process and the renderer side by side). Then the parts are spread over several Electron processes, one per two processors and at most six, each with its own user data folder, workspace, fakes and ports. The parts in `COST` in `scripts/smoke.mjs` say roughly how long they take, so the processes end at about the same time; `--slowest` shows where the time goes when one grows. Beside other processes a process prints its checks in one piece when it is done, failures at once. A check that fails there runs once more, in one process without the others: on a slow or busy machine a check can run out of patience for no other reason. A process that crashes, or prints nothing for five minutes and is stopped, always fails the run: that is a bug, not a slow machine. A real failure fails again and fails the run; a check that passes alone is listed at the end as such, and one that shows up there again and again wants a condition to wait for. A partial run lists the parts that did not run.

On Windows with a processor that has performance and efficiency cores, the runner moves itself, and so everything it starts, to the performance cores (`scripts/cores.mjs`). Windows gives short background processes to the efficiency cores while nobody uses the computer, and the thousands of git, gh and tsh processes then wait in line for those few: the same run took 460 seconds instead of 126.

A UI check that fails leaves a screenshot of that moment beside the others, `failed-<number>-<check>.png`. The UI checks only run with screenshots (`--shots` or `QUIVER_SMOKE_SHOTS=<dir>`); without them the window only loads for the shell's theme checks, and a part-only run of a module does not open it at all. `QUIVER_SMOKE_MYSQL=mysql://user:pass@host:3306/db` and `QUIVER_SMOKE_POSTGRES=postgres://user:pass@host:5432/db` add checks against a live server to the db part. When starting Electron by hand, `QUIVER_SMOKE_PARTS` and `QUIVER_SMOKE_SKIP` (comma-separated names) pick the parts.

## How it is built

- `index.ts` is the runner. It starts the fixtures, then sets up the core every part relies on: the private MCP port, a workspace in a temporary folder, the active environment `local` (`{{baseUrl}}` is the echo server, `{{token}}` the secret `s3cret`) and an MCP client for that workspace. `PARTS` lists the parts in the order they run.
- `fixtures.ts` starts the local servers; the `fake-*.ts` files are the fakes with more to them. `certs/` holds test-only TLS material for the mutual-TLS server in `fake-network.ts` (see its README).
- `part.ts` holds the contract and small helpers (`until`, `processAlive`, `freePort`, `closeServer`, `runSections`, `defineSections`).
- `settle.ts` is how the UI checks wait. `wait(ms)` returns once the app has settled after the last action: no command running, no timer due within `ms`, no child process just started, no view being loaded, no animation, and nothing changed on the page. It takes at most about `ms`, longer only while a command or a process is still running. `see(expression)` waits until something is on the page and `until(predicate)` until anything holds, however busy the machine is: both return at once when it does, so they are what a check after a process, a file or a server uses. `pause(ms)` really sleeps, for a check that nothing happens.
- `copy-connection.ts` holds the checks for copying a connection to another workspace. The db part runs them; Logs and Metabase copy with the same code.
- `parts/<name>.ts` is one part. Its `run(t)` does the host checks: commands, files on disk and the same features as an agent sees them over MCP. It may return hooks that run later, each in its own phase and in part order: `renderer` once the window has loaded, `ui` with screenshots to drive the window, and `after` once every part's UI is done.
- A part that several people work on at once is split into sections, `parts/<name>/<section>.ts`, each a `SmokeSection` with the same shape as `run`; `parts/<name>.ts` then only lists them, `run: (t) => runSections(t, '<name>', { a, b, ui })`. The sections run in that order, and their hooks are chained in the same order per phase. A section that throws stops the part like any other failure, and the sections after it do not run. Git, the process runner, Queues and MCP (the inspector, then agent permissions) are built this way. Where the sections do not need each other the part is made with `defineSections({ sections: { a, b } })` instead (Git, the runner, Queues): each then runs alone as `part/section`, and a full run may put them in different processes.

The parts of one process run in the same workspace and app, one after another, and which ones share a process changes, so a part may count on what it set up itself but not on another part: run alone, it must still pass. When a check needs something another module makes (a second environment, enough open tabs), the part creates it. Each part's UI starts in the light theme with whatever module was last on screen, so it opens its own module first and turns on the dark theme where a screenshot wants it. If a part throws, its remaining checks are skipped, the failure is reported under its name and the other parts still run.

## Adding checks

Check one thing once, and prefer one check that goes the whole way over one per step: save, use, reopen and delete in a row, and compare the end result, which could not be right if a step before it were wrong. Say in its detail what each step gave, so a failure still names the step. Logic without I/O belongs in a unit test, which takes milliseconds; the smoke is for what needs the host, a real process or the window, and leaves out window details that would be noticed at once and harm nothing. What keeps a secret, a file or a command from an agent or from a pulled change always gets a check. Fakes and fixtures that run a script use `findNode()` from `fake-tsh.ts` (the Node running the smoke) rather than Electron as Node, which Windows can take many seconds to end.

Put a module's checks in its part, next to the related ones: host checks in `run`, UI checks in the `ui` hook. When the part is split into sections, put them in the section for that area (`parts/git/local.ts`, not `parts/git.ts`); a fake only that section needs is started and stopped by the section itself, in its `after` hook, rather than in `fixtures.ts`. A new module gets a new file in `parts/` and an entry in `PARTS`. Then run that part, and the whole smoke before committing. The module's README says what its part covers under "Verified by".
