# Berlin Trees MCP Server

An MCP (Model Context Protocol) server that exposes Berlin's official tree
cadaster — ~962,000 trees (street + park) in Supabase Postgres + PostGIS — as
tools any MCP client (Claude Desktop, Claude Code) can call.

Built on top of the same read-only `run_query` RPC used by the SQL Consultant
app, so it can never modify data.

## Tools it exposes

| Tool | What it does |
|------|--------------|
| `count_trees_by_district` | Tree count per Berlin district, optional species filter |
| `search_trees` | Find individual trees by species/district/street, with lat/lng |
| `find_extreme_trees` | Oldest / tallest / largest-crown / thickest-trunk (NULL-safe) |
| `tree_statistics` | Totals, avg height, avg age, distinct species |
| `run_readonly_sql` | Escape hatch: any read-only SELECT/WITH |

---

## What you need from Supabase

You need exactly **two values** — the same ones your `sql-consultant` project
already uses. Open `sql-consultant/.env.local` and copy:

1. **`SUPABASE_URL`** — your project URL, e.g. `https://xxxxxxxx.supabase.co`
2. **`SUPABASE_SERVICE_ROLE_KEY`** — the service-role key
   (Supabase Dashboard → Project Settings → API → `service_role` secret)

You also need the **`run_query` RPC function** to already exist in the database.
It does — it was created for SQL Consultant (`scripts/02-fix-runquery.sql`). If
you ever rebuild from scratch, that script is the source of truth.

> Security note: the service-role key is powerful, but this server only ever
> calls `run_query`, which is locked to read-only SELECT/WITH under a restricted
> role with a 15s timeout. Keep the key in `.env` (gitignored), never commit it.

---

## Setup — step by step

### 1. Install dependencies

```bash
cd ~/Projects/berlin-trees-mcp
npm install
```

### 2. Add your Supabase credentials

```bash
cp .env.example .env
```

Then open `.env` and paste the two values from `sql-consultant/.env.local`:

```
SUPABASE_URL=https://xxxxxxxx.supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJ...your-service-role-key...
```

### 3. Build

```bash
npm run build
```

This compiles `src/index.ts` → `dist/index.js`.

### 4. Quick smoke test (optional)

```bash
npm start
```

You should see `Berlin Trees MCP server running on stdio.` printed to stderr.
It will sit waiting for an MCP client (that is normal — stop it with Ctrl+C).

---

## Connect it to Claude

### Option A — Claude Desktop

Edit your Claude Desktop config file:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`

Add this under `mcpServers` (create the file/key if it does not exist):

```json
{
  "mcpServers": {
    "berlin-trees": {
      "command": "node",
      "args": ["/Users/joseheusser/Projects/berlin-trees-mcp/dist/index.js"]
    }
  }
}
```

Restart Claude Desktop. You should see a tools icon; "berlin-trees" with its 5
tools should appear.

### Option B — Claude Code (CLI)

```bash
claude mcp add berlin-trees -- node /Users/joseheusser/Projects/berlin-trees-mcp/dist/index.js
```

Then in a Claude Code session the tools are available automatically.

### Option C — Hosted / remote server (Streamable HTTP)

The same tools are also deployed as a live remote MCP server inside the SQL
Consultant web app, so you do not need to run anything locally. It speaks the
Streamable HTTP transport and is protected by a bearer token.

- **Endpoint:** `https://sql-consultant.vercel.app/api/mcp`
- **Auth:** `Authorization: Bearer <MCP_AUTH_TOKEN>`

Claude Code:

```bash
claude mcp add --transport http berlin-trees-live \
  https://sql-consultant.vercel.app/api/mcp \
  --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "berlin-trees-live": {
      "type": "http",
      "url": "https://sql-consultant.vercel.app/api/mcp",
      "headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }
    }
  }
}
```

The hosted server is implemented with `mcp-handler` as a Next.js route at
`app/api/[transport]/route.ts`, wrapped in a bearer-token check. It calls the
same read-only `run_query` RPC, so it can never modify data.

