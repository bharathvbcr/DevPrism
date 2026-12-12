//! KB source ingestion.
//!
//! Sources arrive as frontend-prepared chunks (`upsert_prepared_source`)
//! with per-chunk content-hash re-embedding.

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

/// Most chunks one prepared source may carry. The byte cap below bounds text
/// volume; this bounds row count so a pathological chunker cannot stall the
/// DB mutex with tens of thousands of inserts.
const MAX_PREPARED_CHUNKS: usize = 2048;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestReport {
    pub source_id: String,
    pub chunk_count: usize,
    pub content_hash: String,
    pub skipped: bool,
    pub chunk_ids: Vec<String>,
    /// Chunk ids that need (re-)embedding after this upsert.
    #[serde(default)]
    pub needs_embedding: Vec<String>,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedChunk {
    pub text: String,
    /// Opaque meta object; must include `contentHash` for per-chunk reuse.
    pub meta: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedSource {
    pub uri: String,
    pub source_type: String,
    pub title: String,
    pub content_hash: String,
    pub chunks: Vec<PreparedChunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KbSourceRow {
    pub id: String,
    pub source_type: String,
    pub uri: Option<String>,
    pub title: Option<String>,
    pub content_hash: Option<String>,
    pub ingested_at: Option<i64>,
    pub chunk_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KbChunkRow {
    pub id: String,
    pub source_id: String,
    pub text: String,
    pub meta: serde_json::Value,
    pub has_embedding: bool,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn meta_content_hash(meta: &serde_json::Value) -> Option<String> {
    meta.get("contentHash")
        .and_then(|v| v.as_str())
        .map(str::to_string)
}

fn find_source_by_uri(
    conn: &Connection,
    uri: &str,
) -> Result<Option<(String, Option<String>)>, String> {
    conn.query_row(
        "SELECT id, content_hash FROM kb_sources WHERE uri = ?1",
        params![uri],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
    )
    .optional()
    .map_err(|e| format!("Failed to look up kb_sources: {e}"))
}

fn list_chunk_ids(conn: &Connection, source_id: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare("SELECT id FROM kb_chunks WHERE source_id = ?1")
        .map_err(|e| format!("Failed to list existing chunks: {e}"))?;
    let chunk_ids: Vec<String> = stmt
        .query_map(params![source_id], |r| r.get(0))
        .map_err(|e| format!("Failed to query chunks: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to read chunk ids: {e}"))?;
    Ok(chunk_ids)
}

/// Delete chunks together with their embeddings inside the caller's
/// transaction — the enclosing write must land or fail as a whole.
fn delete_chunks_and_embeddings(tx: &Transaction<'_>, chunk_ids: &[String]) -> Result<(), String> {
    for cid in chunk_ids {
        super::vectors::delete_owner_embeddings(tx, cid)?;
        tx.execute("DELETE FROM kb_chunks WHERE id = ?1", params![cid])
            .map_err(|e| format!("Failed to delete chunk {cid}: {e}"))?;
    }
    Ok(())
}

/// Upsert a frontend-prepared source. Unchanged chunk contentHashes keep their
/// ids (and embeddings); only new/changed chunks are inserted and returned in
/// `needs_embedding`.
pub fn upsert_prepared_source(
    conn: &Connection,
    prepared: &PreparedSource,
) -> Result<IngestReport, String> {
    if prepared.chunks.is_empty() {
        return Err("Prepared source has no chunks".to_string());
    }

    // Enforce the MCP-side input caps here in the storage layer, so the direct
    // webview command inherits them instead of bypassing them.
    let max_bytes = crate::mcp::tools_career::MAX_TEXT_BYTES;
    let total_bytes: usize = prepared.chunks.iter().map(|c| c.text.len()).sum();
    if total_bytes > max_bytes {
        return Err(format!(
            "Prepared source is {total_bytes} bytes, exceeding the {max_bytes}-byte limit"
        ));
    }
    if prepared.chunks.len() > MAX_PREPARED_CHUNKS {
        return Err(format!(
            "Prepared source has {} chunks, exceeding the {MAX_PREPARED_CHUNKS}-chunk limit",
            prepared.chunks.len()
        ));
    }

    // Every chunk must be non-empty and carry a contentHash in meta.
    for (i, chunk) in prepared.chunks.iter().enumerate() {
        if chunk.text.trim().is_empty() {
            return Err(format!("Prepared chunk {i} is empty"));
        }
        if meta_content_hash(&chunk.meta).is_none() {
            return Err(format!("Prepared chunk {i} missing meta.contentHash"));
        }
    }

    if let Some((source_id, existing_hash)) = find_source_by_uri(conn, &prepared.uri)? {
        if existing_hash.as_deref() == Some(prepared.content_hash.as_str()) {
            let chunk_ids = list_chunk_ids(conn, &source_id)?;
            // Source unchanged — still report any chunks missing embeddings under the active model.
            let active_model = super::vectors::active_embed_model(conn)?;
            let needs = chunks_missing_embeddings(conn, Some(&source_id), active_model.as_deref())?
                .into_iter()
                .map(|c| c.id)
                .collect();
            return Ok(IngestReport {
                source_id,
                chunk_count: chunk_ids.len(),
                content_hash: prepared.content_hash.clone(),
                skipped: true,
                needs_embedding: needs,
                chunk_ids,
                title: prepared.title.clone(),
            });
        }

        // Diff by per-chunk contentHash.
        let active_model = super::vectors::active_embed_model(conn)?;
        let existing = load_source_chunks(conn, &source_id, active_model.as_deref())?;
        // One hash can legitimately match several rows: a document may repeat a
        // paragraph verbatim. Keep a queue of indices into `existing` per hash
        // so each occurrence claims a distinct row in O(1). A single-id map
        // hands the same row to every duplicate, and the rest are then deleted
        // below as "stale" — silently losing chunks on a re-ingest that changed
        // nothing.
        let mut by_hash: HashMap<String, VecDeque<usize>> = HashMap::new();
        for (idx, row) in existing.iter().enumerate() {
            if let Some(h) = meta_content_hash(&row.meta) {
                by_hash.entry(h).or_default().push_back(idx);
            }
        }

        let mut needs_embedding = Vec::new();
        let mut all_ids = Vec::with_capacity(prepared.chunks.len());
        let mut used_existing = vec![false; existing.len()];

        // Every mutation below — index refreshes, inserts, stale deletions and
        // the source-row update — commits or fails as one unit.
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| format!("Failed to begin KB re-ingest transaction: {e}"))?;

        for (i, chunk) in prepared.chunks.iter().enumerate() {
            let hash = meta_content_hash(&chunk.meta).unwrap_or_default();
            // A matching hash is necessary but not sufficient: verify the
            // stored text actually agrees before reusing the row, otherwise a
            // corrupted meta_json (or a genuine collision) pins stale content
            // in place forever.
            let mut reused_idx: Option<usize> = None;
            while let Some(candidate_idx) = by_hash.get_mut(&hash).and_then(VecDeque::pop_front) {
                if existing[candidate_idx].text == chunk.text {
                    reused_idx = Some(candidate_idx);
                    break;
                }
                // Mismatching candidates stay unmarked in `used_existing` and
                // are therefore dropped as stale below.
            }
            if let Some(idx) = reused_idx {
                let row = &existing[idx];
                // The text is unchanged but its position may not be. `index` is
                // what the KB viewer sorts by (sortKbChunksForDisplay), so a
                // reused row carrying its old index corrupts document order and
                // can duplicate an index. Rewrite it when it has drifted.
                if row.meta.get("index").and_then(|v| v.as_i64()) != Some(i as i64) {
                    let mut meta = row.meta.clone();
                    if let Some(obj) = meta.as_object_mut() {
                        obj.insert("index".into(), serde_json::json!(i));
                    }
                    let meta_json = serde_json::to_string(&meta)
                        .map_err(|e| format!("Failed to serialize chunk meta: {e}"))?;
                    tx.execute(
                        "UPDATE kb_chunks SET meta_json = ?1 WHERE id = ?2",
                        params![meta_json, row.id],
                    )
                    .map_err(|e| format!("Failed to refresh chunk index: {e}"))?;
                }
                all_ids.push(row.id.clone());
                used_existing[idx] = true;
                // Reuse id; only re-embed if no embedding exists under the
                // active model (preloaded in `load_source_chunks`).
                if !row.has_embedding {
                    needs_embedding.push(row.id.clone());
                }
            } else {
                let chunk_id = format!("chk_{}", Uuid::new_v4().simple());
                let mut meta = chunk.meta.clone();
                if let Some(obj) = meta.as_object_mut() {
                    obj.insert("index".into(), serde_json::json!(i));
                    obj.entry("sourceTitle".to_string())
                        .or_insert_with(|| serde_json::json!(prepared.title));
                }
                let meta_json = serde_json::to_string(&meta)
                    .map_err(|e| format!("Failed to serialize chunk meta: {e}"))?;
                tx.execute(
                    "INSERT INTO kb_chunks (id, source_id, text, meta_json) VALUES (?1, ?2, ?3, ?4)",
                    params![chunk_id, source_id, chunk.text, meta_json],
                )
                .map_err(|e| format!("Failed to insert chunk: {e}"))?;
                all_ids.push(chunk_id.clone());
                needs_embedding.push(chunk_id);
            }
        }

        // Drop chunks that disappeared from the source.
        let stale: Vec<String> = existing
            .iter()
            .enumerate()
            .filter(|(idx, _)| !used_existing[*idx])
            .map(|(_, r)| r.id.clone())
            .collect();
        delete_chunks_and_embeddings(&tx, &stale)?;

        tx.execute(
            "UPDATE kb_sources SET source_type = ?1, title = ?2, content_hash = ?3, ingested_at = ?4 WHERE id = ?5",
            params![
                prepared.source_type,
                prepared.title,
                prepared.content_hash,
                now_ms(),
                source_id
            ],
        )
        .map_err(|e| format!("Failed to update kb_sources: {e}"))?;

        tx.commit()
            .map_err(|e| format!("Failed to commit KB re-ingest: {e}"))?;

        return Ok(IngestReport {
            source_id,
            chunk_count: all_ids.len(),
            content_hash: prepared.content_hash.clone(),
            skipped: false,
            needs_embedding,
            chunk_ids: all_ids,
            title: prepared.title.clone(),
        });
    }

    // Brand-new source. Source row and chunks commit together: a partial
    // ingest must never record a content hash for content that is not there.
    let source_id = format!("src_{}", Uuid::new_v4().simple());
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Failed to begin KB ingest transaction: {e}"))?;
    tx.execute(
        "INSERT INTO kb_sources (id, source_type, uri, title, content_hash, ingested_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            source_id,
            prepared.source_type,
            prepared.uri,
            prepared.title,
            prepared.content_hash,
            now_ms()
        ],
    )
    .map_err(|e| format!("Failed to insert kb_sources: {e}"))?;

    let mut chunk_ids = Vec::with_capacity(prepared.chunks.len());
    for (i, chunk) in prepared.chunks.iter().enumerate() {
        let chunk_id = format!("chk_{}", Uuid::new_v4().simple());
        let mut meta = chunk.meta.clone();
        if let Some(obj) = meta.as_object_mut() {
            obj.insert("index".into(), serde_json::json!(i));
            obj.entry("sourceTitle".to_string())
                .or_insert_with(|| serde_json::json!(prepared.title));
        }
        let meta_json = serde_json::to_string(&meta)
            .map_err(|e| format!("Failed to serialize chunk meta: {e}"))?;
        tx.execute(
            "INSERT INTO kb_chunks (id, source_id, text, meta_json) VALUES (?1, ?2, ?3, ?4)",
            params![chunk_id, source_id, chunk.text, meta_json],
        )
        .map_err(|e| format!("Failed to insert chunk: {e}"))?;
        chunk_ids.push(chunk_id);
    }

    tx.commit()
        .map_err(|e| format!("Failed to commit KB ingest: {e}"))?;

    Ok(IngestReport {
        source_id,
        chunk_count: chunk_ids.len(),
        content_hash: prepared.content_hash.clone(),
        skipped: false,
        needs_embedding: chunk_ids.clone(),
        chunk_ids,
        title: prepared.title.clone(),
    })
}

/// Load existing chunks for `source_id`, preloading whether each chunk has an
/// embedding under `active_model`.
///
/// The `embeddings` PK is `(owner_id, model)`; when `active_model` is `Some`,
/// the `EXISTS` probe qualifies by canonical model label and `{canonical}:latest`
/// so a retired-model row is not mistaken for current. When `active_model` is
/// `None` (nothing has been embedded yet), any stored embedding counts.
fn load_source_chunks(
    conn: &Connection,
    source_id: &str,
    active_model: Option<&str>,
) -> Result<Vec<KbChunkRow>, String> {
    let (sql, bind_canonical, bind_latest) = match active_model {
        Some(m) => {
            let canonical = super::vectors::canonical_embed_label(m);
            (
                "SELECT c.id, c.source_id, c.text, c.meta_json,
                        CASE WHEN EXISTS (
                          SELECT 1 FROM embeddings e
                          WHERE e.owner_id = c.id AND (e.model = ?2 OR e.model = ?3)
                        ) THEN 1 ELSE 0 END
                 FROM kb_chunks c
                 WHERE c.source_id = ?1",
                Some(canonical.to_string()),
                Some(format!("{canonical}:latest")),
            )
        }
        None => (
            "SELECT c.id, c.source_id, c.text, c.meta_json,
                    CASE WHEN EXISTS (
                      SELECT 1 FROM embeddings e WHERE e.owner_id = c.id
                    ) THEN 1 ELSE 0 END
             FROM kb_chunks c
             WHERE c.source_id = ?1",
            None,
            None,
        ),
    };
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("Failed to prepare load chunks: {e}"))?;
    let mut rows = match (&bind_canonical, &bind_latest) {
        (Some(c), Some(l)) => stmt.query(params![source_id, c, l]),
        _ => stmt.query(params![source_id]),
    }
    .map_err(|e| format!("Failed to query source chunks: {e}"))?;

    let mut out = Vec::new();
    while let Some(r) = rows
        .next()
        .map_err(|e| format!("Failed to read chunk row: {e}"))?
    {
        let id: String = r
            .get(0)
            .map_err(|e| format!("Failed to read chunk id: {e}"))?;
        let sid: String = r
            .get(1)
            .map_err(|e| format!("Failed to read source id: {e}"))?;
        let text: String = r
            .get(2)
            .map_err(|e| format!("Failed to read chunk text: {e}"))?;
        let meta_json: Option<String> = r
            .get(3)
            .map_err(|e| format!("Failed to read chunk meta: {e}"))?;
        let has_emb: i64 = r
            .get(4)
            .map_err(|e| format!("Failed to read chunk embedding flag: {e}"))?;
        let meta: serde_json::Value = meta_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(serde_json::Value::Null);
        out.push(KbChunkRow {
            id,
            source_id: sid,
            text,
            meta,
            has_embedding: has_emb != 0,
        });
    }
    Ok(out)
}

pub fn list_kb_sources(conn: &Connection) -> Result<Vec<KbSourceRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT s.id, s.source_type, s.uri, s.title, s.content_hash, s.ingested_at,
                    (SELECT COUNT(*) FROM kb_chunks c WHERE c.source_id = s.id)
             FROM kb_sources s
             ORDER BY s.ingested_at DESC",
        )
        .map_err(|e| format!("Failed to prepare list kb_sources: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(KbSourceRow {
                id: r.get(0)?,
                source_type: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                uri: r.get(2)?,
                title: r.get(3)?,
                content_hash: r.get(4)?,
                ingested_at: r.get(5)?,
                chunk_count: r.get(6)?,
            })
        })
        .map_err(|e| format!("Failed to query kb_sources: {e}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to read kb_sources: {e}"))
}

