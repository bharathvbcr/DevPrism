//! SQLite schema + default persona seed for the career database.
//!
//! `blocks.json` remains the canonical serialized `ExperienceBlock` wire format
//! so frontend TypeScript types stay unchanged. The following fields are
//! mirrored into indexed columns/tables for O(log N) search filtering and
//! child hydration without scanning or parsing `blocks.json`:
//! - `blocks.kind`, `blocks.title`, `blocks.org`
//! - `block_tags`: `personas` (`tag_type = 'persona'`) and `domains` (`tag_type = 'domain'`)
//! - `block_bullets`: `bullets[]` (`id`, `block_id`, `canonical`, `bullet_json`)
//! - `block_facts`: `facts[]` (`id`, `block_id`, `text`, `fact_json`)

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;

const BLOCKS_NORMALIZED_META_KEY: &str = "blocks_normalized_v1";

pub const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS blocks (
    id TEXT PRIMARY KEY,
    kind TEXT,
    title TEXT,
    org TEXT,
    json TEXT NOT NULL,
    updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS block_tags (
    block_id TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    tag_type TEXT NOT NULL,
    tag_value TEXT NOT NULL,
    PRIMARY KEY (block_id, tag_type, tag_value)
);
CREATE TABLE IF NOT EXISTS block_bullets (
    id TEXT PRIMARY KEY,
    block_id TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    canonical TEXT NOT NULL,
    bullet_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS block_facts (
    id TEXT PRIMARY KEY,
    block_id TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    fact_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS personas (
    id TEXT PRIMARY KEY,
    json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kb_sources (
    id TEXT PRIMARY KEY,
    source_type TEXT,
    uri TEXT,
    title TEXT,
    content_hash TEXT,
    ingested_at INTEGER
);
CREATE TABLE IF NOT EXISTS kb_chunks (
    id TEXT PRIMARY KEY,
    source_id TEXT REFERENCES kb_sources(id),
    text TEXT,
    meta_json TEXT
);
CREATE TABLE IF NOT EXISTS embeddings (
    owner_id TEXT NOT NULL,
    owner_kind TEXT,
    model TEXT NOT NULL,
    dim INTEGER,
    vec BLOB,
    PRIMARY KEY (owner_id, model)
);
CREATE TABLE IF NOT EXISTS synthesis_runs (
    id TEXT PRIMARY KEY,
    jd_hash TEXT,
    persona_id TEXT,
    template_id TEXT,
    report_json TEXT,
    created_at INTEGER
);
CREATE TABLE IF NOT EXISTS career_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS known_projects (
    path TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    last_opened_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_embeddings_owner_kind ON embeddings(owner_kind);
CREATE INDEX IF NOT EXISTS idx_embeddings_model ON embeddings(model);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_source_id ON kb_chunks(source_id);
CREATE INDEX IF NOT EXISTS idx_blocks_kind ON blocks(kind);
CREATE INDEX IF NOT EXISTS idx_blocks_updated_at ON blocks(updated_at);
CREATE INDEX IF NOT EXISTS idx_block_tags_type_value_block ON block_tags(tag_type, tag_value, block_id);
CREATE INDEX IF NOT EXISTS idx_block_bullets_block_id ON block_bullets(block_id);
CREATE INDEX IF NOT EXISTS idx_block_facts_block_id ON block_facts(block_id);
CREATE INDEX IF NOT EXISTS idx_synthesis_runs_created_at ON synthesis_runs(created_at);
"#;

pub fn init_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(SCHEMA_SQL)
        .map_err(|e| format!("Failed to init career schema: {e}"))?;
    migrate_embeddings_pk(conn)?;
    migrate_persona_templates(conn)?;
    // career_meta may be missing on DBs created before it was added.
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS career_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );",
    )
    .map_err(|e| format!("Failed to ensure career_meta: {e}"))?;
    migrate_canonical_embed_labels(conn)?;
    // known_projects may be missing on DBs created before the plugins layer
    // needed a cross-process project registry.
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS known_projects (
            path TEXT PRIMARY KEY,
            name TEXT NOT NULL DEFAULT '',
            last_opened_at INTEGER NOT NULL DEFAULT 0
        );",
    )
    .map_err(|e| format!("Failed to ensure known_projects: {e}"))?;
    migrate_normalized_block_tables(conn)?;
    Ok(())
}

/// Delete all normalized child/tag rows for `block_id`.
///
/// Called explicitly on delete/replace even though foreign keys declare
/// `ON DELETE CASCADE`, so connections without `PRAGMA foreign_keys = ON`
/// still stay consistent.
pub(crate) fn delete_block_normalized(conn: &Connection, block_id: &str) -> Result<(), String> {
    conn.execute(
        "DELETE FROM block_tags WHERE block_id = ?1",
        params![block_id],
    )
    .map_err(|e| format!("Failed to clear block_tags for {block_id}: {e}"))?;
    conn.execute(
        "DELETE FROM block_bullets WHERE block_id = ?1",
        params![block_id],
    )
    .map_err(|e| format!("Failed to clear block_bullets for {block_id}: {e}"))?;
    conn.execute(
        "DELETE FROM block_facts WHERE block_id = ?1",
        params![block_id],
    )
    .map_err(|e| format!("Failed to clear block_facts for {block_id}: {e}"))?;
    Ok(())
}

/// Replace all normalized rows (`block_tags`, `block_bullets`, `block_facts`)
/// for a typed `ExperienceBlock`. Must be called inside the same transaction
/// that writes the parent `blocks` row.
pub(crate) fn sync_block_normalized(
    conn: &Connection,
    block: &crate::career_db::ExperienceBlock,
) -> Result<(), String> {
    delete_block_normalized(conn, &block.id)?;

    if !block.personas.is_empty() || !block.domains.is_empty() {
        let mut tag_stmt = conn
            .prepare_cached(
                "INSERT OR IGNORE INTO block_tags (block_id, tag_type, tag_value) VALUES (?1, ?2, ?3)",
            )
            .map_err(|e| format!("Failed to prepare block_tags insert: {e}"))?;
        for persona in &block.personas {
            tag_stmt
                .execute(params![block.id, "persona", persona])
                .map_err(|e| format!("Failed to insert persona tag for {}: {e}", block.id))?;
        }
        for domain in &block.domains {
            tag_stmt
                .execute(params![block.id, "domain", domain])
                .map_err(|e| format!("Failed to insert domain tag for {}: {e}", block.id))?;
        }
    }

    if !block.bullets.is_empty() {
        let mut bullet_stmt = conn
            .prepare_cached(
                "INSERT OR REPLACE INTO block_bullets (id, block_id, canonical, bullet_json)
                 VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| format!("Failed to prepare block_bullets insert: {e}"))?;
        for bullet in &block.bullets {
            if bullet.id.is_empty() {
                continue;
            }
            let bullet_json = serde_json::to_string(bullet)
                .map_err(|e| format!("Failed to serialize bullet {}: {e}", bullet.id))?;
            bullet_stmt
                .execute(params![bullet.id, block.id, bullet.canonical, bullet_json])
                .map_err(|e| format!("Failed to insert block_bullet {}: {e}", bullet.id))?;
        }
    }

    insert_block_facts_normalized(conn, &block.id, &block.facts)?;
    Ok(())
}

/// Insert (or replace) facts into `block_facts` for an existing block.
pub(crate) fn insert_block_facts_normalized(
    conn: &Connection,
    block_id: &str,
    facts: &[crate::career_db::BlockFact],
) -> Result<(), String> {
    if facts.is_empty() {
        return Ok(());
    }
    let mut fact_stmt = conn
        .prepare_cached(
            "INSERT OR REPLACE INTO block_facts (id, block_id, text, fact_json)
             VALUES (?1, ?2, ?3, ?4)",
        )
        .map_err(|e| format!("Failed to prepare block_facts insert: {e}"))?;
    for fact in facts {
        if fact.id.is_empty() {
            continue;
        }
        let fact_json = serde_json::to_string(fact)
            .map_err(|e| format!("Failed to serialize fact {}: {e}", fact.id))?;
        fact_stmt
            .execute(params![fact.id, block_id, fact.text, fact_json])
            .map_err(|e| format!("Failed to insert block_fact {}: {e}", fact.id))?;
    }
    Ok(())
}

/// Synchronize `blocks.title`, `blocks.org`, `block_tags`, `block_bullets`,
/// and `block_facts` from a parsed JSON `Value`. Used during legacy DB
/// backfill (and test fixtures) so partial/older JSON documents migrate safely.
pub(crate) fn sync_block_normalized_from_value(
    conn: &Connection,
    block_id: &str,
    value: &serde_json::Value,
) -> Result<(), String> {
    let title = value.get("title").and_then(|v| v.as_str());
    let org = value.get("org").and_then(|v| v.as_str());
    conn.execute(
        "UPDATE blocks SET title = ?1, org = ?2 WHERE id = ?3",
        params![title, org, block_id],
    )
    .map_err(|e| format!("Failed to backfill block metadata for {block_id}: {e}"))?;

    delete_block_normalized(conn, block_id)?;

    let mut tag_stmt = conn
        .prepare_cached(
            "INSERT OR IGNORE INTO block_tags (block_id, tag_type, tag_value) VALUES (?1, ?2, ?3)",
        )
        .map_err(|e| format!("Failed to prepare block_tags backfill: {e}"))?;
    for (json_key, tag_type) in [("personas", "persona"), ("domains", "domain")] {
        if let Some(arr) = value.get(json_key).and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(tag_val) = item.as_str() {
                    tag_stmt
                        .execute(params![block_id, tag_type, tag_val])
                        .map_err(|e| {
                            format!("Failed to backfill {tag_type} for {block_id}: {e}")
                        })?;
                }
            }
        }
    }

    if let Some(bullets) = value.get("bullets").and_then(|v| v.as_array()) {
        let mut bullet_stmt = conn
            .prepare_cached(
                "INSERT OR REPLACE INTO block_bullets (id, block_id, canonical, bullet_json)
                 VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| format!("Failed to prepare block_bullets backfill: {e}"))?;
        for bullet in bullets {
            let Some(bid) = bullet.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            if bid.is_empty() {
                continue;
            }
            let canonical = bullet
                .get("canonical")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let bullet_json = serde_json::to_string(bullet)
                .map_err(|e| format!("Failed to serialize bullet {bid}: {e}"))?;
            bullet_stmt
                .execute(params![bid, block_id, canonical, bullet_json])
                .map_err(|e| format!("Failed to backfill block_bullet {bid}: {e}"))?;
        }
    }

    if let Some(facts) = value.get("facts").and_then(|v| v.as_array()) {
        let mut fact_stmt = conn
            .prepare_cached(
                "INSERT OR REPLACE INTO block_facts (id, block_id, text, fact_json)
                 VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| format!("Failed to prepare block_facts backfill: {e}"))?;
        for fact in facts {
            let Some(fid) = fact.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            if fid.is_empty() {
                continue;
            }
            let text = fact.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let fact_json = serde_json::to_string(fact)
                .map_err(|e| format!("Failed to serialize fact {fid}: {e}"))?;
            fact_stmt
                .execute(params![fid, block_id, text, fact_json])
                .map_err(|e| format!("Failed to backfill block_fact {fid}: {e}"))?;
        }
    }

    Ok(())
}

