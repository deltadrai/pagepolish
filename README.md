# pagepolish

**pagepoli.sh**: your team comments on any web page, and a coding agent turns
the agreed comments into a change that you review and publish.

- **Git sites and folder pages.** It serves sites from any git host, and plain
  pages from a WebDAV folder such as Nextcloud.
- **Live, shared comments on every page.** Colleagues see each other's
  comments within seconds.
- **Any ACP coding agent.** Mistral Vibe is built in.
- **One container, your own login.** Sign-in goes through your OIDC provider.
  No database, no queue, no access to the container runtime.

## Where it sits

```mermaid
flowchart LR
  users["People's browsers"] --> proxy["Your reverse proxy"]
  proxy --> server
  subgraph box["pagepolish container"]
    server["pagepolish server"]
    agent["Coding agent<br/>own user, throwaway copy"]
    reviewer["Reviewer agent"]
    server --> agent
    server --> reviewer
  end
  server <--> login["Your OIDC login"]
  server <-->|"read, push review branches, publish"| git["Git host<br/>site repositories"]
  server <-->|"optional"| dav["WebDAV folder"]
  server <--> state["State repository<br/>comments, reviews, config"]
  agent --> model["Model API"]
  reviewer --> model
  git -.-> hosting["Your static hosting<br/>serves the published branch"]
```

## How it works

1. **Discuss.** Open a page and comment on it. Everyone sees the comments and
   replies live. Resolve a thread you do not want sent.
2. **Send to polisher.** When the comments are agreed, an editor presses
   **Send to polisher** in the Polisher section of the Comments panel. The
   polisher, a coding agent, edits a throwaway copy of the site and answers
   each thread.
3. **Review the preview.** The change lands on a review branch, with a preview
   and a diff. Comment on the preview and send another round if needed.
4. **Publish.** A human publishes the review onto the default branch, or
   discards it.

Folder pages have no preview: the change is checked and written in place at
once, with a dated backup next to each changed file.

More in [How it works](docs/how-it-works.md).

## Quick start

You need a host with Docker or Podman, a reverse proxy that does TLS, an OIDC
provider, an empty git repository for the state, and an API key for the
agent. The [full list](docs/quickstart.md#1-what-you-need) says which of these
are secrets.

1. Push this `pagepolish.toml` to the empty state repository:

   ```toml
   [roles]                     # OIDC group names
   comment = ["pages"]         # comment includes view
   edit    = ["pages-write"]   # and send to agent, publish

   [[site]]
   name = "docs"               # served at /docs/
   git  = "https://git.example.com/acme/docs.git"

   [agent]
   env = ["MISTRAL_API_KEY"]   # the only secret the agent gets
   ```

2. In your OIDC provider, create a confidential client with the redirect URI
   `https://<your host>/_pagepolish/callback`. Put the user's groups into the
   ID token, in a claim named `groups`.

3. Write `pagepolish.env` (keep it private, `chmod 600`):

   ```
   PAGEPOLISH_PUBLIC_URL=https://<your host>
   PAGEPOLISH_STATE_REPO=https://git.example.com/acme/pagepolish-state.git
   PAGEPOLISH_OIDC_ISSUER=https://id.example.com/realms/acme
   PAGEPOLISH_OIDC_CLIENT_ID=pagepolish
   PAGEPOLISH_OIDC_CLIENT_SECRET=change-me
   PAGEPOLISH_GIT_CREDENTIALS=https://bot:TOKEN@git.example.com
   MISTRAL_API_KEY=change-me
   ```

   The git token needs write access to the state repository and to the site
   repositories.

4. Run the container (with Podman, write `podman run` instead):

   ```sh
   docker run -d --name pagepolish --restart unless-stopped \
     --env-file pagepolish.env \
     -v pagepolish-data:/data \
     -p 127.0.0.1:8080:8080 \
     ghcr.io/deltadrai/pagepolish:v0.3.0
   ```

5. Point your reverse proxy at `127.0.0.1:8080`, then open
   `https://<your host>/docs/`. Each site lives at `/<site>/`.

The [full walk-through](docs/quickstart.md) covers identity providers such as
Gitea and Nextcloud, folder pages, secrets from files, proxy examples and the
[checklist before you go live](docs/quickstart.md#7-before-you-go-live).

## Security in one paragraph

All sites, folder pages and pagepolish itself share one web origin, so every
page author is trusted: a script on one page acts with the rights of whoever
views it. The agent edits a throwaway copy of the files, as its own user with
no capabilities, and the server applies only the changes it allows. The agent
does have network access, for its model API. Folder edits go live at once, so
they must first pass a fixed check and a reviewer agent. That is a strong
filter, not a guarantee. Read the [security model](docs/security.md) before
you let others in.

## Documentation

- [Quick start](docs/quickstart.md): the full setup, step by step
- [How it works](docs/how-it-works.md): comments, git sites, folder pages, roles
- [Configuration](docs/configuration.md): environment variables,
  `pagepolish.toml`, the data volume
- [Security model](docs/security.md): whom you trust with what
- [Other agents](docs/agents.md): Gemini CLI, Claude Code, and the reviewer
- [Development](docs/development.md): tests, end-to-end, soak and sandbox

## Licence

Apache-2.0, see `LICENSE` and `NOTICE`. The vendored Annotate client keeps its
MIT licence (`vendor/annotate/LICENSE`). Mistral Vibe in the image is
Apache-2.0.
