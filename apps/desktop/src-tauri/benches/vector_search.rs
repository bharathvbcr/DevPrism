//! Benchmark comparing baseline (per-hit queries + full-table `json_each` scans)
//! against the indexed `block_children` + batched hydration `vector_search`.
//!
//! `harness = false` so this runs as a standalone timed binary without Criterion.

use claude_prism_desktop_lib::career_db::schema::init_schema;
use claude_prism_desktop_lib::career_db::vectors::{
    ensure_sqlite_vec_registered, pack_f32_le, vector_search, ScoredHit, SearchFilter,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

static BENCH_SQL_COUNT: AtomicUsize = AtomicUsize::new(0);

fn count_bench_sql(sql: &str) {
    // Exclude sqlite-vec's internal vec0 shadow-table lookups (`vec_embeddings_*`)
    // so we count the SQLite statements issued by the search implementation.
    if !sql.contains("vec_embeddings_") {
        BENCH_SQL_COUNT.fetch_add(1, Ordering::SeqCst);
    }
}

const NUM_BLOCKS: usize = 250;
const CHILDREN_PER_BLOCK: usize = 6;
const DIM: usize = 64;
const ITERATIONS: usize = 5;

fn make_vec(seed: usize) -> Vec<f32> {
    let mut v = Vec::with_capacity(DIM);
    let mut norm_sq = 0.0f32;
    for d in 0..DIM {
        let val = (((seed.wrapping_mul(31).wrapping_add(d * 17)) % 1000) as f32 / 500.0) - 1.0;
        norm_sq += val * val;
        v.push(val);
    }
    let norm = norm_sq.sqrt().max(1e-6);
    for x in &mut v {
        *x /= norm;
    }
    v
}

fn seed_dataset(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "INSERT INTO kb_sources (id, source_type, uri, title, content_hash, ingested_at)
         VALUES ('src_bench', 'md', 'bench://kb', 'Bench', 'hash', 0)",
        [],
    )
    .map_err(|e| format!("insert kb_sources: {e}"))?;

    let mut insert_block = conn
        .prepare("INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, 'experience', ?2, 0)")
        .map_err(|e| format!("prepare blocks: {e}"))?;
    let mut insert_chunk = conn
        .prepare(
            "INSERT INTO kb_chunks (id, source_id, text, meta_json)
             VALUES (?1, 'src_bench', ?2, '{\"section\":\"bench\"}')",
        )
        .map_err(|e| format!("prepare kb_chunks: {e}"))?;
    let mut insert_emb = conn
        .prepare(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec)
             VALUES (?1, ?2, 'bench-model', ?3, ?4)",
        )
        .map_err(|e| format!("prepare embeddings: {e}"))?;

    for i in 0..NUM_BLOCKS {
        let block_id = format!("blk_{i}");
        let mut bullets = Vec::with_capacity(CHILDREN_PER_BLOCK);
        let mut facts = Vec::with_capacity(CHILDREN_PER_BLOCK);
        for c in 0..CHILDREN_PER_BLOCK {
            bullets.push(serde_json::json!({
                "id": format!("b_{i}_{c}"),
                "canonical": format!("Delivered distributed system improvement {i}-{c} cutting p99 latency by {}%", (c + 1) * 5),
                "variants": {},
                "metrics": [{"value": "20%", "kind": "improvement"}],
                "evidenceRefs": [],
                "locked": false,
            }));
            facts.push(serde_json::json!({
                "id": format!("f_{i}_{c}"),
                "text": format!("Owned production service {i}-{c} serving {}k RPS", (i + 1) * 10),
                "skills": ["rust", "sqlite", "distributed-systems"],
                "metrics": [],
                "source": "manual",
                "createdAt": "2025-01-01T00:00:00Z",
            }));
        }

        let persona = if i % 2 == 0 { "ai" } else { "management" };
        let domain = if i % 3 == 0 { "mlops" } else { "systems" };
        let block_json = serde_json::json!({
            "id": block_id,
            "kind": "experience",
            "title": format!("Staff Engineer {i}"),
            "org": format!("Company {i}"),
            "dateRange": {"start": "2022-01", "end": null},
            "personas": [persona],
            "domains": [domain],
            "skills": [],
            "seniorityLevel": "staff",
            "bullets": bullets,
            "facts": facts,
            "updatedAt": "2025-01-01T00:00:00Z",
        });

        insert_block
            .execute(params![block_id, block_json.to_string()])
            .map_err(|e| format!("insert block {block_id}: {e}"))?;

        let b_blob = pack_f32_le(&make_vec(i * 13 + 1));
        insert_emb
            .execute(params![block_id, "block", DIM as i64, b_blob])
            .map_err(|e| format!("insert block emb: {e}"))?;

        let chunk_id = format!("chk_{i}");
        insert_chunk
            .execute(params![chunk_id, format!("Knowledge base chunk text {i}")])
            .map_err(|e| format!("insert chunk: {e}"))?;
        let chk_blob = pack_f32_le(&make_vec(i * 13 + 2));
        insert_emb
            .execute(params![chunk_id, "chunk", DIM as i64, chk_blob])
            .map_err(|e| format!("insert chunk emb: {e}"))?;

        for c in 0..CHILDREN_PER_BLOCK {
            let b_id = format!("b_{i}_{c}");
            let f_id = format!("f_{i}_{c}");
            let b_vec = pack_f32_le(&make_vec(i * 100 + c * 2 + 3));
            let f_vec = pack_f32_le(&make_vec(i * 100 + c * 2 + 4));
            insert_emb
                .execute(params![b_id, "bullet", DIM as i64, b_vec])
                .map_err(|e| format!("insert bullet emb: {e}"))?;
            insert_emb
                .execute(params![f_id, "fact", DIM as i64, f_vec])
                .map_err(|e| format!("insert fact emb: {e}"))?;
        }
    }
    Ok(())
}

