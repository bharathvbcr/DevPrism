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
const IN_CLAUSE_BATCH_SIZE: usize = 500;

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

struct ScoredCandidate {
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

struct PreparedAnn<'conn> {
    dim: usize,
    delete_stmt: rusqlite::Statement<'conn>,
    insert_stmt: rusqlite::Statement<'conn>,
}

/// Reusable batched ANN writer that checks `sqlite-vec` availability once,
/// runs `ensure_vec_embeddings` once per distinct non-zero dimension, and
/// reuses prepared `DELETE`/`INSERT` statements across items in the batch.
pub(crate) struct AnnBatchUpserter<'conn> {
    conn: &'conn Connection,
    vec_available: bool,
    prepared: Option<PreparedAnn<'conn>>,
}

impl<'conn> AnnBatchUpserter<'conn> {
    pub(crate) fn new(conn: &'conn Connection) -> Self {
        Self {
            conn,
            vec_available: ensure_sqlite_vec_registered(),
            prepared: None,
        }
    }

    /// Upsert one pre-packed embedding into `vec_embeddings`.
    /// Soft-fails with a log line on ANN errors so the `embeddings` transaction
    /// is never aborted by the optional ANN index.
    pub(crate) fn upsert_packed(
        &mut self,
        owner_id: &str,
        owner_kind: &str,
        model: &str,
        dim: usize,
        blob: &[u8],
    ) {
        if !self.vec_available || dim == 0 {
            return;
        }
        if self.prepared.as_ref().map(|p| p.dim) != Some(dim) {
            // Drop any previously prepared statements before `ensure_vec_embeddings`
            // potentially drops and recreates the `vec_embeddings` virtual table.
            self.prepared = None;
            if let Err(e) = ensure_vec_embeddings(self.conn, dim) {
                eprintln!("[career_db] ANN upsert skipped ({e})");
                return;
            }
            let delete_stmt = match self
                .conn
                .prepare("DELETE FROM vec_embeddings WHERE rowid = ?1")
            {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("[career_db] ANN upsert skipped ({e})");
                    return;
                }
            };
            let insert_stmt = match self.conn.prepare(
                "INSERT INTO vec_embeddings(rowid, embedding, model, owner_kind, owner_id)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            ) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("[career_db] ANN upsert skipped ({e})");
                    return;
                }
            };
            self.prepared = Some(PreparedAnn {
                dim,
                delete_stmt,
                insert_stmt,
            });
        }

        if let Some(ref mut prepared) = self.prepared {
            let canonical = canonical_embed_label(model);
            let rowid = stable_rowid(owner_id, canonical);
            let _ = prepared.delete_stmt.execute(params![rowid]);
            if let Err(e) = prepared
                .insert_stmt
                .execute(params![rowid, blob, canonical, owner_kind, owner_id])
            {
                eprintln!("[career_db] ANN insert failed for {owner_id}: {e}");
            }
        }
    }
}

/// Upsert one row into the ANN index after writing the `embeddings` SoT row.
/// Retained for single-item callers; batch writes use [`AnnBatchUpserter`].
#[allow(dead_code)]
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
    let mut rows = stmt
        .query_map(params_refs.as_slice(), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, f64>(2)?,
            ))
        })
        .map_err(|e| format!("Failed to run ANN search: {e}"))?;

    if block_filters_active(filter) {
        let mut candidates = Vec::new();
        for row in rows {
            let (owner_id, owner_kind, distance) =
                row.map_err(|e| format!("Failed to read ANN row: {e}"))?;
            // Cosine distance → similarity in [0, 2] typically; clamp for display.
            let score = (1.0 - distance as f32).clamp(-1.0, 1.0);
            candidates.push(ScoredCandidate {
                owner_id,
                owner_kind,
                score,
            });
        }

        let (mut candidates, parsed_blocks) = filter_block_candidates(conn, candidates, filter)?;
        candidates.truncate(k);
        return hydrate_candidates(conn, candidates, k, parsed_blocks, "ANN");
    }

    // No block filters: take the first `k` ANN neighbours first so sqlite-vec
    // does not step through all `overfetch` rows in the common orphan-free case.
    let mut initial = Vec::with_capacity(k);
    for row in rows.by_ref().take(k) {
        let (owner_id, owner_kind, distance) =
            row.map_err(|e| format!("Failed to read ANN row: {e}"))?;
        // Cosine distance → similarity in [0, 2] typically; clamp for display.
        let score = (1.0 - distance as f32).clamp(-1.0, 1.0);
        initial.push(ScoredCandidate {
            owner_id,
            owner_kind,
            score,
        });
    }

    let mut hits = hydrate_candidates(conn, initial, k, HashMap::new(), "ANN")?;
    if hits.len() >= k {
        return Ok(hits);
    }

    // Rare path: one or more of the top-k ANN rows were orphaned. Drain the
    // remaining over-fetched neighbours and hydrate the shortfall in one batch.
    let mut overflow = Vec::new();
    for row in rows {
        let (owner_id, owner_kind, distance) =
            row.map_err(|e| format!("Failed to read ANN row: {e}"))?;
        let score = (1.0 - distance as f32).clamp(-1.0, 1.0);
        overflow.push(ScoredCandidate {
            owner_id,
            owner_kind,
            score,
        });
    }
    if !overflow.is_empty() {
        let remaining = k.saturating_sub(hits.len());
        let more = hydrate_candidates(conn, overflow, remaining, HashMap::new(), "ANN")?;
        hits.extend(more);
    }
    Ok(hits)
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

    let mut candidates: Vec<ScoredCandidate> = Vec::new();
    for row in rows {
        let (owner_id, owner_kind, blob) =
            row.map_err(|e| format!("Failed to read embedding row: {e}"))?;
        let vec = unpack_f32_le(&blob)?;
        if vec.len() != query_vec.len() {
            continue;
        }
        let score = cosine_similarity(query_vec, &vec);
        candidates.push(ScoredCandidate {
            owner_id,
            owner_kind,
            score,
        });
    }

    // `total_cmp` rather than `partial_cmp(...).unwrap_or(Equal)`.
    //
    // Mapping NaN to `Equal` is an intransitive comparator, and since Rust 1.81
    // the standard sort detects order violations and may panic outright with
    // "user-provided comparison function does not correctly implement a total
    // order"; where it does not panic, the ranking is simply garbage. NaN reaches
    // here whenever a stored vector holds a non-finite component (a corrupt BLOB,
    // or a frontend-supplied `1e40` that becomes `inf` on the `as f32` cast),
    // because `cosine_similarity` guards only the zero-norm case.
    candidates.sort_by(|a, b| b.score.total_cmp(&a.score));

    let (mut candidates, parsed_blocks) = filter_block_candidates(conn, candidates, filter)?;
    candidates.truncate(k);
    hydrate_candidates(conn, candidates, k, parsed_blocks, "search")
}

