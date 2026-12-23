import * as Y from "yjs";
import { generateItemId } from "./uuid.js";
import {
  generateID12Disambiguator,
  isValidID12Disambiguator,
} from "../utils/id12.js";
import { getSyncKeys } from "./local-settings.js";
import {
  BarrelBackendApp,
  DropboxFileStorageProvider,
  RemoteStorageFileStorageProvider,
  IndexedDbBackend,
  WebTorrentBackend,
  generateSyncKey,
  getWebRTCRetryDelay as frameworkRetryDelay,
} from "../barrel-yjs-backend/index.js";
import type {
  AccountInfo,
  DocumentContainer,
} from "../barrel-yjs-backend/index.js";
export type { AccountInfo } from "../barrel-yjs-backend/index.js";
import convert from "convert";

/**
 * Dispatched on `window` whenever the active local account
 * changes, signs out, or is created. Detail: { account, previous }.
 * The app shell listens for this to reset navigation.
 */
export const ACCOUNT_CHANGED_EVENT = "stuffer-account-changed";

function dispatchAccountChanged(
  account: AccountInfo | null,
  previous: AccountInfo | null,
): void {
  try {
    window.dispatchEvent(
      new CustomEvent(ACCOUNT_CHANGED_EVENT, {
        detail: { account, previous },
      }),
    );
  } catch {
    // headless/test environment without window
  }
}

// Stuffer's typed workspace API is a thin wrapper over the generic
// barrel-yjs-backend app. Workspace ids are preserved exactly.
// Local accounts scope each account's registry, settings, sync
// keys, IndexedDB bodies, and Dropbox tokens; existing
// single-account data is migrated into a "Default" account on
// first run (see BarrelBackendApp).
export const barrelBackendApp = new BarrelBackendApp("stuffer", {
  backends: [
    new IndexedDbBackend({ dbNamePrefix: "stuffer-workspace-" }),
    // Dropbox (app folder) file storage, enabled only when the host
    // build configures an app key. Tokens are scoped per local
    // account in localStorage; switching accounts keeps them,
    // signing out of an account revokes them.
    new DropboxFileStorageProvider({
      clientId: import.meta.env.VITE_DROPBOX_CLIENT_ID ?? "",
      redirectUri: import.meta.env.VITE_DROPBOX_REDIRECT_URI,
    }),
    // remoteStorage (self-hosted or commercial servers): no app
    // registration needed. Category isolates Stuffer's data from
    // other apps on the same server. Users connect remotes in
    // Account Settings; the provider stays skipped until at least
    // one remote is connected.
    new RemoteStorageFileStorageProvider({
      category: "cooperskeep-stuffer",
    }),
    new WebTorrentBackend(),
  ],
  registryStorageKey: "stuffer:workspace-registry",
  // Legacy per-workspace sync keys (pre-barrel local settings) are
  // only seeded into the migrated "Default" account so one
  // account's keys never leak into another account's documents.
  legacyDocumentSettingsReader: (documentId: string) => {
    const active = barrelBackendApp.getActiveAccount();
    if (!active || active.name !== "Default") {
      return { syncKeys: [] };
    }
    return { syncKeys: getSyncKeys(documentId) };
  },
  onSignOut: (previous) => {
    dispatchAccountChanged(null, previous);
  },
  onAccountChanged: (account, previous) => {
    dispatchAccountChanged(account, previous);
  },
});

export function getBarrelBackendApp(): BarrelBackendApp {
  return barrelBackendApp;
}

export function getActiveAccount(): AccountInfo | null {
  return barrelBackendApp.getActiveAccount();
}

export function getAccounts(): AccountInfo[] {
  return barrelBackendApp.getAccounts();
}

export function subscribeToAccountChanges(
  callback: (account: AccountInfo | null, previous: AccountInfo | null) => void,
): () => void {
  return barrelBackendApp.subscribeAccounts(callback);
}

export async function initializeYDoc(): Promise<void> {
  await barrelBackendApp.initialize();
}

export async function getDocumentContainer(
  workspaceKey: string,
): Promise<DocumentContainer> {
  return barrelBackendApp.openDocument(workspaceKey);
}

export async function getWorkspaceDoc(
  workspaceKey: string,
): Promise<Y.Doc> {
  const container = await barrelBackendApp.openDocument(workspaceKey);
  return container.doc;
}

export async function getWorkspaceDocExported(
  workspaceKey: string,
): Promise<Y.Doc> {
  return getWorkspaceDoc(workspaceKey);
}

