import type * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import type { DocumentContainer } from "./document-container.js";
import type { BarrelBackendApp } from "./barrel-app.js";

export interface DocumentMetadata {
  name: string;
  createdAt: string;
  generation?: number;
  [key: string]: unknown;
}

export interface DocumentSummary {
  id: string;
  name: string;
  createdAt: string;
  generation: number;
}

export interface CloudDocumentFile {
  appId: string;
  documentId: string;
  name: string;
  createdAt: string;
  generation: number;
  syncKeys: string[];
  updatedAt: string;
}

export interface WebTorrentSyncStatus {
  connected: boolean;
  peers: number;
  syncKeys: string[];
  retryCount: number;
}

export interface BackendSyncStatus {
  status: string;
  detail?: string;
}

export interface SyncStatus {
  dirty: boolean;
  lastFlushAt: string | null;
  generation: number;
  sizeBytes: number;
  syncKeys: string[];
  webtorrent?: WebTorrentSyncStatus;
  backends: Record<string, BackendSyncStatus>;
}

export interface GlobalAccountSettings {
  /**
   * User-supplied WebTorrent/WebRTC discovery (tracker) server URLs.
   * barrel-yjs-backend never bundles or defaults any tracker URLs:
   * peer discovery only happens against servers the user added.
   */
  discoveryServers: string[];
  flushIntervalMinutes: number;
  localPersistence: boolean;
  backends: Record<string, unknown>;
  [key: string]: unknown;
}

export type ChangeHandler = (
  container: DocumentContainer,
  update: Uint8Array,
  origin: unknown,
) => void;

export type AwarenessHandler = (
  container: DocumentContainer,
  change: { added: number[]; updated: number[]; removed: number[] },
  origin: unknown,
) => void;

export type NewDocumentHandler = (
  container: DocumentContainer,
) => void | Promise<void>;

export type MigrationHandler = (
  oldDoc: Y.Doc,
  newDoc: Y.Doc,
  container: DocumentContainer,
) => void | Promise<void>;

/**
 * A local account profile. Accounts are local objects only: they
 * scope localStorage settings, the document registry, IndexedDB
 * persistence, and stored cloud credentials, but existing
 * independently of any cloud (Dropbox/Google) sign-in. A user may
 * create several local accounts, give each an assignable local
 * name, and have at most one active at a time. The signed-out
 * state (no active account) is a real state: documents cannot be
 * created, opened, or listed until an account is active again.
 */
export interface AccountInfo {
  id: string;
  /** User-assigned local name, e.g. "Work". */
  name: string;
  createdAt: string;
}

export type SignOutHandler = (
  previous: AccountInfo | null,
) => void | Promise<void>;

export type AccountChangeHandler = (
  account: AccountInfo | null,
  previous: AccountInfo | null,
) => void | Promise<void>;

export interface BarrelBackendOptions {
  backends?: Backend[];
  localPersistence?: boolean;
  flushIntervalMinutes?: number;
  registryStorageKey?: string;
  idGenerator?: () => string;
  legacyDocumentSettingsReader?: (
    documentId: string,
  ) => { syncKeys?: string[] } | undefined;
  onChange?: ChangeHandler;
  onAwarenessChange?: AwarenessHandler;
  onNewDocument?: NewDocumentHandler;
  onMigration?: MigrationHandler;
  /**
   * Called before an account is signed out (its cloud credentials
   * are revoked and all open documents close). Host apps use this
   * to reset navigation/UI state for the signed-out account.
   */
  onSignOut?: SignOutHandler;
  /**
   * Called after the active account changes (create/switch/
   * sign-out/delete) with the new active account (or null when
   * signed out) and the previous one.
   */
  onAccountChanged?: AccountChangeHandler;
}

export abstract class Backend {
  abstract readonly id: string;
  protected app: BarrelBackendApp | null = null;

  attach(app: BarrelBackendApp): void {
    this.app = app;
  }

  assertApp(): BarrelBackendApp {
    if (!this.app) {
      throw new Error(`Backend ${this.id} is not attached to an app`);
    }
    return this.app;
  }

  async initialize(): Promise<void> {}

  async onDocumentCreated(
    _container: DocumentContainer,
  ): Promise<void> {}

  async onDocumentOpened(_container: DocumentContainer): Promise<void> {}

  async onDocumentReady(_container: DocumentContainer): Promise<void> {}

  async onDocumentReplaced(
    _container: DocumentContainer,
    _oldDoc: Y.Doc,
  ): Promise<void> {}

  async onDocumentClosed(_container: DocumentContainer): Promise<void> {}

  async onDocumentDeleted(_documentId: string): Promise<void> {}

  onGlobalSettingsChanged(_settings: GlobalAccountSettings): void {}

  /**
   * Called when the active local account changes. Backends that
   * hold scoped credentials (cloud tokens) should reload/adopt
   * the new account's scope; switching keeps credentials, only
   * sign-out/delete revokes them (see onAccountSignedOut).
   */
  onAccountChanged?(
    account: AccountInfo | null,
    previous: AccountInfo | null,
  ): void | Promise<void>;

  /**
   * Called when an account is signed out or deleted: scoped
   * credentials for that account must be revoked and discarded.
   */
  onAccountSignedOut?(account: AccountInfo): void | Promise<void>;

  getGlobalSettingsElement(): HTMLElement | null {
    return null;
  }

  getDocumentSettingsElement(
    _container: DocumentContainer,
  ): HTMLElement | null {
    return null;
  }

  getStatus(_container: DocumentContainer): BackendSyncStatus | null {
    return null;
  }
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function metaMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap("barrelbackend-meta");
}

export function getGeneration(doc: Y.Doc): number {
  const value = metaMap(doc).get("generation");
  return typeof value === "number" && value >= 1 ? value : 1;
}

export function setGeneration(doc: Y.Doc, generation: number): void {
  metaMap(doc).set("generation", generation);
}

export function getDocumentAwareness(
  container: DocumentContainer,
): Awareness {
  return container.awareness;
}
