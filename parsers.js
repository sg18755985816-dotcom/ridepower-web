// 标准 BLE 健身协议解析（纯逻辑，浏览器与 Node 测试共用）
// FTMS Indoor Bike Data 0x2AD2 / Cycling Power 0x2A63 / CSC 0x2A5B / Heart Rate 0x2A37
(function (global) {
  'use strict';

  function toDataView(input) {
    if (input instanceof DataView) return input;
    if (input instanceof ArrayBuffer) return new DataView(input);
    if (ArrayBuffer.isView(input)) return new DataView(input.buffer, input.byteOffset, input.byteLength);
    if (Array.isArray(input)) return new DataView(new Uint8Array(input).buffer);
    throw new TypeError('unsupported input');
  }

  // FTMS: flags uint16 LE。bit0=0 才有 Instantaneous Speed（More Data 反逻辑）
  function parseIndoorBikeData(input) {
    const dv = toDataView(input);
    if (dv.byteLength < 2) return null;
    const flags = dv.getUint16(0, true);
    let o = 2;
    const out = {};
    const need = (n) => o + n <= dv.byteLength;
    if ((flags & (1 << 0)) === 0) { if (!need(2)) return out; out.speedKmh = dv.getUint16(o, true) / 100; o += 2; }
    if (flags & (1 << 1)) { if (!need(2)) return out; out.averageSpeedKmh = dv.getUint16(o, true) / 100; o += 2; }
    if (flags & (1 << 2)) { if (!need(2)) return out; out.cadenceRpm = dv.getUint16(o, true) / 2; o += 2; }
    if (flags & (1 << 3)) { if (!need(2)) return out; out.averageCadenceRpm = dv.getUint16(o, true) / 2; o += 2; }
    if (flags & (1 << 4)) { if (!need(3)) return out; out.totalDistanceMeters = dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getUint8(o + 2) << 16); o += 3; }
    if (flags & (1 << 5)) { if (!need(2)) return out; out.resistanceLevel = Math.round(dv.getInt16(o, true) / 10); o += 2; }
    if (flags & (1 << 6)) { if (!need(2)) return out; out.powerWatts = dv.getInt16(o, true); o += 2; }
    if (flags & (1 << 7)) { if (!need(2)) return out; out.averagePowerWatts = dv.getInt16(o, true); o += 2; }
    if (flags & (1 << 8)) {
      if (!need(5)) return out;
      out.totalEnergyKcal = dv.getUint16(o, true);
      out.energyPerHourKcal = dv.getUint16(o + 2, true);
      out.energyPerMinuteKcal = dv.getUint8(o + 4);
      o += 5;
    }
    if (flags & (1 << 9)) { if (!need(1)) return out; out.heartRateBpm = dv.getUint8(o); o += 1; }
    if (flags & (1 << 10)) { if (!need(1)) return out; out.metabolicEquivalent = dv.getUint8(o) / 10; o += 1; }
    if (flags & (1 << 11)) { if (!need(2)) return out; out.elapsedTimeSeconds = dv.getUint16(o, true); o += 2; }
    if (flags & (1 << 12)) { if (!need(2)) return out; out.remainingTimeSeconds = dv.getUint16(o, true); o += 2; }
    return out;
  }

  // Cycling Power: flags uint16 + instantaneous power int16
  // bit0 pedal balance u8, bit2 accumulated torque u16, bit4 wheel rev u32+u16, bit5 crank rev u16+u16
  function parseCyclingPower(input) {
    const dv = toDataView(input);
    if (dv.byteLength < 4) return null;
    const flags = dv.getUint16(0, true);
    let o = 2;
    const out = { powerWatts: dv.getInt16(o, true) };
    o += 2;
    if (flags & (1 << 0)) o += 1;
    if (flags & (1 << 2)) o += 2;
    if (flags & (1 << 4)) o += 6;
    if (flags & (1 << 5)) {
      if (o + 4 <= dv.byteLength) {
        out.cumulativeCrankRevolutions = dv.getUint16(o, true);
        out.lastCrankEventTime = dv.getUint16(o + 2, true);
      }
    }
    return out;
  }

  // CSC: flags u8, bit0 wheel u32+u16, bit1 crank u16+u16
  function parseCSC(input) {
    const dv = toDataView(input);
    if (dv.byteLength < 1) return null;
    const flags = dv.getUint8(0);
    let o = 1;
    const out = {};
    if (flags & (1 << 0)) {
      if (o + 6 <= dv.byteLength) {
        out.cumulativeWheelRevolutions = dv.getUint32(o, true);
        out.lastWheelEventTime = dv.getUint16(o + 4, true);
      }
      o += 6;
    }
    if (flags & (1 << 1)) {
      if (o + 4 <= dv.byteLength) {
        out.cumulativeCrankRevolutions = dv.getUint16(o, true);
        out.lastCrankEventTime = dv.getUint16(o + 2, true);
      }
    }
    return out;
  }

  // Heart Rate: flags u8 bit0 决定 u8/u16
  function parseHeartRate(input) {
    const dv = toDataView(input);
    if (dv.byteLength < 2) return null;
    const flags = dv.getUint8(0);
    if (flags & (1 << 0)) {
      if (dv.byteLength < 3) return null;
      return dv.getUint16(1, true);
    }
    return dv.getUint8(1);
  }

  // 累计转数 + 事件时间(1/1024s) 差分，处理回绕
  function createRevolutionCalculator() {
    let lastCrank = null, lastWheel = null;
    return {
      cadenceRpm(rev, time) {
        const prev = lastCrank;
        lastCrank = { rev, time };
        if (!prev) return null;
        const revDelta = (rev - prev.rev) & 0xffff;
        const timeDelta = ((time - prev.time) & 0xffff) / 1024;
        if (timeDelta <= 0) return null;
        if (revDelta === 0) return 0;
        return revDelta / timeDelta * 60;
      },
      speedKmh(rev, time, wheelCircumferenceMm) {
        const prev = lastWheel;
        lastWheel = { rev, time };
        if (!prev) return null;
        const revDelta = (rev - prev.rev) >>> 0;
        const timeDelta = ((time - prev.time) & 0xffff) / 1024;
        if (timeDelta <= 0) return null;
        if (revDelta === 0) return 0;
        return revDelta * (wheelCircumferenceMm / 1000) / timeDelta * 3.6;
      },
      reset() { lastCrank = null; lastWheel = null; }
    };
  }

  const api = { parseIndoorBikeData, parseCyclingPower, parseCSC, parseHeartRate, createRevolutionCalculator };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.BLEParsers = api;
})(typeof window !== 'undefined' ? window : globalThis);
