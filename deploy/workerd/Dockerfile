# syntax=docker/dockerfile:1.7
FROM node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl jq && rm -rf /var/lib/apt/lists/*
COPY scripts/install-workerd.sh /tmp/install-workerd.sh
RUN /tmp/install-workerd.sh /usr/local/bin/workerd && rm /tmp/install-workerd.sh
COPY --chmod=0755 deploy/workerd/backup.sh /usr/local/bin/baskule-backup
COPY --chmod=0755 deploy/workerd/jobs.sh /usr/local/bin/baskule-workerd-job
COPY LICENSE THIRD_PARTY_NOTICES.md /usr/share/licenses/baskule/
COPY deploy/workerd/upstream-LICENSE /usr/share/licenses/workerd/LICENSE
LABEL org.opencontainers.image.source=https://github.com/baskule/baskule org.opencontainers.image.licenses="MIT AND Apache-2.0"

FROM runtime AS release
WORKDIR /app
COPY platform/dist/ /app/
RUN mkdir -p /var/lib/workerd && chown 1000:1000 /var/lib/workerd
USER 1000:1000
ENTRYPOINT ["baskule-workerd-job", "run"]
