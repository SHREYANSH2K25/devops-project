const { readArguments } = require('../scripts/experiment');

test('reads changes and options in any order', () => {
  expect(readArguments([])).toEqual({ changes: [], services: [], incident: null, log: false });
  expect(readArguments(['18', 'only=order+payment', '19', 'incident=2', 'log'])).toEqual({
    changes: [18, 19], services: ['order', 'payment'], incident: 2, log: true,
  });
});

test('refuses what it does not understand, instead of testing something else', () => {
  for (const wrong of ['abc', '0', '1.5', 'only=', 'incident=x', '--only', 'order']) {
    expect(() => readArguments(['18', wrong])).toThrow('is not a change number');
  }
});
