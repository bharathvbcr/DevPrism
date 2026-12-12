//! Embedding pack/unpack, sqlite-vec ANN search, and brute-force cosine fallback.

use crate::career_db::schema::{meta_get, meta_set};
use crate::semantic_layer::math::cosine_similarity;
use rusqlite::auto_extension::{register_auto_extension, RawAutoExtension};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sqlite_vec::sqlite3_vec_init;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Once;

const OVERFETCH_FACTOR: usize = 4;
const OVERFETCH_MIN: usize = 32;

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
    let rows = stmt
        .query_map(params_refs.as_slice(), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, f64>(2)?,
            ))
        })
        .map_err(|e| format!("Failed to run ANN search: {e}"))?;

    let mut hits = Vec::new();
    for row in rows {
        let (owner_id, owner_kind, distance) =
            row.map_err(|e| format!("Failed to read ANN row: {e}"))?;
        if !passes_block_filters(conn, &owner_id, &owner_kind, filter)? {
            continue;
        }
        // Cosine distance → similarity in [0, 2] typically; clamp for display.
        let score = (1.0 - distance as f32).clamp(-1.0, 1.0);
        // One orphaned hit (source row already deleted) must not abort the
        // whole query; skip it and keep scanning the remaining neighbours.
        let Ok((text, meta)) = resolve_hit_text(conn, &owner_id, &owner_kind) else {
            eprintln!("[career_db] skipping orphaned ANN hit {owner_kind}:{owner_id}");
            continue;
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

    let mut candidates: Vec<EmbeddingRow> = Vec::new();
    for row in rows {
        let (owner_id, owner_kind, blob) =
            row.map_err(|e| format!("Failed to read embedding row: {e}"))?;
        let vec = unpack_f32_le(&blob)?;
        if vec.len() != query_vec.len() {
            continue;
        }
        if !passes_block_filters(conn, &owner_id, &owner_kind, filter)? {
            continue;
        }
        candidates.push(EmbeddingRow {
            owner_id,
            owner_kind,
            vec,
        });
    }

    let mut scored: Vec<(f32, EmbeddingRow)> = candidates
        .into_iter()
        .map(|row| {
            let score = cosine_similarity(query_vec, &row.vec);
            (score, row)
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
    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    scored.truncate(k);

    let mut hits = Vec::with_capacity(scored.len());
    for (score, row) in scored {
        // Same orphan tolerance as the ANN path: a stale hit is skipped, not
        // allowed to fail the whole search.
        let Ok((text, meta)) = resolve_hit_text(conn, &row.owner_id, &row.owner_kind) else {
            eprintln!(
                "[career_db] skipping orphaned search hit {}:{}",
                row.owner_kind, row.owner_id
            );
            continue;
        };
        hits.push(ScoredHit {
            owner_id: row.owner_id,
            owner_kind: row.owner_kind,
            score,
            text,
            meta,
        });
    }
    Ok(hits)
}

fn passes_block_filters(
    conn: &Connection,
    owner_id: &str,
    owner_kind: &str,
    filter: &SearchFilter,
) -> Result<bool, String> {
    let needs_block =
        filter.personas.is_some() || filter.domains.is_some() || filter.kinds.is_some();
    if !needs_block {
        return Ok(true);
    }
    // Persona/domain/kind filters apply to experience blocks only.
    if owner_kind != "block" {
        return Ok(false);
    }

    let json: String = match conn.query_row(
        "SELECT json FROM blocks WHERE id = ?1",
        params![owner_id],
        |r| r.get(0),
    ) {
        Ok(j) => j,
        Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(false),
        Err(e) => {
            return Err(format!("Failed to load block {owner_id} for filter: {e}"));
        }
    };

    let value: serde_json::Value = serde_json::from_str(&json)
        .map_err(|e| format!("Invalid block JSON for {owner_id}: {e}"))?;

    if let Some(ref kinds) = filter.kinds {
        let kind = value.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        if !kinds.iter().any(|k| k == kind) {
            return Ok(false);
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
            return Ok(false);
        }
    }
    if let Some(ref domains) = filter.domains {
        let block_domains = value
            .get("domains")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>())
            .unwrap_or_default();
        if !domains.iter().any(|d| block_domains.contains(&d.as_str())) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn resolve_hit_text(
    conn: &Connection,
    owner_id: &str,
    owner_kind: &str,
) -> Result<(String, serde_json::Value), String> {
    match owner_kind {
        "chunk" => {
            let (text, meta_json): (String, Option<String>) = conn
                .query_row(
                    "SELECT text, meta_json FROM kb_chunks WHERE id = ?1",
                    params![owner_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(|e| format!("Failed to load chunk {owner_id}: {e}"))?;
            let meta = meta_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or(serde_json::Value::Null);
            Ok((text, meta))
        }
        "block" => {
            let json: String = conn
                .query_row(
                    "SELECT json FROM blocks WHERE id = ?1",
                    params![owner_id],
                    |r| r.get(0),
                )
                .map_err(|e| format!("Failed to load block {owner_id}: {e}"))?;
            let value: serde_json::Value = serde_json::from_str(&json)
                .map_err(|e| format!("Invalid block JSON for {owner_id}: {e}"))?;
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
            Ok((text, value))
        }
        "bullet" => resolve_bullet_hit(conn, owner_id),
        "fact" => resolve_fact_hit(conn, owner_id),
        _ => Ok((String::new(), serde_json::Value::Null)),
    }
}

fn resolve_child_hit(
    conn: &Connection,
    child_id: &str,
    array_path: &str,
    text_field: &str,
    meta_key: &str,
) -> Result<(String, serde_json::Value), String> {
    let json: Option<String> = conn
        .query_row(
            &format!(
                r#"SELECT json FROM blocks
               WHERE EXISTS (
                 SELECT 1 FROM json_each(json_extract(blocks.json, '{array_path}')) AS c
                 WHERE json_extract(c.value, '$.id') = ?1
               )
               LIMIT 1"#
            ),
            params![child_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("Failed to find parent block for {meta_key} {child_id}: {e}"))?;

    let Some(json) = json else {
        return Ok((String::new(), serde_json::Value::Null));
    };

    let value: serde_json::Value = serde_json::from_str(&json)
        .map_err(|e| format!("Invalid block JSON while resolving {meta_key} {child_id}: {e}"))?;

    let child = value
        .get(array_path.trim_start_matches("$."))
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|b| b.get("id").and_then(|v| v.as_str()) == Some(child_id))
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

    Ok((text, meta))
}

fn resolve_bullet_hit(
    conn: &Connection,
    bullet_id: &str,
) -> Result<(String, serde_json::Value), String> {
    resolve_child_hit(conn, bullet_id, "$.bullets", "canonical", "bullet")
}

fn resolve_fact_hit(
    conn: &Connection,
    fact_id: &str,
) -> Result<(String, serde_json::Value), String> {
    resolve_child_hit(conn, fact_id, "$.facts", "text", "fact")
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
}
