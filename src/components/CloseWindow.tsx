import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useAppUpdate } from "../appUpdate";
import { t } from "../lib/i18n";
import type { CloseBehavior } from "../lib/prefs";
import { useStore } from "../store";
import { Button, Modal } from "./ui";

export function CloseWindow() {
  const [open, setOpen] = useState(false);
  const [remember, setRemember] = useState(false);
  const busy = useRef(false);

  const apply = useCallback(async (choice: Exclude<CloseBehavior, "ask">, save = false) => {
    if (busy.current) return;
    busy.current = true;
    const { closeBehavior, setCloseBehavior, setError } = useStore.getState();
    try {
      if (save) setCloseBehavior(choice);
      if (choice === "quit") await getCurrentWindow().destroy();
      else await api.hideToTray();
      setOpen(false);
    } catch (err) {
      if (save) setCloseBehavior(closeBehavior);
      setOpen(true);
      setError(err);
    } finally {
      setRemember(false);
      busy.current = false;
    }
  }, []);

  useEffect(() => {
    let active = true;
    // Taskbar minimize, blur and page visibility changes are not tray transitions.
    const visibility = listen<boolean>("tray-hidden", ({ payload }) => {
      if (active) useStore.getState().setTrayHidden(payload);
    });
    const unlisten = getCurrentWindow().onCloseRequested((event) => {
      // The Windows updater may close the running application to replace it.
      if (useAppUpdate.getState().phase === "installing") return;
      event.preventDefault();
      if (!active || busy.current) return;
      const choice = useStore.getState().closeBehavior;
      if (choice === "ask") setOpen(true);
      else void apply(choice);
    });
    const report = (err: unknown) => useStore.getState().setError(err);
    void unlisten.catch(report);
    void visibility.catch(report);
    return () => {
      active = false;
      void unlisten.then((stop) => stop(), report);
      void visibility.then((stop) => stop(), report);
    };
  }, [apply]);

  function cancel() {
    if (busy.current) return;
    setRemember(false);
    setOpen(false);
  }

  if (!open) return null;
  return (
    <Modal
      title={t("settings.closeWindow.title")}
      onClose={cancel}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button data-autofocus onClick={cancel}>{t("sidebar.cancel")}</Button>
          <Button onClick={() => void apply("quit", remember)}>{t("settings.closeWindow.quit")}</Button>
          <Button variant="accent" onClick={() => void apply("tray", remember)}>{t("settings.closeWindow.tray")}</Button>
        </div>
      }
    >
      <p>{t("settings.closeWindow.hint")}</p>
      <label className="mt-4 flex items-center gap-2">
        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
        {t("settings.closeWindow.remember")}
      </label>
    </Modal>
  );
}
