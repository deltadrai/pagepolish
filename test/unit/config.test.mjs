import test from 'node:test';
import assert from 'node:assert/strict';
import { loadEnv, parseSettings, ConfigError } from '../../src/config.mjs';

const minimalEnv = {
  PAGEPOLISH_PUBLIC_URL: 'https://pages.example.com/',
  PAGEPOLISH_STATE_REPO: 'https://git.example.com/team/state.git',
  PAGEPOLISH_OIDC_ISSUER: 'https://sso.example.com',
  PAGEPOLISH_OIDC_CLIENT_ID: 'pagepolish',
  PAGEPOLISH_OIDC_CLIENT_SECRET: 's3cret',
};

// Spec section 6.1, with the example git URL anonymised.
const SPEC_EXAMPLE_TOML = `
[roles]                       # OIDC group ids; a user needs one of them
view    = ["pages", "pages-write"]
comment = ["pages", "pages-write"]
edit    = ["pages-write"]     # send to agent, publish, discard

[[site]]
name = "bom"                  # served at /bom/
git  = "https://git.example.com/team/bom.git"
# branch = default branch of the remote; dir = first of pages/ page/ site/ www/

[folder]                      # optional: a WebDAV tree served at /
webdav = "https://cloud.example.com/remote.php/dav/files/pages-bot/pages/"
user   = "pages-bot"          # password: PAGEPOLISH_WEBDAV_PASSWORD

[agent]
command = ["vibe-acp"]
env     = ["MISTRAL_API_KEY"] # passed to the agent, nothing else is
time_limit = 900              # seconds per round
`;

const ROLES = '[roles]\nedit = ["w"]\n';
const site = (extra = '') => `[[site]]\nname = "bom"\ngit = "https://git.example.com/bom.git"\n${extra}`;
const throwsConfig = (fn, ...needles) =>
  assert.throws(fn, (e) => e instanceof ConfigError && needles.every((n) => e.message.includes(n)),
    `expected ConfigError mentioning ${needles.join(', ')}`);

test('loadEnv lists every missing variable', () => {
  assert.throws(() => loadEnv({}), (e) => e instanceof ConfigError &&
    ['PAGEPOLISH_PUBLIC_URL', 'PAGEPOLISH_STATE_REPO', 'PAGEPOLISH_OIDC_ISSUER',
     'PAGEPOLISH_OIDC_CLIENT_ID', 'PAGEPOLISH_OIDC_CLIENT_SECRET'].every((k) => e.message.includes(k)));
});

test('loadEnv treats empty required values as missing', () => {
  throwsConfig(() => loadEnv({ ...minimalEnv, PAGEPOLISH_STATE_REPO: '' }), 'PAGEPOLISH_STATE_REPO');
});

test('loadEnv defaults', () => {
  const e = loadEnv(minimalEnv);
  assert.equal(e.origin, 'https://pages.example.com');
  assert.equal(e.publicUrl.href, 'https://pages.example.com/');
  assert.equal(e.stateRepo, minimalEnv.PAGEPOLISH_STATE_REPO);
  assert.equal(e.oidc.groupsClaim, 'groups');
  assert.deepEqual(e.oidc, { issuer: 'https://sso.example.com', clientId: 'pagepolish', clientSecret: 's3cret', groupsClaim: 'groups' });
  assert.equal(e.pollSeconds, 120);
  assert.equal(e.statePushSeconds, 60);
  assert.equal(e.folderCacheSeconds, 10);
  assert.equal(e.sessionHours, 12);
  assert.equal(e.unsafeSameUser, false);
  assert.equal(e.dataDir, './data');
  assert.equal(e.host, '0.0.0.0');
  assert.equal(e.port, 8080);
  assert.equal(e.gitCredentials, '');
  assert.equal(e.webdavPassword, '');
  assert.equal(e.agentUser, 'pagepolish-agent');
  assert.equal(e.reviewHomeTemplate, null);
  assert.deepEqual(e.gitAuthor, { name: 'pagepolish', email: 'pagepolish@localhost' });
});

