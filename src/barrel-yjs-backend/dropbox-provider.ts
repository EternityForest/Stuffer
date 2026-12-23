import {
  FileStorageProvider,
  normalizePath,
  type FileListingEntry,
} from "./file-storage.js";
import type { AccountInfo, BackendSyncStatus } from "./types.js";
import type { DocumentContainer } from "./document-container.js";

export interface DropboxOptions {
  /**
   * Dropbox app key (public client id) for an app-folder app.
   */
  clientId?: string;
  /**
   * OAuth redirect URI registered in the Dropbox app console.
   * Defaults to the current page URL (origin + pathname).
   */
  redirectUri?: string;
  /**
   * Base localStorage key for token bundles. The stored key is
   * `<storageKeyBase>:<accountId>` so each local account keeps its
   * own Dropbox tokens; switching accounts keeps the previous
   * account's tokens for when you switch back. Defaults to
   * "barrelbackend-dropbox-tokens".
   */
  storageKey?: string;
}

const DEFAULT_STORAGE_KEY = "barrelbackend-dropbox-tokens";
const PENDING_KEY = "barrelbackend-dropbox-pending";
const AUTHORIZE_URL = "https://www.dropbox.com/oauth2/authorize";
const TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
const CONTENT_API = "https://content.dropboxapi.com/2";
const API = "https://api.dropboxapi.com/2";
const SCOPE = "account_info.read files.metadata.read files.metadata.write files.content.read files.content.write offline_access";
const REFRESH_SKEW_MS = 60_000;

interface TokenBundle {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  accountEmail?: string | null;
}

interface PendingAuth {
  verifier: string;
  state: string;
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Base64Url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return base64Url(new Uint8Array(digest));
}

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage unavailable (private mode etc.); the provider stays
    // signed in for the lifetime of this page only.
  }
}

function storageRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore.
  }
}

function defaultRedirectUri(): string {
  if (typeof window === "undefined") return "";
  return `${window.location.origin}${window.location.pathname}`;
}

interface DropboxEntry {
  ".tag": string;
  path_display?: string;
  path_lower?: string;
  name?: string;
  rev?: string;
  size?: number;
}

interface DropboxErrorBody {
  error_summary?: string;
  error?: { ".tag"?: string; path?: { ".tag"?: string } } | string;
}

function dropboxErrorTag(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const parsed = body as DropboxErrorBody;
  if (typeof parsed.error === "object" && parsed.error) {
    return parsed.error[".tag"] ?? "";
  }
  return String(parsed.error_summary ?? "").split("/")[0] ?? "";
}

function isPathNotFound(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const parsed = body as DropboxErrorBody;
  if (typeof parsed.error === "object" && parsed.error?.path) {
    return parsed.error.path[".tag"] === "not_found";
  }
  return dropboxErrorTag(body) === "path";
}

/**
 * File storage in a Dropbox app folder (App folder access only).
 *
 * Auth is the Dropbox PKCE redirect flow for public clients:
 * signIn() redirects to Dropbox, the user authorises, and
 * completeSignInFromRedirect() (called automatically from
 * initialize()) exchanges the returned code. Tokens (access +
 * refresh) are kept in localStorage so the user stays signed in
 * until they explicitly sign out from Account Settings.
 */
export class DropboxFileStorageProvider extends FileStorageProvider {
  readonly id = "dropbox";
  private clientId: string;
  private redirectUri: string | undefined;
  private storageKeyBase: string;
  private tokens: TokenBundle | null = null;
  private tokenPromise: Promise<void> | null = null;
  private initialized = false;
  // Account the in-memory tokens belong to. Null while detached
  // (constructed before attach, or signed out of every account).
  private boundAccountId: string | null = null;

  constructor(options: DropboxOptions = {}) {
    super();
    this.clientId = options.clientId ?? "";
    this.redirectUri = options.redirectUri;
    this.storageKeyBase = options.storageKey ?? DEFAULT_STORAGE_KEY;
    this.tokens = this.loadTokensForAccount(null);
  }

  override attach(app: import("./barrel-app.js").BarrelBackendApp): void {
    super.attach(app);
    const active = app.getActiveAccount();
    this.boundAccountId = active?.id ?? null;
    this.tokens = this.loadTokensForAccount(this.boundAccountId);
  }

