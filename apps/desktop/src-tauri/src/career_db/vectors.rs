//! Embedding pack/unpack, sqlite-vec ANN search, and brute-force cosine fallback.

use crate::career_db::schema::{meta_get, meta_set};
use crate::semantic_layer::math::cosine_similarity;
use rusqlite::auto_extension::{register_auto_extension, RawAutoExtension};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sqlite_vec::sqlite3_vec_init;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Once;

const OVERFETCH_FACTOR: usize = 4;
const OVERFETCH_MIN: usize = 32;
/// Safe upper bound on `IN (?1, ?2, ...)` list sizes so batched queries stay
/// well below SQLite's variable limit even when combined with filter binds.
const SQL_IN_CHUNK_SIZE: usize = 400;

/// Canonical model label: strips trailing `:latest` tag and whitespace so
/// `model` and `model:latest` resolve, store, and match identically.
pub fn canonical_embed_label(model: &str) -> &str {
    let trimmed = model.trim();
    trimmed.strip_suffix(":latest").unwrap_or(trimmed)
}

/// career_meta key recording the embed model the most recent successful
/// `store_embeddings` wrote under. Chunk-reuse checks qualify embedding
/// existence on it, so switching embed models flags affected chunks for
/// re-embedding instead of silently counting old-model rows as fresh.
pub(crate) const ACTIVE_EMBED_MODEL_KEY: &str = "active_embed_model";

/// Identity of the `stable_rowid` derivation currently reflected in
/// `vec_embeddings`. `DefaultHasher`'s algorithm is unspecified and may change
/// across Rust releases; a marker mismatch forces an ANN rebuild so stored
/// rowids always match what the running binary computes.
const ROWID_HASHER_VERSION: &str = "std-default-hasher-v1";

static VEC_REGISTER_ONCE: Once = Once::new();
static VEC_AVAILABLE: AtomicBool = AtomicBool::new(false);

/// Pack f32 little-endian into a BLOB.
pub fn pack_f32_le(vec: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vec.len() * 4);
    for v in vec {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

/// Unpack f32 little-endian BLOB. Returns error on truncated input.
pub fn unpack_f32_le(bytes: &[u8]) -> Result<Vec<f32>, String> {
    if !bytes.len().is_multiple_of(4) {
        return Err(format!(
            "Embedding blob length {} is not a multiple of 4",
            bytes.len()
        ));
    }
    let mut out = Vec::with_capacity(bytes.len() / 4);
    for &arr in bytes.as_chunks::<4>().0 {
        out.push(f32::from_le_bytes(arr));
    }
    Ok(out)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFilter {
    pub owner_kind: Option<String>,
    pub personas: Option<Vec<String>>,
    pub domains: Option<Vec<String>>,
    pub kinds: Option<Vec<String>>,
    /// When set, search only this embed model — pass the model that embedded
    /// the query. When omitted, the active embed model is searched if it has
    /// vectors of the query's dimension, else the densest model at that
    /// dimension (one model per query either way).
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoredHit {
    pub owner_id: String,
    pub owner_kind: String,
    pub score: f32,
    pub text: String,
    pub meta: serde_json::Value,
}

struct EmbeddingRow {
    owner_id: String,
    owner_kind: String,
    vec: Vec<f32>,
}

/// Register sqlite-vec once per process. Returns whether the extension works.
pub fn ensure_sqlite_vec_registered() -> bool {
    VEC_REGISTER_ONCE.call_once(|| {
        let ok = (|| -> Result<(), String> {
            unsafe {
                // sqlite3_vec_init has the SQLite extension entrypoint ABI.
                let raw: RawAutoExtension =
                    std::mem::transmute(sqlite3_vec_init as *const () as usize);
                register_auto_extension(raw)
                    .map_err(|e| format!("register_auto_extension failed: {e}"))?;
            }
            let probe = Connection::open_in_memory()
                .map_err(|e| format!("sqlite-vec probe open failed: {e}"))?;
            let version: String = probe
                .query_row("SELECT vec_version()", [], |r| r.get(0))
                .map_err(|e| format!("vec_version() failed: {e}"))?;
            if version.is_empty() {
                return Err("empty vec_version".into());
            }
            Ok(())
        })()
        .map_err(|e| {
            eprintln!("[career_db] sqlite-vec unavailable ({e}); brute-force fallback");
            e
        })
        .is_ok();
        VEC_AVAILABLE.store(ok, Ordering::SeqCst);
    });
    VEC_AVAILABLE.load(Ordering::SeqCst)
}

/// Stable positive rowid for `(owner_id, model)` in `vec_embeddings`.
fn stable_rowid(owner_id: &str, model: &str) -> i64 {
    let canonical = canonical_embed_label(model);
    let mut hasher = DefaultHasher::new();
    owner_id.hash(&mut hasher);
    0u8.hash(&mut hasher);
    canonical.hash(&mut hasher);
    (hasher.finish() as i64) & i64::MAX
}

/// The model recorded by the most recent embedding write, if any.
pub(crate) fn active_embed_model(conn: &Connection) -> Result<Option<String>, String> {
    meta_get(conn, ACTIVE_EMBED_MODEL_KEY)
        .map(|opt| opt.map(|s| canonical_embed_label(&s).to_string()))
}

pub(crate) fn set_active_embed_model(conn: &Connection, model: &str) -> Result<(), String> {
    meta_set(conn, ACTIVE_EMBED_MODEL_KEY, canonical_embed_label(model))
}

/// The model whose vectors count as current for "missing embedding" checks:
/// the caller's (the model about to embed), else the active one. `None` means
/// nothing has been embedded yet, so any vector counts.
pub(crate) fn freshness_model(
    conn: &Connection,
    model: Option<&str>,
) -> Result<Option<String>, String> {
    match model.map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => Ok(Some(canonical_embed_label(m).to_string())),
        None => active_embed_model(conn),
    }
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool, String> {
    let n: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
            params![name],
            |r| r.get(0),
        )
        .map_err(|e| format!("Failed to check table {name}: {e}"))?;
    Ok(n > 0)
}

/// Ensure `vec_embeddings` exists for `dim`. Rebuilds from `embeddings` SoT when
/// the indexed dimension changes or the virtual table is missing.
pub fn ensure_vec_embeddings(conn: &Connection, dim: usize) -> Result<(), String> {
    if !ensure_sqlite_vec_registered() {
        return Err("sqlite-vec not available".into());
    }
    if dim == 0 {
        return Err("embedding dim must be > 0".into());
    }

    let current_dim = meta_get(conn, "vec_dim")?.and_then(|s| s.parse::<usize>().ok());
    // A rowid-derivation change (e.g. a Rust release altering DefaultHasher)
    // silently invalidates every stored rowid, so the index must rebuild.
    let hasher_matches =
        meta_get(conn, "vec_rowid_hasher_version")?.as_deref() == Some(ROWID_HASHER_VERSION);
    let exists = table_exists(conn, "vec_embeddings")?;
    if exists && current_dim == Some(dim) && hasher_matches {
        return Ok(());
    }

    rebuild_vec_embeddings(conn, dim)
}

fn rebuild_vec_embeddings(conn: &Connection, dim: usize) -> Result<(), String> {
    let _ = conn.execute("DROP TABLE IF EXISTS vec_embeddings", []);
    conn.execute(
        &format!(
            "CREATE VIRTUAL TABLE vec_embeddings USING vec0(
                embedding float[{dim}] distance_metric=cosine,
                model TEXT,
                owner_kind TEXT,
                +owner_id TEXT
            )"
        ),
        [],
    )
    .map_err(|e| format!("Failed to create vec_embeddings: {e}"))?;

    let mut stmt = conn
        .prepare("SELECT owner_id, owner_kind, model, vec FROM embeddings WHERE dim = ?1")
        .map_err(|e| format!("Failed to prepare vec rebuild scan: {e}"))?;
    let rows = stmt
        .query_map(params![dim as i64], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Vec<u8>>(3)?,
            ))
        })
        .map_err(|e| format!("Failed to scan embeddings for vec rebuild: {e}"))?;

    let mut insert = conn
        .prepare(
            "INSERT INTO vec_embeddings(rowid, embedding, model, owner_kind, owner_id)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .map_err(|e| format!("Failed to prepare vec insert: {e}"))?;

    for row in rows {
        let (owner_id, owner_kind, model, blob) =
            row.map_err(|e| format!("Failed to read embedding for vec rebuild: {e}"))?;
        // Skip corrupt / wrong-length blobs.
        if blob.len() != dim * 4 {
            continue;
        }
        let canonical_model = canonical_embed_label(&model);
        let rowid = stable_rowid(&owner_id, canonical_model);
        insert
            .execute(params![rowid, blob, canonical_model, owner_kind, owner_id])
            .map_err(|e| format!("Failed to insert vec row for {owner_id}: {e}"))?;
    }

    meta_set(conn, "vec_dim", &dim.to_string())?;
    meta_set(conn, "vec_rowid_hasher_version", ROWID_HASHER_VERSION)?;
    Ok(())
}

