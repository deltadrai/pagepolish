# How it works

```
┌ any page ───────────────────────────────────────────────────────────────┐
│  Anna: "Make the price table wider."                                    │
│  Ben:  "+1, and the footer date is wrong."                              │
├─────────────────────────────────────────────────────────────────────────┤
│  Comments panel ▸ Polisher:  2 open threads · [Send to polisher]        │
└─────────────────────────────────────────────────────────────────────────┘
```

## What it serves

| Kind | Source | Where | When the agent edits |
|---|---|---|---|
| Git site | any git remote over HTTPS | `/<site>/` | on a review branch, in rounds, with a preview; a human publishes |
| Folder pages | one WebDAV folder (Nextcloud, ownCloud, ...) | `/` | in place, at once, with a dated backup next to the file |

Every page of both kinds is also served **as it is**, without the bar and the
comments, at `/_pagepolish/plain/<path>` (for example `/_pagepolish/plain/<site>/`
or `/_pagepolish/plain/<folder page>`), behind the same login and view role. Use
it to look at a page the way it is published, or would be where nothing
publishes it, such as a private repository or a WebDAV folder. Relative links
stay inside the plain view. Previews have no plain view.

Comments, review state and the configuration live as plain JSON and TOML in
one git repository that you own (the state repository). They survive the
container and can be read without pagepolish.

## Comments

Every HTML page the server serves gets Annotate (a pinned, vendored copy of
`@reviewjs/annotate`) and pagepolish's bar. Users with the `comment` role write
comments on the page. Colleagues see new comments and replies within a few
seconds. Resolve a thread you do not want sent.

In the interface, the coding agent is called the **polisher**. Its controls
are part of Annotate's interface. The Comments panel has a **Polisher**
section under the threads: the open threads, **Send to polisher**, and on a
preview the round's status, summary, warnings, diff, **Publish** and
**Discard**. Annotate's toolbar has a polisher button (a sparkle) that opens
the panel. Its badge counts the open threads, or shows `!` while a preview
waits for its warnings to be read. While the polisher works, the button
pulses, and so does the collapsed **Review** pill. Only `edit` users see any
of it. Someone without the `comment` role, who has no Annotate, gets
the same content in a small floating card.

A preview whose round has warnings is held: in its place you see a page
that says what the round brought in and where (for example a `<script>`
from a new host in `index.html`, line 12), what the polisher answered and
why the reviewer objected, with **Discard the review** and **Open the
preview anyway** at the end. The site list, sign-in problems and error
pages use the same look as Annotate, in English or German after the
browser's language.

Comments are stored in the state repository as
`comments/<scope>/<page>.json`. The scope says where a discussion lives:

| Scope | Page |
|---|---|
| `live~<site>` | the live pages of a git site |
| `folder` | folder pages |
| `<review id>` | the preview pages of one review |

The server writes comments to disk at once. It commits and pushes them in
the background, about once a minute and on shutdown.

## Git sites

1. **Send.** On a live page, an `edit` user presses **Send to polisher**. All
   open threads of that site (all its pages) go to the agent. A review starts
   on a new branch, `review/<id>`.
2. **Round.** The agent edits a throwaway copy of the site folder. The server
   commits the allowed changes, pushes `review/<id>` to the site's remote and
   takes you to the preview, `/_pagepolish/preview/<id>/<page>`. The agent's
   answer to each thread is posted as a reply. The preview shows the threads
   that started the review, with those answers. They are not copied: they
   stay on the live page, and a reply or a resolve on the preview goes there.
3. **More rounds.** Comment on the preview and press **Send to polisher** again.
   A round takes the preview's new threads, and every thread already sent
   that someone has added to since: a reply, or an edited comment. The agent
   gets such a follow-up with the earlier request marked as done and only
   the addition to apply, so nothing is applied twice. A thread nobody added
   to is not sent again. While the review is open, its threads belong to it:
   **Send to polisher** on the live page does not take them. If a round
   fails, its follow-ups go back to the round they were in.
4. **Preview.** The Polisher section shows the round's status, the changes (diff) and the
   history. A round that adds scripts, frames or event handlers, or that the
   reviewer refuses (see the [Security model](security.md)), carries a
   warning. A warning does not stop you; publishing is your decision.
5. **Publish** rebases `review/<id>` onto the default branch, pushes it, and
   removes the review branch. The threads are resolved. **Discard** deletes
   the branch and opens the threads again. With `publish = "branch"` on the
   site, publishing only pushes `review/<id>` and a human merges it.

The default branch is polled. Commits pushed by other means show up within
`PAGEPOLISH_POLL_SECONDS`.

Site rules for the agent go in `PAGEPOLISH.md` (or `PAGES.md`) at the root of
the repository, on the default branch.

### Review branches and idle reviews

`review/<id>` exists on the site's remote from the first round with changes
on. Publishing deletes it, and so does discarding. With `publish = "branch"`
it is the result a human merges, and pagepolish leaves it alone. If a delete
fails (the git host is not reachable), housekeeping deletes it later. It runs
at start and with every poll, and only deletes a branch still at the commit
pagepolish pushed, never one somebody pushed on to.

An open review that nobody has touched (no round, no comment on its preview
or on its threads) for `[review] stale_days` (14) is marked idle in the
Polisher section, so that someone publishes, continues or discards it. With
`[review] expire_days` set, one idle that long is discarded automatically:
its threads open again and its branch is deleted. That setting is off by
default, because discarding throws the agent's work away.

## Folder pages

Files in the WebDAV folder are served at `/` (`/offer.html`,
`/team-x/plan.html`). A git site with the same name hides a folder of that
name.

1. **Send to polisher** on a folder page takes that page's open threads.
2. The server copies the page and the files it uses (relative `src`, `href`
   and CSS `url()` in the same folder or below, if they are `.css`, `.js`,
   `.svg` or `.txt`) into a throwaway copy. Other pages it links to are not
   copied: an edit changes one page, so send from each page. The agent edits
   that copy. Only those files may change: no new, removed or renamed files,
   no dotfiles.
3. The change is written only if the fixed check and the reviewer agent both
   accept it (see the [Security model](security.md)). Otherwise nothing is
   written, the threads stay open, and the bar says why.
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

## Roles

| Role | May |
|---|---|
| `view` | see sites, folder pages and previews |
| `comment` | view, and comment on every page |
| `edit` | comment, send to agent, publish, discard |

A higher role includes the lower ones. Roles apply to the whole installation,
not to single sites. No session means no content: every path, files
included, goes to the login first.
