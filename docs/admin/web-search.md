# Web search

For workspace owners and admins who decide whether Ask may search the web.

Ask's **Web** switch and **Deep research** search the web through SearXNG, an open-source meta search engine that
runs as its own service. It asks public search engines (DuckDuckGo, Bing, Brave, Mojeek, Startpage) without anyone's
name or account, then Inferazo reads the pages found. Answers link their sources.

An admin can also connect hosted search services (Exa, Brave Search API, Tavily and others) with the office's own
API key. They are tried first, and SearXNG stays the fallback. See [Search services](#search-services).

## Settings

**Settings → Allow web search** (on by default). Off: the switches disappear from Ask.

On your own server, SearXNG comes with the install (`searxng` and `search-egress`). An admin can point Ask at another
SearXNG instead: **Your own SearXNG (optional)**, for example `http://searxng:8080`. On app.inferazo.com Inferazo's own
SearXNG is used.

The switches show in Ask when web search is allowed and there is something to search with: a SearXNG, or at least
one search service that is switched on.

**Bots can search the web** (under **Allow web search**, on by default): every bot gets a web search and a page
reader, through the same search services, the same page reader and the same fence as Ask. Off here, or with **Allow
web search** off, no bot searches; one bot can also be switched off in its settings (**Can reach → Search the web**),
and `BOT_WEB_SEARCH=0` on the web app switches it off for the whole server. See
[Bots: Web search](../guides/bots.md#web-search).

## Search services

**Settings → Allow web search → Search services** (owners and admins). Ten hosted search APIs can be added, each
with your own account and API key at that company:

| Service          | Host it is called on   | Returns page text |
| ---------------- | ---------------------- | ----------------- |
| Exa              | `api.exa.ai`           | Yes               |
| Parallel         | `api.parallel.ai`      | Yes               |
| Brave Search API | `api.search.brave.com` | No                |
| Tavily           | `api.tavily.com`       | Yes               |
| Kagi Search API  | `kagi.com`             | No                |
| Serper           | `google.serper.dev`    | No                |
| SerpApi          | `serpapi.com`          | No                |
| Jina Search      | `s.jina.ai`            | Yes               |
| Firecrawl search | `api.firecrawl.dev`    | Yes               |
| Linkup           | `api.linkup.so`        | Yes               |

To add one:

1. Pick it under **Add a search service…**, paste the **API key** and press **Add**. **Their API docs** opens the
   company's own documentation.
2. Press **Test**. It runs one small search (the word "weather") and shows "(service) answered." or the error. The
   result and its date stay on the row.
3. Use **Up** and **Down** to set the order. The **On**/**Off** box switches a service without removing its key.
   **Remove** deletes the service and its key.

How they are used:

- Web answers and Deep research use the same order for every search. The services that are on are tried from the
  top; the first one that returns results is used. If one fails or returns nothing, the next is tried, then SearXNG.
- A service marked "returns page text" sends the text of each result with it (up to 6,000 characters a page).
  Inferazo answers from that text and does not fetch those pages itself. For the other services, and for SearXNG,
  Inferazo fetches the pages as before.
- Inferazo shows no prices. Each company bills your account with it for the searches.

### What is sent to a search service

- **The search query only**, cut to 400 characters, with your API key. For a Web answer the model first writes 1
  to 3 short keyword queries from the question (and the last few messages of the chat); in Deep research it writes
  one query for each sub-question. So a query can contain names or other details the person typed. The person's
  memories are never given to the model for this, so they never end up in a query. If the model's reply can't be
  used, the question itself is the query, without filler such as "use web search".
- **Never documents.** No file, document text, chat history, name, email address or workspace name is sent.
- The service sees the address of the server that calls it.

What each company does with the queries it receives is set by your agreement with that company, not by Inferazo.

### On your own server and on app.inferazo.com

|                        | On your own server                                                       | On app.inferazo.com                   |
| ---------------------- | ------------------------------------------------------------------------ | ------------------------------------- |
| Whose key              | Yours                                                                    | Yours                                 |
| Switching a service on | Stays off until an admin confirms that search queries go to that company | On as soon as it is added             |
| Calls leave from       | Your server, through `provider-egress`                                   | Inferazo's server, through its egress |
| Fallback               | Your SearXNG                                                             | Inferazo's SearXNG                    |

On your own server, tick "Search queries go to (service); switch it on" when adding, or switch it on later and
confirm the question "Search queries typed in Ask will be sent to (service) ((its address)). Documents are never sent."

### Where keys are kept

A key is stored in the database, encrypted (AES-256-GCM) with a key made from `APP_SECRET`. It is never shown again
after you add it, and the settings API never returns it. To change a key, remove the service and add it again. Keep
`APP_SECRET` safe and in your backups: without it the stored keys cannot be read. See
[Secrets](../self-hosting/secrets.md).

### In the activity log

Adding, changing, removing, reordering and testing a search service are recorded. Each web answer and research
report records how many search calls went to each service, and how many failed. See
[Activity log](activity-log.md).

## How it is fenced

SearXNG sits on an internal network with no route out. Its only way out is `search-egress`, which lets through the
engines' hosts in `SEARCH_EGRESS_ALLOW` and nothing else. Pages chosen for an answer are fetched by the web app
(public addresses only, 10 seconds and 2 MB at most each).

Calls to hosted search services leave through a second proxy, `provider-egress`. It allows nothing by default. The
web app keeps its list equal to the API hosts of the services that are switched on (in any workspace on the server),
so with no service switched on it reaches nothing. A workspace's searches only ever go to its own services.

## Limits

|            | Web                          | Deep research                 |
| ---------- | ---------------------------- | ----------------------------- |
| Searches   | 1                            | up to 4 sub-questions         |
| Pages read | best 3                       | 2 per sub-question, 8 at most |
| Time       | 10 s per search and per page | 150 s in all                  |

A call to a hosted search service may take up to 20 seconds and asks for up to 8 results.

Bots: at most 6 searches and 8 pages per run, and per workspace 300 searches and pages an hour on app.inferazo.com
(3,000 on your own server, `BOT_WEB_PER_HOUR`). Each is logged as `bot.web.search` or `bot.web.read` with the bot's
name and, for a search, how many calls went to each service.

## Other search engines

Hosted search APIs other than the ten listed under [Search services](#search-services) are not available yet. You
can enable more engines in your own SearXNG settings (`infra/searxng/settings.yml`); add their hosts to
`SEARCH_EGRESS_ALLOW`.

Free engines throttle busy addresses. In our tests DuckDuckGo answered with a CAPTCHA and Brave with "too many
requests" while Bing answered.
