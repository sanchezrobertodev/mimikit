import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { t } from "../../lib/i18n";
import { Note } from "../Viewers";
import { Button } from "../ui";
import { DocumentView, type DocumentLinks } from "./DocumentView";

type Props = {
  session: string;
  ordinal: number;
  size: number;
  revision: string;
  onChanged: () => void;
  visit: (folder: string, ordinal: number) => void;
};

export default function ArchiveDocument({ session, ordinal, size, revision, onChanged, visit }: Props) {
  const [reader, setReader] = useState<{ text: string; links: DocumentLinks } | null>();
  const [attempt, retry] = useState(0);
  const navigate = useRef(visit);
  navigate.current = visit;

  useEffect(() => {
    let live = true;
    const requests = new Set<string>();
    async function run<T>(work: (id: string) => Promise<T>): Promise<T> {
      if (!live) throw Error("closed");
      const id = crypto.randomUUID();
      requests.add(id);
      try {
        const value = await work(id);
        if (!live) throw Error("closed");
        return value;
      } catch (e) {
        if (live && e === "changed") onChanged();
        throw e;
      } finally {
        requests.delete(id);
      }
    }
    const load = (relative: string | null) => run((id) => api.archiveDocument(session, id, revision, ordinal, relative));
    setReader(undefined);
    void load(null).then((result) => {
      if (!live || result.text === null) return;
      setReader({
        text: result.text,
        links: {
          path: result.path,
          async image(relative) {
            const target = await load(relative);
            return run((id) => api.archivePreview(session, id, target.ordinal, true));
          },
          async open(relative) {
            const target = await load(relative);
            if (live) navigate.current(target.path.slice(0, target.path.lastIndexOf("/") + 1), target.ordinal);
          },
        },
      });
    }, () => live && setReader(null));
    return () => {
      live = false;
      for (const id of requests) void api.archiveCancelPreview(session, id).catch(() => {});
    };
  }, [session, ordinal, revision, onChanged, attempt]);

  if (reader === undefined) return <Note busy>{t("viewers.text.reading")}</Note>;
  if (!reader) return <Note>
    {t("viewers.archive.invalid")}
    <Button size="sm" onClick={() => retry((v) => v + 1)}>{t("viewers.apps.retry")}</Button>
  </Note>;
  const ext = reader.links.path.split(".").at(-1)!.toLowerCase();
  return <DocumentView {...reader} ext={ext} full={false} size={size} truncated={false} />;
}
