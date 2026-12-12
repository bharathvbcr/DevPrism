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
/// Maximum number of IDs bound in a single SQLite `IN (...)` clause so large
/// `k` values stay well below SQLite's bind parameter limit.
const SQLITE_IN_CHUNK_SIZE: usize = 500;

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

struct SearchCandidate {
    owner_id: String,
    owner_kind: String,
    score: f32,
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
        candidates.push(SearchCandidate {
            owner_id,
            owner_kind,
            score,
        });
    }

    let mut parsed_blocks = HashMap::new();
    let filtered = filter_block_candidates(conn, candidates, filter, &mut parsed_blocks)?;
    hydrate_candidates_up_to_k(conn, &filtered, k, &mut parsed_blocks, "ANN")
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

    let needs_block = needs_block_filter(filter);
    let mut candidates: Vec<SearchCandidate> = Vec::new();
    for row in rows {
        let (owner_id, owner_kind, blob) =
            row.map_err(|e| format!("Failed to read embedding row: {e}"))?;
        // Persona/domain/kind filters apply to experience blocks only.
        if needs_block && owner_kind != "block" {
            continue;
        }
        let vec = unpack_f32_le(&blob)?;
        if vec.len() != query_vec.len() {
            continue;
        }
        let score = cosine_similarity(query_vec, &vec);
        candidates.push(SearchCandidate {
            owner_id,
            owner_kind,
            score,
        });
    }

    let mut parsed_blocks = HashMap::new();
    let mut filtered = filter_block_candidates(conn, candidates, filter, &mut parsed_blocks)?;

    // `total_cmp` rather than `partial_cmp(...).unwrap_or(Equal)`.
    //
    // Mapping NaN to `Equal` is an intransitive comparator, and since Rust 1.81
    // the standard sort detects order violations and may panic outright with
    // "user-provided comparison function does not correctly implement a total
    // order"; where it does not panic, the ranking is simply garbage. NaN reaches
    // here whenever a stored vector holds a non-finite component (a corrupt BLOB,
    // or a frontend-supplied `1e40` that becomes `inf` on the `as f32` cast),
    // because `cosine_similarity` guards only the zero-norm case.
    filtered.sort_by(|a, b| b.score.total_cmp(&a.score));
    filtered.truncate(k);

    hydrate_candidates_up_to_k(conn, &filtered, k, &mut parsed_blocks, "search")
}

fn needs_block_filter(filter: &SearchFilter) -> bool {
    filter.personas.is_some() || filter.domains.is_some() || filter.kinds.is_some()
}

fn build_in_placeholders(start_idx: usize, count: usize) -> String {
    let mut out = String::with_capacity(count.saturating_mul(5));
    for i in 0..count {
        if i > 0 {
            out.push_str(", ");
        }
        out.push('?');
        out.push_str(&(start_idx + i).to_string());
    }
    out
}

fn block_matches_filter(value: &serde_json::Value, filter: &SearchFilter) -> bool {
    if let Some(ref kinds) = filter.kinds {
        let kind = value.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        if !kinds.iter().any(|k| k == kind) {
            return false;
        }
    }
    if let Some(ref personas) = filter.personas {
        let block_personas = value
            .get("personas")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>())
            .unwrap_or_default();
        if !personas
            .iter()
            .any(|p| block_personas.contains(&p.as_str()))
        {
            return false;
        }
    }
    if let Some(ref domains) = filter.domains {
        let block_domains = value
            .get("domains")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>())
            .unwrap_or_default();
        if !domains.iter().any(|d| block_domains.contains(&d.as_str())) {
            return false;
        }
    }
    true
}

