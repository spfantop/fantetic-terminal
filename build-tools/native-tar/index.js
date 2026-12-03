const { PassThrough, Writable } = require('node:stream');
const tar = require('upstream-tar');

// node-gyp pipes downloaded headers into a writable. Its pipeline must
// wait for extraction and filtering to finish before verifying the checksum.
function extract(options, files) {
  if (options.sync) return tar.extractSync(options, files);
  if (options.file || options.input) return tar.extract(options, files);
  const input = new PassThrough();
  const extracted = tar.extract({ ...options, input }, files);
  const sink = new Writable({
    write(chunk, encoding, callback) {
      input.write(chunk, encoding, callback);
    },
    final(callback) {
      input.end();
      extracted.then(() => callback(), callback);
    },
    destroy(error, callback) {
      input.destroy();
      extracted.then(() => callback(error), cause => callback(error || cause));
    },
  });
  extracted.catch(error => sink.destroy(error));
  return sink;
}

module.exports = { ...tar, extract, x: extract };
