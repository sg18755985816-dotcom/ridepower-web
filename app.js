'use strict';
/* 骑行功率 RidePower — Web Bluetooth 连接智骑骑行台 + 心率带 */
const P = window.BLEParsers;

const SVC = {
  FTMS: 0x1826, INDOOR_BIKE_DATA: 0x2ad2, CONTROL_POINT: 0x2ad9,
  CYCLING_POWER: 0x1818, CP_MEASUREMENT: 0x2a63,
  CSC: 0x1816, CSC_MEASUREMENT: 0x2a5b,
  HEART_RATE: 0x180d, HR_MEASUREMENT: 0x2a37
};
const ALL_SERVICES = [SVC.FTMS, SVC.CYCLING_POWER, SVC.CSC, SVC.HEART_RATE];

const $ = (id) => document.getElementById(id);
const els = {
  banner: $('supportBanner'), demoBadge: $('demoBadge'),
  btnTrainer: $('btnTrainer'), btnHeartRate: $('btnHeartRate'),
  trainerStatus: $('trainerStatus'), heartRateStatus: $('heartRateStatus'),
  powerValue: $('powerValue'), powerInstant: $('powerInstant'), smoothLabel: $('smoothLabel'),
  cadence: $('cadenceValue'), speed: $('speedValue'), heartRate: $('heartRateValue'),
  resistance: $('resistanceValue'), chart: $('powerChart'),
  sessionTime: $('sessionTime'), avgPower: $('avgPower'), maxPower: $('maxPower'),
  avgHeartRate: $('avgHeartRate'), btnStartPause: $('btnStartPause'), btnFinish: $('btnFinish'),
  summary: $('sessionSummary'),
  wheel: $('wheelCircumference'), smoothing: $('smoothing'),
  keepAwake: $('keepAwake'), demoMode: $('demoMode')
};

// ---------- 状态 ----------
const state = {
  power: null, cadence: null, speed: null, heartRate: null, resistance: null,
  lastTrainerAt: 0, lastHeartRateAt: 0,
  powerSamples: [],          // {t, w} 平滑用
  history: [],               // {t, w} 最近 3 分钟曲线
  demo: false
};
const settings = {
  wheelMm: Number(localStorage.getItem('wheelMm')) || 2096,
  smoothingSec: Number(localStorage.getItem('smoothingSec')) || 3,
  keepAwake: localStorage.getItem('keepAwake') !== '0'
};
els.wheel.value = settings.wheelMm;
els.smoothing.value = String(settings.smoothingSec);
els.keepAwake.checked = settings.keepAwake;
els.smoothLabel.textContent = settings.smoothingSec + ' 秒平均';

// ---------- 支持检测 ----------
function checkSupport() {
  const problems = [];
  if (!window.isSecureContext) problems.push('当前页面不是 HTTPS（或 localhost），浏览器不会开放蓝牙。请通过 HTTPS 域名访问（例如 Cloudflare 隧道绑定的子域名）。');
  if (!navigator.bluetooth) {
    const ua = navigator.userAgent;
    if (/iPhone|iPad|iPod/.test(ua)) problems.push('iOS Safari 不支持 Web Bluetooth。iPhone 请用 Bluefy 浏览器打开本页再连接设备。');
    else problems.push('当前浏览器不支持 Web Bluetooth。请用 Windows / Android 上的 Chrome 打开本页。');
  }
  if (problems.length) {
    els.banner.hidden = false;
    els.banner.textContent = '⚠️ ' + problems.join(' ');
    els.btnTrainer.disabled = true;
    els.btnHeartRate.disabled = true;
  }
}
checkSupport();

