const redis = require('redis');
const fs = require('fs');

const CREDS_FILE_PATH = process.env.VAULT_CREDS_FILE || '/vault/secrets/creds.env';
const isK8sRuntime = (process.env.RUNTIME_ENV || '').toLowerCase() === 'k8s';

const RECONNECT_BACKOFF_MIN_MS = 1000;
const RECONNECT_BACKOFF_MAX_MS = 10000;
const ERROR_LOG_THROTTLE_MS = 5000;
const FILE_WATCH_INTERVAL_MS = 2000;
const CONNECT_TIMEOUT_MS = 5000;
const CLOSE_TIMEOUT_MS = 2000;
const WATCHDOG_INTERVAL_MS = 15000;

function parseEnvFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    const out = {};
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/(^"|"$)/g, '');
      if (key) out[key] = val;
    }
    return out;
  } catch (err) {
    logRedisErrorThrottled(`creds file read failed: ${err.message}`);
    return {};
  }
}

function buildCreds() {
  const base = {
    REDIS_HOST: process.env.REDIS_HOST,
    REDIS_PORT: process.env.REDIS_PORT,
    REDIS_USERNAME: process.env.REDIS_USERNAME,
    REDIS_PASSWORD: process.env.REDIS_PASSWORD,
  };
  if (!isK8sRuntime) return base;
  const fileCreds = parseEnvFile(CREDS_FILE_PATH);
  return {
    REDIS_HOST: base.REDIS_HOST,
    REDIS_PORT: base.REDIS_PORT,
    REDIS_USERNAME: fileCreds.REDIS_USERNAME || base.REDIS_USERNAME,
    REDIS_PASSWORD: fileCreds.REDIS_PASSWORD || base.REDIS_PASSWORD,
  };
}

function credsFingerprint(creds) {
  return `${creds.REDIS_USERNAME || ''}\u0000${creds.REDIS_PASSWORD || ''}`;
}

let redisClient = null;
let reconnectTimer = null;
let reconnectDelayMs = 0;
let reconnecting = false;
let backoffMs = RECONNECT_BACKOFF_MIN_MS;
let lastErrorLogAt = 0;
let lastErrorMessage = '';
let lastCredsFingerprint = '';

function logRedisErrorThrottled(message) {
  const now = Date.now();
  if (now - lastErrorLogAt > ERROR_LOG_THROTTLE_MS || message !== lastErrorMessage) {
    console.error('Redis Client Error:', message);
    lastErrorLogAt = now;
    lastErrorMessage = message;
  }
}

function isAuthError(err) {
  const msg = ((err && err.message) || '').toLowerCase();
  return msg.includes('wrongpass') || msg.includes('noauth') || msg.includes('user is disabled');
}

