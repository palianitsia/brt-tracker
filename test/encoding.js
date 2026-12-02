const fs = require('fs');
const path = require('path');
const files = ['manifest.json', 'background.js', 'content.js', 'popup.js', 'popup.html', 'popup.css', 'lib/parse.js', 'README.md'];
let bad = 0;
for (const f of files) {
  const b = fs.readFileSync(path.join(__dirname, '..', f));
  const bom = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
  const s = b.toString('utf8');
  const mojibake = /Â|â€|Ã¨|Ã¹|Ã /.test(s);
  if (bom || mojibake) bad += 1;
  console.log(`${bom ? 'BOM ' : 'ok  '}${mojibake ? 'MOJIBAKE ' : ''}${f}`);
}
process.exit(bad ? 1 : 0);
