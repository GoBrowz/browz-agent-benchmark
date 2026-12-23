#!/usr/bin/env node
// Agent benchmark: take secrets and machine details out of run records before anyone shares them.
//   node redact.mjs <run dir>           redact every .json file in place, then scan; exits 1 if anything is left
//   node redact.mjs <run dir> --check   scan only
// Redacts: API keys and bearer tokens, OAuth client ids in URLs, email addresses, home and temp folder paths, host
// names (*.local and this machine's name), this account's user name, private and public IP addresses (public ones
// with the scorer's rule, so a version number such as 156.0.8078.48 stays), IP addresses hidden inside links and tokens
// (percent-encoded, base64 or base64url; Google's "unusual traffic" link carries one), tracking, session and sign-in
// values in web addresses, and request, browser frame, temporary profile and tool call ids. Used by export-kit.mjs for the published
// run and by the kit's bench.mjs for every new run record.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { isIPv6 } from 'node:net';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactPublicIps, isPublicIpv4 } from './scorer.mjs';

const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.]*\d)/g;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** This machine's own names (its host name and the account's user name), as extra words to redact. */
export function localNames() {
  const out = [];
  try { const h = hostname().replace(/\.local$/i, ''); if (h.length >= 3) out.push(h); } catch { /* none */ }
  try { const u = userInfo().username; if (u.length >= 3) out.push(u); } catch { /* none */ }
  return out;
}