export async function getWorkspacesMap(
  options: { forceRefresh?: boolean; allowStale?: boolean } = {},
) {
  const documents = await barrelBackendApp.listDocuments(options);
  const result = new Map<string, { name: string; key: string }>();
  for (const document of documents) {
    result.set(document.id, { name: document.name, key: document.id });
  }
  return result;
}

export async function createWorkspace(name: string) {
  const workspaceKey = `workspace-${Date.now()}`;
  const container = await barrelBackendApp.createDocument(name, {
    id: workspaceKey,
    metadata: { syncRoomKey: workspaceKey },
  });
  const doc = container.doc;
  const metadataMap = doc.getMap("metadata");
  doc.getMap("objects");
  doc.getMap("tagAliases");
  doc.getMap("categories");
  metadataMap.set("name", name);
  return workspaceKey;
}

export async function getWorkspaceSyncedMetadata(key: string) {
  const doc = await getWorkspaceDoc(key);
  return doc.getMap("metadata");
}

export async function deleteWorkspace(key: string) {
  await barrelBackendApp.deleteDocument(key);
}

function getWorkspaceNameSync(workspaceKey: string): string {
  try {
    const raw = localStorage.getItem("stuffer:workspace-registry");
    if (raw) {
      const parsed = JSON.parse(raw) as Record<
        string,
        { name?: string }
      >;
      return parsed[workspaceKey]?.name ?? "workspace";
    }
  } catch {
    return "workspace";
  }
  return "workspace";
}

export async function addItem(
  workspaceKey: string,
  itemName: string,
  uuid?: string,
  type: "normal" | "loadout" = "normal"
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const itemId = uuid || generateItemId();

  const item = new Y.Map();
  item.set("createdAt", new Date().toISOString());
  item.set("title", itemName);
  item.set("description", "");
  item.set("contents", new Y.Map());
  item.set("amountUpdates", new Y.Array());
  item.set("type", type);

  objectsMap.set(itemId, item);
  return itemId;
}

// Display order for item lists: reverse insertion order (newest inserted
// first), then stable-sort by `modified` descending so the most recently
// added/changed items appear at the top. Missing `modified` is treated as 0
// and therefore retains the reversed insertion order at the bottom.
export function sortItemsForDisplay<T extends { modified?: number }>(
  items: T[]
): T[] {
  return [...items]
    .reverse()
    .sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
}

export async function getItemsOverview(workspaceKey: string) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const items: Array<{
    id: string;
    name: string;
    createdAt: string;
    modified?: number;
    inContainer?: string;
    needRecheckContentsAfter?: string | null;
    type: "normal" | "loadout";
  }> = [];

  for (const [id, item] of objectsMap) {
    items.push({
      id,
      name: item.get("title") as string,
      createdAt: item.get("createdAt") as string,
      modified: item.get("modified") as number | undefined,
      inContainer:
        item.get("inContainer") &&
        ((await lookupItemName(
          workspaceKey,
          item.get("inContainer")
        )) as string),
      needRecheckContentsAfter: item.get("needRecheckContentsAfter") as
        | string
        | null,
      type: (item.get("type") as "normal" | "loadout") || "normal",
    });
  }

  return items;
}

export async function lookupItemName(workspaceKey: string, itemId: string) {
  try {
    const item = await getItem(workspaceKey, itemId);
    return item.title;
  } catch (e) {
    return "Unknown";
  }
}

export async function deleteItem(workspaceKey: string, itemId: string) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const contents = await getItemContents(workspaceKey, itemId);

  for (const content of contents) {
    await updateItemProperty(workspaceKey, content.id, "inContainer", null);
  }

  objectsMap.delete(itemId);
}

export interface ItemData {
  id: string;
  name: string;
  title: string;
  description: string;
  createdAt: string;
  modified?: number;
  imageData: string | null;
  selectedLoadout: string | null;
  inContainer: string | null;
  lastScannedTimestamp: string | null;
  lastScannedLocation: string | null;
  // If this is set, it means that any contents that haven't
  // Been scanned since this date should be rechecked
  needRecheckContentsAfter: string | null;
  // Type of item: "normal" (physical object) or "loadout"
  // (abstract list that can hold many items)
  type: "normal" | "loadout";
}

// Find real item id from alias
export async function resolveItemId(
  workspaceKey: string,
  itemId: string
): Promise<string> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const tagAliasesMap = doc.getMap("tagAliases") as Y.Map<any>;
  const aliasMap = tagAliasesMap.get(itemId) as Y.Map<any> | undefined;
  if (aliasMap) {
    return aliasMap.get("destination") as string;
  } else {
    return itemId;
  }
}

