# Data

For anyone who wants answers from a database or a spreadsheet without writing SQL.

**Ask → Data** (`/ask/data`) lets you connect a database read-only, or upload a file, and ask questions in plain
language. Inferazo writes one query, checks it, runs it read-only and shows you the query, a table and a simple chart.

## Adding data

Press **Add data**.

- **Upload a file** (anyone): a CSV, an Excel `.xlsx` workbook or a SQLite database file, up to 25 MB. In a workbook
  every sheet with rows becomes a table; the first row is the header. Old `.xls` files are not read: save them as
  `.xlsx` or CSV first.
- **Connect a database** (admins): PostgreSQL or MySQL / MariaDB. Give the server address, port, database name, a
  user name and a password, and choose the encryption. Use a database user that can only read. The connection is
  tried before it is saved, and you are told plainly if the address, the password or the database name is wrong.

What you add is yours until you tick **Everyone in the workspace can ask it questions** (or press **Share with the
workspace** later). Under **Tables and columns** you can see what was found; **Read the tables again** refreshes it
after the database changes. **Remove** deletes the source, its uploaded file and its saved questions.

On app.inferazo.com you can upload files and connect databases that are on the public internet, always over an
encrypted connection. A database inside a private network needs Inferazo on your own server.

## Asking

Pick the data source, type a question ("Which ten customers bought the most this year?") and press **Ask**. You get:

- **The query**, so you can see exactly what was asked of your data. You can edit it and press **Run this query**.
- **A chart** when the result suits one: bars for categories, a line for dates.
- **The table**: up to 1,000 rows come back, and the page shows the first 200.

If your tables cannot answer the question, Inferazo says what is missing instead of guessing.

## What keeps your data safe

- The model is sent the names of your tables and columns and your question, and the database's error message if its
  query fails. The results are not sent to the model: they go from your data to the page.
- Only queries that read data run. Each one is checked twice before it reaches the database, then run in a read-only
  session for at most 15 seconds. This holds for a query you edit yourself as well.
- Database passwords are stored encrypted and are never shown again. To change one, remove the source and add it
  again.

## Saving a question

Under a result, give it a title and press **Save**. The result becomes a report page in [Pages](pages.md), with the
question, the table, the query and when it ran. Share it from there like any page.

To make it a **routine report**, choose when to **Run it again** (every day, every weekday, every Monday or the 1st of
each month) and a time, then press **Save as a routine report**. Inferazo runs the saved query at that time and adds a
new version to the same page. Nothing is sent to a model for these runs.

**Saved questions** at the bottom of the tab lists them with their schedule and last run. **Run now** refreshes the
page at once; **Remove** stops the schedule and keeps the page. If a scheduled run fails, the reason is shown there.

## On a live page

A [live page](pages.md#live-pages) can show a saved question, or a read-only query on a source, as a table or chart
that reads the data again each time the page is opened. Each person who opens it sees only the sources they could ask
themselves. A form on a live page can add rows to a table made in Inferazo (an uploaded file, or a new table the form
makes); it never writes to a connected database.
