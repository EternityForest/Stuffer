import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import {
  FileStorageProvider,
  baseName,
  decodeCloudDocumentFile,
  documentFolder,
  encodeCloudDocumentFile,
  generationFolder,
  generationFromFolderName,
  type FileListingEntry,
} from "./file-storage.js";
import {
  bytesEqual,
  getGeneration,
  metaMap,
  setGeneration,
} from "./types.js";
import type {
  BackendSyncStatus,
  CloudDocumentFile,
  DocumentMetadata,
  SyncStatus,
} from "./types.js";
import type { BarrelBackendApp } from "./barrel-app.js";

export interface GenerationDiscovery {
  generations: number[];
  highest: number | null;
}

export async function discoverGenerations(
  provider: FileStorageProvider,
  appId: string,
  documentId: string,
): Promise<GenerationDiscovery> {
  const folder = documentFolder(appId, documentId);
  let paths: string[] = [];
  try {
    paths = await provider.list(folder);
  } catch {
    return { generations: [], highest: null };
  }
  const prefixParts = folder.split("/").filter(Boolean).length;
  const found = new Set<number>();
  for (const path of paths) {
    const parts = path.split("/").filter(Boolean);
    const segment = parts[prefixParts];
    if (!segment) continue;
    const generation = generationFromFolderName(segment);
    if (generation !== null) found.add(generation);
  }
  const generations = [...found].sort((a, b) => a - b);
  return {
    generations,
    highest: generations.length ? generations[generations.length - 1] : null,
  };
}

export async function listCloudDocumentIds(
  provider: FileStorageProvider,
  appId: string,
): Promise<string[]> {
  const paths = await listCloudDocumentPaths(provider, appId);
  return [...highestGenerationsFromPaths(paths, appId).keys()].sort();
}

/**
 * All file paths under an app folder (one recursive listing).
 * Callers that need per-document generations should derive them
 * from the paths instead of re-listing per document.
 */
export async function listCloudDocumentPaths(
  provider: FileStorageProvider,
  appId: string,
): Promise<string[]> {
  try {
    return await provider.list(`barrelbackend/${appId}`);
  } catch {
    return [];
  }
}

/**
 * Highest generation per document id, derived from a full listing
 * of the app folder.
 */
export function highestGenerationsFromPaths(
  paths: string[],
  appId: string,
): Map<string, number> {
  const folder = `barrelbackend/${appId}`;
  const prefixParts = folder.split("/").filter(Boolean).length;
  const result = new Map<string, number>();
  for (const path of paths) {
    const parts = path.split("/").filter(Boolean);
    const documentId = parts[prefixParts];
    const generation = generationFromFolderName(parts[prefixParts + 1] ?? "");
    if (documentId && generation !== null) {
      const current = result.get(documentId);
      if (current === undefined || generation > current) {
        result.set(documentId, generation);
      }
    }
  }
  return result;
}

export async function readCloudDocumentFile(
  provider: FileStorageProvider,
  appId: string,
  documentId: string,
  generation: number,
): Promise<CloudDocumentFile | null> {
  try {
    const data = await provider.read(
      `${generationFolder(appId, documentId, generation)}/document.json`,
    );
    return decodeCloudDocumentFile(data);
  } catch {
    return null;
  }
}

const EMPTY_STATE_VECTOR = new Uint8Array([0, 0]);

/**
 * Minimum interval between sync operations (manual Sync Now and
 * automatic pulls alike), protecting file backends from request
 * storms and rate limits.
 */
export const SYNC_MIN_INTERVAL_MS = 60000;

export function updateFileSortKey(path: string): [number, string] {
  const name = baseName(path);
  const timestamp = Number(name.split("-")[1] ?? 0);
  return [Number.isFinite(timestamp) ? timestamp : 0, name];
}

function compareUpdateFiles(a: string, b: string): number {
  const [timeA, nameA] = updateFileSortKey(a);
  const [timeB, nameB] = updateFileSortKey(b);
  if (timeA !== timeB) return timeA - timeB;
  return nameA.localeCompare(nameB);
}