test('loadEnv reads overrides', () => {
  const e = loadEnv({
    ...minimalEnv,
    PAGEPOLISH_PUBLIC_URL: 'http://localhost:9000/sub/',
    PAGEPOLISH_OIDC_GROUPS_CLAIM: 'roles',
    PAGEPOLISH_GIT_CREDENTIALS: 'https://u:t@git.example.com https://u2:t2@other.example.com',
    PAGEPOLISH_WEBDAV_PASSWORD: 'pw',
    PAGEPOLISH_DATA_DIR: '/var/lib/pp',
    PAGEPOLISH_HOST: '127.0.0.1',
    PAGEPOLISH_PORT: '9000',
    PAGEPOLISH_POLL_SECONDS: '30',
    PAGEPOLISH_STATE_PUSH_SECONDS: '5',
    PAGEPOLISH_FOLDER_CACHE_SECONDS: '1',
    PAGEPOLISH_SESSION_HOURS: '2',
    PAGEPOLISH_AGENT_USER: 'bot',
    PAGEPOLISH_REVIEW_HOME_TEMPLATE: '/etc/pagepolish/agent',
    PAGEPOLISH_UNSAFE_SAME_USER: '1',
    PAGEPOLISH_GIT_AUTHOR_NAME: 'Bot',
    PAGEPOLISH_GIT_AUTHOR_EMAIL: 'bot@example.com',
  });
  assert.equal(e.origin, 'http://localhost:9000');
  assert.equal(e.oidc.groupsClaim, 'roles');
  assert.equal(e.gitCredentials, 'https://u:t@git.example.com https://u2:t2@other.example.com');
  assert.equal(e.webdavPassword, 'pw');
  assert.equal(e.dataDir, '/var/lib/pp');
  assert.equal(e.host, '127.0.0.1');
  assert.equal(e.port, 9000);
  assert.equal(e.pollSeconds, 30);
  assert.equal(e.statePushSeconds, 5);
  assert.equal(e.folderCacheSeconds, 1);
  assert.equal(e.sessionHours, 2);
  assert.equal(e.agentUser, 'bot');
  assert.equal(e.reviewHomeTemplate, '/etc/pagepolish/agent');
  assert.equal(e.unsafeSameUser, true);
  assert.deepEqual(e.gitAuthor, { name: 'Bot', email: 'bot@example.com' });
});

test('loadEnv: unsafeSameUser is true only for 1 or true', () => {
  const flag = (v) => loadEnv({ ...minimalEnv, PAGEPOLISH_UNSAFE_SAME_USER: v }).unsafeSameUser;
  assert.equal(flag('1'), true);
  assert.equal(flag('true'), true);
  for (const v of ['0', 'false', '', 'yes', '2']) assert.equal(flag(v), false, v);
});

test('loadEnv rejects non-positive-integer numbers, naming the variable', () => {
  for (const v of ['abc', '0', '-5', '1.5', ' ', '12px']) {
    throwsConfig(() => loadEnv({ ...minimalEnv, PAGEPOLISH_POLL_SECONDS: v }), 'PAGEPOLISH_POLL_SECONDS');
  }
  throwsConfig(() => loadEnv({ ...minimalEnv, PAGEPOLISH_PORT: 'x' }), 'PAGEPOLISH_PORT');
  assert.equal(loadEnv({ ...minimalEnv, PAGEPOLISH_POLL_SECONDS: '' }).pollSeconds, 120);
});

test('loadEnv rejects a public URL that is not http(s)', () => {
  for (const v of ['not a url', 'ftp://pages.example.com', 'pages.example.com']) {
    throwsConfig(() => loadEnv({ ...minimalEnv, PAGEPOLISH_PUBLIC_URL: v }), 'PAGEPOLISH_PUBLIC_URL');
  }
});

test('parseSettings reads the spec example', () => {
  const s = parseSettings(SPEC_EXAMPLE_TOML);
  assert.deepEqual(s.roles.view, ['pages', 'pages-write']);
  assert.deepEqual(s.roles.comment, ['pages', 'pages-write']);
  assert.deepEqual(s.roles.edit, ['pages-write']);
  assert.equal(s.sites.length, 1);
  assert.deepEqual(s.sites[0], { name: 'bom', git: 'https://git.example.com/team/bom.git', branch: null, dir: null, publish: 'push' });
  assert.deepEqual(s.folder, {
    webdav: 'https://cloud.example.com/remote.php/dav/files/pages-bot/pages/',
    user: 'pages-bot',
  });
  assert.deepEqual(s.agent, { command: ['vibe-acp'], env: ['MISTRAL_API_KEY'], timeLimit: 900 });
});

test('parseSettings defaults: no folder, default agent, empty role lists, no sites', () => {
  const s = parseSettings(ROLES);
  assert.deepEqual(s.roles, { view: [], comment: [], edit: ['w'] });
  assert.deepEqual(s.sites, []);
  assert.equal(s.folder, null);
  assert.deepEqual(s.agent, { command: ['vibe-acp'], env: [], timeLimit: 900 });
});

