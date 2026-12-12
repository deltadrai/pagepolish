// pagepolish: loads the configuration, opens the state repository, mirrors the
// sites and serves them. Layout under PAGEPOLISH_DATA_DIR/server: state/ (the
// state clone), sites/<name>/ (site clones), cache/ (WebDAV folder files),
// staging/ (a folder edit's files on their way to the agent), runs/ (agent
// run logs), session.key, git-credentials. Under
// PAGEPOLISH_DATA_DIR/work, shared with the agent's user: runs/ (workdirs)
// and agent-home/.
import http from 'node:http';
import path from 'node:path';
import { makeChangeReviewer } from './src/agent/review.mjs';
import { checkAgentUser, makeAgentRunner } from './src/agent/run.mjs';
import { Comments } from './src/comments.mjs';
import { ConfigError, loadEnv, parseSettings } from './src/config.mjs';
import { FolderEdits } from './src/folder-edit.mjs';
import { configureGit } from './src/git.mjs';
import { createHandler } from './src/http.mjs';
import { Oidc } from './src/oidc.mjs';
import { Reviews } from './src/reviews.mjs';
import { loadOrCreateKey } from './src/session.mjs';
import { Sites } from './src/sites.mjs';
import { StateRepo } from './src/state.mjs';
import { WebDav } from './src/webdav.mjs';

const log = (message) => console.error(`[pagepolish] ${message}`);
const fatal = (message) => {
  log(message);
  process.exit(1);
};

function loadSettings(state) {
  const text = state.settingsText();
  if (text === null) throw new ConfigError('pagepolish.toml is missing from the state repository');
  return parseSettings(text);
}

let env;
try {
  env = loadEnv();
} catch (error) {
  if (error instanceof ConfigError) fatal(error.message);
  throw error;
}

configureGit({ dataDir: env.dataDir, credentials: env.gitCredentials, author: env.gitAuthor });
const serverDir = path.join(path.resolve(env.dataDir), 'server');
const workDir = path.join(path.resolve(env.dataDir), 'work');

const state = new StateRepo({ url: env.stateRepo, dir: path.join(serverDir, 'state'), pushSeconds: env.statePushSeconds });
try {
  await state.open();
} catch (error) {
  fatal(`cannot open the state repository: ${error.message}`);
}

let settings;
try {
  settings = loadSettings(state);
} catch (error) {
  if (error instanceof ConfigError) fatal(`${error.message}; the server does not start without a valid pagepolish.toml in the state repository`);
  throw error;
}

const key = loadOrCreateKey(path.join(serverDir, 'session.key'));
const oidc = new Oidc({
  issuer: env.oidc.issuer,
  clientId: env.oidc.clientId,
  clientSecret: env.oidc.clientSecret,
  redirectUri: `${env.origin}/_pagepolish/callback`,
  groupsClaim: env.oidc.groupsClaim,
  scopes: env.oidc.scopes,
  key,
});
const sites = new Sites({ dataDir: serverDir });
await sites.apply(settings.sites);

const makeWebdav = (folder) => folder && new WebDav({
  url: folder.webdav,
  user: folder.user,
  password: env.webdavPassword,
  cacheDir: path.join(serverDir, 'cache'),
  cacheSeconds: env.folderCacheSeconds,
  log,
});
const folderKey = (folder) => folder && `${folder.webdav}\n${folder.user}`;
let webdav = makeWebdav(settings.folder);

const agentIds = await checkAgentUser(env.agentUser);
if (agentIds) log(`agent user ${env.agentUser} is available (uid ${agentIds.uid})`);
else if (env.unsafeSameUser) log(`agent user ${env.agentUser} is not available; PAGEPOLISH_UNSAFE_SAME_USER is set, so the agent runs as the server's own user`);
else log(`agent user ${env.agentUser} is not available: agent rounds are off`);
const agent = makeAgentRunner({
  settings: () => settings.agent,
  ids: agentIds,
  unsafeSameUser: env.unsafeSameUser,
  home: path.join(workDir, 'agent-home'),
  workBase: path.join(workDir, 'runs'),
  runsDir: path.join(serverDir, 'runs'),
  ...(env.reviewHomeTemplate && { reviewHomeTemplate: path.resolve(env.reviewHomeTemplate) }),
  log,
});
const reviewer = makeChangeReviewer({ agent, settings: () => settings });
const comments = new Comments(state);
const reviews = new Reviews({ sites, state, comments, agent, reviewer, settings: () => settings });
await reviews.recover();
await reviews.housekeep();
const folderEdits = new FolderEdits({
  webdav: () => webdav, comments, agent, reviewer, state, settings: () => settings, stagingDir: path.join(serverDir, 'staging'), log,
});

const server = http.createServer(createHandler({
  env, settings: () => settings, key, oidc, sites, state, comments, webdav: () => webdav, agent, reviewer, reviews, folderEdits,
}));
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(env.port, env.host, resolve);
});
log(`listening on ${env.host}:${env.port} as ${env.origin}`);

// Pull the state, re-apply changed settings (a bad edit keeps the last good
// ones), then bring the sites up to date.
let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const { settingsChanged } = await state.pull();
    if (settingsChanged) {
      try {
        const next = loadSettings(state);
        await sites.apply(next.sites);
        // A new instance for another folder; the old one's cache entries are
        // tied to its URL and user and are not served to the new one.
        if (folderKey(next.folder) !== folderKey(settings.folder)) webdav = makeWebdav(next.folder);
        settings = next;
        log('pagepolish.toml reloaded');
      } catch (error) {
        log(`pagepolish.toml not applied, keeping the previous settings: ${error.message}`);
      }
    }
    await sites.syncAll();
    // Leftover review branches, idle and expired reviews.
    await reviews.housekeep();
  } catch (error) {
    log(`poll failed: ${error.message}`);
  } finally {
    polling = false;
  }
}
const timer = setInterval(poll, env.pollSeconds * 1000);
state.start();

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  server.close();
  server.closeAllConnections();
  await state.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
