import {
  FileStorageProvider,
  normalizePath,
  type FileListingEntry,
} from "./file-storage.js";
import type { AccountInfo, BackendSyncStatus } from "./types.js";
import type { DocumentContainer } from "./document-container.js";

export interface RemoteStorageOptions {
  /**
   * remoteStorage category (top-level folder under the storage
   * root) and OAuth scope prefix (`{category}:rw`). Each app
   * should pass its own category so different apps never touch
   * each other's data.
   * Defaults to "barrelbackend".
   */
  category?: string;
  /**
   * OAuth client id. No preregistration is needed: it defaults to
   * the app's origin, as the protocol requires.
   */
  clientId?: string;
  /**
   * OAuth redirect URI. Defaults to the current page URL without
   * its hash.
   */
  redirectUri?: string;
  /**
   * Base localStorage key for remote records. The stored key is
   * `<storageKey>:<accountId>` so each local account keeps its own
   * remotes; switching accounts keeps them, signing out discards
   * them. Defaults to "barrelbackend-remotestorage-remotes".
   */
  storageKey?: string;
}

export interface RemoteStorageRemoteInfo {
  address: string;
  href: string;
  connected: boolean;
  storageApi?: string;
}

interface RemoteRecord {
  address: string;
  href: string;
  storageApi?: string;
  token: string | null;
  refreshToken?: string | null;
  tokenURL?: string | null;
  clientId?: string | null;
  authURL?: string | null;
  authorizationURL?: string | null;
}

interface StorageInfo {
  href: string;
  storageApi?: string;
  authURL?: string;
  authorizationURL?: string;
  tokenURL?: string;
  pkceMethods?: string[];
}

interface PendingAuth {
  address: string;
  flow: "implicit" | "pkce";
  state: string;
  appState: string;
  codeVerifier?: string;
  tokenURL?: string;
  clientId?: string;
}

const DEFAULT_CATEGORY = "barrelbackend";
const DEFAULT_STORAGE_KEY = "barrelbackend-remotestorage-remotes";
const PENDING_KEY = "barrelbackend-remotestorage-pending";
const DISCOVERY_TIMEOUT_MS = 10000;
const MAX_LIST_DEPTH = 8;
// Folder listings walk one GET per folder; cache them briefly so
// repeated list/flush/pull bursts don't re-walk the tree.
const LISTING_CACHE_TTL_MS = 10000;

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
    // Storage unavailable; remotes stay in memory for this page.
  }
}

function storageRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore.
  }
}

function sessionGet(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function sessionSet(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // Session storage unavailable; OAuth fallback will fail loudly.
  }
}

function sessionRemove(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Ignore.
  }
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function sha256Base64Url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return base64Url(new Uint8Array(digest));
}

interface LocationSnapshot {
  href: string;
  origin: string;
  pathname: string;
  hash: string;
}

function currentLocation(): LocationSnapshot | null {
  try {
    const location = (globalThis as { window?: { location?: Location } })
      .window?.location;
    if (!location) return null;
    return {
      href: location.href,
      origin: location.origin,
      pathname: location.pathname,
      hash: location.hash,
    };
  } catch {
    return null;
  }
}

function replaceLocationUrl(href: string): void {
  try {
    const history = (
      globalThis as { window?: { history?: History } }
    ).window?.history;
    history?.replaceState?.(history.state, "", href);
  } catch {
    // History unavailable; the URL keeps its OAuth parameters.
  }
}

