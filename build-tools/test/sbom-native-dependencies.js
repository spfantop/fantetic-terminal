const assert = require('node:assert/strict');
const fs = require('node:fs');
const adapter = require('../native-tar/package.json');
const upstream = adapter.dependencies['upstream-tar'];

for (const filename of process.argv.slice(2)) {
  const bom = JSON.parse(fs.readFileSync(filename, 'utf8'));
  assert.equal(bom.bomFormat, 'CycloneDX');
  const component = (name, version) => {
    const match = bom.components.find(item => item.name === name && (!version || item.version === version));
    assert.ok(match, `${filename} is missing ${name}`);
    return match['bom-ref'];
  };
  const dependsOn = (parent, child) => {
    assert.ok(bom.dependencies.find(entry => entry.ref === parent)?.dependsOn.includes(child),
      `${filename} is missing the dependency from ${parent} to ${child}`);
  };
  const adapterRef = component(adapter.name, adapter.version);
  dependsOn(adapterRef, component('tar', upstream.slice('npm:tar@'.length)));
  dependsOn(component('node-gyp'), adapterRef);
}
