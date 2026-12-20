---
title: Persistent state and backups
description: What the node stores, where it lives, and how to back up, restore, and move it without losing peer identity or content.
---

# Persistent state and backups

Everything durable the node owns lives in one directory. Treat it as a single consistency unit:
peer identity, pins, lifecycle registry, repair evidence, and the health checkpoint describe each
other, and restoring a subset of them produces a node that misreports its own state.

## What is persistent

| State                            | Stored in                                  | Losing it costs                                                        |
| -------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------- |
| Content blocks                   | `blockstore/`                              | The bytes, unless a peer still holds them                              |
| libp2p private key               | `datastore/` at `/pkcs8/self`              | The peer identity; every other operator's `nodes` entry stops matching |
| Helia pin set                    | `datastore/`                               | Protection from garbage collection                                     |
| File lifecycle registry          | `datastore/` under `/adm/files`            | Storage reporting, dry runs, and repair coverage for those files       |
| Pin-intent markers               | `datastore/` under `/adm/pin-intent`       | The ability to tell a crashed upload from legacy content               |
| Health checkpoint                | `datastore/` at `/adm/health/checkpoint`   | Checkpoint height; the node restarts the epoch from `0`                |
| Repair cursor and cycle evidence | `datastore/` at `/adm/health/repair-cycle` | Repair progress; the next cycle starts over and publishes no coverage  |
| Completed migration marker       | `.ipfs-node-migration.json` in the root    | Later starts allow mutable drift and still check identity and content  |

## Where it lives

The effective data directory is `dataDir` when that absolute option is present. When it is absent,
the backward-compatible path is `$HOME/<storeFolder>`, where `storeFolder` comes from the
configuration file and the home directory is that of the process user. Both layouts hold
`blockstore/` and `datastore/`, which are created at startup if they are missing.

With the shipped `storeFolder: '.adm-ipfs'`, a node running as `ipfs-node` with
`HOME=/var/lib/ipfs-node` keeps its data in `/var/lib/ipfs-node/.adm-ipfs` when `dataDir` is
omitted. A service manager that changes `HOME` therefore changes the fallback location. Pin `HOME`
explicitly when the fallback is in use; see [Installation](/guide/installation) and
[Docker](/guide/docker).

An explicit `dataDir` must be absolute and must not resolve to the filesystem root. Startup creates
new data, blockstore, and datastore directories with mode `0700`, rejects existing non-directory
paths, refuses a symbolic-link store root and any symbolic link below the selected stores, and
verifies that the process can open and write them before Helia starts. It does not silently chmod an
existing operator-managed directory or mount.

On every start, the selected store must keep `/pkcs8/self` when the remaining datastore or
blockstore already shows an initialized node, must keep per-block pin metadata when direct pins
exist, and must keep a non-empty blockstore when pins or locally held registry records still require
content. Unreadable lifecycle or pin-intent records abort startup. These selected-store checks also
run when the legacy directory is absent, which is the usual case after a move to another host. The
pin check verifies the root block recorded by Helia `isPinned`; it does not walk every child block
of a multi-block DAG. A fallback path that omits `dataDir` keeps the previous behavior for a
malformed checkpoint or repair record: startup continues and the node treats that record as absent.
That fallback still refuses an actual blockstore wipe when pins or locally held records remain, and
it refuses a datastore namespace whose root is a symbolic link. A fallback `blockstore/` root that
is itself a symbolic link is followed, matching the previous store-root behavior.

