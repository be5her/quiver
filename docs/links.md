# Links into Quiver

A `quiver://` link opens Quiver on one view of a project: a request, a table filtered to one customer, a Metabase question with its values, a log search, a pull request's checks, a file's blame at a commit. Right-click a tab and choose **Copy link**, or do the same on the item in a sidebar that has a menu, and paste it wherever the team talks. The link of a tab includes what the tab shows: the view picked, the filter, the query.

```
quiver://open/<target>[/<id>]?repo=<host/owner/name>&<parameters>
quiver://open/mock.server/1f0c9a2b7d3e4f56?repo=github.com/be5her/quiver&view=routes&route=8d2e
quiver://open/db.table/5d2c7e81b0a94f36?repo=github.com/be5her/quiver&table=orders&where=customer_id%20%3D%2055
```

## Which project

Items are committed files, so everyone who has the project has them under the same ids, but its folder is somewhere else on each machine. A link therefore names the project by its git remote (`repo`), and Quiver looks for a folder that has it: the workspace on screen first, then the other open ones, then the recent folders. Quiver asks before it goes to another project than the one on screen, open or not; a project Quiver has never opened gives a message to open its folder first. When none has it and some folders are on a drive or server that cannot be reached, or does not answer for five seconds, the message names them instead; Copy link fails with the same reason rather than giving a link for this machine only. With a fork, the link names the repository it was forked from, as `gh` picks it (the remote marked by `gh repo set-default`, `upstream`, `github`, `origin`, then the first); any remote of a folder counts as a match. The `https`, `ssh` and `git@host:` addresses of a repository are the same one, on Azure DevOps too; a shorthand from someone's own git settings (`insteadOf`) or an alias from their `~/.ssh/config` is not resolved, so a link copied there only matches a folder that uses the same one.

A project without a remote gets `workspace=<id>` instead. That id comes from the folder's path, so such a link only works on the machine it was copied on, and Copy link says so.

An item that was not committed or pulled yet is "not found" for others, like the file it is.

## What links open

