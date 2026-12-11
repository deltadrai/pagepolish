# pagepolish

pagepoli.sh serves your static sites behind your own login and puts a comment
bar on every page. Colleagues discuss a page in shared, live comments. When
the comments are agreed, an editor sends them to an AI coding agent. The agent
edits the page. A human publishes the result.

It runs as one container. It needs no database, no queue and no access to the
container runtime.

```
┌ any page ───────────────────────────────────────────────────────────────┐
│  Anna: "Make the price table wider."                                    │
│  Ben:  "+1, and the footer date is wrong."                              │
├─────────────────────────────────────────────────────────────────────────┤
│  pagepolish bar:  2 open threads · [Send to agent]                      │
└─────────────────────────────────────────────────────────────────────────┘
```

What it serves:

| Kind | Source | Where | When the agent edits |
|---|---|---|---|
| Git site | any git remote over HTTPS | `/<site>/` | on a review branch, in rounds, with a preview; a human publishes |
| Folder pages | one WebDAV folder (Nextcloud, ownCloud, ...) | `/` | in place, at once, with a dated backup next to the file |

Comments, review state and the configuration live as plain JSON and TOML in
one git repository that you own (the state repository). They survive the
container and can be read without pagepolish.

## Quick start

### 1. What you need

| Item | Secret? | Used for |
|---|---|---|
| `PAGEPOLISH_PUBLIC_URL`, for example `https://pages.example.com` | no | links, cookies, the `Origin` check |
| `PAGEPOLISH_STATE_REPO`, the HTTPS URL of an empty git repository | no | configuration, comments, reviews |
| OIDC issuer URL and client id | no | login |
| OIDC client secret | yes | login |
| git credentials, one per git host | yes | the site repositories and the state repository |
| the agent's API key, for example `MISTRAL_API_KEY` | yes | the reference agent, Mistral Vibe |
| WebDAV URL, user and app password | yes (password) | only for folder pages |

You also need a host with Docker or Podman, and a reverse proxy that does
TLS for the public URL.

### 2. Fill the state repository

Create an empty git repository on any HTTPS git host. Add one file to it,
`pagepolish.toml`, and push it. The server does not start without it.

```toml
[roles]                         # OIDC group names; a user needs one of them
view    = ["pages", "pages-write"]
comment = ["pages", "pages-write"]
edit    = ["pages-write"]       # send to agent, publish, discard

[[site]]
name = "docs"                   # served at /docs/
git  = "https://git.example.com/acme/docs.git"
# branch = the remote's default branch
# dir    = the first of pages/ page/ site/ www/ in the repository

[folder]                        # optional: a WebDAV folder served at /
webdav = "https://cloud.example.com/remote.php/dav/files/pages-bot/pages/"
user   = "pages-bot"            # the password is PAGEPOLISH_WEBDAV_PASSWORD

[agent]
command    = ["vibe-acp"]
env        = ["MISTRAL_API_KEY"] # the only secret the agent gets
time_limit = 900                 # seconds per round
```

Delete `[[site]]` or `[folder]` if you do not use them. Credentials never go
into these URLs: the server refuses `user:password@`.

A site repository needs a folder with the pages in it: `pages/`, `page/`,
`site/` or `www/`, or any folder you name with `dir`.

### 3. Register the login client

In your OIDC provider, create a confidential client:

- redirect URI: `<public url>/_pagepolish/callback`, for example
  `https://pages.example.com/_pagepolish/callback`;
