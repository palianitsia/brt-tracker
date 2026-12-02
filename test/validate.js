const fs = require('fs');
const path = require('path');

const dir = process.argv[2] || require('path').join(__dirname, '..');
const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const missing = [];

const need = (rel) => {
  if (!fs.existsSync(path.join(dir, rel))) missing.push(rel);
};

need(m.background.service_worker);
need(m.action.default_popup);
Object.values(m.icons).forEach(need);
Object.values(m.action.default_icon).forEach(need);
m.content_scripts.forEach((cs) => cs.js.forEach(need));

const html = fs.readFileSync(path.join(dir, m.action.default_popup), 'utf8');
[...html.matchAll(/(?:src|href)="([^"]+)"/g)]
  .map((x) => x[1])
  .filter((x) => !/^https?:|^data:|^#/.test(x))
  .forEach(need);

console.log('manifest', m.manifest_version, m.version, '| file mancanti:', missing.length ? missing.join(', ') : 'nessuno');

const url = 'https://www.mybrt.it/it/mybrt/my-parcels/incoming?parcelNumber=08455109445702';
const re = new RegExp('^' + m.content_scripts[0].matches[0].replace(/[.]/g, '\\.').replace(/\*/g, '.*') + '$');
console.log('content script matcha la pagina dettagli:', re.test(url));