fn load_blocks_batch(
    conn: &Connection,
    ids: &[&str],
    parsed_blocks: &mut HashMap<String, serde_json::Value>,
) -> Result<(), String> {
    let mut missing: Vec<&str> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for &id in ids {
        if !parsed_blocks.contains_key(id) && seen.insert(id) {
            missing.push(id);
        }
    }
    if missing.is_empty() {
        return Ok(());
    }

    for chunk in missing.chunks(SQLITE_IN_CHUNK_SIZE) {
        let placeholders = build_in_placeholders(1, chunk.len());
        let sql = format!("SELECT id, json FROM blocks WHERE id IN ({placeholders})");
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare batch block load: {e}"))?;
        let params_refs: Vec<&dyn rusqlite::types::ToSql> = chunk
            .iter()
            .map(|id| id as &dyn rusqlite::types::ToSql)
            .collect();
        let rows = stmt
            .query_map(params_refs.as_slice(), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("Failed to batch load blocks: {e}"))?;
        for row in rows {
            let (id, json) =
                row.map_err(|e| format!("Failed to read block row during batch load: {e}"))?;
            let value: serde_json::Value = serde_json::from_str(&json)
                .map_err(|e| format!("Invalid block JSON for {id}: {e}"))?;
            parsed_blocks.insert(id, value);
        }
    }
    Ok(())
}

fn filter_block_candidates(
    conn: &Connection,
    candidates: Vec<SearchCandidate>,
    filter: &SearchFilter,
    parsed_blocks: &mut HashMap<String, serde_json::Value>,
) -> Result<Vec<SearchCandidate>, String> {
    if !needs_block_filter(filter) {
        return Ok(candidates);
    }

    let block_candidates: Vec<SearchCandidate> = candidates
        .into_iter()
        .filter(|c| c.owner_kind == "block")
        .collect();
    if block_candidates.is_empty() {
        return Ok(Vec::new());
    }

    let block_ids: Vec<&str> = block_candidates
        .iter()
        .map(|c| c.owner_id.as_str())
        .collect();
    load_blocks_batch(conn, &block_ids, parsed_blocks)?;

    Ok(block_candidates
        .into_iter()
        .filter(|c| {
            parsed_blocks
                .get(&c.owner_id)
                .is_some_and(|value| block_matches_filter(value, filter))
        })
        .collect())
}

fn load_chunks_batch(
    conn: &Connection,
    ids: &[&str],
) -> Result<HashMap<String, (String, serde_json::Value)>, String> {
    let mut unique: Vec<&str> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for &id in ids {
        if seen.insert(id) {
            unique.push(id);
        }
    }
    let mut out = HashMap::with_capacity(unique.len());
    if unique.is_empty() {
        return Ok(out);
    }

    for chunk in unique.chunks(SQLITE_IN_CHUNK_SIZE) {
        let placeholders = build_in_placeholders(1, chunk.len());
        let sql = format!("SELECT id, text, meta_json FROM kb_chunks WHERE id IN ({placeholders})");
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare batch chunk load: {e}"))?;
        let params_refs: Vec<&dyn rusqlite::types::ToSql> = chunk
            .iter()
            .map(|id| id as &dyn rusqlite::types::ToSql)
            .collect();
        let rows = stmt
            .query_map(params_refs.as_slice(), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| format!("Failed to batch load chunks: {e}"))?;
        for row in rows {
            let (id, text, meta_json) =
                row.map_err(|e| format!("Failed to read chunk row during batch load: {e}"))?;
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

fn load_children_batch(
    conn: &Connection,
    child_kind: &str,
    ids: &[&str],
    parsed_blocks: &mut HashMap<String, serde_json::Value>,
) -> Result<HashMap<String, String>, String> {
    let mut unique: Vec<&str> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for &id in ids {
        if seen.insert(id) {
            unique.push(id);
        }
    }
    let mut child_to_block = HashMap::with_capacity(unique.len());
    if unique.is_empty() {
        return Ok(child_to_block);
    }

    for chunk in unique.chunks(SQLITE_IN_CHUNK_SIZE) {
        let placeholders = build_in_placeholders(2, chunk.len());
        let sql = format!(
            "SELECT bc.child_id, b.id, b.json
             FROM block_children bc
             JOIN blocks b ON b.id = bc.block_id
             WHERE bc.child_kind = ?1
               AND bc.child_id IN ({placeholders})"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare batch {child_kind} load: {e}"))?;
        let mut params_refs: Vec<&dyn rusqlite::types::ToSql> = Vec::with_capacity(chunk.len() + 1);
        params_refs.push(&child_kind);
        for id in chunk {
            params_refs.push(id);
        }
        let mut rows = stmt
            .query(params_refs.as_slice())
            .map_err(|e| format!("Failed to batch load {child_kind} parent blocks: {e}"))?;
        while let Some(row) = rows
            .next()
            .map_err(|e| format!("Failed to read {child_kind} join row: {e}"))?
        {
            let child_id: String = row
                .get(0)
                .map_err(|e| format!("Failed to read {child_kind} child_id: {e}"))?;
            let block_id: String = row
                .get(1)
                .map_err(|e| format!("Failed to read {child_kind} block_id: {e}"))?;
            if !parsed_blocks.contains_key(&block_id) {
                let json: String = row
                    .get(2)
                    .map_err(|e| format!("Failed to read block json for {block_id}: {e}"))?;
                let value: serde_json::Value = serde_json::from_str(&json).map_err(|e| {
                    format!("Invalid block JSON while resolving {child_kind} {child_id}: {e}")
                })?;
                parsed_blocks.insert(block_id.clone(), value);
            }
            child_to_block.insert(child_id, block_id);
        }
    }
    Ok(child_to_block)
}

fn format_block_hit(value: &serde_json::Value) -> (String, serde_json::Value) {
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
    (text, value.clone())
}

fn format_child_hit(
    value: &serde_json::Value,
    child_id: &str,
    array_key: &str,
    text_field: &str,
    meta_key: &str,
) -> Option<(String, serde_json::Value)> {
    let child = value
        .get(array_key)
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|b| b.get("id").and_then(|v| v.as_str()) == Some(child_id))
        })?;

    let text = child
        .get(text_field)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let meta = serde_json::json!({
        "blockId": value.get("id"),
        "title": value.get("title"),
        "org": value.get("org"),
        "kind": value.get("kind"),
        "personas": value.get("personas"),
        "domains": value.get("domains"),
        meta_key: child.clone(),
    });

    Some((text, meta))
}

