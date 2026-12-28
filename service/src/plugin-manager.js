'use strict';
const fs = require('node:fs');
const path = require('node:path');

function loadPlugins(dataDir, { includeTestPlugins = false } = {}) {
  const plugins = new Map();
  function load(root, id) {
    const dir = path.resolve(__dirname, '../..', root, id);
    const manifest = require(path.join(dir, 'manifest.json'));
    if (manifest.id !== id || manifest.protocolVersion !== 1) throw new Error('插件协议不兼容');
    plugins.set(id, require(dir).createPlugin({ dataDir, manifest }));
  }
  load('plugins', 'phigros');
  const development = !fs.existsSync(path.resolve(__dirname, '../../portable.marker'));
  if (development && (includeTestPlugins === true || process.env.RHYTHM_READER_TEST_PLUGINS === '1')) {
    for (const id of ['mock-3', 'mock-5', 'mock-6']) load('test/fixtures/mock-plugins', id);
  }
  return plugins;
}
module.exports = { loadPlugins };