test('parseSettings reads site options and several sites', () => {
  const s = parseSettings(`${ROLES}${site('branch = "dev"\ndir = "docs"\npublish = "branch"\n')}
[[site]]
name = "local"
git = "file:///srv/git/local.git"
[[site]]
name = "abs"
git = "/srv/git/abs.git"
[[site]]
name = "plain"
git = "http://git.example.com/plain.git"
`);
  assert.deepEqual(s.sites[0], { name: 'bom', git: 'https://git.example.com/bom.git', branch: 'dev', dir: 'docs', publish: 'branch' });
  assert.deepEqual(s.sites.map((x) => x.name), ['bom', 'local', 'abs', 'plain']);
  assert.equal(s.sites[1].publish, 'push');
});

test('parseSettings rejects bad site names, duplicates and _pagepolish', () => {
  for (const name of ['', '-x', '.x', 'a b', 'a/b', '_pagepolish', 'x'.repeat(65)]) {
    throwsConfig(() => parseSettings(`${ROLES}[[site]]\nname = ${JSON.stringify(name)}\ngit = "https://h/x.git"\n`), 'name');
  }
  assert.equal(parseSettings(`${ROLES}[[site]]\nname = "${'x'.repeat(64)}"\ngit = "https://h/x.git"\n`).sites.length, 1);
  throwsConfig(() => parseSettings(`${ROLES}${site()}${site()}`), 'bom', 'duplicate');
  throwsConfig(() => parseSettings(`${ROLES}[[site]]\ngit = "https://h/x.git"\n`), 'name');
});

test('parseSettings rejects bad git URL, publish and option types, naming the site', () => {
  throwsConfig(() => parseSettings(`${ROLES}[[site]]\nname = "bom"\n`), 'bom', 'git');
  throwsConfig(() => parseSettings(`${ROLES}[[site]]\nname = "bom"\ngit = "ssh://h/x.git"\n`), 'bom', 'git');
  throwsConfig(() => parseSettings(`${ROLES}[[site]]\nname = "bom"\ngit = "relative/x.git"\n`), 'bom', 'git');
  throwsConfig(() => parseSettings(`${ROLES}${site('publish = "yolo"\n')}`), 'bom', 'publish');
  throwsConfig(() => parseSettings(`${ROLES}${site('branch = 3\n')}`), 'bom', 'branch');
  throwsConfig(() => parseSettings(`${ROLES}${site('dir = ""\n')}`), 'bom', 'dir');
});

test('parseSettings rejects a file where all roles are empty', () => {
  throwsConfig(() => parseSettings(''), 'roles');
  throwsConfig(() => parseSettings('[roles]\nview = []\ncomment = []\nedit = []\n'), 'roles');
});

test('parseSettings rejects roles that are not string arrays', () => {
  throwsConfig(() => parseSettings('[roles]\nedit = "w"\n'), 'roles.edit');
  throwsConfig(() => parseSettings('[roles]\nview = [1]\nedit = ["w"]\n'), 'roles.view');
});

test('parseSettings validates [folder]', () => {
  throwsConfig(() => parseSettings(`${ROLES}[folder]\nuser = "u"\n`), 'folder.webdav');
  throwsConfig(() => parseSettings(`${ROLES}[folder]\nwebdav = "ftp://h/"\nuser = "u"\n`), 'folder.webdav');
  throwsConfig(() => parseSettings(`${ROLES}[folder]\nwebdav = "https://h/"\n`), 'folder.user');
  assert.deepEqual(parseSettings(`${ROLES}[folder]\nwebdav = "http://h/dav/"\nuser = "u"\n`).folder, { webdav: 'http://h/dav/', user: 'u' });
});

test('parseSettings validates [agent]', () => {
  for (const command of ['[]', '"vibe-acp"', '[1]', '[""]']) {
    throwsConfig(() => parseSettings(`${ROLES}[agent]\ncommand = ${command}\n`), 'agent.command');
  }
  throwsConfig(() => parseSettings(`${ROLES}[agent]\nenv = "X"\n`), 'agent.env');
  for (const name of ['PAGEPOLISH_OIDC_CLIENT_SECRET', 'PAGEPOLISH_X']) {
    throwsConfig(() => parseSettings(`${ROLES}[agent]\nenv = ["MISTRAL_API_KEY", "${name}"]\n`), 'agent.env', name);
  }
  for (const name of ['', '1X', 'A-B', 'A B', 'A=B', 'Ä']) {
    throwsConfig(() => parseSettings(`${ROLES}[agent]\nenv = ["${name}"]\n`), 'agent.env', JSON.stringify(name));
  }
  assert.deepEqual(parseSettings(`${ROLES}[agent]\nenv = ["_X", "http_proxy", "VIBE_HOME2", "PAGEPOLISHX"]\n`).agent.env,
    ['_X', 'http_proxy', 'VIBE_HOME2', 'PAGEPOLISHX']);
  for (const t of ['0', '-1', '"900"', '1.5']) {
    throwsConfig(() => parseSettings(`${ROLES}[agent]\ntime_limit = ${t}\n`), 'agent.time_limit');
  }
  assert.deepEqual(parseSettings(`${ROLES}[agent]\ncommand = ["a", "b"]\ntime_limit = 60\n`).agent,
    { command: ['a', 'b'], env: [], timeLimit: 60 });
});