/** Redactions, in order: [category, pattern, replacement]. */
export const REDACTIONS = [
  ['secret', /sk-ant-[A-Za-z0-9_-]+/g, '<secret>'],
  ['secret', /\bsk-[A-Za-z0-9_-]{20,}/g, '<secret>'],
  ['secret', /\b(?:bmcp|blcl)_[A-Za-z0-9_-]+/g, '<secret>'],
  ['secret', /\bla_[0-9a-f]{10,}\b/g, '<secret>'],
  ['secret', /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer <secret>'],
  ['oauth-client-id', /\bclient_id=(?!\[redacted)[^&"\\\s]+/g, 'client_id=<redacted>'],
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, '<email>'],
  ['home-path', /(?:\/Users|\/home)\/[^/\s"\\]+/g, '<home>'],
  ['home-path', /[A-Za-z]:\\\\?Users\\\\?[^\\\s"]+/g, '<home>'],
  ['temp-path', /(?:\/private)?\/var\/folders\/[^\s"\\]+/g, '<tmp>'],
  ['temp-path', /-private-var-folders-[A-Za-z0-9_-]+/g, '-<tmp>'],
  ['host-name', /\b[A-Za-z0-9-]+\.local\b/g, '<host>'],
];

// --- Values hidden inside links and tokens -------------------------------------------------------------------------
// These rules read a decoded view of the text, so one pattern finds a value however often its link was percent-encoded.

/** The decoded view: %XX (at any depth, so %253A too) and \\u00XX become their character, a JSON escape such as \\n becomes
 *  a line break. at[i] is where character i of `dec` starts in the source; at[dec.length] is the source's end. */
function view(text) {
  const parts = []; const at = [];
  let pos = 0;
  const plain = (end) => { if (end > pos) { parts.push(text.slice(pos, end)); for (let i = pos; i < end; i++) at.push(i); } };
  for (const m of text.matchAll(/%(?:25)*([0-9a-f]{2})|\\+u00([0-9a-f]{2})|\\+[nrtbf"'/]?/gi)) {
    plain(m.index);
    const hex = m[1] ?? m[2]; const code = hex ? parseInt(hex, 16) : 10;
    parts.push(code < 128 ? String.fromCharCode(code) : '\ufffd'); at.push(m.index);
    pos = m.index + m[0].length;
  }
  plain(text.length); at.push(text.length);
  return { dec: parts.join(''), at };
}

const IPV6_TEXT = /(?<![0-9a-f:])[0-9a-f]{0,4}:[0-9a-f:]{3,}[0-9a-f:](?![0-9a-f:])/gi;
const ownIpv4 = (octets) => isPublicIpv4(octets.map(String)) !== null && octets[0] !== 0 && octets[0] !== 127 && octets[0] < 224;
/** An IPv6 address worth hiding: loopback, link-local and private ones stay, as in the scorer's rule. */
const ownIpv6 = (s) => s.length >= 7 && isIPv6(s) && !/^(?:::1?$|fe80:|f[cd])/i.test(s);
/** Global unicast (2000::/3), or an IPv4 address written as IPv6 (::ffff:a.b.c.d). */
const ownIpv6Bytes = (b) => (b[0] >> 5) === 1 || (b.subarray(0, 10).every((x) => x === 0) && b[10] === 255 && b[11] === 255 && ownIpv4([...b.subarray(12)]));

/** Addresses written out in `s`: [{ start, end, address }]. */
function writtenAddresses(s) {
  const out = [];
  for (const m of s.matchAll(IPV4)) if (isPublicIpv4(m.slice(1, 5)) !== null && ownIpv4(m.slice(1, 5).map(Number))) out.push({ start: m.index, end: m.index + m[0].length, address: m[0] });
  for (const m of s.matchAll(IPV6_TEXT)) if (ownIpv6(m[0])) out.push({ start: m.index, end: m.index + m[0].length, address: m[0] });
  return out;
}
const hex16 = (b) => Array.from({ length: 8 }, (_, i) => b.readUInt16BE(i * 2).toString(16)).join(':');

/** Addresses in the bytes of a decoded token: written out, or as a 4- or 16-byte protobuf field (Google's form). */
function addressesInBytes(b) {
  const out = writtenAddresses(b.toString('latin1')).map((h) => ({ ...h, written: true }));
  // After the field comes the end of the token or another field; a cut-off token can end anywhere.
  const next = (i) => i >= b.length || (b[i] >= 8 && b[i] < 128 && [0, 1, 2, 5].includes(b[i] & 7));
  for (let i = 0; i + 6 <= b.length; i++) {
    if ((b[i] & 7) !== 2 || b[i] < 10 || b[i] > 122) continue;
    if (b[i + 1] === 4 && ownIpv4([...b.subarray(i + 2, i + 6)]) && next(i + 6)) out.push({ start: i, end: i + 6, address: [...b.subarray(i + 2, i + 6)].join('.') });
    if (b[i + 1] === 16 && i + 18 <= b.length && ownIpv6Bytes(b.subarray(i + 2, i + 18)) && next(i + 18)) out.push({ start: i, end: i + 18, address: hex16(b.subarray(i + 2, i + 18)) });
  }
  return out;
}

const hitsOf = (re, keep = () => true, group = 0) => ({ dec }) => [...dec.matchAll(re)].filter(keep)
  .map((m) => { const end = m.index + m[0].length; return { start: group ? end - m[group].length : m.index, end }; });
const redacted = (v) => v.startsWith('[redacted');
const VALUE = `[^&"'\\s\\]#)<>]`;

/** Every base64 or base64url token in the view that holds an address, whatever position it starts at. */
function base64Addresses({ dec }) {
  const out = [];
  for (const m of dec.matchAll(/[A-Za-z0-9_+/-]{8,}/g)) {
    for (let shift = 0; shift < 4; shift++) {
      const b = Buffer.from(m[0].slice(shift).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      for (const h of addressesInBytes(b)) {
        let start = m.index + shift + Math.floor(h.start * 4 / 3); let end = m.index + shift + Math.ceil(h.end * 4 / 3);
        const first = start;
        while (start > m.index && /[\w-]/.test(dec[start - 1])) start--;
        while (/[\w-]/.test(dec[end] ?? '')) end++;
        // Two bytes of framing turn up by chance in long words, so inside a short token a field also needs a digit nearby.
        const token = dec.slice(start, end);
        if (!h.written && !(/[a-z]/.test(token) && /[A-Z]/.test(token) && (first === start || /\d/.test(token) || token.length >= 20))) continue;
        while (dec[end] === '=') end++;
        out.push({ start, end, address: h.address });
      }
    }
  }
  // A link value that is nothing but a padded 4- or 16-byte string.
  for (const m of dec.matchAll(/[?&;][\w.-]+=([\w+/-]{6}==|[\w+/-]{22}==)(?![\w=+/-])/g)) {
    const b = Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (b.length === 4 ? !ownIpv4([...b]) : !ownIpv6Bytes(b)) continue;
    const end = m.index + m[0].length;
    out.push({ start: end - m[1].length, end, address: b.length === 4 ? [...b].join('.') : hex16(b) });
  }
  return out;
}

/** Values that name the visitor, the session or the sign-in. Search words, page addresses and paths stay. */
const TOKEN_PARAMS = 'sid|dib|label|state|ac_meta|adplat|distribution_id|fbs|fclid|p|u|sca_esv|sei|sxsrf|ved|rdrig|client_id|chal_t|sb_query_epoch|qid|uuid|vid|atb|key|token|session|cid|ei';
const IP_PARAMS = 'ip|ipv4|ipv6|ip[_-]?addr(?:ess)?|(?:client|user|visitor|remote|real|source|src|your|my)[_-]?ip(?:[_-]?addr(?:ess)?)?|remote[_-]?addr|[cu]ip|x-forwarded-for';

/** Rules on the decoded view, in order: [category, find, replacement]. find(view) gives [{ start, end, address? }]. */
export const HIDDEN = [
  // Google's "unusual traffic" page: the q value of its /sorry/ link is an encoded copy of the visitor's address.
  ['encoded-ip', ({ dec }) => [...dec.matchAll(/\/sorry\/[^\s"'<>]*/g)].flatMap((link) => [...link[0].matchAll(/[?&;]q=([\w-]{8,}=*)(?![^&#\])])/g)]
    .map((m) => { const end = link.index + m.index + m[0].length; return { start: end - m[1].length, end }; })), '[redacted-token]'],
  ['ip-in-link', hitsOf(new RegExp(`[?&;](?:${IP_PARAMS})=(${VALUE}+)`, 'gi'), (m) => !redacted(m[1]) && !/^(?:127\.|::1$)/.test(m[1]), 1), '[redacted-ip]'],
  ['token-in-link', hitsOf(new RegExp(`[?&;](?:${TOKEN_PARAMS})=(${VALUE}{8,})`, 'g'), (m) => !redacted(m[1]) && !/^(?:https?:|\/)/.test(m[1]), 1), '[redacted-token]'],
  ['encoded-ip', ({ dec }) => writtenAddresses(dec), '[redacted-ip]'],
  ['encoded-ip', base64Addresses, '[redacted-token]'],
  ['profile-id', hitsOf(/\bp[0-9a-f]{16}\b/g), '[redacted-profile-id]'],
  ['request-id', hitsOf(/(?<![\w.])(?=\d*[a-f])(?=[a-f]*\d)[0-9a-f]{16}\b/g), '[redacted-id]'], // Cloudflare Ray IDs and the like
  ['frame-id', hitsOf(/\b[0-9A-F]{32}\b/g), '[redacted-id]'],
  ['uuid', hitsOf(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi), '[redacted-id]'],
  ['tool-call-id', hitsOf(/\btoolu_\w+/g), '[redacted-id]'],
];

/** The addresses hidden in a text, decoded. For checks only: never print them. */
export function hiddenAddresses(text) {
  const v = view(String(text));
  return [...new Set([...writtenAddresses(v.dec), ...base64Addresses(v)].map((h) => h.address))];
}

function redactHidden(text, bump) {
  let v = view(text);
  for (const [cat, find, rep] of HIDDEN) {
    const hits = find(v).sort((a, b) => a.start - b.start || b.end - a.end);
    if (!hits.length) continue;
    let out = ''; let pos = 0; let last = 0;
    for (const h of hits) {
      if (h.start < last) { if (h.end > last) { last = h.end; pos = v.at[last]; } continue; } // overlaps the one before
      out += text.slice(pos, v.at[h.start]) + rep; last = h.end; pos = v.at[last]; bump(cat);
    }
    text = out + text.slice(pos); v = view(text);
  }
  return text;
}

/** Redacts one text and adds per-category counts to `counts`. `names`: extra words (host and user names). */
export function sanitiseText(text, counts = {}, names = localNames()) {
  const bump = (cat) => { counts[cat] = (counts[cat] ?? 0) + 1; };
  let out = String(text);
  for (const [cat, re, rep] of REDACTIONS) out = out.replace(re, () => { bump(cat); return rep; });
  for (const n of names) out = out.replace(new RegExp(`\\b${esc(n)}\\b`, 'g'), () => { bump('host-or-user-name'); return '<name>'; });
  out = out.replace(IPV4, (m, ...g) => {
    if (isPublicIpv4(g.slice(0, 4)) !== false || /^(?:127|0)\./.test(m)) return m;
    bump('private-ip'); return '<private-ip>';
  });
  const marks = (s) => s.match(/<public-ip>/g)?.length ?? 0;
  const before = marks(out);
  out = redactPublicIps(out);
  for (let i = before; i < marks(out); i++) bump('public-ip');
  return redactHidden(out, bump);
}

/** What must never be left after redaction: [category, pattern]. */
export const LEAKS = [
  ['secret', /sk-ant|\bsk-[A-Za-z0-9_-]{20,}|\bbmcp_|\bblcl_|\bla_[0-9a-f]{10,}|\bBearer\s+(?!<secret>)[A-Za-z0-9]/],
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
  ['home-path', /\/Users\/|\/home\/|[A-Za-z]:\\+Users\\/],
  ['temp-path', /\/var\/folders\/|-private-var-folders-/],
  ['host-name', /\b[A-Za-z0-9-]+\.local\b/],
  ['private-ip', /(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![\d.]*\d)/],
];

/** Every leak left in one text: [{ category, match }]. `extra`: more [category, RegExp] pairs; `names` as above. */
export function findLeaks(text, { extra = [], names = localNames() } = {}) {
  const hits = [];
  for (const [category, re] of [...LEAKS, ...extra, ...names.map((n) => ['host-or-user-name', new RegExp(`\\b${esc(n)}\\b`)])]) {
    const m = re.exec(text); if (m) hits.push({ category, match: m[0] });
  }
  if (redactPublicIps(text) !== text) hits.push({ category: 'public-ip', match: '(an address)' });
  const v = view(String(text)); // the value itself is never printed
  for (const category of new Set(HIDDEN.filter(([, find]) => find(v).length).map(([c]) => c))) hits.push({ category, match: '(value not shown)' });
  return hits;
}

const jsonFiles = (dir) => readdirSync(dir, { withFileTypes: true, recursive: true })
  .filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => join(e.parentPath ?? e.path, e.name));

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dir, flag] = process.argv.slice(2);
  if (!dir) { console.error('usage: node redact.mjs <run dir> [--check]'); process.exit(2); }
  const counts = {}; const leaks = [];
  for (const f of jsonFiles(dir)) {
    let text = readFileSync(f, 'utf8');
    if (flag !== '--check') { const next = sanitiseText(text, counts); if (next !== text) writeFileSync(f, next); text = next; }
    for (const h of findLeaks(text)) leaks.push(`${relative(dir, f).split(sep).join('/')}: ${h.category} (${h.match})`);
  }
  if (flag !== '--check') console.log(`redacted: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'nothing'}`);
  if (leaks.length) { console.error(`still there:\n${leaks.join('\n')}`); process.exit(1); }
  console.log('scan: clean (no keys or tokens, emails, home or temp paths, host or user names, IP addresses, link tokens, ids)');
}
