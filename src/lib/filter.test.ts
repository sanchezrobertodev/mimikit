// Run with `node --experimental-strip-types src/lib/filter.test.ts` (part of `make check`).
import assert from "node:assert/strict";
import type { Asset } from "../types";
import { toLab } from "./colors.ts";
import { extensionCountKey, extensionOptions, extensionSource } from "./extensionOptions.ts";
import { defaultStyle, parseSettings, replaceView, searchRule, viewScope } from "./savedViews.ts";
import { activeFilterCount, groupByFolder, groupWord, matchesFilters, matchesQuery, MEANING_TOP, noFilters, nextSmartExpiry, parseQuery, ruleLooks, ruleMembers, rulesWantColors, smartMembers, tagWord, visibleAssets, type Scope } from "./filter.ts";

const now = Date.UTC(2026, 9, 19);
{
  let saved = parseSettings("broken");
  assert.deepEqual(saved, { presets: [], views: [] });
  for (let i = 0; i < 300; i++) saved = replaceView(saved, "folder:" + i, defaultStyle);
  assert.equal(saved.views.length, 256);
  assert.equal(parseSettings(JSON.stringify(saved)).views[0][0], "folder:299");
  assert.equal(replaceView(saved, "folder:299").views.length, 255);
  assert.equal(searchRule({ query: "sea", kinds: ["image"], filters: noFilters }).query, "sea type:image");
  assert.equal(searchRule({ query: "type:text", kinds: ["image"], filters: noFilters }).query, "type:text");
  const library = { libraryId: "1", folders: [] };
  assert.equal(viewScope(library, { rootId: 2, path: "A" }, null, null), null);
  assert.equal(viewScope(library, null, 3, null), "collection:3");
  assert.equal(viewScope(library, null, null, 3), "pack:3");
}
const day = 86_400_000;
const asset = (o: Partial<Asset>): Asset => ({
  id: 1,
  rootId: 1,
  relPath: "a.png",
  path: "/r/a.png",
  name: "a.png",
  ext: "png",
  kind: "image",
  size: 1000,
  mtime: now - day,
  width: 16,
  height: 16,
  favorite: false,
  tags: [],
  suggested: [],
  rating: 0,
  durationMs: null,
  sampleRate: null,
  channels: null,
  bits: null,
  ...o,
});

const sprite = asset({ relPath: "pack/sprites/a.png", favorite: true, tags: ["player"], rating: 5 });
const texture = asset({ id: 2, name: "t.tga", relPath: "tex/t.tga", ext: "tga", width: 2048, height: 1024, size: 8e6, mtime: now - 40 * day, tags: ["env"], suggested: ["stone"], rating: 3 });
const sound = asset({ id: 3, name: "s.ogg", relPath: "audio/s.ogg", ext: "ogg", kind: "audio", width: null, height: null, tags: ["sfx", "ui"], durationMs: 1500 });
const music = asset({ id: 4, name: "m.mp3", relPath: "audio/m.mp3", ext: "mp3", kind: "audio", width: null, height: null, durationMs: 95_000 });
const unread = asset({ id: 5, name: "u.opus", relPath: "audio/u.opus", ext: "opus", kind: "audio", width: null, height: null });
const all = [sprite, texture, sound];