/// Upsert one row into the ANN index after writing the `embeddings` SoT row.
pub fn upsert_ann_embedding(
    conn: &Connection,
    owner_id: &str,
    owner_kind: &str,
    model: &str,
    vec: &[f32],
) -> Result<(), String> {
    if !ensure_sqlite_vec_registered() {
        return Ok(());
    }
    let dim = vec.len();
    if dim == 0 {
        return Ok(());
    }
    if let Err(e) = ensure_vec_embeddings(conn, dim) {
        eprintln!("[career_db] ANN upsert skipped ({e})");
        return Ok(());
    }
    let canonical = canonical_embed_label(model);
    let rowid = stable_rowid(owner_id, canonical);
    let blob = pack_f32_le(vec);
    let _ = conn.execute(
        "DELETE FROM vec_embeddings WHERE rowid = ?1",
        params![rowid],
    );
    match conn.execute(
        "INSERT INTO vec_embeddings(rowid, embedding, model, owner_kind, owner_id)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![rowid, blob, canonical, owner_kind, owner_id],
    ) {
        Ok(_) => Ok(()),
        Err(e) => {
            eprintln!("[career_db] ANN insert failed for {owner_id}: {e}");
            Ok(())
        }
    }
}

/// Delete all embedding rows (every model) for an owner, including ANN rows.
pub fn delete_owner_embeddings(conn: &Connection, owner_id: &str) -> Result<(), String> {
    if ensure_sqlite_vec_registered() && table_exists(conn, "vec_embeddings")? {
        let mut stmt = conn
            .prepare("SELECT model FROM embeddings WHERE owner_id = ?1")
            .map_err(|e| format!("Failed to list models for {owner_id}: {e}"))?;
        let models: Vec<String> = stmt
            .query_map(params![owner_id], |r| r.get(0))
            .map_err(|e| format!("Failed to query models for {owner_id}: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to read models for {owner_id}: {e}"))?;
        for model in models {
            let rowid = stable_rowid(owner_id, &model);
            let _ = conn.execute(
                "DELETE FROM vec_embeddings WHERE rowid = ?1",
                params![rowid],
            );
        }
    }
    conn.execute(
        "DELETE FROM embeddings WHERE owner_id = ?1",
        params![owner_id],
    )
    .map_err(|e| format!("Failed to delete embeddings for {owner_id}: {e}"))?;
    Ok(())
}

/// Pick the embed model for this query: explicit filter, else the active
/// model when it has vectors of this dim, else the densest matching dim.
///
/// The dimension alone cannot tell models apart (nomic-embed-text and
/// EmbeddingGemma 2 are both 768-d), so during a partial re-embed densest
/// would pick the retired model for a query the active model produced.
fn resolve_search_model(
    conn: &Connection,
    dim: usize,
    filter: &SearchFilter,
) -> Result<Option<String>, String> {
    if let Some(ref model) = filter.model {
        let canonical = canonical_embed_label(model);
        if !canonical.is_empty() {
            return Ok(Some(canonical.to_string()));
        }
    }
    if let Some(active) = active_embed_model(conn)? {
        let active_latest = format!("{active}:latest");
        let has_dim: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM embeddings WHERE (model = ?1 OR model = ?2) AND dim = ?3)",
                params![active, active_latest, dim as i64],
                |r| r.get(0),
            )
            .map_err(|e| format!("Failed to check active embed model: {e}"))?;
        if has_dim {
            return Ok(Some(active));
        }
    }
    let model: Option<String> = conn
        .query_row(
            "SELECT model FROM embeddings
             WHERE dim = ?1
             GROUP BY model
             ORDER BY COUNT(*) DESC, model ASC
             LIMIT 1",
            params![dim as i64],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("Failed to resolve search model: {e}"))?;
    Ok(model.map(|m| canonical_embed_label(&m).to_string()))
}

/// Vector search: sqlite-vec KNN when available, else brute-force cosine.
/// Always scoped to a single embed model per query.
pub fn vector_search(
    conn: &Connection,
    query_vec: &[f32],
    k: usize,
    filter: &SearchFilter,
) -> Result<Vec<ScoredHit>, String> {
    if query_vec.is_empty() {
        return Ok(Vec::new());
    }
    let k = k.max(1);
    let model = resolve_search_model(conn, query_vec.len(), filter)?;

    if ensure_sqlite_vec_registered() {
        match vector_search_ann(conn, query_vec, k, filter, model.as_deref()) {
            Ok(hits) => return Ok(hits),
            Err(e) => {
                eprintln!("[career_db] ANN search failed ({e}); brute-force fallback");
            }
        }
    }

    vector_search_brute(conn, query_vec, k, filter, model.as_deref())
}

struct CandidateHit {
    owner_id: String,
    owner_kind: String,
    score: f32,
}

fn vector_search_ann(
    conn: &Connection,
    query_vec: &[f32],
    k: usize,
    filter: &SearchFilter,
    model: Option<&str>,
) -> Result<Vec<ScoredHit>, String> {
    let dim = query_vec.len();
    ensure_vec_embeddings(conn, dim)?;

    let overfetch = (k.saturating_mul(OVERFETCH_FACTOR)).max(OVERFETCH_MIN);
    let blob = pack_f32_le(query_vec);

    let mut sql = String::from(
        "SELECT owner_id, owner_kind, distance
         FROM vec_embeddings
         WHERE embedding MATCH ?1 AND k = ?2",
    );
    let mut bind: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();
    bind.push(Box::new(blob));
    bind.push(Box::new(overfetch as i64));

    if let Some(m) = model {
        sql.push_str(&format!(" AND model = ?{}", bind.len() + 1));
        bind.push(Box::new(m.to_string()));
    }
    if let Some(ref kind) = filter.owner_kind {
        sql.push_str(&format!(" AND owner_kind = ?{}", bind.len() + 1));
        bind.push(Box::new(kind.clone()));
    }

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("Failed to prepare ANN search: {e}"))?;
    let params_refs: Vec<&dyn rusqlite::types::ToSql> = bind.iter().map(|b| b.as_ref()).collect();
    let rows = stmt
        .query_map(params_refs.as_slice(), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, f64>(2)?,
            ))
        })
        .map_err(|e| format!("Failed to run ANN search: {e}"))?;

    let mut candidates = Vec::new();
    for row in rows {
        let (owner_id, owner_kind, distance) =
            row.map_err(|e| format!("Failed to read ANN row: {e}"))?;
        // Cosine distance → similarity in [0, 2] typically; clamp for display.
        let score = (1.0 - distance as f32).clamp(-1.0, 1.0);
        candidates.push(CandidateHit {
            owner_id,
            owner_kind,
            score,
        });
    }

    if has_block_filters(filter) {
        let block_ids: Vec<&str> = candidates
            .iter()
            .filter(|c| c.owner_kind == "block")
            .map(|c| c.owner_id.as_str())
            .collect();
        let matching = filter_matching_block_ids(conn, &block_ids, filter)?;
        candidates.retain(|c| c.owner_kind == "block" && matching.contains(&c.owner_id));
    }

    hydrate_candidates(conn, candidates, k, "ANN")
}

