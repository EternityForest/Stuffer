# barrel-yjs-backend

Reusable Yjs document backend for browser apps built with Lit and
barrel.css. One `BarrelBackendApp` owns a registry of documents; each
document is a `DocumentContainer` wrapping a `Y.Doc` plus awareness,
permanent local persistence, optional WebTorrent peer sync, and
optional file-storage cloud backends (for example Google Drive or
Dropbox).

## Minimal example

```ts
import {
  BarrelBackendApp,
  IndexedDbBackend,
  WebTorrentBackend,
} from "./barrel-yjs-backend/index.js";

const app = new BarrelBackendApp("my-app", {
  backends: [
    new IndexedDbBackend(),
    new WebTorrentBackend(),
  ],
  onMigration(oldDoc, newDoc) {
    // Merge app-specific structures that exist only in oldDoc into
    // newDoc. Runs on remotes after a migration, never on the
    // client that started it.
  },
});

await app.initialize();
const container = await app.createDocument("My document");
container.doc.getMap("items").set("example", "hello");

// Account-wide settings UI (discovery servers, flush interval,
// backends):
document.body.appendChild(app.getAccountHomeElement());

// Per-document settings UI (sync keys, status, migrate, flush):
document.body.appendChild(container.getDocumentSettingsElement());
```

## Concepts

- **Documents** are opened with `app.openDocument(id)` and created
  with `app.createDocument(name)`; `app.listDocuments()` merges the
  local registry with cloud discovery.
- **File backends** store `barrelbackend/{appId}/{documentId}/v{generation}/`
  folders containing `document.json` plus write-client `.upd` files.
  Unflushed changes are flushed at most every
  `flushIntervalMinutes` (minimum 3) and immediately on
  `container.flush()` / `container.syncNow()`. Flushes hold a Web
  Lock (`{appId}:flush`) so only one runs per app at a time.
  See [SYNC-PROTOCOL.md](SYNC-PROTOCOL.md) for the full on-the-wire
  protocol: path layout, `document.json` fields, pull/flush
  semantics, migration detection, and compaction.
- **Compaction**: when a generation folder holds more than 128
  `.upd` files, a flush imports every file, writes one full-state
  file, then deletes the imported files.
- **Migration** (`container.migrateDocument()`) copies the document
  to the next generation folder, deletes the old generation, and
  the initiating client swaps docs without running `onMigration`.
  Remote clients that see the new generation discard their doc, load
  the snapshot, run `onMigration(oldDoc, newDoc)` once to merge
  local-only content in app-specific ways, and write the result on
  the next dirty flush.
- **Sync keys** live per document. They are kept in localStorage and
  mirrored into the cloud `document.json`, so a fresh device that
  opens the document inherits them.