fn block_filters_active(filter: &SearchFilter) -> bool {
    filter.personas.is_some() || filter.domains.is_some() || filter.kinds.is_some()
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

fn dedup_ids<'a>(ids: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in ids {
        if seen.insert(id) {
            out.push(id);
        }
    }
    out
}

fn build_in_placeholders(count: usize) -> String {
    let mut out = String::with_capacity(count.saturating_mul(4));
    for idx in 1..=count {
        if idx > 1 {
            out.push_str(", ");
        }
        out.push('?');
        out.push_str(&idx.to_string());
    }
    out
}

fn batch_load_blocks(
    conn: &Connection,
    ids: &[&str],
) -> Result<HashMap<String, serde_json::Value>, String> {
    let unique = dedup_ids(ids.iter().copied());
    if unique.is_empty() {
        return Ok(HashMap::new());
    }

    let mut parsed = HashMap::with_capacity(unique.len());
    for chunk in unique.chunks(IN_CLAUSE_BATCH_SIZE) {
        let placeholders = build_in_placeholders(chunk.len());
        let sql = format!("SELECT id, json FROM blocks WHERE id IN ({placeholders})");
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare batched block lookup: {e}"))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(chunk.iter().copied()), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|e| format!("Failed to batch-load blocks: {e}"))?;
        for row in rows {
            let (id, json) = row.map_err(|e| format!("Failed to read block row: {e}"))?;
            let value: serde_json::Value = serde_json::from_str(&json)
                .map_err(|e| format!("Invalid block JSON for {id}: {e}"))?;
            parsed.insert(id, value);
        }
    }
    Ok(parsed)
}

fn batch_load_chunks(
    conn: &Connection,
    ids: &[&str],
) -> Result<HashMap<String, (String, serde_json::Value)>, String> {
    let unique = dedup_ids(ids.iter().copied());
    if unique.is_empty() {
        return Ok(HashMap::new());
    }

    let mut chunks = HashMap::with_capacity(unique.len());
    for chunk in unique.chunks(IN_CLAUSE_BATCH_SIZE) {
        let placeholders = build_in_placeholders(chunk.len());
        let sql = format!("SELECT id, text, meta_json FROM kb_chunks WHERE id IN ({placeholders})");
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare batched chunk lookup: {e}"))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(chunk.iter().copied()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| format!("Failed to batch-load chunks: {e}"))?;
        for row in rows {
            let (id, text, meta_json) =
                row.map_err(|e| format!("Failed to read chunk row: {e}"))?;
            let meta = meta_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or(serde_json::Value::Null);
            chunks.insert(id, (text, meta));
        }
    }
    Ok(chunks)
}

