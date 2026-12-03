import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fantetic-session-recording-settings-'));
process.env.APP_BACKEND_DATA_PATH = tempDir;
process.env.ENCRYPTION_KEY = '33'.repeat(32);

const administrator = { runtime: 'web' as const, userId: 101, username: 'admin', systemRole: 'admin' as const };
const ordinaryUser = { runtime: 'web' as const, userId: 102, username: 'user', systemRole: 'user' as const };

const run = async () => {
  const { getDbInstance, runDb, getDb } = await import('../database/connection');
  const { settingsService } = await import('../settings/settings.service');
  const { startSessionRecording, finishSessionRecording, stopRecordingCleanup } = await import('../session-recording/session-recording.service');
  let db: Awaited<ReturnType<typeof getDbInstance>> | undefined;
  try {
    db = await getDbInstance();
    await runDb(db, `INSERT INTO users (id, username, hashed_password, system_role, status) VALUES (101, 'admin', 'x', 'admin', 'active')`);
    await runDb(db, `INSERT INTO users (id, username, hashed_password, system_role, status) VALUES (102, 'user', 'x', 'user', 'active')`);

    const adminSettings = await settingsService.getAllSettings(administrator);
    assert.equal(adminSettings.sessionRecordingEnabled, 'true');
    assert.equal((await settingsService.getAllSettings(ordinaryUser)).sessionRecordingEnabled, undefined);

    await assert.rejects(
      () => settingsService.setMultipleSettings({ sessionRecordingEnabled: 'false' }, ordinaryUser),
      /系统管理员权限/,
    );

    await settingsService.setMultipleSettings({ sessionRecordingEnabled: 'false' }, administrator);
    assert.equal(await startSessionRecording({ connectionId: 1, connectionName: 'disabled', protocol: 'SSH' }), undefined);

    await settingsService.setMultipleSettings({ sessionRecordingEnabled: 'true' }, administrator);
    assert.equal(
      await startSessionRecording({
        connectionId: 1,
        connectionName: 'mobile',
        protocol: 'SSH',
        clientKind: 'mobile',
      }),
      undefined,
      'mobile sessions must not create recordings even when the global switch is enabled',
    );
    process.env.RECORDING_RETENTION_DAYS = '1';
    await runDb(db, `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < 68)
      INSERT INTO session_recordings (id,connection_id,connection_name,protocol,started_at,ended_at,status,relative_path)
      SELECT 'old-'||n,1,'old','SSH',1,2,'completed','old-'||n FROM numbers`);
    const recorder = await startSessionRecording({ connectionId: 1, connectionName: 'enabled', protocol: 'SSH' });
    assert.ok(recorder, 'opening the switch must restore recording for new sessions');
    recorder.recordOutput(Buffer.from('first prompt'));
    await finishSessionRecording(recorder);
    const deadline = Date.now() + 5000;
    while (await getDb(db, "SELECT id FROM session_recordings WHERE id LIKE 'old-%' LIMIT 1")) {
      assert.ok(Date.now() < deadline, 'background cleanup must continue beyond one batch');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const { readRecordingEvents } = await import('../session-recording/session-recorder');
    const events = await readRecordingEvents(path.join(tempDir, 'session-recordings'), recorder.relativePath);
    assert.ok(events.some(event => event.type === 'output' && Buffer.from(event.data, 'base64').toString() === 'first prompt'));
    const { listRecordingPruneBatch } = await import('../session-recording/session-recording.repository');
    await runDb(db, `INSERT INTO session_recordings (id,connection_id,connection_name,protocol,started_at,ended_at,status,relative_path,byte_count)
      VALUES ('cap-old',1,'old','SSH',1,2,'completed','cap-old',80),
             ('cap-new',1,'new','SSH',2,3,'completed','cap-new',70)`);
    const recent = await getDb<{total:number}>(db, "SELECT SUM(byte_count) AS total FROM session_recordings WHERE id NOT LIKE 'cap-%'");
    assert.deepEqual((await listRecordingPruneBatch(null, (recent?.total ?? 0) + 70, 0)).map(row => row.id), ['cap-old']);
    process.env.RECORDING_MIN_FREE_BYTES = String(Number.MAX_SAFE_INTEGER);
    assert.equal(await startSessionRecording({ connectionId: 1, connectionName: 'low disk', protocol: 'SSH' }), undefined);
  } finally {
    await stopRecordingCleanup();
    if (db) await new Promise<void>((resolve, reject) => db!.close(error => error ? reject(error) : resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
};

run().then(() => console.log('session recording settings behavior ok')).catch(error => {
  console.error(error);
  process.exit(1);
});