function navigateTo(href: string): void {
  const win = (globalThis as { window?: { location?: Location } }).window;
  if (!win?.location) {
    throw new Error(
      "RemoteStorage sign-in requires a browser environment",
    );
  }
  win.location.href = href;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  try {
    return await fetch(url, {
      ...init,
      signal: controller?.signal,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseWebFinger(body: unknown): StorageInfo {
  const links = (
    body as { links?: Array<{ rel?: string; href?: string; properties?: Record<string, unknown> }> }
  )?.links;
  if (!Array.isArray(links)) {
    throw new Error("WebFinger record has no links");
  }
  // Servers in the wild use different rels for the storage link:
  // ".../spec/1/storage" (rs.js docs) or
  // "http://tools.ietf.org/id/draft-dejong-remotestorage" (5apps).
  // Accept any rel mentioning remotestorage, preferring a
  // "/storage"-suffixed one when several are present.
  const candidates = links.filter(
    (item) => typeof item.rel === "string" && item.rel.includes("remotestorage"),
  );
  const link =
    candidates.find((item) => item.rel!.endsWith("/storage")) ??
    candidates[0];
  if (!link?.href) {
    throw new Error("WebFinger record has no remoteStorage link");
  }
  const properties = link.properties ?? {};
  const stringProp = (key: string): string | undefined => {
    const value = properties[key];
    return typeof value === "string" ? value : undefined;
  };
  const pkceRaw = properties["http://tools.ietf.org/html/rfc7636"];
  const pkceMethods = Array.isArray(pkceRaw)
    ? pkceRaw.filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    href: link.href,
    storageApi:
      stringProp("http://remotestorage.io/spec/version") ??
      (typeof link.rel === "string" ? link.rel : undefined),
    authURL:
      stringProp("http://tools.ietf.org/html/rfc6749#section-4.2") ??
      stringProp("auth-endpoint"),
    authorizationURL: stringProp(
      "http://tools.ietf.org/html/rfc6749#section-3.1",
    ),
    tokenURL: stringProp("http://tools.ietf.org/html/rfc6749#section-3.2"),
    pkceMethods,
  };
}

function parseWellKnown(body: unknown): StorageInfo {
  const parsed = body as {
    href?: string;
    storageApi?: string;
    version?: string;
    auth?: { endpoint?: string; method?: string };
  };
  if (!parsed?.href) {
    throw new Error("remotestorage discovery record has no href");
  }
  return {
    href: parsed.href,
    storageApi: parsed.storageApi ?? parsed.version,
    authURL: parsed.auth?.endpoint,
  };
}

function parseListing(body: unknown): Array<{
  name: string;
  isFolder: boolean;
  etag?: string;
}> {
  if (!body || typeof body !== "object") return [];
  const record = body as Record<string, unknown>;
  const items =
    record["@context"] ===
      "http://remotestorage.io/spec/folder-description" &&
    record.items !== null &&
    typeof record.items === "object"
      ? (record.items as Record<string, unknown>)
      : record;
  const result: Array<{ name: string; isFolder: boolean; etag?: string }> = [];
  for (const [name, value] of Object.entries(items)) {
    if (name === "@context") continue;
    // JSON-LD items carry an ETag object; legacy listings map
    // names to ETag strings directly.
    const etag =
      value !== null && typeof value === "object" && "ETag" in value
        ? String((value as { ETag?: unknown }).ETag ?? "")
        : typeof value === "string"
          ? value
          : undefined;
    result.push({
      name,
      isFolder: name.endsWith("/"),
      etag: etag || undefined,
    });
  }
  return result;
}

/**
 * File storage on one or more remoteStorage servers (self-hosted or
 * commercial; discovery is uniform via WebFinger). A single instance
 * manages every connected remote: writes fan out to all of them,
 * listings are unioned, reads take the first hit. No client
 * preregistration is needed: the OAuth client id is the app origin
 * and the scope is `{category}:rw`.
 *
 * Data lives under `/{category}/` with barrel's usual
 * `{appId}/{docId}/v{generation}/` layout beneath it (private
 * categories live directly under the storage root; only public
 * data carries a `/public/` prefix).
 */
export class RemoteStorageFileStorageProvider extends FileStorageProvider {
  readonly id = "remotestorage";
  private category: string;
  private clientIdOption: string | undefined;
  private redirectUriOption: string | undefined;
  private storageKeyBase: string;
  private remotes: RemoteRecord[] = [];
  private initialized = false;
  private boundAccountId: string | null = null;
  private lastError: string | null = null;
  private refreshPromises = new Map<string, Promise<boolean>>();
  private listingCache = new Map<
    string,
    { at: number; entries: FileListingEntry[] }
  >();

  constructor(options: RemoteStorageOptions = {}) {
    super();
    this.category = (options.category ?? DEFAULT_CATEGORY).trim();
    if (!this.category) {
      throw new Error("RemoteStorage category must not be empty");
    }
    this.clientIdOption = options.clientId;
    this.redirectUriOption = options.redirectUri;
    this.storageKeyBase =
      options.storageKey ?? DEFAULT_STORAGE_KEY;
    this.remotes = this.loadRemotes(null);
  }

  override attach(app: import("./barrel-app.js").BarrelBackendApp): void {
    super.attach(app);
    const active = app.getActiveAccount();
    this.boundAccountId = active?.id ?? null;
    this.remotes = this.loadRemotes(this.boundAccountId);
  }

  override async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (this.boundAccountId === null && this.app) {
      const active = this.app.getActiveAccount();
      this.boundAccountId = active?.id ?? null;
      this.remotes = this.loadRemotes(this.boundAccountId);
    }
    await this.completeSignInFromRedirect().catch((error) => {
      this.lastError = error instanceof Error ? error.message : String(error);
      console.error("[barrel-yjs-backend] RemoteStorage sign-in failed:", error);
    });
  }

  override async onAccountChanged(
    account: AccountInfo | null,
    _previous: AccountInfo | null,
  ): Promise<void> {
    // Switching keeps the previous account's remotes on disk; adopt
    // the new account's set (possibly none) in memory.
    this.boundAccountId = account?.id ?? null;
    this.remotes = this.loadRemotes(this.boundAccountId);
    this.lastError = null;
  }

  override async onAccountSignedOut(account: AccountInfo): Promise<void> {
    storageRemove(this.scopedStorageKey(account.id));
    if (this.boundAccountId === account.id) {
      this.remotes = [];
      this.boundAccountId = null;
    }
  }

  async purgeAccountData(account: AccountInfo): Promise<void> {
    storageRemove(this.scopedStorageKey(account.id));
    if (this.boundAccountId === account.id) {
      this.remotes = [];
      this.boundAccountId = null;
    }
  }

  override isAvailable(): boolean {
    return this.connectedRemotes().length > 0;
  }

  isSignedIn(): boolean {
    return this.isAvailable();
  }

  getRemotes(): RemoteStorageRemoteInfo[] {
    return this.remotes.map((remote) => ({
      address: remote.address,
      href: remote.href,
      connected: Boolean(remote.token && remote.href),
      storageApi: remote.storageApi,
    }));
  }

  getLastError(): string | null {
    return this.lastError;
  }

  /**
   * Discover the storage for `address` and redirect to its OAuth
   * page. The page never resolves: the browser navigates away and
   * completeSignInFromRedirect() finishes the flow on return.
   */
  async connect(address: string): Promise<void> {
    const trimmed = address.trim();
    if (!/^[^@\s]+@[^@\s]+$/.test(trimmed)) {
      throw new Error(
        `Invalid storage address "${address}": expected user@host`,
      );
    }
    this.lastError = null;
    const info = await this.discover(trimmed);
    const existing = this.remotes.find(
      (remote) => remote.address === trimmed,
    );
    const record: RemoteRecord = {
      address: trimmed,
      href: info.href,
      storageApi: info.storageApi,
      token: existing?.token ?? null,
      refreshToken: existing?.refreshToken ?? null,
      tokenURL: info.tokenURL ?? existing?.tokenURL ?? null,
      clientId: existing?.clientId ?? null,
      authURL: info.authURL ?? existing?.authURL ?? null,
      authorizationURL:
        info.authorizationURL ?? existing?.authorizationURL ?? null,
    };
    if (existing) {
      this.remotes = this.remotes.map((remote) =>
        remote.address === trimmed ? record : remote,
      );
    } else {
      this.remotes = [...this.remotes, record];
    }
    this.saveRemotes();

    const redirectUri = this.resolveRedirectUri();
    const clientId = this.resolveClientId();
    const location = currentLocation();
    const appState = location
      ? location.hash.replace(/^#/, "")
      : "";
    const scope = `${this.category}:rw`;
    const state = base64Url(randomBytes(16));

    const usePkce = Boolean(
      info.authorizationURL && info.tokenURL && crypto?.subtle,
    );
    if (usePkce) {
      const verifier = base64Url(randomBytes(32));
      const challenge = await sha256Base64Url(verifier);
      sessionSet(
        PENDING_KEY,
        JSON.stringify({
          address: trimmed,
          flow: "pkce",
          state,
          appState,
          codeVerifier: verifier,
          tokenURL: info.tokenURL,
          clientId,
        } satisfies PendingAuth),
      );
      const url = new URL(info.authorizationURL!);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("scope", scope);
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      navigateTo(url.toString());
      await new Promise<void>(() => undefined);
      return;
    }

    if (info.authURL) {
      sessionSet(
        PENDING_KEY,
        JSON.stringify({
          address: trimmed,
          flow: "implicit",
          state: appState,
          appState,
        } satisfies PendingAuth),
      );
      const url = new URL(info.authURL);
      url.searchParams.set("response_type", "token");
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("scope", scope);
      if (appState) url.searchParams.set("state", appState);
      navigateTo(url.toString());
      await new Promise<void>(() => undefined);
      return;
    }

    this.lastError =
      "Storage server advertises no OAuth endpoint for this app";
    throw new Error(this.lastError);
  }

  /** Forget a remote (credentials and address). Remote data is kept. */
  disconnectRemote(address: string): void {
    this.remotes = this.remotes.filter(
      (remote) => remote.address !== address,
    );
    this.saveRemotes();
  }

  /**
   * Finish an OAuth redirect callback (implicit fragment token or
   * PKCE code in the query). No-ops on ordinary page loads; errors
   * are recorded in lastError instead of throwing so app startup
   * never fails because of a denied sign-in.
   */
  async completeSignInFromRedirect(): Promise<void> {
    const location = currentLocation();
    if (!location) return;
    let url: URL;
    try {
      url = new URL(location.href);
    } catch {
      return;
    }
    const fragment = new URLSearchParams(
      url.hash.replace(/^#/, ""),
    );
    const query = url.searchParams;
    const fragmentError = fragment.get("error");
    const queryError = query.get("error");
    if (!fragmentError && !queryError && !fragment.get("access_token") && !query.get("code")) {
      return;
    }

    const pending = this.loadPending();
    const fail = (message: string): void => {
      sessionRemove(PENDING_KEY);
      this.lastError = message;
      console.error(`[barrel-yjs-backend] RemoteStorage sign-in failed: ${message}`);
    };

    const error = fragmentError ?? queryError;
    if (error) {
      this.scrubCallbackUrl(url, fragmentError ? "fragment" : "query");
      fail(
        `Authorization failed: ${error}${
          query.get("error_description") ? ` (${query.get("error_description")})` : ""
        }`,
      );
      return;
    }

    const accessToken = fragment.get("access_token");
    if (accessToken) {
      const remote = this.remoteForCallback(pending);
      if (!remote) {
        this.scrubCallbackUrl(url, "fragment");
        fail("Authorization callback without a matching remote");
        return;
      }
      remote.token = accessToken;
      remote.refreshToken = null;
      remote.tokenURL = null;
      remote.clientId = null;
      sessionRemove(PENDING_KEY);
      this.saveRemotes();
      this.lastError = null;
      this.scrubCallbackUrl(url, "fragment", pending?.appState ?? fragment.get("state") ?? "");
      return;
    }

    const code = query.get("code");
    if (code) {
      if (!pending || pending.flow !== "pkce") {
        this.scrubCallbackUrl(url, "query");
        fail("Authorization code without a matching PKCE transaction");
        return;
      }
      if (query.get("state") !== pending.state) {
        this.scrubCallbackUrl(url, "query");
        fail("Authorization failed: state mismatch");
        return;
      }
      const remote = this.remotes.find(
        (item) => item.address === pending.address,
      );
      if (!remote || !pending.tokenURL) {
        this.scrubCallbackUrl(url, "query");
        fail("Authorization code without a matching remote");
        return;
      }
      try {
        const tokens = await this.exchangeCode(
          pending.tokenURL,
          pending.clientId ?? this.resolveClientId(),
          code,
          pending.codeVerifier ?? "",
        );
        remote.token = tokens.access_token;
        remote.refreshToken = tokens.refresh_token ?? null;
        remote.tokenURL = pending.tokenURL;
        remote.clientId = pending.clientId ?? this.resolveClientId();
        sessionRemove(PENDING_KEY);
        this.saveRemotes();
        this.lastError = null;
        this.scrubCallbackUrl(url, "query", pending.appState);
      } catch (exchangeError) {
        this.scrubCallbackUrl(url, "query");
        fail(
          exchangeError instanceof Error
            ? exchangeError.message
            : String(exchangeError),
        );
      }
    }
  }

  async read(path: string): Promise<Uint8Array> {
    let lastError: unknown = null;
    for (const remote of this.connectedRemotes()) {
      try {
        const response = await this.request(remote, {
          method: "GET",
          remotePath: this.toRemotePath(path),
        });
        if (response.status === 404) continue;
        if (!response.ok) {
          throw new Error(
            `RemoteStorage read failed (${response.status}) for ${path}`,
          );
        }
        return new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) throw lastError;
    throw new Error(`RemoteStorage file not found: ${path}`);
  }

  async list(folder: string): Promise<string[]> {
    const entries = await this.listEntries(folder);
    return entries.map((entry) => entry.path);
  }

  override async listEntries(
    folder: string,
  ): Promise<FileListingEntry[]> {
    const byPath = new Map<string, FileListingEntry>();
    for (const remote of this.connectedRemotes()) {
      const cacheKey = `${remote.address}:${folder}`;
      const cached = this.listingCache.get(cacheKey);
      let entries: FileListingEntry[];
      if (cached && Date.now() - cached.at < LISTING_CACHE_TTL_MS) {
        entries = cached.entries;
      } else {
        entries = [];
        await this.listRemote(remote, folder, 0, entries);
        this.listingCache.set(cacheKey, {
          at: Date.now(),
          entries,
        });
      }
      for (const entry of entries) {
        if (!byPath.has(entry.path)) byPath.set(entry.path, entry);
      }
    }
    return [...byPath.values()].sort((a, b) =>
      a.path.localeCompare(b.path),
    );
  }

  async put(path: string, data: Uint8Array): Promise<void> {
    const contentType = path.endsWith(".json")
      ? "application/json"
      : "application/octet-stream";
    const settled = await Promise.allSettled(
      this.connectedRemotes().map((remote) =>
        this.request(remote, {
          method: "PUT",
          remotePath: this.toRemotePath(path),
          contentType,
          body: new Uint8Array(data),
        }),
      ),
    );
    this.throwIfAnyRejected(settled, `put ${path}`);
    this.listingCache.clear();
  }

  async delete(path: string): Promise<void> {
    const settled = await Promise.allSettled(
      this.connectedRemotes().map(async (remote) => {
        const response = await this.request(remote, {
          method: "DELETE",
          remotePath: this.toRemotePath(path),
        });
        if (response.status === 404) return;
        if (!response.ok && response.status !== 204) {
          throw new Error(
            `RemoteStorage delete failed (${response.status}) for ${path}`,
          );
        }
      }),
    );
    this.throwIfAnyRejected(settled, `delete ${path}`);
    this.listingCache.clear();
  }

  override subscribeChanged(): (() => void) | null {
    // remoteStorage has no push channel; barrel relies on
    // open/pull/syncNow for this provider (same as Drive/Dropbox).
    return null;
  }

  override getStatus(
    _container: DocumentContainer,
  ): BackendSyncStatus | null {
    const connected = this.connectedRemotes();
    if (!connected.length) {
      return {
        status: "disconnected",
        detail: this.remotes.length
          ? `${this.remotes.length} remote(s), none connected`
          : "No remotes connected",
      };
    }
    return {
      status: "connected",
      detail: connected
        .map((remote) => remote.address)
        .join(", "),
    };
  }

  override getGlobalSettingsElement(): HTMLElement | null {
    const element = document.createElement(
      "barrel-remotestorage-settings",
    ) as HTMLElement & {
      provider?: RemoteStorageFileStorageProvider;
    };
    element.provider = this;
    return element;
  }

  private connectedRemotes(): RemoteRecord[] {
    return this.remotes.filter(
      (remote) => Boolean(remote.token && remote.href),
    );
  }

  private async discover(address: string): Promise<StorageInfo> {
    const host = address.split("@")[1];
    if (!host) {
      throw new Error(`Invalid storage address "${address}"`);
    }
    let lastError: unknown = null;
    // WebFinger on both schemes first: the /.well-known/remotestorage
    // fallback is absent on many servers (e.g. 5apps 404s it, and the
    // browser reports a noisy CORS error for that request).
    for (const scheme of ["https", "http"]) {
      try {
        const response = await fetchWithTimeout(
          `${scheme}://${host}/.well-known/webfinger?resource=acct:${encodeURIComponent(address)}`,
          { headers: { Accept: "application/jrd+json" } },
          DISCOVERY_TIMEOUT_MS,
        );
        if (response.ok) {
          return parseWebFinger(await response.json());
        }
        lastError = new Error(
          `WebFinger lookup failed (${response.status})`,
        );
      } catch (error) {
        lastError = error;
      }
    }
    for (const scheme of ["https", "http"]) {
      try {
        const response = await fetchWithTimeout(
          `${scheme}://${host}/.well-known/remotestorage?user_address=${encodeURIComponent(address)}`,
          {},
          DISCOVERY_TIMEOUT_MS,
        );
        if (response.ok) {
          return parseWellKnown(await response.json());
        }
        lastError = new Error(
          `remoteStorage discovery failed (${response.status})`,
        );
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(
      `Could not discover remoteStorage for ${address}: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  private async exchangeCode(
    tokenURL: string,
    clientId: string,
    code: string,
    codeVerifier: string,
  ): Promise<{
    access_token: string;
    refresh_token?: string;
  }> {
    const response = await fetchWithTimeout(
      tokenURL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          code,
          grant_type: "authorization_code",
          client_id: clientId,
          redirect_uri: this.resolveRedirectUri(),
          code_verifier: codeVerifier,
        }).toString(),
      },
      DISCOVERY_TIMEOUT_MS,
    );
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `RemoteStorage token exchange failed (${response.status}): ${detail}`,
      );
    }
    const data = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
    };
    if (!data.access_token) {
      throw new Error("RemoteStorage token exchange returned no access token");
    }
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
    };
  }

  private async request(
    remote: RemoteRecord,
    options: {
      method: string;
      remotePath: string;
      contentType?: string;
      body?: Uint8Array;
    },
  ): Promise<Response> {
    const doFetch = async (token: string): Promise<Response> => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
      };
      if (options.contentType) {
        headers["Content-Type"] = options.contentType;
      }
      return fetch(this.joinUrl(remote.href, options.remotePath), {
        method: options.method,
        headers,
        body: options.body as BodyInit | undefined,
      });
    };
    let response = await doFetch(remote.token!);
    if (response.status === 401) {
      const refreshed = await this.refreshRemote(remote);
      if (refreshed && remote.token) {
        response = await doFetch(remote.token);
      }
    }
    return response;
  }

  private refreshRemote(remote: RemoteRecord): Promise<boolean> {
    const key = remote.address;
    const existing = this.refreshPromises.get(key);
    if (existing) return existing;
    const attempt = (async (): Promise<boolean> => {
      if (!remote.refreshToken || !remote.tokenURL) return false;
      const refreshToken = remote.refreshToken;
      const tokenURL = remote.tokenURL;
      const clientId = remote.clientId ?? this.resolveClientId();
      try {
        const response = await fetchWithTimeout(
          tokenURL,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: refreshToken,
              client_id: clientId,
            }).toString(),
          },
          DISCOVERY_TIMEOUT_MS,
        );
        if (!response.ok) return false;
        const data = (await response.json()) as {
          access_token?: string;
          refresh_token?: string;
        };
        if (!data.access_token) return false;
        remote.token = data.access_token;
        if (data.refresh_token) {
          remote.refreshToken = data.refresh_token;
        }
        this.saveRemotes();
        return true;
      } catch {
        return false;
      }
    })();
    this.refreshPromises.set(key, attempt);
    void attempt.finally(() => {
      this.refreshPromises.delete(key);
    });
    return attempt;
  }

  private async listRemote(
    remote: RemoteRecord,
    folder: string,
    depth: number,
    result: FileListingEntry[],
  ): Promise<void> {
    if (depth > MAX_LIST_DEPTH) return;
    const folderRemotePath = `${this.toRemotePath(folder)}/`;
    const response = await this.request(remote, {
      method: "GET",
      remotePath: folderRemotePath,
    });
    if (response.status === 404) return;
    if (!response.ok) {
      throw new Error(
        `RemoteStorage list failed (${response.status}) for ${folder}`,
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(await response.text());
    } catch {
      throw new Error(
        `RemoteStorage folder listing is not JSON for ${folder}`,
      );
    }
    for (const item of parseListing(body)) {
      if (item.isFolder) {
        const childFolder = normalizePath(
          `${folder}/${item.name.replace(/\/+$/, "")}`,
        );
        await this.listRemote(remote, childFolder, depth + 1, result);
      } else {
        result.push({
          path: normalizePath(`${folder}/${item.name}`),
          etag: item.etag,
        });
      }
    }
  }

  private throwIfAnyRejected(
    settled: PromiseSettledResult<Response | void>[],
    action: string,
  ): void {
    const failures = settled.filter(
      (item): item is PromiseRejectedResult => item.status === "rejected",
    );
    if (failures.length) {
      const first = failures[0].reason;
      throw new Error(
        `RemoteStorage ${action} failed on ${failures.length} remote(s): ${
          first instanceof Error ? first.message : String(first)
        }`,
      );
    }
  }

  private toRemotePath(path: string): string {
    const normalized = normalizePath(path);
    const rest = normalized.startsWith("barrelbackend/")
      ? normalized.slice("barrelbackend/".length)
      : normalized;
    return `/${this.category}/${rest}`;
  }

  private joinUrl(href: string, remotePath: string): string {
    const base = href.replace(/\/+$/, "");
    const suffix = remotePath.startsWith("/") ? remotePath : `/${remotePath}`;
    return `${base}${suffix}`;
  }

  private resolveClientId(): string {
    if (this.clientIdOption) return this.clientIdOption;
    const location = currentLocation();
    if (location?.origin) return location.origin;
    throw new Error(
      "RemoteStorage OAuth requires a browser origin for the client id",
    );
  }

  private resolveRedirectUri(): string {
    if (this.redirectUriOption) return this.redirectUriOption;
    const location = currentLocation();
    if (!location) {
      throw new Error(
        "RemoteStorage OAuth requires a browser environment",
      );
    }
    return `${location.origin}${location.pathname}`;
  }

  private remoteForCallback(pending: PendingAuth | null): RemoteRecord | null {
    if (pending) {
      return (
        this.remotes.find((remote) => remote.address === pending.address) ??
        null
      );
    }
    const disconnected = this.remotes.filter((remote) => !remote.token);
    return disconnected.length === 1 ? disconnected[0] : null;
  }

  private scrubCallbackUrl(
    url: URL,
    source: "fragment" | "query",
    appState = "",
  ): void {
    if (source === "fragment") {
      url.hash = appState ? `#${appState}` : "";
    } else {
      for (const key of [
        "code",
        "state",
        "error",
        "error_description",
        "error_uri",
        "iss",
        "session_state",
      ]) {
        url.searchParams.delete(key);
      }
      url.hash = appState ? `#${appState}` : url.hash;
    }
    replaceLocationUrl(url.toString());
  }

  private loadPending(): PendingAuth | null {
    const raw = sessionGet(PENDING_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as PendingAuth;
    } catch {
      return null;
    }
  }

  private scopedStorageKey(accountId: string): string {
    return `${this.storageKeyBase}:${accountId}`;
  }

  private loadRemotes(accountId: string | null): RemoteRecord[] {
    const key = accountId
      ? this.scopedStorageKey(accountId)
      : this.storageKeyBase;
    const raw = storageGet(key);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as { remotes?: RemoteRecord[] };
      if (!Array.isArray(parsed.remotes)) return [];
      return parsed.remotes.filter(
        (remote) =>
          remote && typeof remote.address === "string" && typeof remote.href === "string",
      );
    } catch {
      return [];
    }
  }

  private saveRemotes(): void {
    const payload = JSON.stringify({ remotes: this.remotes });
    if (this.boundAccountId) {
      storageSet(this.scopedStorageKey(this.boundAccountId), payload);
    } else {
      storageSet(this.storageKeyBase, payload);
    }
  }
}
