import { Backend } from "./types.js";
import type { BackendSyncStatus, WebTorrentSyncStatus } from "./types.js";
import type { DocumentContainer } from "./document-container.js";
import { P2PTSyncProvider, generateSyncKey } from "./p2pt-sync.js";

export { generateSyncKey };

export function getWebRTCRetryDelay(
  retryCount: number,
  baseDelay = 1000,
  maxDelay = 480000,
): number {
  const exponentialDelay = baseDelay * Math.pow(2, Math.max(0, retryCount - 1));
  const cappedDelay = Math.min(maxDelay, exponentialDelay);
  const jitter = Math.random() * 0.1 * cappedDelay;
  return cappedDelay + jitter;
}

interface ContainerWebTorrentState {
  provider: P2PTSyncProvider | null;
  retryCount: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  connecting: Promise<void> | null;
}

export class WebTorrentBackend extends Backend {
  readonly id = "webtorrent";
  private states = new Map<string, ContainerWebTorrentState>();

  private stateFor(documentId: string): ContainerWebTorrentState {
    let state = this.states.get(documentId);
    if (!state) {
      state = {
        provider: null,
        retryCount: 0,
        retryTimer: null,
        connecting: null,
      };
      this.states.set(documentId, state);
    }
    return state;
  }

  private discoveryServers(): string[] {
    // Only ever use discovery servers the user configured themselves.
    // There are intentionally no bundled/default tracker URLs.
    const configured =
      this.assertApp().getGlobalAccountSettings().discoveryServers;
    return Array.isArray(configured) ? configured : [];
  }

  async onDocumentReady(container: DocumentContainer): Promise<void> {
    if (container.syncKeys.length > 0) {
      await this.connect(container);
    }
  }

  async onDocumentReplaced(container: DocumentContainer): Promise<void> {
    const hadProvider = this.stateFor(container.id).provider !== null;
    const hadKeys = container.syncKeys.length > 0;
    this.disconnectProvider(container.id);
    if (hadProvider || hadKeys) {
      await this.connect(container);
    }
  }

  async onDocumentClosed(container: DocumentContainer): Promise<void> {
    this.disconnectProvider(container.id);
    this.states.delete(container.id);
  }

  async onDocumentDeleted(documentId: string): Promise<void> {
    this.disconnectProvider(documentId);
    this.states.delete(documentId);
  }

  async onSyncConfigChanged(container: DocumentContainer): Promise<void> {
    this.disconnectProvider(container.id);
    if (container.syncKeys.length > 0) {
      await this.connect(container);
    }
  }

  override onGlobalSettingsChanged(): void {
    for (const [documentId, state] of this.states) {
      if (state.provider) {
        const container = this.assertApp().getOpenedDocument(documentId);
        if (container) {
          void this.onSyncConfigChanged(container).catch((error) => {
            console.error(
              "[barrel-yjs-backend] Reconnect after discovery server change failed:",
              error,
            );
          });
        }
      }
    }
  }

  async connect(container: DocumentContainer): Promise<void> {
    const state = this.stateFor(container.id);
    if (state.provider) return;
    if (state.connecting) return state.connecting;
    if (!container.syncKeys.length) return;
    if (!this.discoveryServers().length) {
      // No user-supplied discovery servers: peer discovery is disabled
      // rather than falling back to any bundled tracker.
      return;
    }
    state.connecting = (async () => {
      try {
        const provider = new P2PTSyncProvider(
          container.doc,
          [...container.syncKeys],
          this.discoveryServers(),
          container.awareness,
        );
        provider.onStatusChange = () => {
          state.retryCount = 0;
        };
        await provider.start();
        state.provider = provider;
        state.retryCount = 0;
        this.clearRetryTimer(state);
        console.log(
          `[barrel-yjs-backend] WebTorrent sync enabled for ${container.id} with ${container.syncKeys.length} sync key(s)`,
        );
      } catch (error) {
        console.error(
          `[barrel-yjs-backend] Failed to enable WebTorrent sync for ${container.id}:`,
          error,
        );
        this.scheduleRetry(container, state);
        throw error;
      } finally {
        state.connecting = null;
      }
    })();
    return state.connecting;
  }

  disconnect(container: DocumentContainer): void {
    this.disconnectProvider(container.id);
  }

  async syncNow(container: DocumentContainer): Promise<void> {
    const state = this.states.get(container.id);
    if (state?.provider) {
      await state.provider.syncNow();
    } else if (container.syncKeys.length > 0) {
      await this.connect(container);
    }
  }

  getWebTorrentStatus(
    container: DocumentContainer,
  ): WebTorrentSyncStatus {
    const state = this.states.get(container.id);
    if (!state?.provider) {
      return {
        connected: false,
        peers: 0,
        syncKeys: [...container.syncKeys],
        retryCount: state?.retryCount ?? 0,
      };
    }
    const status = state.provider.getStatus();
    return {
      connected: status.connected,
      peers: status.peers,
      syncKeys: status.syncKeys,
      retryCount: state.retryCount,
    };
  }

  override getStatus(container: DocumentContainer): BackendSyncStatus | null {
    const status = this.getWebTorrentStatus(container);
    if (!status.connected && !this.discoveryServers().length) {
      return {
        status: "disconnected",
        detail: "No discovery servers configured",
      };
    }
    return {
      status: status.connected ? "connected" : "disconnected",
      detail: `${status.peers} peer(s)`,
    };
  }

  override getGlobalSettingsElement(): HTMLElement | null {
    return document.createElement("barrel-webtorrent-global-settings");
  }

  override getDocumentSettingsElement(
    container: DocumentContainer,
  ): HTMLElement | null {
    const element = document.createElement(
      "barrel-webtorrent-document-settings",
    ) as HTMLElement & { container?: DocumentContainer };
    element.container = container;
    return element;
  }

  private disconnectProvider(documentId: string): void {
    const state = this.states.get(documentId);
    if (!state) return;
    this.clearRetryTimer(state);
    if (state.provider) {
      try {
        state.provider.destroy();
      } catch (error) {
        console.error(
          "[barrel-yjs-backend] Error destroying WebTorrent provider:",
          error,
        );
      }
      state.provider = null;
    }
  }

  private clearRetryTimer(state: ContainerWebTorrentState): void {
    if (state.retryTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
  }

  private scheduleRetry(
    container: DocumentContainer,
    state: ContainerWebTorrentState,
  ): void {
    this.clearRetryTimer(state);
    const delay = getWebRTCRetryDelay(state.retryCount);
    state.retryCount += 1;
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      void this.connect(container).catch(() => {
        // connect() already scheduled the next retry.
      });
    }, delay);
  }
}
