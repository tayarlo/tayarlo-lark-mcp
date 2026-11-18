# Tayarlo Lark MCP

A small remote MCP server so people at Tayarlo can use one international Lark bot from their own AI assistants. Each person has their own API key. The server speaks [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports#streamable-http) and calls Lark at `open.larksuite.com` (not Feishu).

The process listens on `PORT`, runs database migrations before it accepts traffic, and exposes `GET /healthz`.

## What you need in Lark

Create a custom app on the international Lark developer console (`open.larksuite.com`). Grant these tenant scopes:

- `im:message:send_as_bot`
- `im:message`
- `im:chat:readonly`
- `contact:user.id:readonly`
- `contact:user.base:readonly`
- `task:task:read`
- `task:task:write`
- `task:tasklist:read`
- `task:tasklist:write`

Publish a version of the app. Task and contact calls only see people inside the app's availability, so add the staff who should be found or assigned. Add the bot to each group it should read or post in. A chat does not appear in `list_chats`, and a send to that chat fails, until the bot is a member.

## Railway

Create a service from this repo. The Dockerfile builds TypeScript and starts the server. Start command, if Railway asks for one:

```bash
npm start
```

That runs `node dist/index.js`. Migrations run on startup, then the process listens.

Set these variables on the service. Do not commit them.

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | yes | Postgres connection string. Attach the Railway Postgres plugin. |
| `LARK_APP_ID` | yes | International Lark custom app id. |
| `LARK_APP_SECRET` | yes | That app's secret. |
| `PORT` | set by Railway | HTTP port. Local default is `3000`. |
| `LARK_API_BASE` | no | Defaults to `https://open.larksuite.com/open-apis`. A `feishu.cn` host is refused. |
| `ALLOWED_EMAIL_DOMAIN` | no | Defaults to `tayarlo.com`. Keys must use this domain. |
| `RATE_LIMIT_PER_MIN` | no | Authenticated MCP requests per key. Default `60`. |

`GET /healthz` returns `{"ok":true}` when the process can reach Postgres. The path is the Railway healthcheck.

After the first deploy:

1. Confirm `https://<domain>/healthz`.
2. Generate a public domain if the service does not have one.
3. Create a key (below). The image already contains the compiled CLI.
4. Each person adds the connector with their own key.

This service does not deploy itself. The steps above are what the deployer runs.

## Keys

Keys are stored as SHA-256 hashes. The plaintext is printed once. A revoked key stays in the table so audit rows still point at it. There is no HTTP route that mints a key: a stolen key cannot create another one.

From a shell that has `DATABASE_URL` (on Railway, `railway run` against this service):

```bash
npm run keys:create -- --name "Ada" --email ada@tayarlo.com --role member
npm run keys:list
npm run keys:revoke -- --id <uuid from keys:list>
```

Roles:

| Role | List, get, find | Send messages and create or update tasks |
| --- | --- | --- |
| `readonly` | yes | no |
| `member` | yes | yes |
| `admin` | yes | yes |

`admin` and `member` can call the same tools. `admin` is there so the audit log can tell an operator key from a teammate key. Locally, run `npm run build` once before the key commands. They execute `node dist/cli.js`.

## Connect an assistant

In Cursor, Grok, or any client that supports a custom MCP connector:

- Transport: Streamable HTTP
- URL: `https://<domain>/mcp`
- Header: `Authorization: Bearer <the key printed by keys:create>`

The server is stateless. Each request is authenticated on its own and answered with JSON. Give each person their own key. Do not share one key in a chat log or commit it.

## Tools

| Tool | Who | What it does |
| --- | --- | --- |
| `list_chats` | everyone | Groups the bot is already in. Pass `page_token` for the next page. |
| `find_user` | everyone | Email to `open_id` and name. Fails when the person is outside the app's availability. |
| `list_tasklists` | everyone | Tasklists this app can see. |
| `get_task` | everyone | One task by guid. |
| `list_tasks` | everyone | One page of a tasklist. `completed` is applied by Lark. `assignee_email`, `due_before` (exclusive Malaysia date), and `overdue` are applied to that page. Follow `page_token` to keep scanning. |
| `send_message` | member, admin | Exactly one of `chat_id` or `email`, plus `text` or `markdown`. Markdown is sent as one simple card. |
| `create_task` | member, admin | `summary`, optional `description`, `due`, `assignee_emails`, and `tasklist_guid`. |
| `update_task` | member, admin | `complete: true` finishes a task. `complete: false` reopens it. Can also change summary, due, and assignees. |

A `YYYY-MM-DD` due date is 23:59 in Malaysia (UTC+8). There are no delete tools.

Lark failures come back with Lark's code and message, for example `Lark 230002: ... The bot is not in this chat. Add the Lark app to the group and try again.` A missing user looks like `No Lark user for ada@tayarlo.com`.

Every tool call is written to `audit_log` with the key id, tool name, a short target, and success. Message text in that target is cut at 200 characters. Tokens, the app secret, and full message bodies are not logged.

Authenticated requests are limited to 60 per minute per key (or `RATE_LIMIT_PER_MIN`) in this process. A second replica would keep its own window. Failed guesses share a smaller per-IP window.

## Local

```bash
npm install
npm test
npm run build
npm start
```

Copy `.env.example` to `.env` for local runs. Tests mock Lark and do not need Postgres. `npm test` covers key hashing, roles, rate limits, tool input, and the HTTP auth path.
