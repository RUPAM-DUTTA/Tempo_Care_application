// Diagnostic: can the relays be reached, and is the device publishing on them?
// Messages are encrypted, so this only counts them; it cannot read them.
const mqtt = require('mqtt');
const id = process.argv[2];
const routes = [
  ['main   (app side, wss 8084)', 'wss://broker.emqx.io:8084/mqtt'],
  ['main   (device side, mqtts 8883)', 'mqtts://broker.emqx.io:8883'],
  ['backup (app side, wss 8884)', 'wss://broker.hivemq.com:8884/mqtt'],
  ['backup (device side, mqtts 8883)', 'mqtts://broker.hivemq.com:8883'],
];
function check([name, url]) {
  return new Promise((resolve) => {
    const t0 = Date.now(); const seen = { s: [], d: 0 };
    const c = mqtt.connect(url, { clientId: 'check-' + Math.random().toString(16).slice(2, 8), connectTimeout: 12000, reconnectPeriod: 0 });
    const done = (msg) => { try { c.end(true); } catch (e) {} resolve(`${name.padEnd(34)} ${msg}`); };
    c.on('connect', () => {
      const ms = Date.now() - t0;
      c.subscribe([`tempocare/v1/${id}/s`, `tempocare/v1/${id}/d`]);
      c.on('message', (t, p, pkt) => { if (t.endsWith('/s')) seen.s.push(`${p.length}B${pkt.retain ? ' retained' : ''}`); else seen.d++; });
      setTimeout(() => done(`CONNECTED in ${ms} ms | status msgs: ${seen.s.join(', ') || 'none'} | live msgs in 20 s: ${seen.d}`), 20000);
    });
    c.on('error', (e) => done('ERROR ' + e.message));
    setTimeout(() => done('TIMEOUT (no connection in 25 s)'), 25000);
  });
}
(async () => {
  for (const line of await Promise.all(routes.map(check))) console.log(line);
  // status message sizes: ~60 B = "offline" (last will), larger = "online" status with Wi-Fi details
})();
