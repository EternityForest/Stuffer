# Barrel Yjs Backend — Filesystem Sync Protocol

How a `Y.Doc` is mirrored into one or more filesystem-like stores
(Google Drive `appDataFolder`, Dropbox app folder, remoteStorage,
or any `FileStorageProvider`). All paths are relative to the
provider's root; providers map them onto their own trees (for
example remoteStorage prepends `/{category}/`, with no `/private/`
segment).

## Path layout

```text
barrelbackend/{appId}/{documentId}/v{generation}/
    document.json                          # JSON metadata, below
    {clientId}-{epochMs}-{random}.upd      # Yjs update payloads
```

- `{appId}` namespaces the app; `{documentId}` is the document id.
- Generation folders are `v1`, `v2`, … (integer ≥ 1). The highest
  generation folder is authoritative; older ones are leftovers.
- Update file ordering is by the embedded `{epochMs}` timestamp,
  then filename — never lexicographic by client id, which would
  apply a delta before its parent structs.
- The document generation and id also live inside the Y.Doc itself
  in the `barrelbackend-meta` Y.Map (`documentId`, `generation`).

## document.json

Plain JSON, rewritten on **every** flush (and on sync-config
changes and migration):

```json
{
  "appId": "stuffer",
  "documentId": "workspace-…",
  "name": "My workspace",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "generation": 1,
  "syncKeys": ["…"],
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

A document is valid only if `documentId` is a string and
`generation` is a number. `syncKeys` are the per-document
WebTorrent room keys, mirrored from localStorage so a fresh device
inherits them when it syncs.

## Provider contract

`FileStorageProvider` needs four filesystem verbs:

- `read(path) -> Uint8Array`
- `list(folder) -> string[]` (recursive)
- `put(path, data)`, `delete(path)`
- `listEntries(folder) -> [{ path, etag?, length? }]` — recursive
  listing with change tokens (remoteStorage ETag, Dropbox `rev`,
  Drive md5). ETags let pulls skip re-downloading unchanged files.
- Optional `subscribeChanged(folder, cb)` push hook (none of the
  bundled providers implement it; pulls are poll/manual driven).
- `isAvailable()` — unavailable providers (e.g. signed out) are
  skipped entirely so they cannot hard-fail local work.

Behavior is identical across providers: writes fan out to all
available ones, listings are unioned, pulls apply each provider in
turn (a multi-remote provider internally unions listings and takes
the first hit on reads).

## Pull (cloud → doc)

1. List the document folder; collect generation numbers from
   `v{n}` segments; the **highest wins**. No generation folder
   means the document does not exist in the cloud yet.
2. Read that generation's `document.json` (metadata + sync keys),
   then replay every `.upd` **in timestamp order** into a scratch
   doc to build the snapshot.
3. Apply the snapshot diff to the live doc and record the
   snapshot's state vector as the per-provider "flushed" vector —
   it must describe only the files' contents, never the whole
   local doc, or later deltas would omit unflushed local structs
   and strand their dependents.
4. Downloaded bytes are cached by path and validated against
   listing ETags: unchanged `.upd` files are never re-downloaded.
   `document.json` re-downloads after any flush because flushes
   rewrite it (fresh ETag every time).
5. Downloads are rate-limited: manual Sync Now and
   automatic/subscription pulls share one per-minute budget per
   document; opening a document never pulls.

## Flush (doc → cloud)

- Writes the Yjs diff (encoded against the per-provider flushed
  vector) as one new `.upd`, then rewrites `document.json`.
- First flush to a provider that already has files: load the
  snapshot and write only the missing delta.
- Triggers: interval — dirty docs flush every
  `flushIntervalMinutes` (default 5, minimum 3) — plus explicit
  `flush()` / `syncNow()` / `setSyncConfig()` / migration.
- Every flush holds an exclusive Web Lock named `{appId}:flush`
  (in-process queue fallback), so only one flush runs per app at
  a time across tabs.

## Compaction

If a generation folder accumulates more than 128 `.upd` files, a
flush imports them all, writes one full-state `.upd`, then deletes
every imported file. The folder stays small and future pulls
replay few files.

## Migration

Generation folders *are* the migration mechanism — there is no
schema versioning. `container.migrateDocument()`:

1. Copies the live doc's full state into a fresh `Y.Doc`, stamps
   `documentId` and `generation + 1` in its `barrelbackend-meta`.
2. Writes the new generation's `document.json` + one full-state
   `.upd` to every provider.
3. Deletes the old generation folder (best-effort; discovery
   always picks the highest generation, so a cleanup failure is
   harmless). Until remotes see the new folder, reads still hit
   the old one.
4. The initiator swaps in the new doc **without** running
   `onMigration`. The replaced doc stays alive as a live mirror
   (state-vector diffs both ways) so components holding it never
   go stale.

Remote clients detect the migration purely by seeing a generation
higher than their known one during a pull. They then discard their
doc, load the snapshot, and run the app's
`onMigration(oldDoc, newDoc)` **once** to merge app-specific
local-only content, which is written back on the next dirty flush.

## Discovery and deletion

Listing documents costs one recursive listing of
`barrelbackend/{appId}` per provider; generations and names are
derived from paths plus one `document.json` read per document.
The result is cached per account in localStorage
(`{appId}:account:{accountId}:document-list-cache-v1`) and only
re-discovered on `forceRefresh`. Deleting a document removes its
entire folder — all generations — on every provider.