// Filters panel
const f = (o: Partial<typeof noFilters>) => ({ ...noFilters, ...o });
const ids = (o: Partial<typeof noFilters>) => all.filter((a) => matchesFilters(a, f(o), now)).map((a) => a.id);
assert.deepEqual(ids({}), [1, 2, 3]);
assert.deepEqual(ids({ exts: ["tga", "ogg"] }), [2, 3]);
assert.deepEqual(ids({ maxW: 64, maxH: 64 }), [1]);
assert.deepEqual(ids({ square: true }), [1]); // audio has no dimensions, so it's excluded
assert.deepEqual(ids({ minBytes: 5e6 }), [2]);
assert.deepEqual(ids({ days: 7 }), [1, 3]);
assert.deepEqual(ids({ untagged: true }), []);
assert.deepEqual(ids({ suggested: true }), [2]);
assert.deepEqual(ids({ anyTags: ["ui", "env"] }), [2, 3]);
assert.deepEqual(ids({ minRating: 3 }), [1, 2]);
assert.deepEqual(ids({ minRating: 5 }), [1]);
assert.equal(activeFilterCount(f({ minW: 1, maxW: 2, square: true, untagged: true })), 2);
assert.equal(activeFilterCount(f({ minRating: 1 })), 1);
// Audio length: only files with a known length match once a limit is set.
const durIds = (o: Partial<typeof noFilters>) => [...all, music, unread].filter((a) => matchesFilters(a, f(o), now)).map((a) => a.id);
assert.deepEqual(durIds({ maxMs: 2000 }), [3]);
assert.deepEqual(durIds({ minMs: 30_000 }), [4]);
assert.deepEqual(durIds({ minMs: 1500, maxMs: 95_000 }), [3, 4]); // limits are inclusive
assert.deepEqual(durIds({ minMs: 0 }), [3, 4]);
assert.equal(activeFilterCount(f({ minMs: 1000 })), 1);

// Search syntax shared by the search bar and the palette
const q = (s: string) => all.filter((a) => matchesQuery(a, parseQuery(s))).map((a) => a.id);
assert.deepEqual(q("type:audio"), [3]);
assert.deepEqual(q("type:3d"), []); // a type that matches no asset kind present
assert.deepEqual(parseQuery("type:3d").types, ["model"]);
assert.deepEqual(q("in:sprites"), [1]);
assert.deepEqual(q("#pla"), [1]);
assert.deepEqual(q("size:>1mb"), [2]);
assert.deepEqual(q("size:<2kb"), [1, 3]);
assert.deepEqual(q("tex t.tga"), [2]);
assert.deepEqual(q("sfx"), [3]); // an exact tag also matches as plain text
assert.deepEqual(q("rating:3"), [2]);
assert.deepEqual(q("rating:>=3"), [1, 2]);
assert.deepEqual(q("rating:>3"), [1]);
assert.deepEqual(q("rating:<3"), [3]);
assert.deepEqual(q("type：audio"), [3]); // full-width operators, as Japanese and Chinese input methods type them
assert.deepEqual(q("＃pla size：＞1mb"), []);
assert.deepEqual(q("size：＞1mb"), [2]);
assert.deepEqual(q("rating:<=3 type:image"), [2]);
assert.deepEqual(q("rating:0"), [3]); // unrated
assert.deepEqual(q("rating:9"), [1, 2, 3]); // not a rating: ignored, like a bad size:
const notes = { 2: "Needs a 2x version", 3: "Too loud, REDO" };
const qn = (s: string) => all.filter((a) => matchesQuery(a, parseQuery(s), notes)).map((a) => a.id);
assert.deepEqual(qn("note:redo"), [3]);
assert.deepEqual(qn("note:2x note:version"), [2]);
assert.deepEqual(qn("note:missing"), []);
assert.deepEqual(qn("note:"), [1, 2, 3]); // an empty note: is ignored, like in:
assert.deepEqual(q("note:redo"), []); // no notes given
const qa = (s: string) => [...all, music, unread].filter((a) => matchesQuery(a, parseQuery(s))).map((a) => a.id);
assert.deepEqual(qa("dur:<2s"), [3]);
assert.deepEqual(qa("dur:>30s"), [4]);
assert.deepEqual(qa("dur:90"), [4]); // seconds by default, no operator = at least
assert.deepEqual(qa("dur:>1m dur:<2m"), [4]);
assert.deepEqual(qa("dur:<1500ms"), [3]);
assert.deepEqual(qa("dur:>0s type:audio"), [3, 4]); // unknown lengths never match a dur: limit
assert.deepEqual(parseQuery("dur:abc").text, []); // malformed tokens are ignored, as with size:
assert.deepEqual([parseQuery("dur:<2.5s").maxMs, parseQuery("dur:2.5s").minMs], [2500, 2500]);

