#!/usr/bin/env node
/**
 * Berlin Trees MCP Server
 * ------------------------
 * Exposes Berlin's official tree cadaster (Baumbestand) as Claude-callable
 * tools. ~962,000 trees (street + park) live in Supabase Postgres + PostGIS.
 *
 * Every tool builds a read-only SQL statement and runs it through the
 * `run_query` RPC, a SECURITY DEFINER function that:
 *   - rejects anything that is not SELECT / WITH
 *   - runs under a restricted read-only role
 *   - enforces a 15s statement timeout
 * So even a malformed tool call can never modify data.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Load .env from the project root regardless of the current working directory,
// so it works no matter where an MCP client spawns the process from.
const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, "..", ".env") });

// ---------------------------------------------------------------------------
// Supabase connection (reuses the same read-only RPC as the SQL Consultant app)
// ---------------------------------------------------------------------------

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error(
    "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. Copy .env.example to .env and fill them in."
  );
  process.exit(1);
}

const supabase: SupabaseClient = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } }
);

/** Run a read-only SELECT/WITH statement via the run_query RPC. */
async function runQuery(
  sql: string
): Promise<{ rows: Record<string, unknown>[]; error?: string }> {
  const { data, error } = await supabase.rpc("run_query", { query_text: sql });
  if (error) return { rows: [], error: error.message };
  return { rows: (data as Record<string, unknown>[]) ?? [] };
}

// ---------------------------------------------------------------------------
// SQL-building helpers
// ---------------------------------------------------------------------------

/** Escape a string literal for safe interpolation into SQL. */
function lit(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Resolve the tree scope to a table expression. */
function tableExpr(scope: "street" | "park" | "all"): string {
  if (scope === "street") return "street_trees";
  if (scope === "park") return "park_trees";
  // "all" -> union both partitions
  return "(SELECT * FROM street_trees UNION ALL SELECT * FROM park_trees) AS trees";
}

/** Berlin's 12 districts, exact spelling with umlauts (for validation hints). */
const BEZIRKE = [
  "Mitte",
  "Friedrichshain-Kreuzberg",
  "Pankow",
  "Charlottenburg-Wilmersdorf",
  "Spandau",
  "Steglitz-Zehlendorf",
  "Tempelhof-Schöneberg",
  "Neukölln",
  "Treptow-Köpenick",
  "Marzahn-Hellersdorf",
  "Lichtenberg",
  "Reinickendorf",
];

/** Format query rows as a compact JSON string for the tool response. */
function asText(rows: Record<string, unknown>[], note?: string): string {
  const header = note ? note + "\n" : "";
  if (rows.length === 0) return header + "No rows returned.";
  return header + JSON.stringify(rows, null, 2);
}

// ---------------------------------------------------------------------------
// MCP server + tools
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "berlin-trees",
  version: "1.0.0",
});

const SCOPE = z
  .enum(["street", "park", "all"])
  .default("all")
  .describe("Which dataset: street trees, park trees, or all (default).");

/**
 * Tool 1 — count trees per district.
 * Returns a `bezirk` + `tree_count` shape, ideal for choropleth-style output.
 */
server.tool(
  "count_trees_by_district",
  "Count trees grouped by Berlin district (Bezirk). Optionally filter by species (German common name, e.g. 'Linde', 'Eiche'). Returns one row per district with a tree_count.",
  {
    scope: SCOPE,
    species: z
      .string()
      .optional()
      .describe("Optional species filter (German common name), e.g. 'Linde'."),
  },
  async ({ scope, species }) => {
    const table = tableExpr(scope);
    const where = species
      ? `WHERE unaccent(art_dtsch) ILIKE unaccent(${lit("%" + species + "%")})`
      : "";
    const sql = `
      SELECT bezirk, COUNT(*)::int AS tree_count
      FROM ${table}
      ${where}
      GROUP BY bezirk
      ORDER BY tree_count DESC;
    `;
    const { rows, error } = await runQuery(sql);
    if (error) return { content: [{ type: "text", text: `Error: ${error}` }] };
    return { content: [{ type: "text", text: asText(rows) }] };
  }
);

/**
 * Tool 2 — search individual trees with location.
 * Always returns lat/lng so the caller can map the results.
 */
