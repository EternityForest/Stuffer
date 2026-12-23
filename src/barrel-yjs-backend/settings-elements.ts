import { LitElement, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { BarrelBackendApp } from "./barrel-app.js";
import type { DocumentContainer } from "./document-container.js";
import type { AccountInfo, SyncStatus } from "./types.js";
import { generateSyncKey } from "./webtorrent-backend.js";
import type { GoogleDriveFileStorageProvider } from "./google-drive-provider.js";
import type { DropboxFileStorageProvider } from "./dropbox-provider.js";
import type {
  RemoteStorageFileStorageProvider,
  RemoteStorageRemoteInfo,
} from "./remotestorage-provider.js";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

@customElement("barrel-webtorrent-global-settings")
export class BarrelWebTorrentGlobalSettings extends LitElement {
  override createRenderRoot() {
    return this;
  }

  @property() declare app: BarrelBackendApp | null;

  @state() declare servers: string[];
  @state() declare newServer: string;
  @state() declare error: string | null;
  @state() declare saved: boolean;

  constructor() {
    super();
    this.app = null;
    this.servers = [];
    this.newServer = "";
    this.error = null;
    this.saved = false;
  }

  connectedCallback(): void {
    super.connectedCallback();
    if (this.app) {
      this.servers =
        this.app.getGlobalAccountSettings().discoveryServers;
    }
  }

  private save(next: string[]): void {
    if (!this.app) return;
    this.servers = next;
    this.app.setGlobalAccountSettings({
      discoveryServers: next,
    });
    this.saved = true;
    setTimeout(() => {
      this.saved = false;
    }, 2000);
  }

  private addServer(): void {
    const value = this.newServer.trim();
    if (!value) {
      this.error = "Please enter a discovery server URL";
      return;
    }
    if (this.servers.includes(value)) {
      this.error = "This discovery server is already added";
      return;
    }
    this.error = null;
    this.newServer = "";
    this.save([...this.servers, value]);
  }

  private removeServer(server: string): void {
    this.save(this.servers.filter((item) => item !== server));
  }

  render() {
    return html`
      <div class="section">
        <h3>Discovery Servers</h3>
        <div class="info">
          Servers used only to discover peers for WebRTC sync. No
          discovery servers are bundled with this app: peer discovery
          stays off until you add your own. Changes reconnect open
          documents.
        </div>
        ${this.error
          ? html`<div class="warning">${this.error}</div>`
          : ""}
        ${this.saved
          ? html`<div class="info" style="color: #155724;">Saved</div>`
          : ""}
        ${this.servers.length
          ? html`
              <div class="sync-keys-list">
                ${this.servers.map(
                  (server) => html`
                    <div class="sync-key-item">
                      <input
                        type="text"
                        class="readonly"
                        .value=${server}
                        readonly
                        style="font-family: monospace; font-size: 0.85rem;"
                      />
                      <button
                        class="danger"
                        @click=${() => this.removeServer(server)}
                      >
                        Remove
                      </button>
                    </div>
                  `,
                )}
              </div>
            `
          : html`<div class="info">No discovery servers configured</div>`}
        <div style="margin-top: 1rem; display: flex; gap: 0.5rem;">
          <input
            type="text"
            .value=${this.newServer}
            @input=${(e: Event) => {
              this.newServer = (e.target as HTMLInputElement).value;
            }}
            placeholder="wss://discovery.example.com"
            style="flex: 1; font-family: monospace; font-size: 0.85rem;"
          />
          <button @click=${() => this.addServer()}>Add</button>
        </div>
      </div>
    `;
  }
}

@customElement("barrel-webtorrent-document-settings")
export class BarrelWebTorrentDocumentSettings extends LitElement {
  override createRenderRoot() {
    return this;
  }

  @property() declare container: DocumentContainer | null;

  @state() declare status: SyncStatus | null;
  @state() declare newSyncKeyInput: string;
  @state() declare error: string | null;
  @state() declare busy: boolean;

  private unsubscribe: (() => void) | null = null;

  constructor() {
    super();
    this.container = null;
    this.status = null;
    this.newSyncKeyInput = "";
    this.error = null;
    this.busy = false;
  }

  connectedCallback(): void {
    super.connectedCallback();
    if (this.container) {
      this.unsubscribe = this.container.subscribeSyncStatus((status) => {
        this.status = status;
      });
    }
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private async createNewSyncKey(): Promise<void> {
    if (!this.container) return;
    this.busy = true;
    try {
      await this.container.setSyncConfig({
        syncKeys: [...this.container.syncKeys, generateSyncKey()],
      });
      this.error = null;
    } catch (error) {
      this.error = `Failed to create sync key: ${String(error)}`;
    } finally {
      this.busy = false;
    }
  }

  private async addExistingSyncKey(): Promise<void> {
    if (!this.container) return;
    const key = this.newSyncKeyInput.trim();
    if (!key) {
      this.error = "Please enter a sync key";
      return;
    }
    if (this.container.syncKeys.includes(key)) {
      this.error = "This sync key is already added";
      return;
    }
    this.busy = true;
    try {
      await this.container.setSyncConfig({
        syncKeys: [...this.container.syncKeys, key],
      });
      this.newSyncKeyInput = "";
      this.error = null;
    } catch (error) {
      this.error = `Failed to add sync key: ${String(error)}`;
    } finally {
      this.busy = false;
    }
  }

  private async removeSyncKey(syncKey: string): Promise<void> {
    if (!this.container) return;
    if (!confirm("Are you sure you want to remove this sync key?")) {
      return;
    }
    this.busy = true;
    try {
      await this.container.setSyncConfig({
        syncKeys: this.container.syncKeys.filter(
          (key) => key !== syncKey,
        ),
      });
    } catch (error) {
      this.error = `Failed to remove sync key: ${String(error)}`;
    } finally {
      this.busy = false;
    }
  }

  private async connect(): Promise<void> {
    if (!this.container) return;
    this.busy = true;
    try {
      await this.container.connectWebtorrent();
      this.error = null;
    } catch (error) {
      this.error = `Failed to connect: ${String(error)}`;
    } finally {
      this.busy = false;
    }
  }

  private async disconnect(): Promise<void> {
    if (!this.container) return;
    this.busy = true;
    try {
      await this.container.disconnectWebtorrent();
      this.error = null;
    } catch (error) {
      this.error = `Failed to disconnect: ${String(error)}`;
    } finally {
      this.busy = false;
    }
  }

  render() {
    const webtorrent = this.status?.webtorrent;
    const syncKeys = this.container?.syncKeys ?? [];
    return html`
      <div class="section">
        <h3>WebTorrent Sync</h3>
        <div class="info">
          Share sync keys with peers to sync over WebTorrent. Anyone with
          a key can join. Keys are also stored in the cloud document file
          (when a file backend is enabled) so new devices pick them up
          automatically.
        </div>
        ${this.error ? html`<div class="warning">${this.error}</div>` : ""}
        ${syncKeys.length
          ? html`
              <div class="sync-keys-list">
                ${syncKeys.map(
                  (key) => html`
                    <div class="sync-key-item">
                      <input
                        type="text"
                        class="readonly"
                        .value=${key}
                        readonly
                        style="font-family: monospace; font-size: 0.85rem;"
                      />
                      <button
                        class="danger"
                        @click=${() => void this.removeSyncKey(key)}
                        title="Remove sync key"
                      >
                        Remove
                      </button>
                    </div>
                  `,
                )}
              </div>
            `
          : html`
              <div class="info" style="padding: 0.5rem;">
                No sync keys configured. Create one to start syncing.
              </div>
            `}
        <button
          @click=${() => void this.createNewSyncKey()}
          ?disabled=${this.busy}
          style="margin-top: 0.5rem; width: 100%;"
        >
          + Create New Random Sync Key
        </button>
        <div style="margin-top: 1rem; display: flex; gap: 0.5rem;">
          <input
            type="text"
            .value=${this.newSyncKeyInput}
            @input=${(e: Event) => {
              this.newSyncKeyInput = (
                e.target as HTMLInputElement
              ).value;
            }}
            placeholder="Enter existing sync key"
            style="flex: 1; font-family: monospace; font-size: 0.85rem;"
          />
          <button
            @click=${() => void this.addExistingSyncKey()}
            ?disabled=${this.busy}
            style="white-space: nowrap;"
          >
            Add
          </button>
        </div>
        <div class="status-display" style="margin-top: 1rem;">
          <div class="status-line">
            <span class="status-label">Status:</span>
            <span class="status-value">
              ${webtorrent?.connected ? "Connected" : "Disconnected"}
            </span>
          </div>
          <div class="status-line">
            <span class="status-label">Connected Peers:</span>
            <span class="status-value">${webtorrent?.peers ?? 0}</span>
          </div>
          ${webtorrent && webtorrent.retryCount > 0
            ? html`
                <div class="status-line">
                  <span class="status-label">Retry attempts:</span>
                  <span class="status-value">
                    ${webtorrent.retryCount}
                  </span>
                </div>
              `
            : ""}
        </div>
        <div class="button-group">
          ${webtorrent?.connected
            ? html`
                <button
                  class="danger"
                  @click=${() => void this.disconnect()}
                  ?disabled=${this.busy}
                >
                  Disconnect
                </button>
              `
            : html`
                <button
                  @click=${() => void this.connect()}
                  ?disabled=${this.busy || !syncKeys.length}
                >
                  Connect
                </button>
              `}
        </div>
      </div>
    `;
  }
}

@customElement("barrel-google-drive-settings")
export class BarrelGoogleDriveSettings extends LitElement {
  override createRenderRoot() {
    return this;
  }

  @property() declare provider: GoogleDriveFileStorageProvider | null;

  @state() declare error: string | null;
  @state() declare busy: boolean;
  @state() declare signedIn: boolean;
  @state() declare email: string | null;

  constructor() {
    super();
    this.provider = null;
    this.error = null;
    this.busy = false;
    this.signedIn = false;
    this.email = null;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.refresh();
  }

  private refresh(): void {
    this.signedIn = this.provider?.isSignedIn() ?? false;
    this.email = this.provider?.getAccountEmail() ?? null;
  }

  private async signIn(): Promise<void> {
    if (!this.provider) return;
    this.busy = true;
    try {
      await this.provider.signIn();
      this.error = null;
    } catch (error) {
      this.error = `Google sign-in failed: ${String(error)}`;
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  private async signOut(): Promise<void> {
    if (!this.provider) return;
    this.busy = true;
    try {
      await this.provider.signOut();
      this.error = null;
    } catch (error) {
      this.error = `Google sign-out failed: ${String(error)}`;
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  render() {
    const configured = this.provider?.isConfigured() ?? false;
    return html`
      <div class="section">
        <h3>Google Drive</h3>
        <div class="info">
          Documents are stored in Drive's hidden appDataFolder under
          barrelbackend/. A Google client ID must be configured by the
          app before sign-in is available.
        </div>
        ${this.error ? html`<div class="warning">${this.error}</div>` : ""}
        ${!configured
          ? html`<div class="warning">No Google client ID configured</div>`
          : this.signedIn
            ? html`
                <div class="status-display">
                  <div class="status-line">
                    <span class="status-label">Signed in:</span>
                    <span class="status-value">
                      ${this.email ?? "Google account"}
                    </span>
                  </div>
                </div>
                <button
                  class="danger"
                  @click=${() => void this.signOut()}
                  ?disabled=${this.busy}
                  style="width: 100%;"
                >
                  Sign Out
                </button>
              `
            : html`
                <button
                  @click=${() => void this.signIn()}
                  ?disabled=${this.busy}
                  style="width: 100%;"
                >
                  Sign In to Google Drive
                </button>
              `}
      </div>
    `;
  }
}

@customElement("barrel-dropbox-settings")
export class BarrelDropboxSettings extends LitElement {
  override createRenderRoot() {
    return this;
  }

  @property() declare provider: DropboxFileStorageProvider | null;

  @state() declare error: string | null;
  @state() declare busy: boolean;
  @state() declare signedIn: boolean;
  @state() declare email: string | null;

  constructor() {
    super();
    this.provider = null;
    this.error = null;
    this.busy = false;
    this.signedIn = false;
    this.email = null;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.refresh();
  }

  private refresh(): void {
    this.signedIn = this.provider?.isSignedIn() ?? false;
    this.email = this.provider?.getAccountEmail() ?? null;
  }

  private async signIn(): Promise<void> {
    if (!this.provider) return;
    this.busy = true;
    try {
      await this.provider.signIn();
      this.error = null;
    } catch (error) {
      this.error = `Dropbox sign-in failed: ${String(error)}`;
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  private async signOut(): Promise<void> {
    if (!this.provider) return;
    this.busy = true;
    try {
      await this.provider.signOut();
      this.error = null;
    } catch (error) {
      this.error = `Dropbox sign-out failed: ${String(error)}`;
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  render() {
    const configured = this.provider?.isConfigured() ?? false;
    return html`
      <div class="section">
        <h3>Dropbox</h3>
        <div class="info">
          Documents are stored in this app's Dropbox app folder under
          barrelbackend/. A Dropbox app key must be configured by the
          app before sign-in is available. Tokens are kept in this
          browser's local storage until you sign out.
        </div>
        ${this.error ? html`<div class="warning">${this.error}</div>` : ""}
        ${!configured
          ? html`<div class="warning">No Dropbox app key configured</div>`
          : this.signedIn
            ? html`
                <div class="status-display">
                  <div class="status-line">
                    <span class="status-label">Signed in:</span>
                    <span class="status-value">
                      ${this.email ?? "Dropbox account"}
                    </span>
                  </div>
                </div>
                <button
                  class="danger"
                  @click=${() => void this.signOut()}
                  ?disabled=${this.busy}
                  style="width: 100%;"
                >
                  Sign Out
                </button>
              `
            : html`
                <button
                  @click=${() => void this.signIn()}
                  ?disabled=${this.busy}
                  style="width: 100%;"
                >
                  Sign In to Dropbox
                </button>
              `}
      </div>
    `;
  }
}

@customElement("barrel-remotestorage-settings")
export class BarrelRemoteStorageSettings extends LitElement {
  override createRenderRoot() {
    return this;
  }

  @property() declare provider: RemoteStorageFileStorageProvider | null;

  @state() declare remotes: RemoteStorageRemoteInfo[];
  @state() declare newAddress: string;
  @state() declare error: string | null;
  @state() declare busy: boolean;

  constructor() {
    super();
    this.provider = null;
    this.remotes = [];
    this.newAddress = "";
    this.error = null;
    this.busy = false;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.refresh();
  }

  private refresh(): void {
    this.remotes = this.provider?.getRemotes() ?? [];
    this.error = this.provider?.getLastError() ?? this.error;
  }

  private async connect(): Promise<void> {
    if (!this.provider) return;
    const address = this.newAddress.trim();
    if (!address) {
      this.error = "Please enter a storage address (user@host)";
      return;
    }
    this.busy = true;
    try {
      // Redirects the browser to the storage server; only
      // discovery/validation errors reach the catch.
      await this.provider.connect(address);
      this.error = null;
    } catch (error) {
      this.error = `RemoteStorage connect failed: ${String(error)}`;
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  private disconnect(address: string): void {
    if (!this.provider) return;
    if (!confirm(`Forget ${address}? Remote data is kept on the server.`)) {
      return;
    }
    this.provider.disconnectRemote(address);
    this.refresh();
  }

  render() {
    return html`
      <div class="section">
        <h3>RemoteStorage</h3>
        <div class="info">
          Connect self-hosted or commercial remoteStorage servers
          (for example 5apps). No app registration is needed: the
          OAuth client id is this app's origin. Connect as many
          remotes as you like (cloud and LAN servers at the same
          time); writes go to all of them, reads use the first that
          answers. Data lives under this app's category folder;
          disconnecting only forgets credentials, never remote data.
        </div>
        ${this.error ? html`<div class="warning">${this.error}</div>` : ""}
        ${this.remotes.length
          ? html`
              <div class="sync-keys-list">
                ${this.remotes.map(
                  (remote) => html`
                    <div class="sync-key-item">
                      <input
                        type="text"
                        class="readonly"
                        .value=${remote.address}
                        readonly
                        style="font-family: monospace; font-size: 0.85rem;"
                      />
                      <span
                        class="status-value"
                        style="white-space: nowrap; font-size: 0.9rem;"
                      >
                        ${remote.connected ? "Connected" : "Disconnected"}
                      </span>
                      <button
                        class="danger"
                        @click=${() => this.disconnect(remote.address)}
                        title="Forget this remote"
                      >
                        Disconnect
                      </button>
                    </div>
                  `,
                )}
              </div>
            `
          : html`
              <div class="info" style="padding: 0.5rem;">
                No remotes connected. Add one below.
              </div>
            `}
        <div
          style="margin-top: 1rem; display: flex; gap: 0.5rem;"
        >
          <input
            type="text"
            .value=${this.newAddress}
            @input=${(e: Event) => {
              this.newAddress = (e.target as HTMLInputElement).value;
            }}
            placeholder="user@host (e.g. you@5apps.com)"
            style="flex: 1; font-family: monospace; font-size: 0.85rem;"
          />
          <button
            @click=${() => void this.connect()}
            ?disabled=${this.busy}
            style="white-space: nowrap;"
          >
            Connect
          </button>
        </div>
      </div>
    `;
  }
}

@customElement("barrel-document-settings")
export class BarrelDocumentSettings extends LitElement {
  override createRenderRoot() {
    return this;
  }

  @property() declare container: DocumentContainer | null;

  @state() declare status: SyncStatus | null;
  @state() declare error: string | null;
  @state() declare busy: boolean;

  private unsubscribe: (() => void) | null = null;
  private backendSectionsBuilt = false;

  constructor() {
    super();
    this.container = null;
    this.status = null;
    this.error = null;
    this.busy = false;
  }

  connectedCallback(): void {
    super.connectedCallback();
    if (this.container) {
      this.unsubscribe = this.container.subscribeSyncStatus((status) => {
        this.status = status;
      });
    }
  }

  updated(): void {
    if (this.backendSectionsBuilt || !this.container) return;
    const host =
      this.querySelector(".backend-document-sections");
    if (!host) return;
    this.backendSectionsBuilt = true;
    for (const backend of this.container.app.backends) {
      const element = backend.getDocumentSettingsElement(
        this.container,
      );
      if (element) host.appendChild(element);
    }
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private async syncNow(): Promise<void> {
    if (!this.container) return;
    this.busy = true;
    try {
      await this.container.syncNow();
      this.error = null;
    } catch (error) {
      this.error = `Sync failed: ${String(error)}`;
    } finally {
      this.busy = false;
    }
  }

  private async flushNow(): Promise<void> {
    if (!this.container) return;
    this.busy = true;
    try {
      await this.container.flush("manual");
      this.error = null;
    } catch (error) {
      this.error = `Flush failed: ${String(error)}`;
    } finally {
      this.busy = false;
    }
  }

  private async migrate(): Promise<void> {
    if (!this.container) return;
    const next = (this.status?.generation ?? this.container.generation) + 1;
    if (
      !confirm(
        `Start generation ${next} of this document? Everyone syncing ` +
          `this document will move to the new generation and merge ` +
          `their local changes. This cannot be undone.`,
      )
    ) {
      return;
    }
    this.busy = true;
    try {
      await this.container.migrateDocument();
      this.error = null;
    } catch (error) {
      this.error = `Migration failed: ${String(error)}`;
    } finally {
      this.busy = false;
    }
  }

  render() {
    if (!this.container) {
      return html`<div class="info">No document selected</div>`;
    }
    const dirty = this.status?.dirty ?? false;
    return html`
      <div class="section">
        <h3>Document</h3>
        ${this.error ? html`<div class="warning">${this.error}</div>` : ""}
        <div class="status-display">
          <div class="status-line">
            <span class="status-label">Document ID:</span>
            <span
              class="status-value"
              style="font-family: monospace; font-size: 0.85rem;"
            >
              ${this.container.id}
            </span>
          </div>
          <div class="status-line">
            <span class="status-label">Generation:</span>
            <span class="status-value">
              v${this.status?.generation ?? this.container.generation}
            </span>
          </div>
          <div class="status-line">
            <span class="status-label">Size:</span>
            <span class="status-value">
              ${formatSize(this.status?.sizeBytes ?? 0)}
            </span>
          </div>
          <div class="status-line">
            <span class="status-label">Cloud flush:</span>
            <span class="status-value">
              ${dirty
                ? "Unflushed changes"
                : this.status?.lastFlushAt
                  ? `Flushed ${new Date(this.status.lastFlushAt).toLocaleString()}`
                  : "Nothing to flush"}
            </span>
          </div>
          ${this.status
            ? Object.entries(this.status.backends).map(
                ([backendId, backendStatus]) => html`
                  <div class="status-line">
                    <span class="status-label">${backendId}:</span>
                    <span class="status-value">
                      ${backendStatus.status}
                      ${backendStatus.detail
                        ? ` (${backendStatus.detail})`
                        : ""}
                    </span>
                  </div>
                `,
              )
            : ""}
        </div>
        <div class="button-group">
          <button
            @click=${() => void this.syncNow()}
            ?disabled=${this.busy}
          >
            Sync Now
          </button>
          <button
            @click=${() => void this.flushNow()}
            ?disabled=${this.busy}
          >
            Flush Now
          </button>
          <button
            class="danger"
            @click=${() => void this.migrate()}
            ?disabled=${this.busy}
          >
            Migrate Document…
          </button>
        </div>
        <div class="info">
          Migration copies this document to the next generation,
          announces it to everyone, then deletes the old generation.
          Your copy does not run the app migration handler; other
          clients run it to merge in their local-only changes.
        </div>
      </div>
      <div class="backend-document-sections"></div>
    `;
  }
}

@customElement("barrel-account-home")
export class BarrelAccountHome extends LitElement {
  override createRenderRoot() {
    return this;
  }

  @property() declare app: BarrelBackendApp | null;

  @state() declare accounts: AccountInfo[];
  @state() declare activeAccount: AccountInfo | null;
  @state() declare newAccountName: string;
  @state() declare renameDraft: string;
  @state() declare accountError: string | null;
  @state() declare accountBusy: boolean;
  @state() declare flushIntervalInput: string;
  @state() declare localPersistenceInput: boolean;
  @state() declare saved: boolean;
  @state() declare initialized: boolean;

  private unsubscribe: (() => void) | null = null;
  private unsubscribeAccounts: (() => void) | null = null;
  private backendSectionsBuilt = false;
  private builtForAccountId: string | null = null;

  constructor() {
    super();
    this.app = null;
    this.accounts = [];
    this.activeAccount = null;
    this.newAccountName = "";
    this.renameDraft = "";
    this.accountError = null;
    this.accountBusy = false;
    this.flushIntervalInput = "5";
    this.localPersistenceInput = true;
    this.saved = false;
    this.initialized = false;
  }

  connectedCallback(): void {
    super.connectedCallback();
    if (this.app) {
      this.refreshAccounts();
      this.unsubscribeAccounts = this.app.subscribeAccounts(() => {
        this.refreshAccounts();
      });
      this.unsubscribe = this.app.subscribeGlobalSettings((settings) => {
        this.flushIntervalInput = String(settings.flushIntervalMinutes);
        this.localPersistenceInput = settings.localPersistence;
        this.initialized = true;
      });
    }
  }

  private refreshAccounts(): void {
    if (!this.app) return;
    this.accounts = this.app.getAccounts();
    this.activeAccount = this.app.getActiveAccount();
    if (this.activeAccount) {
      this.renameDraft = this.activeAccount.name;
    }
  }

  private async runAccountAction(
    action: () => Promise<unknown>,
  ): Promise<void> {
    if (!this.app) return;
    this.accountBusy = true;
    this.accountError = null;
    try {
      await action();
    } catch (error) {
      this.accountError = String(error);
    } finally {
      this.accountBusy = false;
      this.refreshAccounts();
      this.requestUpdate();
    }
  }

  private async createAccount(): Promise<void> {
    const name = this.newAccountName.trim();
    await this.runAccountAction(async () => {
      const account = await this.app!.createAccount(name || undefined);
      this.newAccountName = "";
      // Creating while signed out activates the new account;
      // creating while signed in does not switch.
      if (!this.activeAccount) {
        await this.app!.switchAccount(account.id);
      }
    });
  }

  private async renameActiveAccount(): Promise<void> {
    if (!this.activeAccount) return;
    const name = this.renameDraft.trim();
    if (!name || name === this.activeAccount.name) return;
    await this.runAccountAction(async () => {
      await this.app!.renameAccount(this.activeAccount!.id, name);
    });
  }

  private async switchTo(accountId: string): Promise<void> {
    await this.runAccountAction(async () => {
      await this.app!.switchAccount(accountId);
    });
  }

  private async signOutActive(): Promise<void> {
    if (!this.activeAccount) return;
    if (
      !confirm(
        `Sign out of "${this.activeAccount.name}"? Its cloud ` +
          `sign-ins will be revoked and open documents closed.`,
      )
    ) {
      return;
    }
    await this.runAccountAction(async () => {
      await this.app!.signOutAccount();
    });
  }

  private async deleteAccount(account: AccountInfo): Promise<void> {
    if (
      !confirm(
        `Delete local account "${account.name}" and all of its ` +
          `local documents and settings? This cannot be undone.`,
      )
    ) {
      return;
    }
    await this.runAccountAction(async () => {
      await this.app!.deleteAccount(account.id);
    });
  }

  updated(): void {
    if (!this.app) return;
    const activeId = this.activeAccount?.id ?? null;
    // Rebuild backend sections whenever the active account
    // changes (including to/from signed-out) so provider panels
    // re-bind to the new scope.
    if (this.backendSectionsBuilt && this.builtForAccountId === activeId) {
      return;
    }
    const host = this.querySelector(".backend-global-sections");
    if (!host) return;
    host.replaceChildren();
    this.backendSectionsBuilt = true;
    this.builtForAccountId = activeId;
    if (!activeId) return;
    for (const backend of this.app.backends) {
      const element = backend.getGlobalSettingsElement();
      if (element) {
        (element as HTMLElement & { app?: BarrelBackendApp }).app =
          this.app;
        host.appendChild(element);
      }
    }
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeAccounts?.();
    this.unsubscribeAccounts = null;
  }

  private save(): void {
    if (!this.app) return;
    const minutes = Math.max(
      3,
      Math.floor(Number(this.flushIntervalInput) || 5),
    );
    this.flushIntervalInput = String(minutes);
    this.app.setGlobalAccountSettings({
      flushIntervalMinutes: minutes,
      localPersistence: this.localPersistenceInput,
    });
    this.saved = true;
    setTimeout(() => {
      this.saved = false;
    }, 2000);
  }

  private goBack(): void {
    this.dispatchEvent(
      new CustomEvent("navigate", {
        detail: { screen: "workspace-selector" },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private renderAccountsSection() {
    const others = this.accounts.filter(
      (account) => account.id !== this.activeAccount?.id,
    );
    return html`
      <div class="section">
        <h3>Accounts</h3>
        <div class="info">
          Local accounts scope your documents, settings, and cloud
          sign-ins on this device. Accounts exist independently of
          Dropbox/Google sign-ins; switching keeps cloud sign-ins,
          signing out revokes them.
        </div>
        ${this.accountError
          ? html`<div class="warning">${this.accountError}</div>`
          : ""}
        ${this.activeAccount
          ? html`
              <div class="status-display">
                <div class="status-line">
                  <span class="status-label">Active account:</span>
                  <span class="status-value">
                    ${this.activeAccount.name}
                  </span>
                </div>
              </div>
              <div style="display: flex; gap: 0.5rem; margin-top: 0.5rem;">
                <input
                  type="text"
                  .value=${this.renameDraft}
                  @input=${(e: Event) => {
                    this.renameDraft = (
                      e.target as HTMLInputElement
                    ).value;
                  }}
                  placeholder="Local account name"
                  style="flex: 1;"
                />
                <button
                  @click=${() => void this.renameActiveAccount()}
                  ?disabled=${this.accountBusy ||
                  !this.renameDraft.trim() ||
                  this.renameDraft.trim() === this.activeAccount.name}
                >
                  Rename
                </button>
                <button
                  class="danger"
                  @click=${() => void this.signOutActive()}
                  ?disabled=${this.accountBusy}
                >
                  Sign Out
                </button>
              </div>
            `
          : html`
              <div class="warning">
                Signed out. Documents and settings are unavailable
                until you create or switch to an account.
              </div>
            `}
        ${others.length
          ? html`
              <div class="sync-keys-list" style="margin-top: 1rem;">
                ${others.map(
                  (account) => html`
                    <div class="sync-key-item">
                      <span style="flex: 1;">${account.name}</span>
                      <button
                        @click=${() => void this.switchTo(account.id)}
                        ?disabled=${this.accountBusy}
                      >
                        Switch
                      </button>
                      <button
                        class="danger"
                        @click=${() => void this.deleteAccount(account)}
                        ?disabled=${this.accountBusy}
                        title="Delete this local account and its local data"
                      >
                        Delete
                      </button>
                    </div>
                  `,
                )}
              </div>
            `
          : ""}
        <div style="margin-top: 1rem; display: flex; gap: 0.5rem;">
          <input
            type="text"
            .value=${this.newAccountName}
            @input=${(e: Event) => {
              this.newAccountName = (
                e.target as HTMLInputElement
              ).value;
            }}
            placeholder="New account name (e.g. Work)"
            style="flex: 1;"
          />
          <button
            @click=${() => void this.createAccount()}
            ?disabled=${this.accountBusy}
          >
            New Account
          </button>
        </div>
      </div>
    `;
  }

  render() {
    return html`
      <div class="header">
        <h2>Account Settings</h2>
        <button class="back-button" @click=${() => this.goBack()}>
          Back
        </button>
      </div>
      <div class="content">
        ${this.saved
          ? html`<div class="info" style="color: #155724;">Saved</div>`
          : ""}
        ${this.renderAccountsSection()}
        ${this.activeAccount
          ? html`
              <div class="section">
                <h3>Local Storage</h3>
          <div class="form-group">
            <label>
              <input
                type="checkbox"
                ?checked=${this.localPersistenceInput}
                @change=${(e: Event) => {
                  this.localPersistenceInput = (
                    e.target as HTMLInputElement
                  ).checked;
                }}
              />
              Keep a permanent local copy (IndexedDB)
            </label>
            <div class="info">
              Turning this off deletes nothing already stored, but new
              documents are held in memory only and must sync to a file
              backend before the tab closes.
            </div>
          </div>
          <div class="form-group">
            <label>Cloud flush interval (minutes, minimum 3)</label>
            <input
              type="number"
              min="3"
              step="1"
              .value=${this.flushIntervalInput}
              @input=${(e: Event) => {
                this.flushIntervalInput = (
                  e.target as HTMLInputElement
                ).value;
              }}
            />
            <div class="info">
              Unflushed changes are written to file backends at most
              this often, and immediately on Sync Now / Flush Now.
            </div>
          </div>
              <button @click=${() => this.save()} style="width: 100%;">
                Save Account Settings
              </button>
              </div>
            `
          : ""}
        <div class="backend-global-sections"></div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "barrel-account-home": BarrelAccountHome;
    "barrel-document-settings": BarrelDocumentSettings;
    "barrel-webtorrent-document-settings": BarrelWebTorrentDocumentSettings;
    "barrel-webtorrent-global-settings": BarrelWebTorrentGlobalSettings;
    "barrel-google-drive-settings": BarrelGoogleDriveSettings;
    "barrel-dropbox-settings": BarrelDropboxSettings;
    "barrel-remotestorage-settings": BarrelRemoteStorageSettings;
  }
}
