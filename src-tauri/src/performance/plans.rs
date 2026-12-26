//! Compare SQLite plans on identical data. Include the cost of maintaining
//! a covering size index, even when the indexed reads are faster.
use super::{db, fixture, timed};
use rusqlite::Connection;

const SIZES: &str = "SELECT size FROM assets WHERE missing_path IS NULL AND size>0 GROUP BY size HAVING count(*)>1";
const INDEX: &str = "CREATE INDEX live_sizes ON assets(size) WHERE missing_path IS NULL AND size>0";

type Membership = Vec<(String, String)>;

fn queries(c: &Connection, scan: bool, direct: bool) -> (Vec<i64>, Membership, f64, f64) {
    let source = if scan { "NOT INDEXED" } else { "" };
    let sizes = SIZES.replace("assets WHERE", &format!("assets {source} WHERE"));
    let candidates = format!(
        "SELECT a.id, a.size, a.cache_stamp, r.path, a.rel_path FROM assets a {source} JOIN roots r ON r.id=a.root_id
         WHERE a.missing_path IS NULL AND a.hash IS NULL AND a.size IN ({sizes})"
    );
    let filter = if direct {
        "size>0".into()
    } else {
        format!("size IN ({sizes})")
    };
    let groups = format!(
        "SELECT hash,group_concat(id) FROM assets {source} WHERE missing_path IS NULL
         AND hash IS NOT NULL AND {filter} AND hash NOT IN (SELECT hash FROM ignored_dups)
         GROUP BY size,hash HAVING count(*)>1 ORDER BY size*(count(*)-1) DESC,size,hash"
    );
    let (mut ids, read) = timed(|| {
        c.prepare(&candidates)
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<i64>>>()
            .unwrap()
    });
    ids.sort_unstable();
    let (sets, group) = timed(|| {
        c.prepare(&groups)
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
    });
    (ids, sets, read, group)
}

fn populate(c: &Connection, rows: usize) {
    if rows == 380_000 {
        fixture(c, 1000);
    } else {
        // Scatter sizes across the table. Include cached pairs, collisions
        // needing a hash, zero-byte files, and missing records.
        c.execute_batch(&format!(
            "BEGIN;
             INSERT INTO roots VALUES (1,'fixture');
             WITH RECURSIVE files(i) AS (
                SELECT 1 UNION ALL SELECT i+1 FROM files WHERE i<{rows}
             )
             INSERT INTO assets(id,root_id,rel_path,name,ext,kind,size,mtime,hash,missing_path)
             SELECT i,1,i||'.png',i||'.png','png','image',(i*7919)%({rows}/2),1,
               CASE WHEN i%4!=0 THEN printf('%064x',i%({rows}/2)) END,
               CASE WHEN i%11=0 THEN i||'.png' END FROM files;
             COMMIT;"
        ))
        .unwrap();
    }
}

fn check_selected(c: &Connection) {
    let (ids, groups, _, _) = queries(c, false, false);
    let (todo, read) = timed(|| crate::dupes::unhashed(c).unwrap());
    let (found, group) = timed(|| crate::dupes::groups(c).unwrap());
    let mut actual: Vec<_> = todo.into_iter().map(|row| row.0).collect();
    actual.sort_unstable();
    assert_eq!(actual, ids);
    assert_eq!(found.len(), groups.len());
    for (g, (hash, members)) in found.iter().zip(groups) {
        assert_eq!(g.hash, hash);
        assert_eq!(
            g.ids,
            members
                .split(',')
                .map(|s| s.parse::<i64>().unwrap())
                .collect::<Vec<_>>()
        );
    }
    println!("selected candidates_ms={read:.2} groups_ms={group:.2}");
}

#[test]
fn duplicate_membership_and_order_match_previous_queries() {
    let c = db::open_memory();
    populate(&c, 1000);
    check_selected(&c);
    c.execute("INSERT INTO ignored_dups VALUES(printf('%064x',1))", [])
        .unwrap();
    check_selected(&c);
}

#[test]
#[ignore = "compare alternative SQLite plans on generated data"]
fn duplicate_plans() {
    for rows in [10_000, 100_000, 380_000] {
        let temp = tempfile::tempdir().unwrap();
        let mut reference = None;
        for indexed in [false, true] {
            let path = temp.path().join(format!("{indexed}.db"));
            let conn = db::open(&path).unwrap();
            if indexed {
                conn.execute_batch(INDEX).unwrap();
            }
            let (_, write) = timed(|| populate(&conn, rows));
            drop(conn);
            let conn = db::open(&path).unwrap();
            println!(
                "rows={rows} index={indexed} bytes={} insert_ms={write:.1}",
                path.metadata().unwrap().len()
            );
            for (scan, direct) in [(false, false), (true, false), (false, true), (true, true)] {
                let mut times = [Vec::new(), Vec::new()];
                for _ in 0..5 {
                    let (ids, groups, read, group) = queries(&conn, scan, direct);
                    let result = (ids, groups);
                    assert_eq!(reference.get_or_insert_with(|| result.clone()), &result);
                    times[0].push(read);
                    times[1].push(group);
                }
                for values in &mut times {
                    values.sort_by(f64::total_cmp);
                }
                println!(
                    "scan={scan} direct={direct} candidates_ms={:.2} groups_ms={:.2}",
                    times[0][2], times[1][2]
                );
            }
            if !indexed {
                check_selected(&conn);
            }
        }
    }
}