---

## Try it (prompts for the Loom demo)

Once connected, ask Claude things like:

- "How many trees are in each Berlin district?"
- "Show me the 20 tallest trees in Treptow-Köpenick."
- "Find cherry trees (Kirsche) on Seestrasse with their locations."
- "What are the oldest trees in Berlin parks?"
- "Give me overall statistics for the street-tree dataset."

Claude will pick the right tool, call it, and you will see the live tool call +
result. That is the moment to capture in the Loom.

---

## Project structure

```
berlin-trees-mcp/
├── src/index.ts        # the MCP server (5 tools + run_query bridge)
├── package.json
├── tsconfig.json
├── .env.example        # copy to .env, add your 2 Supabase values
├── .gitignore
└── README.md
```

## How it works (for the line-by-line walkthrough)

1. `src/index.ts` creates a Supabase client from the two env vars.
2. `runQuery()` is the single bridge to the database — it calls the `run_query`
   RPC, which enforces read-only access at the DB level.
3. Each tool builds a safe SQL string (text inputs escaped via `lit()`, umlaut
   matching via `unaccent()`, NULL/zero guards on superlative columns) and calls
   `runQuery()`.
4. `run_readonly_sql` is the escape hatch for arbitrary SELECTs.
5. `main()` wires the server to stdio so any MCP client can talk to it.

---

## How to build your own MCP server (a short guide)

MCP (Model Context Protocol) lets you expose your own data and actions as tools
an AI client (Claude Desktop, Claude Code, etc.) can call. A server is small —
three moving parts: a **server object**, one or more **tools**, and a
**transport**. This repo is a working example; here is the general recipe.

### 1. Scaffold

```bash
mkdir my-mcp && cd my-mcp && npm init -y
npm install @modelcontextprotocol/sdk zod
npm install -D typescript @types/node
```

Set `"type": "module"` in `package.json` and add a `tsconfig.json` targeting
`Node16` module resolution (see this repo's `tsconfig.json`).

### 2. Create the server and register a tool

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "my-server", version: "1.0.0" });

// A tool = name + description + input schema (zod) + handler.
server.tool(
  "greet",
  "Return a greeting for a name.",
  { name: z.string().describe("Who to greet") },
  async ({ name }) => ({
    content: [{ type: "text", text: `Hello, ${name}!` }],
  })
);
```

Three rules that matter:
- The **description** is how the model decides when to call the tool — write it
  for the model, not for a human.
- The **zod schema** is the tool's input contract; the client validates against it.
- The handler returns `{ content: [{ type: "text", text }] }`.

### 3. Pick a transport

- **stdio** (local): the client spawns your process and talks over stdin/stdout.
  Best for local/dev and for tools that touch your machine.
  ```ts
  await server.connect(new StdioServerTransport());
  ```
- **Streamable HTTP** (remote): host it behind a URL so anyone can connect.
  The easy path on Next.js/Vercel is the `mcp-handler` package, which turns the
  same `server.tool(...)` definitions into a route handler. Add your own auth
  (e.g. a bearer-token check) before exposing it publicly. See
  `app/api/[transport]/route.ts` in the SQL Consultant repo for a live example.

### 4. Connect a client

- Claude Code: `claude mcp add my-server -- node dist/index.js`
- Claude Desktop: add it under `mcpServers` in `claude_desktop_config.json`.

### Design tips learned building this one

- **One safe bridge to your data.** Here every tool funnels through a single
  read-only `run_query` RPC, so no tool can ever mutate data. Centralise the
  risky boundary.
- **Prefer a few semantic tools over one giant "run anything" tool** — the model
  picks better, and you control the SQL. Keep a single escape-hatch tool for the
  long tail.
- **Escape and constrain inputs** even when a downstream layer is read-only.
- **Put domain rules in the tool descriptions** (here: the umlaut/`unaccent`
  rule), so the model gets them right without you post-processing.
