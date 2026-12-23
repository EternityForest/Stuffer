import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BarrelBackendApp } from "./barrel-app.js";
import { MemoryFileStorageProvider } from "./file-storage.js";
import type { DocumentContainer } from "./document-container.js";
import { DropboxFileStorageProvider } from "./dropbox-provider.js";
import { RemoteStorageFileStorageProvider } from "./remotestorage-provider.js";
import { WebTorrentBackend } from "./webtorrent-backend.js";
import { IndexedDbBackend } from "./indexeddb-backend.js";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

class LocalStorageShim {
  private data = new Map<string, string>();

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, String(value));
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }

  clear(): void {
    this.data.clear();
  }
}

interface ClientContext {
  app: BarrelBackendApp;
  storage: LocalStorageShim;
}

/**
 * Seed an accounts index with one active account so document
 * operations run signed-in. Mirrors what first-run migration or
 * createAccount would persist.
 */
function seedAccount(
  storage: LocalStorageShim,
  accountId = "acct-1",
  name = "Default",
): void {
  storage.setItem(
    "test-app:accounts-v1",
    JSON.stringify({
      accounts: [
        { id: accountId, name, createdAt: "2026-01-01T00:00:00.000Z" },
      ],
      activeAccountId: accountId,
    }),
  );
}

async function as<T>(client: ClientContext, fn: () => Promise<T>): Promise<T> {
  const previous = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = client.storage;
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      (globalThis as { localStorage?: unknown }).localStorage = previous;
    }
  }
}

interface Setup {
  store: Map<string, Uint8Array>;
  clientA: ClientContext;
  clientB: ClientContext;
  migrationsA: { count: number };
  migrationsB: { count: number };
  changesA: { count: number };
}

/**
 * Controllable Date.now() for tests that exercise the one-minute
 * sync/pull rate limit: syncNow() and pullFromFiles() become no-ops
 * until the clock advances past SYNC_MIN_INTERVAL_MS.
 */
class TestClock {
  private nowMs = 1_750_000_000_000;
  private readonly spy = vi
    .spyOn(Date, "now")
    .mockImplementation(() => this.nowMs);

  advance(ms: number): void {
    this.nowMs += ms;
  }

  restore(): void {
    this.spy.mockRestore();
  }
}

function setup(): Setup {
  const store = new Map<string, Uint8Array>();
  const migrationsA = { count: 0 };
  const migrationsB = { count: 0 };
  const changesA = { count: 0 };
  const storageA = new LocalStorageShim();
  const storageB = new LocalStorageShim();
  seedAccount(storageA);
  seedAccount(storageB);
  const clientA: ClientContext = {
    storage: storageA,
    app: new BarrelBackendApp("test-app", {
      backends: [new MemoryFileStorageProvider(store)],
      onChange: () => {
        changesA.count += 1;
      },
      onMigration: () => {
        migrationsA.count += 1;
      },
    }),
  };
  const clientB: ClientContext = {
    storage: storageB,
    app: new BarrelBackendApp("test-app", {
      backends: [new MemoryFileStorageProvider(store)],
      onMigration: (oldDoc: Y.Doc, newDoc: Y.Doc) => {
        migrationsB.count += 1;
        const localOnly = oldDoc.getMap("test").get("localOnly");
        if (localOnly !== undefined) {
          newDoc.getMap("test").set("localOnly", localOnly);
        }
      },
    }),
  };
  return { store, clientA, clientB, migrationsA, migrationsB, changesA };
}

function setTitle(container: DocumentContainer, value: string): void {
  container.doc.getMap("test").set("title", value);
}

function getTitle(container: DocumentContainer): unknown {
  return container.doc.getMap("test").get("title");
}

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

describe("barrel-yjs-backend with a shared file store", () => {
  it("creates, flushes, lists, and opens a document on a second client", async () => {
    const { clientA, clientB, changesA } = setup();

    const containerA = await as(clientA, async () => {
      const container = await clientA.app.createDocument("Alpha", {
        id: "doc-1",
      });
      setTitle(container, "hello");
      await container.flush();
      return container;
    });
    expect(containerA.generation).toBe(1);
    expect(changesA.count).toBeGreaterThan(0);

    await as(clientB, async () => {
      const documents = await clientB.app.listDocuments();
      expect(documents).toContainEqual({
        id: "doc-1",
        name: "Alpha",
        createdAt: expect.any(String),
        generation: 1,
      });
      const containerB = await clientB.app.openDocument("doc-1");
      // Opening does not pull cloud contents; Sync Now loads them.
      await containerB.syncNow();
      expect(getTitle(containerB)).toBe("hello");
    });
  });

  it("propagates edits both ways via flush and syncNow", async () => {
    const { clientA, clientB } = setup();

    const containerA = await as(clientA, async () => {
      const container = await clientA.app.createDocument("Alpha", {
        id: "doc-1",
      });
      setTitle(container, "from-a");
      await container.flush();
      return container;
    });

    await as(clientB, async () => {
      const containerB = await clientB.app.openDocument("doc-1");
      await containerB.syncNow();
      expect(getTitle(containerB)).toBe("from-a");
      containerB.doc.getMap("test").set("other", "from-b");
      await containerB.flush();
    });

    await as(clientA, async () => {
      await containerA.syncNow();
      expect(containerA.doc.getMap("test").get("other")).toBe("from-b");
    });
  });

  it("seeds sync keys from the cloud document file on a fresh client", async () => {
    const { clientA, clientB, store } = setup();

    await as(clientA, async () => {
      const container = await clientA.app.createDocument("Alpha", {
        id: "doc-1",
      });
      await container.setSyncConfig({ syncKeys: ["key-123"] });
      await container.flush();
    });

    const documentJsonKey = [...store.keys()].find((key) =>
      key.endsWith("document.json"),
    );
    expect(documentJsonKey).toBeDefined();
    const parsed = JSON.parse(
      new TextDecoder().decode(store.get(documentJsonKey!)!),
    ) as { syncKeys: string[] };
    expect(parsed.syncKeys).toEqual(["key-123"]);

    await as(clientB, async () => {
      const containerB = await clientB.app.openDocument("doc-1");
      await containerB.syncNow();
      expect(containerB.syncKeys).toEqual(["key-123"]);
    });
  });

  it("compacts a generation folder with more than 128 files on flush", async () => {
    const { clientA, clientB, store } = setup();

    await as(clientA, async () => {
      const container = await clientA.app.createDocument("Alpha", {
        id: "doc-1",
      });
      for (let i = 0; i < 130; i++) {
        setTitle(container, `value-${i}`);
        await container.flush();
      }
      // Compaction already triggered during the loop once the folder
      // passed 128 files; the folder stays small afterwards.
      const updatesDuring = [...store.keys()].filter((key) =>
        key.endsWith(".upd"),
      );
      expect(updatesDuring.length).toBeLessThanOrEqual(5);

      setTitle(container, "final");
      await container.flush();
    });

    const updatesAfter = [...store.keys()].filter((key) =>
      key.endsWith(".upd"),
    );
    expect(updatesAfter.length).toBeLessThanOrEqual(5);

    await as(clientB, async () => {
      const containerB = await clientB.app.openDocument("doc-1");
      await containerB.syncNow();
      expect(getTitle(containerB)).toBe("final");
    });
  });

  it("migrates to a new generation and merges remote local-only content", async () => {
    const clock = new TestClock();
    try {
    const { clientA, clientB, store, migrationsA, migrationsB } = setup();

    const containerA = await as(clientA, async () => {
      const container = await clientA.app.createDocument("Alpha", {
        id: "doc-1",
      });
      container.doc.getMap("test").set("shared", "v1");
      await container.flush();
      return container;
    });

    const containerB = await as(clientB, async () => {
      const container = await clientB.app.openDocument("doc-1");
      await container.syncNow();
      expect(container.doc.getMap("test").get("shared")).toBe("v1");
      container.doc.getMap("test").set("localOnly", "from-b");
      return container;
    });

    await as(clientA, async () => {
      await containerA.migrateDocument();
    });
    expect(migrationsA.count).toBe(0);
    expect(containerA.generation).toBe(2);
    expect([...store.keys()].some((key) => key.includes("/v2/"))).toBe(true);
    expect([...store.keys()].some((key) => key.includes("/v1/"))).toBe(false);

    await as(clientB, async () => {
      // A second sync within a minute is a rate-limited no-op, so
      // advance the clock before expecting migration detection.
      clock.advance(61000);
      await containerB.syncNow();
    });
    expect(migrationsB.count).toBe(1);
    expect(containerB.generation).toBe(2);
    expect(containerB.doc.getMap("test").get("shared")).toBe("v1");
    expect(containerB.doc.getMap("test").get("localOnly")).toBe("from-b");
    expect(
      [...store.keys()].filter((key) => key.endsWith(".upd")).length,
    ).toBeGreaterThan(0);

    await as(clientA, async () => {
      await containerA.syncNow();
    });
    expect(migrationsA.count).toBe(0);
    expect(containerA.doc.getMap("test").get("shared")).toBe("v1");
    expect(containerA.doc.getMap("test").get("localOnly")).toBe("from-b");
    } finally {
      clock.restore();
    }
  });

  it("deletes every cloud file for a document", async () => {
    const { clientA, clientB, store } = setup();

    await as(clientA, async () => {
      const container = await clientA.app.createDocument("Alpha", {
        id: "doc-1",
      });
      setTitle(container, "hello");
      await container.flush();
      await clientA.app.deleteDocument("doc-1");
    });

    expect([...store.keys()].filter((key) => key.includes("doc-1"))).toEqual(
      [],
    );

    await as(clientB, async () => {
      const documents = await clientB.app.listDocuments();
      expect(documents).toEqual([]);
    });
  });
});