/// Legacy pre-fix ANN search: per-candidate `blocks` filter lookup + per-hit
/// hydration with full-table `json_each` scans for bullets and facts.
fn baseline_vector_search_ann(
    conn: &Connection,
    query_vec: &[f32],
    k: usize,
    filter: &SearchFilter,
) -> Result<Vec<ScoredHit>, String> {
    let overfetch = (k.saturating_mul(4)).max(32);
    let blob = pack_f32_le(query_vec);
    let mut sql = String::from(
        "SELECT owner_id, owner_kind, distance
         FROM vec_embeddings
         WHERE embedding MATCH ?1 AND k = ?2 AND model = 'bench-model'",
    );
    let mut bind: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();
    bind.push(Box::new(blob));
    bind.push(Box::new(overfetch as i64));
    if let Some(ref kind) = filter.owner_kind {
        sql.push_str(" AND owner_kind = ?3");
        bind.push(Box::new(kind.clone()));
    }
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("baseline prepare: {e}"))?;
    let params_refs: Vec<&dyn rusqlite::types::ToSql> = bind.iter().map(|b| b.as_ref()).collect();
    let rows = stmt
        .query_map(params_refs.as_slice(), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, f64>(2)?,
            ))
        })
        .map_err(|e| format!("baseline query: {e}"))?;

    let needs_block =
        filter.personas.is_some() || filter.domains.is_some() || filter.kinds.is_some();
    let mut hits = Vec::new();
    for row in rows {
        let (owner_id, owner_kind, distance) = row.map_err(|e| format!("baseline row: {e}"))?;
        if needs_block {
            if owner_kind != "block" {
                continue;
            }
            let json: Option<String> = conn
                .query_row(
                    "SELECT json FROM blocks WHERE id = ?1",
                    params![owner_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("baseline filter: {e}"))?;
            let Some(json) = json else {
                continue;
            };
            let value: serde_json::Value =
                serde_json::from_str(&json).map_err(|e| format!("baseline parse: {e}"))?;
            if let Some(ref personas) = filter.personas {
                let bp: Vec<&str> = value
                    .get("personas")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect())
                    .unwrap_or_default();
                if !personas.iter().any(|p| bp.contains(&p.as_str())) {
                    continue;
                }
            }
            if let Some(ref domains) = filter.domains {
                let bd: Vec<&str> = value
                    .get("domains")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect())
                    .unwrap_or_default();
                if !domains.iter().any(|d| bd.contains(&d.as_str())) {
                    continue;
                }
            }
        }
        let score = (1.0 - distance as f32).clamp(-1.0, 1.0);
        let (text, meta) = match owner_kind.as_str() {
            "chunk" => {
                let (text, meta_json): (String, Option<String>) = conn
                    .query_row(
                        "SELECT text, meta_json FROM kb_chunks WHERE id = ?1",
                        params![owner_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .map_err(|e| format!("baseline chunk: {e}"))?;
                let meta = meta_json
                    .as_deref()
                    .and_then(|s| serde_json::from_str(s).ok())
                    .unwrap_or(serde_json::Value::Null);
                (text, meta)
            }
            "block" => {
                let json: String = conn
                    .query_row(
                        "SELECT json FROM blocks WHERE id = ?1",
                        params![owner_id],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("baseline block: {e}"))?;
                let value: serde_json::Value =
                    serde_json::from_str(&json).map_err(|e| format!("baseline block json: {e}"))?;
                let title = value.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let org = value.get("org").and_then(|v| v.as_str()).unwrap_or("");
                (format!("{title} {org}").trim().to_string(), value)
            }
            "bullet" | "fact" => {
                let (array_path, text_field, meta_key) = if owner_kind == "bullet" {
                    ("$.bullets", "canonical", "bullet")
                } else {
                    ("$.facts", "text", "fact")
                };
                let json: Option<String> = conn
                    .query_row(
                        &format!(
                            "SELECT json FROM blocks
                             WHERE EXISTS (
                               SELECT 1 FROM json_each(json_extract(blocks.json, '{array_path}')) AS c
                               WHERE json_extract(c.value, '$.id') = ?1
                             )
                             LIMIT 1"
                        ),
                        params![owner_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("baseline child: {e}"))?;
                let Some(json) = json else {
                    continue;
                };
                let value: serde_json::Value =
                    serde_json::from_str(&json).map_err(|e| format!("baseline child json: {e}"))?;
                let child = value
                    .get(array_path.trim_start_matches("$."))
                    .and_then(|v| v.as_array())
                    .and_then(|arr| {
                        arr.iter()
                            .find(|b| b.get("id").and_then(|v| v.as_str()) == Some(&owner_id))
                            .cloned()
                    });
                let text = child
                    .as_ref()
                    .and_then(|b| b.get(text_field).and_then(|v| v.as_str()))
                    .unwrap_or("")
                    .to_string();
                let meta = serde_json::json!({
                    "blockId": value.get("id"),
                    "title": value.get("title"),
                    "org": value.get("org"),
                    "kind": value.get("kind"),
                    "personas": value.get("personas"),
                    "domains": value.get("domains"),
                    meta_key: child.unwrap_or(serde_json::Value::Null),
                });
                (text, meta)
            }
            _ => (String::new(), serde_json::Value::Null),
        };
        hits.push(ScoredHit {
            owner_id,
            owner_kind,
            score,
            text,
            meta,
        });
        if hits.len() >= k {
            break;
        }
    }
    Ok(hits)
}

fn run_bench() -> Result<(), String> {
    let _ = ensure_sqlite_vec_registered();
    let mut conn = Connection::open_in_memory().map_err(|e| format!("open_in_memory: {e}"))?;
    init_schema(&conn)?;
    seed_dataset(&conn)?;

    let query = make_vec(42);
    // Warm up vec_embeddings once before timing.
    let _ = vector_search(
        &conn,
        &query,
        10,
        &SearchFilter {
            owner_kind: Some("block".into()),
            model: Some("bench-model".into()),
            ..Default::default()
        },
    )?;

    conn.trace(Some(count_bench_sql));

    let scenarios: Vec<(&str, usize, SearchFilter)> = vec![
        (
            "block (filtered, k=20)",
            20,
            SearchFilter {
                owner_kind: Some("block".into()),
                personas: Some(vec!["ai".into()]),
                domains: Some(vec!["mlops".into()]),
                model: Some("bench-model".into()),
                ..Default::default()
            },
        ),
        (
            "bullet (k=20)",
            20,
            SearchFilter {
                owner_kind: Some("bullet".into()),
                model: Some("bench-model".into()),
                ..Default::default()
            },
        ),
        (
            "fact (k=20)",
            20,
            SearchFilter {
                owner_kind: Some("fact".into()),
                model: Some("bench-model".into()),
                ..Default::default()
            },
        ),
        (
            "chunk (k=20)",
            20,
            SearchFilter {
                owner_kind: Some("chunk".into()),
                model: Some("bench-model".into()),
                ..Default::default()
            },
        ),
        (
            "mixed (k=40)",
            40,
            SearchFilter {
                model: Some("bench-model".into()),
                ..Default::default()
            },
        ),
    ];

    println!(
        "Dataset: {} blocks, {} bullets, {} facts, {} chunks (dim={})",
        NUM_BLOCKS,
        NUM_BLOCKS * CHILDREN_PER_BLOCK,
        NUM_BLOCKS * CHILDREN_PER_BLOCK,
        NUM_BLOCKS,
        DIM
    );
    println!(
        "{:<24} | {:>12} | {:>12} | {:>9} | {:>10} | {:>10}",
        "Scenario", "Baseline ms", "Post-fix ms", "Speedup", "Base SQL", "New SQL"
    );
    println!("{}", "-".repeat(92));

    for (label, k, filter) in &scenarios {
        BENCH_SQL_COUNT.store(0, Ordering::SeqCst);
        let t0 = Instant::now();
        let mut base_hits = Vec::new();
        for _ in 0..ITERATIONS {
            base_hits = baseline_vector_search_ann(&conn, &query, *k, filter)?;
        }
        let base_ms = t0.elapsed().as_secs_f64() * 1000.0 / (ITERATIONS as f64);
        let base_sql = BENCH_SQL_COUNT.load(Ordering::SeqCst) / ITERATIONS;

        BENCH_SQL_COUNT.store(0, Ordering::SeqCst);
        let t1 = Instant::now();
        let mut new_hits = Vec::new();
        for _ in 0..ITERATIONS {
            new_hits = vector_search(&conn, &query, *k, filter)?;
        }
        let new_ms = t1.elapsed().as_secs_f64() * 1000.0 / (ITERATIONS as f64);
        let new_sql = BENCH_SQL_COUNT.load(Ordering::SeqCst) / ITERATIONS;

        if base_hits.len() != new_hits.len() {
            return Err(format!(
                "{label}: hit count mismatch baseline={} post_fix={}",
                base_hits.len(),
                new_hits.len()
            ));
        }
        for (a, b) in base_hits.iter().zip(new_hits.iter()) {
            if a.owner_id != b.owner_id || a.owner_kind != b.owner_kind || a.text != b.text {
                return Err(format!(
                    "{label}: hit mismatch baseline={}:{} vs post_fix={}:{}",
                    a.owner_kind, a.owner_id, b.owner_kind, b.owner_id
                ));
            }
        }

        let speedup = base_ms / new_ms.max(1e-6);
        println!(
            "{:<24} | {:>12.3} | {:>12.3} | {:>8.2}x | {:>10} | {:>10}",
            label, base_ms, new_ms, speedup, base_sql, new_sql
        );
    }

    Ok(())
}

fn main() -> ExitCode {
    match run_bench() {
        Ok(()) => ExitCode::from(0),
        Err(err) => {
            eprintln!("vector_search bench failed: {err}");
            ExitCode::from(1)
        }
    }
}
