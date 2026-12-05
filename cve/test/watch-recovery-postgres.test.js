'use strict';
const assert = require('node:assert/strict');
const {execFile} = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {pathToFileURL} = require('node:url');
const {promisify} = require('node:util');
const gitSource = require('../git-source');
const {readSyncStatus, syncManaged} = require('../managed-sync');
const {digest} = require('../normalize');
const {watchSync} = require('../sync_watch');
const {temporaryDatabase} = require('./temporary-db');
const fixture = require('./fixtures/cve5.json');
const execute = promisify(execFile);

async function git(repo, args) {
  return (await execute('git', ['--no-replace-objects','-C',repo,...args], {
    windowsHide:true, timeout:15000,
    env:{...process.env, GIT_TERMINAL_PROMPT:'0', GIT_AUTHOR_NAME:'CVE fixture',
      GIT_COMMITTER_NAME:'CVE fixture', GIT_AUTHOR_EMAIL:'fixture@example.invalid', GIT_COMMITTER_EMAIL:'fixture@example.invalid'}
  })).stdout.trim();
}
function record(number, revision) {
  const raw = structuredClone(fixture);
  raw.cveMetadata.cveId = 'CVE-2099-' + number;
  raw.cveMetadata.dateUpdated = '2099-01-0' + revision + 'T12:00:00Z';
  raw.containers.cna.title = 'Synthetic public record revision ' + revision;
  return {raw, file:'cves/2099/10xxx/' + raw.cveMetadata.cveId + '.json'};
}
async function commitRecords(repo, files) {
  for (const {raw,file} of files) {
    const dest = path.join(repo,file);
    await fs.mkdir(path.dirname(dest),{recursive:true});
    await fs.writeFile(dest,JSON.stringify(raw));
  }
  await git(repo,['add','--','cves']);
  await git(repo,['-c','commit.gpgsign=false','commit','-m','Update synthetic public records']);
  return git(repo,['rev-parse','HEAD']);
}
async function checkEvidence(pool, repo, commit, files, status) {
  const entries = await Promise.all(files.map(async ({raw,file})=>({
    path:file, oid:await git(repo,['rev-parse',commit+':'+file]), cveId:raw.cveMetadata.cveId
  })));
  assert.equal(status.pending,null);
  assert.equal(status.completed.commit,commit);
  assert.equal(status.completed.verified,true);
  assert.equal(status.completed.total,files.length);
  assert.equal(status.completed.inventory_hash,gitSource.hashInventory(entries));
  const {rows} = await pool.query(`SELECT f.path,f.blob_oid,f.sha256,o.id,o.raw,o.sha256 AS observation_hash
    FROM cve.source_files f JOIN cve.records r ON (r.source,r.source_id,r.cve_id)=(f.source,f.cve_id,f.cve_id)
    JOIN cve.observations o ON o.id=r.observation_id WHERE f.source='cvelist' ORDER BY f.path`);
  assert.equal(rows.length,entries.length);
  for (const [i,row] of rows.entries()) {
    assert.equal(row.path,entries[i].path);
    assert.equal(row.blob_oid,entries[i].oid);
    assert.deepEqual(row.raw,files[i].raw);
    assert.equal(row.sha256,digest(files[i].raw));
    assert.equal(row.observation_hash,row.sha256);
  }
  return rows.map(row=>row.id);
}

test('one watcher retains the verified baseline during a Git outage and imports the next commit after recovery',
  {skip: !process.env.CVE_TEST_DATABASE_URL, timeout:90000}, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(),'memz-cve-watch-recovery-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const upstream = path.join(root,'upstream'), offline = path.join(root,'offline');
    await fs.mkdir(upstream);
    await git(upstream,['init','-b','main']);
    const first = [record(10001,2)];
    const revised = [record(10001,3),record(10002,2)];
    const commitA = await commitRecords(upstream,first);
    // Only the fetch destination is substituted. Cache ownership/remote checks,
    // file transport, ancestry, blob reads, SQL batches and verification are real.
    async function gitRunner(repo,args) {
      if (args[0] === 'fetch') {
        assert.ok(args.includes('origin'));
        args = args.map(arg=>arg === 'origin' ? pathToFileURL(upstream).href : arg);
      }
      try { return await git(repo,args); }
      catch { throw new Error('SOURCE_GIT_FAILED'); }
    }
    const sourceProvider = {...gitSource, prepareSource:(root,opts)=>gitSource.prepareSource(root,{...opts,gitRunner})};
    await temporaryDatabase(process.env.CVE_TEST_DATABASE_URL, async pool => {
      const cacheRoot = path.join(root,'cache'), events = [], controller = new AbortController();
      let phase = 0, commitB, baseline, baselineIds, revisedIds;
      await watchSync({
        signal:controller.signal, intervalMs:15000, report:event=>events.push(event),
        sync:async () => {
          const {snapshot,resumed} = await syncManaged(pool,{cacheRoot,sourceProvider,batchSize:1});
          return {commit:snapshot.commit,total:snapshot.total,resumed};
        },
        // Advance the poll/backoff timer without waiting in real time. Only this
        // hook changes upstream availability, never starting a sync attempt itself.
        wait:async delay => {
          phase++;
          const status = await readSyncStatus(pool), last = events.at(-1);
          if (phase === 1) {
            assert.equal(last.event,'sync_verified');
            baseline = status.completed;
            baselineIds = await checkEvidence(pool,upstream,commitA,first,status);
            await fs.rename(upstream,offline);
          } else if (phase === 2) {
            assert.equal(last.event,'sync_retry');
            assert.equal(last.error_code,'SOURCE_GIT_FAILED');
            assert.equal(last.consecutive_failures,1);
            assert.equal(delay,30000);
            assert.equal(status.runs[0].status,'failed');
            assert.equal(status.runs[0].error_code,last.error_code);
            assert.deepEqual(status.completed,baseline);
            assert.deepEqual(await checkEvidence(pool,offline,commitA,first,status),baselineIds);
            commitB = await commitRecords(offline,revised);
            await fs.rename(offline,upstream);
          } else {
            assert.equal(last.event,'sync_verified');
            assert.equal(last.commit,commitB);
            assert.equal(delay,15000);
            const ids = await checkEvidence(pool,upstream,commitB,revised,status);
            const history = await pool.query('SELECT raw FROM cve.observations ORDER BY id');
            assert.deepEqual(history.rows.map(row=>row.raw),[first[0].raw,revised[0].raw,revised[1].raw]);
            if (phase === 3) revisedIds = ids;
            else {
              assert.deepEqual(ids,revisedIds);
              assert.equal(status.runs[0].counts.unchanged_snapshot,1);
              controller.abort();
            }
          }
        }
      });
      assert.deepEqual(events.filter(e=>e.event==='sync_verified').map(e=>e.commit),[commitA,commitB,commitB]);
      assert.equal(events.filter(e=>e.event==='sync_started').length,4);
      assert.equal(events.at(-1).event,'watch_stopped');
    });
  });
