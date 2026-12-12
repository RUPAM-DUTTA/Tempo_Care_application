// Finds public MQTT relays that work over secure WebSockets on port 443 and keep retained messages.
const mqtt = require('mqtt');
const urls = [
  'wss://broker.emqx.io:443/mqtt', 'wss://broker.hivemq.com:443/mqtt', 'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:443', 'wss://test.mosquitto.org:8081', 'wss://mqtt.eclipseprojects.io:443/mqtt',
  'wss://mqtt.eclipseprojects.io/mqtt', 'wss://public.mqtthq.com:443/mqtt', 'wss://broker.mqttdashboard.com:443/mqtt',
  'wss://mqtt-dashboard.com:8884/mqtt', 'wss://public-mqtt-broker.bevywise.com:443/mqtt', 'wss://mqtt.flespi.io:443',
  'wss://broker.emqx.io:8084/mqtt'
];
const topic = 'tempocare/v1/relaytest/' + Math.random().toString(16).slice(2, 8);
function test(url) {
  return new Promise((resolve) => {
    const t0 = Date.now(); let out = 'TIMEOUT';
    const end = (m) => { out = m; try { a.end(true); } catch (e) {} try { b && b.end(true); } catch (e) {} resolve(url.padEnd(52) + ' ' + m); };
    let b;
    const a = mqtt.connect(url, { connectTimeout: 10000, reconnectPeriod: 0 });
    a.on('error', (e) => end('ERROR ' + e.message));
    a.on('connect', () => {
      const ms = Date.now() - t0;
      a.publish(topic, 'hello', { qos: 1, retain: true }, () => {
        b = mqtt.connect(url, { connectTimeout: 10000, reconnectPeriod: 0 });
        b.on('connect', () => b.subscribe(topic));
        b.on('message', (t, p, pk) => { a.publish(topic, '', { retain: true }); end(`OK ${ms} ms, retained=${pk.retain}`); });
        b.on('error', (e) => end('ERROR(2) ' + e.message));
      });
    });
    setTimeout(() => end('TIMEOUT'), 20000);
  });
}
Promise.all(urls.map(test)).then(r => r.forEach(l => console.log(l)));