fn filter_block_candidates(
    conn: &Connection,
    candidates: Vec<ScoredCandidate>,
    filter: &SearchFilter,
) -> Result<(Vec<ScoredCandidate>, HashMap<String, serde_json::Value>), String> {
    if !block_filters_active(filter) {
        return Ok((candidates, HashMap::new()));
    }
    // Persona/domain/kind filters apply to experience blocks only.
    let block_candidates: Vec<ScoredCandidate> = candidates
        .into_iter()
        .filter(|c| c.owner_kind == "block")
        .collect();
    if block_candidates.is_empty() {
        return Ok((Vec::new(), HashMap::new()));
    }
    let ids: Vec<&str> = block_candidates
        .iter()
        .map(|c| c.owner_id.as_str())
        .collect();
    let parsed_blocks = batch_load_blocks(conn, &ids)?;
    let filtered = block_candidates
        .into_iter()
        .filter(|c| {
            parsed_blocks
                .get(&c.owner_id)
                .is_some_and(|v| block_matches_filter(v, filter))
        })
        .collect();
    Ok((filtered, parsed_blocks))
}

fn extract_block_text(value: &serde_json::Value) -> String {
    value
        .get("embeddingText")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or_else(|| {
            let title = value.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let org = value.get("org").and_then(|v| v.as_str()).unwrap_or("");
            Some(format!("{title} {org}").trim().to_string())
        })
        .unwrap_or_default()
}

fn build_child_hit(
    block: &serde_json::Value,
    child: &serde_json::Value,
    text_field: &str,
    meta_key: &str,
) -> (String, serde_json::Value) {
    let text = child
        .get(text_field)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let meta = serde_json::json!({
        "blockId": block.get("id"),
        "title": block.get("title"),
        "org": block.get("org"),
        "kind": block.get("kind"),
        "personas": block.get("personas"),
        "domains": block.get("domains"),
        meta_key: child.clone(),
    });
    (text, meta)
}

fn scan_blocks_single_pass(
    conn: &Connection,
    wanted_bullets: &HashSet<&str>,
    wanted_facts: &HashSet<&str>,
    wanted_blocks: &HashSet<&str>,
    resolved_bullets: &mut HashMap<String, (String, serde_json::Value)>,
    resolved_facts: &mut HashMap<String, (String, serde_json::Value)>,
    parsed_blocks: &mut HashMap<String, serde_json::Value>,
) -> Result<(), String> {
    let mut stmt = conn
        .prepare("SELECT id, json FROM blocks")
        .map_err(|e| format!("Failed to prepare blocks scan for child hydration: {e}"))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| format!("Failed to scan blocks for child hydration: {e}"))?;

    let mut remaining_blocks = wanted_blocks.len();

    for row in rows {
        let (block_id, json) =
            row.map_err(|e| format!("Failed to read block row for child hydration: {e}"))?;
        let value: serde_json::Value = serde_json::from_str(&json).map_err(|e| {
            format!("Invalid block JSON while resolving child hits for block {block_id}: {e}")
        })?;

        if !wanted_bullets.is_empty() && resolved_bullets.len() < wanted_bullets.len() {
            if let Some(arr) = value.get("bullets").and_then(|v| v.as_array()) {
                for bullet in arr {
                    if let Some(id) = bullet.get("id").and_then(|v| v.as_str()) {
                        if wanted_bullets.contains(id) && !resolved_bullets.contains_key(id) {
                            resolved_bullets.insert(
                                id.to_string(),
                                build_child_hit(&value, bullet, "canonical", "bullet"),
                            );
                        }
                    }
                }
            }
        }

        if !wanted_facts.is_empty() && resolved_facts.len() < wanted_facts.len() {
            if let Some(arr) = value.get("facts").and_then(|v| v.as_array()) {
                for fact in arr {
                    if let Some(id) = fact.get("id").and_then(|v| v.as_str()) {
                        if wanted_facts.contains(id) && !resolved_facts.contains_key(id) {
                            resolved_facts.insert(
                                id.to_string(),
                                build_child_hit(&value, fact, "text", "fact"),
                            );
                        }
                    }
                }
            }
        }

        if wanted_blocks.contains(block_id.as_str()) && !parsed_blocks.contains_key(&block_id) {
            parsed_blocks.insert(block_id, value);
            remaining_blocks = remaining_blocks.saturating_sub(1);
        }

        if resolved_bullets.len() == wanted_bullets.len()
            && resolved_facts.len() == wanted_facts.len()
            && remaining_blocks == 0
        {
            break;
        }
    }

    Ok(())
}