/// Ensure legacy `blocks` tables have `title`/`org` columns and idempotently
/// backfill `block_tags`, `block_bullets`, and `block_facts` inside a single
/// transaction.
fn migrate_normalized_block_tables(conn: &Connection) -> Result<(), String> {
    // Legacy DBs created `blocks(id, kind, json, updated_at)` without title/org.
    let mut has_title = false;
    let mut has_org = false;
    {
        let mut stmt = conn
            .prepare("PRAGMA table_info(blocks)")
            .map_err(|e| format!("Failed to inspect blocks columns: {e}"))?;
        let cols = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| format!("Failed to read blocks columns: {e}"))?;
        for col in cols {
            let name = col.map_err(|e| format!("Failed to read column name: {e}"))?;
            if name == "title" {
                has_title = true;
            } else if name == "org" {
                has_org = true;
            }
        }
    }
    if !has_title {
        conn.execute("ALTER TABLE blocks ADD COLUMN title TEXT", [])
            .map_err(|e| format!("Failed to add blocks.title column: {e}"))?;
    }
    if !has_org {
        conn.execute("ALTER TABLE blocks ADD COLUMN org TEXT", [])
            .map_err(|e| format!("Failed to add blocks.org column: {e}"))?;
    }

    if meta_get(conn, BLOCKS_NORMALIZED_META_KEY)?.as_deref() == Some("1") {
        return Ok(());
    }

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Failed to begin normalized blocks migration: {e}"))?;

    let rows: Vec<(String, String)> = {
        let mut stmt = tx
            .prepare("SELECT id, json FROM blocks")
            .map_err(|e| format!("Failed to prepare blocks backfill scan: {e}"))?;
        let mapped = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| format!("Failed to scan blocks for backfill: {e}"))?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row.map_err(|e| format!("Failed to read block row during backfill: {e}"))?);
        }
        out
    };

    for (block_id, json_str) in rows {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&json_str) {
            sync_block_normalized_from_value(&tx, &block_id, &value)?;
        }
    }

    meta_set(&tx, BLOCKS_NORMALIZED_META_KEY, "1")?;
    tx.commit()
        .map_err(|e| format!("Failed to commit normalized blocks migration: {e}"))?;
    Ok(())
}

