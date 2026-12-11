# pagepolish: the server and the reference agent (Mistral Vibe) in one image.
# The server runs as pagepolish (uid 1000) and starts the agent as
# pagepolish-agent (uid 1001); image/entrypoint.sh prepares /data and drops
# from root to the server's user. Build context: the repository root.
#   podman build -t pagepolish -f Containerfile .
#   podman run --rm -v "$PWD/test:/app/test:ro" pagepolish sandbox
# Published multi-arch to ghcr.io/deltadrai/pagepolish by
# .github/workflows/image.yml.
# node:24-trixie-slim, multi-arch index (amd64, arm64), pinned 2026-12-11.
FROM docker.io/library/node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

# util-linux for setpriv. The base image's node user (uid 1000) makes way for
# pagepolish; the agent's primary group is the one it shares with the server
# (a process started with a uid keeps no supplementary groups).
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git git-lfs python3 python3-pip tini util-linux; \
    rm -rf /var/lib/apt/lists/*; \
    userdel --remove node; \
    groupadd --gid 1002 pagepolish-work; \
    groupadd --gid 1000 pagepolish; \
    useradd --uid 1000 --gid pagepolish --groups pagepolish-work --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin pagepolish; \
    useradd --uid 1001 --gid pagepolish-work --no-create-home --home-dir /data/work/agent-home --shell /usr/sbin/nologin pagepolish-agent

# Vibe 3.2.2 from hash-locked wheels (every package and hash fixed).
COPY image/requirements.txt image/install-vibe.sh /tmp/vibe/
RUN HOME=/tmp /tmp/vibe/install-vibe.sh /tmp/vibe/requirements.txt /opt/vibe /usr/bin/python3 && rm -rf /tmp/vibe

# The app, owned by root and read-only for both users.
WORKDIR /app
COPY package.json package-lock.json /app/
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY server.mjs /app/
COPY src /app/src
COPY public /app/public
COPY vendor /app/vendor
COPY agents /app/agents
COPY image/entrypoint.sh /usr/local/bin/
RUN chmod -R go-w /app && chmod 755 /usr/local/bin/entrypoint.sh

ENV PAGEPOLISH_DATA_DIR=/data PAGEPOLISH_PORT=8080 NODE_ENV=production \
    PATH=/opt/vibe/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