/// Brute-force cosine search over stored embeddings (fallback / tests).
fn vector_search_brute(
    conn: &Connection,
    query_vec: &[f32],
    k: usize,
    filter: &SearchFilter,
    model: Option<&str>,
) -> Result<Vec<ScoredHit>, String> {
    let mut sql = String::from("SELECT owner_id, owner_kind, vec FROM embeddings WHERE dim = ?1");
    let mut bind: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();
    bind.push(Box::new(query_vec.len() as i64));

    if let Some(m) = model {
        let canonical = canonical_embed_label(m);
        let latest = format!("{canonical}:latest");
        sql.push_str(&format!(
            " AND (model = ?{0} OR model = ?{1})",
            bind.len() + 1,
            bind.len() + 2
        ));
        bind.push(Box::new(canonical.to_string()));
        bind.push(Box::new(latest));
    }
    if let Some(ref kind) = filter.owner_kind {
        sql.push_str(&format!(" AND owner_kind = ?{}", bind.len() + 1));
        bind.push(Box::new(kind.clone()));
    }

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("Failed to prepare vector search: {e}"))?;

    let params_refs: Vec<&dyn rusqlite::types::ToSql> = bind.iter().map(|b| b.as_ref()).collect();
    let rows = stmt
        .query_map(params_refs.as_slice(), |row| {
            let owner_id: String = row.get(0)?;
            let owner_kind: String = row.get(1)?;
            let blob: Vec<u8> = row.get(2)?;
            Ok((owner_id, owner_kind, blob))
        })
        .map_err(|e| format!("Failed to query embeddings: {e}"))?;

    let mut raw_rows: Vec<(String, String, Vec<u8>)> = Vec::new();
    for row in rows {
        raw_rows.push(row.map_err(|e| format!("Failed to read embedding row: {e}"))?);
    }

    let matching_blocks = if has_block_filters(filter) {
        let block_ids: Vec<&str> = raw_rows
            .iter()
            .filter(|(_, owner_kind, _)| owner_kind == "block")
            .map(|(owner_id, _, _)| owner_id.as_str())
            .collect();
        Some(filter_matching_block_ids(conn, &block_ids, filter)?)
    } else {
        None
    };

    let mut candidates: Vec<EmbeddingRow> = Vec::new();
    for (owner_id, owner_kind, blob) in raw_rows {
        let vec = unpack_f32_le(&blob)?;
        if vec.len() != query_vec.len() {
            continue;
        }
        if let Some(ref matching) = matching_blocks {
            if owner_kind != "block" || !matching.contains(&owner_id) {
                continue;
            }
        }
        candidates.push(EmbeddingRow {
            owner_id,
            owner_kind,
            vec,
        });
    }

    let mut scored: Vec<CandidateHit> = candidates
        .into_iter()
        .map(|row| {
            let score = cosine_similarity(query_vec, &row.vec);
            CandidateHit {
                owner_id: row.owner_id,
                owner_kind: row.owner_kind,
                score,
            }
        })
        .collect();
    // `total_cmp` rather than `partial_cmp(...).unwrap_or(Equal)`.
    //
    // Mapping NaN to `Equal` is an intransitive comparator, and since Rust 1.81
    // the standard sort detects order violations and may panic outright with
    // "user-provided comparison function does not correctly implement a total
    // order"; where it does not panic, the ranking is simply garbage. NaN reaches
    // here whenever a stored vector holds a non-finite component (a corrupt BLOB,
    // or a frontend-supplied `1e40` that becomes `inf` on the `as f32` cast),
    // because `cosine_similarity` guards only the zero-norm case.
    scored.sort_by(|a, b| b.score.total_cmp(&a.score));
    scored.truncate(k);

    hydrate_candidates(conn, scored, k, "search")
}

fn has_block_filters(filter: &SearchFilter) -> bool {
    filter.personas.is_some() || filter.domains.is_some() || filter.kinds.is_some()
}

fn sql_placeholders(start_idx: usize, count: usize) -> String {
    let mut out = String::with_capacity(count.saturating_mul(4));
    for i in 0..count {
        if i > 0 {
            out.push_str(", ");
        }
        out.push('?');
        out.push_str(&(start_idx + i).to_string());
    }
    out
}

fn dedup_str_ids<'a>(ids: &[&'a str]) -> Vec<&'a str> {
    let mut seen = HashSet::with_capacity(ids.len());
    let mut unique = Vec::with_capacity(ids.len());
    for &id in ids {
        if seen.insert(id) {
            unique.push(id);
        }
    }
    unique
}

/// Evaluate `kinds`, `personas`, and `domains` filters in SQL against `blocks`
/// and `block_tags` without reading or parsing `blocks.json`.
fn filter_matching_block_ids(
    conn: &Connection,
    candidate_ids: &[&str],
    filter: &SearchFilter,
) -> Result<HashSet<String>, String> {
    if candidate_ids.is_empty() {
        return Ok(HashSet::new());
    }
    if filter.kinds.as_ref().is_some_and(Vec::is_empty)
        || filter.personas.as_ref().is_some_and(Vec::is_empty)
        || filter.domains.as_ref().is_some_and(Vec::is_empty)
    {
        return Ok(HashSet::new());
    }

    let unique_ids = dedup_str_ids(candidate_ids);
    let filter_binds = filter.kinds.as_ref().map_or(0, Vec::len)
        + filter.personas.as_ref().map_or(0, Vec::len)
        + filter.domains.as_ref().map_or(0, Vec::len);
    let chunk_size = SQL_IN_CHUNK_SIZE
        .min(900usize.saturating_sub(filter_binds))
        .max(1);

    let mut matching = HashSet::new();
    for chunk in unique_ids.chunks(chunk_size) {
        let mut bind: Vec<&dyn rusqlite::types::ToSql> =
            Vec::with_capacity(chunk.len() + filter_binds);
        let id_placeholders = sql_placeholders(1, chunk.len());
        for id in chunk {
            bind.push(id);
        }

        let mut sql = format!("SELECT b.id FROM blocks b WHERE b.id IN ({id_placeholders})");

        if let Some(ref kinds) = filter.kinds {
            let ph = sql_placeholders(bind.len() + 1, kinds.len());
            sql.push_str(&format!(" AND b.kind IN ({ph})"));
            for kind in kinds {
                bind.push(kind);
            }
        }
        if let Some(ref personas) = filter.personas {
            let ph = sql_placeholders(bind.len() + 1, personas.len());
            sql.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM block_tags bt WHERE bt.block_id = b.id AND bt.tag_type = 'persona' AND bt.tag_value IN ({ph}))"
            ));
            for persona in personas {
                bind.push(persona);
            }
        }
        if let Some(ref domains) = filter.domains {
            let ph = sql_placeholders(bind.len() + 1, domains.len());
            sql.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM block_tags bt WHERE bt.block_id = b.id AND bt.tag_type = 'domain' AND bt.tag_value IN ({ph}))"
            ));
            for domain in domains {
                bind.push(domain);
            }
        }

        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare block filter query: {e}"))?;
        let rows = stmt
            .query_map(bind.as_slice(), |r| r.get::<_, String>(0))
            .map_err(|e| format!("Failed to execute block filter query: {e}"))?;
        for row in rows {
            matching.insert(row.map_err(|e| format!("Failed to read filtered block id: {e}"))?);
        }
    }

    Ok(matching)
}