/// Migrate `embeddings` from `PRIMARY KEY (owner_id)` to `(owner_id, model)`.
///
/// Idempotent: no-ops when the composite key is already in place.
fn migrate_embeddings_pk(conn: &Connection) -> Result<(), String> {
    let table_sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'embeddings'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("Failed to inspect embeddings schema: {e}"))?;

    let Some(sql) = table_sql else {
        return Ok(());
    };

    let normalized: String = sql
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_lowercase();

    // New schema: PRIMARY KEY (owner_id, model)
    if normalized.contains("primarykey(owner_id,model)") {
        return Ok(());
    }

    // Old schema used `owner_id TEXT PRIMARY KEY` (single-column).
    conn.execute_batch(
        r#"
        BEGIN IMMEDIATE;
        CREATE TABLE embeddings_new (
            owner_id TEXT NOT NULL,
            owner_kind TEXT,
            model TEXT NOT NULL,
            dim INTEGER,
            vec BLOB,
            PRIMARY KEY (owner_id, model)
        );
        INSERT INTO embeddings_new (owner_id, owner_kind, model, dim, vec)
        SELECT
            owner_id,
            owner_kind,
            CASE
                WHEN model IS NULL OR TRIM(model) = '' THEN 'unknown'
                ELSE model
            END,
            dim,
            vec
        FROM embeddings;
        DROP TABLE embeddings;
        ALTER TABLE embeddings_new RENAME TO embeddings;
        CREATE INDEX IF NOT EXISTS idx_embeddings_owner_kind ON embeddings(owner_kind);
        CREATE INDEX IF NOT EXISTS idx_embeddings_model ON embeddings(model);
        COMMIT;
        "#,
    )
    .map_err(|e| format!("Failed to migrate embeddings PK to (owner_id, model): {e}"))?;

    // ANN index is stale after PK/layout change — drop so it rebuilds lazily.
    let _ = conn.execute("DROP TABLE IF EXISTS vec_embeddings", []);
    let _ = conn.execute("DELETE FROM career_meta WHERE key = 'vec_dim'", []);

    Ok(())
}

