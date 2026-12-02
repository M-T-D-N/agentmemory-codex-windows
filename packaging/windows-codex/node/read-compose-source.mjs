import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, mkdirSync, openSync, readSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

const target = 'x86_64-pc-windows-msvc';

class ComposeSourceError extends Error {}

function requireSource(ok, message) {
  if (!ok) throw new ComposeSourceError(message);
}

function local(path) {
  requireSource(typeof path === 'string' && /^[A-Za-z]:[\\/]/.test(path)
    && !/[:\x00-\x1f]/.test(path.slice(2)) && !path.split(/[\\/]/).some(part => part === '..'),
    'Invalid local Compose path.');
  const full = resolve(path);
  for (let p = full;; p = dirname(p)) {
    requireSource(!lstatSync(p).isSymbolicLink(), 'Redirected Compose source path.');
    if (p === dirname(p)) break;
  }
  return realpathSync.native(full);
}

function samePath(left, right) {
  return local(left).toLowerCase() === local(right).toLowerCase();
}

function sameKeys(object, names) {
  return object != null && typeof object === 'object' && !Array.isArray(object)
    && Object.keys(object).sort().join('\0') === [...names].sort().join('\0');
}

function port(value) {
  requireSource(Number.isInteger(value) && value > 0 && value <= 65535, 'Invalid Compose port.');
  return value;
}

function loadYaml(reader, file) {
  // YAML parser diagnostics can quote worker environment values.
  let doc;
  try {
    doc = reader(readFileSync(local(file), 'utf8'), { prettyErrors: false, uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) throw new Error();
    return doc.toJS({ maxAliasCount: 0 });
  } catch { throw new ComposeSourceError('Unreadable or invalid Compose YAML.'); }
}

function digestFile(file) {
  const fd = openSync(file, 'r'), digest = createHash('sha256');
  try {
    const data = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = readSync(fd, data, 0, data.length, null);
      if (n === 0) return digest.digest('hex');
      digest.update(data.subarray(0, n));
    }
  } finally { closeSync(fd); }
}

function packageWorker(name, version, row, lock, data) {
  const uri = 'package://api.workers.iii.dev/' + name;
  const entry = lock?.containers?.[name];
  const pkg = entry?.resolved;
  const digest = pkg?.artifacts?.[target]?.sha256;
  requireSource(row.worker === uri && row.version === version && row.scripts === undefined
    && lock?.version === 1 && entry?.worker === uri && entry.requested === version
    && pkg?.name === name && (pkg.registry ?? 'api.workers.iii.dev') === 'api.workers.iii.dev'
    && (pkg.alias_of ?? name) === name && pkg.version === version && pkg.type === 'binary'
    && typeof digest === 'string' && /^[a-f0-9]{64}$/i.test(digest),
    'Compose registry worker or its Windows lock entry differs.');
  const dir = local(join(data, 'compose-state', 'packages', [name, version, target, digest.toLowerCase()].join('-')));
  // iii picks an executable from this exact archive directory, including nested archives.
  const pending = [[dir, 0]], images = [];
  while (pending.length) {
    const [base, depth] = pending.pop();
    for (const item of readdirSync(base, { withFileTypes: true })) {
      const path = join(base, item.name);
      requireSource(!item.isSymbolicLink(), 'Redirected Compose registry cache entry.');
      if (item.isDirectory() && depth < 3) pending.push([path, depth + 1]);
      if (item.isFile() && /\.exe$/i.test(item.name)) images.push(local(path));
    }
  }
  requireSource(images.length > 0, 'The locked Windows registry worker is absent.');
  return images;
}

function localWorker(name, row, composeDir, reader) {
  const project = join(composeDir, 'local-workers', name);
  requireSource(typeof row.worker === 'string' && row.worker.startsWith('path://')
    && samePath(row.worker.slice(7), project), 'Compose local worker project differs.');
  const manifest = loadYaml(reader, join(project, 'iii.worker.yaml'));
  const command = row.scripts?.run;
  requireSource(manifest?.name === name && manifest.iii === 'v1' && manifest.language === 'rust'
    && typeof command === 'string' && /^[A-Za-z]:[\\/][A-Za-z0-9._:/\\-]+$/.test(command)
    && !command.slice(2).includes(':') && basename(command).toLowerCase() === name
    && manifest.scripts?.start === command, 'Compose local worker command differs.');
  const exe = local(command + '.exe');
  requireSource(statSync(exe).isFile(), 'Compose local worker executable is absent.');
  return [exe];
}

