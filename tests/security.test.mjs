// Security regression tests for the Upwork Conversation Exporter.
//
// These extract the REAL functions out of export-chat-advanced.js and execute
// them. Nothing here is a copy, so the tests cannot silently drift from the
// implementation: if a marker disappears, extraction throws rather than
// quietly testing nothing.
//
// Run:  node tests/security.test.mjs      (needs Node 14+ for optional chaining)

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(HERE, '..', 'export-chat-advanced.js'), 'utf8');

function slice(startMarker, endMarker, label) {
  const a = SRC.indexOf(startMarker);
  const b = SRC.indexOf(endMarker, a);
  if (a < 0 || b < 0) throw new Error(`Could not extract ${label} from source (marker moved?)`);
  return SRC.slice(a, b);
}

globalThis.location = { href: 'https://www.upwork.com/ab/messages/rooms/room_abc' };

const ctx = new Function(`
  ${slice('const UPWORK_HOST_RE', 'async function safeFetch(', 'security helpers')}
  ${slice('const MEETING_RE =', '\n', 'MEETING_RE')}
  ${slice('const EXPAND_RE =', '\n', 'EXPAND_RE')}
  ${slice('const DANGEROUS_RE =', '// The accessible name', 'DANGEROUS_RE')}
  return { isUpworkOrigin, safeZipName, MEETING_RE, EXPAND_RE, DANGEROUS_RE };
`)();