// Colour: the sprite is mostly red with a dark outline; the texture is blue with a speck of red; the sound has none.
const palettes = new Map([
  [1, toLab([[230, 30, 30, 80], [20, 20, 20, 20]])],
  [2, toLab([[30, 90, 220, 95], [255, 0, 0, 5]])],
]);
const qc = (s: string) => all.filter((a) => matchesQuery(a, parseQuery(s), {}, palettes)).map((a) => a.id);
assert.deepEqual(qc("color:red"), [1]);
assert.deepEqual(qc("color:re"), [1]); // the start of a name
assert.deepEqual(qc("color:blue"), [2]); // 5% red doesn't count as a main colour
assert.deepEqual(qc("color:black color:red"), [1]);
assert.deepEqual(qc("color:#2060e0"), [2]); // close to its blue
assert.deepEqual(qc("color:#00ff00"), []);
assert.deepEqual(qc("color:nope"), []); // not a colour: matches nothing
assert.deepEqual(q("color:red"), []); // colours not loaded
assert.deepEqual(parseQuery("color:grey color:#F80 color:").colors, ["gray", "#ff8800"]);
assert.deepEqual(all.filter((a) => matchesFilters(a, f({ color: "blue" }), now, palettes)).map((a) => a.id), [2]);
assert.equal(activeFilterCount(f({ color: "#ff8800" })), 1);

