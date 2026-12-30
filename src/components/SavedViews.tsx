import { Bookmark, Pencil, RefreshCw, Trash2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useStore } from "../store";
import { t } from "../lib/i18n";
import { defaultStyle, parseSettings, replaceView, savedName, settingsKey, viewScope, viewStyle, type Preset } from "../lib/savedViews";

type Store = ReturnType<typeof useStore.getState>;
function scope(s: Store) {
  const library = s.folderState;
  const folder = s.view === "library" || s.view === "favorites" ? s.folder : null;
  const pack = s.shown?.packId ?? null;
  const collection = s.view === "collections" ? s.colSel : null;
  return {
    key: library ? settingsKey(library.libraryId) : null,
    location: library ? viewScope(library, folder, collection, pack) : null,
    folder,
  };
}

function read(key: string | null) {
  try { return parseSettings(key ? localStorage.getItem(key) : null); }
  catch { return parseSettings(null); }
}

export function useSavedView() {
  const s = useStore();
  const { key, location } = scope(s);
  const replay = "navigationReplay" in s ? s.navigationReplay : 0;
  const previous = useRef(replay);
  useLayoutEffect(() => {
    const restoring = previous.current !== replay;
    previous.current = replay;
    if (restoring || !location || !key) return;
    const saved = read(key).views.find(([id]) => id === location);
    if (saved) useStore.setState(saved[1]);
  }, [key, location, replay]);
}

export function SavedViews() {
  const s = useStore();
  const { key, location, folder } = scope(s);
  if (!key) return null;
  return <Controls key={key} library={key} location={location} folder={folder} />;
}

const action = "min-h-7 rounded-md border border-line-strong px-2 text-xs text-fg-2 hover:bg-fg/5 disabled:opacity-50";
function Controls({ library, location, folder }: { library: string; location: string | null; folder: Store["folder"] }) {
  const [data, update] = useState(() => read(library));
  const [name, setName] = useState("");
  const [editing, edit] = useState<string | null>(null);
  const [message, notify] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const write = (next: typeof data) => {
    try {
      localStorage.setItem(library, JSON.stringify(next));
      update(next);
      notify(t("filterPanel.savedHere"));
      return true;
    } catch {
      notify(t("filterPanel.storage"));
      return false;
    }
  };
  const current = (name: string): Preset => {
    const { kinds, filters, query } = useStore.getState();
    return { name, kinds, filters, query };
  };
  const submit = () => {
    const label = savedName(name);
    if (!label) return;
    if (data.presets.some((p) => p.name !== editing && p.name.toLowerCase() === label.toLowerCase())) {
      notify(t("filterPanel.duplicate"));
      return;
    }
    const presets = editing ? data.presets.map((p) => p.name === editing ? { ...p, name: label } : p) : [...data.presets, current(label)];
    if (write({ ...data, presets })) { edit(null); setName(""); }
  };
  const save = async () => {
    const st = useStore.getState();
    const id = location ?? (folder && "folder:" + (await st.rememberFolder(folder)).id);
    if (id && scope(useStore.getState()).key === library) write(replaceView(read(library), id, viewStyle(st)));
  };
  return (
    <details className="border-b border-line px-4 py-2 text-xs">
      <summary className="cursor-pointer py-1 font-semibold text-fg-2">{t("filterPanel.saved")} ({data.presets.length})</summary>
      <form className="my-2 flex flex-wrap gap-1.5" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <input ref={field} value={name} maxLength={72} className="h-8 min-w-24 flex-1 rounded-md border border-line-strong bg-bg px-2"
          aria-label={t("filterPanel.presetName")} placeholder={t("filterPanel.presetName")} onChange={(e) => setName(e.target.value)} />
        <button className={action} disabled={!savedName(name)}>{editing ? t("filterPanel.rename") : t("filterPanel.create")}</button>
        {editing && <button type="button" className={action} onClick={() => { setName(""); edit(null); }}>{t("filterPanel.close")}</button>}
      </form>
      <div className="max-h-40 overflow-auto">
        {data.presets.map((p) => (
          <div key={p.name} className="flex items-center gap-1 py-0.5">
            <button type="button" className="flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left hover:bg-fg/5"
              onClick={() => { useStore.setState({ kinds: p.kinds, query: p.query, filters: p.filters }); notify(""); }}>
              <Bookmark aria-hidden className="size-3.5 shrink-0" /><span className="truncate">{p.name}</span>
            </button>
            <button type="button" className={action} title={t("filterPanel.rename")} aria-label={t("filterPanel.rename") + " " + p.name}
              onClick={() => { edit(p.name); setName(p.name); field.current?.select(); }}><Pencil className="size-3.5" /></button>
            <button type="button" className={action} title={t("filterPanel.update")} aria-label={t("filterPanel.update") + " " + p.name}
              onClick={() => write({ ...data, presets: data.presets.map((item) => item === p ? current(p.name) : item) })}><RefreshCw className="size-3.5" /></button>
            <button type="button" className={action} title={t("filterPanel.remove")} aria-label={t("filterPanel.remove") + " " + p.name}
              onClick={() => {
                if (!write({ ...data, presets: data.presets.filter((item) => item !== p) })) return;
                if (editing === p.name) { edit(null); setName(""); }
                field.current?.focus();
              }}><Trash2 className="size-3.5" /></button>
          </div>
        ))}
      </div>
      {(location || folder) && <>
        <p className="my-2 text-muted">{t("filterPanel.viewHint")}</p>
        <div className="flex flex-wrap gap-2">
          <button className={action} type="button" onClick={() => save().catch(useStore.getState().setError)}>{t("filterPanel.remember")}</button>
          <button className={action} type="button" onClick={() => {
            if (!location || write(replaceView(data, location))) useStore.setState(defaultStyle);
          }}>{t("filterPanel.resetView")}</button>
        </div>
      </>}
      <span role="status" className="mt-1 block text-muted">{message}</span>
    </details>
  );
}