#[derive(Default)]
struct BlockTags {
    personas: Vec<String>,
    domains: Vec<String>,
}

fn load_block_tags_batch(
    conn: &Connection,
    block_ids: &[&str],
) -> Result<HashMap<String, BlockTags>, String> {
    let unique = dedup_str_ids(block_ids);
    let mut tags: HashMap<String, BlockTags> = HashMap::with_capacity(unique.len());
    for chunk in unique.chunks(SQL_IN_CHUNK_SIZE) {
        let ph = sql_placeholders(1, chunk.len());
        let sql = format!(
            "SELECT block_id, tag_type, tag_value
             FROM block_tags
             WHERE block_id IN ({ph})
             ORDER BY block_id, tag_type, rowid"
        );
        let bind: Vec<&dyn rusqlite::types::ToSql> = chunk
            .iter()
            .map(|id| id as &dyn rusqlite::types::ToSql)
            .collect();
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare block_tags batch query: {e}"))?;
        let rows = stmt
            .query_map(bind.as_slice(), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("Failed to query block_tags batch: {e}"))?;
        for row in rows {
            let (block_id, tag_type, tag_value) =
                row.map_err(|e| format!("Failed to read block_tags row: {e}"))?;
            let entry = tags.entry(block_id).or_default();
            if tag_type == "persona" {
                entry.personas.push(tag_value);
            } else if tag_type == "domain" {
                entry.domains.push(tag_value);
            }
        }
    }
    Ok(tags)
}

fn hydrate_chunks_batch(
    conn: &Connection,
    chunk_ids: &[&str],
) -> Result<HashMap<String, (String, serde_json::Value)>, String> {
    let unique = dedup_str_ids(chunk_ids);
    let mut out = HashMap::with_capacity(unique.len());
    for chunk in unique.chunks(SQL_IN_CHUNK_SIZE) {
        let ph = sql_placeholders(1, chunk.len());
        let sql = format!("SELECT id, text, meta_json FROM kb_chunks WHERE id IN ({ph})");
        let bind: Vec<&dyn rusqlite::types::ToSql> = chunk
            .iter()
            .map(|id| id as &dyn rusqlite::types::ToSql)
            .collect();
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare kb_chunks batch query: {e}"))?;
        let rows = stmt
            .query_map(bind.as_slice(), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| format!("Failed to query kb_chunks batch: {e}"))?;
        for row in rows {
            let (id, text, meta_json) =
                row.map_err(|e| format!("Failed to read kb_chunks row: {e}"))?;
            let Some(text) = text else {
                continue;
            };
            let meta = meta_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or(serde_json::Value::Null);
            out.insert(id, (text, meta));
        }
    }
    Ok(out)
}

fn hydrate_blocks_batch(
    conn: &Connection,
    block_ids: &[&str],
) -> Result<HashMap<String, (String, serde_json::Value)>, String> {
    let unique = dedup_str_ids(block_ids);
    let mut out = HashMap::with_capacity(unique.len());
    for chunk in unique.chunks(SQL_IN_CHUNK_SIZE) {
        let ph = sql_placeholders(1, chunk.len());
        let sql = format!("SELECT id, json FROM blocks WHERE id IN ({ph})");
        let bind: Vec<&dyn rusqlite::types::ToSql> = chunk
            .iter()
            .map(|id| id as &dyn rusqlite::types::ToSql)
            .collect();
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare blocks batch query: {e}"))?;
        let rows = stmt
            .query_map(bind.as_slice(), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|e| format!("Failed to query blocks batch: {e}"))?;
        for row in rows {
            let (id, json) = row.map_err(|e| format!("Failed to read blocks row: {e}"))?;
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&json) else {
                eprintln!("[career_db] skipping block with invalid JSON: {id}");
                continue;
            };
            let text = value
                .get("embeddingText")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .or_else(|| {
                    let title = value.get("title").and_then(|v| v.as_str()).unwrap_or("");
                    let org = value.get("org").and_then(|v| v.as_str()).unwrap_or("");
                    Some(format!("{title} {org}").trim().to_string())
                })
                .unwrap_or_default();
            out.insert(id, (text, value));
        }
    }
    Ok(out)
}

fn hydrate_child_rows_batch(
    conn: &Connection,
    child_ids: &[&str],
    table: &str,
    text_col: &str,
    json_col: &str,
    meta_key: &str,
) -> Result<HashMap<String, (String, serde_json::Value)>, String> {
    struct ChildRow {
        id: String,
        block_id: String,
        text: String,
        child_json: String,
        title: Option<String>,
        org: Option<String>,
        kind: Option<String>,
    }

    let unique = dedup_str_ids(child_ids);
    let mut fetched: Vec<ChildRow> = Vec::with_capacity(unique.len());
    for chunk in unique.chunks(SQL_IN_CHUNK_SIZE) {
        let ph = sql_placeholders(1, chunk.len());
        let sql = format!(
            "SELECT c.id, c.block_id, c.{text_col}, c.{json_col}, b.title, b.org, b.kind
             FROM {table} c
             JOIN blocks b ON b.id = c.block_id
             WHERE c.id IN ({ph})"
        );
        let bind: Vec<&dyn rusqlite::types::ToSql> = chunk
            .iter()
            .map(|id| id as &dyn rusqlite::types::ToSql)
            .collect();
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare {table} batch query: {e}"))?;
        let rows = stmt
            .query_map(bind.as_slice(), |r| {
                Ok(ChildRow {
                    id: r.get(0)?,
                    block_id: r.get(1)?,
                    text: r.get(2)?,
                    child_json: r.get(3)?,
                    title: r.get(4)?,
                    org: r.get(5)?,
                    kind: r.get(6)?,
                })
            })
            .map_err(|e| format!("Failed to query {table} batch: {e}"))?;
        for row in rows {
            fetched.push(row.map_err(|e| format!("Failed to read {table} row: {e}"))?);
        }
    }

    let block_ids: Vec<&str> = fetched.iter().map(|r| r.block_id.as_str()).collect();
    let tags_by_block = load_block_tags_batch(conn, &block_ids)?;

    let mut out = HashMap::with_capacity(fetched.len());
    for row in fetched {
        let child_val: serde_json::Value =
            serde_json::from_str(&row.child_json).unwrap_or(serde_json::Value::Null);
        let (personas, domains) = tags_by_block
            .get(&row.block_id)
            .map(|t| (t.personas.as_slice(), t.domains.as_slice()))
            .unwrap_or((&[], &[]));
        let meta = serde_json::json!({
            "blockId": row.block_id,
            "title": row.title,
            "org": row.org,
            "kind": row.kind,
            "personas": personas,
            "domains": domains,
            meta_key: child_val,
        });
        out.insert(row.id, (row.text, meta));
    }
    Ok(out)
}

fn hydrate_bullets_batch(
    conn: &Connection,
    bullet_ids: &[&str],
) -> Result<HashMap<String, (String, serde_json::Value)>, String> {
    hydrate_child_rows_batch(
        conn,
        bullet_ids,
        "block_bullets",
        "canonical",
        "bullet_json",
        "bullet",
    )
}

