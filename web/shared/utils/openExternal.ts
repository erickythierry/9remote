import type { MouseEvent } from "react";

// In Tauri, target=_blank opens another webview window (looks like the app
// again) — hand external links to the system browser via the opener plugin.
export function openExternal(e: MouseEvent<HTMLAnchorElement>, href?: string) {
  const opener = (window as any).__TAURI__?.opener;
  if (!opener?.openUrl || !href) return; // plain browser: let the <a> do its job
  e.preventDefault();
  opener.openUrl(href).catch(() => {});
}