export async function getItem(
  workspaceKey: string,
  itemId: string
): Promise<ItemData> {
  const doc = await getWorkspaceDoc(workspaceKey);

  // Resolve alias if it exists
  let resolvedId = await resolveItemId(workspaceKey, itemId);

  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const item = objectsMap.get(resolvedId) as Y.Map<any>;
  if (!item) throw new Error("Item not found");

  return {
    id: resolvedId,
    name: item.get("title") as string,
    title: item.get("title") as string,
    description: item.get("description") as string,
    createdAt: item.get("createdAt") as string,
    modified: item.get("modified") as number | undefined,
    imageData: item.get("imageData") as string | null,
    selectedLoadout: item.get("selectedLoadout") as string | null,
    inContainer: item.get("inContainer") || ("" as string),
    lastScannedTimestamp: item.get("lastScannedTimestamp") as string | null,
    lastScannedLocation: item.get("lastScannedLocation") as string | null,
    needRecheckContentsAfter: item.get("needRecheckContentsAfter") as
      | string
      | null,
    type: (item.get("type") as "normal" | "loadout") || "normal",
  };
}

export async function updateItemProperty(
  workspaceKey: string,
  itemId: string,
  property: string,
  value: any
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const item = objectsMap.get(itemId) as Y.Map<any>;
  if (!item) throw new Error("Item not found");

  item.set(property, value);
  item.set("modified", Math.floor(Date.now()/1000))
}

export interface ItemContentRecord {
  id: string;
  name: string;
  checkedAt: string | null;
  modified?: number;
}
export async function getItemContents(
  workspaceKey: string,
  itemId: string
): Promise<Array<ItemContentRecord>> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const item = objectsMap.get(itemId) as Y.Map<any>;
  if (!item) throw new Error("Item not found");

  let contentsMap = item.get("contents") as Y.Map<any>;

  // Initialize contents map if it doesn't exist (for items created before this feature)
  if (!contentsMap) {
    contentsMap = new Y.Map();
    item.set("contents", contentsMap);
  }

  const contents: Array<ItemContentRecord> = [];

  for (const id of contentsMap.keys()) {
    try {
      const foundItem = await getItem(workspaceKey, id);
      if (foundItem) {
        contents.push({
          id,
          name: await lookupItemName(workspaceKey, id),
          checkedAt: contentsMap.get(id).get("checkedAt") as string,
          modified: foundItem.modified,
        });
      }
    } catch (e) {
      contents.push({
        id,
        name: "Unknown",
        checkedAt: null,
      });
      console.error(e);
    }
  }

  return contents;
}

export async function addItemToContents(
  workspaceKey: string,
  containerId: string,
  itemId: string
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const container = objectsMap.get(containerId) as Y.Map<any>;
  if (!container) throw new Error("Container not found");

  // Remove item from any other containers first
  objectsMap.forEach((item) => {
    const itemContentsMap = item.get("contents") as Y.Map<any>;
    if (itemContentsMap && itemContentsMap.has(itemId)) {
      itemContentsMap.delete(itemId);
    }
  });

  const contentsMap = container.get("contents") as Y.Map<any>;

  const content = new Y.Map();
  content.set("itemId", itemId);
  content.set("checkedAt", new Date().toISOString());
  container.set("modified", Math.floor(Date.now()/1000))
  contentsMap.set(itemId, content);
  updateItemProperty(workspaceKey, itemId, "inContainer", containerId);
}

// Mark an item that is already in a container as freshly inventoried by
// resetting its `checkedAt` timestamp.
export async function markContentInventoried(
  workspaceKey: string,
  containerId: string,
  itemId: string
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const container = objectsMap.get(containerId) as Y.Map<any>;
  if (!container) throw new Error("Container not found");

  const contentsMap = container.get("contents") as Y.Map<any>;
  const content = contentsMap?.get(itemId) as Y.Map<any> | undefined;
  if (!content) throw new Error("Item not in container");

  content.set("checkedAt", new Date().toISOString());
  container.set("modified", Math.floor(Date.now()/1000));
}

export async function removeItemFromContents(
  workspaceKey: string,
  containerId: string,
  contentItemId: string
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const container = objectsMap.get(containerId) as Y.Map<any>;
  if (!container) throw new Error("Container not found");
  container.set("modified", Math.floor(Date.now()/1000))

  const contentsMap = container.get("contents") as Y.Map<any>;
  contentsMap.delete(contentItemId);

  updateItemProperty(workspaceKey, contentItemId, "inContainer", null);
}