/// Strip `:latest` suffixes from existing stored embeddings and active_embed_model.
fn migrate_canonical_embed_labels(conn: &Connection) -> Result<(), String> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM embeddings WHERE model LIKE '%:latest'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let meta_has_latest: bool = conn
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM career_meta WHERE key = 'active_embed_model' AND value LIKE '%:latest')",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);

    if count == 0 && !meta_has_latest {
        return Ok(());
    }

    conn.execute_batch(
        r#"
        BEGIN IMMEDIATE;
        UPDATE embeddings
        SET model = SUBSTR(model, 1, LENGTH(model) - 7)
        WHERE model LIKE '%:latest'
          AND NOT EXISTS (
            SELECT 1 FROM embeddings e2
            WHERE e2.owner_id = embeddings.owner_id
              AND e2.model = SUBSTR(embeddings.model, 1, LENGTH(embeddings.model) - 7)
          );
        DELETE FROM embeddings WHERE model LIKE '%:latest';

        UPDATE career_meta
        SET value = SUBSTR(value, 1, LENGTH(value) - 7)
        WHERE key = 'active_embed_model' AND value LIKE '%:latest';
        COMMIT;
        "#,
    )
    .map_err(|e| format!("Failed to migrate canonical embed labels: {e}"))?;

    let _ = conn.execute("DROP TABLE IF EXISTS vec_embeddings", []);
    let _ = conn.execute("DELETE FROM career_meta WHERE key = 'vec_dim'", []);

    Ok(())
}