- scopes `openid profile email` (see `PAGEPOLISH_OIDC_SCOPES` and
  [Identity providers](#identity-providers)); authorization code flow with PKCE;
- the user's groups in the **ID token**, in a claim named `groups` (or set
  `PAGEPOLISH_OIDC_GROUPS_CLAIM`).

The issuer must be an `https://` URL. `http://` is accepted only for a
provider on the loopback address of the same machine.

#### Identity providers

Some providers put the groups into the ID token only when the `groups` scope
is requested. Without it every user has no roles and is turned away.

- **Gitea**: set `PAGEPOLISH_OIDC_SCOPES="openid profile email groups"`. The
  `groups` claim then lists the user's organisations and teams; see Gitea's
  documentation for the exact names, and use those in `[roles]`.
- **Nextcloud** (OIDC apps): likewise request the `groups` scope the same way.
- The claim name stays configurable with `PAGEPOLISH_OIDC_GROUPS_CLAIM`.

### 4. Write the env file

`pagepolish.env`, one `NAME=value` per line, no quotes:

```
PAGEPOLISH_PUBLIC_URL=https://pages.example.com
PAGEPOLISH_STATE_REPO=https://git.example.com/acme/pagepolish-state.git
PAGEPOLISH_OIDC_ISSUER=https://id.example.com/realms/acme
PAGEPOLISH_OIDC_CLIENT_ID=pagepolish
PAGEPOLISH_OIDC_CLIENT_SECRET=change-me
PAGEPOLISH_GIT_CREDENTIALS=https://bot:TOKEN@git.example.com
PAGEPOLISH_WEBDAV_PASSWORD=app-password
MISTRAL_API_KEY=change-me
```

`PAGEPOLISH_GIT_CREDENTIALS` is a space-separated list of
`https://user:token@host` entries, one per git host. This variable is the one
place git credentials go. The token needs read access to the site
repositories and read and write access to the state repository. Agent rounds
push review branches to the site repositories, so it needs write access
there too (publishing pushes to the default branch unless the site says
`publish = "branch"`).
A `PAGEPOLISH_GIT_CREDENTIALS` entry is only the lookup format of git's
credential store: the server writes it to a `0600` file, and git sends the
token as an HTTP Basic `Authorization` header. It is never used as a request
URL and never appears on a command line. Entries must be `https` (plain `http`
only for `localhost`, `127.0.0.1` and `::1`), with a user, a token, a host and
nothing else: no path, query or fragment. A token with a reserved
character (`/`, `?`, `#`, `@` and the like) must be percent-encoded, for
example `@` as `%40`. The server refuses to start otherwise, naming the
entry's position, and host where it can be read, never the token.
`PAGEPOLISH_WEBDAV_PASSWORD` is only for folder pages. Keep the file private
(`chmod 600`).

To keep secrets out of the environment, each of `PAGEPOLISH_GIT_CREDENTIALS`,
`PAGEPOLISH_WEBDAV_PASSWORD` and `PAGEPOLISH_OIDC_CLIENT_SECRET` also has a
`_FILE` variant that holds a path. The file's content is used, a trailing
newline dropped (for the credentials, entries may be separated by newlines).
Set the plain variable or the `_FILE` one, not both. This fits Docker and
Podman secrets, which are mounted under `/run/secrets/`:

```
PAGEPOLISH_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret
PAGEPOLISH_GIT_CREDENTIALS_FILE=/run/secrets/git_credentials
PAGEPOLISH_WEBDAV_PASSWORD_FILE=/run/secrets/webdav_password
```

An unreadable file stops the server with an error that names the variable and
the path.

### 5. Run the container

```sh
docker run -d --name pagepolish --restart unless-stopped \
  --env-file pagepolish.env \
  -v pagepolish-data:/data \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/deltadrai/pagepolish:v0.1.0
```

The same with Podman:

```sh
podman run -d --name pagepolish --restart unless-stopped \
  --env-file pagepolish.env \
  -v pagepolish-data:/data \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/deltadrai/pagepolish:v0.1.0
```

Notes:

- Use default settings. Do not add `--user`, `--cap-drop=all`,
  `--read-only` or `--privileged`. The container starts as root, prepares
  `/data`, and drops to its own user, keeping only `CAP_SETUID`,
  `CAP_SETGID` and `CAP_KILL`. Docker and Podman (rootless too) grant what
  that needs by default.
- Use a named volume for `/data`.
- To pin the image, use the digest the release workflow prints, as
  `ghcr.io/deltadrai/pagepolish@sha256:...`.
- Add `-e TZ=Europe/Berlin` if you want folder backups named in local time.
  The default is UTC.
- Check it: `curl http://127.0.0.1:8080/healthz` answers `OK`. The log
  (`docker logs pagepolish`) says `listening on ...` and, if agent rounds are
  possible, `agent user pagepolish-agent is available`.

### 6. Route your reverse proxy to it

pagepolish speaks plain HTTP on port 8080 and builds all its URLs from
`PAGEPOLISH_PUBLIC_URL`. The proxy only has to do TLS and pass requests on.

```
# Caddy
pages.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

```
# nginx
server {
    listen 443 ssl;
    server_name pages.example.com;
    # ssl_certificate ...;
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
    }
}
```

Open `https://pages.example.com/`. You are sent to your identity provider and
back. The first site is at `/docs/`.