export async function createLoadout(
  workspaceKey: string,
  title: string,
  description: string = "",
  contents: Array<{ itemId: string }> = []
) {
  // Create loadout as an item with type="loadout"
  const loadoutId = await addItem(workspaceKey, title, undefined, "loadout");
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const loadout = objectsMap.get(loadoutId) as Y.Map<any>;

  loadout.set("description", description);

  // Add contents to the loadout (doesn't remove from original containers)
  const contentsMap = loadout.get("contents") as Y.Map<any>;
  contents.forEach(({ itemId }) => {
    const content = new Y.Map();
    contentsMap.set(itemId, content);
  });

  loadout.set("modified", Math.floor(Date.now()/1000))
  return loadoutId;
}

export async function saveObjectAsLoadout(
  workspaceKey: string,
  objectId: string,
  title: string,
  description: string = ""
) {
  const objectContents = await getItemContents(workspaceKey, objectId);
  const loadoutId = await createLoadout(
    workspaceKey,
    title,
    description,
    objectContents.map((c) => ({
      itemId: c.id,
    }))
  );

  // Set this loadout as the selected loadout for the object
  await updateItemProperty(workspaceKey, objectId, "selectedLoadout", loadoutId);

  return loadoutId;
}

export async function getLoadouts(workspaceKey: string) {
  const workspace = await getWorkspaceDoc(workspaceKey);
  if (!workspace) throw new Error("Workspace not found");

  const objectsMap = workspace.getMap("objects") as Y.Map<any>;
  const loadouts: Array<{
    id: string;
    title: string;
    description: string;
    itemCount: number;
    createdAt: string;
  }> = [];

  for (const [id, item] of objectsMap) {
    if ((item as Y.Map<any>).get("type") === "loadout") {
      const contentsMap = (item as Y.Map<any>).get("contents") as Y.Map<any>;
      loadouts.push({
        id,
        title: (item as Y.Map<any>).get("title") as string,
        description: (item as Y.Map<any>).get("description") as string,
        itemCount: contentsMap ? contentsMap.size : 0,
        createdAt: (item as Y.Map<any>).get("createdAt") as string,
      });
    }
  }

  return loadouts;
}

export async function getLoadout(workspaceKey: string, loadoutId: string) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const loadout = objectsMap.get(loadoutId) as Y.Map<any>;
  if (!loadout) throw new Error("Loadout not found");

  const contentsMap = loadout.get("contents") as Y.Map<any>;
  const contents: Array<{ id: string; name: string }> = [];

  if (contentsMap) {
    for (const [id, _content] of contentsMap) {
      contents.push({
        id,
        name: await lookupItemName(workspaceKey, id),
      });
    }
  }

  return {
    id: loadoutId,
    title: loadout.get("title") as string,
    description: loadout.get("description") as string,
    contents,
    createdAt: loadout.get("createdAt") as string,
  };
}

export async function updateLoadoutProperty(
  workspaceKey: string,
  loadoutId: string,
  property: string,
  value: any
) {
  return updateItemProperty(workspaceKey, loadoutId, property, value);
}

export async function addItemToLoadout(
  workspaceKey: string,
  loadoutId: string,
  itemId: string
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const loadout = objectsMap.get(loadoutId) as Y.Map<any>;
  if (!loadout) throw new Error("Loadout not found");

  // Unlike normal containers, items can be in many loadouts
  // So we don't remove them from other loadouts
  let contentsMap = loadout.get("contents") as Y.Map<any>;

  if (!contentsMap) {
    contentsMap = new Y.Map();
    loadout.set("contents", contentsMap);
  }
  loadout.set("modified", Math.floor(Date.now()/1000))

  const content = new Y.Map();
  contentsMap.set(itemId, content);
}

export async function removeItemFromLoadout(
  workspaceKey: string,
  loadoutId: string,
  itemId: string
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const loadout = objectsMap.get(loadoutId) as Y.Map<any>;
  if (!loadout) throw new Error("Loadout not found");

  loadout.set("modified", Math.floor(Date.now()/1000))
  const contentsMap = loadout.get("contents") as Y.Map<any>;
  if (contentsMap) {
    contentsMap.delete(itemId);
  }
}

export async function deleteLoadout(workspaceKey: string, loadoutId: string) {
  return deleteItem(workspaceKey, loadoutId);
}