// Views, sorting, grouping
const scope = (o: Partial<Scope>): Scope => ({ view: "library", kinds: [], folder: null, subfolders: true, query: "", filters: noFilters, collection: null, notes: {}, ...o });
{
  const rows = [
    asset({ id: 1, ext: "blend", relPath: "Art/rock.blend" }),
    asset({ id: 2, ext: "md", relPath: "Art/info.md" }),
    asset({ id: 3, ext: "md", relPath: "Other/info.md" }),
    asset({ id: 4, ext: "md", relPath: "Art/detail.md", size: 12 }),
    asset({ id: 5, ext: "pdf", relPath: "Art/book.pdf" }),
  ];
  const active = scope({ folder: { rootId: 1, path: "Art" }, filters: { ...noFilters, exts: ["md", "blend"], minBytes: 50 } });
  const visible = visibleAssets(rows, active, null);
  assert.deepEqual(visible.map((a) => a.id), [1, 2]);
  const key = extensionCountKey(active.filters, visible);
  assert.equal(key, extensionCountKey({ ...active.filters, exts: [] }, rows));
  assert.equal(key, extensionCountKey({ ...active.filters, exts: ["pdf"] }, []));
  assert.notEqual(key, extensionCountKey({ ...active.filters, minBytes: 0 }, visible));
  assert.notEqual(key, extensionCountKey({ ...active.filters, anyTags: ["maps"] }, visible));
  const recent = { ...active.filters, days: 1 };
  assert.notEqual(extensionCountKey(recent, visible), extensionCountKey(recent, [...visible]));
  const counts = extensionSource(rows, active, visible);
  assert.equal(counts(), counts());
  assert.deepEqual([...counts()], [["blend", 1], ["md", 1], ["pdf", 1]]);
  const pack = extensionSource(rows, { ...active, within: (a) => a.id === 5 }, []);
  assert.deepEqual([...pack()], [["pdf", 1]]);
  assert.deepEqual(extensionOptions(pack(), ["md"], "", false).items, ["md", "pdf"]);
  for (const n of [40, 500]) {
    const formats = new Map(Array.from({ length: n - 2 }, (_, i) => ["ext" + i, n - i] as const));
    formats.set("blend", 2);
    formats.set("md", 1);
    assert.equal(extensionOptions(formats, [], "", false).hidden, n - 6);
    assert.equal(extensionOptions(formats, ["md"], "", false).items.length, 7);
    assert.equal(extensionOptions(formats, ["md"], "", true).items.length, n);
    assert.deepEqual(extensionOptions(formats, ["md"], ".BLEND", false).items, ["md", "blend"]);
    assert.deepEqual(extensionOptions(formats, ["md"], ".xyz", true), { items: ["md"], hidden: 0, empty: true });
  }
}
assert.deepEqual(visibleAssets(all, scope({ view: "favorites" }), { key: "name", desc: false }).map((a) => a.id), [1]);
assert.deepEqual(visibleAssets(all, scope({ folder: { rootId: 1, path: "pack" } }), { key: "name", desc: false }).map((a) => a.id), [1]);
assert.deepEqual(visibleAssets(all, scope({ view: "collections", collection: { id: 1, name: "c", assetIds: [3, 2], rule: null } }), { key: "name", desc: false }).map((a) => a.id), [3, 2]);
// Inside a collection, the type chips, search and Filters panel narrow its members; the library's folder doesn't.
const manual = { id: 1, name: "c", assetIds: [1, 2, 3], rule: null };
const inCol = (o: Partial<Scope>) => visibleAssets(all, scope({ view: "collections", collection: manual, ...o }), null).map((a) => a.id);
assert.deepEqual(inCol({ folder: { rootId: 1, path: "pack" } }), [1, 2, 3]);
assert.deepEqual(visibleAssets(all, scope({ view: "duplicates", folder: { rootId: 1, path: "pack" } }), null).length, 3); // nor Duplicates
assert.deepEqual(inCol({ kinds: ["audio"] }), [3]);
assert.deepEqual(inCol({ query: "type:image" }), [1, 2]);
assert.deepEqual(inCol({ filters: f({ minRating: 5 }) }), [1]);
// Smart collections: members are whatever matches the saved search now; the current search narrows them further.
const smart = (query: string, filters = {}) => ({ id: 2, name: "s", assetIds: [], rule: { query, filters } });
// A relative date includes the exact cutoff. No asset or rule update is needed to age out.
const recent = smart("", { days: 1 });
const ordinary = { ...smart(""), id: 4 };
const saved = [ordinary, recent];
const recentAssets = [sprite, texture, { ...sound, mtime: now }];
const at = (time: number) => smartMembers(saved, recentAssets, {}, null, null, undefined, time);
assert.equal(nextSmartExpiry(saved, at(now)), now + 1);
assert.deepEqual(at(now + 1).get(recent.id)?.map((a) => a.id), [3]);
assert.equal(nextSmartExpiry(saved, at(now + 1)), now + day + 1);
assert.equal(nextSmartExpiry(saved, at(now + day + 1)), null);
assert.equal(nextSmartExpiry([ordinary], at(now)), null);

const members = (c: ReturnType<typeof smart>, o: Partial<Scope> = {}) =>
  visibleAssets(all, scope({ view: "collections", collection: c, ...o }), null).map((a) => a.id);
assert.deepEqual(members(smart("rating:>=3"), { kinds: ["audio"] }), []);
assert.deepEqual(members(smart("rating:>=3"), { query: "type:image" }), [1, 2]);

