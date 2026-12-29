import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface DesktopServiceInfo {
  baseUrl: string;
  ownedService: boolean;
  servicePid: number | null;
  launchMode: 'desktop' | 'tray' | 'service';
  portConflict?: string | null;
}

export interface TrayStatePayload {
  running: boolean;
  tooltip: string;
  toggleLabel: string;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function getDesktopServiceInfo(): Promise<DesktopServiceInfo | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<DesktopServiceInfo>('get_service_info');
  } catch {
    return null;
  }
}

export async function syncTrayState(payload: TrayStatePayload): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('update_tray_state', { payload });
  } catch {
    // ignore outside desktop shell
  }
}

export async function syncWindowClosePolicy(minimizeToTray: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('set_minimize_to_tray', { enabled: minimizeToTray });
  } catch {
    // ignore outside desktop shell
  }
}

export async function restartOwnedService(port?: number): Promise<DesktopServiceInfo | null> {
  if (!isTauriRuntime()) return null;
  return await invoke<DesktopServiceInfo>('ensure_service', { port: port ?? null });
}

export async function openAppDirectory(target: 'data' | 'logs'): Promise<void> {
  if (!isTauriRuntime()) throw new Error('仅桌面端支持打开本地目录');
  await invoke('open_app_directory', { target });
}

export async function listenDesktopEvents(handlers: {
  onVisibilityChange?: (visible: boolean) => void;
  onTrayAction?: (action: string) => void;
}): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  const unlisteners: UnlistenFn[] = [];
  if (handlers.onVisibilityChange) {
    const fn = handlers.onVisibilityChange;
    unlisteners.push(await listen<{ visible: boolean }>('window-visibility', e => fn(e.payload.visible)));
  }
  if (handlers.onTrayAction) {
    const fn = handlers.onTrayAction;
    unlisteners.push(await listen<{ action: string }>('tray-action', e => fn(e.payload.action)));
  }
  return () => {
    for (const unlisten of unlisteners) unlisten();
  };
}
