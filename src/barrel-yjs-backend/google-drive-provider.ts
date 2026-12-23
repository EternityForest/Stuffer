import { FileStorageProvider, baseName, parentFolder } from "./file-storage.js";
import type { FileListingEntry } from "./file-storage.js";
import type { AccountInfo, BackendSyncStatus } from "./types.js";
import type { DocumentContainer } from "./document-container.js";

export interface GoogleDriveOptions {
  clientId?: string;
}

const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";
const MAX_LIST_PAGES = 20;
const MAX_LIST_DEPTH = 6;

interface DriveFileRef {
  id: string;
  name: string;
  mimeType?: string;
  md5Checksum?: string;
  size?: string;
}

export class GoogleDriveFileStorageProvider extends FileStorageProvider {
  readonly id = "google-drive";
  private clientId: string;
  private accessToken: string | null = null;
  private accountEmail: string | null = null;
  private folderIds = new Map<string, string>();
  private tokenPromise: Promise<void> | null = null;

  constructor(options: GoogleDriveOptions = {}) {
    super();
    this.clientId = options.clientId ?? "";
  }

  isConfigured(): boolean {
    return this.clientId.trim().length > 0;
  }

  isSignedIn(): boolean {
    return this.accessToken !== null;
  }

  getAccountEmail(): string | null {
    return this.accountEmail;
  }

  async signIn(): Promise<void> {
    await this.requestToken(true);
    await this.loadAccountEmail();
  }

  async signOut(): Promise<void> {
    const token = this.accessToken;
    this.accessToken = null;
    this.accountEmail = null;
    this.folderIds.clear();
    if (token) {
      try {
        await fetch(
          `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`,
          { method: "POST" },
        );
      } catch {
        // Token is already discarded locally.
      }
    }
  }

  override async onAccountChanged(
    _account: AccountInfo | null,
    _previous: AccountInfo | null,
  ): Promise<void> {
    // Drive tokens are in-memory only and cannot be parked per
    // account, so any account change forces a sign-out. The user
    // signs in again under the new account.
    await this.signOut();
  }

  override async onAccountSignedOut(_account: AccountInfo): Promise<void> {
    await this.signOut();
  }

  async purgeAccountData(_account: AccountInfo): Promise<void> {
    await this.signOut();
  }

  async read(path: string): Promise<Uint8Array> {
    const file = await this.findFile(parentFolder(path), baseName(path));
    if (!file) throw new Error(`Google Drive file not found: ${path}`);
    const response = await this.driveFetch(
      `files/${file.id}?alt=media`,
      { method: "GET" },
    );
    return new Uint8Array(await response.arrayBuffer());
  }

  async list(folder: string): Promise<string[]> {
    const result: string[] = [];
    await this.listRecursive(folder, 0, result);
    result.sort();
    return result;
  }