| Target | Id | Parameters |
| ------ | -- | ---------- |
| `api.request` | a saved request | `section` (`params`, `headers`, `body`, `auth`, `capture`, `checks`, `settings`, `notes`) |
| `api.request` | | `url`, and `method` (`GET`, `HEAD`): a request that is not saved, filled in and not sent |
| `api.collection`, `api.environment` | the item | |
| `api.graphql.schema` | the request | `view` (`explore`, `sdl`), `type`, `search`; the schema kept on this machine |
| `api.history` | | `search`, `method`, `status` (`2xx` to `5xx`, `failed`, `cancelled`) |
| `api.cookies`, `api.certificates` | | `filter` for the cookies |
| `api.run` | the collection | (its last run on this machine) |
| `api.diff` | the request | (its last two responses kept on this machine) |
| `db.connection` | the connection | (its settings) |
| `db.query` | a saved query | ⏳ |
| `db.query` | | `connection`, `sql`, `database` ⏳ |
| `db.table` | its connection | `table`, `database`, `where`, `sort`, `order` (`asc`, `desc`), `view` (`data`, `structure`) ⏳ |
| `db.redis` | the connection | `pattern`, `key` ⏳ |
| `db.search` | | `query` ⏳ |
| `db.history` | | `search`, `connection`, `outcome` (`ok`, `failed`) |
| `metabase.connection` | the connection | ⏳ |
| `metabase.question` | the connection | `question` (its number), `values` (its parameters) ⏳ |
| `metabase.table` | the connection | `database` and `table` (their numbers), `filters`, `sort` (a field's number), `order`, `page`, `limit` ⏳ |
| `metabase.query` | the connection | `sql`, `database` ⏳ |
| `logs.connection` | the connection | `query`, `filters`, `range` (`5m` to `7d`), `limit` ⏳ |
| `queues.connection` | the connection | (its settings) |
| `queues.destination` | its connection | `destination` (the topic or queue), `view` (`messages`, `produce`, `tail`, `groups`), `from` (`latest`, `earliest`), `limit`, `partition` ⏳ |
| `mock.server` | the server | `view` (`routes`, `requests`, `settings`), `route` (a route's id), `filter` (of the requests) |
| `realtime.connection` | the connection | `view` (`messages`, `headers`, `auth`, `saved`, `settings`), `filter` (of the messages) |
| `mcp.server` | the server | `view` (`tools`, `resources`, `prompts`, `log`, `info`, `settings`) |
| `mcp.recorder` \* | | `filter`, `agent`, `failed=1` |
| `runner.task` | the task | `view` (`output`, `settings`) |
| `runner.script` | the script | |
| `git.pr` | the number | `view` (`conversation`, `checks`, `files`) |
| `git.prs` | | `filter` (`all`, `mine`, `review-requested`) |
| `git.history` | | `commit` |
| `git.branches` | | `filter` |
| `git.blame` | | `path`, `ref` |
| `git.diff` | | `commit`, or `from` and `to`; `path` |
| `env.file` | | `path` (one the sidebar lists), `view` (`keys`, `text`, `compare`, `history`) |
| `env.secrets` | the set | (values masked) |
| `teleport.kube` \* | | `proxy`, `cluster`, `operation` (one that reads), `values` (its fields) ⏳ |
| `tools.tool` \* | the tool | `input`, `options` |
| `shell.settings` \* | | `section` (`appearance`, `background`, `agents`, `cli`, `network`, `teleport`, `variables`, `about`) |
| `shell.agents` \* | | |

⏳ waits for **Load** (see [below](#what-a-link-may-do)). \* belongs to the app rather than to a project: its link names none, and it opens where you are.

`values` and `options` hold several names in one parameter, `name=value` joined by `&` and encoded as a whole: `values=customer%3DAda%26year%3D2026`. The easiest way to write any of these is to set the tab up and copy its link.

A parameter Quiver does not know is ignored, one with a wrong value is refused. A view the item does not have (consumer groups outside Kafka, saved messages outside a WebSocket) opens it on its usual one.

A tab that already shows exactly what the link says comes to the front. When the open tab of that table, search or filter shows something else, it is left as it is and the link gets a tab beside it. Tabs that hold what you are editing (a saved request, a mock server, a connection, an env file, a pull request's comment, the settings) are opened once: the link only switches their view.

## What a link may do

Any web page can fire a link, so opening one only shows something, and what it brings along may only read. It never sends a request, runs a query, starts a task or a server, saves anything, or connects to a database, a broker, a socket or an MCP server: that takes a click in Quiver.

Tables, queries, keys, logs, Metabase, topics, queues and Kubernetes clusters connect when you open them yourself, to show rows or complete names. Opened by a link they say so and wait for **Load** (running the query, or opening the item from the sidebar, does the same); they still wait after a restart. Typing in a waiting tab, changing its view or opening the query of a waiting table does not load it either. A tab you had loaded already comes up as it is. The Access section of a database connection's settings, which asks Grafana or Teleport what there is, stays folded until you open it. For the same reason these links leave the sidebar where it is: its expanded connections would connect.

Going to another project takes your answer to a question, because it does more than show the item: the tabs and the sidebar you left open there load, a table's rows included, and agents that follow the window work in that project from then on.

What still happens without a click: the Git tabs read with git, and pull requests with `gh`, which asks GitHub.

The text a link carries is held to the rules agents have, so a write is never one click away either:

- SQL and Redis commands have to be reads, and a table's filter one condition. `UPDATE`, `DELETE`, DDL, `FLUSHALL`, a second statement behind a filter and SQLite's `ATTACH` are refused, and so are the functions Quiver knows to do more than read: those that reach another server, open files or schedule something.
- `USE` and Redis' `SELECT` and `HELLO` are refused too: every tab of the connection shares it, so they would change where the others read and write.
- Metabase does not say which engine a database runs on until it is asked, so its SQL has to be a read to every one of them. Only `SELECT` and `WITH` are taken, written in a plain way: strings and names without a backslash, names in backticks or brackets without quotes in them, `-- ` and `/* */` comments that hold no other, a hint of names and numbers at most, and no `#`, `//`, `$$`, `{` or `|>`. Engines do not agree on where the rest ends, so it is refused rather than worked out. So is a word that starts a statement on SQL Server (`select 1 drop table t` is two there), and a file or an address in place of a table. Some harmless queries have no link for it (`like '%\_%'`, for one); Copy link says why.
- Spaces and characters that are not what they look like are refused in SQL: after `--` and a no-break space, MySQL runs what looks like a comment.
- A table's filter runs as soon as the tab loads, so it may only call the usual functions that work something out (`lower`, `date_trunc`, `json_extract`); any other is refused by name. The list is per engine, since a function MySQL has can be one of your own on PostgreSQL. A word of the language, such as `filter`, is taken for one only where it has its place: `filter(5)` could be a function of yours.
- A request that is not saved has to be a `GET` or a `HEAD`, to an http or https address, without headers, a body or credentials. A saved request of any method can be linked to, since the link holds only its id and Send is yours to press.
- A Kubernetes query has to be one of the operations that read, on a cluster you have added.
- `{{variables}}` are refused: they would fill a text someone else wrote with your values, secrets included.
- An env file has to be one of the project's, and its secrets are masked until you show them. The JWT tool takes no token from a link.

**A query can still call a function your database defines itself**, and nothing in the text tells whether that one only reads. (A filter can too in one way: PostgreSQL calls a function of a whole row written as a column, `orders.total`.) Read a query someone sent before you run it, as you would one pasted from a chat. Only a database user with read-only rights is a guarantee.

The waiting tab shows what Load asks for: the filter and the order, the search, the query, the values, how many messages or entries. Copy link applies the same rules, so it never gives a link that would be refused: it says what is in the way, for instance that a request has headers, settings or notes the link would lose, or that a query writes. A link longer than Quiver opens is not copied either.

Links open one after another. One that comes while Quiver asks or says something about another waits for that; of several waiting, the last one opens.

Links are not clickable everywhere: GitHub, for one, shows custom schemes as plain text. There, copy the link, press `Ctrl+K` in Quiver, paste it and press Enter; the browser's address bar and the system's Run box work too. A pasted link opens under the same rules and with the same questions as a clicked one, and the palette says what is wrong with one that is not a link Quiver can open.

## Installing

An installed Quiver registers the scheme: on Windows for your user when it starts, taken back by the uninstaller unless another program has the links by then (an uninstall run as another Windows account cannot reach your registration, and leaves it); on macOS and with the `.deb` as part of the app. An AppImage is not registered with the desktop by itself; a tool that integrates AppImages does it. A development build never registers, nor does a packaged copy started with `--user-data-dir`, so neither takes links away from the installed app.

## For developers

- `packages/core/src/deep-link.ts` knows only what all links share: the shape, the length, the project and the names of remotes.
- Each module declares what its links open in `links` of its `defineModuleUI`, with `linkTarget` from `packages/ui/src/links/links.ts`: a zod schema for its parameters (and `id` for one `find` does not look up), `find` to read the item from a workspace that is not on screen yet and to refuse parameters only it can judge, `open` to show it, and `ofTab` to write the link of an open tab. The name of a target is the type of the tab it opens. A tab adds what it shows with `injectTabLink`, and `DeepLinks.menuItem` is Copy link for a sidebar's menu. The names `repo` and `workspace` are taken. `global` marks a target that belongs to the app instead of a project.
- `packages/core/src/link-text.ts` holds what a link may bring to run: `linkQueryProblem`, `linkFilterProblem` (with `KNOWN_FUNCTIONS`, what a filter may call) and `linkUrlProblem`. A target that takes such a text must ask one of them in `params` or `find`; Copy link runs both too. When what is on screen has no link, the function given to `injectTabLink` returns `{ cannot: 'why' }`.
- SQL for an engine that is not known goes through `readPlainSql` (`packages/core/src/plain-sql.ts`), which takes only what every engine reads the same. When one turns out to read something in it differently, leave that form out there; do not add a reading per engine.
- A tab with a filter or a query opens through `DeepLinks.openTab`, which finds the one that shows the same or opens another, and reads its data with `tabSignal`. A tab with edits in it stays one per item and takes its view from `askedSignal`.
- `src/renderer/src/app/link-opener.ts` does the rest: it parses, checks the id and the parameters, starts loading the code of the view, finds the workspace, reads the item, asks before it switches, restores the workspace's tabs, switches and calls the module.
- The main process gets the link from the command line, a second launch or macOS's `open-url`, keeps it in the host (`Host.openLink`) and shows the window, which takes it with `link.take`. One pasted into the command palette goes to `LinkOpener.openUrl`, which gives it its turn among those.
- On Windows and Linux every click starts a second Quiver, which hands its command line to the first and quits. `src/main/index.ts` therefore holds nothing but that lock; the rest of the main process is in `src/main/boot.ts`, loaded only by the first. Keep imports out of `index.ts`: each is paid on every click.
- A target whose tab or sidebar reaches a server by being shown says `connects`, and its `open` sets `held` on the tab. The tab then disables what it would load (`enabled` of its resources) and shows `HeldNotice`, whose Load clears it. The notice says everything Load would ask with, and no other control of the tab may load while it is held, nor open another tab that does; opening the tab again without `held` clears it too.
- A new target must keep to [what a link may do](#what-a-link-may-do). Add it to the table above and to the list in `src/main/smoke/link-checks.ts`, which opens every one and copies it back.
