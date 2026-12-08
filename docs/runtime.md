# Workerd runtime

Baskule packages Cloudflare workerd v1.20261202.1. Compose and Kubernetes run the same topology. Caddy serves the web build from files and sends API calls and WebSocket upgrades to two workerd nodes in one cluster. Both nodes use the same S3-compatible bucket prefix. Native development can use SQLite on disk or a disposable RustFS cluster. [Workerd release](https://github.com/cloudflare/workerd/releases/tag/v1.20261202.1)

## Services and storage

Caddy serves hashed assets with a one-year immutable cache policy. The HTML shell and version metadata use `no-store`. Browser navigation to an application route loads the same HTML shell as the home page.

Caddy sends backend traffic to its first ready workerd node. The active node normally leads the objects it serves with one JavaScript thread. The standby can take over when the active node stops. Workerd maintains separate ownership for each object, so after failback the returned node can forward requests to objects still owned by the survivor.

Workerd commits Durable Object changes to the bucket before it releases the corresponding output. Attachment bytes also live in that prefix, under `v1/services/attachments/files/`. Each SpaceCell records an attachment reference after its object write succeeds. Its alarm clears expired uploads and unreferenced objects. [Bucket requirements](storage-conformance.md)

Workerd listens on port 47091 for Caddy and 47092 for peer traffic and readiness. Keep both ports private. Peers authenticate with a shared cluster key over an unencrypted connection. Both nodes must have the same bucket, prefix and cluster key.

| Event | Recovery |
| --- | --- |
| Workerd process crashes | Caddy routes to the standby. Workerd can take over after the 20-second lease expires, then reloads state on demand. A turn in progress can be interrupted. Clients reconnect and read committed data. |
| Compatible workerd deploy | Replace the standby and wait for `/ready`. Then send SIGTERM to the active node. Workerd drops readiness before handoff. WebSockets can reconnect while the replacement starts. |
| Compose machine fails | Start the stack on a replacement machine. An external bucket keeps committed application data. For bundled RustFS, restore the off-machine backup if the Docker volume is lost. Restore computer disks from backup if their host storage is lost. |
| Kubernetes machine fails | Workerd peers are on different machines. The survivor serves after takeover as long as it can reach the bucket. Computer disk recovery depends on the configured CSI storage. |

## Space lifecycle

SpaceCell uses workerd's `preventEviction` because native idle eviction can drop T3 and Pi without running their asynchronous cleanup. Baskule's shared alarm disposes both runtimes after five minutes without requests, sockets or active runs. Disposal closes Pi's plugin MCP sessions, drains usage and releases the server's workspace leases. The workerd actor and its storage cache can remain resident. The same alarm wakes the space for persisted scheduled work. [Workerd namespace configuration](https://github.com/cloudflare/workerd/blob/v1.20261202.1/src/workerd/server/workerd.capnp)

The backend loads the T3 and Pi modules when its isolate starts. An idle space can answer its environment descriptor and return a committed chat shell without starting either runtime. Opening a live connection starts T3 and applies any pending migrations. If a different node takes over, it restores the object from bucket storage before serving it. Process loss can skip cleanup, so recovery uses committed run and usage state.

## Network egress

Worker `fetch()` can reach public, private and local addresses from the workerd node. The runtime denies `169.254.0.0/16` and `fe80::/10`. Workerd needs access to computerd, configured model and identity providers, and any installation-approved private integrations. Its process also needs DNS. A clustered worker also needs access to its peers and storage endpoint. It can share a network with other services only where those services are intended to be reachable from Baskule.

Apply egress rules to the workerd pods or containers as well as computers. Allow the required DNS and service destinations, and block other internal networks, host and management endpoints, and metadata addresses, including any provider-specific metadata address outside the denied CIDRs. Keep unrelated listeners out of the workerd network namespace, where they would be reachable over loopback. On Kubernetes, apply the rules with a CNI that enforces egress policy. On Compose, use a dedicated network and enforce host/container egress rules on the Docker host. The chart's computer egress policy does not cover workerd. [Workerd outbound service configuration](https://github.com/cloudflare/workerd/blob/v1.20261202.1/src/workerd/server/workerd.capnp)

## First installation on workerd

The first workerd release starts empty. Existing user accounts, sessions, spaces, chat history, attachments, plugins, scheduled tasks and model credentials remain in the celld store. Back up that bucket, the installation secrets and computer disks before the switch. Deploy under a fresh Compose project, or use a fresh Helm release with a dedicated bucket or unused prefix. Create the first admin, configure the model and invite users again. Preserve the old disks separately because new spaces receive new disk IDs.

## Upgrading workerd installations

On Compose, deploy the second peer first and wait for it to be ready before replacing the first. On Kubernetes, the StatefulSet updates ordinal 1 and then ordinal 0, with a readiness gate between them. The 30-second termination grace period covers the five-second readiness drain and the eight-second workerd stop timeout. [Compose update procedure](install.md#update)

Both peers run together during a rollout. Roll application builds only when their peer-facing services and Durable Object configuration are compatible. Workerd currently offers no mixed-binary-version guarantee. Follow the release instructions for a workerd version change, and schedule an interruption if the two binaries cannot share a cluster. [Workerd issue #8155](https://github.com/cloudflare/workerd/issues/8155)

After upgrading, check sign-in, a persisted chat, a new turn and computer access. [Compose backup and restore](install.md#backup-and-restore) · [Kubernetes backup and restore](install-kubernetes.md#back-up-and-restore)
