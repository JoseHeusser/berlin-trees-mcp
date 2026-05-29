// Quick connectivity test: validates credentials + run_query RPC + data.
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
dotenv.config();

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } }
);

async function run(sql) {
  const { data, error } = await supabase.rpc("run_query", { query_text: sql });
  if (error) throw new Error(error.message);
  return data;
}

try {
  console.log("1) Counting street + park trees per district...");
  const counts = await run(`
    SELECT bezirk, COUNT(*)::int AS tree_count
    FROM (SELECT * FROM street_trees UNION ALL SELECT * FROM park_trees) AS trees
    GROUP BY bezirk ORDER BY tree_count DESC;
  `);
  console.table(counts);

  console.log("2) Umlaut test — cherry trees on Seestrasse (typed without ß)...");
  const cherries = await run(`
    SELECT bezirk, strname, art_dtsch, lat, lng
    FROM street_trees
    WHERE unaccent(strname) ILIKE unaccent('%Seestrasse%')
      AND lat IS NOT NULL
    LIMIT 5;
  `);
  console.table(cherries);

  console.log("\n✅ Connection works. MCP server is ready.");
} catch (e) {
  console.error("\n❌ Connection failed:", e.message);
  process.exit(1);
}