describe("discovery servers (no bundled trackers)", () => {
  it("defaults to no discovery servers on a fresh install", () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    const app = new BarrelBackendApp("test-app");
    expect(app.getGlobalAccountSettings().discoveryServers).toEqual([]);
  });

  it("ignores legacy v1 settings that synthesised default trackers", () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    storage.setItem(
      "test-app:account-settings-v1",
      JSON.stringify({
        webtorrentTrackers: ["wss://tracker.example.com"],
        flushIntervalMinutes: 9,
        localPersistence: true,
        backends: {},
      }),
    );
    storage.setItem(
      "test-app:document-settings-v1",
      JSON.stringify({ "doc-1": { syncKeys: ["legacy-key"] } }),
    );

    const app = new BarrelBackendApp("test-app");
    const settings = app.getGlobalAccountSettings();
    expect(settings.discoveryServers).toEqual([]);
    // The legacy key still exists but is never read (v2 keys only).
    expect(storage.getItem("test-app:account-settings-v1")).not.toBeNull();
    expect(app.getLocalSyncKeys("doc-1")).toEqual([]);
  });

  it("persists user-supplied discovery servers under the account-scoped v2 key", async () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    seedAccount(storage);
    const app = new BarrelBackendApp("test-app");
    await app.initialize();
    app.setGlobalAccountSettings({
      discoveryServers: ["wss://mine.example.com"],
    });
    expect(app.getGlobalAccountSettings().discoveryServers).toEqual([
      "wss://mine.example.com",
    ]);
    const raw = storage.getItem(
      "test-app:account:acct-1:account-settings-v2",
    );
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as Record<string, unknown>;
    expect(parsed.discoveryServers).toEqual(["wss://mine.example.com"]);
    expect(parsed.webtorrentTrackers).toBeUndefined();
    // Nothing is written to the legacy flat key any more.
    expect(storage.getItem("test-app:account-settings-v2")).toBeNull();
  });

  it("does not connect WebTorrent when no discovery servers are configured", async () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    seedAccount(storage);
    const backend = new WebTorrentBackend();
    const app = new BarrelBackendApp("test-app", { backends: [backend] });
    const container = await app.createDocument("Alpha", { id: "doc-1" });
    await container.setSyncConfig({ syncKeys: ["key-123"] });
    await backend.connect(container);
    expect(backend.getWebTorrentStatus(container).connected).toBe(false);
    expect(backend.getStatus(container)).toEqual({
      status: "disconnected",
      detail: "No discovery servers configured",
    });
  });
});

describe("DropboxFileStorageProvider (app folder)", () => {
  function installDropboxMock() {
    const calls: {
      url: string;
      method: string;
      headers: Record<string, string>;
      bodyText: string;
    }[] = [];
    const files = new Map<string, Uint8Array>([
      [
        "/barrelbackend/test-app/doc-1/v1/document.json",
        new TextEncoder().encode('{"stub":true}'),
      ],
      [
        "/barrelbackend/test-app/doc-1/v1/abc-123.upd",
        new Uint8Array([1, 2, 3]),
      ],
    ]);

    const fetchMock = async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      let bodyText = "";
      if (typeof init?.body === "string") bodyText = init.body;
      else if (init?.body instanceof Uint8Array) {
        bodyText = new TextDecoder().decode(init.body);
      }
      calls.push({ url, method: init?.method ?? "GET", headers, bodyText });

      const jsonResponse = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (url.endsWith("/files/list_folder")) {
        const body = JSON.parse(bodyText) as { path?: string };
        const prefix = body.path ?? "";
        const entries = [...files.keys()]
          .filter((key) => key.startsWith(prefix))
          .filter((key) => key !== prefix)
          .map((key) => ({
            ".tag": "file",
            path_display: key,
            name: key.split("/").pop(),
          }));
        return jsonResponse({ entries, has_more: false });
      }
      if (url.endsWith("/files/list_folder/continue")) {
        return jsonResponse({ entries: [], has_more: false });
      }
      if (url.endsWith("/files/download")) {
        const arg = JSON.parse(headers["dropbox-api-arg"]) as {
          path: string;
        };
        const data = files.get(arg.path);
        if (!data) {
          return jsonResponse(
            {
              error_summary: "path/not_found/.",
              error: { ".tag": "path", path: { ".tag": "not_found" } },
            },
            409,
          );
        }
        return new Response(new Uint8Array(data) as BodyInit, {
          status: 200,
        });
      }
      if (url.endsWith("/files/upload")) {
        const arg = JSON.parse(headers["dropbox-api-arg"]) as {
          path: string;
          mode?: string;
        };
        expect(arg.mode).toBe("overwrite");
        files.set(arg.path, new TextEncoder().encode(bodyText));
        return jsonResponse({ ".tag": "file", path_display: arg.path });
      }
      if (url.endsWith("/files/delete_v2")) {
        const body = JSON.parse(bodyText) as { path?: string };
        const existed = files.delete(body.path ?? "");
        if (!existed) {
          return jsonResponse(
            {
              error_summary: "path/not_found/.",
              error: { ".tag": "path", path: { ".tag": "not_found" } },
            },
            409,
          );
        }
        return jsonResponse({ ".tag": "deleted", metadata: {} });
      }
      if (url.endsWith("/users/get_current_account")) {
        return jsonResponse({ email: "user@example.com" });
      }
      return jsonResponse({ error_summary: "unknown" }, 404);
    };

    (globalThis as { fetch?: unknown }).fetch = fetchMock;
    return { calls, files };
  }

  function signedInProvider(storage: LocalStorageShim) {
    storage.setItem(
      "barrelbackend-dropbox-tokens",
      JSON.stringify({
        accessToken: "access-123",
        refreshToken: "refresh-456",
        expiresAt: Date.now() + 60 * 60 * 1000,
        accountEmail: "user@example.com",
      }),
    );
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    return new DropboxFileStorageProvider({
      clientId: "test-client-id",
      redirectUri: "http://localhost/",
    });
  }

  it("reports not-configured and signed-out states", () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;

    const unconfigured = new DropboxFileStorageProvider();
    expect(unconfigured.isConfigured()).toBe(false);
    expect(unconfigured.getStatus({} as DocumentContainer)).toEqual({
      status: "not-configured",
      detail: "No Dropbox app key",
    });

    const signedOut = new DropboxFileStorageProvider({
      clientId: "test-client-id",
      redirectUri: "http://localhost/",
    });
    expect(signedOut.isSignedIn()).toBe(false);
    expect(signedOut.getStatus({} as DocumentContainer)).toEqual({
      status: "signed-out",
      detail: "Sign in required",
    });
  });

  it("maps barrel paths to app-folder Dropbox paths for read/list/put/delete", async () => {
    const storage = new LocalStorageShim();
    const { calls } = installDropboxMock();
    const provider = signedInProvider(storage);
    expect(provider.isSignedIn()).toBe(true);

    const listed = await provider.list("barrelbackend/test-app");
    expect(listed).toEqual([
      "barrelbackend/test-app/doc-1/v1/abc-123.upd",
      "barrelbackend/test-app/doc-1/v1/document.json",
    ]);

    const data = await provider.read(
      "barrelbackend/test-app/doc-1/v1/document.json",
    );
    expect(new TextDecoder().decode(data)).toBe('{"stub":true}');

    await provider.put("barrelbackend/test-app/doc-1/v1/new.upd", new TextEncoder().encode("payload"));
    await provider.delete("barrelbackend/test-app/doc-1/v1/new.upd");
    // Deleting a missing file is idempotent, like the Drive provider.
    await provider.delete("barrelbackend/test-app/doc-1/v1/missing.upd");

    const download = calls.find((c) => c.url.endsWith("/files/download"));
    expect(download?.headers["dropbox-api-arg"]).toContain(
      "/barrelbackend/test-app/doc-1/v1/document.json",
    );
    const upload = calls.find((c) => c.url.endsWith("/files/upload"));
    expect(upload?.headers["dropbox-api-arg"]).toContain("overwrite");
    expect(upload?.headers.authorization).toBe("Bearer access-123");
  });

  it("keeps tokens in localStorage across instances until sign-out", async () => {
    const storage = new LocalStorageShim();
    installDropboxMock();
    storage.setItem(
      "barrelbackend-dropbox-tokens",
      JSON.stringify({
        accessToken: "access-123",
        refreshToken: "refresh-456",
        expiresAt: Date.now() + 60 * 60 * 1000,
        accountEmail: "user@example.com",
      }),
    );
    (globalThis as { localStorage?: unknown }).localStorage = storage;

    const first = new DropboxFileStorageProvider({
      clientId: "test-client-id",
      redirectUri: "http://localhost/",
    });
    expect(first.isSignedIn()).toBe(true);
    expect(first.getAccountEmail()).toBe("user@example.com");

    await first.signOut();
    expect(storage.getItem("barrelbackend-dropbox-tokens")).toBeNull();

    // new URLSearchParams is the only URL parsing available under the
    // default test environment; location is only touched by
    // completeSignInFromRedirect, which is a no-op in Node.
    (globalThis as { fetch?: unknown }).fetch = async () =>
      new Response("{}", { status: 200 });
    const second = new DropboxFileStorageProvider({
      clientId: "test-client-id",
      redirectUri: "http://localhost/",
    });
    expect(second.isSignedIn()).toBe(false);
  });
});

