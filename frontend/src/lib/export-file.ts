import { soundEngine } from "@/framework/sound-engine";
import { isTauriDesktop, saveExportedFileNative, triggerHaptic } from "@/services/tauriBridge";

/**
 * Unified file export helper (Web Blob download + Tauri v2 native save dialog via plugin-dialog/fs).
 * Preserves binary encodings such as UTF-16LE for MetaTrader 5 `.set` files.
 */
export async function exportFile(
  content: Blob | Uint8Array | ArrayBuffer | string,
  filename: string,
  mimeType = "application/octet-stream",
): Promise<void> {
  const blob =
    content instanceof Blob
      ? content
      : content instanceof Uint8Array
        ? new Blob([new Uint8Array(content)], { type: mimeType })
        : new Blob([content], { type: mimeType });

  if (isTauriDesktop() && typeof window !== "undefined") {
    try {
      const buf = new Uint8Array(await blob.arrayBuffer());
      const res = await saveExportedFileNative(filename, buf);
      if (res.cancelled) {
        return;
      }
      soundEngine.play("snapshotCopy");
      void triggerHaptic("alignment");
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes("cancel")) {
        return;
      }
      // Fallback to standard download inside WebView if native dialog failed
    }
  }

  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    soundEngine.play("snapshotCopy");
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
