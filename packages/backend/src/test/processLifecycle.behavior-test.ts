import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { installProcessLifecycle } from '../config/process-lifecycle';

class FakeProcess extends EventEmitter {
  exit(code: number) { this.exitCode = code; }
  exitCode: number | undefined;
}

const fakeProcess = new FakeProcess();
const reasons: string[] = [];
const errors: unknown[] = [];
const lifecycle = installProcessLifecycle({
  process: fakeProcess,
  shutdown: async (reason) => { reasons.push(reason); },
  logError: (error) => { errors.push(error); },
});

fakeProcess.emit('SIGTERM');
fakeProcess.emit('SIGINT');
await lifecycle.completion;
assert.deepEqual(reasons, ['SIGTERM'], 'shutdown must be idempotent across repeated signals');
assert.equal(fakeProcess.exitCode, 0);
lifecycle.dispose();

const fatalProcess = new FakeProcess();
const fatalReasons: string[] = [];
const fatal = installProcessLifecycle({
  process: fatalProcess,
  shutdown: async (reason) => { fatalReasons.push(reason); },
  logError: (error) => { errors.push(error); },
});
fatalProcess.emit('uncaughtException', new Error('boom'));
await fatal.completion;
assert.deepEqual(fatalReasons, ['uncaughtException']);
assert.equal(fatalProcess.exitCode, 1);
assert.match(String(errors.at(-1)), /boom/);
fatal.dispose();


const childMode = process.argv[2];
if (childMode === 'drain-hangs' || childMode === 'handle-remains') {
  installProcessLifecycle({
    process,
    fatalTimeoutMs: 80,
    shutdown: async () => {
      if (childMode === 'drain-hangs') await new Promise(() => undefined);
    },
    onFatalTimeout: () => process.stderr.write('deadline reached'),
  });
  setInterval(() => undefined, 1000);
  setImmediate(() => { throw new Error('child failure'); });
  await new Promise(() => undefined);
}
for (const mode of ['drain-hangs', 'handle-remains']) {
  const child = spawnSync(process.execPath, [process.argv[1], mode], {
    timeout: 2000, encoding: 'utf8',
  });
  assert.equal(child.status, 1, mode);
  assert.match(child.stderr, /deadline reached/);
}