// Read only the known generated layout. No original CLI, worker command or env file is executed.
export function inspectComposeSource({ data, sourcePackage, trustedPackage, workerPins, expectedSecret }) {
  requireSource(process.platform === 'win32', 'Windows Compose source required.');
  const { parseDocument } = createRequire(import.meta.url)(join(local(trustedPackage), 'node_modules', 'yaml'));
  data = local(data);
  const project = local(join(data, 'compose', 'worker-compose.yaml'));
  const dir = dirname(project);
  const doc = loadYaml(parseDocument, project);
  const c = doc?.containers;
  requireSource(sameKeys(c, ['state', 'http', 'agentmemory']), 'Unexpected Compose containers.');
  const { state, http, agentmemory: app } = c;
  const config = doc.engine?.workers?.configuration?.adapter;
  const manager = doc.engine?.workers?.['iii-worker-manager'];
  const engine = port(manager?.port), rest = port(http?.config_override?.port);
  const appEnv = app?.environment;
  const viewer = port(Number(appEnv?.III_VIEWER_PORT));
  const namespace = 'agentmemory-' + rest;
  requireSource(doc.namespace === namespace && manager.host === '127.0.0.1'
    && doc.engine.url === 'ws://127.0.0.1:' + engine && http.config_override.host === '127.0.0.1'
    && config?.name === 'fs' && samePath(config.config.directory, join(dir, 'config'))
    && sameKeys(doc.engine.workers, ['configuration', 'iii-worker-manager']),
    'Compose namespace, engine configuration or loopback endpoints differ.');
  const adapter = state?.config_override?.adapter;
  requireSource(state?.config_name === 'state' && http?.config_name === 'http'
    && adapter?.name === 'kv' && adapter.config?.store_method === 'file_based'
    && samePath(adapter.config.file_path, join(data, 'state_store.db')),
    'Compose State must use the selected file-backed directory.');
  requireSource(app?.config_name === 'agentmemory' && typeof app.worker === 'string'
    && app.worker.startsWith('path://') && samePath(app.worker.slice(7), sourcePackage)
    && Array.isArray(app.start_after) && app.start_after.length === 2
    && app.start_after.includes('state') && app.start_after.includes('http')
    && typeof app.scripts?.run === 'string' && /^node(?:\.exe)? dist\/index\.mjs$/i.test(app.scripts.run)
    && samePath(appEnv.AGENTMEMORY_DATA_DIR, data) && samePath(appEnv.AGENTMEMORY_RUNTIME_DIR, data)
    && String(appEnv.III_ENGINE_PORT) === String(engine) && String(appEnv.III_REST_PORT) === String(rest),
    'Compose application, data path or port binding differs.');
  const filtered = join(dir, '.agentmemory-filtered.env');
  if (app.env_file !== undefined) {
    requireSource(Array.isArray(app.env_file) && app.env_file.length === 1
      && samePath(app.env_file[0], filtered) && samePath(appEnv.AGENTMEMORY_ENV_FILE, filtered),
      'Compose worker environment file differs.');
  }
  const declared = appEnv.AGENTMEMORY_SECRET;
  if (expectedSecret !== undefined && typeof declared === 'string' && declared.trim() && !/^\$\{[^}]*\}$/.test(declared.trim()))
    requireSource(declared.trim() === expectedSecret, 'Compose authentication sources disagree.');
  if (appEnv.AGENTMEMORY_CAPTURE_SPOOL_DIR) requireSource(samePath(appEnv.AGENTMEMORY_CAPTURE_SPOOL_DIR,
    join(data, 'capture-spool')), 'Compose capture spool is outside the selected data layout.');
  const registry = state.worker?.startsWith('package://');
  requireSource(registry === http.worker?.startsWith('package://'), 'Mixed worker sources.');
  const lock = registry ? loadYaml(parseDocument, join(dir, 'worker-compose.lock')) : null;
  if (registry) requireSource(sameKeys(lock?.containers, ['state', 'http']), 'Unexpected registry lock members.');
  const inputs = registry ? [join(dir, 'worker-compose.lock')] :
    ['state','http'].map(name => join(dir, 'local-workers', name, 'iii.worker.yaml'));
  if (app.env_file !== undefined) inputs.push(filtered);
  const images = [];
  for (const name of ['state', 'http']) {
    const pin = workerPins[name];
    const paths = registry ? packageWorker(name, pin.version, c[name], lock, data) : localWorker(name, c[name], dir, parseDocument);
    requireSource(paths.length === 1 && [pin.upstream_binary_sha256, pin.sha256].includes(digestFile(paths[0])),
      'Compose worker executable does not match the supported Windows worker.');
    images.push(paths[0]);
  }
  const slugHash = createHash('sha256').update(win32.toNamespacedPath(project), 'utf8').digest('hex').slice(0, 8);
  const namespaceDir = local(join(data, 'compose-state', 'compose-' + slugHash, namespace));
  const namespaceLock = local(join(namespaceDir, 'engine.lock'));
  requireSource(statSync(namespaceLock).isFile(), 'Compose namespace lock is absent.');
  return { project, namespace, namespaceLock, images, inputs, filteredEnvironment: app.env_file ? filtered : null, workerMode: registry ? 'registry' : 'local', rest, viewer, engine };
}