describe("local accounts (scoped storage)", () => {
  it("starts signed out on a totally fresh install and guards documents", async () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    const app = new BarrelBackendApp("test-app");
    await app.initialize();
    expect(app.getActiveAccount()).toBeNull();
    expect(app.getAccounts()).toEqual([]);
    await expect(app.createDocument("Nope")).rejects.toThrow(
      /No active account/,
    );
    await expect(app.listDocuments()).rejects.toThrow(/No active account/);
    expect(app.getGlobalAccountSettings().discoveryServers).toEqual([]);
    expect(() =>
      app.setGlobalAccountSettings({ discoveryServers: [] }),
    ).toThrow(/No active account/);
  });

  it("migrates legacy single-account data into a Default account on first run", async () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    storage.setItem(
      "test-app:account-settings-v2",
      JSON.stringify({
        discoveryServers: ["wss://mine.example.com"],
        flushIntervalMinutes: 7,
        localPersistence: true,
        backends: {},
      }),
    );
    storage.setItem(
      "test-app:document-settings-v2",
      JSON.stringify({ "doc-1": { syncKeys: ["key-legacy"] } }),
    );
    storage.setItem(
      "test-app:document-registry-v1",
      JSON.stringify({
        "doc-1": {
          id: "doc-1",
          name: "Alpha",
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 1,
        },
      }),
    );
    storage.setItem(
      "barrelbackend-dropbox-tokens",
      JSON.stringify({
        accessToken: "legacy-access",
        refreshToken: "legacy-refresh",
        expiresAt: Date.now() + 60 * 60 * 1000,
        accountEmail: "legacy@example.com",
      }),
    );

    const app = new BarrelBackendApp("test-app");
    await app.initialize();

    const active = app.getActiveAccount();
    expect(active?.name).toBe("Default");
    expect(app.getGlobalAccountSettings().discoveryServers).toEqual([
      "wss://mine.example.com",
    ]);
    expect(app.getLocalSyncKeys("doc-1")).toEqual(["key-legacy"]);
    const documents = await app.listDocuments();
    expect(documents.map((doc) => doc.id)).toEqual(["doc-1"]);

    // Scoped copies exist; legacy keys are left in place (copied,
    // not moved) as a fallback.
    const scopedTokens = storage.getItem(
      `barrelbackend-dropbox-tokens:${active!.id}`,
    );
    expect(scopedTokens).toContain("legacy-access");
    expect(storage.getItem("barrelbackend-dropbox-tokens")).toContain(
      "legacy-access",
    );
    expect(
      storage.getItem(
        `test-app:account:${active!.id}:account-settings-v2`,
      ),
    ).not.toBeNull();
  });

  it("scopes settings, sync keys, and registry per account", async () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    const app = new BarrelBackendApp("test-app");
    await app.initialize();
    const work = await app.createAccount("Work");
    // First account created while signed out becomes active.
    expect(app.getActiveAccount()?.id).toBe(work.id);
    app.setGlobalAccountSettings({
      discoveryServers: ["wss://work.example.com"],
    });
    app.saveLocalSyncKeys("doc-1", ["work-key"]);
    const container = await app.createDocument("Alpha", { id: "doc-1" });

    const personal = await app.createAccount("Personal");
    // Creating a second account does not switch away from Work.
    expect(app.getActiveAccount()?.name).toBe("Work");
    await app.switchAccount(personal.id);

    expect(app.getActiveAccount()?.name).toBe("Personal");
    expect(app.getGlobalAccountSettings().discoveryServers).toEqual([]);
    expect(app.getLocalSyncKeys("doc-1")).toEqual([]);
    expect(await app.listDocuments()).toEqual([]);
    // The Work container was closed by the switch.
    expect(app.getOpenedDocument("doc-1")).toBeNull();
    expect(container.id).toBe("doc-1");

    await app.switchAccount(work.id);
    expect(app.getGlobalAccountSettings().discoveryServers).toEqual([
      "wss://work.example.com",
    ]);
    expect(app.getLocalSyncKeys("doc-1")).toEqual(["work-key"]);
    expect((await app.listDocuments()).map((doc) => doc.id)).toEqual([
      "doc-1",
    ]);
  });

  it("keeps Dropbox credentials on switch, revokes only on sign-out", async () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    const { calls } = installDropboxForAccounts(storage);
    const provider = new DropboxFileStorageProvider({
      clientId: "test-client-id",
      redirectUri: "http://localhost/",
    });
    const app = new BarrelBackendApp("test-app", { backends: [provider] });
    await app.initialize();
    const work = await app.createAccount("Work");
    expect(app.getActiveAccount()?.id).toBe(work.id);

    storage.setItem(
      `barrelbackend-dropbox-tokens:${work.id}`,
      JSON.stringify({
        accessToken: "work-access",
        refreshToken: "work-refresh",
        expiresAt: Date.now() + 60 * 60 * 1000,
        accountEmail: "work@example.com",
      }),
    );
    await provider.onAccountChanged?.(work, null);
    expect(provider.isSignedIn()).toBe(true);

    const personal = await app.createAccount("Personal");
    await app.switchAccount(personal.id);
    // Previous account's tokens are kept on disk, inactive here.
    expect(provider.isSignedIn()).toBe(false);
    expect(
      storage.getItem(`barrelbackend-dropbox-tokens:${work.id}`),
    ).toContain("work-access");
    expect(
      calls.some((call) => call.url.endsWith("/oauth2/token/revoke")),
    ).toBe(false);

    // Switching back restores the Work sign-in without re-auth.
    await app.switchAccount(work.id);
    expect(provider.isSignedIn()).toBe(true);
    expect(provider.getAccountEmail()).toBe("work@example.com");

    // Explicit sign-out revokes and deletes the Work bundle.
    await app.signOutAccount();
    expect(app.getActiveAccount()).toBeNull();
    expect(provider.isSignedIn()).toBe(false);
    expect(
      storage.getItem(`barrelbackend-dropbox-tokens:${work.id}`),
    ).toBeNull();
    expect(
      calls.some((call) => call.url.endsWith("/oauth2/token/revoke")),
    ).toBe(true);
  });

  it("fires onSignOut before onAccountChanged and refuses to strand the last account", async () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    const events: string[] = [];
    const app = new BarrelBackendApp("test-app", {
      onSignOut: (previous) => {
        events.push(`signOut:${previous?.name}`);
      },
      onAccountChanged: (account, previous) => {
        events.push(
          `changed:${previous?.name}->${account?.name ?? "signed-out"}`,
        );
      },
    });
    await app.initialize();
    const work = await app.createAccount("Work");
    await app.createAccount("Personal");
    events.length = 0;

    await app.signOutAccount();
    expect(events).toEqual([
      "signOut:Work",
      "changed:Work->signed-out",
    ]);
    expect(app.getActiveAccount()).toBeNull();

    // Renaming works by id while signed out.
    const renamed = await app.renameAccount(work.id, "Job");
    expect(renamed.name).toBe("Job");

    // Signing back in works, then the last-account guard applies
    // once only one account remains.
    await app.switchAccount(work.id);
    await app.deleteAccount(
      app.getAccounts().find((account) => account.name === "Personal")!.id,
    );
    await expect(app.signOutAccount()).rejects.toThrow(/only account/);
    await expect(app.deleteAccount(work.id)).rejects.toThrow(/only account/);
  });

  it("does not delete the active account without signing out first", async () => {
    const storage = new LocalStorageShim();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    const app = new BarrelBackendApp("test-app");
    await app.initialize();
    const work = await app.createAccount("Work");
    await app.createAccount("Personal");
    await expect(app.deleteAccount(work.id)).rejects.toThrow(/Sign out/);
    await app.signOutAccount();
    await app.deleteAccount(work.id);
    expect(app.getAccounts().map((account) => account.name)).toEqual([
      "Personal",
    ]);
    expect(
      storage.getItem(
        `test-app:account:${work.id}:account-settings-v2`,
      ),
    ).toBeNull();
  });
});

