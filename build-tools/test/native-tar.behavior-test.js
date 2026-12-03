const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { test } = require('node:test');
const tar = require('tar');

test('native builds can stream headers and synchronously extract SQLite', { timeout: 5000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-tar-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'headers.tgz');
  const cwd = path.join(root, 'extracted');
  fs.mkdirSync(path.join(root, 'include'));
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(root, 'include/node.h'), 'header');
  fs.writeFileSync(path.join(root, 'ignored.txt'), 'omit');
  tar.createSync({ file, cwd: root, gzip: true }, ['include/node.h', 'ignored.txt']);
  await pipeline(fs.createReadStream(file), tar.extract({ cwd, strip: 1, filter: name => name.endsWith('.h') }));
  assert.equal(fs.readFileSync(path.join(cwd, 'node.h'), 'utf8'), 'header');
  tar.extract({ file, cwd, sync: true });
  assert.equal(fs.readFileSync(path.join(cwd, 'ignored.txt'), 'utf8'), 'omit');
});
