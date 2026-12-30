# Metabase

A Metabase server (version 49 or later) through its REST API, signed in with an API key or in a Quiver window with your browser account. The sidebar shows the collections with their saved questions and dashboards, and the databases Metabase knows with their tables. A saved question runs with its parameters, and a native SQL editor completes Metabase's tables and columns. Results come back in the Databases module's grid, and exports go through Metabase.

## How it works

A connection is one JSON file under `.quiver/metabase-connections/`: a name, the Metabase address (a sub-path is kept, query and hash are dropped) and the way it signs in, `browser` or `apikey`. It holds no credentials, so a teammate who pulls it signs in with their own account or adds their own key.

**Connecting.** The connection tab switches between two modes:
- **API key.** Metabase 49 and later let an admin create API keys. The key is stored encrypted on this machine, under `.quiver/local`, and sent as `x-api-key` on every request. The tab says "Key stored on this machine" or "No key on this machine", and never shows the key again once it is saved; Clear removes it.
- **Browser sign-in.** "Sign in" opens Metabase's `/auth/login` page in a separate window, sandboxed the same way as the Logs module's Grafana sign-in, and any SSO Metabase offers works there. Google's sign-in button opens a popup and posts the result back to the page; the popup gets a sandboxed window of its own, closed with the sign-in window. Once Metabase serves a page outside `/auth/` and `/api/user/current` answers (checked on every navigation and every couple of seconds), the window closes and the connection shows who is signed in. The session lives in its own Electron partition, one per Metabase origin, in the app data folder: it is per machine, never in the project, and shared by every connection and workspace that uses that Metabase. Metabase sessions last 14 days by default and need no renewing. After a Google sign-in Metabase sets the session cookie without an expiry (it only gives one when "Remember me" is ticked on its password form), and Electron drops such a cookie when Quiver quits; so once the sign-in succeeds, Quiver sets the cookie again with a 14-day expiry, which keeps the session across restarts. A server that ends the session sooner answers 401, and the connection asks for a sign-in again. "Sign out" ends the session on Metabase (`DELETE /api/session`) and clears the partition.

**Test** asks Metabase who the connection is (`/api/user/current`) and which version it runs, and shows "Signed in as … · Metabase v…". When a request cannot authenticate it fails with a code the views act on:
- `SIGN_IN_REQUIRED`: a browser connection with no session on this machine. The views offer "Sign in to Metabase".
- `AUTH_REQUIRED`: an API key connection with no key on this machine, or one whose stored key was set for another address (`details.reason: "secret-unbound"`, see Storage).
- `AUTH_FAILED`: Metabase refused the key (401 or 403), because it was revoked or mistyped.

For the last two the views offer to open the connection, where the key is set. Other failures show Metabase's own message.

