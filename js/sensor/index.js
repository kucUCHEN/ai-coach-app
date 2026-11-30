// 感測器來源切換：畫面只認得 getSensor() 回傳的這一個物件（SensorHub），
// 它會把事件從「目前使用的來源」轉送出去，所以換來源時畫面不用重新綁定。
//   mock：模擬感測器（展示用）
//   wifi：Wi-Fi 感測器（MQTT，輸入配對碼）
//   之後：ble（藍牙，ESP32-C3）
import { SensorSource } from './SensorSource.js';
import { MockSensor } from './MockSensor.js';
import { MqttSensor } from './MqttSensor.js';
import { getItem, setItem } from '../store.js';
export { EXERCISES, byId } from './exercises.js';

class SensorHub extends SensorSource {
  constructor() {
    super();
    this.src = null;
    this.offs = [];
    this.use(getItem('sensor.kind', 'mock') === 'wifi' && getItem('sensor.code', '') ? 'wifi' : 'mock');
  }
  // 換來源（會先斷開舊的）
  use(kind, opts = {}) {
    if (this.src) { this.offs.forEach((f) => f()); this.offs = []; try { this.src.disconnect(); } catch {} }
    const code = opts.code ?? getItem('sensor.code', '');
    this.src = kind === 'wifi' ? new MqttSensor(code) : new MockSensor();
    setItem('sensor.kind', kind);
    if (kind === 'wifi') setItem('sensor.code', String(code).toUpperCase());
    for (const evt of ['count', 'battery', 'status', 'form']) this.offs.push(this.src.on(evt, (d) => this.emit(evt, d)));
    this.emit('status', { connected: false, name: this.name, kind: this.kind });
    return this;
  }
  get kind() { return this.src?.kind || 'mock'; }
  set kind(_) {}
  get name() { return this.src?.name || ''; }
  set name(_) {}
  get connected() { return !!this.src?.connected; }
  set connected(_) {}
  get battery() { return this.src?.battery ?? null; }
  get code() { return this.src?.code || getItem('sensor.code', ''); }
  connect() { return this.src.connect(); }
  disconnect() { return this.src.disconnect(); }
  send(cmd) { return this.src.send(cmd); }
}

let hub = null;
export function getSensor() {
  if (!hub) hub = new SensorHub();
  return hub;
}