export async function compareContentsToLoadout(
  workspaceKey: string,
  objectId: string
): Promise<{
  missing: Array<{ id: string; name: string; quantity: number }>;
  extra: Array<{ id: string; name: string; quantity: number }>;
}> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const object = objectsMap.get(objectId) as Y.Map<any>;
  if (!object) throw new Error("Object not found");

  const selectedLoadoutId = object.get("selectedLoadout") as string | null;
  if (!selectedLoadoutId) {
    return { missing: [], extra: [] };
  }

  try {
    const loadout = await getLoadout(workspaceKey, selectedLoadoutId);
    const objectContents = await getItemContents(workspaceKey, objectId);

    // Create maps for easy comparison
    const loadoutMap = new Map(loadout.contents.map((c) => [c.id, c]));
    const objectMap = new Map(objectContents.map((c) => [c.id, c]));

    const missing: Array<{ id: string; name: string; quantity: number }> = [];
    const extra: Array<{ id: string; name: string; quantity: number }> = [];

    for (const [id, _content] of objectMap) {
      if (!loadoutMap.has(id)) {
        extra.push({
          id,
          name: await lookupItemName(workspaceKey, id),
          quantity: 1,
        });
      }
    }

    for (const [id, _content] of loadoutMap) {
      if (!objectMap.has(id)) {
        missing.push({
          id,
          name: await lookupItemName(workspaceKey, id),
          quantity: 1,
        });
      }
    }

    return { missing, extra };
  } catch (error) {
    return { missing: [], extra: [] };
  }
}

// WebRTC/WebTorrent sync: thin delegations to the container's
// WebTorrent backend, preserving the previous exported signatures.

export async function enableWebRTC(
  workspaceKey: string,
  discoveryServers: string[] = [],
) {
  const container = await barrelBackendApp.openDocument(workspaceKey);
  if (discoveryServers.length) {
    barrelBackendApp.setGlobalAccountSettings({
      discoveryServers,
    });
  }
  if (!container.syncKeys.length) {
    return null as any;
  }
  await container.connectWebtorrent();
  return container as any;
}

export async function addWorkspaceSyncKey(
  workspaceKey: string,
  existingKey?: string,
): Promise<string> {
  const container = await barrelBackendApp.openDocument(workspaceKey);
  const syncKey = existingKey || generateSyncKey();
  await container.setSyncConfig({
    syncKeys: [...container.syncKeys, syncKey],
  });
  return syncKey;
}

export async function removeWorkspaceSyncKey(
  workspaceKey: string,
  syncKey: string,
): Promise<void> {
  const container = await barrelBackendApp.openDocument(workspaceKey);
  await container.setSyncConfig({
    syncKeys: container.syncKeys.filter((key) => key !== syncKey),
  });
}

export function disconnectWebRTC(workspaceKey: string) {
  const container = barrelBackendApp.getOpenedDocument(workspaceKey);
  if (container) {
    void container.disconnectWebtorrent();
  }
}

export function getWebRTCRetryDelay(
  retryCount: number,
  baseDelay = 1000,
  maxDelay = 480000,
): number {
  return frameworkRetryDelay(retryCount, baseDelay, maxDelay);
}

export function getWebRTCStatus(workspaceKey: string): {
  connected: boolean;
  peers: number;
  status: string;
  discoveryServer: string;
  retryCount: number;
} {
  const container = barrelBackendApp.getOpenedDocument(workspaceKey);
  const status = container
    ? barrelBackendApp.getWebTorrentStatus(container)
    : undefined;
  return {
    connected: status?.connected ?? false,
    peers: status?.peers ?? 0,
    status: status?.connected
      ? `connected (${status.syncKeys.length} sync key(s))`
      : "disconnected",
    discoveryServer: "Discovery servers",
    retryCount: status?.retryCount ?? 0,
  };
}

export async function updateWorkspaceLocalPeerId(
  workspaceKey: string,
  newSyncKey: string,
) {
  const container = await barrelBackendApp.openDocument(workspaceKey);
  if (!container.syncKeys.length) {
    await container.setSyncConfig({ syncKeys: [newSyncKey] });
  } else {
    await container.connectWebtorrent();
  }
}

export async function updateWorkspaceSyncPeerId(
  workspaceKey: string,
  newSyncKey: string,
) {
  return updateWorkspaceLocalPeerId(workspaceKey, newSyncKey);
}

export async function updateWorkspaceSyncedMetadataProperty(
  workspaceKey: string,
  property: string,
  value: any,
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const metadataMap = doc.getMap("metadata");

  if (property === "syncRoomKey") {
    console.warn(
      "Use updateWorkspaceSyncKey() instead of updateWorkspaceProperty() for syncRoomKey",
    );
    return updateWorkspaceSyncPeerId(workspaceKey, value);
  }

  metadataMap.set(property, value);
}

// Amount tracking functions
export async function addAmountUpdate(
  workspaceKey: string,
  itemId: string,
  type: "set" | "delta",
  unit: string,
  quantity: number
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const item = objectsMap.get(itemId) as Y.Map<any>;
  if (!item) throw new Error("Item not found");

  let amountUpdates = item.get("amountUpdates") as Y.Array<any>;
  if (!amountUpdates) {
    amountUpdates = new Y.Array();
    item.set("amountUpdates", amountUpdates);
  }

  const updateEntry = new Y.Map();
  updateEntry.set("id", generateItemId());
  updateEntry.set("type", type);
  updateEntry.set("unit", unit);
  updateEntry.set("quantity", quantity);
  updateEntry.set("timestamp", new Date().toISOString());

  amountUpdates.push([updateEntry]);
}