fn hydrate_candidates_batch(
    conn: &Connection,
    candidates: &[SearchCandidate],
    parsed_blocks: &mut HashMap<String, serde_json::Value>,
    out: &mut Vec<ScoredHit>,
    log_prefix: &str,
) -> Result<(), String> {
    if candidates.is_empty() {
        return Ok(());
    }

    let mut block_ids: Vec<&str> = Vec::new();
    let mut chunk_ids: Vec<&str> = Vec::new();
    let mut bullet_ids: Vec<&str> = Vec::new();
    let mut fact_ids: Vec<&str> = Vec::new();

    for c in candidates {
        match c.owner_kind.as_str() {
            "block" => block_ids.push(c.owner_id.as_str()),
            "chunk" => chunk_ids.push(c.owner_id.as_str()),
            "bullet" => bullet_ids.push(c.owner_id.as_str()),
            "fact" => fact_ids.push(c.owner_id.as_str()),
            _ => {}
        }
    }

    load_blocks_batch(conn, &block_ids, parsed_blocks)?;
    let chunks = load_chunks_batch(conn, &chunk_ids)?;
    let bullet_parents = load_children_batch(conn, "bullet", &bullet_ids, parsed_blocks)?;
    let fact_parents = load_children_batch(conn, "fact", &fact_ids, parsed_blocks)?;

    for c in candidates {
        let resolved = match c.owner_kind.as_str() {
            "block" => parsed_blocks.get(&c.owner_id).map(format_block_hit),
            "chunk" => chunks.get(&c.owner_id).cloned(),
            "bullet" => bullet_parents
                .get(&c.owner_id)
                .and_then(|block_id| parsed_blocks.get(block_id))
                .and_then(|value| {
                    format_child_hit(value, &c.owner_id, "bullets", "canonical", "bullet")
                }),
            "fact" => fact_parents
                .get(&c.owner_id)
                .and_then(|block_id| parsed_blocks.get(block_id))
                .and_then(|value| format_child_hit(value, &c.owner_id, "facts", "text", "fact")),
            _ => Some((String::new(), serde_json::Value::Null)),
        };

        let Some((text, meta)) = resolved else {
            eprintln!(
                "[career_db] skipping orphaned {log_prefix} hit {}:{}",
                c.owner_kind, c.owner_id
            );
            continue;
        };

        out.push(ScoredHit {
            owner_id: c.owner_id.clone(),
            owner_kind: c.owner_kind.clone(),
            score: c.score,
            text,
            meta,
        });
    }

    Ok(())
}