If a populated legacy directory is still present, startup applies bounded migration checks. During
the initial copy, a target cannot have an empty blockstore when the legacy blockstore contains an
actual block, and empty shard directories do not count as blocks. The target must have the same
peer key; current-membership checkpoint, repair evidence, lifecycle records, pin-intent markers,
direct-pin metadata, and per-block pin metadata must match byte-for-byte. Repair evidence is
compared even when the source policy is no longer the selected policy. A populated source that
passed those checks writes `.ipfs-node-migration.json`. An empty legacy directory does not. After
that marker exists, later restarts compare identity and still refuse an empty target blockstore
while the source has blocks. Mutable lifecycle, pin, and repair changes are allowed, including after
a membership change. The marker is an ordinary local file: it is not a digest of the copied trees
and it is not authenticated against later edits. After the target has collected its last local
block, rename or remove the retained legacy directory before the next restart. A marker alone cannot
open an incomplete copy. The marker also means the old copy is no longer authoritative; keep
rollback safety under operator control as described below.

These checks do not enumerate every legacy CID or compare block contents. They do, however, walk
the selected blockstore and datastore trees to reject nested links, and during the first migration
they also walk the source tree. After the marker exists, later restarts do not deep-scan the retired
legacy tree. For large stores, this startup work scales with the number and depth of entries even
though CID content is not compared. Operators must still copy and verify the complete store,
including a known-CID byte-for-byte retrieval, rather than treating startup as a backup verifier.

## Backing up

Back up the whole effective data directory as one unit. The command below shows the legacy
fallback; substitute the configured `dataDir` when one is used.

```bash
sudo systemctl stop ipfs-node
sudo tar --create --gzip \
  --file /backup/ipfs-node-$(date +%F).tar.gz \
  --directory /var/lib/ipfs-node .adm-ipfs
sudo systemctl start ipfs-node
```

Points worth planning for:

- A stopped node gives a consistent copy. A filesystem or volume snapshot of a running node is
  crash-consistent, which the stores tolerate, but a `tar` of a live directory can capture a
  half-written record
- A datastore-only backup preserves what is pinned and what the registry knows, but not the blocks.
  It is useful, and it is not a restore
- The backup contains the libp2p private key. Protect it like any other secret
- The configuration file holding `adminApiKey` lives outside the store directory; back it up
  separately and with the same care

## Restoring

The following restores the same legacy example. Keep the process stopped while replacing the store.

```bash
sudo systemctl stop ipfs-node
sudo rm -rf /var/lib/ipfs-node/.adm-ipfs
sudo tar --extract --gzip \
  --file /backup/ipfs-node-2026-09-04.tar.gz \
  --directory /var/lib/ipfs-node
sudo chown -R ipfs-node:ipfs-node /var/lib/ipfs-node/.adm-ipfs
sudo systemctl start ipfs-node
```

Verify afterwards:

```bash
curl -s -H "x-api-key: $KEY" http://127.0.0.1:4000/api/node/details   # peerId unchanged
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4000/api/file/<known-cid>
curl -s http://127.0.0.1:4000/api/node/health                          # state and height
```

Pins and lifecycle records return to the state of the backup. Blocks deleted since then have to be
re-fetched from a peer that still holds them.

## Moving a node to another host or volume

Use this procedure when changing `HOME`, moving to another host, or enabling an absolute `dataDir`.
Run only one node against one copy of the store.

1. Stop the node and confirm that no process is still writing the source.
2. Create a private staging parent and target directory with mode `0700`, and give the destination
   process user ownership. Do not copy into a path that other local users can traverse.
3. Confirm that `blockstore/`, `datastore/`, and their contents are not links into the source or
   another directory. Copy the whole effective directory under the private parent. Copy the
   directory contents, not a new wrapper directory, so `blockstore/` and `datastore/` are direct
   children of the target.
4. Compare the source and target before starting. Both must contain the blockstore and datastore,
   and the datastore must retain the peer key and all operational state.
5. Add an absolute `dataDir: '/path/to/target'` to the configuration, or otherwise reproduce the
   same `$HOME/<storeFolder>` path on the new host.
6. Start the node. Confirm that the startup log names the target, the peer id matches the source,
   a known CID downloads byte-for-byte, repair evidence is present, and the health checkpoint does
   not move backwards.
7. Keep the source untouched until the target has passed verification and the service has accepted
   new traffic. Then decommission the source separately.

