# Links into Quiver

A `quiver://` link opens Quiver on one item of a project: a request, a mock server's route, a pull request, a file's blame at a commit. Right-click a tab and choose **Copy link**, or do the same on the item in a sidebar that has a menu, and paste it wherever the team talks. The link of a tab includes what the tab shows, such as the view picked.

```
quiver://open/<target>[/<id>]?repo=<host/owner/name>&<parameters>
quiver://open/mock.server/1f0c9a2b7d3e4f56?repo=github.com/be5her/quiver&view=routes&route=8d2e
```

## Which project

Items are committed files, so everyone who has the project has them under the same ids, but its folder is somewhere else on each machine. A link therefore names the project by its git remote (`repo`), and Quiver looks for a folder that has it: the workspace on screen first, then the other open ones, then the recent folders. Quiver asks before it goes to another project than the one on screen, open or not; a project Quiver has never opened gives a message to open its folder first. When none has it and some folders are on a drive or server that cannot be reached, or does not answer for five seconds, the message names them instead; Copy link fails with the same reason rather than giving a link for this machine only. With a fork, the link names the repository it was forked from, as `gh` picks it (the remote marked by `gh repo set-default`, `upstream`, `github`, `origin`, then the first); any remote of a folder counts as a match. The `https`, `ssh` and `git@host:` addresses of a repository are the same one, on Azure DevOps too; a shorthand from someone's own git settings (`insteadOf`) or an alias from their `~/.ssh/config` is not resolved, so a link copied there only matches a folder that uses the same one.

A project without a remote gets `workspace=<id>` instead. That id comes from the folder's path, so such a link only works on the machine it was copied on, and Copy link says so.

An item that was not committed or pulled yet is "not found" for others, like the file it is.

## What links open

| Target | Id | Parameters |
| ------ | -- | ---------- |
| `api.request`, `api.collection`, `api.environment` | the item | |
| `db.connection` | the connection | (its settings) |
| `db.query` | a saved query | (waits for Load) |
| `mock.server` | the server | `view` (`routes`, `requests`, `settings`), `route` (a route's id) |
| `realtime.connection` | the connection | `view` (`messages`, `headers`, `auth`, `saved`, `settings`) |
| `mcp.server` | the server | `view` (`tools`, `resources`, `prompts`, `log`, `info`, `settings`) |
| `queues.connection` | the connection | (its settings) |
| `queues.destination` | its connection | `destination` (the topic or queue), `view` (`messages`, `produce`, `tail`, `groups`); waits for Load |
| `runner.task` | the task | `view` (`output`, `settings`) |
| `runner.script` | the script | |
| `git.pr` | the number | |
| `git.prs` | | `filter` (`all`, `mine`, `review-requested`) |
| `git.blame` | | `path`, `ref` |
| `git.diff` | | `commit`, or `from` and `to`; `path` |

A parameter Quiver does not know is ignored, one with a wrong value is refused. A view the item does not have (consumer groups outside Kafka, saved messages outside a WebSocket) opens it on its usual one.

## What a link may do

Any web page can fire a link, so opening one only shows something. It never sends a request, runs a query, starts a task or a server, saves anything, or connects to a database, a broker, a socket or an MCP server: that takes a click in Quiver.

A saved query, a topic and a queue connect when you open them yourself, to complete names or show messages. Opened by a link they say so and wait for **Load** (running the query, or opening the item from the sidebar, does the same); they still wait after a restart. A tab you had loaded already comes up as it is. The Access section of a database connection's settings, which asks Grafana or Teleport what there is, stays folded until you open it. For the same reason these links leave the sidebar where it is: its expanded connections would connect.

Going to another project takes your answer to a question, because it does more than show the item: the tabs and the sidebar you left open there load, a table's rows included, and agents that follow the window work in that project from then on.

What still happens without a click: the Git tabs read with git, and pull requests with `gh`, which asks GitHub.

Links carry no text that would be run, such as SQL; views that run on opening (logs, tables, Metabase, schema search) have no links yet for that reason.

Links open one after another. One that comes while Quiver asks or says something about another waits for that; of several waiting, the last one opens.

Links are not clickable everywhere: GitHub, for one, shows custom schemes as plain text. There, copy the link, press `Ctrl+K` in Quiver, paste it and press Enter; the browser's address bar and the system's Run box work too. A pasted link opens under the same rules and with the same questions as a clicked one, and the palette says what is wrong with one that is not a link Quiver can open.

## Installing

An installed Quiver registers the scheme: on Windows for your user when it starts, taken back by the uninstaller unless another program has the links by then (an uninstall run as another Windows account cannot reach your registration, and leaves it); on macOS and with the `.deb` as part of the app. An AppImage is not registered with the desktop by itself; a tool that integrates AppImages does it. A development build never registers, nor does a packaged copy started with `--user-data-dir`, so neither takes links away from the installed app.

## For developers

- `packages/core/src/deep-link.ts` knows only what all links share: the shape, the length, the project and the names of remotes.
- Each module declares what its links open in `links` of its `defineModuleUI`, with `linkTarget` from `packages/ui/src/links/links.ts`: a zod schema for its parameters (and `id` for one `find` does not look up), `find` to read the item from a workspace that is not on screen yet, `open` to show it, and `ofTab` to write the link of an open tab. The name of a target is the type of the tab it opens. A tab adds what it shows with `injectTabLink`, and `DeepLinks.menuItem` is Copy link for a sidebar's menu. The names `repo` and `workspace` are taken.
- `src/renderer/src/app/link-opener.ts` does the rest: it parses, checks the id and the parameters, starts loading the code of the view, finds the workspace, reads the item, asks before it switches, restores the workspace's tabs, switches and calls the module.
- The main process gets the link from the command line, a second launch or macOS's `open-url`, keeps it in the host (`Host.openLink`) and shows the window, which takes it with `link.take`. One pasted into the command palette goes to `LinkOpener.openUrl`, which gives it its turn among those.
- On Windows and Linux every click starts a second Quiver, which hands its command line to the first and quits. `src/main/index.ts` therefore holds nothing but that lock; the rest of the main process is in `src/main/boot.ts`, loaded only by the first. Keep imports out of `index.ts`: each is paid on every click.
- A target whose tab or sidebar reaches a server by being shown says `connects`, and its `open` sets `held` on the tab. The tab then disables what it would load (`enabled` of its resources) and shows `HeldNotice`, whose Load clears it; opening the tab again without `held` clears it too.
- A new target must keep to [what a link may do](#what-a-link-may-do). Add it to the table above and to the list in `src/main/smoke/link-checks.ts`, which opens every one and copies it back.