**Questions and dashboards.** The sidebar's Collections branch is Metabase's collection tree, from "Our analytics" down, loaded as you expand it; each collection lists its sub-collections, saved questions and dashboards. Opening a question shows its parameters as inputs (text, number or date, by the parameter's type) and runs it once. Run sends the values with each parameter's own target, the way Metabase does, so the question's SQL or MBQL runs on Metabase with your permissions. The values are kept with the tab. A dashboard expands to the questions on it, and each one runs as a plain question: the dashboard's filters are not applied. Metabase returns at most 2000 rows to an interactive run; when it cut the rows the tab says so, and an export gets them all.

**Tables.** A table in the sidebar's Databases branch opens a table tab, which reads the table the way Metabase's own table view does: through the query builder, `POST /api/dataset` with a `type: query` (MBQL) body, not through SQL. It works for users who may only use the query builder and have no native SQL access, with exactly the permissions they have on Metabase; a refusal shows Metabase's own message. The filter bar picks a field, an operator (is, is not, `>`, `≥`, `<`, `≤`, contains, does not contain, starts with, ends with, is null, is not null, is empty, is not empty; the last four take no value) and a value, a number for numeric fields; filters are ANDed and shown as chips, and "Filter by this value" in a cell's context menu adds an `=` filter. Clicking a column header sorts by it, ascending, then descending, then off. Rows come in pages of 50, 100, 500 or 1000, with Prev and Next. The export menu saves every row through the filters and order, not only the page in hand. Filters, order and page are kept with the tab; the rows are not. For those who can run SQL, the SQL button opens a query tab with `SELECT * FROM <table> LIMIT 100`. Browsing a table is not recorded in the history.

**Native queries.** A query tab picks one of Metabase's databases and has a SQL editor that completes the tables and columns from Metabase's metadata for that database (`/api/database/:id/metadata`). Ctrl+Enter runs it through `/api/dataset`. A query tab opens from a database's terminal button in the sidebar, or from a table tab's SQL button. The query runs as the database user Metabase connects with, so a statement that writes can succeed; agents are gated on such statements by the same classification as `db_query_run`. The database and the text are kept in the tab; the result is not, so a restored tab runs again when asked. Each run is recorded in the workspace history under `.quiver/local` with its database, duration and row count or error.

**Exports.** The export menu copies the rows in hand as CSV, JSON or Markdown, or saves every row as CSV, JSON or Excel through Metabase's own export endpoints (`/api/card/:id/query/<format>` for a question, `/api/dataset/<format>` for a native query or a table). Those return every row, up to Metabase's own export limit, formatted as Metabase formats them, and the file goes where the save dialog says.

**Copy to workspace…** in a connection's menu (`metabase.connection.copy`) puts a copy with a new id into another workspace open in Quiver, with a number after its name when that is taken there; with no other one open the item is off and says so. Later changes to one do not reach the other, and the history stays behind. The API key goes along only when its box is ticked: the main process encrypts it again for the other workspace and binds it to the Metabase address, and one not bound to where the connection points here is not copied. The preview the dialog shows carries a fingerprint, which the copy gives back: when the connection or its address changed since, nothing is written (`CONFLICT`), and the key is never copied without one. A browser sign-in is not copied: it belongs to the machine and the Metabase address, so the copy uses the same one.

**Copy link** in a connection's menu, and of every tab, gives a `quiver://` link ([links](../../../../docs/links.md)): a question with the values of its parameters, a table with its filters, order and page, a native query with its SQL. The numbers in it are Metabase's own, so it works for everyone whose connection points at the same Metabase. SQL goes into a link only when it is a `SELECT` or `WITH` written so that every engine Metabase may be connected to reads it the same way, SQL Server included (no backslashes, no comment in a comment, plain names in backticks and brackets); Copy link says what is in the way. Opened by a link, a tab neither signs in nor asks Metabase until **Load**, and a native query runs on Run. A parameter the question does not have is named in a warning.

## Storage

Connections are committed under `.quiver/metabase-connections/` and hold no secret. API keys are encrypted per machine in `.quiver/local` (`metabase-secrets`) and never committed. A key in that file that was not encrypted on this machine (it came with the project, an archive or another machine) is not used and counts as not stored (`hasApiKey` false), and the connection's session says once that it must be entered again; deleting the connection removes it. The native query history is per machine, under `.quiver/local` (`metabase-history`). Browser sign-ins are Electron session partitions in the app data folder, one per Metabase origin. Views refresh on `metabase.changed` when a session, a key or the history changes.

A stored API key is bound on this machine to the origin it was set for: when you set the key in the connection tab (or `metabase.apikey.set` from Quiver or the command line), Quiver records the origin of the connection's address (in `auto-run-approvals.json` in the app data folder, as kind `metabase-secret`, only a SHA-256). Before every request that would carry the key, by anyone, the connection's current origin is compared with it; when it differs the key is not sent and nothing is requested: the call fails with `AUTH_REQUIRED` and `details.reason: "secret-unbound"`, saying the stored API key was saved for a different address and to open the connection and enter it again, and the session check shows the connection signed out with that message, so the views offer to open the connection where the key is set. A pull or an agent's edit that gives the committed connection another address therefore never takes the key along. Saving the new address keeps the old binding; setting the key again binds it to the address the connection has now. The connection tab sends the address it showed with the key (`forUrl`): when the connection was pointed elsewhere meanwhile (a pull, an agent), the key is refused with `CONFLICT` ("This connection's address changed while you were entering the secret (now …)") and neither stored nor sent; from the command line `forUrl` may be left out. Clearing the key or deleting the connection drops the binding, and an agent's `metabase_apikey_set` (mutations allowed) never makes or moves one. Keys stored before Quiver bound them are not bound automatically: each such connection shows the error once ("saved before Quiver recorded the address") until the key is set again. Browser sign-ins are not concerned: their session lives in the partition of the origin itself.

## Agents

An error Metabase answered with has the connection's API key scrubbed where it is built, so no command returns it, `metabase_session` and `metabase_connection_test` among them.

Allowed:
- `metabase_connection_list`, `metabase_connection_get` and `metabase_connection_test`
- `metabase_session`, which says whether this machine can reach the server and as whom
- `metabase_databases` and `metabase_tables`
- `metabase_table_rows`, a page of a table's rows through the query builder, with filters and an order
- `metabase_collections`, `metabase_collection_items` and `metabase_search`
- `metabase_card_get`, `metabase_card_run` (a saved question is a read) and `metabase_dashboard_get`
- `metabase_history_list`

Decided per call:
- `metabase_connection_save`: gated when it gives a connection with a stored API key another `url` (the key would be sent there), or a browser sign-in connection another `url` (your next sign-in would open its page); creating, renaming and other changes are allowed
- `metabase_query_run`: `SELECT`, `SHOW` and `EXPLAIN` work, anything that writes is gated. The database may be a SQL Server, which needs no `;` between statements, so a read that holds a word starting one there (`select 1 drop table t`, `explain delete from t`) is gated as well; as a name, quote the word
- `metabase_export`: exports a question (`cardId`), SQL (`sql`) or a table through filters (`tableId`); gated when it writes a file, or when its SQL writes (by the same rule); without a path it returns CSV or JSON as text. With mutations enabled an agent's file (its name with the extension added) must still be inside the workspace folder, links followed, not a link itself and never under `.git` or `.quiver` (in any spelling Windows opens the same, `.GIT`, `.quiver.`), checked before anything reaches Metabase and before the user is asked; the user exports anywhere

Gated:
- `metabase_signout`, which ends a session every connection to that Metabase shares
- `metabase_apikey_set` and `metabase_apikey_clear`; a key an agent sets is never bound to an address, so it is not sent until you set it in Quiver
- `metabase_connection_delete`, which also clears the key
- `metabase_history_clear`

The sign-in window shows https only, or plain http on this machine (`127.0.0.1`, `localhost`, `[::1]`): a page navigating, a server redirecting or a popup opening anywhere else is stopped, and the window's title names the origin shown (a page cannot change it). A frame inside the page is held to the same rule, and a download the page starts is cancelled. A popup always has a title bar and a readable size, whatever the page asks for, and a page cannot keep the window open by asking whether to leave. A browser connection whose address is plain http on the network (a LAN name such as `http://metabase.lan`) is refused for sign-in with INVALID_INPUT saying that sign-in pages must be https, or http on this machine only, as the password and session would cross the network readable; there is no way around it, so use its https address.

Signing in is not a tool: it needs a person at the window, so `metabase.signin` is hidden from MCP and the palette. A call from an agent when nobody is signed in fails with `SIGN_IN_REQUIRED`, and its message tells the agent to ask you to sign in from Quiver's Metabase view. API keys are never returned: `metabase_apikey_set` answers with the connection summary, which says only whether a key is stored (`hasApiKey`).

An API key goes to the connection's own origin only, for anyone's call (fetch keeps `x-api-key` on a redirect to another host): a redirect within the Metabase origin is followed, one to another origin fails with an error naming it and nothing is sent there.

Copying a connection to another workspace (`metabase.connection.copy`) is not available to agents: the command is hidden, so it is no tool, the registry refuses it for an agent whatever the permissions allow, and its handler refuses again. An agent stays in the workspace it is bound to and never moves a secret.

## Verified by

The smoke runs a fake Metabase. Its login page signs in the way Google's button does: it opens a popup, which sets the `metabase.SESSION` cookie without an expiry, as Metabase does after a Google sign-in, and posts the outcome back, without anyone clicking (the Logs part's fake Grafana covers the redirect flow); it also accepts a fixed API key. It has one database with two tables, a collection tree with a sub-collection, two native questions (one with a text parameter it echoes in a column) and a dashboard with both. `/api/dataset` records the SQL it gets and fails a query that mentions `boom` the way Metabase fails one. It answers query builder (MBQL) table queries from the table's fixed rows, applying the filters, the order, the limit and the page, and records each body it gets. The export endpoints answer CSV, JSON and Excel bytes, for table queries too. A separate local server answers 307 to another origin.

