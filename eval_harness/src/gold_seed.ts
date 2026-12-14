import pg from "pg";

// Deterministic seed for the recall gate. Inserts, into tenant-demo:
//   • three RELEVANT items (fact + decision + task) backdated ~180 days, whose text
//     matches the RECALL_TASK query, and
//   • NOISE_PER_TABLE recent, unrelated rows per table so the relevant items fall
//     OUTSIDE the structured recency window (max(limit*3, 30) = 180 for a 60-limit
//     context packet). Pre-rework, the old decision/task are unreachable (recency-capped,
//     no keyword path, no embeddings); post-rework the relevance slice finds them.
// Idempotent via ON CONFLICT DO NOTHING on the compound (tenant_id, id) keys.

export const GOLD_TENANT = "tenant-demo";
export const RECALL_TASK = "quarterly renewal blocker review";
export const RECALL_REQUIRED_IDS = ["gsd-fact-renewal", "gsd-decision-renewal", "gsd-task-renewal"];

const NOISE_PER_TABLE = 200;
const OLD = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString();

export async function seedGoldRecallData(): Promise<void> {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await pool.query(
      `INSERT INTO tenants (id, name, created_at) VALUES ($1, 'gold-demo', now()) ON CONFLICT (id) DO NOTHING`,
      [GOLD_TENANT],
    );

    // Relevant, backdated items (org scope so actor-demo sees them).
    await pool.query(
      `INSERT INTO facts (id, tenant_id, key, value_json, confidence, scope_type, scope_id, valid_from, created_at, updated_at)
       VALUES ($1,$2,$3,$4,0.9,'org','tenant-demo',$5,$5,$5) ON CONFLICT (tenant_id, id) DO NOTHING`,
      ["gsd-fact-renewal", GOLD_TENANT, "renewal.blocker.status", JSON.stringify({ value: "Renewal blocked by pricing escalation with the ACME account" }), OLD],
    );
    await pool.query(
      `INSERT INTO decisions (id, tenant_id, title, rationale, status, scope_type, scope_id, created_at)
       VALUES ($1,$2,$3,$4,'open','org','tenant-demo',$5) ON CONFLICT (tenant_id, id) DO NOTHING`,
      ["gsd-decision-renewal", GOLD_TENANT, "Escalate the renewal blocker to finance leadership", "Pricing pushback is stalling the renewal", OLD],
    );
    await pool.query(
      `INSERT INTO tasks (id, tenant_id, title, status, scope_type, scope_id, created_at, updated_at)
       VALUES ($1,$2,$3,'open','org','tenant-demo',$4,$4) ON CONFLICT (tenant_id, id) DO NOTHING`,
      ["gsd-task-renewal", GOLD_TENANT, "Resolve the renewal blocker before the quarterly review", OLD],
    );

    // Recent noise so the relevant items sit outside the recency window.
    const factVals: string[] = [];
    const factParams: unknown[] = [];
    const decVals: string[] = [];
    const decParams: unknown[] = [];
    const taskVals: string[] = [];
    const taskParams: unknown[] = [];
    let fp = 1, dp = 1, tp = 1;
    for (let i = 0; i < NOISE_PER_TABLE; i++) {
      factVals.push(`($${fp++},$${fp++},$${fp++},$${fp++},0.7,'org','tenant-demo',now(),now())`);
      factParams.push(`gsd-noise-fact-${i}`, GOLD_TENANT, `standup.note.${i}`, JSON.stringify({ value: `Daily standup sync note number ${i}` }));
      decVals.push(`($${dp++},$${dp++},$${dp++},'open','org','tenant-demo',now())`);
      decParams.push(`gsd-noise-dec-${i}`, GOLD_TENANT, `Weekly sync meeting agenda ${i}`);
      taskVals.push(`($${tp++},$${tp++},$${tp++},'open','org','tenant-demo',now(),now())`);
      taskParams.push(`gsd-noise-task-${i}`, GOLD_TENANT, `Tidy up the shared drive folder ${i}`);
    }
    await pool.query(
      `INSERT INTO facts (id, tenant_id, key, value_json, confidence, scope_type, scope_id, created_at, updated_at)
       VALUES ${factVals.join(",")} ON CONFLICT (tenant_id, id) DO NOTHING`,
      factParams,
    );
    await pool.query(
      `INSERT INTO decisions (id, tenant_id, title, status, scope_type, scope_id, created_at)
       VALUES ${decVals.join(",")} ON CONFLICT (tenant_id, id) DO NOTHING`,
      decParams,
    );
    await pool.query(
      `INSERT INTO tasks (id, tenant_id, title, status, scope_type, scope_id, created_at, updated_at)
       VALUES ${taskVals.join(",")} ON CONFLICT (tenant_id, id) DO NOTHING`,
      taskParams,
    );
  } finally {
    await pool.end();
  }
}