server.tool(
  "search_trees",
  "Search individual trees by species, district and/or street, returning location (lat/lng) and key attributes. Use for 'show me X trees on Y street' type questions.",
  {
    scope: SCOPE,
    species: z.string().optional().describe("Species (German common name), e.g. 'Kirsche'."),
    district: z
      .string()
      .optional()
      .describe(`Exact district name. One of: ${BEZIRKE.join(", ")}.`),
    street: z.string().optional().describe("Street name (umlaut-insensitive), e.g. 'Seestrasse'."),
    min_height_m: z.number().optional().describe("Minimum tree height in metres."),
    limit: z.number().int().min(1).max(5000).default(50).describe("Max rows (default 50)."),
  },
  async ({ scope, species, district, street, min_height_m, limit }) => {
    const table = tableExpr(scope);
    const clauses: string[] = [];
    if (species) clauses.push(`unaccent(art_dtsch) ILIKE unaccent(${lit("%" + species + "%")})`);
    if (district) clauses.push(`bezirk = ${lit(district)}`);
    if (street) clauses.push(`unaccent(strname) ILIKE unaccent(${lit("%" + street + "%")})`);
    if (typeof min_height_m === "number") clauses.push(`baumhoehe >= ${min_height_m}`);
    clauses.push(`lat IS NOT NULL AND lng IS NOT NULL`);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `
      SELECT bezirk, strname, art_dtsch, art_bot, baumhoehe, standalter, lat, lng
      FROM ${table}
      ${where}
      ORDER BY baumhoehe DESC NULLS LAST
      LIMIT ${limit};
    `;
    const { rows, error } = await runQuery(sql);
    if (error) return { content: [{ type: "text", text: `Error: ${error}` }] };
    return { content: [{ type: "text", text: asText(rows, `${rows.length} tree(s):`) }] };
  }
);

/**
 * Tool 3 — extreme-value lookups (oldest / tallest / biggest).
 * Applies the NOT NULL + > 0 guard so data-incomplete rows never win.
 */
server.tool(
  "find_extreme_trees",
  "Find the oldest, tallest, or biggest trees. Handles missing/zero measurements correctly (filters them out). Optionally scope to a district.",
  {
    scope: SCOPE,
    metric: z
      .enum(["oldest", "tallest", "largest_crown", "thickest_trunk"])
      .describe("Which superlative to compute."),
    district: z.string().optional().describe(`Optional district. One of: ${BEZIRKE.join(", ")}.`),
    limit: z.number().int().min(1).max(500).default(10).describe("How many to return (default 10)."),
  },
  async ({ scope, metric, district, limit }) => {
    const table = tableExpr(scope);
    const col = {
      oldest: "standalter",
      tallest: "baumhoehe",
      largest_crown: "kronedurch",
      thickest_trunk: "stammumfg",
    }[metric];
    const clauses = [`${col} IS NOT NULL`, `${col} > 0`, `lat IS NOT NULL`, `lng IS NOT NULL`];
    if (district) clauses.push(`bezirk = ${lit(district)}`);
    const sql = `
      SELECT bezirk, strname, art_dtsch, ${col} AS metric_value, lat, lng
      FROM ${table}
      WHERE ${clauses.join(" AND ")}
      ORDER BY ${col} DESC
      LIMIT ${limit};
    `;
    const { rows, error } = await runQuery(sql);
    if (error) return { content: [{ type: "text", text: `Error: ${error}` }] };
    return { content: [{ type: "text", text: asText(rows, `Top ${rows.length} by ${metric}:`) }] };
  }
);

/**
 * Tool 4 — high-level dataset statistics.
 */
server.tool(
  "tree_statistics",
  "Return summary statistics for the cadaster: total count, average height, average age, and number of distinct species.",
  { scope: SCOPE },
  async ({ scope }) => {
    const table = tableExpr(scope);
    const sql = `
      SELECT
        COUNT(*)::int AS total_trees,
        ROUND(AVG(baumhoehe) FILTER (WHERE baumhoehe > 0)::numeric, 1) AS avg_height_m,
        ROUND(AVG(standalter) FILTER (WHERE standalter > 0)::numeric, 1) AS avg_age_years,
        COUNT(DISTINCT art_dtsch)::int AS distinct_species
      FROM ${table};
    `;
    const { rows, error } = await runQuery(sql);
    if (error) return { content: [{ type: "text", text: `Error: ${error}` }] };
    return { content: [{ type: "text", text: asText(rows) }] };
  }
);

/**
 * Tool 5 — escape hatch: run an arbitrary read-only SELECT.
 * The run_query RPC enforces read-only at the DB level, so this is safe.
 * Reminds the model of the umlaut-unaccent rule in the description.
 */
server.tool(
  "run_readonly_sql",
  "Run an arbitrary read-only SQL query (SELECT/WITH only) against the trees tables (street_trees, park_trees). For umlaut-insensitive text matching wrap both sides with unaccent(). Rejected automatically if not read-only.",
  {
    query: z.string().describe("A single SELECT or WITH statement."),
  },
  async ({ query }) => {
    const { rows, error } = await runQuery(query);
    if (error) return { content: [{ type: "text", text: `Error: ${error}` }] };
    return { content: [{ type: "text", text: asText(rows, `${rows.length} row(s):`) }] };
  }
);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Berlin Trees MCP server running on stdio.");
}

main().catch((err) => {
  console.error("Fatal error starting Berlin Trees MCP server:", err);
  process.exit(1);
});