The host-level checks cover:
- a browser connection: the address normalised, `SIGN_IN_REQUIRED` before signing in, the sign-in and who is signed in, the session cookie kept for 14 days so it survives a restart, and the sign-out on Metabase and locally
- refused: an address that is not http(s), a sign-in at a plain http address on the network, and an agent moving a browser connection to another address
- databases, tables with their fields, the collection tree and items, search, a question and a dashboard's questions
- a question run with a parameter, a native query's rows, a failed query's message, and both queries in the history
- a table page through the query builder with two filters, an order and a page, without native SQL
- a table exported through a filter as CSV text, a question exported as Excel to a file outside the project, and an agent's export file refused outside the project and in `.quiver` before anything reaches Metabase
- an API key connection: `AUTH_REQUIRED` before a key, working with it, and the key in no answer, not in the committed file and only encrypted in the per-machine one
- the key's binding: after a change of address in the committed file on disk (as a pull makes it) calls by the user and by an agent are refused with `secret-unbound` and the fake sees no key, also after the user saved the new address, an agent set the key or a form that showed the old address did (`CONFLICT`); setting it again works
- a redirect to another origin not followed with the key, a key without a recorded address or not encrypted on this machine not used, and deleting a connection removing its key and binding
- agents: a `SELECT` allowed; an `INSERT`, a file export, setting or clearing a key, moving or deleting a keyed connection, signing out and clearing the history gated; no sign-in or copy tool

In the UI, the checks cover:
- a new query while signed out: the Sign in button, then the SQL typed and its rows
- a question with a parameter, opened from its collection in the tree
- a table opened from its database in the tree, sorted by a header click and narrowed by a filter
- the connection tab of an API key connection, which says a key is stored and does not show it
- a link to a question with a value, which waits for Load and then runs once with it

The smoke checks are in [`src/main/smoke/parts/metabase.ts`](../../../../src/main/smoke/parts/metabase.ts); `npm run smoke -- metabase` runs them alone, with `--shots` for the UI checks. The other filters, the truncated flag and address normalising are unit-tested in `packages/core/src/models/metabase.test.ts`.

Copying to another workspace is unit-tested for this module in [`copy-connection.test.ts`](../copy-connection.test.ts) (the preview, and the fingerprint asked for before the secret goes along); the smoke runs a whole copy, dialog included, in the db part.