export async function getAmountUpdates(workspaceKey: string, itemId: string) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const item = objectsMap.get(itemId) as Y.Map<any>;
  if (!item) throw new Error("Item not found");

  const amountUpdates = item.get("amountUpdates") as Y.Array<any>;
  if (!amountUpdates) return [];

  const updates: Array<{
    id: string;
    type: "set" | "delta";
    unit: string;
    quantity: number;
    timestamp: string;
  }> = [];

  amountUpdates.forEach((entry) => {
    const entryMap = entry as Y.Map<any>;
    updates.push({
      id: entryMap.get("id") as string,
      type: entryMap.get("type") as "set" | "delta",
      unit: entryMap.get("unit") as string,
      quantity: entryMap.get("quantity") as number,
      timestamp: entryMap.get("timestamp") as string,
    });
  });

  return updates;
}

export async function deleteAmountUpdate(
  workspaceKey: string,
  itemId: string,
  updateId: string
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const item = objectsMap.get(itemId) as Y.Map<any>;
  if (!item) throw new Error("Item not found");

  const amountUpdates = item.get("amountUpdates") as Y.Array<any>;
  if (!amountUpdates) return;

  for (let i = 0; i < amountUpdates.length; i++) {
    const entry = amountUpdates.get(i) as Y.Map<any>;
    if (entry.get("id") === updateId) {
      amountUpdates.delete(i, 1);
      break;
    }
  }
}

export async function updateAmountUpdate(
  workspaceKey: string,
  itemId: string,
  updateId: string,
  changes: Partial<{ quantity: number; unit: string }>
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const item = objectsMap.get(itemId) as Y.Map<any>;
  if (!item) throw new Error("Item not found");

  const amountUpdates = item.get("amountUpdates") as Y.Array<any>;
  if (!amountUpdates) return;

  for (let i = 0; i < amountUpdates.length; i++) {
    const entry = amountUpdates.get(i) as Y.Map<any>;
    if (entry.get("id") === updateId) {
      if (changes.quantity !== undefined) {
        entry.set("quantity", changes.quantity);
      }
      if (changes.unit !== undefined) {
        entry.set("unit", changes.unit);
      }
      break;
    }
  }
}

export async function calculateCurrentAmount(
  workspaceKey: string,
  itemId: string
) {
  try {
    const updates = await getAmountUpdates(workspaceKey, itemId);
    if (updates.length === 0) {
      return { amount: 0, unit: "", error: null };
    }

    // Sort by timestamp
    const sorted = [...updates].sort(
      (a, b) =>
        new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );

    // Find most recent 'set' entry
    let baseAmount = 0;
    let baseUnit = "";
    let baseIndex = -1;

    for (let i = sorted.length - 1; i >= 0; i--) {
      if (sorted[i].type === "set") {
        baseAmount = sorted[i].quantity;
        baseUnit = sorted[i].unit;
        baseIndex = i;
        break;
      }
    }

    if (baseIndex === -1 && updates.some((u) => u.type === "delta")) {
      // No 'set', but have deltas - start from 0 with first delta's unit
      baseUnit = sorted.find((u) => u.type === "delta")?.unit || "";
    }

    // Apply deltas after the base
    let currentAmount = baseAmount;
    for (let i = baseIndex + 1; i < sorted.length; i++) {
      const update = sorted[i];

      if (update.type === "delta") {
        if (update.unit !== baseUnit && baseUnit) {
          // Try to convert
          try {
            const converted = convert(update.quantity, update.unit as any).to(
              baseUnit as any
            ) as unknown as number;
            currentAmount += converted;
          } catch (e) {
            return {
              amount: 0,
              unit: baseUnit,
              error: `Cannot convert ${update.unit} to ${baseUnit}`,
            };
          }
        } else {
          currentAmount += update.quantity;
        }
      }
    }

    return { amount: currentAmount, unit: baseUnit, error: null };
  } catch (error) {
    console.error("Failed to calculate amount:", error);
    return { amount: 0, unit: "", error: "Failed to calculate amount" };
  }
}

export interface TagAlias {
  id: string;
  destination: string;
  createdAt: string;
}

export async function addAlias(
  workspaceKey: string,
  aliasTagId: string,
  destinationItemId: string
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const tagAliasesMap = doc.getMap("tagAliases") as Y.Map<any>;

  const alias = new Y.Map();
  alias.set("destination", destinationItemId);
  alias.set("createdAt", new Date().toISOString());

  tagAliasesMap.set(aliasTagId, alias);
}

