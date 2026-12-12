# Security model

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
  each user until that user presses **Open the preview anyway**.
  That acknowledgement is stored on the server; no link or URL can stand in
  for it. In place of each of its pages a held preview shows a page of its
  own: a warning, then what the round brought in (scripts, event handlers,
  frames, `javascript:` URLs, forms, new external hosts and the like), each
  with its file, line and the URL it loads or goes to, then the polisher's
  answer and the reviewer's reasoning, and last the choices **Discard the
  review** (editors only) and **Open the preview anyway**. Everything on it
  is shown as text; none of the agent's code runs there. Where things are
  is found by a best-effort scan; if the fixed check flagged a file but the
  scan cannot point to the spot, the page says so. A held preview's other files
  are refused (409). A later round with warnings holds the preview again, and
  pagepolish never loads a held preview by itself. Files of a preview other than
  pages are sent with `Content-Security-Policy: sandbox`, so an SVG opened
  directly cannot run script. On the live page the Polisher section marks reviews with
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