/** Minimal fetch stub for account-scoped Dropbox tests. */
function installDropboxForAccounts(storage: LocalStorageShim) {
  const calls: { url: string; method: string; headers: Record<string, string>; bodyText: string }[] = [];
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  (globalThis as { fetch?: unknown }).fetch = async (
    input: unknown,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const bodyText =
      typeof init?.body === "string"
        ? init.body
        : init?.body instanceof Uint8Array
          ? new TextDecoder().decode(init.body)
          : "";
    calls.push({ url, method: init?.method ?? "GET", headers, bodyText });
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (url.endsWith("/oauth2/token/revoke")) return json({});
    if (url.endsWith("/users/get_current_account")) {
      return json({ email: "work@example.com" });
    }
    return json({ error_summary: "unknown" }, 404);
  };
  return { calls };
}

describe("migration with Dropbox (missing-folder 409s)", () => {
  /**
   * Minimal Dropbox API fake faithful to real semantics:
   * list_folder 409s on missing folders, listings are recursive,
   * uploads create parent folders, bodies round-trip as bytes.
   */
  function installDropboxFolderMock() {
    const files = new Map<string, Uint8Array>();
    const folders = new Set<string>();

    const normalize = (path: string): string =>
      path.replace(/^\/+/, "").replace(/\/+$/, "");

    const ensureParents = (path: string): void => {
      const parts = normalize(path).split("/").filter(Boolean);
      let current = "";
      for (const part of parts.slice(0, -1)) {
        current = current ? `${current}/${part}` : part;
        folders.add(current);
      }
    };

    const folderExists = (path: string): boolean => {
      const folder = normalize(path);
      if (!folder) return true;
      if (folders.has(folder)) return true;
      for (const key of files.keys()) {
        if (key.startsWith(`${folder}/`)) return true;
      }
      return false;
    };

    const notFound = () =>
      new Response(
        JSON.stringify({
          error_summary: "path/not_found/",
          error: { ".tag": "path", path: { ".tag": "not_found" } },
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    (globalThis as { fetch?: unknown }).fetch = async (
      input: unknown,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const arg = headers["dropbox-api-arg"]
        ? (JSON.parse(headers["dropbox-api-arg"]) as { path?: string })
        : {};
      const bodyText =
        typeof init?.body === "string" ? init.body : "";

      if (url.endsWith("/files/list_folder/continue")) {
        return json({ entries: [], has_more: false });
      }
      if (url.endsWith("/files/list_folder")) {
        const body = JSON.parse(bodyText) as { path?: string };
        const folder = normalize(body.path ?? "");
        if (!folderExists(folder)) return notFound();
        const prefix = folder;
        const entries = [...files.keys()]
          .filter((key) => key === prefix || key.startsWith(`${prefix}/`))
          .filter((key) => key !== prefix)
          .map((key) => ({
            ".tag": "file",
            path_display: `/${key}`,
            path_lower: `/${key}`,
            name: key.split("/").pop(),
          }));
        return json({ entries, has_more: false });
      }
      if (url.endsWith("/files/download")) {
        const data = files.get(normalize(arg.path ?? ""));
        if (!data) return notFound();
        return new Response(new Uint8Array(data) as BodyInit, {
          status: 200,
        });
      }
      if (url.endsWith("/files/upload")) {
        const path = normalize(arg.path ?? "");
        const bytes =
          init?.body instanceof Uint8Array
            ? new Uint8Array(init.body)
            : new Uint8Array(await (init?.body as ArrayBuffer));
        files.set(path, bytes);
        ensureParents(path);
        return json({ ".tag": "file", path_display: `/${path}` });
      }
      if (url.endsWith("/files/delete_v2")) {
        const body = JSON.parse(bodyText) as { path?: string };
        if (!files.delete(normalize(body.path ?? ""))) return notFound();
        return json({ ".tag": "deleted", metadata: {} });
      }
      if (url.endsWith("/users/get_current_account")) {
        return json({ email: "user@example.com" });
      }
      return json({ error_summary: "unknown" }, 404);
    };
    return { files };
  }

  function dropboxApp(
    storage: LocalStorageShim,
    options: { signedIn: boolean },
  ): { app: BarrelBackendApp; provider: DropboxFileStorageProvider } {
    seedAccount(storage);
    if (options.signedIn) {
      storage.setItem(
        "barrelbackend-dropbox-tokens:acct-1",
        JSON.stringify({ accessToken: "access-123" }),
      );
    }
    const provider = new DropboxFileStorageProvider({
      clientId: "test-client-id",
      redirectUri: "http://localhost/",
    });
    const app = new BarrelBackendApp("test-app", { backends: [provider] });
    return { app, provider };
  }

  function populateStufferShape(container: DocumentContainer): void {
    const doc = container.doc;
    doc.getMap("metadata").set("name", "My Workspace");
    const objects = doc.getMap("objects") as Y.Map<Y.Map<unknown>>;
    const item = new Y.Map<unknown>();
    item.set("title", "Hammer");
    item.set("createdAt", "2026-01-01T00:00:00.000Z");
    item.set("contents", new Y.Map());
    objects.set("item-1", item);
    doc.getMap("tagAliases");
    doc.getMap("categories");
  }

  function readStufferShape(doc: Y.Doc): {
    name: unknown;
    objectCount: number;
  } {
    const objects = doc.getMap("objects") as Y.Map<Y.Map<unknown>>;
    return {
      name: doc.getMap("metadata").get("name"),
      objectCount: objects.size,
    };
  }

  it("flush writes update files even when the cloud folder does not exist yet", async () => {
    const { files } = installDropboxFolderMock();
    const storage = new LocalStorageShim();
    const { app } = dropboxApp(storage, { signedIn: true });

    await as({ app, storage } as ClientContext, async () => {
      const container = await app.createDocument("My Workspace", {
        id: "doc-1",
      });
      populateStufferShape(container);
      await container.flush();
      const written = [...files.keys()].filter((key) =>
        key.endsWith(".upd"),
      );
      expect(written.length).toBeGreaterThan(0);
      expect(
        container.getSyncStatus().backends["dropbox"]?.status,
      ).not.toBe("error");
    });
  });

  it("migrate preserves contents when the old cloud folder is missing", async () => {
    const { files } = installDropboxFolderMock();
    const storage = new LocalStorageShim();
    const { app } = dropboxApp(storage, { signedIn: true });

    await as({ app, storage } as ClientContext, async () => {
      const container = await app.createDocument("My Workspace", {
        id: "doc-1",
      });
      populateStufferShape(container);
      // No flush first: the v1 cloud folder does not exist at all.
      await container.migrateDocument();
      expect(container.generation).toBe(2);
      expect(readStufferShape(container.doc)).toEqual({
        name: "My Workspace",
        objectCount: 1,
      });
      const keys = [...files.keys()];
      expect(keys.some((key) => key.includes("/v2/"))).toBe(true);
      expect(keys.some((key) => key.includes("/v1/"))).toBe(false);
    });
  });

  it("a fresh device loads migrated contents from the cloud", async () => {
    const { files } = installDropboxFolderMock();
    void files;
    const storageA = new LocalStorageShim();
    const { app: appA } = dropboxApp(storageA, { signedIn: true });

    await as({ app: appA, storage: storageA } as ClientContext, async () => {
      const container = await appA.createDocument("My Workspace", {
        id: "doc-1",
      });
      populateStufferShape(container);
      await container.flush();
      await container.migrateDocument();
      await appA.closeDocument("doc-1");
    });

    const storageB = new LocalStorageShim();
    const { app: appB } = dropboxApp(storageB, { signedIn: true });
    await as({ app: appB, storage: storageB } as ClientContext, async () => {
      const reopened = await appB.openDocument("doc-1");
      await reopened.syncNow();
      expect(reopened.generation).toBe(2);
      expect(readStufferShape(reopened.doc)).toEqual({
        name: "My Workspace",
        objectCount: 1,
      });
      await appB.closeDocument("doc-1");
    });
  });

  it("skips a signed-out Dropbox provider so local migration still works", async () => {
    installDropboxFolderMock();
    const storage = new LocalStorageShim();
    const { app, provider } = dropboxApp(storage, { signedIn: false });

    expect(provider.isSignedIn()).toBe(false);
    expect(app.getFileProviders()).toEqual([]);
    await as({ app, storage } as ClientContext, async () => {
      const container = await app.createDocument("My Workspace", {
        id: "doc-1",
      });
      populateStufferShape(container);
      await container.migrateDocument();
      expect(container.generation).toBe(2);
      expect(readStufferShape(container.doc).objectCount).toBe(1);
    });
  });
});

describe("migration keeps the replaced Y.Doc working (mirror)", () => {
  it("held old doc reads contents and stays in sync both ways", async () => {
    const { clientA } = setup();

    await as(clientA, async () => {
      const container = await clientA.app.createDocument("Alpha", {
        id: "doc-1",
      });
      setTitle(container, "before");
      const held = container.doc;
      let heldUpdates = 0;
      held.on("update", () => {
        heldUpdates += 1;
      });

      await container.migrateDocument();
      expect(container.generation).toBe(2);
      // The held (pre-migration) doc still exposes the contents.
      expect(held.getMap("test").get("title")).toBe("before");

      // Edits through the live doc reach holders of the old doc.
      setTitle(container, "after");
      expect(held.getMap("test").get("title")).toBe("after");
      expect(heldUpdates).toBeGreaterThan(0);

      // Edits through the held doc reach the live doc and mark it dirty.
      held.getMap("test").set("viaHeld", "yes");
      expect(container.doc.getMap("test").get("viaHeld")).toBe("yes");
      expect(container.isDirty()).toBe(true);
    });
  });
});

describe("IndexedDB persistence across migration", () => {
  const previousIndexedDB = (globalThis as { indexedDB?: unknown }).indexedDB;
  const previousKeyRange = (globalThis as { IDBKeyRange?: unknown })
    .IDBKeyRange;

  function installFakeIndexedDB(): IDBFactory {
    const factory = new IDBFactory();
    (globalThis as { indexedDB?: unknown }).indexedDB = factory;
    (globalThis as { IDBKeyRange?: unknown }).IDBKeyRange = IDBKeyRange;
    return factory;
  }

  afterEach(() => {
    if (previousIndexedDB === undefined) {
      delete (globalThis as { indexedDB?: unknown }).indexedDB;
    } else {
      (globalThis as { indexedDB?: unknown }).indexedDB = previousIndexedDB;
    }
    if (previousKeyRange === undefined) {
      delete (globalThis as { IDBKeyRange?: unknown }).IDBKeyRange;
    } else {
      (globalThis as { IDBKeyRange?: unknown }).IDBKeyRange =
        previousKeyRange;
    }
  });

  it("contents survive migrate + close + reopen with a new app instance", async () => {
    installFakeIndexedDB();
    const store = new Map<string, Uint8Array>();
    const storage = new LocalStorageShim();
    seedAccount(storage);

    const makeApp = () =>
      new BarrelBackendApp("test-app", {
        backends: [
          new IndexedDbBackend({ dbNamePrefix: "test-workspace-" }),
          new MemoryFileStorageProvider(store),
        ],
      });

    const app = makeApp();
    await as({ app, storage } as ClientContext, async () => {
      const container = await app.createDocument("Alpha", { id: "doc-1" });
      container.doc.getMap("test").set("title", "persisted");
      await container.flush();
      await container.migrateDocument();
      expect(getTitle(container)).toBe("persisted");
      await app.closeDocument("doc-1");
    });

    const app2 = makeApp();
    await as({ app: app2, storage } as ClientContext, async () => {
      const reopened = await app2.openDocument("doc-1");
      expect(reopened.generation).toBe(2);
      expect(getTitle(reopened)).toBe("persisted");
      await app2.closeDocument("doc-1");
    });
  });
});

describe("listDocuments cache options", () => {
  class CountingFileStorageProvider extends MemoryFileStorageProvider {
    listCalls = 0;
    override async list(folder: string): Promise<string[]> {
      this.listCalls += 1;
      return super.list(folder);
    }
  }

  it("forceRefresh re-walks; default and allowStale serve the persisted cache", async () => {
    const store = new Map<string, Uint8Array>();
    const provider = new CountingFileStorageProvider(store);
    const storage = new LocalStorageShim();
    seedAccount(storage);
    const app = new BarrelBackendApp("test-app", { backends: [provider] });
    const client = { app, storage } as ClientContext;

    await as(client, async () => {
      const container = await app.createDocument("Alpha", { id: "doc-1" });
      container.doc.getMap("test").set("title", "one");
      await container.flush();

      await app.listDocuments();
      const afterFirst = provider.listCalls;
      expect(afterFirst).toBeGreaterThan(0);

      // The cache is served without any cloud walk, regardless of
      // age, until an explicit refresh.
      await app.listDocuments();
      expect(provider.listCalls).toBe(afterFirst);
      await app.listDocuments({ allowStale: true });
      expect(provider.listCalls).toBe(afterFirst);

      // forceRefresh bypasses the cache.
      await app.listDocuments({ forceRefresh: true });
      expect(provider.listCalls).toBeGreaterThan(afterFirst);

      // The list is persisted in localStorage...
      const raw = storage.getItem(
        "test-app:account:acct-1:document-list-cache-v1",
      );
      expect(raw).toContain("doc-1");

      // ...so a fresh app instance (page reload) serves it with no
      // cloud requests at all.
      const freshProvider = new CountingFileStorageProvider(store);
      const freshApp = new BarrelBackendApp("test-app", {
        backends: [freshProvider],
      });
      const freshClient = { app: freshApp, storage } as ClientContext;
      await as(freshClient, async () => {
        const restored = await freshApp.listDocuments();
        expect(restored.map((doc) => doc.id)).toEqual(["doc-1"]);
        expect(freshProvider.listCalls).toBe(0);
      });
    });
  });
});

describe("listDocuments caching and single-walk discovery", () => {
  class CountingFileStorageProvider extends MemoryFileStorageProvider {
    listCalls = 0;
    override async list(folder: string): Promise<string[]> {
      this.listCalls += 1;
      return super.list(folder);
    }
  }

  it("caches listDocuments and invalidates on create", async () => {
    const store = new Map<string, Uint8Array>();
    const provider = new CountingFileStorageProvider(store);
    const storage = new LocalStorageShim();
    seedAccount(storage);
    const app = new BarrelBackendApp("test-app", { backends: [provider] });
    const client = { app, storage } as ClientContext;

    await as(client, async () => {
      const container = await app.createDocument("Alpha", { id: "doc-1" });
      container.doc.getMap("test").set("title", "one");
      await container.flush();

      const before = provider.listCalls;
      const first = await app.listDocuments();
      expect(first.map((doc) => doc.id)).toEqual(["doc-1"]);
      const afterFirst = provider.listCalls;
      // One walk for the whole cloud listing (plus the document.json
      // reads), not one walk per document.
      expect(afterFirst - before).toBeLessThanOrEqual(1);

      const second = await app.listDocuments();
      expect(second.map((doc) => doc.id)).toEqual(["doc-1"]);
      expect(provider.listCalls).toBe(afterFirst);

      const other = await app.createDocument("Beta", { id: "doc-2" });
      other.doc.getMap("test").set("title", "two");
      await other.flush();
      const third = await app.listDocuments();
      expect(third.map((doc) => doc.id)).toEqual(["doc-1", "doc-2"]);
      expect(provider.listCalls).toBeGreaterThan(afterFirst);
    });
  });
});

describe("sync rate limiting (one minute)", () => {
  it("syncNow and pullFromFiles are no-ops until a minute passes", async () => {
    const clock = new TestClock();
    try {
      const { clientA, clientB } = setup();

      const containerA = await as(clientA, async () => {
        const container = await clientA.app.createDocument("Alpha", {
          id: "doc-1",
        });
        setTitle(container, "one");
        await container.flush();
        return container;
      });

      await as(clientB, async () => {
        const containerB = await clientB.app.openDocument("doc-1");
        await containerB.syncNow();
        expect(getTitle(containerB)).toBe("one");

        // Remote edits land in the cloud...
        await as(clientA, async () => {
          setTitle(containerA, "two");
          await containerA.flush();
        });

        // ...but a second sync within the minute is skipped entirely,
        // including the read-only pull.
        await containerB.syncNow();
        expect(getTitle(containerB)).toBe("one");
        await containerB.pullFromFiles();
        expect(getTitle(containerB)).toBe("one");

        // After the minute, sync pulls the new contents.
        clock.advance(61000);
        await containerB.syncNow();
        expect(getTitle(containerB)).toBe("two");
      });
    } finally {
      clock.restore();
    }
  });
});

describe("RemoteStorageFileStorageProvider", () => {
  interface StoredFile {
    data: Uint8Array;
    contentType: string;
    etag?: string;
  }

  /** Minimal remoteStorage server fake: WebFinger, OAuth token
   * endpoint, and the data API (GET/PUT/DELETE + JSON-LD listings). */
  class FakeRsServer {
    base: string;
    files = new Map<string, StoredFile>();
    pkce: boolean;
    rel: string;
    tokenValidFrom: string | null = null;
    refreshCount = 0;
    listingGets = 0;
    fileGets = 0;
    fileGetPaths: string[] = [];
    private etagSeq = 0;

    constructor(
      base: string,
      pkce = true,
      rel = "http://remotestorage.io/spec/1/storage",
    ) {
      this.base = base;
      this.pkce = pkce;
      this.rel = rel;
    }

    json(data: unknown, status = 200): Response {
      return new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }

    handle(url: string, init?: RequestInit): Response {
      const parsed = new URL(url);
      const method = init?.method ?? "GET";
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });

      if (parsed.pathname.endsWith("/.well-known/webfinger")) {
        const properties: Record<string, unknown> = {
          "http://tools.ietf.org/html/rfc6749#section-4.2": `${this.base}/oauth/auth`,
        };
        if (this.pkce) {
          properties["http://tools.ietf.org/html/rfc6749#section-3.1"] = `${this.base}/oauth/auth`;
          properties["http://tools.ietf.org/html/rfc6749#section-3.2"] = `${this.base}/oauth/token`;
          properties["http://tools.ietf.org/html/rfc7636"] = ["S256"];
        }
        return this.json({
          subject: parsed.searchParams.get("resource"),
          links: [
            {
              rel: this.rel,
              href: this.base,
              properties,
            },
          ],
        });
      }

      if (parsed.pathname.endsWith("/oauth/token") && method === "POST") {
        const form = new URLSearchParams(
          typeof init?.body === "string" ? init.body : "",
        );
        this.refreshCount += 1;
        if (form.get("grant_type") === "refresh_token") {
          return this.json({
            access_token: "token-refreshed",
            refresh_token: "refresh-2",
            token_type: "Bearer",
          });
        }
        return this.json({
          access_token: `token-${form.get("code")}`,
          refresh_token: "refresh-1",
          token_type: "Bearer",
        });
      }

      // Data API: requires a bearer token.
      const auth = headers.authorization ?? "";
      if (!auth.startsWith("Bearer ")) {
        return this.json({ error: "unauthorized" }, 401);
      }
      const token = auth.slice("Bearer ".length);
      if (this.tokenValidFrom !== null && token !== this.tokenValidFrom) {
        return this.json({ error: "stale token" }, 401);
      }

      // Data API paths are relative to the storage base href.
      const basePath = new URL(this.base).pathname.replace(/\/+$/, "");
      const path = parsed.pathname.startsWith(`${basePath}/`)
        ? parsed.pathname.slice(basePath.length)
        : parsed.pathname;
      if (method === "GET" && path.endsWith("/")) {
        this.listingGets += 1;
        const folder = path;
        const items: Record<string, unknown> = {};
        const childNames = new Set<string>();
        for (const key of this.files.keys()) {
          if (!key.startsWith(folder)) continue;
          const rest = key.slice(folder.length);
          const [head, ...tail] = rest.split("/");
          if (tail.length) {
            childNames.add(`${head}/`);
          } else {
            const stored = this.files.get(key)!;
            items[head] = {
              ETag: stored.etag ?? "etag-1",
              "Content-Length": stored.data.length,
              "Content-Type": stored.contentType,
            };
          }
        }
        for (const name of childNames) items[name] = true;
        if (!Object.keys(items).length) {
          return this.json({ error: "not found" }, 404);
        }
        return this.json({
          "@context": "http://remotestorage.io/spec/folder-description",
          items,
        });
      }
      if (method === "GET") {
        this.fileGets += 1;
        this.fileGetPaths.push(path);
        const stored = this.files.get(path);
        if (!stored) return this.json({ error: "not found" }, 404);
        return new Response(new Uint8Array(stored.data) as BodyInit, {
          headers: {
            "Content-Type": stored.contentType,
            ETag: stored.etag ?? "etag-1",
          },
        });
      }
      if (method === "PUT") {
        const bytes =
          init?.body instanceof Uint8Array
            ? new Uint8Array(init.body)
            : new Uint8Array(init?.body as ArrayBuffer);
        this.etagSeq += 1;
        this.files.set(path, {
          data: bytes,
          contentType: headers["content-type"] ?? "",
          etag: `etag-${this.etagSeq}`,
        });
        return new Response(null, {
          status: 201,
          headers: { ETag: `etag-${this.etagSeq}` },
        });
      }
      if (method === "DELETE") {
        if (!this.files.delete(path)) {
          return this.json({ error: "not found" }, 404);
        }
        return new Response(null, { status: 204 });
      }
      return this.json({ error: "unknown" }, 404);
    }
  }

  const servers = new Map<string, FakeRsServer>();
  const requestedUrls: string[] = [];
  let previousFetch: unknown;
  let previousWindow: unknown;
  let previousSessionStorage: unknown;
  let windowStub: {
    location: { href: string; origin: string; pathname: string; hash: string };
    history: { replaceState: (...args: unknown[]) => void };
    replaced: string[];
  };

  function setStubHref(href: string): void {
    const parsed = new URL(href);
    windowStub.location.href = parsed.toString();
    windowStub.location.origin = parsed.origin;
    windowStub.location.pathname = parsed.pathname;
    windowStub.location.hash = parsed.hash;
  }

  beforeEach(() => {
    servers.clear();
    requestedUrls.length = 0;
    previousFetch = (globalThis as { fetch?: unknown }).fetch;
    previousWindow = (globalThis as { window?: unknown }).window;
    previousSessionStorage = (globalThis as { sessionStorage?: unknown })
      .sessionStorage;
    windowStub = {
      location: {
        href: "https://app.example/index.html",
        origin: "https://app.example",
        pathname: "/index.html",
        hash: "",
      },
      history: {
        replaceState: (...args: unknown[]) => {
          const url = String(args[2] ?? "");
          windowStub.replaced.push(url);
          setStubHref(url);
        },
      },
      replaced: [],
    };
    (globalThis as { window?: unknown }).window = windowStub;
    (globalThis as { sessionStorage?: unknown }).sessionStorage =
      new LocalStorageShim();
    (globalThis as { fetch?: unknown }).fetch = async (
      input: unknown,
      init?: RequestInit,
    ) => {
      const url = String(input);
      requestedUrls.push(url);
      const origin = new URL(url).origin;
      const server = servers.get(origin);
      if (!server) {
        return new Response("no such server", { status: 404 });
      }
      return server.handle(url, init);
    };
  });

  afterEach(() => {
    if (previousFetch === undefined) {
      delete (globalThis as { fetch?: unknown }).fetch;
    } else {
      (globalThis as { fetch?: unknown }).fetch = previousFetch;
    }
    if (previousWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previousWindow;
    }
    if (previousSessionStorage === undefined) {
      delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
    } else {
      (globalThis as { sessionStorage?: unknown }).sessionStorage =
        previousSessionStorage;
    }
  });

  function registerServer(
    base: string,
    pkce = true,
    rel = "http://remotestorage.io/spec/1/storage",
    webfingerHost?: string,
  ): FakeRsServer {
    const server = new FakeRsServer(base, pkce, rel);
    servers.set(new URL(base).origin, server);
    if (webfingerHost) {
      servers.set(new URL(webfingerHost).origin, server);
    }
    return server;
  }

  function seedRemote(
    storage: LocalStorageShim,
    remotes: Array<Record<string, unknown>>,
  ): void {
    storage.setItem(
      "barrelbackend-remotestorage-remotes:acct-1",
      JSON.stringify({ remotes }),
    );
  }

  function makeProvider(
    storage: LocalStorageShim,
  ): RemoteStorageFileStorageProvider {
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    seedAccount(storage);
    const provider = new RemoteStorageFileStorageProvider({
      category: "test-cat",
    });
    provider.attach(
      new BarrelBackendApp("test-app", { backends: [provider] }),
    );
    return provider;
  }

  async function waitForLocation(predicate: () => boolean): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Timed out waiting for redirect");
  }

  it("data ops round-trip under the category path", async () => {
    const server = registerServer("https://storage-a.example/users/alice");
    const storage = new LocalStorageShim();
    seedRemote(storage, [
      {
        address: "alice@storage-a.example",
        href: server.base,
        token: "tok-a",
      },
    ]);
    const provider = makeProvider(storage);
    expect(provider.isAvailable()).toBe(true);

    const bytes = new Uint8Array([1, 2, 3, 4]);
    await provider.put("barrelbackend/test-app/doc-1/v1/x.upd", bytes);
    expect(
      server.files.has("/test-cat/test-app/doc-1/v1/x.upd"),
    ).toBe(true);
    expect(
      server.files.get("/test-cat/test-app/doc-1/v1/x.upd")
        ?.contentType,
    ).toBe("application/octet-stream");

    expect(
      await provider.read("barrelbackend/test-app/doc-1/v1/x.upd"),
    ).toEqual(bytes);
    await expect(
      provider.read("barrelbackend/test-app/doc-1/v1/missing.upd"),
    ).rejects.toThrow();

    await provider.put(
      "barrelbackend/test-app/doc-1/v1/document.json",
      new TextEncoder().encode("{}"),
    );
    expect(
      server.files.get("/test-cat/test-app/doc-1/v1/document.json")
        ?.contentType,
    ).toBe("application/json");
    expect(await provider.list("barrelbackend/test-app/doc-1/v1")).toEqual([
      "barrelbackend/test-app/doc-1/v1/document.json",
      "barrelbackend/test-app/doc-1/v1/x.upd",
    ]);
    expect(await provider.list("barrelbackend/nope")).toEqual([]);

    await provider.delete("barrelbackend/test-app/doc-1/v1/x.upd");
    expect(
      server.files.has("/test-cat/test-app/doc-1/v1/x.upd"),
    ).toBe(false);
    await provider.delete("barrelbackend/test-app/doc-1/v1/x.upd");
  });

  it("fans out to multiple remotes and reads the first hit", async () => {
    const serverA = registerServer("https://storage-a.example/users/alice");
    const serverB = registerServer("https://storage-b.example/users/alice");
    const storage = new LocalStorageShim();
    seedRemote(storage, [
      { address: "alice@storage-a.example", href: serverA.base, token: "tok-a" },
      { address: "alice@storage-b.example", href: serverB.base, token: "tok-b" },
    ]);
    const provider = makeProvider(storage);

    await provider.put(
      "barrelbackend/test-app/doc-1/v1/x.upd",
      new Uint8Array([9]),
    );
    expect(serverA.files.size).toBe(1);
    expect(serverB.files.size).toBe(1);

    // A file only on B shows up in the union listing and is readable.
    serverB.files.set("/test-cat/test-app/doc-1/v1/only-b.upd", {
      data: new Uint8Array([7]),
      contentType: "application/octet-stream",
    });
    expect(await provider.list("barrelbackend/test-app/doc-1/v1")).toEqual([
      "barrelbackend/test-app/doc-1/v1/only-b.upd",
      "barrelbackend/test-app/doc-1/v1/x.upd",
    ]);
    expect(
      await provider.read("barrelbackend/test-app/doc-1/v1/only-b.upd"),
    ).toEqual(new Uint8Array([7]));

    provider.disconnectRemote("alice@storage-b.example");
    expect(provider.getRemotes()).toHaveLength(1);
    await provider.put(
      "barrelbackend/test-app/doc-1/v1/y.upd",
      new Uint8Array([1]),
    );
    expect(
      serverA.files.has("/test-cat/test-app/doc-1/v1/y.upd"),
    ).toBe(true);
    expect(
      serverB.files.has("/test-cat/test-app/doc-1/v1/y.upd"),
    ).toBe(false);
  });

  it("refreshes the token on 401 and retries", async () => {
    const server = registerServer("https://storage-a.example/users/alice");
    server.tokenValidFrom = "token-refreshed";
    const storage = new LocalStorageShim();
    seedRemote(storage, [
      {
        address: "alice@storage-a.example",
        href: server.base,
        token: "token-stale",
        refreshToken: "refresh-1",
        tokenURL: `${server.base}/oauth/token`,
        clientId: "https://app.example",
      },
    ]);
    const provider = makeProvider(storage);
    server.files.set("/test-cat/test-app/doc-1/v1/x.upd", {
      data: new Uint8Array([5]),
      contentType: "application/octet-stream",
    });

    expect(
      await provider.read("barrelbackend/test-app/doc-1/v1/x.upd"),
    ).toEqual(new Uint8Array([5]));
    expect(server.refreshCount).toBeGreaterThan(0);
    const stored = JSON.parse(
      storage.getItem("barrelbackend-remotestorage-remotes:acct-1")!,
    ) as { remotes: Array<{ token: string; refreshToken: string }> };
    expect(stored.remotes[0].token).toBe("token-refreshed");
    expect(stored.remotes[0].refreshToken).toBe("refresh-2");
  });

  it("completes the implicit OAuth flow from the redirect fragment", async () => {
    registerServer("https://storage-a.example/users/alice", false);
    const storage = new LocalStorageShim();
    const provider = makeProvider(storage);

    const connecting = provider.connect("alice@storage-a.example");
    void connecting.catch(() => undefined);
    await waitForLocation(() =>
      windowStub.location.href.includes("/oauth/auth"),
    );
    const authUrl = new URL(windowStub.location.href);
    expect(authUrl.searchParams.get("response_type")).toBe("token");
    expect(authUrl.searchParams.get("client_id")).toBe("https://app.example");
    expect(authUrl.searchParams.get("scope")).toBe("test-cat:rw");

    setStubHref(
      "https://app.example/index.html#access_token=tok-implicit&scope=test-cat:rw",
    );
    await provider.completeSignInFromRedirect();
    expect(provider.getRemotes()).toEqual([
      expect.objectContaining({
        address: "alice@storage-a.example",
        connected: true,
      }),
    ]);
    expect(provider.getLastError()).toBeNull();
    expect(
      windowStub.replaced.some((url) => !url.includes("access_token")),
    ).toBe(true);
    expect(windowStub.location.hash).toBe("");
  });

  it("completes the PKCE code flow and stores the refresh token", async () => {
    registerServer("https://storage-a.example/users/alice", true);
    const storage = new LocalStorageShim();
    const provider = makeProvider(storage);

    const connecting = provider.connect("alice@storage-a.example");
    void connecting.catch(() => undefined);
    await waitForLocation(() =>
      windowStub.location.href.includes("/oauth/auth"),
    );
    const authUrl = new URL(windowStub.location.href);
    expect(authUrl.searchParams.get("response_type")).toBe("code");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const state = authUrl.searchParams.get("state")!;
    expect(state).toBeTruthy();

    setStubHref(`https://app.example/index.html?code=abc123&state=${state}`);
    await provider.completeSignInFromRedirect();
    expect(provider.getRemotes()).toEqual([
      expect.objectContaining({
        address: "alice@storage-a.example",
        connected: true,
      }),
    ]);
    const stored = JSON.parse(
      storage.getItem("barrelbackend-remotestorage-remotes:acct-1")!,
    ) as {
      remotes: Array<{
        token: string;
        refreshToken: string;
        tokenURL: string;
      }>;
    };
    expect(stored.remotes[0].token).toBe("token-abc123");
    expect(stored.remotes[0].refreshToken).toBe("refresh-1");
    expect(stored.remotes[0].tokenURL).toContain("/oauth/token");
    expect(windowStub.location.href).not.toContain("code=");
  });

  it("records OAuth denial instead of throwing", async () => {
    registerServer("https://storage-a.example/users/alice", true);
    const storage = new LocalStorageShim();
    const provider = makeProvider(storage);

    const connecting = provider.connect("alice@storage-a.example");
    void connecting.catch(() => undefined);
    await waitForLocation(() =>
      windowStub.location.href.includes("/oauth/auth"),
    );
    const authUrl = new URL(windowStub.location.href);
    const state = authUrl.searchParams.get("state")!;
    setStubHref(
      `https://app.example/index.html?error=access_denied&state=${state}`,
    );
    await provider.completeSignInFromRedirect();
    expect(provider.getLastError()).toContain("access_denied");
    expect(provider.isAvailable()).toBe(false);
  });

  it("flushes, migrates, and loads on a fresh app via the remote", async () => {
    const server = registerServer("https://storage-a.example/users/alice");
    const storageA = new LocalStorageShim();
    seedRemote(storageA, [
      { address: "alice@storage-a.example", href: server.base, token: "tok-a" },
    ]);
    seedAccount(storageA);
    const providerA = new RemoteStorageFileStorageProvider({
      category: "test-cat",
    });
    const appA = new BarrelBackendApp("test-app", { backends: [providerA] });

    await as({ app: appA, storage: storageA } as ClientContext, async () => {
      const container = await appA.createDocument("Alpha", { id: "doc-1" });
      container.doc.getMap("test").set("title", "hello");
      await container.flush();
      const written = [...server.files.keys()];
      expect(written.some((key) => key.endsWith(".upd"))).toBe(true);
      await container.migrateDocument();
      expect(container.generation).toBe(2);
      const afterMigrate = [...server.files.keys()];
      expect(afterMigrate.some((key) => key.includes("/v2/"))).toBe(true);
      expect(afterMigrate.some((key) => key.includes("/v1/"))).toBe(false);
      await appA.closeDocument("doc-1");
    });

    const storageB = new LocalStorageShim();
    seedRemote(storageB, [
      { address: "alice@storage-a.example", href: server.base, token: "tok-a" },
    ]);
    seedAccount(storageB);
    const providerB = new RemoteStorageFileStorageProvider({
      category: "test-cat",
    });
    const appB = new BarrelBackendApp("test-app", { backends: [providerB] });
    await as({ app: appB, storage: storageB } as ClientContext, async () => {
      const reopened = await appB.openDocument("doc-1");
      await reopened.syncNow();
      expect(reopened.generation).toBe(2);
      expect(getTitle(reopened)).toBe("hello");
      await appB.closeDocument("doc-1");
    });
  });

  it("is skipped entirely when no remote is connected", async () => {
    const storage = new LocalStorageShim();
    seedAccount(storage);
    const provider = new RemoteStorageFileStorageProvider({
      category: "test-cat",
    });
    const app = new BarrelBackendApp("test-app", { backends: [provider] });
    expect(app.getFileProviders()).toEqual([]);
    await as({ app, storage } as ClientContext, async () => {
      const container = await app.createDocument("Alpha", { id: "doc-1" });
      container.doc.getMap("test").set("title", "local only");
      await container.migrateDocument();
      expect(container.generation).toBe(2);
      expect(getTitle(container)).toBe("local only");
    });
  });

  it("caches folder listings and invalidates on write", async () => {
    const server = registerServer("https://storage-a.example/users/alice");
    const storage = new LocalStorageShim();
    seedRemote(storage, [
      { address: "alice@storage-a.example", href: server.base, token: "tok-a" },
    ]);
    const provider = makeProvider(storage);
    await provider.put(
      "barrelbackend/test-app/doc-1/v1/x.upd",
      new Uint8Array([1]),
    );

    const first = await provider.list("barrelbackend/test-app/doc-1/v1");
    expect(first).toEqual(["barrelbackend/test-app/doc-1/v1/x.upd"]);
    const afterFirst = server.listingGets;
    const second = await provider.list("barrelbackend/test-app/doc-1/v1");
    expect(second).toEqual(first);
    expect(server.listingGets).toBe(afterFirst);

    await provider.put(
      "barrelbackend/test-app/doc-1/v1/y.upd",
      new Uint8Array([2]),
    );
    const third = await provider.list("barrelbackend/test-app/doc-1/v1");
    expect(third).toEqual([
      "barrelbackend/test-app/doc-1/v1/x.upd",
      "barrelbackend/test-app/doc-1/v1/y.upd",
    ]);
    expect(server.listingGets).toBeGreaterThan(afterFirst);
  });

  it("second sync downloads no unchanged files (ETag cache)", async () => {
    const clock = new TestClock();
    try {
    const server = registerServer("https://storage-a.example/users/alice");
    const storageA = new LocalStorageShim();
    seedRemote(storageA, [
      { address: "alice@storage-a.example", href: server.base, token: "tok-a" },
    ]);
    seedAccount(storageA);
    const providerA = new RemoteStorageFileStorageProvider({
      category: "test-cat",
    });
    const appA = new BarrelBackendApp("test-app", { backends: [providerA] });
    let containerA: DocumentContainer | null = null;
    await as({ app: appA, storage: storageA } as ClientContext, async () => {
      containerA = await appA.createDocument("Alpha", { id: "doc-1" });
      containerA.doc.getMap("test").set("title", "one");
      await containerA.flush();
    });

    const storageB = new LocalStorageShim();
    seedRemote(storageB, [
      { address: "alice@storage-a.example", href: server.base, token: "tok-a" },
    ]);
    seedAccount(storageB);
    const providerB = new RemoteStorageFileStorageProvider({
      category: "test-cat",
    });
    const appB = new BarrelBackendApp("test-app", { backends: [providerB] });
    await as({ app: appB, storage: storageB } as ClientContext, async () => {
      const containerB = await appB.openDocument("doc-1");
      await containerB.syncNow();
      expect(getTitle(containerB)).toBe("one");
      const afterFirstSync = server.fileGets;
      expect(afterFirstSync).toBeGreaterThan(0);

      // Second sync: unchanged .upd files must be served from the
      // ETag cache. Only document.json (rewritten on every flush, so
      // its ETag legitimately changes) and B's own update file
      // (written by the first sync's flush, downloaded once) may
      // download.
      clock.advance(61000);
      await containerB.syncNow();
      for (const path of server.fileGetPaths.slice(afterFirstSync)) {
        if (path.endsWith("/document.json")) continue;
        expect(
          server.fileGetPaths.slice(0, afterFirstSync).includes(path),
        ).toBe(false);
      }

      // Another writer flushes a new update file (and document.json
      // gets a fresh ETag). The resync must download only those.
      await as({ app: appA, storage: storageA } as ClientContext, async () => {
        containerA!.doc.getMap("test").set("title", "two");
        await containerA!.flush();
      });
      const beforeResync = server.fileGets;
      clock.advance(61000);
      await containerB.syncNow();
      const downloadedPaths = server.fileGetPaths.slice(beforeResync);
      const previouslyDownloaded = new Set(
        server.fileGetPaths.slice(0, beforeResync),
      );
      // Nothing downloaded on resync was already downloaded before
      // (document.json excluded: it is rewritten on every flush, so
      // its ETag legitimately changes and it re-downloads).
      expect(downloadedPaths.length).toBeGreaterThan(0);
      for (const path of downloadedPaths) {
        if (path.endsWith("/document.json")) continue;
        expect(previouslyDownloaded.has(path)).toBe(false);
      }
      expect(getTitle(containerB)).toBe("two");
    });
    } finally {
      clock.restore();
    }
  });

  it("discovers 5apps-style WebFinger records (draft rel, implicit only)", async () => {
    registerServer(
      "https://storage.5apps.com/seventhseeker",
      false,
      "http://tools.ietf.org/id/draft-dejong-remotestorage",
      "https://5apps.com",
    );
    const storage = new LocalStorageShim();
    const provider = makeProvider(storage);

    const connecting = provider.connect("seventhseeker@5apps.com");
    void connecting.catch(() => undefined);
    await waitForLocation(() =>
      windowStub.location.href.includes("/oauth/auth"),
    );
    const authUrl = new URL(windowStub.location.href);
    expect(authUrl.searchParams.get("response_type")).toBe("token");
    // Discovery must not fall through to the CORS-blocked
    // /.well-known/remotestorage endpoint.
    expect(
      requestedUrls.some((url) => url.includes("/.well-known/remotestorage")),
    ).toBe(false);
    expect(
      requestedUrls.some((url) => url.includes("/.well-known/webfinger")),
    ).toBe(true);

    setStubHref(
      "https://app.example/index.html#access_token=tok-5apps&scope=test-cat:rw",
    );
    await provider.completeSignInFromRedirect();
    expect(provider.getRemotes()).toEqual([
      expect.objectContaining({
        address: "seventhseeker@5apps.com",
        href: "https://storage.5apps.com/seventhseeker",
        connected: true,
      }),
    ]);
    expect(provider.getLastError()).toBeNull();
  });
});