fn hydrate_candidates(
    conn: &Connection,
    candidates: Vec<ScoredCandidate>,
    k: usize,
    mut parsed_blocks: HashMap<String, serde_json::Value>,
    log_prefix: &str,
) -> Result<Vec<ScoredHit>, String> {
    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    let mut chunk_ids: Vec<&str> = Vec::new();
    let mut missing_block_ids: HashSet<&str> = HashSet::new();
    let mut wanted_bullets: HashSet<&str> = HashSet::new();
    let mut wanted_facts: HashSet<&str> = HashSet::new();

    for c in &candidates {
        match c.owner_kind.as_str() {
            "chunk" => chunk_ids.push(c.owner_id.as_str()),
            "block" => {
                if !parsed_blocks.contains_key(&c.owner_id) {
                    missing_block_ids.insert(c.owner_id.as_str());
                }
            }
            "bullet" => {
                wanted_bullets.insert(c.owner_id.as_str());
            }
            "fact" => {
                wanted_facts.insert(c.owner_id.as_str());
            }
            _ => {}
        }
    }

    let chunks = if chunk_ids.is_empty() {
        HashMap::new()
    } else {
        batch_load_chunks(conn, &chunk_ids)?
    };

    let mut resolved_bullets: HashMap<String, (String, serde_json::Value)> = HashMap::new();
    let mut resolved_facts: HashMap<String, (String, serde_json::Value)> = HashMap::new();

    if !wanted_bullets.is_empty() || !wanted_facts.is_empty() {
        scan_blocks_single_pass(
            conn,
            &wanted_bullets,
            &wanted_facts,
            &missing_block_ids,
            &mut resolved_bullets,
            &mut resolved_facts,
            &mut parsed_blocks,
        )?;
    } else if !missing_block_ids.is_empty() {
        let ids: Vec<&str> = missing_block_ids.into_iter().collect();
        let loaded = batch_load_blocks(conn, &ids)?;
        parsed_blocks.extend(loaded);
    }

    let mut hits = Vec::with_capacity(candidates.len().min(k));
    for c in candidates {
        let (text, meta) = match c.owner_kind.as_str() {
            "chunk" => match chunks.get(&c.owner_id) {
                Some((text, meta)) => (text.clone(), meta.clone()),
                None => {
                    eprintln!(
                        "[career_db] skipping orphaned {log_prefix} hit {}:{}",
                        c.owner_kind, c.owner_id
                    );
                    continue;
                }
            },
            "block" => match parsed_blocks.get(&c.owner_id) {
                Some(value) => (extract_block_text(value), value.clone()),
                None => {
                    eprintln!(
                        "[career_db] skipping orphaned {log_prefix} hit {}:{}",
                        c.owner_kind, c.owner_id
                    );
                    continue;
                }
            },
            "bullet" => resolved_bullets
                .get(&c.owner_id)
                .cloned()
                .unwrap_or_else(|| (String::new(), serde_json::Value::Null)),
            "fact" => resolved_facts
                .get(&c.owner_id)
                .cloned()
                .unwrap_or_else(|| (String::new(), serde_json::Value::Null)),
            _ => (String::new(), serde_json::Value::Null),
        };

        hits.push(ScoredHit {
            owner_id: c.owner_id,
            owner_kind: c.owner_kind,
            score: c.score,
            text,
            meta,
        });
        if hits.len() >= k {
            break;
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
    let hits = hydrate_candidates(
        conn,
        vec![ScoredCandidate {
            owner_id: owner_id.to_string(),
            owner_kind: owner_kind.to_string(),
            score: 1.0,
        }],
        1,
        HashMap::new(),
        "test",
    )?;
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

    struct SqlQueryTracer {
        conn_handle: *mut rusqlite::ffi::sqlite3,
        queries: Box<std::sync::Mutex<Vec<String>>>,
    }

    impl SqlQueryTracer {
        fn attach(conn: &Connection) -> Self {
            unsafe extern "C" fn trace_cb(
                _trace_type: std::ffi::c_uint,
                ctx: *mut std::ffi::c_void,
                _stmt: *mut std::ffi::c_void,
                sql_ptr: *mut std::ffi::c_void,
            ) -> std::ffi::c_int {
                if ctx.is_null() || sql_ptr.is_null() {
                    return 0;
                }
                let queries = &*(ctx as *const std::sync::Mutex<Vec<String>>);
                let sql = std::ffi::CStr::from_ptr(sql_ptr as *const std::ffi::c_char)
                    .to_string_lossy()
                    .into_owned();
                if let Ok(mut guard) = queries.lock() {
                    guard.push(sql);
                }
                0
            }

            let queries = Box::new(std::sync::Mutex::new(Vec::<String>::new()));
            let ctx_ptr: *mut std::ffi::c_void =
                (&*queries as *const std::sync::Mutex<Vec<String>>) as *mut std::ffi::c_void;
            let handle = unsafe { conn.handle() };
            unsafe {
                rusqlite::ffi::sqlite3_trace_v2(
                    handle,
                    rusqlite::ffi::SQLITE_TRACE_STMT as std::ffi::c_uint,
                    Some(trace_cb),
                    ctx_ptr,
                );
            }
            Self {
                conn_handle: handle,
                queries,
            }
        }

        fn snapshot(&self) -> Vec<String> {
            self.queries
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default()
        }
    }

    impl Drop for SqlQueryTracer {
        fn drop(&mut self) {
            unsafe {
                rusqlite::ffi::sqlite3_trace_v2(self.conn_handle, 0, None, std::ptr::null_mut());
            }
        }
    }

    fn seed_benchmark_db(
        num_blocks: usize,
        bullets_per_block: usize,
        facts_per_block: usize,
        num_chunks: usize,
    ) -> Connection {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let dim = 8usize;
        let make_vec = |idx: usize| -> Vec<f32> {
            let mut v = vec![0.1f32; dim];
            v[idx % dim] = 1.0 + (idx as f32) * 0.001;
            v
        };

        let mut items: Vec<crate::career_db::EmbeddingItem> = Vec::new();
        for b in 0..num_blocks {
            let block_id = format!("exp_{b}");
            let persona = if b % 2 == 0 { "ai" } else { "backend" };
            let domain = if b % 3 == 0 { "mlops" } else { "infra" };
            let kind = if b % 4 == 0 { "project" } else { "experience" };

            let mut bullets = Vec::with_capacity(bullets_per_block);
            for bi in 0..bullets_per_block {
                let bid = format!("bul_{b}_{bi}");
                bullets.push(serde_json::json!({
                    "id": bid,
                    "canonical": format!("Delivered distributed system improvement {b}-{bi} cutting p99 latency"),
                    "variants": {},
                    "metrics": [],
                    "evidenceRefs": [],
                    "locked": false
                }));
                items.push(crate::career_db::EmbeddingItem {
                    owner_id: bid,
                    owner_kind: "bullet".into(),
                    model: "bench-model".into(),
                    vec: make_vec(b * 100 + bi),
                });
            }

            let mut facts = Vec::with_capacity(facts_per_block);
            for fi in 0..facts_per_block {
                let fid = format!("fct_{b}_{fi}");
                facts.push(serde_json::json!({
                    "id": fid,
                    "text": format!("Reduced compute spend by {}% on cluster {b}-{fi}", 10 + fi),
                    "skills": ["rust", "sqlite"],
                    "metrics": [],
                    "source": "manual",
                    "createdAt": "2024-01-01T00:00:00Z"
                }));
                items.push(crate::career_db::EmbeddingItem {
                    owner_id: fid,
                    owner_kind: "fact".into(),
                    model: "bench-model".into(),
                    vec: make_vec(b * 100 + 50 + fi),
                });
            }

            let block_json = serde_json::json!({
                "id": block_id,
                "kind": kind,
                "title": format!("Senior Engineer {b}"),
                "org": format!("Org {b}"),
                "dateRange": {"start": "2020-01", "end": null},
                "personas": [persona],
                "domains": [domain],
                "skills": ["rust"],
                "seniorityLevel": "senior",
                "bullets": bullets,
                "facts": facts,
                "updatedAt": "2024-01-01T00:00:00Z"
            });

            conn.execute(
                "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, ?2, ?3, 0)",
                params![block_id, kind, block_json.to_string()],
            )
            .unwrap();

            items.push(crate::career_db::EmbeddingItem {
                owner_id: block_id,
                owner_kind: "block".into(),
                model: "bench-model".into(),
                vec: make_vec(b),
            });
        }

        conn.execute(
            "INSERT INTO kb_sources (id, source_type, uri, title, content_hash, ingested_at) VALUES ('src_1', 'file', '/tmp/doc.md', 'Doc', 'abc', 0)",
            [],
        )
        .unwrap();
        for c in 0..num_chunks {
            let cid = format!("chk_{c}");
            conn.execute(
                "INSERT INTO kb_chunks (id, source_id, text, meta_json) VALUES (?1, 'src_1', ?2, ?3)",
                params![
                    cid,
                    format!("Knowledge base chunk {c} describing system architecture"),
                    format!(r#"{{"chunkIndex":{c}}}"#)
                ],
            )
            .unwrap();
            items.push(crate::career_db::EmbeddingItem {
                owner_id: cid,
                owner_kind: "chunk".into(),
                model: "bench-model".into(),
                vec: make_vec(10_000 + c),
            });
        }

        crate::career_db::store_embeddings_blocking(&conn, &items).unwrap();
        conn
    }

    #[test]
    #[ignore = "manual performance benchmark; run with cargo test --release --lib bench_vector_search -- --ignored --nocapture"]
    fn bench_vector_search() {
        let conn = seed_benchmark_db(60, 6, 4, 80);
        let qv = vec![1.0f32, 0.2, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1];
        let iters = 25usize;

        let scenarios: Vec<(&str, usize, SearchFilter)> = vec![
            (
                "bullets_k64_ann",
                64,
                SearchFilter {
                    owner_kind: Some("bullet".into()),
                    model: Some("bench-model".into()),
                    ..Default::default()
                },
            ),
            (
                "facts_k24_ann",
                24,
                SearchFilter {
                    owner_kind: Some("fact".into()),
                    model: Some("bench-model".into()),
                    ..Default::default()
                },
            ),
            (
                "blocks_filtered_k20_ann",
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
                "chunks_k32_ann",
                32,
                SearchFilter {
                    owner_kind: Some("chunk".into()),
                    model: Some("bench-model".into()),
                    ..Default::default()
                },
            ),
            (
                "mixed_mcp_k40_ann",
                40,
                SearchFilter {
                    model: Some("bench-model".into()),
                    ..Default::default()
                },
            ),
        ];

        // Warm up ANN index
        let _ = vector_search(&conn, &qv, 5, &scenarios[0].2).unwrap();

        for (name, k, filter) in &scenarios {
            let (hits, total_queries, blocks_scans) = {
                let tracer = SqlQueryTracer::attach(&conn);
                let hits = vector_search(&conn, &qv, *k, filter).unwrap();
                let sqls = tracer.snapshot();
                let blocks_scans = sqls.iter().filter(|s| s.contains("FROM blocks")).count();
                (hits, sqls.len(), blocks_scans)
            };

            let start = std::time::Instant::now();
            for _ in 0..iters {
                let h = vector_search(&conn, &qv, *k, filter).unwrap();
                assert_eq!(h.len(), hits.len());
            }
            let avg_ms = start.elapsed().as_secs_f64() * 1000.0 / (iters as f64);
            println!(
                "BENCH {name}: hits={} total_sql={total_queries} blocks_sql={blocks_scans} avg_ms={avg_ms:.3}",
                hits.len()
            );
        }

        for (name, k, filter) in &scenarios {
            let brute_name = name.replace("_ann", "_brute");
            let (hits, total_queries, blocks_scans) = {
                let tracer = SqlQueryTracer::attach(&conn);
                let hits =
                    vector_search_brute(&conn, &qv, *k, filter, Some("bench-model")).unwrap();
                let sqls = tracer.snapshot();
                let blocks_scans = sqls.iter().filter(|s| s.contains("FROM blocks")).count();
                (hits, sqls.len(), blocks_scans)
            };

            let start = std::time::Instant::now();
            for _ in 0..iters {
                let h = vector_search_brute(&conn, &qv, *k, filter, Some("bench-model")).unwrap();
                assert_eq!(h.len(), hits.len());
            }
            let avg_ms = start.elapsed().as_secs_f64() * 1000.0 / (iters as f64);
            println!(
                "BENCH {brute_name}: hits={} total_sql={total_queries} blocks_sql={blocks_scans} avg_ms={avg_ms:.3}",
                hits.len()
            );
        }
    }

    fn count_app_queries(sqls: &[String]) -> (usize, usize, usize) {
        let app_sqls: Vec<&String> = sqls
            .iter()
            .filter(|s| !s.contains("vec_embeddings_"))
            .collect();
        let blocks_q = app_sqls
            .iter()
            .filter(|s| s.contains("FROM blocks"))
            .count();
        let chunks_q = app_sqls
            .iter()
            .filter(|s| s.contains("FROM kb_chunks"))
            .count();
        (app_sqls.len(), blocks_q, chunks_q)
    }

    #[test]
    fn bounded_query_counts_for_multi_hit_searches() {
        let conn = seed_benchmark_db(40, 5, 3, 50);
        let qv = vec![1.0f32, 0.2, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1];

        // Warm up ANN index so rebuild queries are excluded from steady-state counts.
        let _ = vector_search(
            &conn,
            &qv,
            5,
            &SearchFilter {
                owner_kind: Some("block".into()),
                model: Some("bench-model".into()),
                ..Default::default()
            },
        )
        .unwrap();

        // 1. Multi-hit bullet search (k = 64): at most 1 `SELECT id, json FROM blocks`
        for use_ann in [true, false] {
            let filter = SearchFilter {
                owner_kind: Some("bullet".into()),
                model: Some("bench-model".into()),
                ..Default::default()
            };
            let tracer = SqlQueryTracer::attach(&conn);
            let hits = if use_ann {
                vector_search(&conn, &qv, 64, &filter).unwrap()
            } else {
                vector_search_brute(&conn, &qv, 64, &filter, Some("bench-model")).unwrap()
            };
            let sqls = tracer.snapshot();
            let (app_total, blocks_q, chunks_q) = count_app_queries(&sqls);
            assert_eq!(hits.len(), 64);
            assert_eq!(
                blocks_q, 1,
                "bullet search must scan blocks at most once (ann={use_ann})"
            );
            assert_eq!(chunks_q, 0);
            assert!(
                app_total <= 6,
                "expected bounded SQL count, got {app_total} (ann={use_ann}): {sqls:?}"
            );
            assert!(hits
                .iter()
                .all(|h| !h.text.is_empty() && h.meta.get("bullet").is_some()));
        }

        // 2. Multi-hit fact search (k = 24): at most 1 `SELECT id, json FROM blocks`
        for use_ann in [true, false] {
            let filter = SearchFilter {
                owner_kind: Some("fact".into()),
                model: Some("bench-model".into()),
                ..Default::default()
            };
            let tracer = SqlQueryTracer::attach(&conn);
            let hits = if use_ann {
                vector_search(&conn, &qv, 24, &filter).unwrap()
            } else {
                vector_search_brute(&conn, &qv, 24, &filter, Some("bench-model")).unwrap()
            };
            let sqls = tracer.snapshot();
            let (app_total, blocks_q, chunks_q) = count_app_queries(&sqls);
            assert_eq!(hits.len(), 24);
            assert_eq!(
                blocks_q, 1,
                "fact search must scan blocks at most once (ann={use_ann})"
            );
            assert_eq!(chunks_q, 0);
            assert!(app_total <= 6);
            assert!(hits
                .iter()
                .all(|h| !h.text.is_empty() && h.meta.get("fact").is_some()));
        }

        // 3. Filtered block search: queried and parsed at most once (reused for hydration)
        for use_ann in [true, false] {
            let filter = SearchFilter {
                owner_kind: Some("block".into()),
                personas: Some(vec!["ai".into()]),
                domains: Some(vec!["mlops".into()]),
                kinds: Some(vec!["experience".into(), "project".into()]),
                model: Some("bench-model".into()),
            };
            let tracer = SqlQueryTracer::attach(&conn);
            let hits = if use_ann {
                vector_search(&conn, &qv, 20, &filter).unwrap()
            } else {
                vector_search_brute(&conn, &qv, 20, &filter, Some("bench-model")).unwrap()
            };
            let sqls = tracer.snapshot();
            let (app_total, blocks_q, chunks_q) = count_app_queries(&sqls);
            assert!(!hits.is_empty());
            assert_eq!(
                blocks_q, 1,
                "filtered block search must query blocks once (ann={use_ann})"
            );
            assert_eq!(chunks_q, 0);
            assert!(app_total <= 6);
            assert!(hits
                .iter()
                .all(|h| !h.text.is_empty() && h.meta.get("id").is_some()));
        }

        // 4. Multi-hit chunk search (k = 32): 1 batched `IN (...)` query on kb_chunks
        for use_ann in [true, false] {
            let filter = SearchFilter {
                owner_kind: Some("chunk".into()),
                model: Some("bench-model".into()),
                ..Default::default()
            };
            let tracer = SqlQueryTracer::attach(&conn);
            let hits = if use_ann {
                vector_search(&conn, &qv, 32, &filter).unwrap()
            } else {
                vector_search_brute(&conn, &qv, 32, &filter, Some("bench-model")).unwrap()
            };
            let sqls = tracer.snapshot();
            let (app_total, blocks_q, chunks_q) = count_app_queries(&sqls);
            assert_eq!(hits.len(), 32);
            assert_eq!(blocks_q, 0);
            assert_eq!(
                chunks_q, 1,
                "chunk search must batch-load chunks once (ann={use_ann})"
            );
            assert!(app_total <= 6);
            assert!(hits
                .iter()
                .all(|h| !h.text.is_empty() && h.meta.get("chunkIndex").is_some()));
        }

        // 5. Mixed search (owner_kind = None, MCP-like): at most 1 blocks query and 1 chunks query
        for use_ann in [true, false] {
            let filter = SearchFilter {
                model: Some("bench-model".into()),
                ..Default::default()
            };
            let tracer = SqlQueryTracer::attach(&conn);
            let hits = if use_ann {
                vector_search(&conn, &qv, 40, &filter).unwrap()
            } else {
                vector_search_brute(&conn, &qv, 40, &filter, Some("bench-model")).unwrap()
            };
            let sqls = tracer.snapshot();
            let (app_total, blocks_q, chunks_q) = count_app_queries(&sqls);
            assert_eq!(hits.len(), 40);
            assert!(
                blocks_q <= 1,
                "mixed search queried blocks {blocks_q} times (ann={use_ann})"
            );
            assert!(
                chunks_q <= 1,
                "mixed search queried chunks {chunks_q} times (ann={use_ann})"
            );
            assert!(app_total <= 7);
        }
    }

    #[test]
    fn chunked_in_clause_handles_more_than_500_candidates() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        conn.execute(
            "INSERT INTO kb_sources (id, source_type, uri, title, content_hash, ingested_at) VALUES ('s1', 'file', '/tmp/a', 'A', 'h', 0)",
            [],
        )
        .unwrap();

        let vec_blob = pack_f32_le(&[1.0, 0.0]);
        for i in 0..520usize {
            let bid = format!("blk_{i}");
            let persona = if i % 2 == 0 { "ai" } else { "other" };
            let json = format!(
                r#"{{"id":"{bid}","kind":"experience","title":"T{i}","org":"O","personas":["{persona}"],"domains":[],"bullets":[]}}"#
            );
            conn.execute(
                "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, 'experience', ?2, 0)",
                params![bid, json],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, 'block', 'test', 2, ?2)",
                params![bid, vec_blob],
            )
            .unwrap();

            let cid = format!("chk_{i}");
            conn.execute(
                "INSERT INTO kb_chunks (id, source_id, text, meta_json) VALUES (?1, 's1', ?2, NULL)",
                params![cid, format!("chunk text {i}")],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, 'chunk', 'test', 2, ?2)",
                params![cid, vec_blob],
            )
            .unwrap();
        }

        // 520 block candidates with active filter -> ceil(520 / 500) = 2 batched IN queries.
        let tracer = SqlQueryTracer::attach(&conn);
        let block_hits = vector_search_brute(
            &conn,
            &[1.0, 0.0],
            300,
            &SearchFilter {
                owner_kind: Some("block".into()),
                personas: Some(vec!["ai".into()]),
                model: Some("test".into()),
                ..Default::default()
            },
            Some("test"),
        )
        .unwrap();
        let (_, blocks_q, _) = count_app_queries(&tracer.snapshot());
        drop(tracer);
        assert_eq!(block_hits.len(), 260);
        assert_eq!(
            blocks_q, 2,
            "520 block IDs should batch into 2 IN queries of <= 500"
        );

        // 520 chunk hits -> ceil(520 / 500) = 2 batched IN queries.
        let tracer = SqlQueryTracer::attach(&conn);
        let chunk_hits = vector_search_brute(
            &conn,
            &[1.0, 0.0],
            520,
            &SearchFilter {
                owner_kind: Some("chunk".into()),
                model: Some("test".into()),
                ..Default::default()
            },
            Some("test"),
        )
        .unwrap();
        let (_, _, chunks_q) = count_app_queries(&tracer.snapshot());
        drop(tracer);
        assert_eq!(chunk_hits.len(), 520);
        assert_eq!(
            chunks_q, 2,
            "520 chunk IDs should batch into 2 IN queries of <= 500"
        );
    }

    #[test]
    fn orphaned_ann_hits_backfill_from_overfetch() {
        let _ = ensure_sqlite_vec_registered();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        conn.execute(
            "INSERT INTO kb_sources (id, source_type, uri, title, content_hash, ingested_at) VALUES ('s1', 'file', '/tmp/a', 'A', 'h', 0)",
            [],
        )
        .unwrap();

        // Two orphaned chunks with highest similarity to [1.0, 0.0]
        let items = vec![
            crate::career_db::EmbeddingItem {
                owner_id: "chk_orphan_1".into(),
                owner_kind: "chunk".into(),
                model: "test".into(),
                vec: vec![1.0, 0.0],
            },
            crate::career_db::EmbeddingItem {
                owner_id: "chk_orphan_2".into(),
                owner_kind: "chunk".into(),
                model: "test".into(),
                vec: vec![0.99, 0.01],
            },
            crate::career_db::EmbeddingItem {
                owner_id: "chk_valid_1".into(),
                owner_kind: "chunk".into(),
                model: "test".into(),
                vec: vec![0.9, 0.1],
            },
            crate::career_db::EmbeddingItem {
                owner_id: "chk_valid_2".into(),
                owner_kind: "chunk".into(),
                model: "test".into(),
                vec: vec![0.8, 0.2],
            },
            crate::career_db::EmbeddingItem {
                owner_id: "chk_valid_3".into(),
                owner_kind: "chunk".into(),
                model: "test".into(),
                vec: vec![0.7, 0.3],
            },
        ];
        for id in ["chk_valid_1", "chk_valid_2", "chk_valid_3"] {
            conn.execute(
                "INSERT INTO kb_chunks (id, source_id, text, meta_json) VALUES (?1, 's1', ?2, NULL)",
                params![id, format!("text for {id}")],
            )
            .unwrap();
        }
        crate::career_db::store_embeddings_blocking(&conn, &items).unwrap();

        let hits = vector_search(
            &conn,
            &[1.0, 0.0],
            3,
            &SearchFilter {
                owner_kind: Some("chunk".into()),
                model: Some("test".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.owner_id.as_str()).collect();
        assert_eq!(ids, vec!["chk_valid_1", "chk_valid_2", "chk_valid_3"]);
    }

    #[test]
    fn preserves_block_text_fallback_and_missing_child_semantics() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, 'experience', ?2, 0)",
            params![
                "blk_embed",
                r#"{"id":"blk_embed","kind":"experience","title":"T","org":"O","embeddingText":"Custom embed text","personas":[],"domains":[],"bullets":[]}"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO blocks (id, kind, json, updated_at) VALUES (?1, 'experience', ?2, 0)",
            params![
                "blk_fallback",
                r#"{"id":"blk_fallback","kind":"experience","title":"Staff Eng","org":"Acme","personas":[],"domains":[],"bullets":[]}"#
            ],
        )
        .unwrap();

        let (t1, m1) = resolve_hit_text(&conn, "blk_embed", "block").unwrap();
        assert_eq!(t1, "Custom embed text");
        assert_eq!(m1.get("id").and_then(|v| v.as_str()), Some("blk_embed"));

        let (t2, m2) = resolve_hit_text(&conn, "blk_fallback", "block").unwrap();
        assert_eq!(t2, "Staff Eng Acme");
        assert_eq!(m2.get("id").and_then(|v| v.as_str()), Some("blk_fallback"));

        // Missing bullet/fact returns empty text and Null meta (non-fatal), matching prior behavior.
        let (tb, mb) = resolve_hit_text(&conn, "bul_missing", "bullet").unwrap();
        assert_eq!(tb, "");
        assert_eq!(mb, serde_json::Value::Null);

        let (tf, mf) = resolve_hit_text(&conn, "fct_missing", "fact").unwrap();
        assert_eq!(tf, "");
        assert_eq!(mf, serde_json::Value::Null);
    }
}
