// Fingerprint / Face ID login (WebAuthn, the phone's own screen lock sensor).
//
// Turning it on (after a normal password login, or from Settings) creates a key for TEMPO Care
// in the phone's secure hardware. The login details are then stored on this phone, encrypted:
//   * "prf" mode  - the encryption key itself comes from the fingerprint key (WebAuthn PRF), so the
//                   details can only be decrypted after a successful fingerprint scan;
//   * "local" mode - for phones without PRF: a non-exportable key kept in this browser's storage,
//                   and the details are only used after a successful fingerprint scan.
// The fingerprint never leaves the phone; the app only learns that the scan succeeded.
const bioLogin = {
    STORE: 'tempo.bio',
    ASKED: 'tempo.bio.asked',
    session: null,          // {phone, password, role, name} of the current login (memory only)
    available: false,

    async init() {
        try {
            this.available = !!(window.PublicKeyCredential && window.isSecureContext &&
                await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
        } catch (_) { this.available = false; }
        this.render();
    },
    saved() { try { return JSON.parse(localStorage.getItem(this.STORE) || 'null'); } catch (_) { return null; } },
    enabled() { return this.available && !!this.saved(); },

    // --- small helpers ---
    b64(buf) { return btoa(String.fromCharCode(...new Uint8Array(buf))); },
    unb64(s) { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); },
    rand(n) { return crypto.getRandomValues(new Uint8Array(n)); },
    async aesFromPrf(secret) {
        const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
        return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('tempo-care-bio'), info: new Uint8Array() },
            base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    },
    idb(mode, key) {   // keeps the non-exportable "local" key
        return new Promise((resolve, reject) => {
            const open = indexedDB.open('tempo-bio', 1);
            open.onupgradeneeded = () => open.result.createObjectStore('k');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const tx = open.result.transaction('k', mode === 'get' ? 'readonly' : 'readwrite');
                const store = tx.objectStore('k');
                const req = mode === 'get' ? store.get('aes') : mode === 'put' ? store.put(key, 'aes') : store.delete('aes');
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            };
        });
    },
    async scan(credId, salt) {
        const assertion = await navigator.credentials.get({ publicKey: {
            challenge: this.rand(32), rpId: location.hostname, timeout: 60000, userVerification: 'required',
            allowCredentials: [{ type: 'public-key', id: this.unb64(credId) }],
            extensions: salt ? { prf: { eval: { first: this.unb64(salt) } } } : {}
        } });
        const prf = assertion.getClientExtensionResults().prf;
        return prf && prf.results && prf.results.first ? new Uint8Array(prf.results.first) : null;
    },

    // --- turn on: register the fingerprint and store the encrypted login ---
    async enable() {
        const s = this.session;
        if (!s || !s.password) throw new Error('Log in with your password first, then turn on fingerprint login.');
        const salt = this.rand(32);
        const cred = await navigator.credentials.create({ publicKey: {
            challenge: this.rand(32),
            rp: { name: 'TEMPO Care', id: location.hostname },
            user: { id: this.rand(16), name: s.phone, displayName: s.name || s.phone },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
            authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
            timeout: 60000, attestation: 'none',
            extensions: { prf: { eval: { first: salt } } }
        } });
        const credId = this.b64(cred.rawId);
        const ext = cred.getClientExtensionResults().prf || {};
        let key, mode = 'local';
        if (ext.enabled || (ext.results && ext.results.first)) {
            const secret = ext.results && ext.results.first ? new Uint8Array(ext.results.first) : await this.scan(credId, this.b64(salt));
            if (secret) { key = await this.aesFromPrf(secret); mode = 'prf'; }
        }
        if (!key) {
            key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
            await this.idb('put', key);
        }
        const iv = this.rand(12);
        const data = new TextEncoder().encode(JSON.stringify({ phone: s.phone, password: s.password, role: s.role }));
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
        localStorage.setItem(this.STORE, JSON.stringify({ credId, salt: this.b64(salt), iv: this.b64(iv), ct: this.b64(ct), mode,
            name: s.name || s.phone, role: s.role }));
        localStorage.setItem(this.ASKED, '1');
        this.render();
    },

    disable() {
        localStorage.removeItem(this.STORE);
        this.idb('delete').catch(() => {});
        this.render();
    },

    // --- login with fingerprint ---
    async unlock() {
        const st = this.saved();
        if (!st) throw new Error('Fingerprint login is off.');
        const secret = await this.scan(st.credId, st.mode === 'prf' ? st.salt : null);
        let key;
        if (st.mode === 'prf') {
            if (!secret) throw new Error('This phone could not unlock the saved login. Log in with your password.');
            key = await this.aesFromPrf(secret);
        } else {
            key = await this.idb('get');
            if (!key) throw new Error('The saved login is missing. Log in with your password.');
        }
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: this.unb64(st.iv) }, key, this.unb64(st.ct));
        return JSON.parse(new TextDecoder().decode(plain));
    },

    async loginWithFingerprint() {
        const btn = document.getElementById('btnBioLogin');
        let creds;
        try {
            creds = await this.unlock();
        } catch (e) {
            if (e && e.name === 'NotAllowedError') return;   // cancelled or not recognised: stay on this screen
            return alert(e.message || 'Fingerprint login failed.');
        }
        if (btn) btn.disabled = true;
        try {
            const ok = await appAuth.login(creds);
            if (ok === false) {     // password changed since fingerprint was set up
                this.disable();
                alert('Fingerprint login was turned off because the saved password no longer works. Log in with your password and turn it on again in Settings.');
            }
        } finally { if (btn) btn.disabled = false; }
    },

    // Called after every successful password login
    async afterLogin(creds, name) {
        this.session = { ...creds, name };
        this.render();
        if (!this.available || this.saved() || localStorage.getItem(this.ASKED)) return;
        localStorage.setItem(this.ASKED, '1');
        if (confirm('Use your fingerprint to log in next time?')) {
            try { await this.enable(); alert('Fingerprint login is on. You can turn it off in Settings.'); }
            catch (e) { if (!e || e.name !== 'NotAllowedError') alert('Fingerprint login could not be turned on: ' + (e.message || e)); }
        }
    },

    render() {
        const st = this.saved();
        const on = this.available && !!st;
        const btn = document.getElementById('btnBioLogin');
        if (btn) {
            btn.hidden = !on;
            const who = document.getElementById('bioLoginName');
            if (who && st) who.textContent = st.name;
        }
        const row = document.getElementById('bioSettingRow');
        if (row) row.hidden = !this.available;
        const sw = document.getElementById('bioToggle');
        if (sw) sw.checked = on;
    },

    async toggle(input) {
        if (input.checked) {
            try { await this.enable(); }
            catch (e) {
                input.checked = false;
                if (!e || e.name !== 'NotAllowedError') alert(e.message || 'Fingerprint login could not be turned on.');
            }
        } else {
            this.disable();
        }
    }
};
bioLogin.init();