- **Request discipline.** Opening a document never pulls cloud
  contents (only local persistence plus a `document.json` metadata
  read when the registry doesn't know it); cloud state arrives via
  `container.syncNow()` (Sync Now buttons) or change
  subscriptions. `syncNow()` and automatic/subscription pulls are
  rate-limited to one per minute per document to protect file
  backends from request storms and provider rate limits.
  `app.listDocuments()` serves a per-account cache persisted in
  localStorage (`{appId}:account:{accountId}:document-list-cache-v1`)
  and re-discovers only on `forceRefresh`, so the document list is
  free after the first load, including across page reloads.
- **Download caching.** Providers may expose `listEntries()` with
  ETags; pulls validate downloaded bytes against listing ETags so
  unchanged `.upd` files are never re-downloaded. `document.json`
  is rewritten on every flush and therefore re-downloads on the
  next pull.
- **Global account settings** (discovery servers, flush interval,
  local persistence, backend slices) live in localStorage keyed by app
  id and are edited through `<barrel-account-home>`. The storage keys
  are `{appId}:account-settings-v2` / `{appId}:document-settings-v2`.

## Local accounts

Accounts are **local profiles only** — they exist independently of
any cloud (Dropbox/Google) sign-in. Each account scopes that
account's documents, settings, sync keys, registry, IndexedDB
bodies, and stored cloud tokens, so e.g. a "Work" account's
documents never appear under a "Personal" account. At most one
account is active; the active account id is persisted in
`{appId}:accounts-v1` alongside the account list (each with a
user-assignable local name). Scoped keys look like
`{appId}:account:{accountId}:account-settings-v2`,
`{appId}:account:{accountId}:document-settings-v2`, an
account-scoped registry key, IndexedDB databases named with the
account segment, and Dropbox tokens under
`barrelbackend-dropbox-tokens:{accountId}`.

- `createAccount(name)`, `renameAccount(id, name)`,
  `switchAccount(id)`, `signOutAccount()`, `deleteAccount(id)`,
  `getAccounts()`, `getActiveAccount()`, `subscribeAccounts(cb)`.
- **Signed out is a real state** (no active account):
  `createDocument`/`openDocument`/`listDocuments` throw until an
  account is active. The last remaining account cannot be signed
  out or deleted, and the active account must be signed out
  before deletion.
- **Switching** closes all open documents and changes scope, but
  **keeps cloud credentials** — switching back needs no re-sign-in.
  **Signing out** (or deleting) an account revokes its cloud
  credentials (Dropbox revoke; Drive is in-memory and simply
  signs out) and fires `onSignOut(previous)` **before** closing
  documents, then `onAccountChanged(null, previous)` after.
  `onAccountChanged(account, previous)` also fires on
  create/switch. Host apps use these to reset navigation/UI.
- **First-run migration:** if no accounts index exists but legacy
  single-account data does, a "Default" account is created,
  activated, and legacy account settings, document settings,
  registry, Dropbox tokens, and each registered document's
  IndexedDB body are **copied** (not moved) into the scoped
  locations. Fresh installs start signed out with no accounts.

## Backends

Implement `Backend` for new storage/sync kinds, or subclass
`FileStorageProvider` (`read`/`list`/`put`/`delete`, optional
`subscribeChanged`) for new file stores. Backends contribute
sections to the account-home and per-document settings elements via
`getGlobalSettingsElement()` / `getDocumentSettingsElement(container)`.

`GoogleDriveFileStorageProvider` stores files in Drive's hidden
`appDataFolder`; pass a Google OAuth client id and let the user sign
in from Account Settings.

`DropboxFileStorageProvider` stores files in a Dropbox **app folder**
only (it can never see the rest of the user's Dropbox). Create a
Dropbox app with "App folder" access, register the redirect URI you
pass as `redirectUri` (defaults to the current page URL) in the app
console, and pass its app key as `clientId`. Sign-in uses the PKCE
redirect flow with offline tokens: access and refresh tokens are kept
in `localStorage` until the user signs out from Account Settings.
Stuffer wires this up from `VITE_DROPBOX_CLIENT_ID` /
`VITE_DROPBOX_REDIRECT_URI`.

`RemoteStorageFileStorageProvider` stores files on one or more
[remoteStorage](https://remotestorage.io/) servers (self-hosted or
commercial — discovery is uniform via WebFinger, so new server
options work without code changes). **No client preregistration is
needed**: the OAuth client id is the app origin and the scope is
`{category}:rw`, where `category` is passed in code so different
apps never touch each other's data (Stuffer uses
`cooperskeep-stuffer`). One provider instance manages every
connected remote at once: writes fan out to all of them, listings
are unioned, reads take the first hit — so a cloud server and a LAN
server can be used simultaneously. Known siblings
(`remotestorage.js`) are deliberately not used: that library owns
its own cache/sync layer, which conflicts with barrel's flush/pull
model. Remotes are scoped per local account like other cloud
credentials (`barrelbackend-remotestorage-remotes:{accountId}`);
disconnecting only forgets credentials, never remote data.
Note: plain-HTTP LAN servers work only when the app itself is
served over HTTP too (browsers block HTTP storage from HTTPS
pages).

## Discovery servers (WebTorrent peer discovery)

Peer discovery uses WebTorrent/WebRTC discovery (tracker) servers
only to find peers; document contents are never routed through them.
**No tracker or discovery server URLs are bundled or defaulted by
this library, in any form — there is intentionally no default list
anywhere in the source.** Peer discovery stays off until the user
adds their own servers under Account Settings → Discovery Servers
(stored as `discoveryServers` in the v2 account settings).
