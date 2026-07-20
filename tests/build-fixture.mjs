// Builds a self-contained fixture page with export-chat-advanced.js inlined,
// so the click-safety suite can run from file:// under headless Chrome without
// a web server (fetch() is blocked on file:// by CORS).

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(HERE, '..', 'export-chat-advanced.js'), 'utf8');
let html = readFileSync(join(HERE, 'fixture.html'), 'utf8');

const FETCH_LINE = "const SRC = await (await fetch('../export-chat-advanced.js')).text();";
if (!html.includes(FETCH_LINE)) {
  throw new Error('fetch line not found in fixture.html — cannot inline source');
}
html = html.replace(FETCH_LINE, 'const SRC = document.getElementById("uce-src").textContent;');

const embed = '<script type="text/plain" id="uce-src">' + src.replace(/<\//g, '<\\/') + '<\/script>';
html = html.replace('<h2>Test results</h2>', embed + '\n<h2>Test results</h2>');

writeFileSync(join(HERE, 'fixture-standalone.html'), html);
console.log('built tests/fixture-standalone.html (' + html.length + ' bytes)');
