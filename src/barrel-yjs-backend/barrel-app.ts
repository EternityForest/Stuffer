import * as Y from "yjs";
import { FileStorageProvider } from "./file-storage.js";
import { DocumentContainer, discoverGenerations, highestGenerationsFromPaths, listCloudDocumentPaths, readCloudDocumentFile } from "./document-container.js";
import { getGeneration, metaMap, setGeneration } from "./types.js";
import type {
  AccountInfo,
  Backend,
  BarrelBackendOptions,
  DocumentMetadata,
  DocumentSummary,
  GlobalAccountSettings,
  WebTorrentSyncStatus,
} from "./types.js";

interface WebTorrentLikeBackend {
  id: string;
  connect?: (container: DocumentContainer) => Promise<void>;
  disconnect?: (container: DocumentContainer) => Promise<void>;
  syncNow?: (container: DocumentContainer) => Promise<void>;
  getWebTorrentStatus?: (
    container: DocumentContainer,
  ) => WebTorrentSyncStatus | undefined;
  onSyncConfigChanged?: (container: DocumentContainer) => Promise<void>;
}

const memoryStorage = new Map<string, string>();

function storageGet(key: string): string | null {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(key);
    }
  } catch {
    return memoryStorage.get(key) ?? null;
  }
  return memoryStorage.get(key) ?? null;
}

function storageSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, value);
      return;
    }
  } catch {
    memoryStorage.set(key, value);
    return;
  }
  memoryStorage.set(key, value);
}

function storageRemove(key: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(key);
      return;
    }
  } catch {
    memoryStorage.delete(key);
    return;
  }
  memoryStorage.delete(key);
}

const DEFAULT_ACCOUNT_NAME = "Default";
const DROPBOX_LEGACY_TOKEN_KEY = "barrelbackend-dropbox-tokens";

function randomSuffix(): string {
  const arr = new Uint8Array(4);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Copy an IndexedDB database's `updates` store (the y-indexeddb
 * layout) from one database name to another, without creating a
 * Y.Doc. Used only by first-run legacy migration. Resolves
 * quietly when the source database does not exist.
 */
async function copyIndexedDbDatabase(
  fromName: string,
  toName: string,
): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const fromDb = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(fromName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    if (!fromDb.objectStoreNames.contains("updates")) return;
    const rows = await new Promise<Array<[IDBValidKey, unknown]>>(
      (resolve, reject) => {
        const tx = fromDb.transaction("updates", "readonly");
        const store = tx.objectStore("updates");
        const collected: Array<[IDBValidKey, unknown]> = [];
        const cursorRequest = store.openCursor();
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (cursor) {
            collected.push([cursor.primaryKey, cursor.value]);
            cursor.continue();
          } else {
            resolve(collected);
          }
        };
        cursorRequest.onerror = () => reject(cursorRequest.error);
      },
    );
    fromDb.close();
    if (!rows.length) return;
    const toDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(toName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("updates")) {
          db.createObjectStore("updates");
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = toDb.transaction("updates", "readwrite");
        const store = tx.objectStore("updates");
        for (const [key, value] of rows) {
          store.put(value, key);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("write aborted"));
      });
    } finally {
      toDb.close();
    }
  } catch (error) {
    try {
      fromDb.close();
    } catch {
      // Already closed.
    }
    throw error;
  }
}

export class BarrelBackendApp {
  readonly appId: string;
  readonly options: BarrelBackendOptions;
  readonly backends: Backend[];

  private registry = new Map<string, DocumentMetadata>();
  private containers = new Map<string, DocumentContainer>();
  // listDocuments() walks whole cloud folder trees, so results are
  // cached in memory AND persisted to localStorage per account
  // until an explicit refresh. Local mutations update the cache
  // incrementally; only account changes invalidate it.
  private listCache: {
    at: number;
    result: DocumentSummary[];
  } | null = null;
  private initPromise: Promise<void> | null = null;
  private flushQueue: Promise<unknown> = Promise.resolve();
  private initializing = false;
  private globalSettingsListeners = new Set<
    (settings: GlobalAccountSettings) => void
  >();
  // Local accounts. The index and active id live in the unscoped
  // `{appId}:accounts-v1` key; everything account-specific is
  // stored under `{appId}:account:{accountId}:...` keys.
  private accounts: AccountInfo[] = [];
  private activeAccountId: string | null = null;
  private accountListeners = new Set<
    (account: AccountInfo | null, previous: AccountInfo | null) => void
  >();
  // True once the first-run legacy migration has been considered
  // for this app instance (sources are copied, never moved).
  private legacyMigrationDone = false;