export async function deleteAlias(workspaceKey: string, aliasTagId: string) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const tagAliasesMap = doc.getMap("tagAliases") as Y.Map<any>;
  tagAliasesMap.delete(aliasTagId);
}

export async function getAliasesForItem(
  workspaceKey: string,
  itemId: string
): Promise<Array<TagAlias>> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const tagAliasesMap = doc.getMap("tagAliases") as Y.Map<any>;

  const aliases: Array<TagAlias> = [];

  for (const [aliasId, aliasMap] of tagAliasesMap) {
    const alias = aliasMap as Y.Map<any>;
    if (alias.get("destination") === itemId) {
      aliases.push({
        id: aliasId,
        destination: alias.get("destination") as string,
        createdAt: alias.get("createdAt") as string,
      });
    }
  }

  return aliases;
}

export async function getAllAliases(
  workspaceKey: string
): Promise<Map<string, Array<TagAlias>>> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const tagAliasesMap = doc.getMap("tagAliases") as Y.Map<any>;

  const result = new Map<string, Array<TagAlias>>();

  for (const [aliasId, aliasMap] of tagAliasesMap) {
    const alias = aliasMap as Y.Map<any>;
    const destination = alias.get("destination") as string;

    if (!result.has(destination)) {
      result.set(destination, []);
    }

    result.get(destination)!.push({
      id: aliasId,
      destination,
      createdAt: alias.get("createdAt") as string,
    });
  }

  return result;
}

export async function updateLastScanned(
  workspaceKey: string,
  itemId: string,
  latitude?: number,
  longitude?: number
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const objectsMap = doc.getMap("objects") as Y.Map<any>;
  const resolvedId = await resolveItemId(workspaceKey, itemId);
  const item = objectsMap.get(resolvedId) as Y.Map<any>;
  if (!item) return;

  const prevLastScanned = item.get("lastScannedAt") as string | null;

  if (prevLastScanned) {
    // Ratelimit 1 scan per minute
    const lastScanned = new Date(prevLastScanned);
    const now = new Date();
    if (now.getTime() - lastScanned.getTime() < 60 * 1000) {
      return;
    }
  }
  item.set("lastScannedTimestamp", new Date().toISOString());
  if (latitude !== undefined && longitude !== undefined) {
    item.set("lastScannedLocation", "" + latitude + "," + longitude);
  }
}

function cloneToBuffer(bufferLike: Uint8Array<ArrayBufferLike>): Uint8Array<ArrayBuffer> {
  // Create a view over the existing ArrayBufferLike
  const view = new Uint8Array(bufferLike);
  
  // Create a fresh standard ArrayBuffer of the exact same size
  const targetBuffer = new ArrayBuffer(bufferLike.byteLength);
  
  // Copy the bytes over
  new Uint8Array(targetBuffer).set(view);
  
  return new Uint8Array(targetBuffer);
}

export async function exportWorkspaceState(
  workspaceKey: string
): Promise<Uint8Array<ArrayBuffer>> {
  const doc = await getWorkspaceDoc(workspaceKey);
  return cloneToBuffer(Y.encodeStateAsUpdate(doc));
}

export async function importWorkspaceState(
  workspaceKey: string,
  update: Uint8Array
): Promise<void> {
  const doc = await getWorkspaceDoc(workspaceKey);
  Y.applyUpdate(doc, update, "import");
}

export function downloadWorkspaceFile(
  workspaceKey: string,
  data: Uint8Array<ArrayBuffer>
): void {
  const workspaceName = getWorkspaceNameSync(workspaceKey);
  const timestamp = Date.now();
  const filename = `${workspaceName}-${timestamp}.invupd`;

  // Create blob from Uint8Array
  const blob = new Blob([data], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);

  // Create anchor element and trigger download
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // Clean up the URL object
  URL.revokeObjectURL(url);
}

// Category management functions
export async function createCategory(
  workspaceKey: string,
  categoryName: string
): Promise<string> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const categoriesMap = doc.getMap("categories") as Y.Map<any>;
  const categoryId = generateItemId();

  const category = new Y.Map();
  category.set("name", categoryName);
  categoriesMap.set(categoryId, category);

  return categoryId;
}

export async function deleteCategory(
  workspaceKey: string,
  categoryId: string
): Promise<void> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const categoriesMap = doc.getMap("categories") as Y.Map<any>;
  categoriesMap.delete(categoryId);
}