pub fn meta_get(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT value FROM career_meta WHERE key = ?1",
        rusqlite::params![key],
        |r| r.get(0),
    )
    .optional()
    .map_err(|e| format!("Failed to read career_meta.{key}: {e}"))
}

pub fn meta_set(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO career_meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        rusqlite::params![key, value],
    )
    .map_err(|e| format!("Failed to write career_meta.{key}: {e}"))?;
    Ok(())
}

/// Seed built-in personas if missing. Never overwrites user edits.
/// Legacy LaTeX resume template ids → their Typst replacements.
///
/// The LaTeX resume templates were removed when Typst became the resume
/// engine. Personas stored before that still name them, and an unresolvable
/// `defaultTemplateId` would make Synthesize fail with "Unknown resume
/// template", so rewrite them in place on open.
const LEGACY_TEMPLATE_IDS: &[(&str, &str)] = &[
    ("ats-single-column", "typst-ats-single-column"),
    ("ats-two-column", "typst-ats-two-column"),
];

fn migrate_persona_templates(conn: &Connection) -> Result<(), String> {
    for (old, new) in LEGACY_TEMPLATE_IDS {
        conn.execute(
            "UPDATE personas
                SET json = json_set(json, '$.defaultTemplateId', ?2)
              WHERE json_extract(json, '$.defaultTemplateId') = ?1",
            rusqlite::params![old, new],
        )
        .map_err(|e| format!("Failed to migrate persona template ids: {e}"))?;
    }
    Ok(())
}

