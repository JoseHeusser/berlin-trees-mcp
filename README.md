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