// Tag groups: `#name:` needs one tag of the group; a word naming no group stays a tag prefix.
const groups = [
  { id: 1, name: "Use", tags: ["player", "env"] },
  { id: 2, name: "Sound FX", tags: ["sfx"] },
  { id: 3, name: "Empty", tags: [] },
];
const qg = (s: string) => all.filter((a) => matchesQuery(a, parseQuery(s, groups))).map((a) => a.id);
assert.deepEqual(qg("#use:"), [1, 2]);
assert.deepEqual(qg("＃USE："), [1, 2], "full-width, any case");
assert.deepEqual(qg("#use: #sound-fx:"), [], "one tag of each group");
assert.deepEqual(qg("#sound-fx: #ui"), [3]);
assert.deepEqual(qg("#empty:"), []);
assert.deepEqual(qg("#ui:"), [], "names no group: the tag prefix ui: matches nothing");
assert.deepEqual(q("#use:"), [], "without groups too");
assert.deepEqual(parseQuery("#use: #pla", groups).tags, ["pla"]);
assert.deepEqual(members(smart("#use:"), { groups }), [1, 2]);
assert.deepEqual(ruleMembers(smart("#use: type:image").rule, all, {}, now, null, null, groups).map((a) => a.id), [1, 2]);
assert.deepEqual([...smartMembers([smart("#sound-fx:")], all, {}, null, null, groups).values()].map((l) => l.map((a) => a.id)), [[3]]);
assert.equal(groupWord(" Sound　FX ＝1 "), "sound-fx-=1", "as db.rs group_word, which keeps it unique");
assert.deepEqual(members(smart("rating:>=3")), [1, 2]);
assert.deepEqual(members(smart(""), { members: [] }), [], "a cached empty collection stays empty");
assert.deepEqual(members(smart(""), { members: [texture, sound], kinds: ["image"] }), [2]);
assert.deepEqual(members(smart("", { minRating: 5 })), [1]);
assert.deepEqual(members(smart("type:image", { exts: ["tga"] })), [2]);
assert.deepEqual(members(smart("note:loud"), { notes }), [3]);
assert.deepEqual(members(smart("", {})), [1, 2, 3]); // missing filter fields mean "any"
assert.deepEqual(ruleMembers(smart("#env").rule, all, {}, now).map((a) => a.id), [2]);
const crate = asset({ name: "crate.obj", relPath: "crate.obj", kind: "model", tags: ["gold coin", "loot", "silver"] });
const renamed = { query: 'type:model #"gold coin" #loot', filters: { anyTags: ["gold", "silver"] } };
assert.deepEqual(ruleMembers(renamed, [crate, { ...crate, tags: ["gold", "coin", "loot"] }], {}, now), [crate]);
assert.deepEqual(parseQuery('＃"Gold Coin" hero').tags, ["gold coin"]);
assert.deepEqual(parseQuery('＃"Gold Coin" hero').text, ["hero"]);
assert.deepEqual(parseQuery('#"gold coin').text, ["coin"]);
for (const name of ['a "coin" \\ #loot', "gold  coin", "use:", "＃coin", '"quoted"', "coin"]) {
  const parsed = parseQuery(tagWord(name), groups);
  assert.deepEqual(parsed.tags, [name]);
  assert.deepEqual(parsed.text, []);
}
// Smart collections can save a colour, as a color: word or the Filters panel's colour.
assert.deepEqual(members(smart("color:red"), { palettes }), [1]);
assert.deepEqual(members(smart("", { color: "blue" }), { palettes }), [2]);
assert.deepEqual(ruleMembers(smart("color:blu").rule, all, {}, now, palettes).map((a) => a.id), [2]);
// Only colour rules make the members depend on the colour data.
assert.equal(rulesWantColors([smart("rating:>=3"), { ...smart(""), rule: null }]), false);
assert.equal(rulesWantColors([smart("color:red")]), true);
assert.equal(rulesWantColors([smart("", { color: "blue" })]), true);
// Pack membership narrows the library without imposing the order of stored IDs.
const packIds = new Set([3, 1, 999]);
const within = (a: Asset) => packIds.has(a.id);
assert.deepEqual(visibleAssets(all, scope({ within }), { key: "name", desc: false }).map((a) => a.id), [1, 3]);
assert.deepEqual(visibleAssets(all, scope({ within, kinds: ["image"] }), null).map((a) => a.id), [1]);