pub fn seed_default_personas(conn: &Connection) -> Result<(), String> {
    let defaults = [
        json!({
            "id": "ai",
            "label": "AI / ML",
            "skillWeights": {
                "machine-learning": 1.5,
                "python": 1.2,
                "mlops": 1.3,
                "deep-learning": 1.4,
                "llm": 1.5
            },
            "defaultTemplateId": "typst-ats-single-column",
            "sectionOrder": ["summary", "experience", "projects", "skills", "education", "publications", "certifications", "awards"],
            "toneDirective": "Emphasize technical depth, systems impact, and measurable ML outcomes. Prefer precise tooling and method names."
        }),
        json!({
            "id": "life-sciences",
            "label": "Life Sciences",
            "skillWeights": {
                "genomics": 1.5,
                "bioinformatics": 1.4,
                "clinical-nlp": 1.3,
                "nextflow": 1.2,
                "biology": 1.2
            },
            "defaultTemplateId": "typst-ats-single-column",
            "sectionOrder": ["summary", "experience", "publications", "projects", "skills", "education", "awards"],
            "toneDirective": "Emphasize scientific rigor, domain collaboration, and translational impact. Prefer assay, cohort, and pipeline specifics."
        }),
        json!({
            "id": "management",
            "label": "Management",
            "skillWeights": {
                "leadership": 1.5,
                "strategy": 1.3,
                "hiring": 1.2,
                "roadmap": 1.3,
                "cross-functional": 1.2
            },
            "defaultTemplateId": "typst-ats-single-column",
            "sectionOrder": ["summary", "experience", "leadership", "skills", "projects", "education", "publications", "volunteer"],
            "toneDirective": "Emphasize scope, team outcomes, stakeholder alignment, and delivery under ambiguity. Prefer org-level metrics over individual tooling."
        }),
    ];

    let mut stmt = conn
        .prepare("INSERT OR IGNORE INTO personas (id, json) VALUES (?1, ?2)")
        .map_err(|e| format!("Failed to prepare persona seed: {e}"))?;

    for persona in defaults {
        let id = persona
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Default persona missing id".to_string())?;
        let json = serde_json::to_string(&persona)
            .map_err(|e| format!("Failed to serialize default persona: {e}"))?;
        stmt.execute(rusqlite::params![id, json])
            .map_err(|e| format!("Failed to seed persona {id}: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::career_db::vectors::pack_f32_le;
    use rusqlite::params;

    #[test]
    fn seeded_personas_deserialize_with_section_order() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        seed_default_personas(&conn).unwrap();
        let json: String = conn
            .query_row("SELECT json FROM personas WHERE id = 'ai'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let persona: super::super::Persona =
            serde_json::from_str(&json).expect("seed json must deserialize as Persona");
        assert!(
            !persona.section_order.is_empty(),
            "seeded sectionOrder must match Persona serde, got {json}"
        );
        assert!(persona.section_order.iter().any(|s| s == "experience"));
    }

    #[test]
    fn seeded_personas_use_the_typst_engine() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        seed_default_personas(&conn).unwrap();

        let stale: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM personas
                  WHERE json_extract(json, '$.defaultTemplateId') NOT LIKE 'typst-%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            stale, 0,
            "a seeded persona still points at a LaTeX template"
        );
    }

    #[test]
    fn migrates_legacy_persona_template_ids() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        // Simulate rows written before Typst replaced LaTeX.
        for (id, template) in [
            ("legacy-one", "ats-single-column"),
            ("legacy-two", "ats-two-column"),
            ("custom", "some-custom-template"),
        ] {
            conn.execute(
                "INSERT INTO personas (id, json) VALUES (?1, ?2)",
                rusqlite::params![
                    id,
                    format!(
                        r#"{{"id":"{id}","label":"L","skillWeights":{{}},"defaultTemplateId":"{template}","sectionOrder":[],"toneDirective":""}}"#
                    )
                ],
            )
            .unwrap();
        }

        migrate_persona_templates(&conn).unwrap();

        let read = |id: &str| -> String {
            conn.query_row(
                "SELECT json_extract(json, '$.defaultTemplateId') FROM personas WHERE id = ?1",
                rusqlite::params![id],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(read("legacy-one"), "typst-ats-single-column");
        assert_eq!(read("legacy-two"), "typst-ats-two-column");
        // A user's own template id must be left alone.
        assert_eq!(read("custom"), "some-custom-template");
    }

    #[test]
    fn persona_migration_is_idempotent() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO personas (id, json) VALUES ('p', ?1)",
            rusqlite::params![
                r#"{"id":"p","label":"L","skillWeights":{},"defaultTemplateId":"ats-single-column","sectionOrder":[],"toneDirective":""}"#
            ],
        )
        .unwrap();
        for _ in 0..3 {
            migrate_persona_templates(&conn).unwrap();
        }
        let v: String = conn
            .query_row(
                "SELECT json_extract(json, '$.defaultTemplateId') FROM personas WHERE id = 'p'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(v, "typst-ats-single-column");
    }

    #[test]
    fn init_schema_creates_tables() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        seed_default_personas(&conn).unwrap();

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM personas", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 3);

        // Re-seed must not duplicate or overwrite.
        seed_default_personas(&conn).unwrap();
        let count2: i64 = conn
            .query_row("SELECT COUNT(*) FROM personas", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count2, 3);
    }

    #[test]
    fn migrate_embeddings_pk_from_legacy() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE embeddings (
                owner_id TEXT PRIMARY KEY,
                owner_kind TEXT,
                model TEXT,
                dim INTEGER,
                vec BLOB
            );
            INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec)
            VALUES ('a', 'block', 'm1', 2, X'000000000000803F');
            "#,
        )
        .unwrap();

        migrate_embeddings_pk(&conn).unwrap();

        let sql: String = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'embeddings'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let normalized: String = sql
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>()
            .to_lowercase();
        assert!(normalized.contains("primarykey(owner_id,model)"));

        // Second migrate is a no-op.
        migrate_embeddings_pk(&conn).unwrap();

        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM embeddings", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn test_migrate_canonical_embed_labels() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        conn.execute(
            "INSERT INTO embeddings (owner_id, owner_kind, model, dim, vec) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["blk_1", "block", "nomic-embed-text:latest", 2, pack_f32_le(&[1.0, 0.0])],
        )
        .unwrap();

        conn.execute(
            "INSERT OR REPLACE INTO career_meta (key, value) VALUES ('active_embed_model', 'nomic-embed-text:latest')",
            [],
        )
        .unwrap();

        migrate_canonical_embed_labels(&conn).unwrap();

        let model: String = conn
            .query_row(
                "SELECT model FROM embeddings WHERE owner_id = 'blk_1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(model, "nomic-embed-text");

        let active: String = conn
            .query_row(
                "SELECT value FROM career_meta WHERE key = 'active_embed_model'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active, "nomic-embed-text");

        // Idempotent
        migrate_canonical_embed_labels(&conn).unwrap();
        let model2: String = conn
            .query_row(
                "SELECT model FROM embeddings WHERE owner_id = 'blk_1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(model2, "nomic-embed-text");
    }

    #[test]
    fn migrates_legacy_blocks_to_normalized_tables_idempotently() {
        let conn = Connection::open_in_memory().unwrap();
        // Legacy schema without title/org columns or normalized child/tag tables.
        conn.execute_batch(
            r#"
            CREATE TABLE blocks (
                id TEXT PRIMARY KEY,
                kind TEXT,
                json TEXT NOT NULL,
                updated_at INTEGER
            );
            INSERT INTO blocks (id, kind, json, updated_at) VALUES (
                'blk_legacy',
                'experience',
                '{"id":"blk_legacy","kind":"experience","title":"Staff Eng","org":"Acme","dateRange":{"start":"2020-01","end":null},"personas":["ai","management"],"domains":["mlops"],"skills":[],"seniorityLevel":"staff","bullets":[{"id":"b_leg","canonical":"Shipped V2","variants":{},"metrics":[],"evidenceRefs":[],"locked":false}],"facts":[{"id":"f_leg","text":"Cut p99 by 50%","skills":["perf"],"metrics":[],"source":"manual","createdAt":"2020-01-01T00:00:00Z"}],"updatedAt":"2020-01-01T00:00:00Z"}',
                100
            );
            INSERT INTO blocks (id, kind, json, updated_at) VALUES (
                'blk_corrupt',
                'experience',
                'not-valid-json',
                101
            );
            "#,
        )
        .unwrap();

        init_schema(&conn).unwrap();
        // Second call must be a safe idempotent no-op.
        init_schema(&conn).unwrap();

        let (title, org): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT title, org FROM blocks WHERE id = 'blk_legacy'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(title.as_deref(), Some("Staff Eng"));
        assert_eq!(org.as_deref(), Some("Acme"));

        let tag_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM block_tags WHERE block_id = 'blk_legacy'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tag_count, 3);

        let canonical: String = conn
            .query_row(
                "SELECT canonical FROM block_bullets WHERE id = 'b_leg' AND block_id = 'blk_legacy'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(canonical, "Shipped V2");

        let fact_text: String = conn
            .query_row(
                "SELECT text FROM block_facts WHERE id = 'f_leg' AND block_id = 'blk_legacy'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fact_text, "Cut p99 by 50%");
    }
}