  constructor(appId: string, options: BarrelBackendOptions = {}) {
    this.appId = appId;
    this.options = options;
    this.backends = options.backends ?? [];
    for (const backend of this.backends) {
      backend.attach(this);
    }
  }

  // ---------------------------------------------------------------- accounts

  private get accountsKey(): string {
    return `${this.appId}:accounts-v1`;
  }

  getAccounts(): AccountInfo[] {
    this.ensureAccountsLoaded();
    return this.accounts.map((account) => ({ ...account }));
  }

  getActiveAccount(): AccountInfo | null {
    this.ensureAccountsLoaded();
    const account = this.accounts.find(
      (item) => item.id === this.activeAccountId,
    );
    return account ? { ...account } : null;
  }

  getActiveAccountId(): string | null {
    return this.getActiveAccount()?.id ?? null;
  }

  hasActiveAccount(): boolean {
    return this.getActiveAccount() !== null;
  }

  /**
   * Storage key scoped to an account. With no account id, uses the
   * active account. Throws when signed out and no id is given:
   * scoped data must never be written to a shared bucket.
   */
  getAccountStorageKey(suffix: string, accountId?: string): string {
    const id = accountId ?? this.activeAccountId;
    if (!id) {
      throw new Error(
        "No active account: sign in or create an account before using scoped storage",
      );
    }
    return `${this.appId}:account:${id}:${suffix}`;
  }

  /** Legacy (pre-account) registry key, for first-run migration. */
  private get legacyRegistryStorageKey(): string {
    return (
      this.options.registryStorageKey ??
      `${this.appId}:document-registry-v1`
    );
  }

  /**
   * Registry key for the active account. A host-app override such
   * as "stuffer:workspace-registry" is scoped by inserting the
   * account segment before the final colon segment so existing
   * single-account installs keep a recognisable migrated key.
   */
  get registryStorageKey(): string {
    const accountId = this.activeAccountId;
    if (!accountId) {
      throw new Error(
        "No active account: sign in or create an account before using the registry",
      );
    }
    const base = this.legacyRegistryStorageKey;
    const cut = base.lastIndexOf(":");
    const scopedBase =
      cut > 0
        ? `${base.slice(0, cut)}:account:${accountId}:${base.slice(cut + 1)}`
        : `${this.appId}:account:${accountId}:${base}`;
    return scopedBase;
  }

  private get accountSettingsKey(): string {
    // v2: stored under the discoveryServers field name; there are no
    // bundled/default discovery servers. Settings saved by older
    // versions (which synthesised default tracker URLs) are ignored.
    return this.getAccountStorageKey("account-settings-v2");
  }

  private get legacyAccountSettingsKey(): string {
    return `${this.appId}:account-settings-v2`;
  }

  private get documentSettingsKey(): string {
    return this.getAccountStorageKey("document-settings-v2");
  }

  private get legacyDocumentSettingsKey(): string {
    return `${this.appId}:document-settings-v2`;
  }

  private ensureAccountsLoaded(): void {
    if (this.accounts.length || this.activeAccountId) return;
    this.loadAccountsIndex();
  }

  private loadAccountsIndex(): void {
    const raw = storageGet(this.accountsKey);
    if (!raw) {
      this.accounts = [];
      this.activeAccountId = null;
      return;
    }
    try {
      const parsed = JSON.parse(raw) as {
        accounts?: AccountInfo[];
        activeAccountId?: string | null;
      };
      this.accounts = Array.isArray(parsed.accounts)
        ? parsed.accounts
            .filter(
              (account): account is AccountInfo =>
                !!account &&
                typeof account.id === "string" &&
                typeof account.name === "string",
            )
            .map((account) => ({
              id: account.id,
              name: account.name,
              createdAt: account.createdAt ?? "",
            }))
        : [];
      this.activeAccountId =
        typeof parsed.activeAccountId === "string" &&
        this.accounts.some((account) => account.id === parsed.activeAccountId)
          ? parsed.activeAccountId
          : null;
    } catch {
      this.accounts = [];
      this.activeAccountId = null;
    }
  }

  private saveAccountsIndex(): void {
    storageSet(
      this.accountsKey,
      JSON.stringify({
        accounts: this.accounts,
        activeAccountId: this.activeAccountId,
      }),
    );
  }

  private newAccountId(): string {
    return `${this.appId}-account-${Date.now()}-${randomSuffix()}`;
  }

  subscribeAccounts(
    callback: (account: AccountInfo | null, previous: AccountInfo | null) => void,
  ): () => void {
    this.accountListeners.add(callback);
    return () => {
      this.accountListeners.delete(callback);
    };
  }

  private notifyAccountChanged(
    account: AccountInfo | null,
    previous: AccountInfo | null,
  ): void {
    for (const listener of this.accountListeners) {
      listener(account, previous);
    }
  }