fn hydrate_candidates_up_to_k(
    conn: &Connection,
    candidates: &[SearchCandidate],
    k: usize,
    parsed_blocks: &mut HashMap<String, serde_json::Value>,
    log_prefix: &str,
) -> Result<Vec<ScoredHit>, String> {
    let mut hits = Vec::with_capacity(k.min(candidates.len()));
    let mut cursor = 0;
    while hits.len() < k && cursor < candidates.len() {
        let needed = k - hits.len();
        let end = (cursor + needed).min(candidates.len());
        hydrate_candidates_batch(
            conn,
            &candidates[cursor..end],
            parsed_blocks,
            &mut hits,
            log_prefix,
        )?;
        cursor = end;
    }
    Ok(hits)
}

#[cfg(test)]
fn resolve_hit_text(
    conn: &Connection,
    owner_id: &str,
    owner_kind: &str,
) -> Result<(String, serde_json::Value), String> {
    let candidate = SearchCandidate {
        owner_id: owner_id.to_string(),
        owner_kind: owner_kind.to_string(),
        score: 1.0,
    };
    let mut parsed_blocks = HashMap::new();
    let mut hits = Vec::new();
    hydrate_candidates_batch(conn, &[candidate], &mut parsed_blocks, &mut hits, "resolve")?;
    hits.into_iter()
        .next()
        .map(|h| (h.text, h.meta))
        .ok_or_else(|| format!("Orphaned hit {owner_kind}:{owner_id}"))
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

    #[test]
    fn vector_search_ranks_by_cosine() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        seed_default_personas(&conn).unwrap();

        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
            params![
                "exp_a",
                "experience",
                r#"{"id":"exp_a","kind":"experience","title":"ML Eng","org":"Acme","dateRange":{"start":"2020-01","end":null},"personas":["ai"],"domains":["mlops"],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
            params![
                "exp_b",
                "experience",
                r#"{"id":"exp_b","kind":"experience","title":"Bioinfo","org":"Lab","dateRange":{"start":"2020-01","end":null},"personas":["life-sciences"],"domains":["genomics"],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#
            ],
        )
        .unwrap();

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
        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
            params![
                "exp_1",
                "experience",
                r#"{"id":"exp_1","kind":"experience","title":"Eng","org":"Acme","dateRange":{"start":"2020-01","end":null},"personas":["ai"],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[{"id":"b1","canonical":"Shipped X","variants":{},"metrics":[],"evidenceRefs":[],"locked":false}],"updatedAt":"2020-01-01T00:00:00Z"}"#
            ],
        )
        .unwrap();

        let (text, meta) = resolve_hit_text(&conn, "b1", "bullet").unwrap();
        assert_eq!(text, "Shipped X");
        assert_eq!(meta.get("blockId").and_then(|v| v.as_str()), Some("exp_1"));
        assert_eq!(meta.get("title").and_then(|v| v.as_str()), Some("Eng"));
    }

    #[test]
    fn resolve_fact_hit_text() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
            params![
                "exp_1",
                "experience",
                r#"{"id":"exp_1","kind":"experience","title":"Eng","org":"Acme","dateRange":{"start":"2020-01","end":null},"personas":["ai"],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[],"facts":[{"id":"f1","text":"Cut latency 40%","skills":["latency"],"metrics":[{"value":"40%","kind":"improvement"}],"source":"manual","createdAt":"2020-01-01T00:00:00Z"}],"updatedAt":"2020-01-01T00:00:00Z"}"#
            ],
        )
        .unwrap();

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
        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
            params![
                "exp_a",
                "experience",
                r#"{"id":"exp_a","kind":"experience","title":"A","org":"O","dateRange":{"start":"2020-01","end":null},"personas":[],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#
            ],
        )
        .unwrap();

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
            conn.execute(
                "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
                params![
                    id,
                    "experience",
                    format!(
                        r#"{{"id":"{id}","kind":"experience","title":"T","org":"O","dateRange":{{"start":"2020-01","end":null}},"personas":[],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}}"#
                    )
                ],
            )
            .unwrap();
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

        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
            params![
                "exp_v",
                "experience",
                r#"{"id":"exp_v","kind":"experience","title":"V","org":"O","dateRange":{"start":"2020-01","end":null},"personas":[],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#
            ],
        )
        .unwrap();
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

        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
            params![
                "exp_eq",
                "experience",
                r#"{"id":"exp_eq","kind":"experience","title":"T","org":"O","dateRange":{"start":"2020-01","end":null},"personas":[],"domains":[],"skills":[],"seniorityLevel":"senior","bullets":[],"updatedAt":"2020-01-01T00:00:00Z"}"#
            ],
        )
        .unwrap();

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
    fn child_hydration_explain_query_plan_uses_block_children_pk() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let mut stmt = conn
            .prepare(
                "EXPLAIN QUERY PLAN
                 SELECT bc.child_id, b.id, b.json
                 FROM block_children bc
                 JOIN blocks b ON b.id = bc.block_id
                 WHERE bc.child_kind = ?1
                   AND bc.child_id IN (?2, ?3)",
            )
            .unwrap();
        let details: Vec<String> = stmt
            .query_map(params!["bullet", "b1", "b2"], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let plan = details.join("\n");
        assert!(
            plan.contains("SEARCH bc USING PRIMARY KEY"),
            "expected block_children PK lookup, got:\n{plan}"
        );
        assert!(
            !plan.contains("SCAN blocks") && !plan.contains("SCAN b"),
            "child hydration must not scan blocks table, got:\n{plan}"
        );
        assert!(
            !plan.contains("json_each"),
            "child hydration must not use json_each, got:\n{plan}"
        );
    }

    #[test]
    fn orphaned_embeddings_skipped_across_all_owner_kinds() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        // One valid block with one bullet and one fact, plus one valid chunk.
        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
            params![
                "exp_live",
                "experience",
                r#"{"id":"exp_live","kind":"experience","title":"Live","org":"Org","personas":["ai"],"domains":["ml"],"bullets":[{"id":"b_live","canonical":"Live bullet"}],"facts":[{"id":"f_live","text":"Live fact"}]}"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_sources (id, source_type, uri, title, content_hash, ingested_at) VALUES ('src_1', 'md', 'u', 'T', 'h', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_chunks (id, source_id, text, meta_json) VALUES ('chk_live', 'src_1', 'Live chunk', '{\"page\":1}')",
            [],
        )
        .unwrap();

        // Insert orphaned embeddings with higher similarity [1.0, 0.0] and live ones with [0.9, 0.435].
        let high = pack_f32_le(&[1.0, 0.0]);
        let live = pack_f32_le(&[0.9, 0.435]);
        for (id, kind, blob) in [
            ("blk_ghost", "block", &high),
            ("exp_live", "block", &live),
            ("chk_ghost", "chunk", &high),
            ("chk_live", "chunk", &live),
            ("b_ghost", "bullet", &high),
            ("b_live", "bullet", &live),
            ("f_ghost", "fact", &high),
            ("f_live", "fact", &live),
        ] {
            conn.execute(
                "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, 'test', 2, ?3)",
                params![id, kind, blob],
            )
            .unwrap();
        }

        for (kind, expected_live) in [
            ("block", "exp_live"),
            ("chunk", "chk_live"),
            ("bullet", "b_live"),
            ("fact", "f_live"),
        ] {
            let filter = SearchFilter {
                owner_kind: Some(kind.into()),
                model: Some("test".into()),
                ..Default::default()
            };
            let ann_hits = vector_search(&conn, &[1.0, 0.0], 1, &filter).unwrap();
            assert_eq!(
                ann_hits.len(),
                1,
                "ANN should skip orphan and backfill live hit for {kind}"
            );
            assert_eq!(ann_hits[0].owner_id, expected_live);

            let brute_hits =
                vector_search_brute(&conn, &[1.0, 0.0], 5, &filter, Some("test")).unwrap();
            assert_eq!(brute_hits.len(), 1, "brute should skip orphan for {kind}");
            assert_eq!(brute_hits[0].owner_id, expected_live);
        }
    }

    fn seed_search_dataset(conn: &Connection, num_blocks: usize, children_per_block: usize) {
        conn.execute(
            "INSERT INTO kb_sources (id, source_type, uri, title, content_hash, ingested_at) VALUES ('src_bench', 'md', 'u', 'T', 'h', 0)",
            [],
        )
        .unwrap();
        let mut insert_block = conn
            .prepare(
                "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, 'experience', ?2, 0)",
            )
            .unwrap();
        let mut insert_chunk = conn
            .prepare("INSERT INTO kb_chunks (id, source_id, text, meta_json) VALUES (?1, 'src_bench', ?2, '{\"idx\":1}')")
            .unwrap();
        let mut insert_emb = conn
            .prepare("INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, 'test', 4, ?3)")
            .unwrap();

        for i in 0..num_blocks {
            let block_id = format!("blk_{i}");
            let mut bullets = Vec::with_capacity(children_per_block);
            let mut facts = Vec::with_capacity(children_per_block);
            for c in 0..children_per_block {
                let bid = format!("b_{i}_{c}");
                let fid = format!("f_{i}_{c}");
                bullets.push(serde_json::json!({
                    "id": bid,
                    "canonical": format!("Bullet {i}-{c}"),
                }));
                facts.push(serde_json::json!({
                    "id": fid,
                    "text": format!("Fact {i}-{c}"),
                }));
            }
            let persona = if i % 2 == 0 { "ai" } else { "management" };
            let domain = if i % 2 == 0 { "mlops" } else { "leadership" };
            let block_json = serde_json::json!({
                "id": block_id,
                "kind": "experience",
                "title": format!("Role {i}"),
                "org": format!("Org {i}"),
                "personas": [persona],
                "domains": [domain],
                "bullets": bullets,
                "facts": facts,
            });
            insert_block
                .execute(params![block_id, block_json.to_string()])
                .unwrap();

            let angle = (i as f32) * 0.01;
            let vec = [angle.cos(), angle.sin(), 0.25, 0.1];
            let blob = pack_f32_le(&vec);
            insert_emb
                .execute(params![block_id, "block", blob])
                .unwrap();

            let chunk_id = format!("chk_{i}");
            insert_chunk
                .execute(params![chunk_id, format!("Chunk text {i}")])
                .unwrap();
            insert_emb
                .execute(params![chunk_id, "chunk", blob])
                .unwrap();

            for c in 0..children_per_block {
                let c_angle = ((i * children_per_block + c) as f32) * 0.005;
                let c_blob = pack_f32_le(&[c_angle.cos(), c_angle.sin(), 0.15, 0.05]);
                insert_emb
                    .execute(params![format!("b_{i}_{c}"), "bullet", c_blob])
                    .unwrap();
                insert_emb
                    .execute(params![format!("f_{i}_{c}"), "fact", c_blob])
                    .unwrap();
            }
        }
    }

    #[test]
    fn query_count_stays_bounded_as_hit_count_grows() {
        use std::sync::atomic::AtomicUsize;

        static SQL_COUNT: AtomicUsize = AtomicUsize::new(0);
        fn count_sql(sql: &str) {
            // Exclude sqlite-vec's internal vec0 shadow-table lookups (`vec_embeddings_*`)
            // so we count the SQLite statements issued by `vector_search` itself.
            if !sql.contains("vec_embeddings_") {
                SQL_COUNT.fetch_add(1, Ordering::SeqCst);
            }
        }

        let _ = ensure_sqlite_vec_registered();
        let mut conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        seed_search_dataset(&conn, 60, 4);

        let query = [1.0f32, 0.0, 0.2, 0.1];
        // Warm up vec_embeddings so index-build queries aren't counted.
        let _ = vector_search(
            &conn,
            &query,
            5,
            &SearchFilter {
                owner_kind: Some("block".into()),
                model: Some("test".into()),
                ..Default::default()
            },
        )
        .unwrap();

        conn.trace(Some(count_sql));

        let cases: Vec<(&str, SearchFilter)> = vec![
            (
                "block-unfiltered",
                SearchFilter {
                    owner_kind: Some("block".into()),
                    model: Some("test".into()),
                    ..Default::default()
                },
            ),
            (
                "block-filtered",
                SearchFilter {
                    owner_kind: Some("block".into()),
                    personas: Some(vec!["ai".into()]),
                    domains: Some(vec!["mlops".into()]),
                    kinds: Some(vec!["experience".into()]),
                    model: Some("test".into()),
                },
            ),
            (
                "bullet",
                SearchFilter {
                    owner_kind: Some("bullet".into()),
                    model: Some("test".into()),
                    ..Default::default()
                },
            ),
            (
                "fact",
                SearchFilter {
                    owner_kind: Some("fact".into()),
                    model: Some("test".into()),
                    ..Default::default()
                },
            ),
            (
                "chunk",
                SearchFilter {
                    owner_kind: Some("chunk".into()),
                    model: Some("test".into()),
                    ..Default::default()
                },
            ),
            (
                "mixed",
                SearchFilter {
                    model: Some("test".into()),
                    ..Default::default()
                },
            ),
        ];

        for (label, filter) in &cases {
            SQL_COUNT.store(0, Ordering::SeqCst);
            let hits_5 = vector_search(&conn, &query, 5, filter).unwrap();
            let q_5 = SQL_COUNT.load(Ordering::SeqCst);
            assert_eq!(hits_5.len(), 5, "{label} k=5 hit count");

            SQL_COUNT.store(0, Ordering::SeqCst);
            let hits_50 = vector_search(&conn, &query, 50, filter).unwrap();
            let q_50 = SQL_COUNT.load(Ordering::SeqCst);
            assert!(
                hits_50.len() >= 25,
                "{label} k=50 returned {} hits",
                hits_50.len()
            );

            if filter.owner_kind.is_some() {
                assert_eq!(
                    q_5, q_50,
                    "{label} ANN query count should be constant between k=5 ({q_5}) and k=50 ({q_50})"
                );
                assert!(
                    q_50 <= 6,
                    "{label} ANN query count ({q_50}) exceeded small constant bound"
                );
            } else {
                // Mixed search issues at most 1 batch query per present owner_kind (<= 4).
                assert!(
                    q_50 <= 8,
                    "{label} ANN query count ({q_50}) exceeded small constant bound"
                );
            }

            // Also verify brute-force path has bounded constant query count.
            SQL_COUNT.store(0, Ordering::SeqCst);
            let brute_5 = vector_search_brute(&conn, &query, 5, filter, Some("test")).unwrap();
            let bq_5 = SQL_COUNT.load(Ordering::SeqCst);
            assert_eq!(brute_5.len(), 5, "{label} brute k=5 hit count");

            SQL_COUNT.store(0, Ordering::SeqCst);
            let brute_50 = vector_search_brute(&conn, &query, 50, filter, Some("test")).unwrap();
            let bq_50 = SQL_COUNT.load(Ordering::SeqCst);
            assert!(brute_50.len() >= 25);
            if filter.owner_kind.is_some() {
                assert_eq!(
                    bq_5, bq_50,
                    "{label} brute query count should be constant between k=5 ({bq_5}) and k=50 ({bq_50})"
                );
                assert!(
                    bq_50 <= 3,
                    "{label} brute query count ({bq_50}) exceeded small constant bound"
                );
            } else {
                assert!(
                    bq_50 <= 5,
                    "{label} brute query count ({bq_50}) exceeded small constant bound"
                );
            }
        }
        conn.trace(None);
    }

    #[test]
    fn batched_in_clause_handles_more_than_chunk_size_ids() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let total = SQLITE_IN_CHUNK_SIZE + 25;
        seed_search_dataset(&conn, total, 1);

        let filter = SearchFilter {
            owner_kind: Some("bullet".into()),
            model: Some("test".into()),
            ..Default::default()
        };
        let hits = vector_search_brute(&conn, &[1.0, 0.0, 0.2, 0.1], total, &filter, Some("test"))
            .unwrap();
        assert_eq!(hits.len(), total);
        assert!(hits.iter().all(|h| h.text.starts_with("Bullet ")));
    }
}
