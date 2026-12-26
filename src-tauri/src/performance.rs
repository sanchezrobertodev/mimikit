//! Generated database only. Never traverse the synthetic roots or use an app profile.
use super::{AssetList, db, dupes, scan};
use rusqlite::Connection;
use serde_json::json;
use std::time::Instant;

mod plans;

pub(crate) fn fixture(conn: &Connection, scale: i64) {
    // The first 10 units share a size. Half form one large group, the
    // other half model distinct cached content. All remaining sizes are unique.
    conn.execute_batch(&format!(
        "BEGIN;
         INSERT INTO roots VALUES (1,'fixture-a'),(2,'fixture-b');
         WITH RECURSIVE files(i) AS (
           SELECT 1 UNION ALL SELECT i+1 FROM files WHERE i < 380*{scale}
         )
         INSERT INTO assets(id,root_id,rel_path,name,ext,kind,size,mtime,hash,missing_path)
         SELECT i, CASE WHEN i <= 215*{scale} THEN 1 ELSE 2 END,
           CASE WHEN i > 243*{scale} THEN '/missing/'||i ELSE 'art/'||i||'.png' END,
           i||'.png','png','image',CASE WHEN i <= 10*{scale} THEN 1 ELSE i END,1,
           CASE WHEN i <= 5*{scale} THEN printf('%064x',0)
                WHEN i <= 10*{scale} THEN printf('%064x',i) END,
           CASE WHEN i > 243*{scale} THEN 'art/'||i||'.png' END
         FROM files;
         INSERT INTO asset_meta(asset_id,rating) VALUES (380*{scale},5);
         COMMIT;"
    ))
    .unwrap();
}

fn timed<T>(work: impl FnOnce() -> T) -> (T, f64) {
    let start = Instant::now();
    let value = work();
    (value, start.elapsed().as_secs_f64() * 1000.0)
}

fn measure(conn: &Connection, scale: i64) -> serde_json::Value {
    let before = conn.total_changes();
    let (rows, snapshot) = timed(|| db::assets(conn, None).unwrap());
    assert_eq!(rows.len(), 243 * scale as usize);
    let list = AssetList { seq: 0, rows };
    let (bytes, encode) = timed(|| serde_json::to_vec(&list).unwrap().len());
    drop(list);
    let (missing, recovery) = timed(|| scan::recovery::list(conn).unwrap());
    assert_eq!(missing.len(), 137 * scale as usize);
    let (missing_bytes, missing_encode) = timed(|| serde_json::to_vec(&missing).unwrap().len());
    drop(missing);
    let (todo, candidates) = timed(|| dupes::unhashed(conn).unwrap());
    assert!(todo.is_empty());
    let (mut groups, grouping) = timed(|| dupes::groups(conn).unwrap());
    assert_eq!(groups.len(), 1);
    groups[0].ids.sort_unstable();
    assert_eq!(groups[0].ids, (1..=5 * scale).collect::<Vec<_>>());
    let writes = conn.total_changes() - before;
    assert_eq!(writes, 0);
    json!({
        "snapshot_ms": snapshot, "encode_ms": encode, "snapshot_bytes": bytes,
        "missing_ms": recovery, "missing_encode_ms": missing_encode, "missing_bytes": missing_bytes,
        "candidates_ms": candidates, "groups_ms": grouping, "to_hash": todo.len(), "writes": writes
    })
}

#[test]
fn fixture_contract() {
    let conn = db::open_memory();
    fixture(&conn, 1);
    let counts: (i64, i64, i64) = conn
        .query_row(
            "SELECT count(*),sum(root_id=2),sum(rating IS NOT NULL)
         FROM assets LEFT JOIN asset_meta ON asset_id=id WHERE missing_path IS NOT NULL",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(counts, (137, 137, 1));
    measure(&conn, 1);
}

#[test]
#[ignore = "380k synthetic records, run explicitly in release mode"]
fn large_library_baseline() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("fixture.db");
    let conn = db::open(&path).unwrap();
    fixture(&conn, 1000);
    drop(conn);
    let conn = db::open(&path).unwrap();
    let mut report = measure(&conn, 1000);
    let db = std::sync::Mutex::new(conn);
    let cache = dupes::Cache::default();
    let (initial, cold) = timed(|| cache.find(&db).unwrap());
    let (again, hit) = timed(|| cache.find(&db).unwrap());
    assert_eq!(initial, again);
    assert_eq!(initial[0].ids.len(), 5000);
    report["first_check_ms"] = json!(cold);
    report["repeat_check_ms"] = json!(hit);
    report["db_bytes"] = json!(path.metadata().unwrap().len());
    println!("MIMIKIT_BENCH {report}");
}