fn hydrate_facts_batch(
    conn: &Connection,
    fact_ids: &[&str],
) -> Result<HashMap<String, (String, serde_json::Value)>, String> {
    hydrate_child_rows_batch(conn, fact_ids, "block_facts", "text", "fact_json", "fact")
}

fn hydrate_candidates(
    conn: &Connection,
    candidates: Vec<CandidateHit>,
    limit: usize,
    path_label: &str,
) -> Result<Vec<ScoredHit>, String> {
    if candidates.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }

    let mut hits = Vec::with_capacity(candidates.len().min(limit));
    let mut offset = 0usize;

    while offset < candidates.len() && hits.len() < limit {
        let needed = limit - hits.len();
        let end = (offset + needed).min(candidates.len());
        let slice = &candidates[offset..end];
        offset = end;

        let mut block_ids: Vec<&str> = Vec::new();
        let mut chunk_ids: Vec<&str> = Vec::new();
        let mut bullet_ids: Vec<&str> = Vec::new();
        let mut fact_ids: Vec<&str> = Vec::new();
        for c in slice {
            match c.owner_kind.as_str() {
                "block" => block_ids.push(c.owner_id.as_str()),
                "chunk" => chunk_ids.push(c.owner_id.as_str()),
                "bullet" => bullet_ids.push(c.owner_id.as_str()),
                "fact" => fact_ids.push(c.owner_id.as_str()),
                _ => {}
            }
        }

        let blocks = if block_ids.is_empty() {
            HashMap::new()
        } else {
            hydrate_blocks_batch(conn, &block_ids)?
        };
        let chunks = if chunk_ids.is_empty() {
            HashMap::new()
        } else {
            hydrate_chunks_batch(conn, &chunk_ids)?
        };
        let bullets = if bullet_ids.is_empty() {
            HashMap::new()
        } else {
            hydrate_bullets_batch(conn, &bullet_ids)?
        };
        let facts = if fact_ids.is_empty() {
            HashMap::new()
        } else {
            hydrate_facts_batch(conn, &fact_ids)?
        };

        for c in slice {
            let resolved = match c.owner_kind.as_str() {
                "block" => blocks.get(&c.owner_id).cloned(),
                "chunk" => chunks.get(&c.owner_id).cloned(),
                "bullet" => bullets.get(&c.owner_id).cloned(),
                "fact" => facts.get(&c.owner_id).cloned(),
                _ => Some((String::new(), serde_json::Value::Null)),
            };
            let Some((text, meta)) = resolved else {
                eprintln!(
                    "[career_db] skipping orphaned {path_label} hit {}:{}",
                    c.owner_kind, c.owner_id
                );
                continue;
            };
            hits.push(ScoredHit {
                owner_id: c.owner_id.clone(),
                owner_kind: c.owner_kind.clone(),
                score: c.score,
                text,
                meta,
            });
            if hits.len() >= limit {
                break;
            }
        }
    }
    Ok(hits)
}

