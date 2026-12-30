//! HTML cards are handed to the UI by value. They can be evicted while visible,
//! without invalidating a drag icon or an asset URL held by another view.
use super::*;
use std::io::Read;

const MAX_CARD: u64 = 256 * 1024;
const MAX_CARDS: usize = 512;
const MAX_TOTAL: u64 = 32 * MIB;

impl Storage {
    pub(super) fn card_inventory(&self) -> Result<Vec<Entry>, String> {
        let dir = self.base.join("thumbs/html");
        if !dir.try_exists().map_err(err)? {
            return Ok(Vec::new());
        }
        directory(&dir)?;
        let mut entries = Vec::new();
        for item in fs::read_dir(dir).map_err(err)? {
            let path = item.map_err(err)?.path();
            if let Some(e) = Entry::read(&path, true) {
                entries.push(e);
            }
        }
        Ok(entries)
    }

    pub(crate) fn read_card(&self, out: &Path) -> Option<Vec<u8>> {
        let meta = regular(out)?;
        if meta.len() > MAX_CARD {
            return None;
        }
        directory(out.parent()?).ok()?;
        let mut bytes = Vec::new();
        File::open(out).ok()?.take(MAX_CARD + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 > MAX_CARD || !card_dimensions(&bytes) {
            return None;
        }
        Some(bytes)
    }

    pub(crate) fn save_card(&self, out: &Path, png: &[u8]) -> Result<(), String> {
        self.write_card(out, png, MAX_CARDS, MAX_TOTAL)
    }

    fn write_card(&self, out: &Path, png: &[u8], count: usize, limit: u64) -> Result<(), String> {
        if png.len() as u64 > MAX_CARD || !card_dimensions(png) {
            return Err("Invalid HTML thumbnail".into());
        }
        let mut cards = self.cards.lock().unwrap();
        self.location.validate(&self.base)?;
        let dir = self.base.join("thumbs/html");
        if out.parent() != Some(&dir) {
            return Err(UNSAFE.into());
        }
        if !dir.try_exists().map_err(err)? {
            fs::create_dir(&dir).map_err(err)?;
            *cards = None;
        }
        directory(&dir)?;
        // Only inventory the small card directory, once, on the first write.
        // Unknown or replaced files never inherit ownership from a matching name.
        if cards.is_none() {
            let entries = self.card_inventory()?;
            let mut index = HashMap::new();
            if !entries.is_empty() {
                let records = history(&self.journal);
                for mut e in entries {
                    if !records.contains_key(&e.token) {
                        e.token.clear();
                    }
                    index.insert(e.path.clone(), e);
                }
            }
            *cards = Some(index);
        }
        let index = cards.as_mut().unwrap();
        if out.try_exists().map_err(err)? && !index.get(out).is_some_and(Entry::unchanged) {
            return Err(CHANGED.into());
        }
        let mut total = index.values().filter(|e| e.path != out).map(|e| e.size).sum::<u64>() + png.len() as u64;
        while total > limit || (index.len() >= count && !index.contains_key(out)) {
            let oldest = index
                .values()
                .filter(|e| e.path != out && !e.token.is_empty())
                .min_by_key(|e| e.used)
                .ok_or(LOW_SPACE)?;
            if oldest.unchanged() {
                fs::remove_file(&oldest.path).map_err(err)?;
            }
            total -= oldest.size;
            index.remove(&oldest.path.clone());
        }
        thumbs::save_png(png, out)?;
        let entry = Entry::read(out, true).ok_or(CHANGED)?;
        self.record(&entry);
        index.insert(out.to_owned(), entry);
        Ok(())
    }
}

// Check before handing even a small compressed image to the decoder.
fn card_dimensions(png: &[u8]) -> bool {
    const SIZE: [u8; 4] = 320u32.to_be_bytes();
    png.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
        && png.get(16..20) == Some(&SIZE)
        && png.get(20..24) == Some(&SIZE)
}

#[cfg(test)]
mod tests {
    use super::super::tests::Fixture;
    use super::*;

    #[test]
    fn card_budget_survives_restart_and_respects_replacements_and_clear() {
        let f = Fixture::new();
        let src = f.source.join("sample.png");
        image::RgbaImage::new(320, 320).save(&src).unwrap();
        let bytes = thumbs::with_manifest(fs::read(src).unwrap(), b"[]").unwrap();
        let file = |n| f.base.join("thumbs/html").join(format!("{n:032x}.png"));
        let s = f.storage();
        assert!(s.save_card(&file(0), b"not png").is_err());
        assert!(s.save_card(&file(0), &vec![0; MAX_CARD as usize + 1]).is_err());
        s.save_card(&file(1), &bytes).unwrap();
        drop(s);
        let s = f.storage();
        assert_eq!(s.read_card(&file(1)).unwrap(), bytes);
        s.write_card(&file(2), &bytes, 1, MAX_TOTAL).unwrap();
        assert!(!file(1).exists());
        s.write_card(&file(3), &bytes, 2, bytes.len() as u64).unwrap();
        assert!(!file(2).exists());
        fs::write(file(3), "replaced").unwrap();
        assert!(s.save_card(&file(3), &bytes).is_err());
        s.write_card(&file(4), &bytes, 1, MAX_TOTAL).unwrap();
        assert_eq!(fs::read(file(3)).unwrap(), b"replaced");
        let entries = s.inventory().unwrap();
        let records = history(&s.journal);
        let keys = catalog(&f.db, &entries, &records).unwrap();
        let cleanup = plan(Mode::Clear, 0, entries, &keys, &records, &HashSet::new());
        assert_eq!(cleanup.files.len(), 1);
        let mut generation = 0;
        assert_eq!(
            remove_batch(&s, &cleanup.files, Mode::Clear, &mut generation),
            bytes.len() as u64
        );
        assert_eq!(generation, 1);
        assert!(!file(4).exists());
        assert!(file(3).exists());
    }
}