// "Find similar" shows only its results, closest first, whatever the sort.
assert.deepEqual(visibleAssets(all, scope({ similar: [3, 1] }), { key: "name", desc: false }).map((a) => a.id), [3, 1]);
assert.deepEqual(visibleAssets(all, scope({ similar: [3, 1], kinds: ["image"] }), { key: "name", desc: false }).map((a) => a.id), [1]);
// Search by meaning: only scored images, best first whatever the sort, cut to MEANING_SPREAD below the best in the set.
const byName = { key: "name", desc: false } as const;
const seen = (list: { id: number }[]) => list.map((a) => a.id);
assert.deepEqual(seen(visibleAssets(all, scope({ meaning: new Map([[1, 0.12], [2, 0.15]]) }), byName)), [2, 1]);
const apart = new Map([[1, 0.12], [2, 0.2]]);
assert.deepEqual(seen(visibleAssets(all, scope({ meaning: apart }), byName)), [2]);
assert.deepEqual(seen(visibleAssets(all, scope({ meaning: apart }), null)), [2], "the type chips' counts are cut the same way");
// The best is taken after the other filters, so a folder or filter gets its own best matches.
assert.deepEqual(seen(visibleAssets(all, scope({ meaning: apart, folder: { rootId: 1, path: "pack" } }), byName)), [1]);
assert.deepEqual(seen(visibleAssets(all, scope({ meaning: apart, filters: f({ minRating: 4 }) }), byName)), [1]);
assert.deepEqual(seen(visibleAssets(all, scope({ meaning: apart, query: "tex" }), byName)), [2]);
assert.deepEqual(seen(visibleAssets(all, scope({ meaning: apart, kinds: ["audio"] }), byName)), []);
assert.deepEqual(seen(visibleAssets(all, scope({ meaning: new Map() }), byName)), [], "nothing indexed shows nothing");
const many = Array.from({ length: MEANING_TOP + 50 }, (_, i) => asset({ id: 100 + i }));
const close = new Map(many.map((a, i) => [a.id, 0.1 + i * 1e-5]));
const top = visibleAssets(many, scope({ meaning: close }), byName);
assert.equal(top.length, MEANING_TOP);
assert.equal(top[0].id, 100 + MEANING_TOP + 49);
// Find related keeps the closest MEANING_TOP however far below a near-copy they score, narrowed the same way.
const copy = new Map([[1, 0.97], [2, 0.75]]);
assert.deepEqual(seen(visibleAssets(all, scope({ meaning: copy, related: true }), byName)), [1, 2]);
assert.deepEqual(seen(visibleAssets(all, scope({ meaning: copy, related: true, folder: { rootId: 1, path: "pack" } }), byName)), [1]);
const loose = new Map(many.map((a, i) => [a.id, i / many.length]));
assert.equal(visibleAssets(many, scope({ meaning: loose, related: true }), byName).length, MEANING_TOP);

