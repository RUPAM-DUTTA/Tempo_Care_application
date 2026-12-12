// Reliability check: 3 rounds against each relay (app side wss, device side mqtts).
const mqtt = require('mqtt');
const urls = ['wss://broker.emqx.io:8084/mqtt', 'mqtts://broker.emqx.io:8883', 'wss://broker.hivemq.com:8884/mqtt', 'mqtts://broker.hivemq.com:8883'];
function once(url) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const c = mqtt.connect(url, { connectTimeout: 10000, reconnectPeriod: 0 });
    const end = (m) => { try { c.end(true); } catch (e) {} resolve(m); };
    c.on('connect', () => end(`ok ${Date.now() - t0}ms`));
    c.on('error', (e) => end('ERR ' + e.message.slice(0, 30)));
    setTimeout(() => end('timeout'), 12000);
  });
}
(async () => {
  for (const url of urls) {
    const r = [];
    for (let i = 0; i < 3; i++) { r.push(await once(url)); await new Promise(s => setTimeout(s, 2000)); }
    console.log(url.padEnd(40), r.join(' | '));
  }
})();