function delay(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

// Close a client without ever blocking the reconnect loop. `quit()` waits for
// the server's reply, which can hang forever on a half-open socket after a
// power/network outage and wedge reconnecting=true permanently.
async function closeClientBounded(client) {
  if (!client) return;
  try {
    if (client.isOpen) {
      await Promise.race([client.quit().catch(() => {}), delay(CLOSE_TIMEOUT_MS)]);
    }
  } catch (_) {}
  try {
    if (client.isOpen) await client.disconnect();
  } catch (_) {}
}

function connectWithTimeout(client, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const t = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { Promise.resolve(client.disconnect()).catch(() => {}); } catch (_) {}
      reject(new Error(`connect timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    client.connect().then(
      () => { if (settled) return; settled = true; clearTimeout(t); resolve(); },
      (err) => { if (settled) return; settled = true; clearTimeout(t); reject(err); }
    );
  });
}

async function connectWithFreshCreds() {
  const creds = buildCreds();
  const fp = credsFingerprint(creds);

  const client = redis.createClient({
    socket: {
      host: creds.REDIS_HOST,
      port: Number(creds.REDIS_PORT),
      // Disable node-redis' internal reconnect entirely; our scheduleReconnect()
      // owns the retry loop and re-reads creds.env on every attempt. Returning
      // a number here (incl. 0) makes node-redis loop forever with the SAME
      // cached password, which used to wedge client.connect() during the brief
      // Vault->Redis push lag at rotation time.
      reconnectStrategy: false,
      connectTimeout: CONNECT_TIMEOUT_MS,
    },
    username: creds.REDIS_USERNAME,
    password: creds.REDIS_PASSWORD,
  });

  client.on('ready', () => {
    backoffMs = RECONNECT_BACKOFF_MIN_MS;
    console.log('Redis ready');
  });
  client.on('end', () => {
    // Ignore the end of a client we deliberately replaced; only the active
    // client going away should trigger our reconnect loop.
    if (redisClient !== client) return;
    scheduleReconnect();
  });
  client.on('error', (e) => {
    logRedisErrorThrottled((e && e.message) || String(e));
    if (isAuthError(e) && (redisClient === client || reconnecting)) {
      scheduleReconnect();
    }
  });

  try {
    await connectWithTimeout(client, CONNECT_TIMEOUT_MS);
  } catch (err) {
    await closeClientBounded(client);
    throw err;
  }

  // Swap atomically: keep serving on the previous authenticated connection
  // until the replacement is ready. The old code nulled out redisClient first,
  // so every creds reload created a 503 window (isConnected() === false).
  const previous = redisClient;
  redisClient = client;
  lastCredsFingerprint = fp;
  backoffMs = RECONNECT_BACKOFF_MIN_MS;
  if (previous && previous !== client) {
    closeClientBounded(previous).catch(() => {});
  }
}

function scheduleReconnect(delayMs) {
  if (reconnecting) return;
  if (reconnectTimer) {
    // Only reschedule when the caller explicitly asks for an earlier retry
    // (e.g. a creds rotation with fresh passwords).
    if (delayMs === undefined || delayMs >= reconnectDelayMs) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectDelayMs = 0;
  }
  const wait = delayMs === undefined ? backoffMs : delayMs;
  reconnectDelayMs = wait;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    reconnectDelayMs = 0;
    reconnecting = true;
    try {
      await connectWithFreshCreds();
      console.log('Redis reconnected with current credentials');
      backoffMs = RECONNECT_BACKOFF_MIN_MS;
    } catch (e) {
      logRedisErrorThrottled(`reconnect failed: ${e.message}`);
      backoffMs = Math.min(backoffMs * 2, RECONNECT_BACKOFF_MAX_MS);
      reconnecting = false;
      scheduleReconnect();
      return;
    }
    reconnecting = false;
  }, wait);
}

function watchCredsFile() {
  if (!isK8sRuntime) return;
  // fs.watchFile works even while the file does not exist yet, so install the
  // watcher unconditionally. The old code bailed out if the injected file was
  // missing at boot, leaving the app stuck with no way to pick it up later.
  fs.watchFile(CREDS_FILE_PATH, { interval: FILE_WATCH_INTERVAL_MS }, (curr, prev) => {
    if (curr.mtimeMs === prev.mtimeMs) return;
    const fp = credsFingerprint(buildCreds());
    if (fp === lastCredsFingerprint && redisClient && redisClient.isOpen) {
      // Vault agent re-renders the template periodically even when the
      // password is unchanged. Reconnecting here used to churn the Redis
      // client (and briefly 503 every request) with no benefit.
      console.log('Vault creds file changed but credentials are unchanged - keeping Redis client');
      return;
    }
    console.log('Vault creds file changed - reloading Redis client');
    backoffMs = RECONNECT_BACKOFF_MIN_MS;
    scheduleReconnect(RECONNECT_BACKOFF_MIN_MS);
  });
}

// Belt-and-suspenders: if for any reason we end up without an open client and
// no reconnect is in flight (e.g. a missed 'end' event, an exception swallowed
// by the redis library), pick it up here. Cheap and idempotent — scheduleReconnect
// itself is guarded by reconnectTimer/reconnecting.
function startConnectionWatchdog() {
  setInterval(() => {
    const open = !!redisClient && redisClient.isOpen;
    if (!open && !reconnectTimer && !reconnecting) {
      console.log('Watchdog: Redis client not open - kicking reconnect');
      backoffMs = RECONNECT_BACKOFF_MIN_MS;
      scheduleReconnect();
    }
  }, WATCHDOG_INTERVAL_MS).unref();
}

(async () => {
  watchCredsFile();
  startConnectionWatchdog();
  // Run the initial connect through the same guard as the retry loop so a
  // creds-file event during boot cannot start a second concurrent connect
  // and swap in the older client after the newer one.
  reconnecting = true;
  try {
    await connectWithFreshCreds();
  } catch (err) {
    logRedisErrorThrottled(`init failed: ${err.message}`);
    reconnecting = false;
    scheduleReconnect();
    return;
  }
  reconnecting = false;
})();

module.exports = {
  get redisClient() { return redisClient; },
  isConnected: () => !!redisClient && redisClient.isOpen,
};