let pass = 0, fail = 0;
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}\n         expected: ${JSON.stringify(expected)}\n         actual:   ${JSON.stringify(actual)}`); }
};
const section = t => console.log(`\n${t}`);

// ---------------------------------------------------------------------------
section('isUpworkOrigin — session cookies must reach Upwork and nowhere else');
// Anything returning true receives the user's Upwork session cookies.
for (const [url, want, note] of [
  ['https://www.upwork.com/ab/messages/att/123', true,  'legit'],
  ['https://upwork.com/file.pdf',                true,  'apex domain'],
  ['https://sub.deep.upwork.com/x',              true,  'nested subdomain'],
  ['https://UPWORK.COM/x',                       true,  'uppercase host'],
  ['/relative/path/file.pdf',                    true,  'relative -> upwork.com'],
  ['https://ｕｐｗｏｒｋ.com/x', true, 'fullwidth IDNA-normalizes to real upwork.com'],
  ['https://upwork.com@evil.com/steal',          false, 'userinfo confusion'],
  ['https://upwork.com:pw@evil.com/x',           false, 'userinfo with password'],
  ['https://upwork.com.evil.com/x',              false, 'suffix confusion'],
  ['https://notupwork.com/x',                    false, 'prefix confusion'],
  ['https://evil.com/upwork.com',                false, 'path confusion'],
  ['https://evil.com/?r=upwork.com',             false, 'query confusion'],
  ['https://evil.com/#upwork.com',               false, 'fragment confusion'],
  ['https://upwork.com.',                        false, 'trailing dot (fails safe)'],
  ['https://xn--upwrk-fsa.com/x',                false, 'punycode homograph'],
  ['http://www.upwork.com/x',                    false, 'cleartext: no cookies over http'],
  ['http://upwork.com/att/1',                    false, 'cleartext apex'],
  ['data:text/html,<script>x</script>',          false, 'data: scheme'],
  ['javascript:alert(1)',                        false, 'javascript: scheme'],
  ['blob:https://evil.com/uuid',                 false, 'blob: scheme'],
  ['//evil.com/x',                               false, 'protocol-relative'],
]) check(`${note}: ${url}`, ctx.isUpworkOrigin(url), want);

// ---------------------------------------------------------------------------
section('safeZipName — zip-slip / path traversal');
for (const [input, want] of [
  ['report.pdf', 'report.pdf'],
  ['normal name with spaces.docx', 'normal name with spaces.docx'],
  ['../../../.bashrc', 'bashrc'],
  ['../../etc/passwd', 'etc_passwd'],
  ['/etc/passwd', 'etc_passwd'],
  ['..\\..\\windows\\system32', 'windows_system32'],
  ['a<b>c:d|e?f*g.txt', 'a_b_c_d_e_f_g.txt'],
  ['', 'FALLBACK'],
  ['...', 'FALLBACK'],
]) check(`${JSON.stringify(input)}`, ctx.safeZipName(input, 'FALLBACK'), want);

section('safeZipName — invariants (these matter more than exact strings)');
const nasty = ['../../../etc/passwd', '..\\..\\x', '/abs/path', '....//....//x', ' evil.sh', 'a/b/c', ' bad'];
const outs = nasty.map(n => ctx.safeZipName(n, 'fb'));
check('no path separators survive', outs.filter(o => /[\\/]/.test(o)).length, 0);
check('no leading dots survive', outs.filter(o => /^\./.test(o)).length, 0);
check('no control chars survive', outs.filter(o => /[\x00-\x1f]/.test(o)).length, 0);
check('long name truncated to <=150', ctx.safeZipName('x'.repeat(400) + '.pdf', 'fb').length <= 150, true);
check('extension preserved on truncation', ctx.safeZipName('x'.repeat(400) + '.pdf', 'fb').endsWith('.pdf'), true);

// ---------------------------------------------------------------------------
section('DANGEROUS_RE — irreversible actions, English');
for (const label of ['Accept offer', 'Decline', 'Pay now', 'Release payment', 'End contract',
                     'Send message', 'Submit work', 'Hire freelancer', 'Delete message',
                     'Approve milestone', 'Withdraw proposal', 'Report this', 'Sign agreement']) {
  check(`blocks "${label}"`, ctx.DANGEROUS_RE.test(label), true);
}

section('DANGEROUS_RE — irreversible actions, Spanish');
// The denylist is localised ahead of the allowlist on purpose: a future patch
// adding Spanish expanders must not be able to outrun the safety net.
for (const label of ['Aceptar oferta', 'Pagar ahora', 'Enviar propuesta', 'Rechazar',
                     'Liberar pago', 'Finalizar contrato', 'Eliminar mensaje', 'Firmar']) {
  check(`blocks "${label}"`, ctx.DANGEROUS_RE.test(label), true);
}

// ---------------------------------------------------------------------------
section('EXPAND_RE — must still match genuine transcript expanders');
for (const label of ['View transcript', 'Show more', 'See full recap', 'View meeting summary',
                     'Read more', 'Expand transcript', 'Summary', 'View full transcript']) {
  check(`matches "${label}"`, ctx.EXPAND_RE.test(label), true);
}

section('Combined gate — a control is clicked only if EXPAND matches and DENY does not');
const clickable = l => ctx.EXPAND_RE.test(l) && !ctx.DANGEROUS_RE.test(l);
for (const [label, want] of [
  ['View transcript', true],
  ['Show more', true],
  ['View full transcript', true],
  // Regression battery: every one of these passed the pre-hardening
  // `<verb> .* <noun>` pattern. They must never pass again.
  ['View contract details', false],
  ['View milestone details', false],
  ['View escrow details', false],
  ['View invoice details', false],
  ['View proposal details', false],
  ['View job details', false],
  ['Open full contract', false],
  ['See full terms', false],
  ['View and share summary', false],
  ['Show more details', false],
  ['View payment summary', false],
  ['View and accept offer details', false],
  ['Submit', false],
  ['Accept', false],
]) check(`clickable("${label}") -> ${want}`, clickable(label), want);

// ---------------------------------------------------------------------------
section('MEETING_RE — identifies meeting artifacts');
for (const [text, want] of [
  ['Meeting recap', true], ['AI summary', true], ['Transcript', true],
  ['Video meeting ended', true], ['Call summary', true],
  ['Hey, can you send the files?', false], ['Thanks!', false],
]) check(`${JSON.stringify(text)} -> ${want}`, ctx.MEETING_RE.test(text), want);

console.log(`\n${'='.repeat(52)}\n  security.test.mjs   PASS: ${pass}   FAIL: ${fail}\n${'='.repeat(52)}`);
process.exit(fail ? 1 : 0);
