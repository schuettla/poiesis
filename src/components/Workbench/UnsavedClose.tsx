import { useCallback } from "react";
import { itemKey, useAppStore } from "../../lib/store";
import ConfirmDialog from "../Confirm/ConfirmDialog";

/** `EDT-1`: asked before a tab with unsaved changes closes. At the app's root,
 * since a tab can be closed from the strip while another pane is showing. */
export default function UnsavedClose() {
  const tab = useAppStore((s) => s.itemTabs.find((t) => itemKey(t) === s.closingDirty));
  const keep = useCallback(() => useAppStore.setState({ closingDirty: null }), []);
  if (tab?.kind !== "file") return null;

  return (
    <ConfirmDialog
      title={`Close ${tab.id.split(/[\\/]/).pop()}?`}
      body="It has changes you have not saved. Closing it loses them."
      confirmLabel="Discard changes"
      cancelLabel="Keep open"
      onCancel={keep}
      onConfirm={() => {
        keep();
        const { setUnsaved, closeItem } = useAppStore.getState();
        setUnsaved(tab.id, false);
        closeItem(itemKey(tab));
      }}
    />
  );
}