function randomSuffix(): string {
  const arr = new Uint8Array(3);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Origin tag for updates forwarded between a live doc and its retired
// pre-migration mirror. Forwarding handlers ignore this origin so
// mirrored updates do not ping-pong.
const MIRROR_ORIGIN = "barrel-mirror";

export class DocumentContainer {
  readonly app: BarrelBackendApp;
  readonly id: string;
  metadata: DocumentMetadata;
  doc: Y.Doc;
  awareness: Awareness;
  syncKeys: string[] = [];

  private knownGeneration: number;
  private flushedStateVectors = new Map<string, Uint8Array>();
  // Downloaded file bytes keyed by provider id then path, validated
  // against listing ETags: unchanged .upd files and document.json
  // are never re-downloaded on later pulls/syncs.
  private fileCache = new Map<
    string,
    Map<string, { etag: string; bytes: Uint8Array }>
  >();
  private flushErrors = new Map<string, string>();
  private lastSyncAt = 0;
  private lastPullAt = 0;
  private dirtyFlag = false;
  private lastFlushAt: string | null = null;
  private statusListeners = new Set<(status: SyncStatus) => void>();
  private statusNotifyTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private changedUnsubscribes: Array<() => void> = [];
  private migrating = false;
  private pulling: Promise<void> | null = null;
  private closed = false;
  // Docs replaced by migration, kept alive as mirrors so existing
  // Y.Doc holders (components, providers) keep working. Destroyed
  // when the container closes.
  private retiredDocs: Y.Doc[] = [];

  private boundUpdateHandler = (
    update: Uint8Array,
    origin: unknown,
  ): void => {
    this.handleDocUpdate(update, origin);
  };

  private boundAwarenessHandler = (
    change: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    this.app.options.onAwarenessChange?.(this, change, origin);
  };

  constructor(
    app: BarrelBackendApp,
    metadata: DocumentMetadata,
    doc: Y.Doc,
  ) {
    this.app = app;
    this.id = metadata.id as string;
    this.metadata = metadata;
    this.doc = doc;
    this.awareness = new Awareness(doc);
    this.knownGeneration = getGeneration(doc);
    this.syncKeys = app.getLocalSyncKeys(this.id);
  }

  get generation(): number {
    return getGeneration(this.doc);
  }

  get name(): string {
    return this.metadata.name;
  }

  get createdAt(): string {
    return this.metadata.createdAt;
  }

  getYDoc(): Y.Doc {
    return this.doc;
  }

  getAwareness(): Awareness {
    return this.awareness;
  }

  get sizeBytes(): number {
    return Y.encodeStateAsUpdate(this.doc).byteLength;
  }

  get fileProviders(): FileStorageProvider[] {
    return this.app.getFileProviders();
  }

  isDirty(): boolean {
    if (this.dirtyFlag) return true;
    const currentVector = Y.encodeStateVector(this.doc);
    if (bytesEqual(currentVector, EMPTY_STATE_VECTOR)) return false;
    for (const provider of this.fileProviders) {
      const flushed = this.flushedStateVectors.get(provider.id);
      if (!flushed) return true;
      if (!bytesEqual(flushed, currentVector)) return true;
    }
    return false;
  }

  subscribeSyncStatus(
    callback: (status: SyncStatus) => void,
  ): () => void {
    this.statusListeners.add(callback);
    callback(this.getSyncStatus());
    return () => {
      this.statusListeners.delete(callback);
    };
  }

  getSyncStatus(): SyncStatus {
    const backends: Record<string, BackendSyncStatus> = {};
    for (const backend of this.app.backends) {
      const status = backend.getStatus(this);
      if (status) backends[backend.id] = status;
      const error = this.flushErrors.get(backend.id);
      if (error && backends[backend.id]) {
        backends[backend.id] = {
          status: "error",
          detail: error,
        };
      }
    }
    return {
      dirty: this.isDirty(),
      lastFlushAt: this.lastFlushAt,
      generation: this.generation,
      sizeBytes: this.sizeBytes,
      syncKeys: [...this.syncKeys],
      webtorrent: this.app.getWebTorrentStatus(this),
      backends,
    };
  }

  getDocumentSettingsElement(): HTMLElement {
    const element = document.createElement(
      "barrel-document-settings",
    ) as HTMLElement & { container?: DocumentContainer };
    element.container = this;
    return element;
  }

  getSettingsElement(): HTMLElement {
    return this.getDocumentSettingsElement();
  }

  async initialize(isNew: boolean): Promise<void> {
    this.bindDocListeners();
    if (metaMap(this.doc).get("documentId") !== this.id) {
      metaMap(this.doc).set("documentId", this.id);
    }
    if (!metaMap(this.doc).has("generation")) {
      setGeneration(this.doc, 1);
      this.knownGeneration = 1;
    }
    for (const backend of this.app.backends) {
      if (isNew) {
        await backend.onDocumentCreated(this);
      } else {
        await backend.onDocumentOpened(this);
      }
    }
    // No cloud pull on open: opening stays offline-fast (local
    // persistence only). Cloud state arrives via explicit Sync Now
    // (rate-limited) or change subscriptions.
    if (isNew && this.app.options.onNewDocument) {
      await this.app.options.onNewDocument(this);
    }
    for (const backend of this.app.backends) {
      const ready = (
        backend as unknown as {
          onDocumentReady?: (container: DocumentContainer) => Promise<void>;
        }
      ).onDocumentReady;
      if (typeof ready === "function") {
        await ready.call(backend, this);
      }
    }
    this.subscribeFileChanges();
    this.startFlushTimer();
    this.notifySyncStatus();
  }

  async setName(name: string): Promise<void> {
    this.metadata = { ...this.metadata, name };
    this.app.updateDocumentMetadata(this.id, { name });
    this.notifySyncStatus();
  }

  async setSyncConfig(config: { syncKeys: string[] }): Promise<void> {
    const unique: string[] = [];
    for (const key of config.syncKeys) {
      const trimmed = key.trim();
      if (trimmed && !unique.includes(trimmed)) unique.push(trimmed);
    }
    this.syncKeys = unique;
    this.app.saveLocalSyncKeys(this.id, [...unique]);
    await this.writeCloudDocumentFiles("sync-config");
    await this.app.notifySyncConfigChanged(this);
    this.notifySyncStatus();
  }

  async connectWebtorrent(): Promise<void> {
    await this.app.connectWebTorrentFor(this);
  }

  async disconnectWebtorrent(): Promise<void> {
    await this.app.disconnectWebTorrentFor(this);
  }

  async syncNow(): Promise<void> {
    // Rate-limited to one sync per minute (pulls included) to
    // protect file backends from request storms and rate limits.
    const now = Date.now();
    if (now - this.lastSyncAt < SYNC_MIN_INTERVAL_MS) return;
    this.lastSyncAt = now;
    if (this.fileProviders.length > 0) {
      await this.pullFromFiles();
    }
    await this.app.syncWebTorrentFor(this);
    await this.flush("sync");
    this.notifySyncStatus();
  }

  async flush(reason = "explicit"): Promise<void> {
    if (this.closed) return;
    await this.app.withFlushLock(async () => {
      for (const provider of this.fileProviders) {
        try {
          await this.flushToProvider(provider, reason);
          this.flushErrors.delete(provider.id);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          this.flushErrors.set(provider.id, message);
          console.error(
            `[barrel-yjs-backend] Flush failed (${provider.id}):`,
            error,
          );
        }
      }
      this.lastFlushAt = new Date().toISOString();
      this.refreshDirtyFlag();
    });
    this.notifySyncStatus();
  }

  async pullFromFiles(): Promise<void> {
    if (this.pulling) return this.pulling;
    // Automatic/subscription pulls share the sync rate limit.
    const now = Date.now();
    if (now - this.lastPullAt < SYNC_MIN_INTERVAL_MS) return;
    this.lastPullAt = now;
    this.pulling = (async () => {
      for (const provider of this.fileProviders) {
        await this.pullFromProvider(provider);
      }
      this.refreshDirtyFlag();
      this.notifySyncStatus();
    })();
    try {
      await this.pulling;
    } finally {
      this.pulling = null;
    }
  }

  async migrateDocument(): Promise<void> {
    if (this.migrating) {
      throw new Error("Document migration already in progress");
    }
    const oldDoc = this.doc;
    const oldGeneration = this.generation;
    const newGeneration = oldGeneration + 1;
    const newDoc = new Y.Doc();
    Y.applyUpdate(newDoc, Y.encodeStateAsUpdate(oldDoc));
    metaMap(newDoc).set("documentId", this.id);
    setGeneration(newDoc, newGeneration);

    for (const provider of this.fileProviders) {
      const folder = generationFolder(this.app.appId, this.id, newGeneration);
      await provider.put(
        `${folder}/document.json`,
        encodeCloudDocumentFile(
          this.cloudDocumentFile(newGeneration, newDoc),
        ),
      );
      await provider.put(
        `${folder}/${this.updateFileName(newDoc)}`,
        Y.encodeStateAsUpdate(newDoc),
      );
      this.flushedStateVectors.set(
        provider.id,
        Y.encodeStateVector(newDoc),
      );
    }

    for (const provider of this.fileProviders) {
      const oldFolder = generationFolder(
        this.app.appId,
        this.id,
        oldGeneration,
      );
      // Old-generation cleanup is best-effort: the new generation's
      // snapshot is already written and discovery always picks the
      // highest generation, so a cleanup failure must not abort the
      // migration before the local doc swap.
      try {
        const files = await provider.list(oldFolder);
        console.info(
          `[barrel-yjs-backend] Migration deleted old ${oldFolder}:`,
          files,
        );
        for (const file of files) {
          await provider.delete(file);
        }
      } catch (error) {
        console.error(
          `[barrel-yjs-backend] Migration could not delete old ${oldFolder} (${provider.id}), continuing:`,
          error,
        );
      }
    }

    this.app.updateDocumentMetadata(this.id, {
      generation: newGeneration,
    });
    await this.replaceDoc(newDoc, oldDoc, false);
    this.dirtyFlag = false;
    this.notifySyncStatus();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    for (const unsubscribe of this.changedUnsubscribes) {
      unsubscribe();
    }
    this.changedUnsubscribes = [];
    for (const backend of this.app.backends) {
      await backend.onDocumentClosed(this);
    }
    this.unbindDocListeners();
    this.awareness.destroy();
    this.doc.destroy();
    for (const retired of this.retiredDocs) {
      retired.destroy();
    }
    this.retiredDocs = [];
    if (this.statusNotifyTimer) {
      clearTimeout(this.statusNotifyTimer);
      this.statusNotifyTimer = null;
    }
    this.statusListeners.clear();
  }

  private cloudDocumentFile(
    generation: number,
    _doc?: Y.Doc,
  ): CloudDocumentFile {
    return {
      appId: this.app.appId,
      documentId: this.id,
      name: this.metadata.name,
      createdAt: this.metadata.createdAt,
      generation,
      syncKeys: [...this.syncKeys],
      updatedAt: new Date().toISOString(),
    };
  }

  private updateFileName(doc: Y.Doc): string {
    return `${doc.clientID}-${Date.now()}-${randomSuffix()}.upd`;
  }

  private async writeCloudDocumentFiles(reason: string): Promise<void> {
    void reason;
    for (const provider of this.fileProviders) {
      try {
        const folder = generationFolder(
          this.app.appId,
          this.id,
          this.generation,
        );
        await provider.put(
          `${folder}/document.json`,
          encodeCloudDocumentFile(this.cloudDocumentFile(this.generation)),
        );
      } catch (error) {
        console.error(
          `[barrel-yjs-backend] Failed to write document.json (${provider.id}):`,
          error,
        );
      }
    }
  }

  private async pullFromProvider(
    provider: FileStorageProvider,
  ): Promise<void> {
    const discovery = await discoverGenerations(
      provider,
      this.app.appId,
      this.id,
    );
    if (discovery.highest === null) return;
    const folder = generationFolder(
      this.app.appId,
      this.id,
      discovery.highest,
    );
    const entries = await this.folderEntries(provider, folder);
    const cloudFile =
      (await this.cloudFileFromEntries(provider, entries)) ??
      (await readCloudDocumentFile(
        provider,
        this.app.appId,
        this.id,
        discovery.highest,
      ));
    if (cloudFile) {
      this.mergeCloudSyncKeys(cloudFile.syncKeys);
      if (cloudFile.name && cloudFile.name !== this.metadata.name) {
        this.metadata = { ...this.metadata, name: cloudFile.name };
        this.app.updateDocumentMetadata(this.id, {
          name: cloudFile.name,
        });
      }
    }
    if (discovery.highest > this.generation) {
      const snapshotDoc = await this.loadGenerationSnapshot(
        provider,
        discovery.highest,
        entries,
      );
      const preMigrationVector = Y.encodeStateVector(snapshotDoc);
      await this.performRemoteMigration(snapshotDoc);
      this.flushedStateVectors.set(provider.id, preMigrationVector);
      this.evictFileCache(provider, new Set(entries.map((e) => e.path)));
      return;
    }
    const files = entries
      .filter((entry) => baseName(entry.path).endsWith(".upd"))
      .sort((a, b) => compareUpdateFiles(a.path, b.path));
    if (files.length) {
      console.info(
        `[barrel-yjs-backend] Importing ${files.length} file(s) from ${folder}:`,
        files.map((entry) => entry.path),
      );
      // The flushed vector must describe only what the files contain,
      // not the whole local doc: the local doc may hold structs (for
      // example the meta map written on open) that were never flushed
      // to this provider. Encoding later deltas against the local
      // vector would omit those structs and strand their dependents.
      const snapshot = await this.loadGenerationSnapshot(
        provider,
        discovery.highest,
        entries,
      );
      const filesVector = Y.encodeStateVector(snapshot);
      Y.applyUpdate(
        this.doc,
        Y.encodeStateAsUpdate(snapshot),
        this.providerOrigin(provider),
      );
      snapshot.destroy();
      this.flushedStateVectors.set(provider.id, filesVector);
    }
    this.evictFileCache(provider, new Set(entries.map((e) => e.path)));
  }

  /**
   * Listing for a folder; a missing folder reads as empty (Dropbox
   * 409s on list_folder for nonexistent paths): otherwise the first
   * flush for a new document can never write its first file.
   */
  private async folderEntries(
    provider: FileStorageProvider,
    folder: string,
  ): Promise<FileListingEntry[]> {
    try {
      return await provider.listEntries(folder);
    } catch (error) {
      console.error(
        `[barrel-yjs-backend] list failed for ${folder} (${provider.id}), treating as empty:`,
        error,
      );
      return [];
    }
  }

  /**
   * Read a listed file, reusing previously downloaded bytes when
   * the listing ETag still matches.
   */
  private async cachedRead(
    provider: FileStorageProvider,
    entry: FileListingEntry,
  ): Promise<Uint8Array> {
    let cache = this.fileCache.get(provider.id);
    if (!cache) {
      cache = new Map();
      this.fileCache.set(provider.id, cache);
    }
    const cached = cache.get(entry.path);
    if (entry.etag && cached && cached.etag === entry.etag) {
      return new Uint8Array(cached.bytes);
    }
    const bytes = await provider.read(entry.path);
    if (entry.etag) {
      cache.set(entry.path, {
        etag: entry.etag,
        bytes: new Uint8Array(bytes),
      });
    }
    return bytes;
  }

  private async cloudFileFromEntries(
    provider: FileStorageProvider,
    entries: FileListingEntry[],
  ): Promise<CloudDocumentFile | null> {
    const entry = entries.find(
      (item) => baseName(item.path) === "document.json",
    );
    if (!entry) return null;
    try {
      return decodeCloudDocumentFile(
        await this.cachedRead(provider, entry),
      );
    } catch {
      return null;
    }
  }

  private evictFileCache(
    provider: FileStorageProvider,
    keepPaths: Set<string>,
  ): void {
    const cache = this.fileCache.get(provider.id);
    if (!cache) return;
    for (const key of [...cache.keys()]) {
      if (!keepPaths.has(key)) cache.delete(key);
    }
  }

  private async loadGenerationSnapshot(
    provider: FileStorageProvider,
    generation: number,
    entries?: FileListingEntry[],
  ): Promise<Y.Doc> {
    const folder = generationFolder(this.app.appId, this.id, generation);
    const listed = entries ?? (await this.folderEntries(provider, folder));
    const files = listed
      .filter((entry) => baseName(entry.path).endsWith(".upd"))
      .sort((a, b) => compareUpdateFiles(a.path, b.path));
    const snapshot = new Y.Doc();
    for (const entry of files) {
      Y.applyUpdate(
        snapshot,
        await this.cachedRead(provider, entry),
        "barrel-snapshot",
      );
    }
    return snapshot;
  }

  private async flushToProvider(
    provider: FileStorageProvider,
    reason: string,
  ): Promise<void> {
    void reason;
    const folder = generationFolder(
      this.app.appId,
      this.id,
      this.generation,
    );
    // A missing folder must read as empty (Dropbox 409s on
    // list_folder for nonexistent paths): otherwise the first flush
    // for a new document can never write its first file.
    const allEntries = await this.folderEntries(provider, folder);
    const files = allEntries
      .filter((entry) => baseName(entry.path).endsWith(".upd"))
      .sort((a, b) => compareUpdateFiles(a.path, b.path));

    const alreadyFlushed = this.flushedStateVectors.get(provider.id);
    if (!alreadyFlushed && files.length > 0) {
      const tempDoc = await this.loadGenerationSnapshot(
        provider,
        this.generation,
        allEntries,
      );
      const remoteVector = Y.encodeStateVector(tempDoc);
      const missing = Y.encodeStateAsUpdate(this.doc, remoteVector);
      Y.applyUpdate(tempDoc, Y.encodeStateAsUpdate(this.doc));
      for (const entry of files) {
        Y.applyUpdate(
          this.doc,
          await this.cachedRead(provider, entry),
          this.providerOrigin(provider),
        );
      }
      tempDoc.destroy();
      if (!bytesEqual(Y.encodeStateVector(this.doc), remoteVector)) {
        await provider.put(
          `${folder}/${this.updateFileName(this.doc)}`,
          missing,
        );
      }
      this.flushedStateVectors.set(
        provider.id,
        Y.encodeStateVector(this.doc),
      );
      await provider.put(
        `${folder}/document.json`,
        encodeCloudDocumentFile(this.cloudDocumentFile(this.generation)),
      );
      return;
    }

    if (files.length > 128) {
      console.info(
        `[barrel-yjs-backend] Compact­ing ${files.length} files in ${folder}:`,
        files.map((entry) => entry.path),
      );
      for (const entry of files) {
        Y.applyUpdate(
          this.doc,
          await this.cachedRead(provider, entry),
          this.providerOrigin(provider),
        );
      }
      const snapshotName = this.updateFileName(this.doc);
      await provider.put(
        `${folder}/${snapshotName}`,
        Y.encodeStateAsUpdate(this.doc),
      );
      for (const entry of files) {
        await provider.delete(entry.path);
      }
      console.info(
        `[barrel-yjs-backend] Compaction exported ${snapshotName} and deleted ${files.length} imported file(s).`,
      );
      this.flushedStateVectors.set(
        provider.id,
        Y.encodeStateVector(this.doc),
      );
    } else {
      const flushedVector = alreadyFlushed ?? EMPTY_STATE_VECTOR;
      const currentVector = Y.encodeStateVector(this.doc);
      if (!bytesEqual(flushedVector, currentVector)) {
        const delta = Y.encodeStateAsUpdate(this.doc, flushedVector);
        await provider.put(
          `${folder}/${this.updateFileName(this.doc)}`,
          delta,
        );
        this.flushedStateVectors.set(provider.id, currentVector);
      } else if (!alreadyFlushed) {
        this.flushedStateVectors.set(provider.id, currentVector);
      }
    }

    await provider.put(
      `${folder}/document.json`,
      encodeCloudDocumentFile(this.cloudDocumentFile(this.generation)),
    );
  }

  private providerOrigin(provider: FileStorageProvider): string {
    return `barrel-file:${provider.id}`;
  }

  private mergeCloudSyncKeys(cloudKeys: string[]): void {
    if (!cloudKeys.length) return;
    const merged = [...this.syncKeys];
    let changed = false;
    for (const key of cloudKeys) {
      if (key.trim() && !merged.includes(key)) {
        merged.push(key);
        changed = true;
      }
    }
    if (changed) {
      this.syncKeys = merged;
      this.app.saveLocalSyncKeys(this.id, [...merged]);
    }
  }

  private async performRemoteMigration(
    snapshotDoc?: Y.Doc,
  ): Promise<void> {
    const oldDoc = this.doc;
    let newDoc = snapshotDoc;
    if (!newDoc) {
      newDoc = new Y.Doc();
      Y.applyUpdate(newDoc, Y.encodeStateAsUpdate(oldDoc));
    }
    if (metaMap(newDoc).get("documentId") !== this.id) {
      metaMap(newDoc).set("documentId", this.id);
    }
    await this.replaceDoc(newDoc, oldDoc, true);
  }

  private async replaceDoc(
    newDoc: Y.Doc,
    oldDoc: Y.Doc,
    runMigrationHandler: boolean,
  ): Promise<void> {
    this.migrating = true;
    try {
      this.unbindDocListeners();
      this.awareness.destroy();
      this.doc = newDoc;
      this.awareness = new Awareness(newDoc);
      this.bindDocListeners();
      this.mirrorReplacedDoc(oldDoc, newDoc);
      this.knownGeneration = this.generation;
      this.app.updateDocumentMetadata(this.id, {
        generation: this.generation,
      });
      for (const backend of this.app.backends) {
        await backend.onDocumentReplaced(this, oldDoc);
      }
      if (runMigrationHandler && this.app.options.onMigration) {
        await this.app.options.onMigration(oldDoc, newDoc, this);
      }
      this.knownGeneration = this.generation;
      this.refreshDirtyFlag();
    } finally {
      this.migrating = false;
      this.notifySyncStatus();
    }
  }

  /**
   * Keep a replaced doc alive as a live mirror of its successor.
   * Migration swaps `container.doc` for a copied doc; anything still
   * holding the old Y.Doc (mounted components subscribed to its
   * updates, code that read its maps) would otherwise silently go
   * stale and the workspace would look empty. The two docs started
   * as identical copies, so forwarding updates both ways keeps them
   * converged like two replicas of the same document.
   */
  private mirrorReplacedDoc(oldDoc: Y.Doc, newDoc: Y.Doc): void {
    // Forward state-vector diffs, not raw update bytes: the live doc
    // owns structs from its fresh client id (generation marker,
    // awareness) that the retired doc never received, so raw deltas
    // arrive with non-contiguous clocks and sit pending (their
    // dependents, e.g. a replaced map value, never integrate).
    // Encoding against the destination's state vector always
    // delivers the missing dependencies too.
    const forwardToNew = (_update: Uint8Array, origin: unknown): void => {
      if (origin === MIRROR_ORIGIN) return;
      Y.applyUpdate(
        newDoc,
        Y.encodeStateAsUpdate(oldDoc, Y.encodeStateVector(newDoc)),
        MIRROR_ORIGIN,
      );
    };
    const forwardToOld = (_update: Uint8Array, origin: unknown): void => {
      if (origin === MIRROR_ORIGIN) return;
      Y.applyUpdate(
        oldDoc,
        Y.encodeStateAsUpdate(newDoc, Y.encodeStateVector(oldDoc)),
        MIRROR_ORIGIN,
      );
    };
    oldDoc.on("update", forwardToNew);
    newDoc.on("update", forwardToOld);
    this.retiredDocs.push(oldDoc);
  }

  private bindDocListeners(): void {
    this.doc.on("update", this.boundUpdateHandler);
    this.awareness.on("change", this.boundAwarenessHandler);
  }

  private unbindDocListeners(): void {
    this.doc.off("update", this.boundUpdateHandler);
    this.awareness.off("change", this.boundAwarenessHandler);
  }

  private handleDocUpdate(update: Uint8Array, origin: unknown): void {
    this.app.options.onChange?.(this, update, origin);
    this.dirtyFlag = true;
    this.notifySyncStatusThrottled();
    if (this.migrating || this.closed) return;
    const generation = this.generation;
    if (generation > this.knownGeneration) {
      this.knownGeneration = generation;
      void this.performRemoteMigration().catch((error) => {
        console.error(
          "[barrel-yjs-backend] Remote migration failed:",
          error,
        );
      });
    }
  }

  private refreshDirtyFlag(): void {
    const currentVector = Y.encodeStateVector(this.doc);
    this.dirtyFlag = false;
    for (const provider of this.fileProviders) {
      const flushed = this.flushedStateVectors.get(provider.id);
      if (!flushed || !bytesEqual(flushed, currentVector)) {
        if (!bytesEqual(currentVector, EMPTY_STATE_VECTOR) || flushed) {
          this.dirtyFlag = true;
        }
      }
    }
    if (!this.fileProviders.length) {
      this.dirtyFlag = false;
    }
  }

  private subscribeFileChanges(): void {
    for (const provider of this.fileProviders) {
      const folder = documentFolder(this.app.appId, this.id);
      try {
        const unsubscribe = provider.subscribeChanged(folder, () => {
          void this.pullFromFiles().catch((error) => {
            console.error(
              `[barrel-yjs-backend] Pull after change (${provider.id}) failed:`,
              error,
            );
          });
        });
        if (unsubscribe) this.changedUnsubscribes.push(unsubscribe);
      } catch (error) {
        console.error(
          `[barrel-yjs-backend] subscribeChanged failed (${provider.id}):`,
          error,
        );
      }
    }
  }

  private startFlushTimer(): void {
    if (!this.fileProviders.length) return;
    const minutes = Math.max(
      3,
      this.app.getGlobalAccountSettings().flushIntervalMinutes || 5,
    );
    this.flushTimer = setInterval(() => {
      if (this.isDirty()) {
        void this.flush("interval").catch((error) => {
          console.error("[barrel-yjs-backend] Interval flush failed:", error);
        });
      }
    }, minutes * 60 * 1000);
  }

  private notifySyncStatus(): void {
    if (!this.statusListeners.size) return;
    const status = this.getSyncStatus();
    for (const listener of this.statusListeners) {
      listener(status);
    }
  }

  private notifySyncStatusThrottled(): void {
    if (this.statusNotifyTimer) return;
    this.statusNotifyTimer = setTimeout(() => {
      this.statusNotifyTimer = null;
      this.notifySyncStatus();
    }, 300);
  }
}
