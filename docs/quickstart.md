# Quick start

## 1. What you need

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

## 2. Fill the state repository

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

## 3. Register the login client

In your OIDC provider, create a confidential client:

- redirect URI: `<public url>/_pagepolish/callback`, for example
  `https://pages.example.com/_pagepolish/callback`;
- scopes `openid profile email` (see `PAGEPOLISH_OIDC_SCOPES` in
  [Configuration](configuration.md) and
  [Identity providers](#identity-providers)); authorization code flow with PKCE;
- the user's groups in the **ID token**, in a claim named `groups` (or set
  `PAGEPOLISH_OIDC_GROUPS_CLAIM`).

The issuer must be an `https://` URL. `http://` is accepted only for a
provider on the loopback address of the same machine.

### Identity providers

Some providers put the groups into the ID token only when the `groups` scope
is requested. Without it every user has no roles and is turned away.

- **Gitea**: set `PAGEPOLISH_OIDC_SCOPES="openid profile email groups"`. The
  `groups` claim then lists the user's organisations and teams; see Gitea's
  documentation for the exact names, and use those in `[roles]`.
- **Nextcloud** (OIDC apps): likewise request the `groups` scope the same way.
- The claim name stays configurable with `PAGEPOLISH_OIDC_GROUPS_CLAIM`.

## 4. Write the env file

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

## 5. Run the container

```sh
docker run -d --name pagepolish --restart unless-stopped \
  --env-file pagepolish.env \
  -v pagepolish-data:/data \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/deltadrai/pagepolish:v0.3.0
```

The same with Podman:

```sh
podman run -d --name pagepolish --restart unless-stopped \
  --env-file pagepolish.env \
  -v pagepolish-data:/data \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/deltadrai/pagepolish:v0.3.0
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

## 6. Route your reverse proxy to it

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

## 7. Before you go live

- Read the [Security model](security.md). It says whom you trust with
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