export async function getCategories(
  workspaceKey: string
): Promise<Array<{ id: string; name: string }>> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const categoriesMap = doc.getMap("categories") as Y.Map<any>;

  const categories: Array<{ id: string; name: string }> = [];

  for (const [id, data] of categoriesMap) {
    categories.push({ id, name: data.get("name") as string });
  }

  return categories;
}

export async function addItemToCategory(
  workspaceKey: string,
  categoryId: string,
  itemId: string
): Promise<void> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const categoriesMap = doc.getMap("categories") as Y.Map<any>;
  const category = categoriesMap.get(categoryId) as Y.Map<any>;

  if (!category) throw new Error("Category not found");

  const itemsMap = category.get("items") as Y.Map<any> | undefined;
  if (!itemsMap) {
    const newMap = new Y.Map();
    newMap.set(itemId, true);
    category.set("items", newMap);
  } else {
    itemsMap.set(itemId, true);
  }
}

export async function removeItemFromCategory(
  workspaceKey: string,
  categoryId: string,
  itemId: string
): Promise<void> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const categoriesMap = doc.getMap("categories") as Y.Map<any>;
  const category = categoriesMap.get(categoryId) as Y.Map<any>;

  if (!category) throw new Error("Category not found");

  const itemsMap = category.get("items") as Y.Map<any> | undefined;
  if (itemsMap) {
    itemsMap.delete(itemId);
  }
}

export async function getItemCategories(
  workspaceKey: string,
  itemId: string
): Promise<Array<{ id: string; name: string }>> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const categoriesMap = doc.getMap("categories") as Y.Map<any>;

  const itemCategories: Array<{ id: string; name: string }> = [];

  for (const [categoryId, category] of categoriesMap) {
    const categoryMap = category as Y.Map<any>;
    const itemsMap = categoryMap.get("items") as Y.Map<any> | undefined;

    if (itemsMap && itemsMap.has(itemId)) {
      const name = (category.get("name") as string) || "Unknown";
      itemCategories.push({ id: categoryId, name });
    }
  }

  return itemCategories;
}

export async function getCategoryItemsOverview(
  workspaceKey: string,
  categoryId: string
) {
  const doc = await getWorkspaceDoc(workspaceKey);
  const categoriesMap = doc.getMap("categories") as Y.Map<any>;
  const category = categoriesMap.get(categoryId) as Y.Map<any>;

  if (!category) throw new Error("Category not found");

  const itemsMap = category.get("items") as Y.Map<any> | undefined;

  if (!itemsMap) return [];

  const items: Array<{
    id: string;
    name: string;
    createdAt: string;
    modified?: number;
    inContainer?: string;
    type: "normal" | "loadout";
  }> = [];

  for (const [id, _dummy] of itemsMap) {
    try {
      // If the item is not found, skip it
      const item = await getItem(workspaceKey, id);
      items.push({
        id,
        name: item.title as string,
        createdAt: item.createdAt as string,
        modified: item.modified,
        inContainer:
          (item.inContainer &&
            ((await lookupItemName(
              workspaceKey,
              item.inContainer
            )) as string)) ||
          undefined,
        type: item.type,
      });
    } catch (e) {
      await removeItemFromCategory(workspaceKey, categoryId, id);
    }
  }

  return items;
}

export async function getDefaultCategory(
  workspaceKey: string
): Promise<string> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const metadataMap = doc.getMap("metadata") as Y.Map<any>;
  return (metadataMap.get("defaultCategory") as string) || "all";
}

export async function setDefaultCategory(
  workspaceKey: string,
  categoryId: string
): Promise<void> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const metadataMap = doc.getMap("metadata") as Y.Map<any>;
  metadataMap.set("defaultCategory", categoryId);
}

export async function getID12Disambiguator(
  workspaceKey: string
): Promise<string> {
  const doc = await getWorkspaceDoc(workspaceKey);
  const metadataMap = doc.getMap("metadata") as Y.Map<any>;
  const existing = metadataMap.get("id12Disambiguator") as string | undefined;
  if (existing) return existing;

  // Nothing chosen yet: assign a random code so labels stay consistent.
  const generated = generateID12Disambiguator();
  metadataMap.set("id12Disambiguator", generated);
  return generated;
}

export async function setID12Disambiguator(
  workspaceKey: string,
  code: string
): Promise<void> {
  const normalized = code.trim().toUpperCase();
  if (!isValidID12Disambiguator(normalized)) {
    throw new Error("ID12 Disambiguator must be exactly 3 uppercase letters");
  }

  const doc = await getWorkspaceDoc(workspaceKey);
  const metadataMap = doc.getMap("metadata") as Y.Map<any>;
  metadataMap.set("id12Disambiguator", normalized);
}