Example for a source installation:

```bash
sudo systemctl stop ipfs-node
sudo install -d -o ipfs-node -g ipfs-node -m 700 /srv/ipfs-node
sudo install -d -o ipfs-node -g ipfs-node -m 700 /srv/ipfs-node/data
sudo find /var/lib/ipfs-node/.adm-ipfs -type l -print
# Resolve or remove every symlink before continuing.
sudo rsync -aH /var/lib/ipfs-node/.adm-ipfs/ /srv/ipfs-node/data/
sudo chown -R ipfs-node:ipfs-node /srv/ipfs-node/data
sudo chmod -R u=rwX,go= /srv/ipfs-node/data
# Remove inherited ACL entries and verify them when ACL tooling is installed.
if command -v setfacl >/dev/null; then
  sudo setfacl -R -b /srv/ipfs-node/data
  sudo getfacl -R /srv/ipfs-node/data
fi
sudo -u ipfs-node test -x /srv/ipfs-node
sudo -u ipfs-node test -w /srv/ipfs-node/data
sudo find /srv/ipfs-node/data -perm /0077 -print
```

Then set:

```json5
dataDir: '/srv/ipfs-node/data'
```

Starting against an empty directory is the failure mode to guard against: the node generates a new
peer identity and existing CIDs appear unretrievable with `408`, not `404`. The startup guard refuses
that switch when it can still see populated legacy state, but an absent or unmounted source cannot
be distinguished from a first installation.

Direct rollback to the old source is safe only before the target has accepted any state-changing
work. Stop the target, remove the `dataDir` change, and start only the unchanged source. Revert
peer-list changes if any were made. A target can change state through uploads, confirmations,
incoming replicas, unpins, repairs, or health checkpoints; after any of those, copy the complete
verified target state back as one unit before restarting the source. If the target cannot be
trusted, describe the data loss rather than silently treating the old source as current.

Before rolling back to software that predates `dataDir` support, restore the latest complete state
into the `$HOME/<storeFolder>` layout that release opens. A retained legacy directory is not a
rollback source after the migrated target has advanced; verify the Peer ID and a known CID before
accepting traffic.

## Losing the datastore

| Situation                               | Recoverable                                                                                                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Datastore lost, blockstore intact       | The blocks are still on disk but unpinned and unregistered, so the collector may reclaim them. The node has a new peer identity                           |
| Blockstore lost, datastore intact       | Pins and records survive. Re-pin each CID with `POST /api/helia/pin/:cid` while a peer that holds it is connected, and the DAG is pulled back over libp2p |
| Both lost, peers still hold the content | Restore from a peer by re-pinning, after distributing the node's new `multiAddr` to every other operator                                                  |
| Both lost, no peer holds the content    | Not recoverable. Only re-uploading the original file restores it                                                                                          |

After any identity change, every other node's `nodes` entry for this node is wrong: replication and
health attestations will not reach it until they are updated.

## Containers

The image pins `HOME=/data` and declares `/data` as a volume. The supplied Docker configuration uses
`dataDir: '/data'`, so the blockstore and datastore are direct children of the volume. Configurations
without `dataDir` retain `/data/.adm-ipfs`.

- A named volume is initialized from the image, where `/data` is owned by uid 1000, so ownership is
  correct with no extra step
- A host bind mount is not. Create the directory with mode `0700`, and
  `chown -R 1000:1000` it before the first start, or the process cannot keep private, writable stores
- Moving an existing volume from `/data/.adm-ipfs` to direct `/data` children requires the complete
  migration procedure above; changing only the configuration is refused
- Replacing the container while keeping the volume preserves identity, pins, and content. This is
  verified by `scripts/docker-smoke-test.sh`
- Back up a named volume by running a throwaway container that mounts it read-only and writes an
  archive to a bind-mounted directory

Losing the volume is the container form of losing the store directory, with the same consequences.