  /**
   * Create a local account. Does not change the active account
   * unless none is active (then the new account becomes active so
   * the app is usable immediately).
   */
  async createAccount(name?: string): Promise<AccountInfo> {
    await this.initialize();
    this.ensureAccountsLoaded();
    const trimmed = (name ?? "").trim() || "Account";
    const account: AccountInfo = {
      id: this.newAccountId(),
      name: trimmed,
      createdAt: new Date().toISOString(),
    };
    this.accounts.push(account);
    this.saveAccountsIndex();
    if (!this.activeAccountId) {
      await this.activateAccount(account.id, null, false);
    }
    return { ...account };
  }

  async renameAccount(accountId: string, name: string): Promise<AccountInfo> {
    await this.initialize();
    this.ensureAccountsLoaded();
    const account = this.accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`Account not found: ${accountId}`);
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Account name must not be empty");
    account.name = trimmed;
    this.saveAccountsIndex();
    if (accountId === this.activeAccountId) {
      this.notifyAccountChanged({ ...account }, { ...account });
    }
    return { ...account };
  }

  /**
   * Switch the active account. Closes every open document first.
   * Cloud credentials for both accounts are kept: only scoped
   * storage/registry/IndexedDB views change.
   */
  async switchAccount(accountId: string): Promise<AccountInfo> {
    await this.initialize();
    this.ensureAccountsLoaded();
    const target = this.accounts.find((item) => item.id === accountId);
    if (!target) throw new Error(`Account not found: ${accountId}`);
    if (accountId === this.activeAccountId) return { ...target };
    const previous = this.getActiveAccount();
    await this.activateAccount(accountId, previous, true);
    return { ...target };
  }

  /**
   * Sign out of the active account (or a specific account).
   * Signing out the active account revokes its cloud credentials,
   * closes open documents, fires onSignOut, then persists the
   * signed-out state and fires onAccountChanged(null, previous).
   * Refuses to sign out the only remaining account.
   */
  async signOutAccount(accountId?: string): Promise<void> {
    await this.initialize();
    this.ensureAccountsLoaded();
    const targetId = accountId ?? this.activeAccountId;
    if (!targetId) return;
    const target = this.accounts.find((item) => item.id === targetId);
    if (!target) throw new Error(`Account not found: ${targetId}`);
    if (this.accounts.length <= 1) {
      throw new Error(
        "Cannot sign out of the only account: create another account first",
      );
    }
    const isActive = targetId === this.activeAccountId;
    if (isActive && this.options.onSignOut) {
      await this.options.onSignOut({ ...target });
    }
    if (isActive) {
      await this.closeAllDocuments();
    }
    await this.revokeAccountCredentials({ ...target });
    if (isActive) {
      const previous = { ...target };
      this.activeAccountId = null;
      this.saveAccountsIndex();
      this.invalidateListCache();
      this.registry.clear();
      await this.notifyBackendsAccountChanged(null, previous);
      if (this.options.onAccountChanged) {
        await this.options.onAccountChanged(null, previous);
      }
      this.notifyAccountChanged(null, previous);
      this.notifyGlobalSettingsListeners();
    }
  }

  /**
   * Delete a local account and all of its scoped local data
   * (settings, sync keys, registry, IndexedDB bodies, stored
   * tokens). The active account must be signed out first; the
   * only remaining account cannot be deleted.
   */
  async deleteAccount(accountId: string): Promise<void> {
    await this.initialize();
    this.ensureAccountsLoaded();
    const target = this.accounts.find((item) => item.id === accountId);
    if (!target) throw new Error(`Account not found: ${accountId}`);
    if (this.accounts.length <= 1) {
      throw new Error(
        "Cannot delete the only account: create another account first",
      );
    }
    if (accountId === this.activeAccountId) {
      throw new Error(
        "Sign out of the active account before deleting it",
      );
    }
    await this.revokeAccountCredentials({ ...target });
    for (const backend of this.backends) {
      const purge = (
        backend as unknown as {
          purgeAccountData?: (
            account: AccountInfo,
          ) => void | Promise<void>;
        }
      ).purgeAccountData;
      if (typeof purge === "function") {
        await purge.call(backend, { ...target });
      }
    }
    storageRemove(this.getAccountStorageKey("account-settings-v2", accountId));
    storageRemove(this.getAccountStorageKey("document-settings-v2", accountId));
    storageRemove(this.getAccountStorageKey("document-list-cache-v1", accountId));
    storageRemove(this.scopedRegistryKey(accountId));
    this.accounts = this.accounts.filter((item) => item.id !== accountId);
    this.saveAccountsIndex();
    this.invalidateListCache();
  }

  /**
   * Registry storage key for a specific account (used by backends
   * purging an account's data on deletion).
   */
  scopedRegistryKeyFor(accountId: string): string {
    return this.scopedRegistryKey(accountId);
  }

  private scopedRegistryKey(accountId: string): string {
    const base = this.legacyRegistryStorageKey;
    const cut = base.lastIndexOf(":");
    return cut > 0
      ? `${base.slice(0, cut)}:account:${accountId}:${base.slice(cut + 1)}`
      : `${this.appId}:account:${accountId}:${base}`;
  }

  private async revokeAccountCredentials(account: AccountInfo): Promise<void> {
    for (const backend of this.backends) {
      if (backend.onAccountSignedOut) {
        await backend.onAccountSignedOut({ ...account });
      }
    }
  }

  private async notifyBackendsAccountChanged(
    account: AccountInfo | null,
    previous: AccountInfo | null,
  ): Promise<void> {
    for (const backend of this.backends) {
      if (backend.onAccountChanged) {
        await backend.onAccountChanged(
          account ? { ...account } : null,
          previous ? { ...previous } : null,
        );
      }
    }
  }

  private notifyGlobalSettingsListeners(): void {
    const settings = this.getGlobalAccountSettings();
    for (const listener of this.globalSettingsListeners) {
      listener(settings);
    }
  }

  private async activateAccount(
    accountId: string,
    previous: AccountInfo | null,
    closeDocuments: boolean,
  ): Promise<void> {
    const target = this.accounts.find((item) => item.id === accountId);
    if (!target) throw new Error(`Account not found: ${accountId}`);
    if (closeDocuments) {
      await this.closeAllDocuments();
    }
    this.activeAccountId = accountId;
    this.saveAccountsIndex();
    this.invalidateListCache();
    this.reloadRegistryForActiveAccount();
    await this.notifyBackendsAccountChanged({ ...target }, previous);
    if (this.options.onAccountChanged) {
      await this.options.onAccountChanged({ ...target }, previous);
    }
    this.notifyAccountChanged({ ...target }, previous);
    this.notifyGlobalSettingsListeners();
  }

  private reloadRegistryForActiveAccount(): void {
    this.registry.clear();
    if (!this.activeAccountId) return;
    this.loadRegistry();
  }

  private async closeAllDocuments(): Promise<void> {
    const open = [...this.containers.values()];
    this.containers.clear();
    for (const container of open) {
      await container.close().catch((error) => {
        console.error(
          "[barrel-yjs-backend] Error closing document on account change:",
          error,
        );
      });
    }
  }

  /**
   * First-run migration from the pre-account (single-account)
   * layout. Runs once, inside initialize(), before backends load:
   * if there is no accounts index but legacy data exists, create
   * a "Default" account, make it active, and COPY (never move)
   * the legacy account settings, document settings, registry,
   * Dropbox tokens, and each registered document's IndexedDB
   * body into the scoped locations. Legacy keys stay in place as
   * a fallback until the copied data has been used.
   */
  private async migrateLegacyDataIfNeeded(): Promise<void> {
    if (this.legacyMigrationDone) return;
    this.legacyMigrationDone = true;
    if (storageGet(this.accountsKey)) {
      this.loadAccountsIndex();
      return;
    }
    const legacyRegistry = this.legacyRegistryStorageKey;
    const hasLegacy =
      storageGet(this.legacyAccountSettingsKey) !== null ||
      storageGet(this.legacyDocumentSettingsKey) !== null ||
      storageGet(legacyRegistry) !== null ||
      storageGet(DROPBOX_LEGACY_TOKEN_KEY) !== null;
    if (!hasLegacy) {
      // Fresh install: start signed out with no accounts. Host UI
      // offers account creation; createDocument/openDocument guard
      // on an active account.
      this.accounts = [];
      this.activeAccountId = null;
      return;
    }
    const account: AccountInfo = {
      id: this.newAccountId(),
      name: DEFAULT_ACCOUNT_NAME,
      createdAt: new Date().toISOString(),
    };
    this.accounts = [account];
    this.activeAccountId = account.id;
    this.saveAccountsIndex();

    const copyKey = (from: string, to: string): void => {
      const value = storageGet(from);
      if (value !== null) storageSet(to, value);
    };
    copyKey(
      this.legacyAccountSettingsKey,
      this.getAccountStorageKey("account-settings-v2", account.id),
    );
    copyKey(
      this.legacyDocumentSettingsKey,
      this.getAccountStorageKey("document-settings-v2", account.id),
    );
    copyKey(legacyRegistry, this.scopedRegistryKey(account.id));
    copyKey(
      DROPBOX_LEGACY_TOKEN_KEY,
      `${DROPBOX_LEGACY_TOKEN_KEY}:${account.id}`,
    );

    // IndexedDB document bodies: copy each registered document's
    // database from its legacy name to the scoped name so the
    // documents keep working under the Default account.
    const registryRaw = storageGet(legacyRegistry);
    if (registryRaw) {
      try {
        const parsed = JSON.parse(registryRaw) as Record<string, unknown>;
        for (const documentId of Object.keys(parsed)) {
          await this.copyLegacyDocumentDatabase(account.id, documentId);
        }
      } catch {
        // Corrupt legacy registry: migration of bodies is skipped,
        // documents still sync from cloud/webtorrent on open.
      }
    }
  }

  /**
   * Copy one document's legacy IndexedDB database to its scoped
   * name. Uses raw IDB access over the `updates` object store
   * (y-indexeddb layout); no Y.Doc is created. No-ops when
   * IndexedDB is unavailable (tests, SSR).
   */
  private async copyLegacyDocumentDatabase(
    accountId: string,
    documentId: string,
  ): Promise<void> {
    if (typeof indexedDB === "undefined") return;
    const legacyBackend = this.backends.find(
      (backend) => backend.id === "indexeddb",
    ) as
      | (Backend & {
          databaseName?: (documentId: string) => string;
        })
      | undefined;
    const scoped = (
      legacyBackend as unknown as {
        scopedDatabaseName?: (
          accountId: string,
          documentId: string,
        ) => string;
        legacyDatabaseName?: (documentId: string) => string;
      }
    ).scopedDatabaseName;
    const legacyName = (
      legacyBackend as unknown as {
        legacyDatabaseName?: (documentId: string) => string;
      }
    ).legacyDatabaseName;
    if (typeof scoped !== "function" || typeof legacyName !== "function") {
      return;
    }
    const fromName = legacyName.call(legacyBackend, documentId);
    const toName = scoped.call(legacyBackend, accountId, documentId);
    if (fromName === toName) return;
    await copyIndexedDbDatabase(fromName, toName).catch((error) => {
      console.error(
        `[barrel-yjs-backend] IndexedDB migration failed for ${documentId}:`,
        error,
      );
    });
  }

  async initialize(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        this.initializing = true;
        try {
          await this.migrateLegacyDataIfNeeded();
          this.loadRegistry();
          for (const backend of this.backends) {
            await backend.initialize();
          }
        } finally {
          this.initializing = false;
        }
      })();
    }
    return this.initPromise;
  }

  private assertActiveAccount(): void {
    if (this.initializing) return;
    this.ensureAccountsLoaded();
    if (!this.activeAccountId) {
      throw new Error(
        "No active account: create or switch to an account before using documents",
      );
    }
  }

  getGlobalAccountSettings(): GlobalAccountSettings {
    this.ensureAccountsLoaded();
    if (!this.activeAccountId) {
      // Signed out: return defaults without touching storage so
      // backend status code can still render honestly.
      return {
        discoveryServers: [],
        flushIntervalMinutes: Math.max(
          3,
          Math.floor(this.options.flushIntervalMinutes ?? 5) || 5,
        ),
        localPersistence: this.options.localPersistence ?? true,
        backends: {},
      };
    }
    let stored: Partial<GlobalAccountSettings> = {};
    const raw = storageGet(this.accountSettingsKey);
    if (raw) {
      try {
        stored = JSON.parse(raw) as Partial<GlobalAccountSettings>;
      } catch {
        stored = {};
      }
    }
    const interval = Math.max(
      3,
      Math.floor(
        stored.flushIntervalMinutes ??
          this.options.flushIntervalMinutes ??
          5,
      ) || 5,
    );
    return Object.assign({}, stored, {
      discoveryServers: Array.isArray(stored.discoveryServers)
        ? stored.discoveryServers
        : [],
      flushIntervalMinutes: interval,
      localPersistence:
        stored.localPersistence ?? this.options.localPersistence ?? true,
      backends:
        stored.backends && typeof stored.backends === "object"
          ? stored.backends
          : {},
    });
  }

  setGlobalAccountSettings(
    partial: Partial<GlobalAccountSettings>,
  ): GlobalAccountSettings {
    this.assertActiveAccount();
    const current = this.getGlobalAccountSettings();
    const merged: GlobalAccountSettings = {
      ...current,
      ...partial,
      backends: { ...current.backends, ...(partial.backends ?? {}) },
    };
    merged.flushIntervalMinutes = Math.max(
      3,
      Math.floor(merged.flushIntervalMinutes || 5),
    );
    storageSet(this.accountSettingsKey, JSON.stringify(merged));
    for (const backend of this.backends) {
      backend.onGlobalSettingsChanged(merged);
    }
    for (const listener of this.globalSettingsListeners) {
      listener(merged);
    }
    return merged;
  }

  subscribeGlobalSettings(
    callback: (settings: GlobalAccountSettings) => void,
  ): () => void {
    this.globalSettingsListeners.add(callback);
    callback(this.getGlobalAccountSettings());
    return () => {
      this.globalSettingsListeners.delete(callback);
    };
  }

  getLocalSyncKeys(documentId: string): string[] {
    this.ensureAccountsLoaded();
    if (!this.activeAccountId) return [];
    const all = this.loadDocumentSettings();
    const local = all.get(documentId)?.syncKeys ?? [];
    const legacy =
      this.options.legacyDocumentSettingsReader?.(documentId)?.syncKeys ?? [];
    const merged = [...local];
    let changed = false;
    for (const key of legacy) {
      if (key.trim() && !merged.includes(key)) {
        merged.push(key);
        changed = true;
      }
    }
    if (changed) {
      this.saveLocalSyncKeys(documentId, merged);
    }
    return [...merged];
  }

  saveLocalSyncKeys(documentId: string, syncKeys: string[]): void {
    this.assertActiveAccount();
    const all = this.loadDocumentSettings();
    all.set(documentId, { syncKeys: [...syncKeys] });
    this.saveDocumentSettings(all);
  }

  private loadDocumentSettings(): Map<string, { syncKeys: string[] }> {
    const raw = storageGet(this.documentSettingsKey);
    if (!raw) return new Map();
    try {
      const parsed = JSON.parse(raw) as Record<
        string,
        { syncKeys?: string[] }
      >;
      const map = new Map<string, { syncKeys: string[] }>();
      for (const [key, value] of Object.entries(parsed)) {
        map.set(key, { syncKeys: value.syncKeys ?? [] });
      }
      return map;
    } catch {
      return new Map();
    }
  }

  private saveDocumentSettings(
    settings: Map<string, { syncKeys: string[] }>,
  ): void {
    storageSet(
      this.documentSettingsKey,
      JSON.stringify(Object.fromEntries(settings)),
    );
  }

  updateDocumentMetadata(
    documentId: string,
    partial: Partial<DocumentMetadata>,
  ): void {
    const existing = this.registry.get(documentId);
    if (!existing) return;
    const merged = { ...existing, ...partial };
    this.registry.set(documentId, merged);
    const container = this.containers.get(documentId);
    if (container) {
      container.metadata = merged;
    }
    this.saveRegistry();
    this.upsertListCacheEntry({
      id: documentId,
      name: merged.name,
      createdAt: merged.createdAt,
      generation:
        typeof merged.generation === "number" ? merged.generation : 1,
    });
  }

  async createDocument(
    name = "Untitled",
    createOptions: {
      id?: string;
      metadata?: Partial<DocumentMetadata>;
    } = {},
  ): Promise<DocumentContainer> {
    await this.initialize();
    this.assertActiveAccount();
    const id =
      createOptions.id ??
      this.options.idGenerator?.() ??
      `${this.appId}-doc-${Date.now()}-${randomSuffix()}`;
    if (this.registry.has(id)) {
      throw new Error(`Document already exists: ${id}`);
    }
    const metadata: DocumentMetadata = {
      ...(createOptions.metadata ?? {}),
      id,
      name: createOptions.metadata?.name ?? name,
      createdAt:
        createOptions.metadata?.createdAt ?? new Date().toISOString(),
      generation: 1,
    };
    this.registry.set(id, metadata);
    this.saveRegistry();
    this.upsertListCacheEntry({
      id,
      name: metadata.name,
      createdAt: metadata.createdAt,
      generation: 1,
    });

    const doc = new Y.Doc();
    metaMap(doc).set("documentId", id);
    setGeneration(doc, 1);
    doc.getMap("metadata").set("name", metadata.name);

    const container = new DocumentContainer(this, metadata, doc);
    this.containers.set(id, container);
    try {
      await container.initialize(true);
    } catch (error) {
      this.containers.delete(id);
      throw error;
    }
    if (this.getFileProviders().length > 0) {
      await container.flush("create");
    }
    return container;
  }

  async openDocument(documentId: string): Promise<DocumentContainer> {
    await this.initialize();
    this.assertActiveAccount();
    const cached = this.containers.get(documentId);
    if (cached) return cached;

    let metadata = this.registry.get(documentId);
    if (!metadata) {
      const discovered = await this.discoverMetadata(documentId);
      if (discovered) metadata = discovered;
    }
    if (!metadata) {
      metadata = {
        id: documentId,
        name: documentId,
        createdAt: new Date().toISOString(),
        generation: 1,
      };
    }

    const doc = new Y.Doc();
    metaMap(doc).set("documentId", documentId);
    if (typeof metadata.generation === "number") {
      setGeneration(doc, metadata.generation);
    } else {
      setGeneration(doc, 1);
    }
    const container = new DocumentContainer(this, metadata, doc);
    this.containers.set(documentId, container);
    try {
      await container.initialize(false);
    } catch (error) {
      this.containers.delete(documentId);
      throw error;
    }
    return container;
  }

  getOpenedDocument(documentId: string): DocumentContainer | null {
    return this.containers.get(documentId) ?? null;
  }

  async closeDocument(documentId: string): Promise<void> {
    const container = this.containers.get(documentId);
    if (!container) return;
    this.containers.delete(documentId);
    await container.close();
  }

  async listDocuments(
    options: { forceRefresh?: boolean; allowStale?: boolean } = {},
  ): Promise<DocumentSummary[]> {
    await this.initialize();
    this.assertActiveAccount();
    if (!this.listCache) {
      this.restoreListCache();
    }
    if (this.listCache && !options.forceRefresh) {
      // The cache is valid until an explicit refresh or an account
      // change; allowStale documents that callers may serve it
      // without re-discovery.
      void options.allowStale;
      return this.listCache.result.map((summary) => ({ ...summary }));
    }
    const summaries = new Map<string, DocumentSummary>();
    for (const [id, metadata] of this.registry) {
      summaries.set(id, {
        id,
        name: metadata.name,
        createdAt: metadata.createdAt,
        generation:
          typeof metadata.generation === "number" ? metadata.generation : 1,
      });
    }
    for (const provider of this.getFileProviders()) {
      // One recursive listing per provider; generations are derived
      // from the paths instead of re-listing per document.
      const paths = await listCloudDocumentPaths(provider, this.appId);
      const generations = highestGenerationsFromPaths(paths, this.appId);
      for (const [id, highest] of generations) {
        const cloudFile = await readCloudDocumentFile(
          provider,
          this.appId,
          id,
          highest,
        );
        const existing = summaries.get(id);
        summaries.set(id, {
          id,
          name: cloudFile?.name ?? existing?.name ?? id,
          createdAt: cloudFile?.createdAt ?? existing?.createdAt ?? "",
          generation: highest,
        });
        if (!this.registry.has(id) && cloudFile) {
          this.registry.set(id, {
            id,
            name: cloudFile.name,
            createdAt: cloudFile.createdAt,
            generation: cloudFile.generation,
          });
        }
      }
    }
    if (summaries.size !== this.registry.size) {
      this.saveRegistry();
    }
    const result = [...summaries.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    this.listCache = {
      at: Date.now(),
      result: result.map((summary) => ({ ...summary })),
    };
    this.persistListCache();
    return result;
  }

  private listCacheStorageKey(): string {
    return this.getAccountStorageKey("document-list-cache-v1");
  }

  private restoreListCache(): void {
    let raw: string | null = null;
    try {
      raw = storageGet(this.listCacheStorageKey());
    } catch {
      return;
    }
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as { result?: unknown };
      if (!Array.isArray(parsed.result)) return;
      const result: DocumentSummary[] = [];
      for (const item of parsed.result) {
        const summary = item as Partial<DocumentSummary>;
        if (typeof summary.id !== "string") continue;
        result.push({
          id: summary.id,
          name: typeof summary.name === "string" ? summary.name : summary.id,
          createdAt:
            typeof summary.createdAt === "string" ? summary.createdAt : "",
          generation:
            typeof summary.generation === "number" ? summary.generation : 1,
        });
      }
      this.listCache = { at: Date.now(), result };
    } catch {
      this.listCache = null;
    }
  }

  private persistListCache(): void {
    if (!this.listCache) return;
    try {
      storageSet(
        this.listCacheStorageKey(),
        JSON.stringify({ at: this.listCache.at, result: this.listCache.result }),
      );
    } catch {
      // Storage unavailable; the in-memory cache still applies.
    }
  }

  private invalidateListCache(): void {
    this.listCache = null;
  }

  // Local mutations update the list cache in place so the next
  // listDocuments() never needs a cloud walk for them.
  private upsertListCacheEntry(summary: DocumentSummary): void {
    if (!this.listCache) return;
    const index = this.listCache.result.findIndex(
      (item) => item.id === summary.id,
    );
    if (index >= 0) {
      this.listCache.result[index] = { ...summary };
    } else {
      this.listCache.result.push({ ...summary });
      this.listCache.result.sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      );
    }
    this.persistListCache();
  }

  private removeListCacheEntry(documentId: string): void {
    if (!this.listCache) return;
    this.listCache.result = this.listCache.result.filter(
      (item) => item.id !== documentId,
    );
    this.persistListCache();
  }

  async deleteDocument(documentId: string): Promise<void> {
    await this.initialize();
    this.assertActiveAccount();
    await this.closeDocument(documentId);
    for (const provider of this.getFileProviders()) {
      const files = await provider.list(
        `barrelbackend/${this.appId}/${documentId}`,
      );
      for (const file of files) {
        await provider.delete(file);
      }
    }
    for (const backend of this.backends) {
      await backend.onDocumentDeleted(documentId);
    }
    this.registry.delete(documentId);
    this.saveRegistry();
    this.removeListCacheEntry(documentId);
  }

  getFileProviders(): FileStorageProvider[] {
    return this.backends.filter(
      (backend): backend is FileStorageProvider =>
        backend instanceof FileStorageProvider && backend.isAvailable(),
    );
  }

  getAccountHomeElement(): HTMLElement {
    const element = document.createElement(
      "barrel-account-home",
    ) as HTMLElement & { app?: BarrelBackendApp };
    element.app = this;
    return element;
  }

  getGlobalAccountSettingsElement(): HTMLElement {
    return this.getAccountHomeElement();
  }

  async withFlushLock<T>(fn: () => Promise<T>): Promise<T> {
    const locks = (
      typeof navigator !== "undefined"
        ? (navigator as Navigator & { locks?: LockManager }).locks
        : undefined
    );
    if (locks) {
      let result: T | undefined;
      let failure: unknown;
      let failed = false;
      await locks.request(
        `${this.appId}:flush`,
        { mode: "exclusive" },
        async () => {
          try {
            result = await fn();
          } catch (error) {
            failed = true;
            failure = error;
          }
        },
      );
      if (failed) throw failure;
      return result as T;
    }
    const run = this.flushQueue.then(fn, fn);
    this.flushQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async notifySyncConfigChanged(container: DocumentContainer): Promise<void> {
    for (const backend of this.webTorrentBackends()) {
      if (backend.onSyncConfigChanged) {
        await backend.onSyncConfigChanged(container);
      }
    }
  }

  async connectWebTorrentFor(container: DocumentContainer): Promise<void> {
    for (const backend of this.webTorrentBackends()) {
      if (backend.connect) await backend.connect(container);
    }
  }

  async disconnectWebTorrentFor(
    container: DocumentContainer,
  ): Promise<void> {
    for (const backend of this.webTorrentBackends()) {
      if (backend.disconnect) await backend.disconnect(container);
    }
  }

  async syncWebTorrentFor(container: DocumentContainer): Promise<void> {
    for (const backend of this.webTorrentBackends()) {
      if (backend.syncNow) await backend.syncNow(container);
    }
  }

  getWebTorrentStatus(
    container: DocumentContainer,
  ): WebTorrentSyncStatus | undefined {
    for (const backend of this.webTorrentBackends()) {
      const status = backend.getWebTorrentStatus?.(container);
      if (status) return status;
    }
    return undefined;
  }

  private webTorrentBackends(): WebTorrentLikeBackend[] {
    return this.backends.filter(
      (backend): backend is Backend & WebTorrentLikeBackend =>
        backend.id === "webtorrent",
    );
  }

  private async discoverMetadata(
    documentId: string,
  ): Promise<DocumentMetadata | null> {
    for (const provider of this.getFileProviders()) {
      const discovery = await discoverGenerations(
        provider,
        this.appId,
        documentId,
      );
      if (discovery.highest === null) continue;
      const cloudFile = await readCloudDocumentFile(
        provider,
        this.appId,
        documentId,
        discovery.highest,
      );
      const metadata: DocumentMetadata = {
        id: documentId,
        name: cloudFile?.name ?? documentId,
        createdAt: cloudFile?.createdAt ?? new Date().toISOString(),
        generation: discovery.highest,
      };
      this.registry.set(documentId, metadata);
      this.saveRegistry();
      return metadata;
    }
    return null;
  }

  private loadRegistry(): void {
    this.registry.clear();
    if (!this.activeAccountId) return;
    const raw = storageGet(this.registryStorageKey);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<
        string,
        DocumentMetadata
      >;
      for (const [id, metadata] of Object.entries(parsed)) {
        this.registry.set(id, {
          ...metadata,
          id,
          name: metadata.name ?? id,
          createdAt: metadata.createdAt ?? "",
          generation:
            typeof metadata.generation === "number"
              ? metadata.generation
              : 1,
        });
      }
    } catch {
      this.registry.clear();
    }
  }

  private saveRegistry(): void {
    if (!this.activeAccountId) return;
    storageSet(
      this.registryStorageKey,
      JSON.stringify(Object.fromEntries(this.registry)),
    );
  }

  getDocumentGeneration(container: DocumentContainer): number {
    return getGeneration(container.doc);
  }
}