pub fn list_kb_chunks(
    conn: &Connection,
    source_id: Option<&str>,
    missing_embeddings_only: bool,
) -> Result<Vec<KbChunkRow>, String> {
    list_kb_chunks_for_model(conn, source_id, missing_embeddings_only, None)
}

/// `list_kb_chunks`, with `missing_embeddings_only` judged against `model` (the
/// model about to embed) instead of the active one. See
/// `chunks_missing_embeddings`.
pub fn list_kb_chunks_for_model(
    conn: &Connection,
    source_id: Option<&str>,
    missing_embeddings_only: bool,
    model: Option<&str>,
) -> Result<Vec<KbChunkRow>, String> {
    if missing_embeddings_only {
        return chunks_missing_embeddings(conn, source_id, model);
    }
    let mut sql = String::from(
        "SELECT c.id, c.source_id, c.text, c.meta_json,
                CASE WHEN EXISTS (
                  SELECT 1 FROM embeddings e WHERE e.owner_id = c.id
                ) THEN 1 ELSE 0 END
         FROM kb_chunks c",
    );
    if source_id.is_some() {
        sql.push_str(" WHERE c.source_id = ?1");
    }
    sql.push_str(" ORDER BY c.id ASC");

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("Failed to prepare list chunks: {e}"))?;

    let mut rows = match source_id {
        Some(sid) => stmt
            .query(params![sid])
            .map_err(|e| format!("Failed to query chunks: {e}"))?,
        None => stmt
            .query([])
            .map_err(|e| format!("Failed to query chunks: {e}"))?,
    };

    let mut out = Vec::new();
    while let Some(r) = rows
        .next()
        .map_err(|e| format!("Failed to read chunk row: {e}"))?
    {
        let id: String = r.get(0).map_err(|e| format!("chunk id: {e}"))?;
        let sid: String = r.get(1).map_err(|e| format!("source id: {e}"))?;
        let text: String = r.get(2).map_err(|e| format!("chunk text: {e}"))?;
        let meta_json: Option<String> = r.get(3).map_err(|e| format!("meta: {e}"))?;
        let has_emb: i64 = r.get(4).map_err(|e| format!("has_emb: {e}"))?;
        let meta: serde_json::Value = meta_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(serde_json::Value::Null);
        out.push(KbChunkRow {
            id,
            source_id: sid,
            text,
            meta,
            has_embedding: has_emb != 0,
        });
    }
    Ok(out)
}

