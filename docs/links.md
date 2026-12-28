# Links into Quiver

A `quiver://` link opens Quiver on one item of a project: a request, a mock server's route, a pull request, a file's blame at a commit. Right-click a tab and choose **Copy link**, or do the same on the item in a sidebar that has a menu, and paste it wherever the team talks. The link of a tab includes what the tab shows, such as the view picked.

```
quiver://open/<target>[/<id>]?repo=<host/owner/name>&<parameters>
quiver://open/mock.server/1f0c9a2b7d3e4f56?repo=github.com/be5her/quiver&view=routes&route=8d2e
```

## Which project

Items are committed files, so everyone who has the project has them under the same ids, but its folder is somewhere else on each machine. A link therefore names the project by its git remote (`repo`), and Quiver looks for a folder that has it: the workspace on screen first, then the other open ones, then the recent folders. A recent folder is opened only after you say so; a project Quiver has never opened gives a message to open its folder first. With a fork, the link names the repository it was forked from, as `gh` picks it (the remote marked by `gh repo set-default`, `upstream`, `github`, `origin`, then the first); any remote of a folder counts as a match.

A project without a remote gets `workspace=<id>` instead. That id comes from the folder's path, so such a link only works on the machine it was copied on, and Copy link says so.

An item that was not committed or pulled yet is "not found" for others, like the file it is.

## What links open

| Target | Id | Parameters |
| ------ | -- | ---------- |
| `api.request`, `api.collection`, `api.environment` | the item | |
| `db.connection` | the connection | its settings; nothing connects |
| `db.query` | a saved query | |
| `mock.server` | the server | `view` (`routes`, `requests`, `settings`), `route` (a route's id) |
| `realtime.connection` | the connection | `view` (`messages`, `headers`, `auth`, `saved`, `settings`) |
| `mcp.server` | the server | `view` (`tools`, `resources`, `prompts`, `log`, `info`, `settings`) |
| `queues.connection` | the connection | its settings |
| `queues.destination` | its connection | `destination` (the topic or queue), `view` (`messages`, `produce`, `tail`, `groups`) |
| `runner.task` | the task | `view` (`output`, `settings`) |
| `runner.script` | the script | |
| `git.pr` | the number | |
| `git.prs` | | `filter` (`all`, `mine`, `review-requested`) |
| `git.blame` | | `path`, `ref` |
| `git.diff` | | `commit`, or `from` and `to`; `path` |

A parameter Quiver does not know is ignored, one with a wrong value is refused.

## What a link may do

Any web page can fire a link, so opening one only shows something. It never sends a request, runs a query, starts a task or a server, connects to a socket or an MCP server, or saves anything: that takes a click in Quiver. What a tab reads when you open it from the sidebar it reads from a link too (git and `gh` for the Git tabs, the messages of a Kafka topic, which a peek leaves in place). Links carry no text that would be run, such as SQL; views that run on opening (logs, tables, Metabase, schema search) have no links yet for that reason.

Links are not clickable everywhere: GitHub, for one, shows custom schemes as plain text. There, paste the link into the browser's address bar or the system's Run box.

## Installing

An installed Quiver registers the scheme: on Windows for your user when it starts, taken back by the uninstaller; on macOS and with the `.deb` as part of the app. An AppImage is not registered with the desktop by itself; a tool that integrates AppImages does it. A development build never registers, nor does a packaged copy started with `--user-data-dir`, so neither takes links away from the installed app.

## For developers

- `packages/core/src/deep-link.ts` knows only what all links share: the shape, the length, the project and the names of remotes.
- Each module declares what its links open in `links` of its `defineModuleUI`, with `linkTarget` from `packages/ui/src/links/links.ts`: a zod schema for its parameters, `find` to read the item, `open` to show it, and `ofTab` to write the link of an open tab. The name of a target is the type of the tab it opens. A tab adds what it shows with `injectTabLink`, and `DeepLinks.menuItem` is Copy link for a sidebar's menu. The names `repo` and `workspace` are taken.
- `src/renderer/src/app/link-opener.ts` does the rest: it parses, finds the workspace, waits for its tabs to be restored and calls the module.
- The main process (`src/main/index.ts`) gets the link from the command line, a second launch or macOS's `open-url`, keeps it in the host (`Host.openLink`) and shows the window, which takes it with `link.take`.
- A new target must keep to [what a link may do](#what-a-link-may-do). Add it to the table above and to the list in `src/main/smoke/link-checks.ts`, which opens every one and copies it back.