test('parseSettings: [review] defaults', () => {
  assert.deepEqual(parseSettings(ROLES).review, { command: null, policy: '', folder: 'refuse', timeLimit: 300 });
  assert.deepEqual(parseSettings(`${ROLES}[review]\n`).review, { command: null, policy: '', folder: 'refuse', timeLimit: 300 });
});

test('parseSettings reads [review]', () => {
  const s = parseSettings(`${ROLES}[review]\ncommand = ["claude-acp", "--x"]\npolicy = "Links to youtube.com are fine."\nfolder = "warn"\ntime_limit = 60\n`);
  assert.deepEqual(s.review, { command: ['claude-acp', '--x'], policy: 'Links to youtube.com are fine.', folder: 'warn', timeLimit: 60 });
  assert.equal(parseSettings(`${ROLES}[review]\nfolder = "off"\n`).review.folder, 'off');
  assert.equal(parseSettings(`${ROLES}[review]\npolicy = "${'x'.repeat(4000)}"\n`).review.policy.length, 4000);
});

test('parseSettings validates [review], naming the key', () => {
  throwsConfig(() => parseSettings(`review = 1\n${ROLES}`), '[review]');
  for (const command of ['[]', '"claude-acp"', '[1]', '[""]']) {
    throwsConfig(() => parseSettings(`${ROLES}[review]\ncommand = ${command}\n`), 'review.command');
  }
  for (const policy of ['1', '["a"]', `"${'x'.repeat(4001)}"`]) {
    throwsConfig(() => parseSettings(`${ROLES}[review]\npolicy = ${policy}\n`), 'review.policy');
  }
  for (const folder of ['"yes"', '""', 'true', '"Refuse"']) {
    throwsConfig(() => parseSettings(`${ROLES}[review]\nfolder = ${folder}\n`), 'review.folder');
  }
  for (const t of ['0', '-1', '"300"', '1.5']) {
    throwsConfig(() => parseSettings(`${ROLES}[review]\ntime_limit = ${t}\n`), 'review.time_limit');
  }
});

test('parseSettings turns TOML syntax errors into ConfigError and ignores unknown keys', () => {
  throwsConfig(() => parseSettings('[roles\nedit = ["w"]'), 'pagepolish.toml');
  const s = parseSettings(`${ROLES}future = 1\n[limits]\nx = 2\n${site('colour = "red"\n')}`);
  assert.equal(s.sites[0].name, 'bom');
});

// Git URLs reach git's argv, which every process can read in /proc/<pid>/cmdline.
test('credentials in URLs are refused: state repository, site git, folder webdav', () => {
  for (const url of ['https://u:t@git.example.com/state.git', 'https://token@git.example.com/state.git', 'file://u:t@localhost/srv/state.git']) {
    throwsConfig(() => loadEnv({ ...minimalEnv, PAGEPOLISH_STATE_REPO: url }), 'PAGEPOLISH_STATE_REPO', 'PAGEPOLISH_GIT_CREDENTIALS');
  }
  assert.equal(loadEnv(minimalEnv).stateRepo, minimalEnv.PAGEPOLISH_STATE_REPO);
  throwsConfig(() => parseSettings(`${ROLES}[[site]]\nname = "bom"\ngit = "https://u:t@git.example.com/bom.git"\n`), 'site "bom"', 'PAGEPOLISH_GIT_CREDENTIALS');
  throwsConfig(() => parseSettings(`${ROLES}[[site]]\nname = "bom"\ngit = "http://token@git.example.com/bom.git"\n`), 'site "bom"', 'PAGEPOLISH_GIT_CREDENTIALS');
  throwsConfig(() => parseSettings(`${ROLES}[folder]\nwebdav = "https://bot:pw@cloud.example.com/dav/"\nuser = "bot"\n`), 'folder.webdav', 'PAGEPOLISH_WEBDAV_PASSWORD');
  assert.equal(parseSettings(`${ROLES}${site()}`).sites[0].git, 'https://git.example.com/bom.git');
});