pub fn chunks_missing_embeddings(
    conn: &Connection,
    source_id: Option<&str>,
    model: Option<&str>,
) -> Result<Vec<KbChunkRow>, String> {
    // Qualify by the embed model (the caller's, else the active one): a chunk
    // holding only a retired model's embedding still needs re-embedding.
    let active = super::vectors::freshness_model(conn, model)?;
    let mut sql = String::from(
        "SELECT c.id, c.source_id, c.text, c.meta_json, 0
         FROM kb_chunks c
         WHERE NOT EXISTS (
           SELECT 1 FROM embeddings e WHERE e.owner_id = c.id",
    );
    let mut bind: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();
    if let Some(m) = active.as_deref() {
        let canonical = super::vectors::canonical_embed_label(m);
        let latest = format!("{canonical}:latest");
        sql.push_str(" AND (e.model = ? OR e.model = ?)");
        bind.push(Box::new(canonical.to_string()));
        bind.push(Box::new(latest));
    }
    sql.push(')');
    if source_id.is_some() {
        sql.push_str(" AND c.source_id = ?");
    }
    sql.push_str(" ORDER BY c.id ASC");

    if let Some(sid) = source_id {
        bind.push(Box::new(sid.to_string()));
    }

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("Failed to prepare missing-embedding chunks: {e}"))?;
    let params_refs: Vec<&dyn rusqlite::types::ToSql> = bind.iter().map(|b| b.as_ref()).collect();
    let mut rows = stmt
        .query(params_refs.as_slice())
        .map_err(|e| format!("Failed to query missing embeddings: {e}"))?;

    let mut out = Vec::new();
    while let Some(r) = rows
        .next()
        .map_err(|e| format!("Failed to read missing-embedding row: {e}"))?
    {
        let id: String = r
            .get(0)
            .map_err(|e| format!("Failed to read chunk id: {e}"))?;
        let sid: String = r
            .get(1)
            .map_err(|e| format!("Failed to read source id: {e}"))?;
        let text: String = r
            .get(2)
            .map_err(|e| format!("Failed to read chunk text: {e}"))?;
        let meta_json: Option<String> = r
            .get(3)
            .map_err(|e| format!("Failed to read chunk meta: {e}"))?;
        let meta: serde_json::Value = meta_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(serde_json::Value::Null);
        out.push(KbChunkRow {
            id,
            source_id: sid,
            text,
            meta,
            has_embedding: false,
        });
    }
    Ok(out)
}

