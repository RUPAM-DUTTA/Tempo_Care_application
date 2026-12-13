// End-to-end check like the app: no device code, only the device ID.
// Reads the status (Online/Offline), then sends a ping and waits for the device's answer.
const mqtt = require('mqtt'); const { webcrypto: crypto } = require('crypto');
const id = process.argv[2]; const enc = new TextEncoder(), dec = new TextDecoder();
let key;
const k = async () => key ||= await crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode('tempocare-v1:' + id)), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
const open = async (b) => dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) }, await k(), b.subarray(12)));
const seal = async (t) => { const iv = crypto.getRandomValues(new Uint8Array(12)); return Buffer.concat([iv, new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await k(), enc.encode(t)))]); };
for (const url of ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt']) {
  const c = mqtt.connect(url, { connectTimeout: 12000, reconnectPeriod: 0 }); const r = { status: null, live: 0, pong: null, bad: 0 }; let t0;
  c.on('connect', () => {
    c.subscribe([`tempocare/v1/${id}/s`, `tempocare/v1/${id}/d`], async () => {
      t0 = Date.now(); c.publish(`tempocare/v1/${id}/c`, await seal(JSON.stringify({ cmd: 'ping', t: t0 })));
    });
  });
  const log = [];
  c.on('message', async (t, p, pkt) => {
    let m; try { m = JSON.parse(await open(p)); } catch (e) { r.bad++; if (log.length < 8) log.push(`${t.slice(-1)} ${p.length}B${pkt.retain ? ' R' : ''} unreadable`); return; }
    if (log.length < 8) log.push(`${t.slice(-1)} ${p.length}B${pkt.retain ? ' R' : ''} ${m.type} ${m.type === 'status' ? JSON.stringify(m).slice(0, 120) : ''}`);
    if (m.type === 'status') r.status = m.online === false ? 'OFFLINE' : 'ONLINE';
    else if (m.type === 'pong' && !r.pong) r.pong = (Date.now() - t0) + ' ms';
    else if (m.type === 'live') r.live++;
  });
  setTimeout(() => { console.log(`${url}: status=${r.status} | live msgs read=${r.live} | ping answered=${r.pong} | unreadable=${r.bad}\n   ` + log.join('\n   ')); c.end(true); }, 20000);
}
