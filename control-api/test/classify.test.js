const path = require('node:path');
const { classify } = require('../src/classify');
const { loadProject } = require('../src/project');

const project = loadProject(path.join(__dirname, '..', 'projects', 'demo-shop.json'));

test.each([
  ['order/src/orders.js', 'order', 'code'],
  ['order/config.env', 'order', 'config'],
  ['order/migrations/0003_add-discount.sql', 'order', 'database'],
  ['order/package.json', 'order', 'dependency'],
  ['order/package-lock.json', 'order', 'dependency'],
  ['order/Dockerfile', 'order', 'docker'],
  ['order/.dockerignore', 'order', 'docker'],
  ['web/nginx.conf', 'web', 'config'],
  ['web/src/App.jsx', 'web', 'code'],
  ['postgres/init/01-databases.sql', 'postgres', 'database'],
  ['compose.yaml', 'shared', 'docker'],
  ['order/something.unknown', 'order', 'code'],
  ['new-service/index.js', 'shared', 'code'],
])('%s is a change to %s, type %s', (file, service, type) => {
  expect(classify(`demo-shop/${file}`, project)).toEqual({ service, type });
});

test.each([
  ['demo-shop/order/test/orders.test.js', 'test'],
  ['demo-shop/tests/checkout.test.js', 'test'],
  ['demo-shop/order/README.md', 'documentation'],
  ['demo-shop/package.json', 'test and lint tools'],
  ['docs/API.md', 'outside the app'],
  ['control-api/src/server.js', 'outside the app'],
  ['demo-shop-old/order/src/app.js', 'outside the app'],
])('%s is ignored: %s', (file, reason) => {
  expect(classify(file, project)).toEqual({ ignored: reason });
});
