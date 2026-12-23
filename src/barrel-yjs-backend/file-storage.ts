import { Backend } from "./types.js";
import type { CloudDocumentFile } from "./types.js";
import type { DocumentContainer } from "./document-container.js";

export type ChangedCallback = () => void;

/**
 * A file from a folder listing. `etag` is the provider's change
 * token for the file's content (remoteStorage ETag, Dropbox rev,
 * Drive md5Checksum, …); when present, callers can skip
 * re-downloading files they already applied.
 */
export interface FileListingEntry {
  path: string;
  etag?: string;
  length?: number;
}

export abstract class FileStorageProvider extends Backend {
  abstract read(path: string): Promise<Uint8Array>;
  abstract list(folder: string): Promise<string[]>;
  abstract put(path: string, data: Uint8Array): Promise<void>;
  abstract delete(path: string): Promise<void>;

  /**
   * Recursive folder listing with change tokens. Providers that
   * can report them (remoteStorage, Dropbox, Drive) override this;
   * the default derives etag-less entries from list().
   */
  async listEntries(folder: string): Promise<FileListingEntry[]> {
    const paths = await this.list(folder);
    return paths.map((path) => ({ path }));
  }

  /**
   * Whether this provider can currently read/write (for example,
   * signed in). Unavailable providers are skipped by the app for
   * flush/pull/migration so a signed-out cloud account cannot
   * hard-fail local migration or spam flush errors.
   */
  isAvailable(): boolean {
    return true;
  }

  subscribeChanged(
    folder: string,
    callback: ChangedCallback,
  ): (() => void) | null {
    void folder;
    void callback;
    return null;
  }
}

export class MemoryFileStorageProvider extends FileStorageProvider {
  readonly id = "memory-files";
  private store: Map<string, Uint8Array>;

  constructor(store?: Map<string, Uint8Array>) {
    super();
    this.store = store ?? new Map();
  }

  async read(path: string): Promise<Uint8Array> {
    const data = this.store.get(normalizePath(path));
    if (!data) throw new Error(`File not found: ${path}`);
    return new Uint8Array(data);
  }

  async list(folder: string): Promise<string[]> {
    const prefix = normalizePath(folder);
    const result: string[] = [];
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)) {
        result.push(key);
      }
    }
    result.sort();
    return result;
  }

  async put(path: string, data: Uint8Array): Promise<void> {
    this.store.set(normalizePath(path), new Uint8Array(data));
  }

  async delete(path: string): Promise<void> {
    this.store.delete(normalizePath(path));
  }

  override getStatus(container: DocumentContainer): {
    status: string;
    detail?: string;
  } | null {
    return {
      status: "ready",
      detail: container.id,
    };
  }
}

export function normalizePath(path: string): string {
  return path.replace(/^\/+/, "").replace(/\/+$/, "");
}

export function appFolder(appId: string): string {
  return `barrelbackend/${appId}`;
}

export function documentFolder(appId: string, documentId: string): string {
  return `${appFolder(appId)}/${documentId}`;
}

export function generationFolder(
  appId: string,
  documentId: string,
  generation: number,
): string {
  return `${documentFolder(appId, documentId)}/v${generation}`;
}

export function generationFromFolderName(name: string): number | null {
  const match = /^v([0-9]+)$/.exec(name.trim());
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) && value >= 1 ? value : null;
}

export function folderNameFromPath(path: string): string {
  const parts = normalizePath(path).split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

export function parentFolder(path: string): string {
  const parts = normalizePath(path).split("/").filter(Boolean);
  parts.pop();
  return parts.join("/");
}

export function baseName(path: string): string {
  return folderNameFromPath(path);
}

export function encodeCloudDocumentFile(
  value: CloudDocumentFile,
): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

export function decodeCloudDocumentFile(
  data: Uint8Array,
): CloudDocumentFile {
  const parsed = JSON.parse(new TextDecoder().decode(data)) as CloudDocumentFile;
  if (
    typeof parsed.documentId !== "string" ||
    typeof parsed.generation !== "number"
  ) {
    throw new Error("Invalid cloud document file");
  }
  return {
    appId: parsed.appId,
    documentId: parsed.documentId,
    name: typeof parsed.name === "string" ? parsed.name : parsed.documentId,
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
    generation: parsed.generation,
    syncKeys: Array.isArray(parsed.syncKeys) ? parsed.syncKeys : [],
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
  };
}
