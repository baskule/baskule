# Workerd runtime

Baskule packages Cloudflare workerd v1.20261202.1 and runs its experimental cluster mode on Compose and Kubernetes. Native development can use local SQLite or a disposable cluster backed by RustFS. The setup script and image builder verify the same binary checksum. [Upstream release](https://github.com/cloudflare/workerd/releases/tag/v1.20261202.1)

## Services and storage

The platform build generates a Cap’n Proto config. It instantiates an assets service, a public web Worker and a backend Worker. The web Worker routes API calls and WebSockets to the backend service binding. The backend owns ControlCell and SpaceCell. Environment bindings are only declared on the backend.

Each workerd process has one JavaScript thread. Durable Objects in the backend Worker share the isolate and can run concurrently across I/O waits. Each SpaceCell owns its T3 services, attachment filesystem, Pi sessions, SQL client and alarm deadlines. Run more nodes to use more cores. Synchronous code and unrecoverable isolate failures can affect other spaces on the same node.

Each object has one leader. Workerd commits its SQLite changes to the bucket before acknowledging writes. Peers use a private listener on port 47092 and a shared cluster key. The key authenticates peer messages. The peer connection is unencrypted, so keep it on a trusted private network. The public HTTP listener is on port 47091 behind the edge or ingress. [Bucket requirements](storage-conformance.md)

After a crash, the survivor can acquire objects when their leases expire. Allow about 20 seconds for lease recovery plus database restore and app boot. On SIGTERM, readiness fails immediately. Compose gives Caddy eight seconds to remove the node before workerd starts its eight-second handoff. Kubernetes allows five seconds for endpoint removal and eight seconds for handoff, with a minimum 20-second termination grace period. Its liveness probe checks the HTTP listener so a bucket outage can remove a pod from routing while the process stays up. Workerd can still exit if its cluster lease expires during a prolonged outage. A WebSocket can disconnect during a handoff or a crash. The client reconnects and reads committed state. [Upstream failover issue](https://github.com/cloudflare/workerd/issues/9015)

The pinned release can fail to commit an attachment upload with `capture lost` when SQLite spills pages during replication. In a RustFS cluster, a 512 KiB upload succeeded and a 1 MiB upload returned HTTP 500. The threshold depends on SQLite state. Proxy request-body limits do not establish a supported upload size. [Upstream storage issue](https://github.com/cloudflare/workerd/issues/8275)

## Space lifecycle

SpaceCell uses workerd's `preventEviction` because native idle eviction can drop T3 and Pi without running their asynchronous cleanup. Baskule's shared alarm disposes both runtimes after five minutes without requests, sockets or active runs. Disposal closes Pi's plugin MCP sessions, drains usage and releases the server's workspace leases. The workerd actor and its storage cache can remain resident. The same alarm wakes the space for persisted scheduled work. [Workerd namespace configuration](https://github.com/cloudflare/workerd/blob/v1.20261202.1/src/workerd/server/workerd.capnp)

The next request recreates the server and can reuse the loaded modules. If a different node takes over, it restores the object from bucket storage before serving it. Process loss can skip cleanup, so recovery uses committed run and usage state.

## Network egress

Worker `fetch()` can reach public, private and local addresses from the workerd node. The runtime denies `169.254.0.0/16` and `fe80::/10`. Workerd needs access to computerd, configured model and identity providers, and any installation-approved private integrations. Its process also needs DNS, cluster peers and the configured storage endpoint. It can share a network with other services only where those services are intended to be reachable from Baskule.

Apply egress rules to the workerd pods or containers as well as computers. Allow the required DNS and service destinations, and block other internal networks, host and management endpoints, and metadata addresses, including any provider-specific metadata address outside the denied CIDRs. Keep unrelated listeners out of the workerd network namespace, where they would be reachable over loopback. On Kubernetes, apply the rules with a CNI that enforces egress policy. On Compose, use a dedicated network and enforce host/container egress rules on the Docker host. The chart's computer egress policy does not cover workerd. [Workerd outbound service configuration](https://github.com/cloudflare/workerd/blob/v1.20261202.1/src/workerd/server/workerd.capnp)

## First installation on workerd

The first workerd release starts empty. Existing user accounts, sessions, spaces, chat history, attachments, plugins, scheduled tasks and model credentials remain in the celld store. Back up that bucket, the installation secrets and computer disks before the switch. Deploy under a fresh Compose project or Helm release with a dedicated bucket or unused prefix. Create the first admin, configure the model and invite users again. Preserve the old disks separately because new spaces receive new disk IDs.

## Upgrading workerd installations

The image contains the code and assets. Workerd reads its configuration at startup. Pull the new image before the rollout, then recreate one node at a time and wait for it to be ready before proceeding. Check sign-in, a persisted chat, a new turn and computer access once every node runs the new release.

For an existing Compose workerd cluster, update the Compose file, pull its images and run these commands from the installation directory:

```sh
docker compose pull
docker compose up -d --wait --no-deps baskule-workerd-a
docker compose up -d --wait --no-deps baskule-workerd-b
docker compose up -d --wait --remove-orphans
```

Kubernetes rolls the StatefulSet one pod at a time. Workerd peer-protocol changes can interrupt traffic during a mixed-version rollout. [Upstream rolling upgrade issue](https://github.com/cloudflare/workerd/issues/8155)

Keep backups of the bucket, platform secrets and computer disks. Local workerd directories are caches. For a consistent backup or restore, follow the [Compose procedure](install.md#backup-and-restore) or the [Kubernetes procedure](install-kubernetes.md#back-up-and-restore).
