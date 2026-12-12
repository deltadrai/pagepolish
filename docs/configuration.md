# Configuration reference

## Environment variables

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

## `pagepolish.toml`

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
| `[review]` `folder` | `"refuse"` | `"refuse"`: a refusal stops the folder edit; `"warn"`: the edit is written anyway and the Polisher section warns; `"off"`: the reviewer is not asked |
| `[review]` `time_limit` | `300` | seconds for the reviewer |
| `[review]` `stale_days` | `14` | an open review with no round and no comment activity for this many days is marked idle in the Polisher section |
| `[review]` `expire_days` | `0` (never) | an open review idle this many days is discarded automatically (its threads open again, its branch is deleted); must be greater than `stale_days` |

## The data volume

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