  override async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (this.boundAccountId === null && this.app) {
      const active = this.app.getActiveAccount();
      this.boundAccountId = active?.id ?? null;
      this.tokens = this.loadTokensForAccount(this.boundAccountId);
    }
    await this.completeSignInFromRedirect();
    if (this.tokens?.accessToken && !this.tokens.accountEmail) {
      await this.loadAccountEmail().catch(() => undefined);
    }
  }

  override async onAccountChanged(
    account: AccountInfo | null,
    _previous: AccountInfo | null,
  ): Promise<void> {
    // Switching keeps the previous account's tokens on disk; adopt
    // the new account's bundle (possibly none) in memory.
    this.boundAccountId = account?.id ?? null;
    this.tokenPromise = null;
    this.tokens = this.loadTokensForAccount(this.boundAccountId);
    if (this.tokens?.accessToken && !this.tokens.accountEmail) {
      await this.loadAccountEmail().catch(() => undefined);
    }
  }

  override async onAccountSignedOut(account: AccountInfo): Promise<void> {
    const bundle = this.loadTokensForAccount(account.id);
    storageRemove(this.scopedStorageKey(account.id));
    if (this.boundAccountId === account.id) {
      this.tokens = null;
      this.boundAccountId = null;
      this.tokenPromise = null;
    }
    await this.revokeBundle(bundle);
  }

  // Used by BarrelBackendApp.deleteAccount via purgeAccountData.
  async purgeAccountData(account: AccountInfo): Promise<void> {
    const bundle = this.loadTokensForAccount(account.id);
    storageRemove(this.scopedStorageKey(account.id));
    if (this.boundAccountId === account.id) {
      this.tokens = null;
      this.boundAccountId = null;
      this.tokenPromise = null;
    }
    await this.revokeBundle(bundle);
  }

  isConfigured(): boolean {
    return this.clientId.trim().length > 0;
  }

  isSignedIn(): boolean {
    return (
      this.tokens?.accessToken != null &&
      (this.tokens.refreshToken != null ||
        this.tokens.expiresAt == null ||
        this.tokens.expiresAt > Date.now())
    );
  }

  getAccountEmail(): string | null {
    return this.tokens?.accountEmail ?? null;
  }

  private resolveRedirectUri(): string {
    return this.redirectUri ?? defaultRedirectUri();
  }

  /**
   * Start the PKCE flow: stores the verifier/state locally and
   * redirects the browser to Dropbox. The page never resolves —
   * Dropbox redirects back to redirectUri with ?code=&state=.
   */
  async signIn(): Promise<void> {
    if (!this.isConfigured()) {
      throw new Error(
        "Dropbox provider is not configured: pass a clientId to DropboxFileStorageProvider",
      );
    }
    const verifier = base64Url(randomBytes(32));
    const challenge = await sha256Base64Url(verifier);
    const state = base64Url(randomBytes(16));
    storageSet(PENDING_KEY, JSON.stringify({ verifier, state } satisfies PendingAuth));
    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: "code",
      token_access_type: "offline",
      scope: SCOPE,
      redirect_uri: this.resolveRedirectUri(),
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    });
    window.location.href = `${AUTHORIZE_URL}?${params.toString()}`;
    // The redirect ends this navigation; stay pending if it is
    // somehow blocked so the settings UI keeps its busy state.
    await new Promise<void>(() => undefined);
  }

  /**
   * If the current URL is a Dropbox OAuth redirect, exchange the
   * code for tokens, scrub it from the address bar, and persist
   * the bundle. No-ops on ordinary page loads.
   */
  async completeSignInFromRedirect(): Promise<void> {
    let url: URL;
    try {
      url = new URL(window.location.href);
    } catch {
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) return;
    const state = url.searchParams.get("state");
    if (url.searchParams.get("error")) {
      storageRemove(PENDING_KEY);
      this.scrubOAuthParams(url, ["code", "state", "error", "error_description"]);
      throw new Error(
        `Dropbox sign-in failed: ${url.searchParams.get("error_description") ?? url.searchParams.get("error")}`,
      );
    }
    const pendingRaw = storageGet(PENDING_KEY);
    storageRemove(PENDING_KEY);
    this.scrubOAuthParams(url, ["code", "state"]);
    if (!this.isConfigured()) {
      throw new Error(
        "Dropbox provider is not configured: pass a clientId to DropboxFileStorageProvider",
      );
    }
    if (!pendingRaw) {
      throw new Error("Dropbox sign-in failed: missing PKCE verifier");
    }
    const pending = JSON.parse(pendingRaw) as PendingAuth;
    if (!state || state !== pending.state) {
      throw new Error("Dropbox sign-in failed: state mismatch");
    }
    const data = await this.tokenRequest({
      code,
      grant_type: "authorization_code",
      redirect_uri: this.resolveRedirectUri(),
      code_verifier: pending.verifier,
    });
    this.tokens = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expires_in
        ? Date.now() + data.expires_in * 1000
        : undefined,
      accountEmail: null,
    };
    this.saveTokens();
    await this.loadAccountEmail().catch(() => undefined);
  }

  async signOut(): Promise<void> {
    const tokens = this.tokens;
    this.tokens = null;
    if (this.boundAccountId) {
      storageRemove(this.scopedStorageKey(this.boundAccountId));
    } else {
      storageRemove(this.storageKeyBase);
    }
    storageRemove(PENDING_KEY);
    await this.revokeBundle(tokens);
  }

  private async revokeBundle(tokens: TokenBundle | null): Promise<void> {
    if (tokens?.refreshToken) {
      try {
        await fetch(`${TOKEN_URL}/revoke`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokens.refreshToken}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
        });
      } catch {
        // Refresh token is already discarded locally.
      }
    } else if (tokens?.accessToken) {
      try {
        await fetch(`${TOKEN_URL}/revoke`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokens.accessToken}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
        });
      } catch {
        // Access token is already discarded locally.
      }
    }
  }

  async read(path: string): Promise<Uint8Array> {
    const response = await this.contentFetch("files/download", {
      method: "POST",
      headers: {
        "Dropbox-API-Arg": JSON.stringify({ path: this.dropboxPath(path) }),
      },
    });
    return new Uint8Array(await response.arrayBuffer());
  }

  async list(folder: string): Promise<string[]> {
    const entries = await this.listEntries(folder);
    return entries.map((entry) => entry.path);
  }

  override async listEntries(
    folder: string,
  ): Promise<FileListingEntry[]> {
    try {
      const result: FileListingEntry[] = [];
      let page = await this.apiJson<{
        entries?: DropboxEntry[];
        has_more?: boolean;
        cursor?: string;
      }>("files/list_folder", {
        path: this.dropboxPath(folder),
        recursive: true,
        include_deleted: false,
        limit: 2000,
      });
      for (;;) {
        for (const entry of page.entries ?? []) {
          if (entry[".tag"] !== "file") continue;
          const full = entry.path_display ?? entry.path_lower ?? "";
          const relative = this.relativeDropboxPath(full);
          if (!relative) continue;
          result.push({
            path: relative,
            etag: entry.rev,
            length: entry.size,
          });
        }
        if (!page.has_more || !page.cursor) break;
        page = await this.apiJson("files/list_folder/continue", {
          cursor: page.cursor,
        });
      }
      result.sort((a, b) => a.path.localeCompare(b.path));
      return result;
    } catch (error) {
      // Dropbox 409s on list_folder for a missing folder; the
      // FileStorageProvider contract treats that as an empty folder
      // (matching the in-memory and Drive providers) so first flush
      // and migration cleanup do not fail.
      if (isPathNotFound((error as { body?: unknown })?.body)) {
        return [];
      }
      throw error;
    }
  }

  async put(path: string, data: Uint8Array): Promise<void> {
    await this.contentFetch("files/upload", {
      method: "POST",
      headers: {
        "Dropbox-API-Arg": JSON.stringify({
          path: this.dropboxPath(path),
          mode: "overwrite",
          autorename: false,
          mute: true,
        }),
        "Content-Type": "application/octet-stream",
      },
      body: new Uint8Array(data) as BodyInit,
    });
  }

  async delete(path: string): Promise<void> {
    try {
      await this.apiJson("files/delete_v2", {
        path: this.dropboxPath(path),
      });
    } catch (error) {
      if (isPathNotFound((error as { body?: unknown })?.body)) return;
      throw error;
    }
  }

  override isAvailable(): boolean {
    return this.isSignedIn();
  }

  override subscribeChanged(): (() => void) | null {
    // Dropbox long-poll/webhooks need a server; barrel-yjs-backend
    // relies on open/pull/syncNow for this provider.
    return null;
  }

  override getStatus(
    container: DocumentContainer,
  ): BackendSyncStatus | null {
    void container;
    if (!this.isConfigured()) {
      return { status: "not-configured", detail: "No Dropbox app key" };
    }
    if (!this.isSignedIn()) {
      return { status: "signed-out", detail: "Sign in required" };
    }
    return {
      status: "signed-in",
      detail: this.tokens?.accountEmail ?? "Dropbox (app folder)",
    };
  }

  override getGlobalSettingsElement(): HTMLElement | null {
    const element = document.createElement(
      "barrel-dropbox-settings",
    ) as HTMLElement & { provider?: DropboxFileStorageProvider };
    element.provider = this;
    return element;
  }

  private dropboxPath(path: string): string {
    const normalized = normalizePath(path);
    return normalized ? `/${normalized}` : "";
  }

  private relativeDropboxPath(fullPath: string): string | null {
    const normalized = normalizePath(fullPath);
    return normalized || null;
  }

  private scopedStorageKey(accountId: string): string {
    return `${this.storageKeyBase}:${accountId}`;
  }

  private loadTokensForAccount(accountId: string | null): TokenBundle | null {
    // Detached (pre-attach) reads fall back to the base key so a
    // standalone provider still works; once attached, tokens are
    // strictly per-account.
    const key = accountId
      ? this.scopedStorageKey(accountId)
      : this.storageKeyBase;
    const raw = storageGet(key);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as TokenBundle;
      return parsed.accessToken ? parsed : null;
    } catch {
      return null;
    }
  }

  private saveTokens(): void {
    if (!this.boundAccountId) {
      if (this.tokens) {
        storageSet(this.storageKeyBase, JSON.stringify(this.tokens));
      } else {
        storageRemove(this.storageKeyBase);
      }
      return;
    }
    if (this.tokens) {
      storageSet(
        this.scopedStorageKey(this.boundAccountId),
        JSON.stringify(this.tokens),
      );
    } else {
      storageRemove(this.scopedStorageKey(this.boundAccountId));
    }
  }

  private scrubOAuthParams(url: URL, names: string[]): void {
    for (const name of names) url.searchParams.delete(name);
    try {
      window.history.replaceState({}, "", url.toString());
    } catch {
      // History unavailable in this context; tokens are still stored.
    }
  }

  private async tokenRequest(
    form: Record<string, string>,
  ): Promise<{
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  }> {
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.clientId,
        ...form,
      }).toString(),
    });
    const data = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!response.ok || !data.access_token) {
      throw new Error(
        `Dropbox token request failed (${response.status}): ${
          data.error_description ?? data.error ?? response.statusText
        }`,
      );
    }
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_in: data.expires_in,
    };
  }

  private async ensureToken(): Promise<string> {
    if (!this.tokens?.accessToken) {
      throw new Error("Dropbox provider is not signed in");
    }
    const expired =
      this.tokens.expiresAt != null &&
      this.tokens.expiresAt - REFRESH_SKEW_MS <= Date.now();
    if (!expired) return this.tokens.accessToken;
    if (!this.tokens.refreshToken) {
      throw new Error("Dropbox session expired; sign in again");
    }
    if (!this.tokenPromise) {
      this.tokenPromise = (async () => {
        const refreshToken = this.tokens!.refreshToken!;
        const data = await this.tokenRequest({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        });
        this.tokens = {
          ...this.tokens!,
          accessToken: data.access_token,
          refreshToken: data.refresh_token ?? refreshToken,
          expiresAt: data.expires_in
            ? Date.now() + data.expires_in * 1000
            : undefined,
        };
        this.saveTokens();
      })();
    }
    try {
      await this.tokenPromise;
    } finally {
      this.tokenPromise = null;
    }
    return this.tokens!.accessToken;
  }

  private async loadAccountEmail(): Promise<void> {
    const data = await this.apiJson<{ email?: string }>(
      "users/get_current_account",
      {},
    );
    if (this.tokens && data.email) {
      this.tokens.accountEmail = data.email;
      this.saveTokens();
    }
  }

  private async apiJson<T>(endpoint: string, payload: unknown): Promise<T> {
    const response = await this.apiFetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload ?? {}),
    });
    return (await response.json()) as T;
  }

  private async contentFetch(
    endpoint: string,
    init: RequestInit,
  ): Promise<Response> {
    return this.request(`${CONTENT_API}/${endpoint}`, init);
  }

  private async apiFetch(
    endpoint: string,
    init: RequestInit,
  ): Promise<Response> {
    return this.request(`${API}/${endpoint}`, init);
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const token = await this.ensureToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const response = await fetch(url, { ...init, headers });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let body: unknown = text;
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        // Keep the raw text as detail.
      }
      const error = new Error(
        `Dropbox request failed (${response.status}): ${text}`,
      ) as Error & { body?: unknown; status?: number };
      error.body = body;
      error.status = response.status;
      throw error;
    }
    return response;
  }
}
