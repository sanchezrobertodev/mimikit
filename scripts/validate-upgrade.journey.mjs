export const restoreSteps = [
  "filters", "markdown", "customize", "gallery", "columns", "filmstrip",
  "details", "masonry", "contact", "list", "navigation",
];

// Serialized into the production WebView2 page, like exercise() in validate-upgrade.mjs.
// No app imports or test hooks. The disposable profile is explicitly seeded in English.
export async function journey({ step, source }) {
  const get = (selector, root = document) => root.querySelector(selector);
  const all = (selector, root = document) => [...root.querySelectorAll(selector)];
  const named = (name, root) => all("button", root).find((b) => b.textContent.trim() === name);
  const settle = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  async function until(reason, read) {
    const deadline = performance.now() + 8000;
    do {
      const value = read();
      if (value) return value;
      await new Promise((done) => setTimeout(done, 40));
    } while (performance.now() < deadline);
    throw new Error("Timed out waiting for " + reason);
  }
  function key(target, key, options) {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
  }
  // Use the native setter so the controlled input receives the same change as typed text.
  async function input(field, value) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  }
  const panel = () => get('[role="dialog"][aria-label="Filters"]');
  const zip = () => get('button[title=".zip"]', panel());
  const preset = "Pack archives";
  async function filters() {
    const trigger = await until("filter toolbar", () =>
      all('button[aria-haspopup="dialog"]').find((b) => /^(More filters|Filters)/.test(b.textContent)));
    trigger.click();
    return until("filters dialog", panel);
  }
  async function closeFilters() {
    get('button[aria-label="Close filters"]', panel()).click();
    await until("closed filters", () => !panel());
  }
  async function openSaved() {
    const field = await until("saved views", () => get('input[aria-label="Preset name"]', panel()));
    const details = field.closest("details");
    if (!details.open) get("summary", details).click();
    await until("expanded saved views", () => details.open);
    return field;
  }
  const card = '[data-assets] [role="option"]';
  const pinned = () => get('[role="list"][aria-label="Pinned"] button[aria-haspopup="menu"]');
  async function sidebar() {
    get('button[aria-label^="Expand the sidebar"]')?.click();
    return until("folder search", () => get('input[aria-label="Find a folder"]'));
  }
  async function reveal(name) {
    const field = await sidebar();
    await input(field, name.split("/").at(-1));
    key(field, "Enter");
    return until("revealed " + name, () => get('button[id^="folder-"][title="' + name + '"][aria-current="page"]'));
  }
  const path = "Regions/Art/Set-50";
  const tint = "#3478aa", iconColor = "#f7ca44";
  async function verifyPin() {
    const pin = await until("online pin", pinned);
    const { folders } = await window.__TAURI_INTERNALS__.invoke("folder_state");
    const saved = folders.find((item) => item.path === path);
    if (!saved?.pinned || saved.status !== "online" ||
        saved.tint !== tint || saved.iconColor !== iconColor || saved.icon !== "trees") {
      throw new Error("Pin or custom folder appearance did not persist");
    }
    // The pinned shortcut shows the full Windows path. Saved folder keys remain relative.
    const expected = source + "\\" + path.replaceAll("/", "\\");
    if (pin.title !== expected) {
      throw new Error("Expected pinned path " + expected + ", got " + pin.title);
    }
    return pin;
  }
  const control = (value) => all("select").find((select) =>
    get('option[value="' + value + '"]', select) &&
    get('option[value="grid"],option[value="none"]', select));
  async function choose(value, rows = card) {
    const select = await until("available option " + value, () => control(value));
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    await until(value + " with visible results", () => control(value)?.value === value && get(rows));
  }
  const restored = () => pinned()?.getAttribute("aria-current") === "page" &&
    control("grid")?.value === "list" && control("folder")?.value === "kind" && get(card);

  if (step === "filters") {
    const dialog = await filters();
    const options = () => all('button[aria-pressed][title^="."]', dialog);
    const search = get('input[type="search"]', dialog);
    const toggle = () => get("button[aria-expanded]", search.closest("fieldset"));
    await until("six common extensions", () => options().length === 6 && toggle());
    toggle().click();
    await until("expanded extensions", () => options().length > 6);
    await input(search, "zip");
    await until("one matching ZIP", () => options().length === 1 && /\b1\b/.test(zip()?.getAttribute("aria-label")));
    zip().click();
    await input(search, "");
    toggle().click();
    await until("selected ZIP stays visible", () => toggle()?.getAttribute("aria-expanded") === "false" &&
      zip()?.getAttribute("aria-pressed") === "true");
    const field = await openSaved();
    await input(field, preset);
    field.form.requestSubmit();
    const apply = await until("saved filter preset", () => named(preset, dialog));
    zip().click();
    await until("cleared ZIP", () => zip()?.getAttribute("aria-pressed") !== "true");
    apply.click();
    await until("preset reapplied", () => zip()?.getAttribute("aria-pressed") === "true");
    get("details summary", dialog).click();
  } else if (step === "markdown") {
    await closeFilters();
    const tile = await until("only tiles.zip in results", () => all(card).length === 1 &&
      get(card + '[aria-label^="tiles.zip"]'));
    tile.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    const readme = await until("ZIP contents", () => get('[role="dialog"] button[title="README.md"]'));
    readme.click();
    await until("rendered ZIP Markdown", () => get('[role="dialog"] aside h1')?.textContent === "Harbor tiles" &&
      get('[role="dialog"] aside li strong')?.textContent === "Tile size");
  } else if (step === "customize") {
    get('[role="dialog"] button[aria-label="Close"]').click();
    await until("closed ZIP", () => !get('[role="dialog"]'));
    await filters();
    zip().click();
    await closeFilters();
    async function action(row, name) {
      row.focus();
      key(row, "F10", { shiftKey: true });
      const item = await until("menu action " + name, () => get('[role="menu"]') && named(name, get('[role="menu"]')));
      item.click();
    }
    async function customize(row) {
      await action(row, "Customize…");
      const forest = await until("icon picker", () => get('[role="dialog"] button[aria-label="Forest"]'));
      forest.click();
      await settle();
      const colors = all('[role="dialog"] input[type="color"]');
      await input(colors[0], tint);
      await input(colors[1], iconColor);
    }
    // Compare the regular row with its sticky counterpart even after virtualization removes it.
    const parent = await reveal("Regions/Art");
    await customize(parent);
    named("Save", get('[role="dialog"]')).click();
    await until("custom parent", () => !get('[role="dialog"]') && get("svg", parent)?.style.color);
    const background = parent.closest('[role="listitem"]').style.backgroundColor;
    const icon = get("svg", parent);
    const row = await reveal(path);
    const list = row.closest('[role="list"]');
    list.scrollTop = row.closest("[data-folder-index]").offsetTop;
    const sticky = await until("sticky Art folder", () =>
      list.previousElementSibling?.querySelector('button[title="Regions/Art"]'));
    const symbol = all("svg", sticky).find((svg) => svg.innerHTML === icon.innerHTML);
    if (!background || sticky.style.backgroundColor !== background || symbol?.style.color !== icon.style.color) {
      throw new Error("Sticky folder lost its row highlight, icon or icon color");
    }
    await action(row, "Pin to top");
    await until("pinned folder", pinned);
    await customize(row);
  } else if (step === "gallery") {
    named("Save", get('[role="dialog"]')).click();
    await until("saved customization", () => !get('[role="dialog"]'));
    await verifyPin();
    // The parent contains 21 subfolders. Exercise folder navigation before the leaf layouts.
    await reveal("Regions/Art");
    await choose("gallery", 'button[data-folder-index][title^="Regions/Art/Set-"]');
  } else if (step === "columns") {
    await choose("columns", 'button[data-column][title^="Regions/Art/Set-"]');
  } else if (step === "filmstrip") {
    pinned().click();
    await until("pin opened nested folder", () => pinned()?.getAttribute("aria-current") === "page");
    await choose("filmstrip");
  } else if (["details", "masonry", "contact"].includes(step)) {
    await choose(step);
  } else if (step === "list") {
    await choose("list");
    await choose("kind");
    await filters();
    await openSaved();
    named("Save this view", panel()).click();
    await until("saved folder view", () => get('details [role="status"]', panel())?.textContent === "View saved");
    await closeFilters();
  } else if (step === "navigation") {
    await reveal("Harbor");
    await choose("grid");
    await choose("none");
    key(document.body, "ArrowLeft", { altKey: true });
    await until("Back restoring folder and layout", restored);
    key(document.body, "ArrowRight", { altKey: true });
    await until("Forward restoring Harbor", () => get('button[title="Harbor"][aria-current="page"]') &&
      control("grid")?.value === "grid" && control("folder")?.value === "none");
    const recent = await until("recent locations", () => get('button[aria-label="Recently visited"]'));
    recent.click();
    await until("recent folder history", () => get('[role="menu"]')?.textContent.includes("Set-50"));
    await new Promise((done) => setTimeout(done, 1000)); // Let WebView2 flush the disposable profile.
  } else if (step === "revisit") {
    await sidebar();
    const pin = await verifyPin();
    await choose("grid");
    await choose("none");
    pin.click();
    await until("remembered layout on restart", restored);
    await filters();
    await openSaved();
    await until("persisted filter preset", () => named(preset, panel()));
  } else {
    throw new Error("Unknown desktop check " + step);
  }
  await settle();
}