/// Count KB chunks that have no embedding under the active model (readiness /
/// badges). See `chunks_missing_embeddings` for the model qualification.
pub fn count_kb_chunks_missing_embeddings(
    conn: &Connection,
    source_id: Option<&str>,
) -> Result<u32, String> {
    let active = super::vectors::active_embed_model(conn)?;
    let mut sql = String::from(
        "SELECT COUNT(*) FROM kb_chunks c
         WHERE NOT EXISTS (
           SELECT 1 FROM embeddings e WHERE e.owner_id = c.id",
    );
    let mut bind: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();
    if let Some(m) = active.as_deref() {
        sql.push_str(" AND e.model = ?");
        bind.push(Box::new(m.to_string()));
    }
    sql.push(')');
    if let Some(sid) = source_id {
        sql.push_str(" AND c.source_id = ?");
        bind.push(Box::new(sid.to_string()));
    }

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("Failed to count missing KB embeddings: {e}"))?;
    let params_refs: Vec<&dyn rusqlite::types::ToSql> = bind.iter().map(|b| b.as_ref()).collect();
    let count: i64 = stmt
        .query_row(params_refs.as_slice(), |r| r.get(0))
        .map_err(|e| format!("Failed to count missing KB embeddings: {e}"))?;
    Ok(count.max(0) as u32)
}