  async put(path: string, data: Uint8Array): Promise<void> {
    const parent = parentFolder(path);
    const parentId = await this.ensureFolderPath(parent, true);
    if (!parentId) throw new Error(`Could not create folder: ${parent}`);
    const existing = await this.findChild(parentId, baseName(path), false);
    const metadata = {
      name: baseName(path),
      parents: [parentId],
    };
    const boundary = `barrel-yjs-backend-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const metadataPart = new Blob(
      [JSON.stringify(metadata)],
      { type: "application/json; charset=UTF-8" },
    );
    const filePart = new Blob([new Uint8Array(data)], {
      type: "application/octet-stream",
    });
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
      metadataPart,
      `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
      filePart,
      `\r\n--${boundary}--\r\n`,
    ]);
    const endpoint = existing
      ? `upload/drive/v3/files/${existing.id}?uploadType=multipart`
      : `upload/drive/v3/files?uploadType=multipart`;
    await this.driveFetch(endpoint, {
      method: existing ? "PATCH" : "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    });
  }

  async delete(path: string): Promise<void> {
    const file = await this.findFile(parentFolder(path), baseName(path));
    if (!file) return;
    await this.driveFetch(`files/${file.id}`, { method: "DELETE" });
  }

  override isAvailable(): boolean {
    return this.isSignedIn();
  }

  override subscribeChanged(): (() => void) | null {
    // Drive push notifications need a webhook server; barrel-yjs-backend
    // relies on open/pull/syncNow for this provider.
    return null;
  }

  override getStatus(
    container: DocumentContainer,
  ): BackendSyncStatus | null {
    void container;
    if (!this.isConfigured()) {
      return { status: "not-configured", detail: "No Google client ID" };
    }
    if (!this.accessToken) {
      return { status: "signed-out", detail: "Sign in required" };
    }
    return {
      status: "signed-in",
      detail: this.accountEmail ?? "Google Drive (appDataFolder)",
    };
  }

  override getGlobalSettingsElement(): HTMLElement | null {
    const element = document.createElement(
      "barrel-google-drive-settings",
    ) as HTMLElement & { provider?: GoogleDriveFileStorageProvider };
    element.provider = this;
    return element;
  }

  private async listRecursive(
    folder: string,
    depth: number,
    result: string[],
  ): Promise<void> {
    if (depth > MAX_LIST_DEPTH) return;
    const folderId = await this.ensureFolderPath(folder, false);
    if (!folderId) return;
    const children = await this.listChildren(folderId);
    for (const child of children) {
      const childPath = folder ? `${folder}/${child.name}` : child.name;
      if (child.mimeType === DRIVE_FOLDER_MIME) {
        this.folderIds.set(childPath, child.id);
        await this.listRecursive(childPath, depth + 1, result);
      } else {
        result.push(childPath);
      }
    }
  }

  override async listEntries(
    folder: string,
  ): Promise<FileListingEntry[]> {
    const result: FileListingEntry[] = [];
    await this.listRecursiveEntries(folder, 0, result);
    result.sort((a, b) => a.path.localeCompare(b.path));
    return result;
  }

  private async listRecursiveEntries(
    folder: string,
    depth: number,
    result: FileListingEntry[],
  ): Promise<void> {
    if (depth > MAX_LIST_DEPTH) return;
    const folderId = await this.ensureFolderPath(folder, false);
    if (!folderId) return;
    const children = await this.listChildren(folderId);
    for (const child of children) {
      const childPath = folder ? `${folder}/${child.name}` : child.name;
      if (child.mimeType === DRIVE_FOLDER_MIME) {
        this.folderIds.set(childPath, child.id);
        await this.listRecursiveEntries(childPath, depth + 1, result);
      } else {
        const size = child.size ? Number(child.size) : undefined;
        result.push({
          path: childPath,
          etag: child.md5Checksum,
          length: size !== undefined && Number.isFinite(size) ? size : undefined,
        });
      }
    }
  }

  private async ensureFolderPath(
    path: string,
    create: boolean,
  ): Promise<string | null> {
    const segments = path.split("/").filter(Boolean);
    let parentId = "appDataFolder";
    let currentPath = "";
    for (const segment of segments) {
      currentPath = currentPath ? `${currentPath}/${segment}` : segment;
      const cached = this.folderIds.get(currentPath);
      if (cached) {
        parentId = cached;
        continue;
      }
      const existing = await this.findChild(parentId, segment, true);
      if (existing) {
        this.folderIds.set(currentPath, existing.id);
        parentId = existing.id;
        continue;
      }
      if (!create) return null;
      const created = await this.createFolder(parentId, segment);
      this.folderIds.set(currentPath, created.id);
      parentId = created.id;
    }
    return parentId;
  }

  private async findFile(
    folder: string,
    name: string,
  ): Promise<DriveFileRef | null> {
    const folderId = await this.ensureFolderPath(folder, false);
    if (!folderId) return null;
    return this.findChild(folderId, name, false);
  }

  private async findChild(
    parentId: string,
    name: string,
    foldersOnly: boolean,
  ): Promise<DriveFileRef | null> {
    const escapedName = name.replace(/'/g, "\\'");
    let query = `name='${escapedName}' and '${parentId}' in parents and trashed=false`;
    if (foldersOnly) query += ` and mimeType='${DRIVE_FOLDER_MIME}'`;
    const files = await this.queryFiles(query);
    return files[0] ?? null;
  }

  private async createFolder(
    parentId: string,
    name: string,
  ): Promise<DriveFileRef> {
    const response = await this.driveJson("files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        mimeType: DRIVE_FOLDER_MIME,
        parents: [parentId],
      }),
    });
    return response as DriveFileRef;
  }

  private async listChildren(parentId: string): Promise<DriveFileRef[]> {
    return this.queryFiles(
      `'${parentId}' in parents and trashed=false`,
    );
  }

  private async queryFiles(query: string): Promise<DriveFileRef[]> {
    const results: DriveFileRef[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const params = new URLSearchParams({
        q: query,
        fields: "nextPageToken,files(id,name,mimeType,md5Checksum,size)",
        pageSize: "1000",
        spaces: "appDataFolder",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const data = (await this.driveJson(`files?${params.toString()}`, {
        method: "GET",
      })) as {
        files?: DriveFileRef[];
        nextPageToken?: string;
      };
      results.push(...(data.files ?? []));
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
    return results;
  }

  private async driveJson(
    path: string,
    init: RequestInit,
  ): Promise<unknown> {
    const response = await this.driveFetch(path, init);
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  }

  private async driveFetch(
    path: string,
    init: RequestInit,
  ): Promise<Response> {
    await this.ensureToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.accessToken}`);
    const response = await fetch(
      `https://www.googleapis.com/drive/v3/${path}`,
      { ...init, headers },
    );
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(
        `Google Drive request failed (${response.status}): ${detail}`,
      );
    }
    return response;
  }

  private async ensureToken(): Promise<void> {
    if (this.accessToken) return;
    await this.requestToken(false);
  }

  private async requestToken(interactive: boolean): Promise<void> {
    if (!this.isConfigured()) {
      throw new Error(
        "Google Drive provider is not configured: pass a clientId to GoogleDriveFileStorageProvider",
      );
    }
    if (this.tokenPromise) return this.tokenPromise;
    this.tokenPromise = (async () => {
      await this.loadGisScript();
      const google = (window as unknown as { google?: unknown }).google as {
        accounts?: {
          oauth2?: {
            initTokenClient: (config: unknown) => {
              requestAccessToken: (options: unknown) => void;
            };
          };
        };
      };
      if (!google?.accounts?.oauth2?.initTokenClient) {
        throw new Error("Google Identity Services failed to load");
      }
      await new Promise<void>((resolve, reject) => {
        const client = google.accounts!.oauth2!.initTokenClient({
          client_id: this.clientId,
          scope: "https://www.googleapis.com/auth/drive.appdata",
          callback: (response: {
            access_token?: string;
            error?: string;
          }) => {
            if (response.access_token) {
              this.accessToken = response.access_token;
              resolve();
            } else {
              reject(
                new Error(
                  `Google sign-in failed: ${response.error ?? "no access token"}`,
                ),
              );
            }
          },
          error_callback: (error: { message?: string }) => {
            reject(
              new Error(
                `Google sign-in failed: ${error.message ?? "unknown error"}`,
              ),
            );
          },
        });
        client.requestAccessToken({
          prompt: interactive ? "select_account consent" : "",
        });
        setTimeout(
          () =>
            reject(new Error("Google sign-in timed out after 120 seconds")),
          120000,
        );
      });
    })();
    try {
      await this.tokenPromise;
    } finally {
      this.tokenPromise = null;
    }
  }

  private async loadAccountEmail(): Promise<void> {
    try {
      const response = await this.driveFetch("about/get?fields=user", {
        method: "GET",
      });
      const data = (await response.json()) as {
        user?: { emailAddress?: string };
      };
      this.accountEmail = data.user?.emailAddress ?? null;
    } catch {
      this.accountEmail = null;
    }
  }

  private async loadGisScript(): Promise<void> {
    const existing = (
      window as unknown as { google?: { accounts?: unknown } }
    ).google?.accounts;
    if (existing) return;
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () =>
        reject(new Error("Failed to load Google Identity Services"));
      document.head.appendChild(script);
    });
  }
}
