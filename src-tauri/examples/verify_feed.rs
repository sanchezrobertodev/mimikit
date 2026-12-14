//! Offline verification of staged or downloaded Mimikit updater packages.
//! Usage: cargo run --example verify_feed -- <directory> <version> [--windows-only]
use base64::{Engine, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};
use serde::Deserialize;
use std::{collections::BTreeMap, env, error::Error, fs, path::PathBuf};

#[derive(Deserialize, PartialEq)]
struct Entry {
    url: String,
    signature: String,
}

#[derive(Deserialize)]
struct Feed {
    version: String,
    platforms: BTreeMap<String, Entry>,
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut args = env::args().skip(1);
    let dir = PathBuf::from(args.next().ok_or("missing directory")?);
    let version = args.next().ok_or("missing expected version")?;
    let windows_only = match args.next().as_deref() {
        None => false,
        Some("--windows-only") => true,
        _ => return Err("unexpected option".into()),
    };
    if args.next().is_some() || version.is_empty() || !version.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return Err("expected a numeric release version".into());
    }
    let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))?;
    let key = config["plugins"]["updater"]["pubkey"]
        .as_str()
        .ok_or("missing updater key")?;
    let key = PublicKey::decode(&String::from_utf8(STANDARD.decode(key)?)?)?;
    let mut feed: Feed = serde_json::from_slice(&fs::read(dir.join("latest.json"))?)?;
    if feed.version != version {
        return Err(format!("feed version {} differs from {version}", feed.version).into());
    }

    let mut packages = vec![("x64-setup.exe", "windows-x86_64-nsis", Some("windows-x86_64"))];
    if !windows_only {
        packages.extend([
            ("universal.app.tar.gz", "darwin-aarch64", Some("darwin-x86_64")),
            ("amd64.AppImage", "linux-x86_64", None),
        ]);
    }
    for (suffix, target, alias) in packages {
        let entry = feed
            .platforms
            .remove(target)
            .ok_or_else(|| format!("missing {target}"))?;
        if let Some(alias) = alias
            && feed.platforms.remove(alias).as_ref() != Some(&entry)
        {
            return Err(format!("missing or inconsistent {alias}").into());
        }
        let name = format!("Mimikit_{version}_{suffix}");
        let url = format!("https://github.com/sanchezrobertodev/mimikit/releases/download/v{version}/{name}");
        if entry.url != url {
            return Err(format!("unexpected URL for {target}").into());
        }
        let sig = Signature::decode(&String::from_utf8(STANDARD.decode(entry.signature)?)?)?;
        let bytes = fs::read(dir.join(&name))?;
        key.verify(&bytes, &sig, false)?;
        let mut versions = sig
            .trusted_comment()
            .split('\t')
            .filter_map(|s| s.strip_prefix("version:"));
        if versions.next() != Some(&version) || versions.next().is_some() {
            return Err(format!("unexpected signed version for {target}").into());
        }
        println!("Verified {name} ({} bytes)", bytes.len());
    }
    if !feed.platforms.is_empty() {
        return Err("unexpected additional platforms".into());
    }
    Ok(())
}
