# Development

Node 22 or later and `git`.

| Command | What it does |
|---|---|
| `npm ci` | installs the dependencies (`smol-toml`; Playwright for the end-to-end test only) |
| `npm test` | unit tests (`test/unit/`) |
| `npm run e2e` | end-to-end test: the real server, a fake OIDC provider, local git remotes, a fake WebDAV server and two browsers (Playwright). With `VIBE_ACP_BIN=$(command -v vibe-acp)` it also runs the real Vibe against a scripted model; without it the agent checks are skipped. Run `npx playwright install chromium` once before. |
| `node test/soak.mjs` | soak test: serving, caching and state flushes at many times the normal rate; checks that memory, file handles, processes and the data directory do not grow. `SOAK_SECONDS` sets the length (default 180). Linux only. |
| `podman run --rm -v "$PWD/test:/app/test:ro" pagepolish sandbox` | sandbox test inside the image, after `podman build -t pagepolish -f Containerfile .`: a scripted agent tries to read the server's secrets and state and fails |

`PAGEPOLISH_UNSAFE_SAME_USER=1` lets the end-to-end test run agents as your
own user.

CI (`.github/workflows/image.yml`) runs the unit, end-to-end and soak tests,
builds the image, runs the sandbox test, and on `main` and `v*` tags
publishes a multi-arch image (amd64, arm64) to `ghcr.io`. It prints the image
digest in the job summary.
