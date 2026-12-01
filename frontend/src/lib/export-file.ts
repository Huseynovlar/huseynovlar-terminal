import { isTauriDesktop } from "@/services/tauriBridge";

/**
 * Unified file export helper (Web Blob download + Tauri v2 native save fallback).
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
    const tauri = (window as unknown as { __TAURI__?: { core?: { invoke?: (cmd: string, args: Record<string, unknown>) => Promise<unknown> } } }).__TAURI__;
    if (tauri?.core?.invoke) {
      try {
        const buf = new Uint8Array(await blob.arrayBuffer());
        await tauri.core.invoke("save_exported_file", {
          filename,
          bytes: Array.from(buf),
        });
        return;
      } catch {
        // Fallback to standard browser download inside WebView
      }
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
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
