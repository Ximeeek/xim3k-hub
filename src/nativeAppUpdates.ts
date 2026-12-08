import { Channel, invoke, Resource } from "@tauri-apps/api/core";
import type { AppUpdatePackage, UpdateDownloadEvent } from "./appUpdateController";

interface UpdateMetadata { rid: number; version: string; cached: boolean }

/** Payloads live in the native verified cache, never in a WebView resource. */
class NativeAppUpdate extends Resource implements AppUpdatePackage {
  readonly version: string;
  readonly cached: boolean;
  constructor(metadata: UpdateMetadata) {
    super(metadata.rid);
    this.version = metadata.version;
    this.cached = metadata.cached;
  }
  async download(onEvent: (event: UpdateDownloadEvent) => void): Promise<void> {
    const channel = new Channel<UpdateDownloadEvent>();
    channel.onmessage = onEvent;
    await invoke("download_app_update", { rid: this.rid, onEvent: channel });
  }
  async install(): Promise<void> {
    await invoke("install_app_update", { rid: this.rid });
  }
}

async function candidate(command: string): Promise<AppUpdatePackage | null> {
  const metadata = await invoke<UpdateMetadata | null>(command);
  return metadata ? new NativeAppUpdate(metadata) : null;
}
export const restoreAppUpdate = () => candidate("restore_app_update");
export const checkAppUpdate = () => candidate("check_app_update");