pub fn delete_kb_source(conn: &Connection, source_id: &str) -> Result<(), String> {
    // Existence BEFORE mutation: the previous order deleted every chunk (and
    // its embeddings) for the id and only afterwards failed with 'KB source
    // not found' — mutating the DB on a miss.
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM kb_sources WHERE id = ?1",
            params![source_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("Failed to look up kb_sources: {e}"))?;
    if exists.is_none() {
        return Err(format!("KB source not found: {source_id}"));
    }

    let ids = list_chunk_ids(conn, source_id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Failed to begin KB source delete: {e}"))?;
    delete_chunks_and_embeddings(&tx, &ids)?;
    tx.execute("DELETE FROM kb_sources WHERE id = ?1", params![source_id])
        .map_err(|e| format!("Failed to delete kb_sources: {e}"))?;
    tx.commit()
        .map_err(|e| format!("Failed to commit KB source delete: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {

    use super::*;
    use sha1::{Digest, Sha1};

    fn content_hash(bytes: &[u8]) -> String {
        let digest = Sha1::digest(bytes);
        format!("{digest:x}")
    }

    fn mem_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        super::super::schema::init_schema(&conn).unwrap();
        conn
    }

    #[test]
    fn count_missing_embeddings_matches_list() {
        let conn = mem_conn();
        let prepared = PreparedSource {
            uri: "/tmp/notes.md".into(),
            source_type: "markdown".into(),
            title: "notes".into(),
            content_hash: "notes_hash_v1".into(),
            chunks: vec![
                PreparedChunk {
                    text: "alpha".into(),
                    meta: serde_json::json!({ "contentHash": content_hash(b"alpha") }),
                },
                PreparedChunk {
                    text: "beta".into(),
                    meta: serde_json::json!({ "contentHash": content_hash(b"beta") }),
                },
            ],
        };
        upsert_prepared_source(&conn, &prepared).unwrap();
        let listed = chunks_missing_embeddings(&conn, None, None).unwrap();
        let counted = count_kb_chunks_missing_embeddings(&conn, None).unwrap();
        assert_eq!(counted as usize, listed.len());
        assert!(counted >= 2);
    }

    fn chunk_of(text: &str, title: &str) -> PreparedChunk {
        PreparedChunk {
            text: text.into(),
            meta: serde_json::json!({
                "sourceTitle": title,
                "headingPath": ["H"],
                "contentHash": content_hash(text.as_bytes()),
            }),
        }
    }

    fn stored_indices(conn: &Connection) -> Vec<i64> {
        let mut stmt = conn.prepare("SELECT meta_json FROM kb_chunks").unwrap();
        let mut out: Vec<i64> = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .map(|m| {
                serde_json::from_str::<serde_json::Value>(&m.unwrap())
                    .unwrap()
                    .get("index")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(-1)
            })
            .collect();
        out.sort_unstable();
        out
    }

    /// A reused chunk kept whatever `index` it was first written with. Insert a
    /// paragraph at the top of a document and every chunk below it reuses its
    /// row, so the stored indices go stale and collide — while
    /// `sortKbChunksForDisplay` (kb-source-view.ts) orders the KB viewer by
    /// exactly that field. Document order silently becomes wrong.
    #[test]
    fn prepared_upsert_refreshes_index_on_reused_chunks() {
        let conn = mem_conn();
        let base = |hash: &str, texts: &[&str]| PreparedSource {
            uri: "/tmp/shift.md".into(),
            source_type: "markdown".into(),
            title: "shift".into(),
            content_hash: hash.into(),
            chunks: texts.iter().map(|s| chunk_of(s, "shift")).collect(),
        };

        upsert_prepared_source(&conn, &base("v1", &["alpha", "bravo", "charlie"])).unwrap();
        assert_eq!(stored_indices(&conn), vec![0, 1, 2]);

        // One new paragraph at the top; the other three are byte-identical and
        // are therefore reused.
        let r = upsert_prepared_source(
            &conn,
            &base("v2", &["inserted", "alpha", "bravo", "charlie"]),
        )
        .unwrap();
        assert_eq!(r.chunk_count, 4);
        assert_eq!(
            stored_indices(&conn),
            vec![0, 1, 2, 3],
            "reused chunks kept stale indices; document order is corrupted"
        );
    }

    /// A row whose `meta_json` is not parseable (a hand edit, a partial
    /// migration) must not be able to abort the whole ingest. It has no
    /// content hash, so it can never be matched for reuse — it is replaced and
    /// the ingest completes, rather than one bad row taking the source down.
    #[test]
    fn prepared_upsert_survives_unparseable_meta_json() {
        let conn = mem_conn();
        let build = |hash: &str, texts: &[&str]| PreparedSource {
            uri: "/tmp/corrupt.md".into(),
            source_type: "markdown".into(),
            title: "corrupt".into(),
            content_hash: hash.into(),
            chunks: texts.iter().map(|s| chunk_of(s, "corrupt")).collect(),
        };
        upsert_prepared_source(&conn, &build("v1", &["alpha", "bravo"])).unwrap();

        // Corrupt one row three ways across two runs: invalid JSON, then a
        // non-object JSON value.
        for corruption in ["not json at all", "[1,2,3]"] {
            conn.execute(
                "UPDATE kb_chunks SET meta_json = ?1 WHERE text = 'alpha'",
                params![corruption],
            )
            .unwrap();

            let r = upsert_prepared_source(&conn, &build("v2", &["alpha", "bravo", "charlie"]))
                .unwrap_or_else(|e| panic!("corrupt meta ({corruption}) aborted the ingest: {e}"));
            assert_eq!(r.chunk_count, 3);
            let n: i64 = conn
                .query_row("SELECT count(*) FROM kb_chunks", [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 3, "corrupt row was not replaced cleanly");
            assert_eq!(stored_indices(&conn), vec![0, 1, 2]);
            // reset for the next corruption shape
            conn.execute("UPDATE kb_sources SET content_hash = 'v1'", [])
                .unwrap();
        }
    }

    /// `by_hash` mapped one hash to one id, so a document containing the same
    /// text twice reused a single row for both occurrences and deleted the
    /// others as "stale" — losing chunks on a re-ingest that changed nothing.
    #[test]
    fn prepared_upsert_keeps_duplicate_chunks_distinct() {
        let conn = mem_conn();
        let dup = "a repeated boilerplate paragraph";
        let build = |hash: &str| PreparedSource {
            uri: "/tmp/dup.md".into(),
            source_type: "markdown".into(),
            title: "dup".into(),
            content_hash: hash.into(),
            chunks: vec![
                chunk_of(dup, "dup"),
                chunk_of("unique", "dup"),
                chunk_of(dup, "dup"),
                chunk_of(dup, "dup"),
            ],
        };

        let r1 = upsert_prepared_source(&conn, &build("v1")).unwrap();
        assert_eq!(r1.chunk_count, 4);

        // Same chunks, new source hash: every row must be reused, none dropped.
        let r2 = upsert_prepared_source(&conn, &build("v2")).unwrap();
        assert_eq!(
            r2.chunk_count, 4,
            "duplicate-text chunks collapsed onto one row"
        );
        let n: i64 = conn
            .query_row("SELECT count(*) FROM kb_chunks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 4, "rows were deleted as stale on a no-change re-ingest");
        assert_eq!(stored_indices(&conn), vec![0, 1, 2, 3]);
    }

    #[test]
    fn prepared_upsert_reuses_unchanged_chunks() {
        let conn = mem_conn();
        let hash1 = content_hash(b"hello world");
        let prepared = PreparedSource {
            uri: "/tmp/wiki.md".into(),
            source_type: "markdown".into(),
            title: "wiki".into(),
            content_hash: "src_hash_v1".into(),
            chunks: vec![PreparedChunk {
                text: "hello world".into(),
                meta: serde_json::json!({
                    "sourceTitle": "wiki",
                    "headingPath": ["Intro"],
                    "contentHash": hash1,
                }),
            }],
        };
        let r1 = upsert_prepared_source(&conn, &prepared).unwrap();
        assert_eq!(r1.chunk_count, 1);
        assert_eq!(r1.needs_embedding.len(), 1);
        let first_id = r1.chunk_ids[0].clone();

        // Same source hash → skipped.
        let r_skip = upsert_prepared_source(&conn, &prepared).unwrap();
        assert!(r_skip.skipped);
        assert_eq!(r_skip.chunk_ids, vec![first_id.clone()]);

        // Changed source hash but same chunk hash → reuse id, no re-embed needed
        // once we store a fake embedding.
        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, 'chunk', 'test', 2, ?2)",
            params![first_id, vec![0u8, 0, 0, 0, 0, 0, 0, 0]],
        )
        .unwrap();

        let mut prepared2 = prepared.clone();
        prepared2.content_hash = "src_hash_v2".into();
        prepared2.chunks.push(PreparedChunk {
            text: "brand new".into(),
            meta: serde_json::json!({
                "sourceTitle": "wiki",
                "headingPath": ["Outro"],
                "contentHash": content_hash(b"brand new"),
            }),
        });
        let r2 = upsert_prepared_source(&conn, &prepared2).unwrap();
        assert!(!r2.skipped);
        assert_eq!(r2.chunk_count, 2);
        assert!(r2.chunk_ids.contains(&first_id));
        assert_eq!(r2.needs_embedding.len(), 1);
        assert!(!r2.needs_embedding.contains(&first_id));
    }

    fn create_boom_trigger(conn: &Connection, exact: bool) {
        let predicate = if exact {
            "NEW.text = 'BOOM'"
        } else {
            "NEW.text LIKE '%BOOM%'"
        };
        conn.execute_batch(&format!(
            "CREATE TRIGGER fail_boom AFTER INSERT ON kb_chunks
             WHEN {predicate}
             BEGIN SELECT RAISE(ABORT, 'boom'); END;"
        ))
        .unwrap();
    }

    fn count_rows(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    /// A mid-loop chunk-insert failure must roll back the source row too. The
    /// previous autocommit path committed the hash-bearing source row first,
    /// so a partial ingest short-circuited every future re-ingest of identical
    /// content as `skipped` forever — self-heal was impossible.
    #[test]
    fn failed_new_source_ingest_leaves_no_source_row() {
        let conn = mem_conn();
        create_boom_trigger(&conn, true);

        let prepared = PreparedSource {
            uri: "/tmp/doom.md".into(),
            source_type: "markdown".into(),
            title: "doom".into(),
            content_hash: "doom_v1".into(),
            chunks: vec![chunk_of("alpha", "doom"), chunk_of("BOOM", "doom")],
        };
        let err = upsert_prepared_source(&conn, &prepared).unwrap_err();
        assert!(err.contains("boom"), "unexpected error: {err}");
        assert_eq!(
            count_rows(&conn, "SELECT COUNT(*) FROM kb_sources"),
            0,
            "source row survived a failed ingest"
        );
        assert_eq!(
            count_rows(&conn, "SELECT COUNT(*) FROM kb_chunks"),
            0,
            "chunks from a failed ingest survived"
        );
    }

    /// Same atomicity guarantee for the diff/re-upsert path: a failure between
    /// inserting a new chunk and deleting stale ones must restore the previous
    /// document exactly, including the old source content hash.
    #[test]
    fn failed_diff_ingest_keeps_previous_source_intact() {
        let conn = mem_conn();
        let build = |hash: &str, texts: &[&str]| PreparedSource {
            uri: "/tmp/diff-doom.md".into(),
            source_type: "markdown".into(),
            title: "diff".into(),
            content_hash: hash.into(),
            chunks: texts.iter().map(|s| chunk_of(s, "diff")).collect(),
        };

        upsert_prepared_source(&conn, &build("v1", &["old one", "old two"])).unwrap();
        create_boom_trigger(&conn, true);

        let err = upsert_prepared_source(&conn, &build("v2", &["fresh", "BOOM"])).unwrap_err();
        assert!(err.contains("boom"), "unexpected error: {err}");

        assert_eq!(
            count_rows(&conn, "SELECT COUNT(*) FROM kb_chunks"),
            2,
            "partial diff state leaked past the failed upsert"
        );
        let texts: Vec<String> = {
            let mut stmt = conn.prepare("SELECT text FROM kb_chunks").unwrap();
            let mut out: Vec<String> = stmt
                .query_map([], |r| r.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect();
            out.sort();
            out
        };
        assert_eq!(texts, vec!["old one".to_string(), "old two".to_string()]);
        let hash: String = conn
            .query_row("SELECT content_hash FROM kb_sources LIMIT 1", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(hash, "v1", "failed upsert still advanced the source hash");
    }

    /// A stored row whose text disagrees with its claimed contentHash must not
    /// be reused: the payload wins, the stale body is replaced.
    #[test]
    fn hash_match_with_changed_stored_text_reingests() {
        let conn = mem_conn();
        let build = |hash: &str| PreparedSource {
            uri: "/tmp/stale.md".into(),
            source_type: "markdown".into(),
            title: "stale".into(),
            content_hash: hash.into(),
            chunks: vec![chunk_of("alpha body", "stale")],
        };
        let r1 = upsert_prepared_source(&conn, &build("v1")).unwrap();
        let old_id = r1.chunk_ids[0].clone();

        // Corrupt the stored text while keeping the claimed hash intact.
        conn.execute(
            "UPDATE kb_chunks SET text = 'corrupted body' WHERE id = ?1",
            params![old_id],
        )
        .unwrap();

        let r2 = upsert_prepared_source(&conn, &build("v2")).unwrap();
        assert!(!r2.skipped);
        assert!(
            !r2.chunk_ids.contains(&old_id),
            "reused a row whose text contradicted its hash"
        );
        assert_eq!(count_rows(&conn, "SELECT COUNT(*) FROM kb_chunks"), 1);
        let text: String = conn
            .query_row("SELECT text FROM kb_chunks LIMIT 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(text, "alpha body");
    }

    /// Embedding existence must be qualified by the active embed model (the
    /// schema PK is `(owner_id, model)`), so switching models flags reused
    /// chunks for re-embedding instead of counting retired-model rows as fresh.
    #[test]
    fn switching_embed_models_flags_reused_chunks_for_reembedding() {
        let _ = super::super::vectors::ensure_sqlite_vec_registered();
        let conn = mem_conn();
        let build = |hash: &str| PreparedSource {
            uri: "/tmp/model-switch.md".into(),
            source_type: "markdown".into(),
            title: "switch".into(),
            content_hash: hash.into(),
            chunks: vec![chunk_of("persistent body", "switch")],
        };
        let r1 = upsert_prepared_source(&conn, &build("v1")).unwrap();
        let chunk_id = r1.chunk_ids[0].clone();
        let emb = |model: &str| super::super::EmbeddingItem {
            owner_id: chunk_id.clone(),
            owner_kind: "chunk".into(),
            model: model.into(),
            vec: vec![1.0, 0.0],
        };

        // Stored under model-a; a re-ingest that reuses the row needs nothing.
        super::super::store_embeddings_blocking(&conn, &[emb("model-a")]).unwrap();
        let r2 = upsert_prepared_source(&conn, &build("v2")).unwrap();
        assert!(
            !r2.needs_embedding.contains(&chunk_id),
            "current-model embedding flagged for re-embed"
        );

        // Switch to model-b *without* re-embedding anything: only the recorded
        // active model moves, and the row's sole embedding is still model-a's.
        super::super::vectors::set_active_embed_model(&conn, "model-b").unwrap();
        let r3 = upsert_prepared_source(&conn, &build("v3")).unwrap();
        assert!(
            r3.needs_embedding.contains(&chunk_id),
            "model switch did not flag the reused chunk for re-embedding"
        );

        // Once model-b coverage lands, the same chunk is current again.
        super::super::store_embeddings_blocking(&conn, &[emb("model-b")]).unwrap();
        let r4 = upsert_prepared_source(&conn, &build("v4")).unwrap();
        assert!(
            !r4.needs_embedding.contains(&chunk_id),
            "current-model embedding flagged after re-embed"
        );
    }

    /// Right after the embed model setting changes, nothing has been written
    /// under the new model, so the active model is still the old one. A
    /// backfill that asks "missing under the model I am about to use" must
    /// still see every chunk — otherwise it embeds nothing, the active model
    /// never moves, and the switch never re-embeds.
    #[test]
    fn backfill_for_a_new_model_lists_chunks_the_active_model_already_covers() {
        let _ = super::super::vectors::ensure_sqlite_vec_registered();
        let conn = mem_conn();
        let prepared = PreparedSource {
            uri: "/tmp/backfill-switch.md".into(),
            source_type: "markdown".into(),
            title: "switch".into(),
            content_hash: "v1".into(),
            chunks: vec![chunk_of("persistent body", "switch")],
        };
        let chunk_id = upsert_prepared_source(&conn, &prepared).unwrap().chunk_ids[0].clone();
        super::super::store_embeddings_blocking(
            &conn,
            &[super::super::EmbeddingItem {
                owner_id: chunk_id.clone(),
                owner_kind: "chunk".into(),
                model: "nomic-embed-text".into(),
                vec: vec![1.0, 0.0],
            }],
        )
        .unwrap();

        let under_active = list_kb_chunks_for_model(&conn, None, true, None).unwrap();
        assert!(under_active.is_empty(), "active-model chunk flagged");
        let under_new =
            list_kb_chunks_for_model(&conn, None, true, Some("embeddinggemma-2-tessl")).unwrap();
        let ids: Vec<String> = under_new.into_iter().map(|c| c.id).collect();
        assert_eq!(ids, vec![chunk_id]);
    }

    /// The storage layer enforces the MCP-side caps itself, so the direct
    /// webview command cannot bypass them.
    #[test]
    fn prepared_upsert_enforces_storage_caps() {
        let conn = mem_conn();
        let max_bytes = crate::mcp::tools_career::MAX_TEXT_BYTES;

        let empty = PreparedSource {
            uri: "/tmp/caps-empty.md".into(),
            source_type: "markdown".into(),
            title: "caps".into(),
            content_hash: "h".into(),
            chunks: vec![PreparedChunk {
                text: "   ".into(),
                meta: serde_json::json!({ "contentHash": "x" }),
            }],
        };
        let err = upsert_prepared_source(&conn, &empty).unwrap_err();
        assert!(err.contains("empty"), "got: {err}");

        let oversized = PreparedSource {
            uri: "/tmp/caps-bytes.md".into(),
            source_type: "markdown".into(),
            title: "caps".into(),
            content_hash: "h".into(),
            chunks: vec![PreparedChunk {
                text: "x".repeat(max_bytes + 1),
                meta: serde_json::json!({ "contentHash": "x" }),
            }],
        };
        let err = upsert_prepared_source(&conn, &oversized).unwrap_err();
        assert!(err.contains("byte limit"), "got: {err}");

        let too_many: Vec<PreparedChunk> = (0..=MAX_PREPARED_CHUNKS)
            .map(|i| PreparedChunk {
                text: format!("chunk {i}"),
                meta: serde_json::json!({ "contentHash": format!("h{i}") }),
            })
            .collect();
        let many = PreparedSource {
            uri: "/tmp/caps-count.md".into(),
            source_type: "markdown".into(),
            title: "caps".into(),
            content_hash: "h".into(),
            chunks: too_many,
        };
        let err = upsert_prepared_source(&conn, &many).unwrap_err();
        assert!(err.contains("chunk limit"), "got: {err}");
    }

    /// Deleting an existing KB source removes chunks, embeddings and the
    /// source row together; deleting a missing id mutates nothing.
    #[test]
    fn delete_kb_source_is_atomic_and_strict() {
        let _ = super::super::vectors::ensure_sqlite_vec_registered();
        let conn = mem_conn();
        let prepared = PreparedSource {
            uri: "/tmp/deleteme.md".into(),
            source_type: "markdown".into(),
            title: "deleteme".into(),
            content_hash: "dv1".into(),
            chunks: vec![chunk_of("one", "deleteme"), chunk_of("two", "deleteme")],
        };
        let r = upsert_prepared_source(&conn, &prepared).unwrap();
        let embedded = r.chunk_ids[0].clone();
        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, 'chunk', 'm', 2, ?2)",
            params![embedded, vec![0u8, 0, 0, 0, 0, 0, 128, 63]],
        )
        .unwrap();

        delete_kb_source(&conn, &r.source_id).unwrap();
        assert_eq!(count_rows(&conn, "SELECT COUNT(*) FROM kb_sources"), 0);
        assert_eq!(count_rows(&conn, "SELECT COUNT(*) FROM kb_chunks"), 0);
        assert_eq!(
            count_rows(
                &conn,
                &format!("SELECT COUNT(*) FROM embeddings WHERE owner_id = '{embedded}'")
            ),
            0,
            "chunk embedding outlived its source"
        );

        // Orphaned chunk + embedding under a source id that does not exist.
        // The bundled libsqlite3 compiles with SQLITE_DEFAULT_FOREIGN_KEYS=1,
        // so orphans need FK enforcement off — exactly the legacy / corrupted
        // DB state this guard protects against.
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        conn.execute(
            "INSERT INTO kb_chunks (id, source_id, text, meta_json) VALUES ('chk_orph', 'src_none', 'orphan', NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES ('chk_orph', 'chunk', 'm', 2, ?1)",
            params![vec![0u8, 0, 0, 0, 0, 0, 128, 63]],
        )
        .unwrap();
        let err = delete_kb_source(&conn, "src_none").unwrap_err();
        assert!(err.contains("KB source not found"), "got: {err}");
        assert_eq!(
            count_rows(
                &conn,
                "SELECT COUNT(*) FROM kb_chunks WHERE id = 'chk_orph'"
            ),
            1,
            "failed delete removed orphaned chunks"
        );
        assert_eq!(
            count_rows(
                &conn,
                "SELECT COUNT(*) FROM embeddings WHERE owner_id = 'chk_orph'"
            ),
            1,
            "failed delete removed orphaned embeddings"
        );
    }

    #[test]
    fn reingest_max_chunks_reuses_shifts_and_tracks_model_switch() {
        use std::cell::Cell;
        use std::time::Instant;

        thread_local! {
            static STMT_COUNT: Cell<usize> = const { Cell::new(0) };
            static EMBED_SELECT_COUNT: Cell<usize> = const { Cell::new(0) };
        }

        fn trace_stmt(sql: &str) {
            STMT_COUNT.with(|c| c.set(c.get() + 1));
            if sql.trim_start().starts_with("SELECT")
                && sql.contains("FROM embeddings")
                && !sql.contains("FROM kb_chunks")
            {
                EMBED_SELECT_COUNT.with(|c| c.set(c.get() + 1));
            }
        }

        let reset_counts = || {
            STMT_COUNT.with(|c| c.set(0));
            EMBED_SELECT_COUNT.with(|c| c.set(0));
        };
        let get_counts = || {
            (
                STMT_COUNT.with(Cell::get),
                EMBED_SELECT_COUNT.with(Cell::get),
            )
        };

        let mut conn = mem_conn();
        let make_chunks = |texts: &[String]| -> Vec<PreparedChunk> {
            texts.iter().map(|t| chunk_of(t, "large")).collect()
        };
        let base_texts: Vec<String> = (0..MAX_PREPARED_CHUNKS)
            .map(|i| format!("chunk paragraph {i:04} with unique payload"))
            .collect();
        let make_source = |hash: &str, texts: &[String]| PreparedSource {
            uri: "/tmp/large-2048.md".into(),
            source_type: "markdown".into(),
            title: "large".into(),
            content_hash: hash.into(),
            chunks: make_chunks(texts),
        };

        // Initial ingest of 2,048 chunks.
        let r1 = upsert_prepared_source(&conn, &make_source("v1", &base_texts)).unwrap();
        assert_eq!(r1.chunk_count, MAX_PREPARED_CHUNKS);
        assert_eq!(r1.needs_embedding.len(), MAX_PREPARED_CHUNKS);

        // Seed embeddings under model-a for all 2,048 chunks.
        {
            let tx = conn.unchecked_transaction().unwrap();
            let mut stmt = tx
                .prepare(
                    "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec)
                     VALUES (?1, 'chunk', 'model-a', 2, ?2)",
                )
                .unwrap();
            let blob = vec![0u8, 0, 0, 0, 0, 0, 128, 63];
            for cid in &r1.chunk_ids {
                stmt.execute(params![cid, &blob]).unwrap();
            }
            drop(stmt);
            tx.commit().unwrap();
        }
        super::super::vectors::set_active_embed_model(&conn, "model-a").unwrap();

        conn.trace(Some(trace_stmt));

        // 1) Unchanged 2,048 chunks with new source hash: full reuse, 0 index updates.
        reset_counts();
        let t0 = Instant::now();
        let r2 = upsert_prepared_source(&conn, &make_source("v2", &base_texts)).unwrap();
        let elapsed_reuse = t0.elapsed();
        let (stmts_reuse, embed_selects_reuse) = get_counts();
        assert!(!r2.skipped);
        assert_eq!(r2.chunk_count, MAX_PREPARED_CHUNKS);
        assert_eq!(r2.chunk_ids, r1.chunk_ids);
        assert!(r2.needs_embedding.is_empty());

        // 2) Prepend 1 new chunk and drop the last chunk: 2,047 shifted reused chunks.
        let mut shifted_texts = Vec::with_capacity(MAX_PREPARED_CHUNKS);
        shifted_texts.push("brand new prepended paragraph".to_string());
        shifted_texts.extend_from_slice(&base_texts[..MAX_PREPARED_CHUNKS - 1]);
        reset_counts();
        let t1 = Instant::now();
        let r3 = upsert_prepared_source(&conn, &make_source("v3", &shifted_texts)).unwrap();
        let elapsed_shift = t1.elapsed();
        let (stmts_shift, embed_selects_shift) = get_counts();
        assert!(!r3.skipped);
        assert_eq!(r3.chunk_count, MAX_PREPARED_CHUNKS);
        assert_eq!(&r3.chunk_ids[1..], &r1.chunk_ids[..MAX_PREPARED_CHUNKS - 1]);
        assert_eq!(r3.needs_embedding, vec![r3.chunk_ids[0].clone()]);
        assert_eq!(
            stored_indices(&conn),
            (0..MAX_PREPARED_CHUNKS as i64).collect::<Vec<_>>()
        );

        // 3) Switch active model to model-b: all 2,048 chunks must need re-embedding.
        super::super::vectors::set_active_embed_model(&conn, "model-b").unwrap();
        reset_counts();
        let t2 = Instant::now();
        let r4 = upsert_prepared_source(&conn, &make_source("v4", &shifted_texts)).unwrap();
        let elapsed_switch = t2.elapsed();
        let (stmts_switch, embed_selects_switch) = get_counts();
        assert_eq!(r4.chunk_count, MAX_PREPARED_CHUNKS);
        assert_eq!(r4.chunk_ids, r3.chunk_ids);
        assert_eq!(r4.needs_embedding.len(), MAX_PREPARED_CHUNKS);

        // 4) Seed model-b:latest embeddings and verify canonical/latest matching.
        conn.trace(None);
        {
            let tx = conn.unchecked_transaction().unwrap();
            let mut stmt = tx
                .prepare(
                    "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec)
                     VALUES (?1, 'chunk', 'model-b:latest', 2, ?2)",
                )
                .unwrap();
            let blob = vec![0u8, 0, 0, 0, 0, 0, 128, 63];
            for cid in &r4.chunk_ids {
                stmt.execute(params![cid, &blob]).unwrap();
            }
            drop(stmt);
            tx.commit().unwrap();
        }
        conn.trace(Some(trace_stmt));
        reset_counts();
        let r5 = upsert_prepared_source(&conn, &make_source("v5", &shifted_texts)).unwrap();
        let (stmts_latest, embed_selects_latest) = get_counts();
        conn.trace(None);
        assert_eq!(r5.chunk_count, MAX_PREPARED_CHUNKS);
        assert!(r5.needs_embedding.is_empty());

        // Regression guards: active-model embedding existence is preloaded in
        // load_source_chunks, so re-ingestion executes zero per-chunk embedding
        // SELECTs and O(1) SQLite statements when no chunk indices drift.
        assert_eq!(
            embed_selects_reuse, 0,
            "unexpected per-chunk embedding SELECTs on full reuse"
        );
        assert_eq!(
            embed_selects_shift, 0,
            "unexpected per-chunk embedding SELECTs on shifted reuse"
        );
        assert_eq!(
            embed_selects_switch, 0,
            "unexpected per-chunk embedding SELECTs on model switch"
        );
        assert_eq!(
            embed_selects_latest, 0,
            "unexpected per-chunk embedding SELECTs on :latest reuse"
        );
        assert!(
            stmts_reuse <= 10,
            "expected O(1) SQLite statements on unchanged 2,048-chunk reuse, got {stmts_reuse}"
        );
        assert!(
            stmts_switch <= 10,
            "expected O(1) SQLite statements on model-switch reuse, got {stmts_switch}"
        );
        assert!(
            stmts_latest <= 10,
            "expected O(1) SQLite statements on :latest reuse, got {stmts_latest}"
        );
        assert!(
            stmts_shift <= MAX_PREPARED_CHUNKS + 20,
            "expected <= {} SQLite statements on shifted reuse, got {stmts_shift}",
            MAX_PREPARED_CHUNKS + 20
        );

        eprintln!(
            "[2048-chunk bench] reuse={elapsed_reuse:?} (stmts={stmts_reuse}, embed_selects={embed_selects_reuse}), \
             shift={elapsed_shift:?} (stmts={stmts_shift}, embed_selects={embed_selects_shift}), \
             switch={elapsed_switch:?} (stmts={stmts_switch}, embed_selects={embed_selects_switch}), \
             latest=(stmts={stmts_latest}, embed_selects={embed_selects_latest})"
        );
    }
}
