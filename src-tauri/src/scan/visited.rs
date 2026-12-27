//! Per-walk membership. Keep a bit per nearby ID and spill very sparse or
//! exceptionally large libraries to a private SQLite temporary file.
use rusqlite::{Connection, Result};
use std::collections::HashMap;

const WORDS: usize = 64;
const PAGES: usize = 8192; // 4 MiB of bits per worker, independent of the largest ID

#[derive(Default)]
pub(super) struct Visited {
    pages: HashMap<i64, Box<[u64; WORDS]>>,
    overflow: Option<Connection>,
}

impl Visited {
    fn position(id: i64) -> (i64, usize, u64) {
        (id >> 12, ((id >> 6) & 63) as usize, 1 << (id & 63))
    }

    pub fn insert(&mut self, id: i64) -> Result<()> {
        let (page, word, bit) = Self::position(id);
        if self.pages.len() < PAGES || self.pages.contains_key(&page) {
            self.pages.entry(page).or_insert_with(|| Box::new([0; WORDS]))[word] |= bit;
            return Ok(());
        }
        if self.overflow.is_none() {
            let conn = Connection::open("")?;
            conn.execute_batch("CREATE TABLE visited(id INTEGER PRIMARY KEY); BEGIN")?;
            self.overflow = Some(conn);
        }
        self.overflow
            .as_ref()
            .unwrap()
            .prepare_cached("INSERT OR IGNORE INTO visited VALUES (?)")?
            .execute([id])?;
        Ok(())
    }

    pub fn contains(&self, id: i64) -> Result<bool> {
        let (page, word, bit) = Self::position(id);
        if let Some(bits) = self.pages.get(&page) {
            Ok(bits[word] & bit != 0)
        } else if let Some(conn) = &self.overflow {
            conn.prepare_cached("SELECT 1 FROM visited WHERE id=?")?.exists([id])
        } else {
            Ok(false)
        }
    }
}

#[test]
fn sparse_ids_never_alias_or_leak_between_walks() {
    let mut v = Visited::default();
    for i in 0..=PAGES {
        v.insert((i as i64) << 12).unwrap();
    }
    for id in [0, 4096, (PAGES as i64) << 12, i64::MAX - 1] {
        v.insert(id).unwrap();
        assert!(v.contains(id).unwrap());
        assert!(!v.contains(id + 1).unwrap());
        assert!(!Visited::default().contains(id).unwrap());
    }
    assert_eq!(v.pages.len(), PAGES);
}
