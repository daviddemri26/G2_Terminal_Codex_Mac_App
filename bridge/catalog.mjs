import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// Use the already verified Node runtime: listing tasks must not depend on
// launching another interpreter while a large live desktop stream is arriving.
const catalogSelection = `FROM threads WHERE archived=0 AND agent_path IS NULL
  AND originator='Codex Desktop' AND thread_source IN ('user', 'agent_created_thread')
  ORDER BY COALESCE(recency_at,updated_at) DESC, id`;

async function withDesktopIndex(directory, query) {
  const candidates = (await readdir(directory)).filter(name => /^state_\d+\.sqlite$/.test(name));
  candidates.sort((a, b) => {
    const left = BigInt(a.slice(6, -7)), right = BigInt(b.slice(6, -7));
    return left < right ? -1 : left > right ? 1 : 0;
  });
  if (!candidates.length) throw new Error('Desktop task index unavailable');
  const path = join(directory, candidates.at(-1));
  const stat = await lstat(path);
  if (!stat.isFile() || stat.uid !== process.getuid()) throw new Error('Desktop task index unavailable');
  const database = new DatabaseSync(path, { readOnly: true, timeout: 250 });
  try {
    database.exec('PRAGMA query_only=ON');
    return query(database);
  } finally { database.close(); }
}

export async function readDesktopCatalog(directory = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  return withDesktopIndex(directory, db => db.prepare(`SELECT id, COALESCE(NULLIF(name,''), title) AS title,
    cwd, updated_at ${catalogSelection}`).all());
}

// The archive path and creator identifiers stay internal to the saved-history reader.
export async function findCatalogRollout(directory, id, officialView = false) {
  return withDesktopIndex(directory, db => db.prepare(`SELECT * FROM (
    SELECT id, rollout_path, creator_account_id, creator_user_id, attached_thread_parent_id,
           thread_source ${officialView ? ', source' : ''} ${catalogSelection}
    ) AS candidate WHERE id=? AND (attached_thread_parent_id IS NULL OR ?=1)
      AND typeof(creator_account_id)='text' AND length(trim(creator_account_id))>0
      AND typeof(creator_user_id)='text' AND length(trim(creator_user_id))>0
      AND (?=1 OR NOT EXISTS (SELECT 1 FROM threads AS other WHERE
        other.creator_account_id IS NOT NULL AND (other.creator_account_id <> candidate.creator_account_id
          OR other.creator_user_id <> candidate.creator_user_id)))`).get(id, Number(officialView), Number(officialView)));
}

// Shared ancestry can only be used by the consent-gated official client.
export async function findSharedCatalogRollout(directory, id) {
  return withDesktopIndex(directory, db => db.prepare(`SELECT * FROM (
    SELECT id, rollout_path, creator_account_id, creator_user_id, attached_thread_parent_id, thread_source, source
      ${catalogSelection}) WHERE id=? AND creator_account_id IS NULL AND creator_user_id IS NULL
      AND attached_thread_parent_id IS NULL`).get(id));
}

// Classify the selected index row before asking the signed service for its view.
// Proof of access and matching of a scoped chat's creator happen at the native API.
export async function classifyCatalogChat(id, directory = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) return null;
  return withDesktopIndex(directory, db => {
    const row = db.prepare(`SELECT creator_account_id, creator_user_id, attached_thread_parent_id FROM (
      SELECT id, creator_account_id, creator_user_id, attached_thread_parent_id ${catalogSelection}
    ) WHERE id=?`).get(id);
    if (!row) return null;
    if (row.creator_account_id === null && row.creator_user_id === null) return row.attached_thread_parent_id === null ? 'shared' : null;
    return [row.creator_account_id, row.creator_user_id].every(value =>
      typeof value === 'string' && value.trim().length > 0) ? 'scoped' : null;
  });
}

// Read-only diagnostic entry point, also exercised against synthetic indexes.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { console.log(JSON.stringify(await readDesktopCatalog(process.argv[2]))); }
  catch {
    console.error('The task list could not be read. Check the local Codex Mac App index.');
    process.exitCode = 1;
  }
}
