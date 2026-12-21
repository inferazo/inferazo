# Ask → Data: questions about a database or a spreadsheet

`/ask/data`. Connect a database read-only, or upload a file, and ask in plain language. The model writes one SQL
query; the server checks it, runs it read-only and shows the SQL, a table and a simple chart. A question can be saved
as a page, or as a routine report that runs again on a schedule.

## What can be connected

| Source                         | Who adds it | Notes                                                                                          |
| ------------------------------ | ----------- | ---------------------------------------------------------------------------------------------- |
| PostgreSQL                     | an admin    | host, port, database, user, password, encryption (none / TLS / TLS with certificate check)     |
| MySQL / MariaDB                | an admin    | the same                                                                                       |
| SQLite file (`.sqlite`, `.db`) | anyone      | uploaded; opened read-only                                                                     |
| CSV / TSV                      | anyone      | delimiter guessed (comma, semicolon, tab, pipe); the first row is the header                   |
| Excel `.xlsx`                  | anyone      | every sheet with rows becomes a table; dates become ISO dates; formulas give their saved value |

Uploads are up to 25 MB, 200,000 rows per table, 200 columns, 30 sheets. A CSV or XLSX is written to a SQLite file
under the workspace's storage folder (`tenants/<id>/data/<source id>/data.sqlite`), so it is asked the same way as a
database. Old `.xls` files are not read.

A source belongs to the person who added it until they (or an admin) share it with the workspace. Removing a source
removes its file and its saved questions.

**Use a database user that can only read.** The checks below do not depend on it, but it is the right setup.

## What the model sees

The names of the tables and columns of the one source, and the question; if its query fails, the database's error
message too (which can quote a value). Results are not sent to the model: they go from the database to the page. The model is the workspace's Ask model with its backup models (`/settings/models`). On an office server
that is the local model unless an admin allowed OpenRouter for Ask. The page's privacy sentence comes from
`dataPrivacy()` in `apps/web/lib/privacy.ts`.

## How a query is kept read-only

Every query, the model's or one a person edited in the box, goes through `runReadOnly()` (`packages/data/src/run.ts`).
Three layers, each enough on its own for ordinary attacks:

1. **Our tokenizer** (`sql-guard.ts`): comments are removed and the cleaned text is what runs. Refused: a second
   statement; anything not starting with SELECT or WITH; write, DDL and session keywords anywhere outside quotes;
   functions that read files, sleep, take locks, change settings or reach other servers (`pg_read_file`, `lo_import`,
   `dblink`, `pg_sleep`, `set_config`, `LOAD_FILE`, `SLEEP`, `BENCHMARK`, `load_extension`, ...); and text whose
   quoting a database could read differently than we do (any backslash, Postgres dollar quotes, MySQL `/*! */`
   comments).
2. **The SQL parser** (node-sql-parser, Apache-2.0) must read it as exactly one SELECT with no write inside it
   (data-modifying CTEs, `SELECT ... INTO`, `FOR UPDATE`). What the parser cannot read is not run.
3. **The database session**: Postgres `BEGIN TRANSACTION READ ONLY`, `statement_timeout`, the query opened as a
   cursor and only the first rows fetched. MySQL/MariaDB: multiple statements off, `LOCAL INFILE` off, session and
   transaction `READ ONLY`, the server's time limit, `sql_select_limit`. SQLite: a child process with no environment
   opens the file read-only with `query_only` on and `trusted_schema` off, and is killed at the time limit.

Limits: 15 seconds, 1,000 rows, 100 columns, 2,000 characters per value. If the model's query is refused or the
database rejects it, the model is told why once and may correct it; a second failure is shown to the person with the
reason.

## Hosted trial

Uploads, and databases on the public internet only. The host name is resolved once, every address it resolves to must
be public (no loopback, private, link-local, CGNAT or metadata addresses), and the connection is made to that checked
address, with the name used only for the TLS certificate. So a name that answers differently a moment later
(DNS rebinding) is never asked twice. TLS is always on in the trial. There is no environment switch that lifts this.

## Passwords

Sealed with AES-256-GCM under a key derived for the workspace (HKDF of the install key, `CONNECTOR_SECRET_KEY` or
derived from `APP_SECRET`, salted with the workspace id) and bound to the source's row. Never sent to a browser,
never shown again. Changing a password means removing the source and adding it again.

## Saved questions and routine reports

**Save** runs the query once more and publishes the result as a report page (Pages): the question, the table (first
200 rows, drawn as a chart when it fits), the query and when it ran. With "Run it again" set (daily, weekdays, every
Monday, the 1st of each month, at a time in the person's time zone) it is a routine report: the worker runs the saved
SQL on schedule and adds a new version to the same page. No model is called for a re-run; the saved SQL is checked
again each time. A failed run shows its reason beside the question. Share the page from Pages as usual.

These reports are listed on the Data tab, not on the bots' Routines page (they are not bot runs).

## Activity log

`data.source_add`, `data.source_change`, `data.source_remove`, `data.ask`, `data.query`, `data.query_refused`,
`data.question_save`, `data.question_run`, `data.question_remove`, `data.report_run`, `data.report_failed`. The
question text and the rows are not logged.

## API

|                                          |                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `GET /api/data/sources`                  | sources I can ask, the mode, the privacy sentence                                                 |
| `POST /api/data/sources`                 | JSON `{kind, host, port, database, user, password, ssl, name?, workspace?}` or a multipart `file` |
| `PATCH / DELETE /api/data/sources/<id>`  | rename or share; remove                                                                           |
| `POST /api/data/sources/<id>/tables`     | read the tables again                                                                             |
| `POST /api/data/sources/<id>/ask`        | `{question, model?}` → `{sql, columns, rows, truncated, chart, model}` or `{cannot}`              |
| `POST /api/data/sources/<id>/run`        | `{sql}`: a person's edited query, same checks                                                     |
| `GET / POST /api/data/questions`         | saved questions; save `{sourceId, question, sql, title?, schedule?, timezone?}`                   |
| `POST / DELETE /api/data/questions/<id>` | run now; remove (`?page=1` removes its page too)                                                  |

## Deploying

Migration `data_sources` (two tables, RLS on both) and the function `claim_due_data_questions()`. No new service and
no new environment variable. The web and worker containers must share the storage folder (they already do) so the
worker can open uploaded files for routine reports. New dependencies: `mysql2` (MIT), `node-sql-parser` (Apache-2.0);
SQLite is Node's built-in `node:sqlite` (Node 24).

## Tests

`packages/data/test` (guard and injection attempts, CSV/XLSX, SQLite child, host pinning, sealing, charts) and
`tests/integration/data.test.ts` (a real Postgres and a real MariaDB with a read-only user, a superuser and a function
that tries to write; time and row limits; uploads; private addresses in the trial; people and workspaces; pages and
routine reports).
