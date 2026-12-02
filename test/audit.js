const fs = require('fs');
const path = require('path');
const base = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(base, f), 'utf8');

const popup = read('popup.js');
const html = read('popup.html');
const bg = read('background.js');
const content = read('content.js');

const ids = new Set([...html.matchAll(/id="([\w-]+)"/g)].map((m) => m[1]));
const used = new Set([...popup.matchAll(/\$\('#([\w-]+)'\)/g)].map((m) => m[1]));
const missing = [...used].filter((x) => !ids.has(x));
console.log('id usati nel popup:', used.size, '| mancanti nell HTML:', missing.length ? missing.join(', ') : 'nessuno');

const declared = new Set([...bg.matchAll(/type === '([A-Z_]+)'/g)].map((m) => m[1]));
const sent = new Set([
  ...[...popup.matchAll(/type: '([A-Z_]+)'/g)].map((m) => m[1]),
  ...[...content.matchAll(/type: '([A-Z_]+)'/g)].map((m) => m[1]),
]);
console.log('messaggi gestiti:', [...declared].sort().join(' '));
console.log('messaggi inviati:', [...sent].sort().join(' '));
console.log('inviati senza handler:', [...sent].filter((x) => !declared.has(x)).join(', ') || 'nessuno');
console.log('gestiti mai inviati:', [...declared].filter((x) => !sent.has(x)).join(', ') || 'nessuno');

if (missing.length) process.exit(1);