#[cfg(test)]
fn resolve_hit_text(
    conn: &Connection,
    owner_id: &str,
    owner_kind: &str,
) -> Result<(String, serde_json::Value), String> {
    let mut map = match owner_kind {
        "chunk" => hydrate_chunks_batch(conn, &[owner_id])?,
        "block" => hydrate_blocks_batch(conn, &[owner_id])?,
        "bullet" => hydrate_bullets_batch(conn, &[owner_id])?,
        "fact" => hydrate_facts_batch(conn, &[owner_id])?,
        _ => return Ok((String::new(), serde_json::Value::Null)),
    };
    map.remove(owner_id)
        .ok_or_else(|| format!("Failed to load {owner_kind} {owner_id}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::career_db::schema::{init_schema, seed_default_personas};

    #[test]
    fn pack_unpack_roundtrip() {
        let v = vec![0.1f32, -2.5, 3.0];
        let bytes = pack_f32_le(&v);
        let back = unpack_f32_le(&bytes).unwrap();
        assert_eq!(back.len(), 3);
        assert!((back[0] - 0.1).abs() < 1e-6);
        assert!((back[1] + 2.5).abs() < 1e-6);
    }

    fn insert_test_block(conn: &Connection, id: &str, kind: &str, json: &str) {
        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
            params![id, kind, json],
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(json).unwrap();
        crate::career_db::schema::sync_block_normalized_from_value(conn, id, &value).unwrap();
    }

    #[test]
    fn vector_search_ranks_by_cosine() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        seed_default_personas(&conn).unwrap();

        insert_test_block(
            &conn,
            "exp_a",
            "experience",
            r#"{"id":"exp_a","kind":"experience","title":"ML Eng","org":"Acme","dateRange":{"start":"2020-01","end":null},"personas":["ai"],"domains":["mlops"],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );
        insert_test_block(
            &conn,
            "exp_b",
            "experience",
            r#"{"id":"exp_b","kind":"experience","title":"Bioinfo","org":"Lab","dateRange":{"start":"2020-01","end":null},"personas":["life-sciences"],"domains":["genomics"],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );

        let a = vec![1.0f32, 0.0, 0.0];
        let b = vec![0.0f32, 1.0, 0.0];
        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["exp_a", "block", "test", 3, pack_f32_le(&a)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["exp_b", "block", "test", 3, pack_f32_le(&b)],
        )
        .unwrap();

        let hits = vector_search(
            &conn,
            &[1.0, 0.0, 0.0],
            2,
            &SearchFilter {
                owner_kind: Some("block".into()),
                model: Some("test".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].owner_id, "exp_a");
        assert!(hits[0].score > hits[1].score);

        let filtered = vector_search(
            &conn,
            &[1.0, 0.0, 0.0],
            5,
            &SearchFilter {
                owner_kind: Some("block".into()),
                personas: Some(vec!["life-sciences".into()]),
                model: Some("test".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].owner_id, "exp_b");
    }

    #[test]
    fn resolve_bullet_hit_text() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        insert_test_block(
            &conn,
            "exp_1",
            "experience",
            r#"{"id":"exp_1","kind":"experience","title":"Eng","org":"Acme","dateRange":{"start":"2020-01","end":null},"personas":["ai"],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[{"id":"b1","canonical":"Shipped X","variants":{},"metrics":[],"evidenceRefs":[],"locked":false}],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );

        let (text, meta) = resolve_hit_text(&conn, "b1", "bullet").unwrap();
        assert_eq!(text, "Shipped X");
        assert_eq!(meta.get("blockId").and_then(|v| v.as_str()), Some("exp_1"));
        assert_eq!(meta.get("title").and_then(|v| v.as_str()), Some("Eng"));
    }

    #[test]
    fn resolve_fact_hit_text() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        insert_test_block(
            &conn,
            "exp_1",
            "experience",
            r#"{"id":"exp_1","kind":"experience","title":"Eng","org":"Acme","dateRange":{"start":"2020-01","end":null},"personas":["ai"],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[],"facts":[{"id":"f1","text":"Cut latency 40%","skills":["latency"],"metrics":[{"value":"40%","kind":"improvement"}],"source":"manual","createdAt":"2020-01-01T00:00:00Z"}],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );

        let (text, meta) = resolve_hit_text(&conn, "f1", "fact").unwrap();
        assert_eq!(text, "Cut latency 40%");
        assert_eq!(meta.get("blockId").and_then(|v| v.as_str()), Some("exp_1"));
        assert_eq!(meta.get("title").and_then(|v| v.as_str()), Some("Eng"));
        assert_eq!(
            meta.get("fact")
                .and_then(|v| v.get("text"))
                .and_then(|v| v.as_str()),
            Some("Cut latency 40%")
        );
    }

    #[test]
    fn search_scopes_to_one_model() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        insert_test_block(
            &conn,
            "exp_a",
            "experience",
            r#"{"id":"exp_a","kind":"experience","title":"A","org":"O","dateRange":{"start":"2020-01","end":null},"personas":[],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );

        let v = vec![1.0f32, 0.0];
        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["exp_a", "block", "model-a", 2, pack_f32_le(&v)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["exp_a", "block", "model-b", 2, pack_f32_le(&v)],
        )
        .unwrap();

        // Without explicit model, densest/first model wins — still one model.
        let hits = vector_search(
            &conn,
            &[1.0, 0.0],
            5,
            &SearchFilter {
                owner_kind: Some("block".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 1);

        let hits_b = vector_search(
            &conn,
            &[1.0, 0.0],
            5,
            &SearchFilter {
                owner_kind: Some("block".into()),
                model: Some("model-b".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(hits_b.len(), 1);
    }

    /// Equal dimensions cannot tell embed models apart (nomic-embed-text and
    /// EmbeddingGemma 2 are both 768-d). Midway through a re-embed the retired
    /// model still owns most rows, and densest-by-dim would score a query from
    /// the active model against them. Without an explicit model, search the
    /// model the last write recorded.
    #[test]
    fn search_without_model_uses_active_embed_model_not_densest_same_dim() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        for id in ["exp_a", "exp_b", "exp_c"] {
            insert_test_block(
                &conn,
                id,
                "experience",
                &format!(
                    r#"{{"id":"{id}","kind":"experience","title":"T","org":"O","dateRange":{{"start":"2020-01","end":null}},"personas":[],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}}"#
                ),
            );
        }
        let item = |id: &str, model: &str| crate::career_db::EmbeddingItem {
            owner_id: id.into(),
            owner_kind: "block".into(),
            model: model.into(),
            vec: vec![1.0, 0.0],
        };
        crate::career_db::store_embeddings_blocking(
            &conn,
            &[
                item("exp_a", "old"),
                item("exp_b", "old"),
                item("exp_c", "old"),
            ],
        )
        .unwrap();
        // The re-embed under the new model has only reached exp_a.
        crate::career_db::store_embeddings_blocking(&conn, &[item("exp_a", "new")]).unwrap();
        assert_eq!(active_embed_model(&conn).unwrap().as_deref(), Some("new"));

        let hits = vector_search(
            &conn,
            &[1.0, 0.0],
            5,
            &SearchFilter {
                owner_kind: Some("block".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.owner_id.as_str()).collect();
        assert_eq!(ids, vec!["exp_a"], "searched the retired model's vectors");
    }

    /// An embedding whose source row is gone must degrade to a skipped hit,
    /// not abort the search (previously the ANN path errored out and even the
    /// brute-force fallback propagated the failure for the whole query).
    #[test]
    fn orphaned_embeddings_are_skipped_not_fatal() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["chk_ghost", "chunk", "test", 2, pack_f32_le(&[1.0, 0.0])],
        )
        .unwrap();

        let hits = vector_search(
            &conn,
            &[1.0, 0.0],
            5,
            &SearchFilter {
                owner_kind: Some("chunk".into()),
                model: Some("test".into()),
                ..Default::default()
            },
        )
        .unwrap_or_else(|e| panic!("orphaned hit aborted vector_search: {e}"));
        assert!(hits.is_empty());
    }

    /// If `stable_rowid`'s derivation ever changes meaning (Rust release
    /// altering DefaultHasher), the stored marker must mismatch and force an
    /// ANN rebuild that rewrites the marker — otherwise stale rowids silently
    /// diverge from freshly computed ones.
    #[test]
    fn rowid_hasher_version_mismatch_forces_rebuild() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        insert_test_block(
            &conn,
            "exp_v",
            "experience",
            r#"{"id":"exp_v","kind":"experience","title":"V","org":"O","dateRange":{"start":"2020-01","end":null},"personas":[],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );
        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["exp_v", "block", "test", 2, pack_f32_le(&[1.0, 0.0])],
        )
        .unwrap();

        // Simulate an index built by an older binary with a different hasher.
        meta_set(&conn, "vec_dim", "2").unwrap();
        meta_set(&conn, "vec_rowid_hasher_version", "legacy-hasher-v0").unwrap();

        let hits = vector_search(
            &conn,
            &[1.0, 0.0],
            5,
            &SearchFilter {
                owner_kind: Some("block".into()),
                model: Some("test".into()),
                ..Default::default()
            },
        )
        .unwrap_or_else(|e| panic!("search after marker mismatch failed: {e}"));
        assert_eq!(hits.len(), 1);

        let marker = meta_get(&conn, "vec_rowid_hasher_version")
            .unwrap()
            .unwrap_or_default();
        assert_eq!(
            marker, ROWID_HASHER_VERSION,
            "mismatching marker was not rebuilt"
        );
    }

    #[test]
    fn test_canonical_embed_label() {
        assert_eq!(
            canonical_embed_label("nomic-embed-text:latest"),
            "nomic-embed-text"
        );
        assert_eq!(
            canonical_embed_label("embeddinggemma-2-tessl:latest"),
            "embeddinggemma-2-tessl"
        );
        assert_eq!(
            canonical_embed_label("nomic-embed-text:v1.5"),
            "nomic-embed-text:v1.5"
        );
        assert_eq!(
            canonical_embed_label("nomic-embed-text"),
            "nomic-embed-text"
        );
    }

    #[test]
    fn search_equivalence_with_latest_tag() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        insert_test_block(
            &conn,
            "exp_eq",
            "experience",
            r#"{"id":"exp_eq","kind":"experience","title":"T","org":"O","dateRange":{"start":"2020-01","end":null},"personas":[],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );

        // Store with canonical model name
        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["exp_eq", "block", "nomic-embed-text", 2, pack_f32_le(&[1.0, 0.0])],
        )
        .unwrap();

        // Search with ':latest' model filter finds the canonical vector
        let hits = vector_search(
            &conn,
            &[1.0, 0.0],
            5,
            &SearchFilter {
                owner_kind: Some("block".into()),
                model: Some("nomic-embed-text:latest".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].owner_id, "exp_eq");

        // Search with canonical model filter also finds it
        let hits_canonical = vector_search(
            &conn,
            &[1.0, 0.0],
            5,
            &SearchFilter {
                owner_kind: Some("block".into()),
                model: Some("nomic-embed-text".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(hits_canonical.len(), 1);
        assert_eq!(hits_canonical[0].owner_id, "exp_eq");
    }

    #[test]
    fn filtered_search_supports_kinds_personas_domains_and_empty_lists() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        insert_test_block(
            &conn,
            "blk_match",
            "experience",
            r#"{"id":"blk_match","kind":"experience","title":"ML Lead","org":"Acme","dateRange":{"start":"2020-01","end":null},"personas":["ai"],"domains":["mlops"],"skills":[],"seniorityLevel":"staff","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );
        insert_test_block(
            &conn,
            "blk_wrong_kind",
            "project",
            r#"{"id":"blk_wrong_kind","kind":"project","title":"Side Proj","org":"OSS","dateRange":{"start":"2020-01","end":null},"personas":["ai"],"domains":["mlops"],"skills":[],"seniorityLevel":"staff","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );
        insert_test_block(
            &conn,
            "blk_wrong_domain",
            "experience",
            r#"{"id":"blk_wrong_domain","kind":"experience","title":"Bio Eng","org":"Lab","dateRange":{"start":"2020-01","end":null},"personas":["ai"],"domains":["genomics"],"skills":[],"seniorityLevel":"staff","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );

        let items = [
            ("blk_match", "block", vec![1.0, 0.0]),
            ("blk_wrong_kind", "block", vec![1.0, 0.0]),
            ("blk_wrong_domain", "block", vec![1.0, 0.0]),
            ("chk_non_block", "chunk", vec![1.0, 0.0]),
        ];
        for (id, kind, vec) in items {
            conn.execute(
                "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, 'test', 2, ?3)",
                params![id, kind, pack_f32_le(&vec)],
            )
            .unwrap();
        }

        let combined = SearchFilter {
            owner_kind: None,
            kinds: Some(vec!["experience".into()]),
            personas: Some(vec!["ai".into()]),
            domains: Some(vec!["mlops".into()]),
            model: Some("test".into()),
        };

        for hits in [
            vector_search_ann(&conn, &[1.0, 0.0], 10, &combined, Some("test")).unwrap(),
            vector_search_brute(&conn, &[1.0, 0.0], 10, &combined, Some("test")).unwrap(),
        ] {
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].owner_id, "blk_match");
        }

        // Empty filter list must match nothing.
        let empty_personas = SearchFilter {
            owner_kind: Some("block".into()),
            personas: Some(vec![]),
            model: Some("test".into()),
            ..Default::default()
        };
        assert!(
            vector_search_ann(&conn, &[1.0, 0.0], 10, &empty_personas, Some("test"))
                .unwrap()
                .is_empty()
        );
        assert!(
            vector_search_brute(&conn, &[1.0, 0.0], 10, &empty_personas, Some("test"))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn bullet_and_fact_search_hydrates_exact_meta_and_skips_orphans() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        insert_test_block(
            &conn,
            "exp_1",
            "experience",
            r#"{"id":"exp_1","kind":"experience","title":"Staff Eng","org":"Acme","dateRange":{"start":"2020-01","end":null},"personas":["ai","management"],"domains":["mlops"],"skills":[],"seniorityLevel":"staff","bullets":[{"id":"b1","canonical":"Shipped ANN search","variants":{},"metrics":[],"evidenceRefs":[],"locked":false}],"facts":[{"id":"f1","text":"Cut latency 90%","skills":["sqlite"],"metrics":[],"source":"manual","createdAt":"2020-01-01T00:00:00Z"}],"updatedAt":"2020-01-01T00:00:00Z"}"#,
        );

        for (id, kind, vec) in [
            ("b_orphan", "bullet", vec![1.0f32, 0.0]),
            ("b1", "bullet", vec![0.9, 0.1]),
            ("f_orphan", "fact", vec![1.0, 0.0]),
            ("f1", "fact", vec![0.9, 0.1]),
        ] {
            conn.execute(
                "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, 'test', 2, ?3)",
                params![id, kind, pack_f32_le(&vec)],
            )
            .unwrap();
        }

        let bullet_filter = SearchFilter {
            owner_kind: Some("bullet".into()),
            model: Some("test".into()),
            ..Default::default()
        };
        for hits in [
            vector_search_ann(&conn, &[1.0, 0.0], 5, &bullet_filter, Some("test")).unwrap(),
            vector_search_brute(&conn, &[1.0, 0.0], 5, &bullet_filter, Some("test")).unwrap(),
        ] {
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].owner_id, "b1");
            assert_eq!(hits[0].text, "Shipped ANN search");
            assert_eq!(hits[0].meta["blockId"], "exp_1");
            assert_eq!(hits[0].meta["title"], "Staff Eng");
            assert_eq!(hits[0].meta["org"], "Acme");
            assert_eq!(hits[0].meta["kind"], "experience");
            assert_eq!(
                hits[0].meta["personas"],
                serde_json::json!(["ai", "management"])
            );
            assert_eq!(hits[0].meta["domains"], serde_json::json!(["mlops"]));
            assert_eq!(hits[0].meta["bullet"]["id"], "b1");
        }

        let fact_filter = SearchFilter {
            owner_kind: Some("fact".into()),
            model: Some("test".into()),
            ..Default::default()
        };
        for hits in [
            vector_search_ann(&conn, &[1.0, 0.0], 5, &fact_filter, Some("test")).unwrap(),
            vector_search_brute(&conn, &[1.0, 0.0], 5, &fact_filter, Some("test")).unwrap(),
        ] {
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].owner_id, "f1");
            assert_eq!(hits[0].text, "Cut latency 90%");
            assert_eq!(hits[0].meta["blockId"], "exp_1");
            assert_eq!(hits[0].meta["fact"]["id"], "f1");
        }
    }

    #[test]
    fn batched_filtering_and_hydration_chunks_above_sqlite_variable_limit() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let count = SQL_IN_CHUNK_SIZE + 150;
        let mut ids = Vec::with_capacity(count);
        for i in 0..count {
            let id = format!("blk_{i}");
            let json = format!(
                r#"{{"id":"{id}","kind":"experience","title":"Eng {i}","org":"Org","dateRange":{{"start":"2020-01","end":null}},"personas":["ai"],"domains":["mlops"],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}}"#
            );
            insert_test_block(&conn, &id, "experience", &json);
            ids.push(id);
        }

        let id_refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let filter = SearchFilter {
            kinds: Some(vec!["experience".into()]),
            personas: Some(vec!["ai".into()]),
            domains: Some(vec!["mlops".into()]),
            ..Default::default()
        };
        let matched = filter_matching_block_ids(&conn, &id_refs, &filter).unwrap();
        assert_eq!(matched.len(), count);

        let hydrated = hydrate_blocks_batch(&conn, &id_refs).unwrap();
        assert_eq!(hydrated.len(), count);
    }

    #[test]
    fn explain_query_plan_uses_indexes_for_filtering_and_hydration() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let explain = |sql: &str| -> Vec<String> {
            let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            stmt.query_map([], |r| r.get::<_, String>(3))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };

        let filter_plan = explain(
            "SELECT b.id FROM blocks b
             WHERE b.id IN ('b1', 'b2')
               AND b.kind IN ('experience')
               AND EXISTS (SELECT 1 FROM block_tags bt WHERE bt.block_id = b.id AND bt.tag_type = 'persona' AND bt.tag_value IN ('ai'))
               AND EXISTS (SELECT 1 FROM block_tags bt WHERE bt.block_id = b.id AND bt.tag_type = 'domain' AND bt.tag_value IN ('mlops'))",
        );
        let filter_text = filter_plan.join(" | ");
        assert!(
            filter_text.contains("SEARCH b USING INDEX")
                && filter_text.contains("SEARCH bt USING COVERING INDEX"),
            "expected indexed SEARCH in filter plan, got: {filter_text}"
        );
        assert!(
            !filter_text.contains("SCAN b") && !filter_text.contains("SCAN bt"),
            "unexpected table SCAN in filter plan: {filter_text}"
        );

        let bullet_plan = explain(
            "SELECT c.id, c.block_id, c.canonical, c.bullet_json, b.title, b.org, b.kind
             FROM block_bullets c
             JOIN blocks b ON b.id = c.block_id
             WHERE c.id IN ('bul1', 'bul2')",
        );
        let bullet_text = bullet_plan.join(" | ");
        assert!(
            bullet_text.contains("SEARCH c USING INDEX")
                && bullet_text.contains("SEARCH b USING INDEX"),
            "expected indexed SEARCH in bullet hydration plan, got: {bullet_text}"
        );
        assert!(
            !bullet_text.contains("SCAN c") && !bullet_text.contains("SCAN b"),
            "unexpected table SCAN in bullet hydration plan: {bullet_text}"
        );

        let fact_plan = explain(
            "SELECT c.id, c.block_id, c.text, c.fact_json, b.title, b.org, b.kind
             FROM block_facts c
             JOIN blocks b ON b.id = c.block_id
             WHERE c.id IN ('fac1', 'fac2')",
        );
        let fact_text = fact_plan.join(" | ");
        assert!(
            fact_text.contains("SEARCH c USING INDEX")
                && fact_text.contains("SEARCH b USING INDEX"),
            "expected indexed SEARCH in fact hydration plan, got: {fact_text}"
        );
        assert!(
            !fact_text.contains("SCAN c") && !fact_text.contains("SCAN b"),
            "unexpected table SCAN in fact hydration plan: {fact_text}"
        );

        let tags_plan = explain(
            "SELECT block_id, tag_type, tag_value
             FROM block_tags
             WHERE block_id IN ('b1', 'b2')
             ORDER BY block_id, tag_type, rowid",
        );
        let tags_text = tags_plan.join(" | ");
        assert!(
            tags_text.contains("SEARCH block_tags USING"),
            "expected indexed SEARCH in block_tags plan, got: {tags_text}"
        );
        assert!(
            !tags_text.contains("SCAN block_tags"),
            "unexpected table SCAN in block_tags plan: {tags_text}"
        );
    }

    #[test]
    #[ignore = "benchmark: run with --ignored --nocapture"]
    fn bench_vector_search_performance() {
        use crate::career_db::{
            store_embeddings_blocking, upsert_block_blocking, BlockFact, Bullet, DateRange,
            EmbeddingItem, ExperienceBlock,
        };
        use std::time::Instant;

        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let num_blocks = 300usize;
        let bullets_per_block = 5usize;
        let facts_per_block = 5usize;
        let dim = 32usize;

        let make_vec = |seed: usize| -> Vec<f32> {
            (0..dim)
                .map(|d| {
                    (((seed.wrapping_mul(31) + d.wrapping_mul(17)) % 100) as f32) / 100.0 + 0.01
                })
                .collect()
        };

        let mut embeddings =
            Vec::with_capacity(num_blocks * (1 + bullets_per_block + facts_per_block));
        for i in 0..num_blocks {
            let block_id = format!("blk_{i}");
            let kind = match i % 3 {
                0 => "experience",
                1 => "project",
                _ => "education",
            };
            let personas = if i % 4 == 0 {
                vec!["ai".to_string(), "management".to_string()]
            } else if i % 4 == 1 {
                vec!["life-sciences".to_string()]
            } else {
                vec!["management".to_string()]
            };
            let domains = if i % 3 == 0 {
                vec!["mlops".to_string(), "distributed-systems".to_string()]
            } else {
                vec!["genomics".to_string()]
            };

            let bullets: Vec<Bullet> = (0..bullets_per_block)
                .map(|j| {
                    let bid = format!("bul_{i}_{j}");
                    embeddings.push(EmbeddingItem {
                        owner_id: bid.clone(),
                        owner_kind: "bullet".into(),
                        model: "bench-model".into(),
                        vec: make_vec(i * 100 + j + 1),
                    });
                    Bullet {
                        id: bid,
                        canonical: format!(
                            "Delivered scalable ML pipeline {i}-{j} cutting p99 latency by 40%"
                        ),
                        variants: serde_json::Map::new(),
                        metrics: vec![],
                        evidence_refs: vec![],
                        locked: false,
                    }
                })
                .collect();

            let facts: Vec<BlockFact> = (0..facts_per_block)
                .map(|j| {
                    let fid = format!("fac_{i}_{j}");
                    embeddings.push(EmbeddingItem {
                        owner_id: fid.clone(),
                        owner_kind: "fact".into(),
                        model: "bench-model".into(),
                        vec: make_vec(i * 100 + 50 + j),
                    });
                    BlockFact {
                        id: fid,
                        text: format!("Reduced inference cost by 35% for workload {i}-{j}"),
                        skills: vec!["rust".into(), "sqlite".into()],
                        metrics: vec![],
                        source: "manual".into(),
                        created_at: "2025-01-01T00:00:00Z".into(),
                    }
                })
                .collect();

            let block = ExperienceBlock {
                id: block_id.clone(),
                kind: kind.into(),
                title: format!("Staff Engineer {i}"),
                org: format!("Org {i}"),
                date_range: DateRange {
                    start: "2022-01".into(),
                    end: None,
                },
                personas,
                domains,
                skills: vec![],
                seniority_level: "staff".into(),
                location: Some("San Francisco, CA".into()),
                url: None,
                url_label: None,
                extra: None,
                bullets,
                facts,
                notes: Some("Detailed career notes ".repeat(20)),
                embedding_text: Some(format!("Staff Engineer {i} Org {i} mlops")),
                updated_at: "1700000000000".into(),
            };
            upsert_block_blocking(&conn, &block).unwrap();
            embeddings.push(EmbeddingItem {
                owner_id: block_id,
                owner_kind: "block".into(),
                model: "bench-model".into(),
                vec: make_vec(i + 1),
            });
        }
        store_embeddings_blocking(&conn, &embeddings).unwrap();

        let query = make_vec(7);
        let block_filter = SearchFilter {
            owner_kind: Some("block".into()),
            personas: Some(vec!["ai".into()]),
            domains: Some(vec!["mlops".into()]),
            kinds: Some(vec!["experience".into()]),
            model: Some("bench-model".into()),
        };
        let bullet_filter = SearchFilter {
            owner_kind: Some("bullet".into()),
            model: Some("bench-model".into()),
            ..Default::default()
        };
        let fact_filter = SearchFilter {
            owner_kind: Some("fact".into()),
            model: Some("bench-model".into()),
            ..Default::default()
        };

        // Warmup
        let _ = vector_search_ann(&conn, &query, 10, &block_filter, Some("bench-model")).unwrap();
        let _ = vector_search_brute(&conn, &query, 10, &block_filter, Some("bench-model")).unwrap();
        let _ = vector_search_ann(&conn, &query, 20, &bullet_filter, Some("bench-model")).unwrap();
        let _ =
            vector_search_brute(&conn, &query, 20, &bullet_filter, Some("bench-model")).unwrap();
        let _ = vector_search_ann(&conn, &query, 20, &fact_filter, Some("bench-model")).unwrap();
        let _ = vector_search_brute(&conn, &query, 20, &fact_filter, Some("bench-model")).unwrap();

        let iters = 20usize;
        let bench = |name: &str, f: &dyn Fn() -> usize| {
            let start = Instant::now();
            let mut total_hits = 0usize;
            for _ in 0..iters {
                total_hits += f();
            }
            let avg_ms = start.elapsed().as_secs_f64() * 1000.0 / (iters as f64);
            println!(
                "BENCH {name}: avg={avg_ms:.3} ms/op (iters={iters}, hits_per_op={})",
                total_hits / iters
            );
        };

        bench("ann_filtered_blocks_k10", &|| {
            vector_search_ann(&conn, &query, 10, &block_filter, Some("bench-model"))
                .unwrap()
                .len()
        });
        bench("brute_filtered_blocks_k10", &|| {
            vector_search_brute(&conn, &query, 10, &block_filter, Some("bench-model"))
                .unwrap()
                .len()
        });
        bench("ann_bullets_k20", &|| {
            vector_search_ann(&conn, &query, 20, &bullet_filter, Some("bench-model"))
                .unwrap()
                .len()
        });
        bench("brute_bullets_k20", &|| {
            vector_search_brute(&conn, &query, 20, &bullet_filter, Some("bench-model"))
                .unwrap()
                .len()
        });
        bench("ann_facts_k20", &|| {
            vector_search_ann(&conn, &query, 20, &fact_filter, Some("bench-model"))
                .unwrap()
                .len()
        });
        bench("brute_facts_k20", &|| {
            vector_search_brute(&conn, &query, 20, &fact_filter, Some("bench-model"))
                .unwrap()
                .len()
        });
    }
}