// ---------- Wake Lock ----------
let wakeLock = null;
async function updateWakeLock() {
  try {
    if (settings.keepAwake && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
    } else if (wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch (e) { /* 不支持时忽略 */ }
}
document.addEventListener('visibilitychange', updateWakeLock);

// ---------- 数据更新 ----------
const revCalc = P.createRevolutionCalculator();

function onPower(watts) {
  const now = Date.now();
  state.power = watts;
  state.lastTrainerAt = now;
  state.powerSamples.push({ t: now, w: watts });
  state.history.push({ t: now, w: watts });
  prune(now);
  session.sample();
  render();
}
function onTrainerFields(f) {
  const now = Date.now();
  state.lastTrainerAt = now;
  if (f.cadenceRpm != null) state.cadence = f.cadenceRpm;
  if (f.speedKmh != null) state.speed = f.speedKmh;
  if (f.resistanceLevel != null) state.resistance = f.resistanceLevel;
  if (f.heartRateBpm != null && !devices.heartRate.connected) {
    state.heartRate = f.heartRateBpm;
    state.lastHeartRateAt = now;
  }
  if (f.powerWatts != null) onPower(f.powerWatts); else render();
}
function onHeartRate(bpm) {
  state.heartRate = bpm;
  state.lastHeartRateAt = Date.now();
  session.sample();
  render();
}
function prune(now) {
  const cutoff = now - 180000;
  while (state.history.length && state.history[0].t < cutoff) state.history.shift();
  const sCutoff = now - Math.max(settings.smoothingSec, 10) * 1000;
  while (state.powerSamples.length && state.powerSamples[0].t < sCutoff) state.powerSamples.shift();
}
function smoothedPower() {
  if (state.power == null) return null;
  const cutoff = Date.now() - settings.smoothingSec * 1000;
  const recent = state.powerSamples.filter(s => s.t >= cutoff);
  if (!recent.length) return state.power;
  return recent.reduce((a, s) => a + s.w, 0) / recent.length;
}

// ---------- 蓝牙设备 ----------
const devices = {
  trainer: { device: null, connected: false, wantConnected: false, reconnectTimer: null, label: '骑行台', btn: els.btnTrainer, statusEl: els.trainerStatus },
  heartRate: { device: null, connected: false, wantConnected: false, reconnectTimer: null, label: '心率带', btn: els.btnHeartRate, statusEl: els.heartRateStatus }
};

function setStatus(role, text, cls) {
  const d = devices[role];
  d.statusEl.textContent = text;
  d.btn.classList.toggle('connected', cls === 'connected');
  d.btn.classList.toggle('connecting', cls === 'connecting');
}

async function connectRole(role) {
  const d = devices[role];
  if (d.connected && d.device) { // 已连接则点击断开
    d.wantConnected = false;
    clearTimeout(d.reconnectTimer);
    try { d.device.gatt.disconnect(); } catch (e) {}
    return;
  }
  if (!navigator.bluetooth) return;
  const filters = role === 'trainer'
    ? [{ services: [SVC.FTMS] }, { services: [SVC.CYCLING_POWER] }, { services: [SVC.CSC] }]
    : [{ services: [SVC.HEART_RATE] }];
  let device;
  try {
    device = await navigator.bluetooth.requestDevice({ filters, optionalServices: ALL_SERVICES });
  } catch (e) {
    if (e && e.name !== 'NotFoundError') setStatus(role, '选择失败：' + e.message, '');
    return;
  }
  d.device = device;
  d.wantConnected = true;
  device.addEventListener('gattserverdisconnected', () => onDisconnected(role));
  await gattConnect(role);
}

async function gattConnect(role) {
  const d = devices[role];
  if (!d.device || !d.wantConnected) return;
  setStatus(role, '连接中… ' + (d.device.name || ''), 'connecting');
  try {
    const server = await d.device.gatt.connect();
    await subscribeAll(role, server);
    d.connected = true;
    setStatus(role, '已连接 · ' + (d.device.name || d.label) + '（点按断开）', 'connected');
    updateWakeLock();
  } catch (e) {
    d.connected = false;
    setStatus(role, '连接失败，自动重试中…', 'connecting');
    scheduleReconnect(role);
  }
}

function onDisconnected(role) {
  const d = devices[role];
  d.connected = false;
  if (role === 'trainer') { revCalc.reset(); }
  if (d.wantConnected) {
    setStatus(role, '已断开，自动重连中…', 'connecting');
    scheduleReconnect(role);
  } else {
    setStatus(role, '未连接', '');
  }
}

function scheduleReconnect(role) {
  const d = devices[role];
  clearTimeout(d.reconnectTimer);
  d.reconnectTimer = setTimeout(() => gattConnect(role), 2000);
}

async function subscribeCharacteristic(service, uuid, handler) {
  try {
    const ch = await service.getCharacteristic(uuid);
    await ch.startNotifications();
    ch.addEventListener('characteristicvaluechanged', (ev) => handler(ev.target.value));
    return ch;
  } catch (e) { return null; }
}

async function subscribeAll(role, server) {
  let subscribed = 0;
  // FTMS
  try {
    const svc = await server.getPrimaryService(SVC.FTMS);
    if (await subscribeCharacteristic(svc, SVC.INDOOR_BIKE_DATA, (v) => {
      const f = P.parseIndoorBikeData(v);
      if (f) onTrainerFields(f);
    })) subscribed++;
    // Control Point: 订阅 indication + Request Control(0x00)，失败不阻塞
    try {
      const cp = await svc.getCharacteristic(SVC.CONTROL_POINT);
      await cp.startNotifications();
      const payload = new Uint8Array([0x00]);
      if (cp.writeValueWithResponse) await cp.writeValueWithResponse(payload);
      else await cp.writeValue(payload);
    } catch (e) { /* 忽略 */ }
  } catch (e) { /* 无 FTMS */ }
  // Cycling Power
  try {
    const svc = await server.getPrimaryService(SVC.CYCLING_POWER);
    if (await subscribeCharacteristic(svc, SVC.CP_MEASUREMENT, (v) => {
      const f = P.parseCyclingPower(v);
      if (!f) return;
      if (f.cumulativeCrankRevolutions != null) {
        const rpm = revCalc.cadenceRpm(f.cumulativeCrankRevolutions, f.lastCrankEventTime);
        if (rpm != null) state.cadence = rpm;
      }
      onPower(f.powerWatts);
    })) subscribed++;
  } catch (e) { /* 无 CPS */ }
  // CSC
  try {
    const svc = await server.getPrimaryService(SVC.CSC);
    if (await subscribeCharacteristic(svc, SVC.CSC_MEASUREMENT, (v) => {
      const f = P.parseCSC(v);
      if (!f) return;
      const fields = {};
      if (f.cumulativeCrankRevolutions != null) {
        const rpm = revCalc.cadenceRpm(f.cumulativeCrankRevolutions, f.lastCrankEventTime);
        if (rpm != null) fields.cadenceRpm = rpm;
      }
      if (f.cumulativeWheelRevolutions != null) {
        const kmh = revCalc.speedKmh(f.cumulativeWheelRevolutions, f.lastWheelEventTime, settings.wheelMm);
        if (kmh != null) fields.speedKmh = kmh;
      }
      onTrainerFields(fields);
    })) subscribed++;
  } catch (e) { /* 无 CSC */ }
  // Heart Rate
  try {
    const svc = await server.getPrimaryService(SVC.HEART_RATE);
    if (await subscribeCharacteristic(svc, SVC.HR_MEASUREMENT, (v) => {
      const bpm = P.parseHeartRate(v);
      if (bpm != null) onHeartRate(bpm);
    })) subscribed++;
  } catch (e) { /* 无 HR */ }
  if (!subscribed) throw new Error('未找到可订阅的数据特征');
}

els.btnTrainer.addEventListener('click', () => connectRole('trainer'));
els.btnHeartRate.addEventListener('click', () => connectRole('heartRate'));

// ---------- 骑行记录 ----------
const session = {
  running: false, paused: false, startedAt: 0, accumulatedMs: 0,
  powerSum: 0, powerCount: 0, maxPower: null, hrSum: 0, hrCount: 0, lastSampleAt: 0,
  elapsedMs() {
    return this.accumulatedMs + (this.running && !this.paused ? Date.now() - this.startedAt : 0);
  },
  sample() {
    if (!this.running || this.paused) return;
    const now = Date.now();
    if (now - this.lastSampleAt < 900) return; // 约 1Hz 采样
    this.lastSampleAt = now;
    if (state.power != null) {
      this.powerSum += state.power;
      this.powerCount++;
      this.maxPower = this.maxPower == null ? state.power : Math.max(this.maxPower, state.power);
    }
    if (state.heartRate != null) { this.hrSum += state.heartRate; this.hrCount++; }
  },
  start() {
    this.running = true; this.paused = false; this.startedAt = Date.now();
    this.accumulatedMs = 0; this.powerSum = 0; this.powerCount = 0;
    this.maxPower = null; this.hrSum = 0; this.hrCount = 0; this.lastSampleAt = 0;
    els.summary.hidden = true;
    updateWakeLock();
  },
  togglePause() {
    if (this.paused) { this.paused = false; this.startedAt = Date.now(); }
    else { this.paused = true; this.accumulatedMs += Date.now() - this.startedAt; }
  },
  finish() {
    const ms = this.elapsedMs();
    this.running = false; this.paused = false;
    const avgP = this.powerCount ? Math.round(this.powerSum / this.powerCount) : null;
    const avgHr = this.hrCount ? Math.round(this.hrSum / this.hrCount) : null;
    els.summary.hidden = false;
    els.summary.innerHTML =
      '<strong>本次骑行小结</strong><br>' +
      '时长 ' + fmtTime(ms) +
      ' · 平均功率 ' + (avgP == null ? '--' : avgP + ' W') +
      ' · 最大功率 ' + (this.maxPower == null ? '--' : this.maxPower + ' W') +
      ' · 平均心率 ' + (avgHr == null ? '--' : avgHr + ' bpm');
  }
};
els.btnStartPause.addEventListener('click', () => {
  if (!session.running) session.start();
  else session.togglePause();
  renderSessionButtons();
});
els.btnFinish.addEventListener('click', () => {
  session.finish();
  renderSessionButtons();
});
function renderSessionButtons() {
  els.btnStartPause.textContent = !session.running ? '开始记录' : (session.paused ? '继续' : '暂停');
  els.btnFinish.disabled = !session.running;
}

// ---------- 演示模式 ----------
let demoTimer = null, demoT = 0;
function setDemo(on) {
  state.demo = on;
  els.demoBadge.hidden = !on;
  clearInterval(demoTimer);
  if (on) {
    demoTimer = setInterval(() => {
      demoT += 1;
      const w = Math.round(180 + 70 * Math.sin(demoT / 9) + 25 * Math.sin(demoT / 2.7) + (Math.random() * 16 - 8));
      onTrainerFields({
        powerWatts: Math.max(0, w),
        cadenceRpm: 86 + Math.round(6 * Math.sin(demoT / 11)),
        speedKmh: 29 + 4 * Math.sin(demoT / 9),
        resistanceLevel: 8
      });
      onHeartRate(138 + Math.round(12 * Math.sin(demoT / 15)));
    }, 1000);
  } else {
    state.power = state.cadence = state.speed = state.heartRate = state.resistance = null;
    state.history = []; state.powerSamples = [];
    render();
  }
}
els.demoMode.addEventListener('change', () => setDemo(els.demoMode.checked));

// ---------- 设置 ----------
els.wheel.addEventListener('change', () => {
  settings.wheelMm = Math.min(3000, Math.max(1000, Number(els.wheel.value) || 2096));
  els.wheel.value = settings.wheelMm;
  localStorage.setItem('wheelMm', settings.wheelMm);
});
els.smoothing.addEventListener('change', () => {
  settings.smoothingSec = Number(els.smoothing.value) || 3;
  localStorage.setItem('smoothingSec', settings.smoothingSec);
  els.smoothLabel.textContent = settings.smoothingSec + ' 秒平均';
  render();
});
els.keepAwake.addEventListener('change', () => {
  settings.keepAwake = els.keepAwake.checked;
  localStorage.setItem('keepAwake', settings.keepAwake ? '1' : '0');
  updateWakeLock();
});

// ---------- 渲染 ----------
function fmt(v, digits) {
  return v == null || !isFinite(v) ? '--' : v.toFixed(digits);
}
function fmtTime(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = String(m).padStart(2, '0'), ss = String(sec).padStart(2, '0');
  return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
}
function render() {
  els.powerValue.textContent = fmt(smoothedPower(), 0);
  els.powerInstant.textContent = fmt(state.power, 0);
  els.cadence.textContent = fmt(state.cadence, 0);
  els.speed.textContent = fmt(state.speed, 1);
  els.heartRate.textContent = fmt(state.heartRate, 0);
  els.resistance.textContent = fmt(state.resistance, 0);
  drawChart();
}
function renderSession() {
  els.sessionTime.textContent = fmtTime(session.elapsedMs());
  els.avgPower.textContent = session.powerCount ? Math.round(session.powerSum / session.powerCount) + ' W' : '-- W';
  els.maxPower.textContent = session.maxPower == null ? '-- W' : session.maxPower + ' W';
  els.avgHeartRate.textContent = session.hrCount ? Math.round(session.hrSum / session.hrCount) + ' bpm' : '-- bpm';
}
function drawChart() {
  const canvas = els.chart;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr; canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const now = Date.now();
  const pts = state.history.filter(p => p.t >= now - 180000);
  // 网格线 100/200/300W
  const maxW = Math.max(300, ...pts.map(p => p.w)) * 1.1;
  ctx.strokeStyle = '#2a3644'; ctx.fillStyle = '#8fa3b5'; ctx.font = '12px sans-serif';
  for (const gw of [100, 200, 300]) {
    if (gw > maxW) continue;
    const y = h - (gw / maxW) * (h - 18) - 4;
    ctx.beginPath(); ctx.moveTo(34, y); ctx.lineTo(w, y); ctx.stroke();
    ctx.fillText(gw + '', 4, y + 4);
  }
  if (pts.length < 2) {
    ctx.fillStyle = '#8fa3b5'; ctx.font = '15px sans-serif';
    ctx.fillText('连接骑行台后显示功率曲线', 40, h / 2);
    return;
  }
  ctx.strokeStyle = '#ffd60a'; ctx.lineWidth = 2.5; ctx.beginPath();
  pts.forEach((p, i) => {
    const x = 34 + ((p.t - (now - 180000)) / 180000) * (w - 40);
    const y = h - (p.w / maxW) * (h - 18) - 4;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

// 数据过期清理 + 计时刷新
setInterval(() => {
  const now = Date.now();
  if (!state.demo) {
    if (state.lastTrainerAt && now - state.lastTrainerAt > 4000) {
      state.power = state.cadence = state.speed = state.resistance = null;
      state.powerSamples = [];
    }
    if (state.lastHeartRateAt && now - state.lastHeartRateAt > 6000 && devices.heartRate.connected) {
      state.heartRate = null;
    }
  }
  prune(now);
  render();
  renderSession();
}, 1000);

window.addEventListener('resize', drawChart);
render();
renderSession();
renderSessionButtons();
updateWakeLock();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