To add a site later, add a `[[site]]` entry to `pagepolish.toml` and push. The
server picks it up within `PAGEPOLISH_POLL_SECONDS` (2 minutes by default). It
needs no restart and no change to the proxy.

### 7. Before you go live

- Read the [Security model](#security-model). It says whom you trust with
  what.
- With folder pages: check that your WebDAV server answers `412` to a `COPY`
  with `Overwrite: F` onto a file that exists. pagepolish relies on it to
  never overwrite an earlier backup when it picks a backup name. It is
  tested against the test suite's fake WebDAV server only. With two files
  `a.txt` and `b.txt` in the folder:

  ```sh
  curl -u pages-bot -s -o /dev/null -w '%{http_code}\n' -X COPY -H 'Overwrite: F' \
    -H 'Destination: https://cloud.example.com/remote.php/dav/files/pages-bot/pages/b.txt' \
    https://cloud.example.com/remote.php/dav/files/pages-bot/pages/a.txt
  ```

  This must print `412`, and `b.txt` must be unchanged.

## How it works

### Comments

Every HTML page the server serves gets the bar and Annotate (a pinned,
vendored copy of `@reviewjs/annotate`). Users with the `comment` role write
comments on the page. Colleagues see new comments and replies within a few
seconds. Resolve a thread you do not want sent.

Comments are stored in the state repository as
`comments/<scope>/<page>.json`. The scope says where a discussion lives:

| Scope | Page |
|---|---|
| `live~<site>` | the live pages of a git site |
| `folder` | folder pages |
| `<review id>` | the preview pages of one review |

The server writes comments to disk at once. It commits and pushes them in
the background, about once a minute and on shutdown.

### Git sites

1. **Send.** On a live page, an `edit` user presses **Send to agent**. All
   open threads of that site (all its pages) go to the agent. A review starts
   on a new branch, `review/<id>`.
2. **Round.** The agent edits a throwaway copy of the site folder. The server
   commits the allowed changes, pushes `review/<id>` to the site's remote and
   takes you to the preview, `/_pagepolish/preview/<id>/<page>`. The agent's
   answer to each thread is posted as a reply.
3. **More rounds.** Comment on the preview and press **Send to agent** again.
4. **Preview.** The bar shows the round's status, the changes (diff) and the
   history. A round that adds scripts, frames or event handlers, or that the
   reviewer refuses (see Security model), carries a warning. A warning does
   not stop you; publishing is your decision.
5. **Publish** rebases `review/<id>` onto the default branch, pushes it, and
   removes the review branch. The threads are resolved. **Discard** deletes
   the branch and opens the threads again. With `publish = "branch"` on the
   site, publishing only pushes `review/<id>` and a human merges it.

The default branch is polled. Commits pushed by other means show up within
`PAGEPOLISH_POLL_SECONDS`.

Site rules for the agent go in `PAGEPOLISH.md` (or `PAGES.md`) at the root of
the repository, on the default branch.

### Folder pages

Files in the WebDAV folder are served at `/` (`/offer.html`,
`/team-x/plan.html`). A git site with the same name hides a folder of that
name.

1. **Send to agent** on a folder page takes that page's open threads.
2. The server copies the page and the files it uses (relative `src`, `href`
   and CSS `url()` in the same folder or below, if they are `.css`, `.js`,
   `.svg` or `.txt`) into a throwaway copy. Other pages it links to are not
   copied: an edit changes one page, so send from each page. The agent edits
   that copy. Only those files may change: no new, removed or renamed files,
   no dotfiles.
3. The change is written only if the fixed check and the reviewer agent both
   accept it (see Security model). Otherwise nothing is written, the threads
   stay open, and the bar says why.
4. For each changed file the server first copies the original next to it as
   `<name>.YYYY-MM-DD-HHMM.<ext>` (server local time; UTC in the image unless
   you set `TZ`; a second backup in the same minute gets `-2`, then `-3`,
   before the extension), then writes the new content. If anyone changed a file
   meanwhile, or a write fails, nothing more is written, and the server writes
   back the original content it read (from memory) to the files already
   written and to the one whose write failed. If that fails too, the bar says
   the edit may be partly written. The backups stay next to the files as your
   manual undo.
5. **Undo = rename the backup back** (in your file manager). Nextcloud's file
   versions are a second net.

Site rules for a folder page go in a `PAGEPOLISH.md` (or `PAGES.md`) in the
page's folder.

### Roles

| Role | May |
|---|---|
| `view` | see sites, folder pages and previews |
| `comment` | view, and comment on every page |
| `edit` | comment, send to agent, publish, discard |

A higher role includes the lower ones. Roles apply to the whole installation,
not to single sites. No session means no content: every path, files
included, goes to the login first.

## Configuration reference

### Environment variables

Empty variables count as unset.

| Variable | Default | Meaning |
|---|---|---|
| `PAGEPOLISH_PUBLIC_URL` | required | the public `http(s)` URL; `https` makes the cookies `Secure` |
| `PAGEPOLISH_STATE_REPO` | required | git URL of the state repository; no `user:pass@` |
| `PAGEPOLISH_OIDC_ISSUER` | required | OIDC issuer; discovery at `/.well-known/openid-configuration` |
| `PAGEPOLISH_OIDC_CLIENT_ID` | required | client id |
| `PAGEPOLISH_OIDC_CLIENT_SECRET` | required (or `_FILE`) | client secret |
| `PAGEPOLISH_OIDC_GROUPS_CLAIM` | `groups` | ID token claim that holds the groups |
| `PAGEPOLISH_OIDC_SCOPES` | `openid profile email` | space-separated scopes requested at login; must contain `openid` |
| `PAGEPOLISH_GIT_CREDENTIALS` | empty | space-separated `https://user:token@host` entries (https only; no path, query or fragment) |
| `PAGEPOLISH_WEBDAV_PASSWORD` | empty | password for `[folder].user` |
| `PAGEPOLISH_OIDC_CLIENT_SECRET_FILE`, `PAGEPOLISH_GIT_CREDENTIALS_FILE`, `PAGEPOLISH_WEBDAV_PASSWORD_FILE` | unset | path of a file holding the secret instead of the variable; not both |
| `PAGEPOLISH_DATA_DIR` | `./data` (the image: `/data`) | where everything is kept |
| `PAGEPOLISH_HOST` | `0.0.0.0` | listen address |
| `PAGEPOLISH_PORT` | `8080` | listen port |
| `PAGEPOLISH_POLL_SECONDS` | `120` | how often the state repository and the site remotes are checked |
| `PAGEPOLISH_STATE_PUSH_SECONDS` | `60` | how often comments and reviews are pushed to the state repository |
| `PAGEPOLISH_FOLDER_CACHE_SECONDS` | `10` | how long a cached folder file is served without asking WebDAV |
| `PAGEPOLISH_SESSION_HOURS` | `12` | session lifetime |
| `PAGEPOLISH_AGENT_USER` | `pagepolish-agent` | OS user the agent runs as |
| `PAGEPOLISH_REVIEW_HOME_TEMPLATE` | the app's `agents/vibe/` (the image: `/app/agents/vibe/`) | server-owned directory the reviewer's fresh home is seeded from |
| `PAGEPOLISH_UNSAFE_SAME_USER` | `0` | `1` or `true`: run the agent as the server's own user if `PAGEPOLISH_AGENT_USER` is missing. For development only: it removes the separation. |
| `PAGEPOLISH_GIT_AUTHOR_NAME` | `pagepolish` | author name of the commits the server makes |
| `PAGEPOLISH_GIT_AUTHOR_EMAIL` | `pagepolish@localhost` | author email of the same |

Positive integers only for the `..._SECONDS`, `..._HOURS` and `..._PORT`
variables. The server also reads `TZ` (backup names). It passes `PATH`,
`LANG`, `LC_ALL`, `SSL_CERT_FILE` and the usual proxy variables (`HTTP_PROXY`,
`HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, lower case too) to the agent.
Everything else reaches the agent only if `[agent].env` names it.
`PAGEPOLISH_*` variables are never passed on.

If `PAGEPOLISH_AGENT_USER` does not exist and the unsafe flag is not set, the
server still runs but agent rounds are off, and the log says so.

### `pagepolish.toml`

Read from the root of the state repository. A change is picked up within
`PAGEPOLISH_POLL_SECONDS`. A broken file is logged and the last good one stays
in force. At start the server needs a valid file.

| Key | Default | Meaning |
|---|---|---|
| `[roles]` `view`, `comment`, `edit` | `[]` each | lists of group names; at least one group in total |
| `[[site]]` `name` | required | URL segment: letters, digits, `.`, `_`, `-`, at most 64, starting with a letter or digit; unique; not `_pagepolish` |
| `[[site]]` `git` | required | `http(s)://` URL of the remote; no `user:pass@` |
| `[[site]]` `branch` | the remote's default branch | branch that is served |
| `[[site]]` `dir` | first of `pages/`, `page/`, `site/`, `www/` | folder of the repository that is served |
| `[[site]]` `publish` | `"push"` | `"push"`: publishing pushes to the branch; `"branch"`: it only pushes `review/<id>` |
| `[folder]` `webdav` | required with `[folder]` | `http(s)://` URL of the WebDAV folder |
| `[folder]` `user` | required with `[folder]` | WebDAV user |
| `[agent]` `command` | `["vibe-acp"]` | the ACP agent, as an argument list |
| `[agent]` `env` | `[]` | names of environment variables passed to the agent; not `PAGEPOLISH_*` |
| `[agent]` `time_limit` | `900` | seconds per round (then cancel, then kill) |
| `[review]` `command` | the `[agent]` command | the reviewer agent |
| `[review]` `policy` | empty | your own text for the reviewer, at most 4000 characters |
| `[review]` `folder` | `"refuse"` | `"refuse"`: a refusal stops the folder edit; `"warn"`: the edit is written anyway and the bar warns; `"off"`: the reviewer is not asked |
| `[review]` `time_limit` | `300` | seconds for the reviewer |

### The data volume

Everything is under `/data`. Comments, reviews and the configuration live in
the state repository, and the clones and caches come back. But the server
pushes its changes there only every `PAGEPOLISH_STATE_PUSH_SECONDS` (60 by
default), so losing the volume loses what was not pushed yet: up to that many
seconds of comments and review changes, more while the state repository
cannot be reached. Run logs are lost too. Users have to log in again, because
the session key is generated on the first start and kept in the volume.

| Path | Holds |
|---|---|
| `/data/server/` | state repository clone, site clones and worktrees, WebDAV cache, run logs, session key, git credentials. Private to the server. |
| `/data/work/runs/` | the agent's throwaway copies; cleared at start |
| `/data/work/agent-home/` | the agent's home (for Vibe: sessions and `.vibe/config.toml`) |

## Security model

Read this before you give it to others.

- **One origin, one owner (accepted risk).** All sites, folder pages and the
  app share one origin. Anyone who can put a page onto the system, by a
  commit to a site repository or write access to the WebDAV folder, can ship
  a script that acts with the rights of whoever views that page. It can read
  other pages, comment, send to the agent and publish. Any page's script can
  also read the session token from `/_pagepolish/api/me`. This is like
  project pages under one `github.io` user: every page author is trusted. If
  you cannot accept that, keep untrusted authors out of the folder and the
  repositories.
- **`edit` can change anything** on a site, scripts included, through the
  agent. Give it to the people you would let edit the sites.
- **Agent-written previews run in your browser with your rights.** The agent
  writes the preview, and anyone who can comment can ask it for something.
  Read a round's warnings before you open its preview. From the moment a
  round's warnings are known, the server holds the review's preview for
  each user until that user presses **Open the preview anyway** in the bar.
  That acknowledgement is stored on the server; no link or URL can stand in
  for it. A held preview's pages show only the warnings, and its other files
  are refused (409). A later round with warnings holds the preview again, and
  the bar never loads a held preview by itself. Files of a preview other than
  pages are sent with `Content-Security-Policy: sandbox`, so an SVG opened
  directly cannot run script. On the live page the bar marks reviews with
  warnings.
- **Folder pages go live at once.** Nobody sees a folder edit before it is
  published, so it is written only if two checks agree. First, a small fixed
  check, best effort and not a boundary (it parses no HTML), refuses added
  `<script>`, `<iframe>`, `<frame>`, `<object>`, `<embed>`, `on...=` handlers
  and `javascript:` URLs, changed or added scripts, and any change to a `.js`
  file. Second, the reviewer agent reads the diff and answers allow or
  refuse (`[review] folder`, default `"refuse"`). On git sites a refusal is a
  warning on the round. The backup copy is the undo.
- **The reviewer is a strong filter, not a guarantee.** It is an LLM, and the
  diff it reads was written by an agent that may try to talk it round. It sees
  only the diff, fenced as data, fixed instructions and your `[review] policy`.
  It never sees the comments or the site rules. Every tool request it makes is
  refused. Anything but a clear "allow", a timeout or an error counts as a
  refusal.
- **The agent works in a sandbox of its own.**
  - pagepolish offers the agent no client filesystem and no terminal. The
    agent edits with its own tools.
  - It edits a throwaway copy of the files, never the repository or the
    folder. The server compares the copy with the original afterwards and
    applies only allowed changes.
  - It runs as its own user (`pagepolish-agent`), which cannot read the
    server's files, environment or data, and with no capabilities
    (`no_new_privs`).
  - pagepolish answers every permission request itself: reads, edits, searches
    and thinking inside the copy, and nothing else. Executing, fetching,
    deleting, moving and outside paths are refused.
  - The server keeps only `CAP_SETUID`, `CAP_SETGID` and `CAP_KILL`. It kills
    every process of the agent's user after each round.
  - **The agent has network access.** It needs it for its model API. It can
    send out what it was given, which is the copy of the page, and that goes
    to the model provider anyway.
  - If the container cannot start the agent under its own user, rounds are
    off. They do not run without the separation.
- **Vibe 3.2.2 limitation.** The reference agent's meta tools
  `run_typescript`, `search_tool_functions`, `skill` and `wait` run without
  asking pagepolish for permission. File access inside `run_typescript` does
  ask. The fences above still hold.
- **Size of a change.** The server reads what the agent changed into memory:
  a round or folder edit that writes a file over 10 MiB, or changes more
  than 500 files or 50 MiB in all, is undone and says so. That total counts
  the old and new size of changed files and the size of deleted ones. The
  reviewer sees only the size of a deleted file.
- **Rounds run one at a time** per installation. Cost and turn limits are the
  agent's own configuration; the per-round time limit is yours
  (`[agent] time_limit`).
- **Credentials** never go into URLs: the server refuses `user:pass@` in the
  configuration. Git credentials are kept in a private file in the data
  volume and handed to git through a credential helper. The agent does not
  get them.
- **State-changing requests** need a session and an `Origin` header equal to
  `PAGEPOLISH_PUBLIC_URL`.

## Using another ACP agent

pagepolish talks the Agent Client Protocol (ACP) over stdio. An ACP agent that
edits files with its own tools can replace Vibe: install it in a derived
image and point `[agent].command` at it.

Gemini CLI as an example (it speaks ACP with `gemini --acp`):

```Dockerfile
FROM ghcr.io/deltadrai/pagepolish:v0.1.0
USER root
RUN npm install --global @google/gemini-cli@0.73.0
```

Do not change the user or the entrypoint afterwards. The entrypoint has to
start as root.

```toml
[agent]
command = ["gemini", "--acp"]
env     = ["GEMINI_API_KEY"]
```

Put `GEMINI_API_KEY` in the env file, build the image
(`docker build -t my-pagepolish .`) and run that image. Keep the reviewer on
Vibe, as described below, or it becomes Gemini on its own defaults.

Claude Code works the same way through its ACP adapter: install
`@agentclientprotocol/claude-agent-acp` (command `claude-agent-acp`, key
`ANTHROPIC_API_KEY`).

These two setups were checked against the agents' docs and `--help` output
(the commands, the package names, the ACP flag). They have not been run end to
end through pagepolish. Each agent needs its own approval configuration, see
below: pagepolish can only decide the requests an agent sends it.

Two things to check for any agent:

- **Its own config must ask permission for every tool.** pagepolish decides
  each request, but only for tools that ask. Set the agent to ask for reads,
  edits and everything else, and to refuse paths outside its working
  directory. The agent runs as the user `pagepolish-agent` with the home
  `/data/work/agent-home`. The reference image does this for Vibe in
  `agents/vibe/config.toml`, which you can use as a model. An agent that
  does not ask still runs inside the user and copy fences above.
- **The reviewer.** `[review] command` defaults to the `[agent]` command, so
  with the Gemini example above the reviewer would be Gemini too, running on
  Gemini's own defaults, which pagepolish does not configure. When the editor
  is another agent, keep the reviewer on Vibe and list its key as well:

  ```toml
  [agent]
  command = ["gemini", "--acp"]
  env     = ["GEMINI_API_KEY", "MISTRAL_API_KEY"]

  [review]
  command = ["vibe-acp"]
  ```

  There is one `env` list, `[agent].env`, and it serves both agents: the
  reviewer gets exactly those variables, besides the ones every agent gets
  (`PATH`, proxy variables and so on). Without `MISTRAL_API_KEY` in it, the
  Vibe reviewer cannot start and every folder edit is refused. Both agents
  then see each other's key, so use keys meant for this.

  The reviewer's fresh home is seeded from
  `PAGEPOLISH_REVIEW_HOME_TEMPLATE`. The server copies exactly one file from
  it, `config.toml`, to `.vibe/config.toml` in the reviewer's home, and the
  reviewer does not start if the file is missing. The template is therefore
  Vibe's configuration only. It cannot configure another agent. A reviewer
  that is not Vibe runs on that agent's own defaults and the permission policy
  of pagepolish, which refuses every tool request it sends.

## Development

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

## Licence

Apache-2.0, see `LICENSE` and `NOTICE`. The vendored Annotate client keeps its
MIT licence (`vendor/annotate/LICENSE`). Mistral Vibe in the image is
Apache-2.0.