// `looks:` words: the same cut, from the scores the store has for each phrase (hyphens are spaces).
assert.deepEqual(parseQuery("looks:Red-Potion--icon looks: looks:- type:image").looks, ["red potion icon"]);
const looks = new Map([
  ["red potion", new Map([[1, 0.15], [2, 0.08], [3, 0.12]])],
  ["stone", new Map([[1, 0.12], [2, 0.14]])],
]);
const ql = (query: string, o: Partial<Scope> = {}) => seen(visibleAssets(all, scope({ query, looks, ...o }), byName));
assert.deepEqual(ql("looks:red-potion"), [1, 3], "best first, cut 0.05 below the best");
assert.deepEqual(ql("looks:red-potion type:image"), [1], "the other words narrow it first");
assert.deepEqual(ql("looks:red-potion", { filters: f({ exts: ["tga", "ogg"] }) }), [3, 2], "so do the Filters panel, and the best is taken after them");
assert.deepEqual(ql("looks:red-potion tex"), [2], "a folder or name gets its own best match");
assert.deepEqual(ql("looks:red-potion looks:stone"), [1], "every phrase must keep it");
assert.deepEqual(ql("looks:dragon"), [], "a phrase not scored yet, or with search by meaning off, matches nothing");
assert.deepEqual(ql("looks:red-potion", { looks: null }), []);
assert.deepEqual(seen(visibleAssets(all, scope({ query: "looks:red-potion", looks }), null)), [1, 3], "the type chips' counts are cut the same way");
assert.deepEqual(all.filter((a) => matchesQuery(a, parseQuery("looks:stone"), {}, null, looks)).map((a) => a.id), [1, 2], "matchesQuery only needs a score");
// In smart collections: members are the rule's best matches among everything, whatever the view's search narrows.
const potions = smart("looks:red-potion");
assert.deepEqual(ruleMembers(potions.rule, all, {}, now, null, looks).map((a) => a.id), [1, 3]);
assert.deepEqual(members(potions, { looks }), [1, 3], "best first in the collection too");
assert.deepEqual(members(potions, { looks, query: "type:audio" }), [3]);
assert.deepEqual(members(potions), [], "not scored: no members");
assert.deepEqual([...smartMembers([potions, { ...smart("looks:stone type:image"), id: 3 }], all, {}, null, looks).values()].map((l) => l.map((a) => a.id)), [[1, 3], [2, 1]]);
assert.deepEqual(ruleLooks([potions, smart("color:red"), { ...smart(""), rule: null }, smart("looks:a looks:b-c")]), ["red potion", "a", "b c"]);
const sorted = visibleAssets([sound, texture, sprite], scope({}), { key: "size", desc: true });
assert.deepEqual(sorted.map((a) => a.id), [2, 3, 1]); // ties keep input order
assert.deepEqual(groupByFolder(sorted, [{ id: 1, path: "/games/lib" }]).map((g) => [g.label, g.items.length]), [["audio", 1], ["pack/sprites", 1], ["tex", 1]]);
// Each result must match the original stable, locale-aware sort, including
// when a different view, a caller or an edit changed the previous result.
const reference = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
for (const names of [
  ["frame10.png", "frame2.png", "frame1.png", "frame02.png", "frame2.png"],
  ["Tíle2", "tile02", "Tile10", "tile2", "石", "あ", "Ä", "file-3.5", "file-11.2"],
  ["f2", "f" + "9".repeat(300), "f1", "f٣", "f", "f01"],
]) {
  const files = names.map((name, i) => asset({ id: i + 1, name, relPath: name, favorite: i % 2 === 1 }));
  const verify = (desc: boolean, options: Partial<Scope> = {}) => {
    const expected = visibleAssets(files, scope(options), null);
    expected.sort((a, b) => (desc ? -1 : 1) * reference.compare(a.name, b.name));
    const actual = visibleAssets(files, scope(options), { key: "name", desc });
    assert.deepEqual(seen(actual), seen(expected));
    actual.reverse();
  };
  verify(true, { view: "favorites" });
  for (const desc of [true, false, true, false]) {
    verify(desc);
    verify(desc, { view: "favorites" });
    verify(desc, { query: "2" });
  }
  assert.deepEqual(files.map((a) => a.name), names);

  // A metadata refresh may replace every object. Even ties must select
  // current rows in input order, never the previous snapshot's objects.
  const updated = files.map((a, i) => ({ ...a, id: i + 100, favorite: !a.favorite }));
  const ordered = updated.slice().sort((a, b) => reference.compare(a.name, b.name));
  const current = visibleAssets(updated, scope({}), byName);
  current.forEach((a, i) => assert.equal(a, ordered[i]));
  assert.deepEqual(visibleAssets(updated, scope({ view: "favorites" }), byName), ordered.filter((a) => a.favorite));
  updated[0].name = "new-name";
  assert.deepEqual(visibleAssets(updated, scope({}), byName), updated.slice().sort((a, b) => reference.compare(a.name, b.name)));
  verify(false);
  assert.deepEqual(seen(visibleAssets(files, scope({ similar: [3, 1] }), byName)), [3, 1]);
  const visited: number[] = [];
  visibleAssets(files, scope({ within: (a) => { visited.push(a.id); return true; } }), byName);
  assert.deepEqual(visited, seen(files));
  files[0] = { ...files[0], favorite: true, id: 50 };
  verify(false, { view: "favorites" });
  files[1].name = "zzzz";
  verify(false);
  files.reverse();
  verify(true);
  files.pop();
  verify(true);
}
console.log("filter tests passed");
