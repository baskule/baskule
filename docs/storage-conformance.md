# Workerd bucket requirements

A workerd cluster needs a dedicated bucket or prefix. Compose creates a RustFS bucket by default. An external S3-compatible bucket must provide atomic `If-Match` and `If-None-Match` writes with reliable ETags. Kubernetes can also use a native GCS bucket, which uses generation preconditions. Give workerd permission to list, read, write and delete objects under the installation prefix. Use Workload Identity for native GCS.

Workerd verifies the bucket's conditional-write behavior at startup and refuses to become ready when it fails. Check the runtime logs for the failing precondition and query the private peer listener's `/ready` endpoint before sending traffic. Treat an untested S3-compatible product as unverified until both startup validation and a live failover check pass.

See the [workerd cluster announcement](https://developers.cloudflare.com/changelog/post/2026-12-03-workerd-self-hosted-durable-objects/) and [Baskule runtime operations](runtime.md).
