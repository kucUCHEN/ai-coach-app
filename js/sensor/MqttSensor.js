// Wi-Fi 感測器：感測器把資料貼到雲端公布欄（MQTT），App 用加密 WebSocket 訂閱。
// 這樣 https 網址、iPhone 從主畫面打開都能用，感測器和手機也不必在同一個 Wi-Fi。
// 頻道：aicoach/配對碼/up（感測器→App）、/cmd（App→感測器）、/status（online/offline）
// 為了能離線快取、不依賴外部套件，這裡自己寫了最小的 MQTT 3.1.1 用戶端（QoS 0）。
import { SensorSource } from './SensorSource.js';

export const MQTT_URL = 'wss://broker.hivemq.com:8884/mqtt';

// ---------- 最小 MQTT over WebSocket ----------
const enc = new TextEncoder(), dec = new TextDecoder();
function str(s) { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; }
function remLen(n) { const out = []; do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; out.push(d); } while (n > 0); return out; }
function packet(type, body) { return new Uint8Array([type, ...remLen(body.length), ...body]); }

class MiniMqtt {
  constructor(url) { this.url = url; this.ws = null; this.onmessage = null; this.onclose = null; this.pid = 1; }
  connect(clientId, will) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, 'mqtt');
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      let buf = new Uint8Array(0), done = false;
      const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('timeout')); ws.close(); } }, 8000);
      ws.onopen = () => {
        const flags = 0x02 | (will ? 0x04 | 0x20 : 0);               // clean session (+ will retain)
        const body = [...str('MQTT'), 4, flags, 0, 30, ...str(clientId), ...(will ? [...str(will.topic), ...str(will.msg)] : [])];
        ws.send(packet(0x10, body));
      };
      ws.onmessage = (ev) => {
        const add = new Uint8Array(ev.data);
        const nb = new Uint8Array(buf.length + add.length); nb.set(buf); nb.set(add, buf.length); buf = nb;
        // 一次可能收到多個封包
        for (;;) {
          if (buf.length < 2) break;
          let len = 0, mult = 1, i = 1, b;
          do { if (i >= buf.length) return; b = buf[i++]; len += (b & 127) * mult; mult *= 128; } while (b & 128);
          if (buf.length < i + len) break;
          const type = buf[0] >> 4, body = buf.slice(i, i + len);
          buf = buf.slice(i + len);
          if (type === 2) {                                               // CONNACK
            clearTimeout(timer);
            if (!done) { done = true; body[1] === 0 ? resolve() : reject(new Error('refused ' + body[1])); }
          } else if (type === 3) {                                        // PUBLISH
            const tl = (body[0] << 8) | body[1];
            const topic = dec.decode(body.slice(2, 2 + tl));
            this.onmessage?.(topic, dec.decode(body.slice(2 + tl)));   // 訂閱用 QoS 0，沒有封包編號
          }
        }
      };
      ws.onerror = () => { if (!done) { done = true; clearTimeout(timer); reject(new Error('ws')); } };
      ws.onclose = () => { clearInterval(this.ping); this.onclose?.(); };
      this.ping = setInterval(() => { try { ws.readyState === 1 && ws.send(new Uint8Array([0xC0, 0])); } catch {} }, 20000);
    });
  }
  subscribe(topic) { const id = this.pid++; this.ws.send(packet(0x82, [id >> 8, id & 255, ...str(topic), 0])); }
  publish(topic, msg) { this.ws?.readyState === 1 && this.ws.send(packet(0x30, [...str(topic), ...enc.encode(msg)])); }
  close() { try { this.ws.send(new Uint8Array([0xE0, 0])); } catch {} try { this.ws.close(); } catch {} }
}

// ---------- 感測器來源 ----------
export class MqttSensor extends SensorSource {
  constructor(code) {
    super();
    this.kind = 'wifi';
    this.code = String(code || '').trim().toUpperCase();
    this.name = `Wi-Fi 感測器 ${this.code}`;
    this.client = null;
    this.deviceOnline = false;
    this.wantOpen = false;
  }
  get topic() { return `aicoach/${this.code}`; }
  async connect() {
    if (!/^[A-Z0-9]{4}$/.test(this.code)) throw new Error('code');
    this.wantOpen = true;
    try { await this._open(); }
    catch (e) {                         // 手機剛從背景回來時，第一次連線偶爾會失敗，重試一次
      this.lastError = e?.message || 'ws';
      await new Promise((r) => setTimeout(r, 800));
      await this._open();
    }
    // 等感測器回應：收到 online 狀態，或收到任何資料（例如我們送 B 查電量後它會回 B,100）都算找到。
    // 不能只看保留的 status：板子重開機時，舊連線的「offline」遺言可能晚一點才出現，蓋掉 online。
    const ok = await new Promise((r) => {
      const t = setTimeout(() => r(false), 7000);
      this._onlineWait = () => { clearTimeout(t); r(true); };
      this.send('B');
    });
    if (!ok) { this.disconnect(); throw new Error('offline'); }
    // iPhone 把 App 切到背景再回來時，連線常被系統切斷：回到前景就檢查並重連
    if (!this._vis) {
      this._vis = () => { if (document.visibilityState === 'visible' && this.wantOpen && this.client?.ws?.readyState !== 1) this._open().catch(() => {}); };
      document.addEventListener('visibilitychange', this._vis);
    }
    this._ready = true;
    this.setStatus(true);
  }
  async _open() {
    if (this.client) { const old = this.client; this.client = null; old.onclose = null; old.close(); }
    const c = new MiniMqtt(MQTT_URL);
    c.onmessage = (topic, msg) => {
      if (topic.endsWith('/status')) {
        this.deviceOnline = msg === 'online';
        if (this.deviceOnline) this._onlineWait?.();
        // 最近 12 秒內有收到資料，就不理會（可能是舊連線遲來的）offline
        if (!this.deviceOnline && Date.now() - (this.lastUp || 0) < 12000) return;
        if (this.connected !== this.deviceOnline && this.wantOpen && this._ready) this.setStatus(this.deviceOnline);
      } else if (topic.endsWith('/up')) {
        this.lastUp = Date.now();
        this.deviceOnline = true;
        this._onlineWait?.();
        if (!this.connected && this.wantOpen && this._ready) this.setStatus(true);
        msg.split('\n').forEach((line) => this.receiveLine(line));
      }
    };
    c.onclose = () => {
      if (!this.wantOpen) return;
      this.setStatus(false);
      setTimeout(() => this.wantOpen && this._open().catch(() => {}), 3000);   // 自動重連
    };
    await c.connect(`aicoach-app-${Math.random().toString(36).slice(2, 10)}`);
    c.subscribe(`${this.topic}/status`);
    c.subscribe(`${this.topic}/up`);
    this.client = c;
  }
  async send(cmd) { this.client?.publish(`${this.topic}/cmd`, cmd); }
  async disconnect() {
    this.wantOpen = false; this._ready = false;
    if (this._vis) { document.removeEventListener('visibilitychange', this._vis); this._vis = null; }
    try { this.client?.close(); } catch {}
    this.client = null;
    this.setStatus(false);
  }
}