function assertInactiveSpoolLock(file, info) {
  requireSource(info.isFile() && info.size <= 16n, 'Cannot identify the capture spool lock owner.');
  const raw = readFileSync(file, 'utf8');
  requireSource(/^[1-9][0-9]{0,9}\r?\n$/.test(raw) && Number(raw) <= 0x7fffffff, 'Cannot identify the capture spool lock owner.');
  try { process.kill(Number(raw), 0); }
  catch (error) {
    if (error.code === 'ESRCH') return;
    throw new ComposeSourceError('Cannot verify the capture spool lock owner.');
  }
  throw new ComposeSourceError('A process still owns the capture spool lock.');
}

function copyComposeData(source, backup, target) {
  const sourceDir = local(source), backupDir = local(backup), targetDir = local(target);
  const roots = [sourceDir, backupDir, targetDir].map(path => path.toLowerCase());
  for (const root of roots) requireSource(roots.filter(p => p === root || p.startsWith(root + '\\')).length === 1,
    'Compose copy roots overlap.');
  // State and pending capture events belong to this instance. Binaries, logs,
  // environment files and Compose project state stay under the original owner.
  const names = ['state_store.db', 'capture-spool', 'snapshots', 'images', 'standalone.json'];
  const key = st => st.dev.toString() + ':' + st.ino.toString();
  const stamp = st => [key(st), String(st.size), String(st.mtimeNs)];
  function scan() {
    const entries = new Map();
    function visit(name) {
      const file = join(sourceDir, name);
      const info = lstatSync(file, { bigint: true });
      requireSource(!info.isSymbolicLink() && (info.isDirectory() || info.isFile()), 'Unexpected source data entry.');
      if (dirname(name) === 'capture-spool' && /^[a-z0-9._-]+-[0-9]+(?:\.drain)?\.lock$/i.test(basename(name))) {
        assertInactiveSpoolLock(file, info);
        return;
      }
      entries.set(name, { directory: info.isDirectory(), state: stamp(info), digest: info.isFile() ? digestFile(file) : null });
      if (info.isDirectory()) for (const item of readdirSync(file).sort()) visit(join(name, item));
    }
    for (const name of names) {
      try { lstatSync(join(sourceDir, name)); } catch (e) { if (e.code === 'ENOENT' && name !== 'state_store.db') continue; throw e; }
      const type = lstatSync(join(sourceDir, name));
      requireSource(name === 'standalone.json' ? type.isFile() : type.isDirectory(), 'Unexpected Compose data root type.');
      visit(name);
    }
    return entries;
  }
  const before = scan();
  for (const destination of [backupDir, targetDir]) for (const name of names) {
    try { lstatSync(join(destination, name)); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    throw new ComposeSourceError('Compose destination data already exists.');
  }
  let files = 0;
  for (const [name, record] of before) {
    const file = join(sourceDir, name);
    const copies = [join(backupDir, name), join(targetDir, name)];
    if (record.directory) { for (const dest of copies) mkdirSync(dest); continue; }
    for (const dest of copies) copyFileSync(file, dest, constants.COPYFILE_EXCL);
    const ids = new Set([record.state[0], ...copies.map(dest => key(lstatSync(dest, { bigint: true })))]);
    requireSource(ids.size === 3, 'Compose source and independent copies share a file identity.');
    requireSource(copies.every(dest => digestFile(dest) === record.digest), 'Compose data copy digest differs.');
    files++;
  }
  const after = scan();
  requireSource(before.size === after.size && [...before].every(([name, record]) => {
    const next = after.get(name);
    return next && next.digest === record.digest && next.directory === record.directory && next.state.every((field, i) => field === record.state[i]);
  }), 'Compose source changed during the independent copy.');
  return { files, roots: names.filter(name => before.has(name)) };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    let result;
    if (args[0] === '--copy') {
      requireSource(args.length === 4, 'Compose copy requires three paths.');
      result = copyComposeData(...args.slice(1));
    } else {
      const describe = args[0] === '--describe';
      const [trustedPackage, sourcePackage, data, pins] = describe ? args.slice(1) : args;
      const { iii_state, iii_http } = JSON.parse(readFileSync(pins, 'utf8'));
      result = inspectComposeSource({ data, sourcePackage, trustedPackage, expectedSecret: describe ? undefined : readFileSync(0, 'utf8').trim(), workerPins: { state: iii_state, http: iii_http } });
    }
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    // Unknown filesystem and parser errors may contain source content or private paths.
    process.stderr.write(error instanceof ComposeSourceError
      ? error.message + '\n' : 'Windows Compose source identification failed.\n');
    process.exitCode = 1;
  }
}
