# Install Baskule

Use a Linux x86-64 machine with Docker Engine 25+, Compose 2.24.4+, and curl. computerd uses the host Docker socket.
Compose runs Caddy and two workerd nodes on one machine. Both nodes commit to the same bucket. Caddy serves the web app and sends backend requests to the first ready node. The second node takes over when the first stops. For failover across machines, use Kubernetes. [How recovery works](runtime.md#services-and-storage) · [Kubernetes installation](install-kubernetes.md)

To try one running computer at a time, use at least 2 CPU cores, 8 GiB RAM, and 20 GB free disk.
Set these limits in `.env` next to the Compose file:

```dotenv
WORKERD_MEMORY=2g
COMPUTER_MEMORY=2Gi
```

For a team, use at least 4 CPU cores and budget 10 GiB RAM for the host and services,
plus 3 GiB per running computer at the default limits. Tested installations used about 3 GiB with three
computers running; the team budget also covers every service reaching its limit.
Larger tasks or optional services need more RAM.

Start with 20 GB free disk for either size. Released images use about 4.8 GB, and a small tested installation
used about 0.3 GB in volumes. Allow more for files, backups and their temporary copies, and retained
image sets after updates. Prune old images after verifying an update.

The first workerd release starts with an empty installation. See [the cutover procedure](runtime.md#first-installation-on-workerd).

```sh
curl -fLO https://github.com/baskule/baskule/releases/latest/download/docker-compose.yml
docker compose up -d --remove-orphans
docker compose logs setup        # prints the one-time link that creates the first admin
```

To change defaults, create `.env` next to the compose file, uncomment what you need, then `docker compose up -d`.

<!-- install-env:start -->
```dotenv
# Built-in HTTPS domain (unset by default); point DNS here and allow inbound TCP 80/443 and UDP 443 (HTTP/3).
#BASKULE_DOMAIN=baskule.example.com
# Edge listener: http or https (lowercase; default http). HTTPS requires BASKULE_DOMAIN and publishes on all IPv4/IPv6 interfaces.
#BASKULE_EDGE=https
# HTTP bind address (default 127.0.0.1); ignored by built-in HTTPS.
# An HTTP bind of 0.0.0.0 must be reachable only by your proxy or trusted clients.
# Rootless Docker hides client addresses; built-in HTTPS clients share one sign-in budget.
# With your own proxy, enforce access and rate limits there.
#BASKULE_BIND=127.0.0.1
# HTTP port (default 47090).
#BASKULE_PORT=47090
# Trusted proxy addresses/CIDRs, space-separated (default empty: trust nobody).
# Use private_ranges for a host-local proxy only with loopback HTTP and access restricted to trusted sources.
# The proxy must replace X-Forwarded-For with the peer address (Caddy default); never append incoming XFF.
# nginx: proxy_set_header X-Forwarded-For $remote_addr;
# With private_ranges, private-address LAN/VPN clients share the proxy's sign-in budget.
#BASKULE_TRUSTED_PROXIES=private_ranges
# Additional allowed origins (unset by default); needed for SSO callbacks or an untrusted outer proxy.
#PUBLIC_ORIGINS=https://baskule.example.com
# SSO example: optional OIDC provider, password sign-in kept on; publicOrigin fixes callback URLs.
#AUTH_CONFIG='{"version":1,"password":true,"publicOrigin":"https://baskule.example.com","providers":[{"id":"company","type":"oidc","name":"Company","options":{"clientId":"YOUR_CLIENT_ID","clientSecret":"YOUR_CLIENT_SECRET","discoveryUrl":"https://id.example.com/.well-known/openid-configuration"}}]}'
# Memory cap for the platform worker (default 3g).
#WORKERD_MEMORY=3g
# Memory cap per computer (default 3Gi).
#COMPUTER_MEMORY=3Gi
# Trace UI bind (default 127.0.0.1), independent of BASKULE_BIND; requires COMPOSE_PROFILES=traces.
#BASKULE_TRACES_BIND=127.0.0.1

# Network and DNS for host Docker computers.
#COMPUTER_NETWORK=${COMPOSE_PROJECT_NAME}-computers
#COMPUTER_DNS=1.1.1.1,8.8.8.8

# External bucket. Keep the bucket and prefix stable across restarts and deploys.
#S3_BUNDLED_REPLICAS=0
#S3_ENDPOINT=https://s3.example.com
#S3_REGION=us-east-1
#WORKERD_BUCKET_NAME=baskule
#S3_PREFIX=baskule-v1
#S3_ACCESS_KEY=
#S3_SECRET_KEY=
```
<!-- install-env:end -->

You can download this commented example with
`curl -fL https://github.com/baskule/baskule/releases/latest/download/baskule.env.example -o .env`.
No value in it is required. Keep an edited `.env` private. Secrets are generated in separate storage, platform,
and computerd volumes; explicit environment values override them. Keep the installation directory
and Compose project name stable.

## Open it

Open the link from `docker compose logs setup` and create the first admin. The link works once, then becomes
useless. Initial image pulls can take several minutes. In **Admin → AI → Models**, configure your provider and
model, then invite people. Password sign-in is enabled by default.

### Built-in HTTPS (recommended)

Point your domain's DNS at the machine and allow inbound TCP ports 80 and 443, plus UDP 443 for HTTP/3. Set these two lines in `.env`:

```dotenv
BASKULE_DOMAIN=baskule.example.com
BASKULE_EDGE=https
```

Run `docker compose up -d`, then read `docker compose logs setup`. The link uses `https://baskule.example.com`.
Caddy obtains and renews certificates, redirects HTTP to HTTPS, and keeps certificates in the edge data volume.
HTTPS publishes on all IPv4 and IPv6 interfaces, regardless of `BASKULE_BIND`.
No `PUBLIC_ORIGINS` is needed for password sign-in. Under rootless Docker, all built-in HTTPS clients share one
sign-in rate-limit budget because the edge cannot see their individual addresses. Browsers need HTTPS or localhost
for microphone access.

### Local access or SSH tunnel

With the default HTTP listener, open `http://127.0.0.1:47090`. For a remote machine, tunnel the loopback port:

```sh
ssh -L 47090:127.0.0.1:47090 user@server
```

Open the setup link on your own machine while the tunnel runs.

### Your own reverse proxy

Keep the default loopback HTTP bind. With Caddy on the host:

```caddyfile
baskule.example.com {
    reverse_proxy 127.0.0.1:47090
}
```

Set `BASKULE_TRUSTED_PROXIES=private_ranges` in `.env` for a host-local proxy. Keep HTTP bound to loopback and
restrict access to trusted sources. Loopback binding alone is not an isolation boundary. Prefer exact proxy addresses
when possible. For a separate proxy, bind HTTP to a private address, restrict access to the proxy, and set
`BASKULE_TRUSTED_PROXIES` to its address or CIDR as seen by the edge. List multiple entries separated by spaces.
Forward Host, X-Forwarded-Proto, client IP, WebSockets, and streaming responses without buffering.

The proxy must **replace** X-Forwarded-For with its peer's address, rather than append client-supplied values.
Caddy does this by default. With nginx, use `proxy_set_header X-Forwarded-For $remote_addr;` instead of
`$proxy_add_x_forwarded_for`. With `private_ranges`, private-address LAN/VPN clients share the proxy's sign-in
rate-limit budget. Appending incoming X-Forwarded-For lets those clients spoof addresses and bypass that limit.
Run `docker compose up -d` after edits.

The edge trusts nobody by default. Explicit trust preserves the HTTPS scheme and host; no `PUBLIC_ORIGINS` is
needed for password sign-in. Without trust, set `PUBLIC_ORIGINS=https://baskule.example.com` to permit that origin;
all clients behind the proxy share its sign-in rate-limit bucket. Rootless Docker can hide client addresses;
enforce access and rate limits at your outer proxy. With `BASKULE_BIND=0.0.0.0`, restrict the HTTP port to your
proxy or trusted clients with a firewall. Only publish your HTTPS proxy.

To create the admin through your proxy, open `https://baskule.example.com/setup#token=` followed by the token from
the setup log. Optional `PUBLIC_URL=https://baskule.example.com` changes the printed link.

## Optional settings

The example above lists common settings. All settings are optional:

| Setting | Default | Purpose |
| --- | --- | --- |
| `BASKULE_DOMAIN`, `BASKULE_EDGE` | unset, `http` | Edge accepts lowercase `http` or `https`; HTTPS requires a domain and publishes TCP 80/443 and UDP 443 on all IPv4/IPv6 interfaces |
| `BASKULE_BIND`, `BASKULE_PORT` | `127.0.0.1`, `47090` | HTTP listener only; both settings are ignored by built-in HTTPS |
| `BASKULE_TRUSTED_PROXIES` | empty | Proxy addresses/CIDRs trusted to forward scheme, host and client IP |
| `PUBLIC_URL` | `https://<BASKULE_DOMAIN>` if set, otherwise `http://127.0.0.1:<BASKULE_PORT>` | Address printed in the setup link |
| `PUBLIC_ORIGINS` | unset | Additional allowed origins; set for SSO or an untrusted outer proxy |
| `AUTH_CONFIG` | password sign-in | Authentication JSON; `publicOrigin` fixes SSO callback URLs |
| `S3_ENDPOINT`, `S3_REGION`, `WORKERD_BUCKET_NAME` | local RustFS, `us-east-1`, `baskule` | Shared storage |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | generated local keys | External storage credentials |
| `S3_PREFIX` | `baskule-v1` | Dedicated workerd prefix inside the bucket |
| `S3_BUNDLED_REPLICAS` | `1` | Set to `0` for external S3 or R2 |
| `WORKERD_MEMORY`, `COMPUTER_MEMORY` | `3g`, `3Gi` | Memory caps |
| `COMPOSE_PROFILES` | unset | Set `traces` to enable the trace collector |
| `BASKULE_TRACES_BIND`, `BASKULE_TRACES_PORT` | `127.0.0.1`, `47098` | Trace UI listener, independent of the HTTP and HTTPS edge |

Each computer has its own resource limits. See [installation settings](installation-settings.md) for app settings.
The computerd entrypoint discovers the socket group automatically and runs as `node`.
The socket grants Docker administration privileges. Docker must expose the iptables
DOCKER-USER chain; nftables-only Docker is unsupported. The private-network guard
fails closed: ensure returns HTTP 503 without creating a computer if rules cannot be verified.
`COMPUTER_DNS` defaults to public resolvers because private DNS upstreams are blocked.
See [computerd](../computerd/README.md) for isolation and backend details.

## SSO

Set `AUTH_CONFIG` in `.env`, with `publicOrigin` and `PUBLIC_ORIGINS` pointing to the public HTTPS URL. The example
keeps passwords enabled alongside OIDC. Use `"password":false` for SSO only, then create the admin through the
setup link without a password and sign in through SSO with that email. Use
[installation settings](installation-settings.md#authentication-file) for providers and callbacks. Environment
references such as `{"env":"OIDC_SECRET"}` resolve from the optional `.env`. Run `docker compose up -d` after edits.
Switching between anonymous and authenticated modes has no migration. Back up first and follow the release's
documented steps; existing data must be removed.

Chat file attachments can be up to 100 MiB. If you run another proxy in front of Caddy, allow requests of that size.

## Use an external bucket

Compose creates a RustFS bucket on the Docker host by default. To put the durable data off-host, create an S3-compatible bucket and set `S3_ENDPOINT`, `S3_REGION`, `WORKERD_BUCKET_NAME`, `S3_ACCESS_KEY`, and `S3_SECRET_KEY` in your private `.env`. Set `S3_BUNDLED_REPLICAS=0` and give the installation a dedicated `S3_PREFIX`. The bucket must support conditional writes. Enable bucket versioning where supported. [Bucket requirements](storage-conformance.md)

## Backup and restore

Stop services and computers before copying state. Replace `<instance>` below with
`COMPUTERD_INSTANCE`, defaulting to the Compose project name (`docker compose config --format json | jq -r .name`):

```sh
docker compose down
docker ps -q --filter label=baskule.managed=true --filter label=baskule.instance="<instance>" | xargs -r docker stop
umask 077
docker compose run --rm -T backup > backup.tar.gz
```

Save the archive, Compose file, and optional `.env` off the machine. The archive includes generated secrets, the offline RustFS volume for bundled storage, and every host `baskule-space-*` disk labeled `baskule.managed=true` and
`baskule.instance=$COMPUTERD_INSTANCE`. Compose defaults the instance to its project name;
keep that name (or an explicit `COMPUTERD_INSTANCE`) unchanged on restore. Protect backups like credentials.
With external storage, also copy the entire configured bucket prefix to separate storage while workerd is stopped. Use your provider's backup tool or copy the prefix to a separate bucket. Preserve object keys and metadata, including attachment content types. Then start Compose again.

To restore, place the saved compose file and optional `.env` in a directory whose destination volumes are empty.
For external storage, restore the saved prefix to an empty destination prefix before starting the services. Run these commands:

```sh
docker compose run --rm -T restore < backup.tar.gz
docker compose up -d
```

Restore refuses nonempty platform volumes and any existing destination disk name. It recreates
disks with their original names and labels and preserves numeric owners, modes and symlinks.
The jobs refuse to proceed while workerd, the bundled bucket, or this installation’s computers are running. Computer containers are managed outside Compose.
Backup and restore mount the Docker socket read-only, which still grants Docker API administration.
They use temporary network-disabled containers, removed on exit, and temporary local archive space
large enough for all disks. Only standard local Docker volumes are supported for restore.
This archive format requires the matching release's restore command. Files under `/sandbox/space` persist;
other computer files are temporary. Restore the same release before updating.

## Update

Read release notes for migrations and the declared client/server compatibility window. Back up first and keep
the old compose file with the backup. Release notes list changes that cannot migrate existing data, with the affected data and deployment steps. Follow them before updating.

```sh
curl -fLO https://github.com/baskule/baskule/releases/latest/download/docker-compose.yml
docker compose pull
for peer in baskule-workerd-b baskule-workerd-a; do
  docker compose up -d --wait --wait-timeout 120 --no-deps "$peer" || exit
done
docker compose run --rm --no-deps baskule-bootstrap
docker compose up -d --no-deps baskule-computer-image baskule-computerd
```

The loop waits for the standby's `/ready` before replacing the active worker. Caddy stays up and serves the new web files after the bootstrap job publishes them. If a release changes the Caddy configuration, follow its instructions for restarting the edge. Use the rolling procedure for compatible builds and follow the release's upgrade procedure when the workerd binary changes. Check sign-in and a computer command after reconnecting. [Workerd upgrades](runtime.md#upgrading-workerd-installations)

`docker compose down` stops services and retains data. `docker compose down -v` deletes Compose volumes and secrets.
Computers and their disks are separate: in a source checkout, `deploy/down.sh --purge` also removes
this installation’s labeled computer containers, disks, and computers network. Use the same
Compose project name and `COMPUTERD_INSTANCE` as the installation.
To wipe the installation, preserve backups, remove the volumes, then start the release with a fresh setup link.

## Troubleshooting

- `docker compose ps -a` shows health and one-shot exit status.
- `docker compose logs setup baskule-bootstrap` shows setup and secret generation failures.
- `docker compose logs baskule-workerd-a baskule-workerd-b` shows platform errors.
- `docker compose logs baskule-computerd` shows computer startup errors.
- Both workerd peers report health at `:47092/ready`.
- A GHCR permission error can come from stale credentials. Run `docker logout ghcr.io`, then retry the pull.

For optional traces, set `COMPOSE_PROFILES=traces` and
`BASKULE_OTLP_TRACES_URL=http://baskule-traces:4318/v1/traces` in `.env`. The trace UI defaults to `127.0.0.1:47098`;
`BASKULE_TRACES_BIND` and `BASKULE_TRACES_PORT` change it independently of the edge. Restarting it clears traces.
Starting with `--profile '*'` is unsupported: it also starts the edge inheritance templates. Use named profiles such as `traces`.

## Idle spaces

Workerd can evict ControlCell after ten seconds without active references. SpaceCell uses `preventEviction`. Baskule closes its embedded T3 and Pi runtimes after five minutes without requests, sockets, or active runs. The next request that needs the runtimes boots them from durable storage. [Space lifecycle](runtime.md#space-lifecycle)
