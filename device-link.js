// =====================================================================================
//  TEMPO Care — device link
//
//  Talks to the ESP32-P4 device over three transports. All three carry the same JSON
//  messages, so the dashboard does not care which one delivered a result.
//
//   Remote (Internet)  MQTT over secure WebSockets to the broker the device also uses.
//                      Phone and device can be on completely different networks
//                      (mobile data vs. home Wi-Fi). Persistent connection, no polling:
//                      results arrive ~100–400 ms after the device produces them.
//                      Payloads are AES-256-GCM encrypted end-to-end (key from the
//                      pairing code), so the broker only sees ciphertext.
//   Bluetooth          Web Bluetooth GATT (Chrome / Edge / Android; HTTPS or localhost).
//                      Also used to PAIR (read the pairing code) and to set the device's Wi-Fi.
//   Local Wi-Fi        WebSocket ws://<device-ip>:81 on the same network.
//
//  Remote + Bluetooth can run at the same time; duplicates are dropped by sequence number.
// =====================================================================================
(function () {
    'use strict';

    const BLE_SERVICE_UUID = '4fafc201-1fb5-459e-8fcc-c5c9c331914b';
    const BLE_CHAR_UUID    = 'beb5483e-36e1-4688-b7f5-ea07361b26a8';
    const DEFAULTS = {
        broker: 'wss://broker.emqx.io:8084/mqtt',   // must be the same broker as CONFIG_LIVE_MQTT_URI
        // Second route through another relay (HiveMQ), used at the same time, so the link keeps working
        // when one relay or one port is unreachable. Must match CONFIG_LIVE_MQTT_URI2.
        broker2: 'wss://broker.hivemq.com:8884/mqtt',
        prefix: 'tempocare/v1',
        user: '', pass: '',
        code: '',                                    // "TCxxxxxxxxxxxx-SECRET"
        autoRemote: true,
        lastIp: ''
    };
    const STORE_KEY = 'tempocare.deviceLink';
    const PING_EVERY_MS = 5000;
    const STALE_AFTER_MS = 15000;                   // device sends at least every 5 s

    // ------------------------------------------------------------------ settings
    function loadSettings() {
        try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); }
        catch (e) { return Object.assign({}, DEFAULTS); }
    }
    function saveSettings() {
        try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (e) { /* private mode */ }
    }
    let settings = loadSettings();

    function parseCode(code) {
        // "TCxxxxxxxxxxxx" (the device ID is enough) or the old "TCxxxxxxxxxxxx-SECRET"
        const m = /^\s*(TC[0-9A-F]{12})(?:-([2-9A-HJ-NP-Z]{6,32}))?\s*$/i.exec(code || '');
        return m ? { id: m[1].toUpperCase(), secret: m[2] ? m[2].toUpperCase() : null } : null;
    }

    // ------------------------------------------------------------------ crypto (matches live_crypto.c)
    const enc = new TextEncoder(), dec = new TextDecoder();
    const keyCache = new Map();
    async function getKey(secret) {
        if (keyCache.has(secret)) return keyCache.get(secret);
        if (!window.crypto || !crypto.subtle) throw new Error('WebCrypto unavailable — open the app over HTTPS or localhost');
        const raw = await crypto.subtle.digest('SHA-256', enc.encode('tempocare-v1:' + secret));
        const k = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
        keyCache.set(secret, k);
        return k;
    }
    // The relay key comes from the device ID (firmware: ll_crypto_derive_key(s_id)). Devices on
    // older firmware still use the secret from the full code, so that is tried second.
    function relayKeys(ids) { return ids.secret ? [ids.id, ids.secret] : [ids.id]; }
    async function openAny(ids, bytes, prefer) {
        const keys = relayKeys(ids);
        if (prefer && keys.includes(prefer)) keys.sort((a, b) => (b === prefer) - (a === prefer));
        for (const k of keys) { try { return { text: await open(k, bytes), key: k }; } catch (e) {} }
        throw new Error('decrypt');
    }
    async function seal(secret, text) {
        const key = await getKey(secret);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(text)));
        const out = new Uint8Array(12 + ct.length);
        out.set(iv, 0); out.set(ct, 12);
        return out;
    }
    async function open(secret, bytes) {
        const key = await getKey(secret);
        const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        if (b.length < 28) throw new Error('short');
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) }, key, b.subarray(12));
        return dec.decode(pt);
    }

    // ------------------------------------------------------------------ shared state / events
    const state = {
        remote: 'off', ble: 'off', local: 'off',    // off | connecting | on | error
        deviceOnline: null,                          // from retained status (remote)
        status: null,                                // last status message
        lastMsgAt: 0,                                // performance.now() of the last live/status message
        rtt: { remote: null, ble: null, local: null },
        lastSeqs: [],
        scan: null
    };
    const listeners = {};
    function on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); }
    function emit(ev, data, extra) { (listeners[ev] || []).forEach(fn => { try { fn(data, extra); } catch (e) { console.error(e); } }); }

    function setState(transport, value) {
        if (state[transport] === value) return;
        state[transport] = value;
        emit('state', Object.assign({}, state));
    }

    function handleMessage(msg, via, raw) {
        if (!msg || typeof msg !== 'object') return;
        // ESP32-S3 Arduino sketch: plain {"activity","confidence","rd_d","rd_s",...} without a type
        if (!msg.type && (msg.activity !== undefined || msg.rd_d !== undefined || msg.audio !== undefined)) msg.type = 'live';
        switch (msg.type) {
        case 'live':
            if (typeof msg.seq === 'number') {         // drop the copy that arrives over the 2nd transport
                const key = msg.seq + ':' + (msg.ts || 0);
                if (state.lastSeqs.includes(key)) return;
                state.lastSeqs.push(key);
                if (state.lastSeqs.length > 40) state.lastSeqs.shift();
            }
            state.lastMsgAt = performance.now();
            emit('live', Object.assign({ via }, msg), raw);
            break;
        case 'status':
            if (msg.online === false) { state.deviceOnline = false; emit('state', Object.assign({}, state)); break; }
            state.deviceOnline = true;
            state.status = msg;
            state.lastMsgAt = performance.now();
            if (msg.ip) { settings.lastIp = msg.ip; saveSettings(); }
            emit('status', Object.assign({ via }, msg));
            emit('state', Object.assign({}, state));
            break;
        case 'pong':
            if (typeof msg.t === 'number') {
                state.rtt[via] = Math.max(0, Math.round(Date.now() - msg.t));
                emit('rtt', { via, ms: state.rtt[via] });
            }
            break;
        case 'pair':
            if (msg.code && parseCode(msg.code)) {
                const changed = settings.code !== msg.code;
                settings.code = msg.code;
                saveSettings();
                emit('paired', msg);
                if (changed || state.remote === 'off') remote.connect();
            }
            break;
        case 'scan':
            state.scan = msg.aps || [];
            emit('scan', state.scan);
            break;
        case 'ack': case 'err':
            emit('ack', Object.assign({ via }, msg));
            break;
        default:
            break;
        }
    }

    function parseLine(line, via) {
        line = (line || '').trim();
        if (!line) return;
        try { handleMessage(JSON.parse(line), via, line); }
        catch (e) { console.warn('[device-link] bad message via', via, line.slice(0, 80)); }
    }

    // Splits a stream into complete JSON objects. Works for the P4 firmware (one object per line)
    // and for the ESP32-S3 sketch (objects back to back, no separator). Returns the unfinished rest.
    function drainObjects(buf, via) {
        let depth = 0, inStr = false, esc = false, start = -1;
        for (let i = 0; i < buf.length; i++) {
            const ch = buf[i];
            if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
            if (ch === '"') { if (depth > 0) inStr = true; continue; }
            if (ch === '{') { if (depth === 0) start = i; depth++; }
            else if (ch === '}' && depth > 0) {
                depth--;
                if (depth === 0) { parseLine(buf.slice(start, i + 1), via); buf = buf.slice(i + 1); i = -1; start = -1; }
            }
        }
        if (depth === 0) return '';                      // only whitespace / separators left
        return buf.slice(start).length > 8192 ? '' : buf.slice(start);
    }

    // ================================================================== Remote (MQTT over WSS)
    // Two routes at once: the main broker and a backup on port 443. The device publishes on both, so
    // whichever one both networks allow carries the data (duplicates are dropped by sequence number).
    const remote = {
        links: [], ids: null,
        get client() { return this.best(); },
        topics(id) {
            const p = settings.prefix.replace(/\/+$/, '');
            return { d: `${p}/${id}/d`, s: `${p}/${id}/s`, c: `${p}/${id}/c` };
        },
        urls() { return [settings.broker, settings.broker2].filter((u, i, a) => u && a.indexOf(u) === i); },
        // the link to send commands on: one where the device is online, else any connected one
        best() {
            const up = this.links.filter(l => l.c.connected);
            return (up.find(l => l.online === true) || up[0] || {}).c || null;
        },
        refresh() {
            const up = this.links.some(l => l.c.connected && l.subscribed);
            const trying = this.links.length > 0;
            setState('remote', up ? 'on' : trying ? 'connecting' : 'off');
            const subscribed = this.links.filter(l => l.subscribed);
            const known = subscribed.filter(l => l.online !== null);
            let online = state.deviceOnline;
            if (known.some(l => l.online)) online = true;
            else if (known.length && known.length === subscribed.length) online = false;   // every route says offline
            else if (!subscribed.length) online = null;
            if (state.deviceOnline !== online) { state.deviceOnline = online; emit('state', Object.assign({}, state)); }
        },
        connect() {
            const ids = parseCode(settings.code);
            if (!ids) { this.disconnect(); emit('need-pairing'); return false; }
            if (typeof mqtt === 'undefined') { console.error('mqtt.js not loaded'); setState('remote', 'error'); return false; }
            this.disconnect();
            this.ids = ids;
            this.key = null;
            rememberDevice(ids.id);
            const t = this.topics(ids.id);
            setState('remote', 'connecting');
            for (const url of this.urls()) {
                const opts = {
                    clientId: 'tcapp-' + Math.random().toString(16).slice(2, 10),
                    clean: true, keepalive: 30, reconnectPeriod: 3000, connectTimeout: 10000,
                    protocolVersion: 4
                };
                if (settings.user && url === settings.broker) { opts.username = settings.user; opts.password = settings.pass; }
                let c;
                try { c = mqtt.connect(url, opts); } catch (e) { console.warn('[remote]', url, e && e.message); continue; }
                const link = { url, c, online: null, subscribed: false };
                this.links.push(link);
                c.on('connect', () => {
                    if (!this.links.includes(link)) return;
                    c.subscribe([t.d, t.s], { qos: 0 }, (err) => {
                        if (err) { console.warn('[remote] subscribe', url, err); return; }
                        link.subscribed = true;
                        this.refresh();
                        this.sendOn(c, { cmd: 'status' });     // ask for the current state at once
                        this.sendOn(c, { cmd: 'ping', t: Date.now() });
                    });
                });
                const down = () => { if (this.links.includes(link)) { link.subscribed = false; link.online = null; this.refresh(); } };
                c.on('reconnect', down);
                c.on('offline', down);
                c.on('close', down);
                c.on('error', (e) => console.warn('[remote]', url, e && e.message));
                c.on('message', async (topic, payload) => {
                    if (!this.links.includes(link)) return;
                    let text;
                    try { const r = await openAny(ids, payload, this.key); text = r.text; this.key = r.key; }
                    catch (e) {
                        console.warn('[remote] message could not be decrypted — wrong pairing code?');
                        emit('decrypt-error', topic);
                        return;
                    }
                    let msg = null;
                    try { msg = JSON.parse(text); } catch (e) {}
                    if (msg && msg.type === 'status') {
                        link.online = msg.online !== false;
                        // "offline" on one route while the other route still reaches the device: ignore it
                        if (msg.online === false && this.links.some(l => l !== link && l.online)) { this.refresh(); return; }
                    }
                    parseLine(text, 'remote');
                    this.refresh();
                });
            }
            return true;
        },
        disconnect() {
            const links = this.links;
            this.links = [];
            for (const l of links) { try { l.c.end(true); } catch (e) {} }
            setState('remote', 'off');
        },
        async sendOn(c, obj) {
            if (!c || !c.connected || !this.ids) return false;
            obj = Object.assign({ ts: Date.now() }, obj);
            const payload = await seal(this.key || this.ids.id, JSON.stringify(obj));
            c.publish(this.topics(this.ids.id).c, payload, { qos: 0 });
            return true;
        },
        send(obj) { return this.sendOn(this.best(), obj); },
        ping() { return this.send({ cmd: 'ping', t: Date.now() }); }
    };

    // ================================================================== device finder (like a CCTV app)
    // Listens to the status of every TEMPO Care device on the relays and keeps a list with
    // Online / Offline. A status only counts when it decrypts with the key of the device's own ID,
    // so other traffic on the public relay is ignored.
    const MY_KEY = 'tempocare.myDevices';
    function myDevices() { try { return JSON.parse(localStorage.getItem(MY_KEY) || '[]'); } catch (e) { return []; } }
    function rememberDevice(id) {
        const l = myDevices().filter(x => x !== id); l.unshift(id);
        try { localStorage.setItem(MY_KEY, JSON.stringify(l.slice(0, 10))); } catch (e) {}
    }
    const finder = {
        clients: [], devices: {}, running: false,
        start() {
            if (this.running || typeof mqtt === 'undefined') return;
            this.running = true;
            for (const id of myDevices()) if (!this.devices[id]) this.devices[id] = { id, online: null, mine: true };
            const p = settings.prefix.replace(/\/+$/, '');
            for (const url of remote.urls()) {
                let c;
                try {
                    c = mqtt.connect(url, { clientId: 'tcfind-' + Math.random().toString(16).slice(2, 10),
                        clean: true, keepalive: 30, reconnectPeriod: 4000, connectTimeout: 10000, protocolVersion: 4 });
                } catch (e) { continue; }
                this.clients.push(c);
                c.on('connect', () => c.subscribe(`${p}/+/s`, { qos: 0 }));
                c.on('message', async (topic, payload) => {
                    const id = (topic.split('/').slice(-2, -1)[0] || '').toUpperCase();
                    if (!/^TC[0-9A-F]{12}$/.test(id)) return;
                    const cur = parseCode(settings.code);
                    const ids = { id, secret: cur && cur.id === id ? cur.secret : null };
                    let msg;
                    try { msg = JSON.parse((await openAny(ids, payload)).text); } catch (e) { return; }
                    if (!msg || msg.type !== 'status') return;
                    const d = this.devices[id] || (this.devices[id] = { id });
                    const on = msg.online !== false;
                    // one relay may still hold an old "offline" while the other has the device online
                    if (!on && d.online && d.via && d.via !== url && Date.now() - d.at < 30000) return;
                    Object.assign(d, { online: on, ssid: msg.ssid || d.ssid || '', at: Date.now(), via: url });
                    emit('devices', this.list());
                });
            }
            emit('devices', this.list());
        },
        stop() { for (const c of this.clients) { try { c.end(true); } catch (e) {} } this.clients = []; this.running = false; },
        list() {
            const mine = myDevices();
            const cur = parseCode(settings.code);
            // hide entries that never answered (e.g. an old ID), unless it is the one in use
            return Object.values(this.devices).filter(d => d.online !== null && d.online !== undefined || (cur && cur.id === d.id && state.deviceOnline)).sort((a, b) =>
                (mine.indexOf(a.id) < 0) - (mine.indexOf(b.id) < 0) || (b.online === true) - (a.online === true) || a.id.localeCompare(b.id));
        }
    };
    // a device that stopped sending live data for a while counts as offline
    setInterval(() => {
        const cur = parseCode(settings.code);
        if (cur && finder.devices[cur.id] && state.deviceOnline === true) {
            finder.devices[cur.id].online = true; finder.devices[cur.id].at = Date.now();
        }
        emit('devices', finder.list());
    }, 5000);

    // ================================================================== Bluetooth (Web Bluetooth)
    const ble = {
        device: null, chr: null, rx: '', queue: Promise.resolve(),
        supported() { return !!(navigator.bluetooth && navigator.bluetooth.requestDevice); },
        async connect() {
            if (!this.supported()) throw new Error('This browser has no Web Bluetooth. Use Chrome or Edge on Windows, macOS, Android or ChromeOS (not iPhone/Safari/Firefox).');
            if (navigator.bluetooth.getAvailability && !(await navigator.bluetooth.getAvailability())) {
                const e = new Error('Bluetooth is off or not available on this computer. Turn Bluetooth on in the system settings and try again.');
                e.name = 'NotFoundError';
                throw e;
            }
            setState('ble', 'connecting');
            try {
                const dev = await navigator.bluetooth.requestDevice({
                    filters: [{ services: [BLE_SERVICE_UUID] }, { namePrefix: 'ESP32-TempoCare' }, { namePrefix: 'ESP32' }],
                    optionalServices: [BLE_SERVICE_UUID]
                });
                this.device = dev;
                dev.addEventListener('gattserverdisconnected', () => {
                    this.chr = null;
                    setState('ble', 'off');
                    emit('ble-disconnected');
                });
                const server = await dev.gatt.connect();
                const svc = await server.getPrimaryService(BLE_SERVICE_UUID);
                this.chr = await svc.getCharacteristic(BLE_CHAR_UUID);
                this.rx = '';
                this.chr.addEventListener('characteristicvaluechanged', (e) => {
                    this.rx = drainObjects(this.rx + dec.decode(e.target.value), 'ble');
                });
                await this.chr.startNotifications();
                setState('ble', 'on');
                // ESP32-P4 firmware answers these; the ESP32-S3 sketch has no write support and ignores them
                const pr = this.chr.properties;
                if (!pr || pr.write || pr.writeWithoutResponse) {
                    await this.send({ cmd: 'pair' });     // returns the pairing code (inside the pairing window)
                    await this.send({ cmd: 'status' });
                    this.ping();
                }
                return dev.name || 'device';
            } catch (e) {
                setState('ble', this.chr ? 'on' : 'off');
                throw e;
            }
        },
        disconnect() {
            try { if (this.device && this.device.gatt.connected) this.device.gatt.disconnect(); } catch (e) {}
            this.chr = null;
            setState('ble', 'off');
        },
        // Writes are serialised and split into 20-byte pieces (works with the minimum ATT MTU).
        send(obj) {
            if (!this.chr) return Promise.resolve(false);
            const pr = this.chr.properties;
            if (pr && !pr.write && !pr.writeWithoutResponse) return Promise.resolve(false);   // ESP32-S3 sketch: notify only
            const ids = parseCode(settings.code);
            if (ids && ids.secret && ['wifi', 'wifi_forget', 'reboot', 'scan', 'pair'].includes(obj.cmd)) obj = Object.assign({ key: ids.secret }, obj);
            const bytes = enc.encode(JSON.stringify(obj) + '\n');
            this.queue = this.queue.then(async () => {
                for (let off = 0; off < bytes.length; off += 20) {
                    const part = bytes.slice(off, off + 20);
                    if (this.chr.writeValueWithResponse) await this.chr.writeValueWithResponse(part);
                    else await this.chr.writeValue(part);
                }
                return true;
            }).catch(e => { console.warn('[ble] write failed', e); return false; });
            return this.queue;
        },
        ping() { return this.send({ cmd: 'ping', t: Date.now() }); }
    };

    // ================================================================== Local Wi-Fi (WebSocket)
    const local = {
        ws: null, ip: '', retry: null, wanted: false,
        connect(ip) {
            ip = (ip || '').trim().replace(/^wss?:\/\//, '').replace(/\/.*$/, '');
            if (!ip) throw new Error('Enter the device IP address');
            if (location.protocol === 'https:' && !/^(localhost|127\.)/.test(ip)) {
                emit('warn', 'This page is served over HTTPS, so the browser blocks the plain local connection (ws://). ' +
                             'Enter the device code instead — it works on the same Wi-Fi too — or open the app from http:// or a file.');
            }
            this.disconnect();
            this.wanted = true;
            this.ip = ip;
            settings.lastIp = ip; saveSettings();
            const host = ip.includes(':') ? ip : `${ip}:${(state.status && state.status.ws_port) || 81}`;
            setState('local', 'connecting');
            let ws;
            try { ws = new WebSocket(`ws://${host}/`); }
            catch (e) { setState('local', 'error'); throw e; }
            this.ws = ws;
            this.rx = '';
            ws.onopen = () => { state.localFailures = 0; setState('local', 'on'); this.send({ cmd: 'status' }); this.ping(); };
            ws.onmessage = (e) => { this.rx = drainObjects((this.rx || '') + String(e.data), 'local'); };
            ws.onerror = () => { state.localFailures = (state.localFailures || 0) + 1; setState('local', 'error'); };
            ws.onclose = () => {
                if (this.ws !== ws) return;
                this.ws = null;
                setState('local', this.wanted ? 'connecting' : 'off');
                if (this.wanted) this.retry = setTimeout(() => { try { this.connect(this.ip); } catch (e) {} }, 3000);
            };
        },
        disconnect() {
            this.wanted = false;
            clearTimeout(this.retry);
            if (this.ws) { const w = this.ws; this.ws = null; try { w.close(); } catch (e) {} }
            setState('local', 'off');
        },
        send(obj) {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
            const ids = parseCode(settings.code);
            if (ids && ids.secret && ['wifi', 'wifi_forget', 'reboot', 'scan', 'pair'].includes(obj.cmd)) obj = Object.assign({ key: ids.secret }, obj);
            this.ws.send(JSON.stringify(obj));
            return true;
        },
        ping() { return this.send({ cmd: 'ping', t: Date.now() }); }
    };

    // ================================================================== commands (best transport first)
    async function command(obj) {
        if (state.ble === 'on' && await ble.send(obj)) return 'ble';
        if (state.local === 'on' && local.send(obj)) return 'local';
        if (state.remote === 'on' && await remote.send(obj)) return 'remote';
        throw new Error('Not connected to the device');
    }

    setInterval(() => {
        if (state.remote === 'on') remote.ping();
        if (state.ble === 'on') ble.ping();
        if (state.local === 'on') local.ping();
        emit('tick', { ageMs: state.lastMsgAt ? performance.now() - state.lastMsgAt : null });
    }, PING_EVERY_MS);

    document.addEventListener('visibilitychange', () => {   // phones suspend sockets in the background
        if (document.visibilityState === 'visible' && settings.code && state.remote !== 'on' && settings.autoRemote) remote.connect();
    });

    window.deviceLink = {
        on, state, STALE_AFTER_MS,
        get settings() { return Object.assign({}, settings); },
        updateSettings(patch) {
            const reconnect = ['broker', 'broker2', 'prefix', 'user', 'pass', 'code'].some(k => k in patch && patch[k] !== settings[k]);
            settings = Object.assign(settings, patch);
            saveSettings();
            if (reconnect && settings.code) remote.connect();
        },
        parseCode,
        startFinder: () => finder.start(),
        devices: () => finder.list(),
        connectDevice(id) { this.updateSettings({ code: id, autoRemote: true }); return remote.connect(); },
        connectRemote: () => remote.connect(),
        disconnectRemote: () => remote.disconnect(),
        connectBLE: () => ble.connect(),
        disconnectBLE: () => ble.disconnect(),
        bleSupported: () => ble.supported(),
        connectLocal: (ip) => local.connect(ip),
        disconnectLocal: () => local.disconnect(),
        disconnectAll() { remote.disconnect(); ble.disconnect(); local.disconnect(); },
        anyConnected: () => state.remote === 'on' || state.ble === 'on' || state.local === 'on',
        command,
        scanWifi: () => command({ cmd: 'scan' }),
        setWifi: (ssid, pass) => command({ cmd: 'wifi', ssid, pass }),
        forgetWifi: () => command({ cmd: 'wifi_forget' }),
        reboot: () => command({ cmd: 'reboot' }),
        _crypto: { seal, open }          // used by the self-test page
    };
})();
