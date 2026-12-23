// redact.mjs: addresses hidden inside links and tokens, and the other values that name a visitor or a session.
// Every address here is a documentation address (192.0.2.0/24, 2001:db8::/32), put together at run time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitiseText, findLeaks, hiddenAddresses } from '../redact.mjs';

const V4 = [192, 0, 2, 17].join('.');
const V6 = ['2001', 'db8', '', '17'].join(':');
const V4_BYTES = Buffer.from([192, 0, 2, 17]);
const V6_BYTES = Buffer.from('20010db8000000000000000000000017', 'hex');
const pct = (s, times = 1) => { let out = [...s].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()}`).join(''); while (--times) out = out.replaceAll('%', '%25'); return out; };
/** The shape of Google's token: the address as field 2, then a time and more bytes. */
const field = (bytes) => Buffer.concat([Buffer.from([0x12, bytes.length]), bytes, Buffer.from([0x18, 0xb9, 0xe2, 0x9c, 0xc9, 0x06, 0x22, 0x03, 1, 2, 3])]);
const gone = (text, ...values) => {
  const out = sanitiseText(text, {}, []);
  for (const v of values) assert.ok(!out.includes(v), 'the value is gone');
  assert.deepEqual(hiddenAddresses(out), []);
  assert.deepEqual(findLeaks(out, { names: [] }), []);
  assert.equal(sanitiseText(out, {}, []), out, 'a second pass changes nothing');
  return out;
};

test('percent-encoded addresses go, however often they were encoded', () => {
  for (const ip of [V4, V6]) {
    for (const times of [1, 2, 3]) {
      const link = `https://example.com/x?next=${pct(ip, times)}&page=2`;
      assert.ok(findLeaks(link, { names: [] }).length, 'the scan sees it');
      assert.equal(gone(link), 'https://example.com/x?next=[redacted-ip]&page=2');
    }
  }
  gone(`https://example.com/?next=${V4.replaceAll('.', '%2E')}`, '192%2E');
  gone(`https://example.com/?next=a%3D${V6.replaceAll(':', '%3A')}`, '2001%3A');
  gone(`https://example.com/?next=a%3D${V6}`, V6);
  gone(`https://example.com/?next=%20${V4}`, V4);
});

test('base64 and base64url addresses go at any position in a token, as text and as bytes', () => {
  for (const kind of ['base64', 'base64url']) {
    for (let before = 0; before < 7; before++) {
      const lead = Buffer.alloc(before, 0xfb);
      for (const [name, bytes] of [['v4 text', Buffer.from(`;${V4};`)], ['v6 text', Buffer.from(`;${V6};`)], ['v4 field', field(V4_BYTES)], ['v6 field', field(V6_BYTES)]]) {
        const token = Buffer.concat([lead, bytes]).toString(kind);
        for (const text of [`https://example.com/r?data=${token}&page=2`, `https://example.com/r?data=${encodeURIComponent(token)}`, `see ${token} here`]) {
          assert.ok(findLeaks(text, { names: [] }).length, `${name}, ${before} bytes in: the scan sees it`);
          gone(text, token);
        }
      }
    }
  }
  assert.equal(gone(`https://example.com/r?data=${V4_BYTES.toString('base64')}`), 'https://example.com/r?data=[redacted-token]');
  assert.equal(gone(`https://example.com/r?data=${V6_BYTES.toString('base64')}`), 'https://example.com/r?data=[redacted-token]');
});

test('the token in a block page\'s link goes outright, plain or nested, and the rest of the link stays', () => {
  for (const token of [field(V4_BYTES).toString('base64url'), field(V6_BYTES).toString('base64url'), 'NotAnAddressButStillTheirToken']) {
    const link = `https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dspeed%2Bof%2Blight&q=${token}`;
    assert.equal(gone(link), link.replace(token, '[redacted-token]'));
    gone(`https://example.com/?to=${encodeURIComponent(link)}`, token);
  }
  assert.equal(gone(`https://example.com/?client_ip=c0000211&page=2`), 'https://example.com/?client_ip=[redacted-ip]&page=2');
  gone(`https://example.com/?to=%2Fx%3Fuser_ip%3D3221225985`, '3221225985');
});

test('session values and ids go; search words, versions, times, hashes and loopback stay', () => {
  const hex = '0123456789abcdef';
  const out = gone(`https://example.com/s?q=tungsten&sei=AbCdEfGh1234&sid%3DAbCdEfGh1234 Ray ID ${hex} p${hex} ${hex.toUpperCase().repeat(2)} `
    + `01234567-89ab-cdef-0123-456789abcdef toolu_01AbCdEf`, 'AbCdEfGh1234', hex, 'toolu_', '89ab');
  assert.match(out, /q=tungsten&sei=\[redacted-token\]&sid%3D\[redacted-token\] Ray ID \[redacted-id\] \[redacted-profile-id\]/);
  for (const kept of ['Chrome/156.0.8078.48', 'at 03:44:43', 'T03%3A44%3A43', 'http://127.0.0.1:9222/', 'http%3A%2F%2F127.0.0.1%3A9222', '0.1234567890123456',
    'commit 9fceb02d0ae598e95dc970b74767f19372d61af8', 'https://en.wikipedia.org/wiki/Tungsten?action=history', 'InternationalConferenceOnMachineLearning2017']) {
    assert.equal(sanitiseText(kept, {}, []), kept);
  }
});

test('a JSON record stays valid JSON after redaction', () => {
  const token = field(V4_BYTES).toString('base64url');
  const run = { text: `line\n${token}\n${pct(V4)}\ttoolu_01AbC "sei"`, link: `a\\n${token}`, cost: 0.1234567890123456, ms: 1234567890123456 };
  const back = JSON.parse(gone(JSON.stringify(run), token));
  assert.deepEqual([back.cost, back.ms], [run.cost, run.ms]);
  assert.ok(back.text.startsWith('line\n[redacted-token]\n[redacted-ip]\t[redacted-id]'));
});
