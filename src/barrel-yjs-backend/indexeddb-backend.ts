import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { Backend } from "./types.js";
import type { AccountInfo, BackendSyncStatus } from "./types.js";
import type { DocumentContainer } from "./document-container.js";

export interface IndexedDbBackendOptions {
  dbNamePrefix?: string;
  enabled?: boolean;
}

export class IndexedDbBackend extends Backend {
  readonly id = "indexeddb";
  private dbNamePrefix: string;
  private enabledOption: boolean | undefined;
  private persistenceByDocument = new Map<
    string,
    IndexeddbPersistence
  >();

  constructor(options: IndexedDbBackendOptions = {}) {
    super();
    this.dbNamePrefix = options.dbNamePrefix ?? "";
    this.enabledOption = options.enabled;
  }

  private isEnabled(): boolean {
    if (this.enabledOption !== undefined) return this.enabledOption;
    const app = this.assertApp();
    if (app.options.localPersistence === false) return false;
    return app.getGlobalAccountSettings().localPersistence !== false;
  }

  /**
   * Pre-account database name for a document. Used only by
   * BarrelBackendApp's first-run legacy migration.
   */
  legacyDatabaseName(documentId: string): string {
    if (this.dbNamePrefix) return `${this.dbNamePrefix}${documentId}`;
    return `${this.assertApp().appId}-doc-${documentId}`;
  }

  /** Account-scoped database name for a document. */
  scopedDatabaseName(accountId: string, documentId: string): string {
    if (this.dbNamePrefix) {
      return `${this.dbNamePrefix}${accountId}-${documentId}`;
    }
    return `${this.assertApp().appId}-account-${accountId}-doc-${documentId}`;
  }

  databaseName(documentId: string): string {
    const accountId = this.assertApp().getActiveAccountId();
    if (!accountId) {
      throw new Error(
        "No active account: cannot resolve an IndexedDB database name",
      );
    }
    return this.scopedDatabaseName(accountId, documentId);
  }

  async onDocumentCreated(container: DocumentContainer): Promise<void> {
    await this.openPersistence(container);
  }

  async onDocumentOpened(container: DocumentContainer): Promise<void> {
    await this.openPersistence(container);
  }

  async onDocumentReplaced(
    container: DocumentContainer,
    _oldDoc: Y.Doc,
  ): Promise<void> {
    void _oldDoc;
    const old = this.persistenceByDocument.get(container.id);
    if (old) {
      old.destroy();
      this.persistenceByDocument.delete(container.id);
    }
    if (!this.isEnabled()) return;
    // The replacement doc was built by applying the old doc's full
    // state, so its structs are identical to the ones already in this
    // database. Re-point persistence at the new doc in the same
    // database instead of deleting/recreating it (a blocked delete
    // could otherwise lose the migrated snapshot).
    await this.openPersistence(container);
  }

  async onDocumentClosed(container: DocumentContainer): Promise<void> {
    const persistence = this.persistenceByDocument.get(container.id);
    if (persistence) {
      persistence.destroy();
      this.persistenceByDocument.delete(container.id);
    }
  }

  async onDocumentDeleted(documentId: string): Promise<void> {
    const persistence = this.persistenceByDocument.get(documentId);
    if (persistence) {
      persistence.destroy();
      this.persistenceByDocument.delete(documentId);
    }
    if (typeof indexedDB !== "undefined") {
      await this.deleteDatabase(this.databaseName(documentId));
    }
  }

  /**
   * Delete every IndexedDB body belonging to an account. The
   * document ids come from the account's registry key; databases
   * are removed by scoped name. Called on account deletion.
   */
  async purgeAccountData(account: AccountInfo): Promise<void> {
    if (typeof indexedDB === "undefined") return;
    const app = this.assertApp();
    let documentIds: string[] = [];
    try {
      const raw = localStorage.getItem(app.scopedRegistryKeyFor(account.id));
      if (raw) {
        documentIds = Object.keys(
          JSON.parse(raw) as Record<string, unknown>,
        );
      }
    } catch {
      documentIds = [];
    }
    for (const documentId of documentIds) {
      const persistence = this.persistenceByDocument.get(documentId);
      if (persistence) {
        persistence.destroy();
        this.persistenceByDocument.delete(documentId);
      }
      await this.deleteDatabase(
        this.scopedDatabaseName(account.id, documentId),
      );
    }
  }

  override getStatus(container: DocumentContainer): BackendSyncStatus | null {
    if (!this.isEnabled()) {
      return { status: "disabled", detail: "Local persistence off" };
    }
    void container;
    return { status: "ready", detail: "IndexedDB" };
  }

  private async openPersistence(
    container: DocumentContainer,
  ): Promise<void> {
    if (!this.isEnabled()) return;
    if (this.persistenceByDocument.has(container.id)) return;
    if (typeof indexedDB === "undefined") return;
    const persistence = new IndexeddbPersistence(
      this.databaseName(container.id),
      container.doc,
    );
    this.persistenceByDocument.set(container.id, persistence);
    await this.waitForSynced(persistence);
  }

  private async waitForSynced(
    persistence: IndexeddbPersistence,
  ): Promise<void> {
    if (persistence.synced) return;
    await new Promise<void>((resolve) => {
      let polls = 0;
      const finish = (): void => {
        persistence.off("synced", finish);
        resolve();
      };
      persistence.on("synced", finish);
      const poll = (): void => {
        polls += 1;
        if (persistence.synced || polls > 100) {
          finish();
          return;
        }
        setTimeout(poll, 50);
      };
      poll();
    });
  }

  private deleteDatabase(name: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => resolve();
    });
  }
}
