'use strict';
const assert = require('assert');
const P = require('../parsers.js');
let passed = 0;
function check(name, fn) { fn(); passed++; console.log('ok -', name); }
const u16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const i16 = (v) => u16(v & 0xffff);

// FTMS: speed 32.50, cadence 90, distance 12345, resistance 8, power 250, hr 145
// flags bits: 1? no avg speed; bit2 cadence, bit4 distance, bit5 resistance, bit6 power, bit9 hr
check('FTMS basic', () => {
  const flags = (1 << 2) | (1 << 4) | (1 << 5) | (1 << 6) | (1 << 9);
  const bytes = [...u16(flags), ...u16(3250), ...u16(180), 0x39, 0x30, 0x00, ...i16(80), ...i16(250), 145];
  const f = P.parseIndoorBikeData(bytes);
  assert.strictEqual(f.speedKmh, 32.5);
  assert.strictEqual(f.cadenceRpm, 90);
  assert.strictEqual(f.totalDistanceMeters, 12345);
  assert.strictEqual(f.resistanceLevel, 8);
  assert.strictEqual(f.powerWatts, 250);
  assert.strictEqual(f.heartRateBpm, 145);
});

// FTMS full fields incl avg speed/cadence/power, energy, MET, elapsed/remaining, negative power
check('FTMS full', () => {
  const flags = 0x1ffe; // bits1..12 set, bit0=0 speed present
  const bytes = [
    ...u16(flags),
    ...u16(3000),          // speed 30
    ...u16(2800),          // avg speed 28
    ...u16(170),           // cadence 85
    ...u16(160),           // avg cadence 80
    0x40, 0x1f, 0x00,      // distance 8000
    ...i16(55),            // resistance 5.5 -> 6
    ...i16(-20),           // power -20
    ...i16(200),           // avg power
    ...u16(320), ...u16(640), 11, // energy
    150,                   // hr
    85,                    // MET 8.5
    ...u16(1800),          // elapsed
    ...u16(600)            // remaining
  ];
  const f = P.parseIndoorBikeData(bytes);
  assert.strictEqual(f.speedKmh, 30);
  assert.strictEqual(f.averageSpeedKmh, 28);
  assert.strictEqual(f.cadenceRpm, 85);
  assert.strictEqual(f.averageCadenceRpm, 80);
  assert.strictEqual(f.totalDistanceMeters, 8000);
  assert.strictEqual(f.resistanceLevel, 6);
  assert.strictEqual(f.powerWatts, -20);
  assert.strictEqual(f.averagePowerWatts, 200);
  assert.strictEqual(f.totalEnergyKcal, 320);
  assert.strictEqual(f.energyPerHourKcal, 640);
  assert.strictEqual(f.energyPerMinuteKcal, 11);
  assert.strictEqual(f.heartRateBpm, 150);
  assert.strictEqual(f.metabolicEquivalent, 8.5);
  assert.strictEqual(f.elapsedTimeSeconds, 1800);
  assert.strictEqual(f.remainingTimeSeconds, 600);
});

// FTMS bit0=1 means NO instantaneous speed
check('FTMS no speed flag', () => {
  const flags = (1 << 0) | (1 << 6);
  const f = P.parseIndoorBikeData([...u16(flags), ...i16(180)]);
  assert.strictEqual(f.speedKmh, undefined);
  assert.strictEqual(f.powerWatts, 180);
});

// Cycling Power with crank data
check('CPS crank', () => {
  const flags = 1 << 5;
  const f = P.parseCyclingPower([...u16(flags), ...i16(310), ...u16(1000), ...u16(2048)]);
  assert.strictEqual(f.powerWatts, 310);
  assert.strictEqual(f.cumulativeCrankRevolutions, 1000);
  assert.strictEqual(f.lastCrankEventTime, 2048);
});

// CPS with pedal balance + torque + wheel before crank (offset skipping)
check('CPS offsets', () => {
  const flags = (1 << 0) | (1 << 2) | (1 << 4) | (1 << 5);
  const bytes = [...u16(flags), ...i16(200), 50, ...u16(1234), 1, 0, 0, 0, ...u16(512), ...u16(77), ...u16(1024)];
  const f = P.parseCyclingPower(bytes);
  assert.strictEqual(f.powerWatts, 200);
  assert.strictEqual(f.cumulativeCrankRevolutions, 77);
  assert.strictEqual(f.lastCrankEventTime, 1024);
});

// CSC wheel + crank
check('CSC', () => {
  const bytes = [0x03, 0xe8, 0x03, 0x00, 0x00, ...u16(1024), ...u16(500), ...u16(2048)];
  const f = P.parseCSC(bytes);
  assert.strictEqual(f.cumulativeWheelRevolutions, 1000);
  assert.strictEqual(f.lastWheelEventTime, 1024);
  assert.strictEqual(f.cumulativeCrankRevolutions, 500);
  assert.strictEqual(f.lastCrankEventTime, 2048);
});

// Heart rate u8 and u16
check('HR u8/u16', () => {
  assert.strictEqual(P.parseHeartRate([0x00, 142]), 142);
  assert.strictEqual(P.parseHeartRate([0x01, 0x2c, 0x01]), 300);
  assert.strictEqual(P.parseHeartRate([0x06, 130]), 130); // sensor contact bits set
});

// Revolution calculator cadence: 90rpm = 1.5 rev/s; over 2s rev +3, time +2048
check('cadence calc + wraparound', () => {
  const c = P.createRevolutionCalculator();
  assert.strictEqual(c.cadenceRpm(100, 0), null);
  assert.strictEqual(c.cadenceRpm(103, 2048), 90);
  const c2 = P.createRevolutionCalculator();
  c2.cadenceRpm(65535, 65000);
  // rev wraps +2, time wraps: (1000-65000)&0xffff=1536 => 1.5s => 80rpm
  assert.strictEqual(c2.cadenceRpm(1, 1000), 80);
});

// Speed: wheel 2096mm, 10 rev in 2s => 10.48 m/s = 37.728 km/h
check('speed calc', () => {
  const c = P.createRevolutionCalculator();
  assert.strictEqual(c.speedKmh(0, 0, 2096), null);
  const v = c.speedKmh(10, 2048, 2096);
  assert.ok(Math.abs(v - 37.728) < 1e-9, 'got ' + v);
  assert.strictEqual(c.speedKmh(10, 3072, 2096), 0); // stopped
});

// Truncated packets should not throw
check('truncated safe', () => {
  assert.strictEqual(P.parseIndoorBikeData([0x01]), null);
  assert.strictEqual(P.parseCyclingPower([0x00, 0x00]), null);
  assert.strictEqual(P.parseHeartRate([0x01, 0x05]), null);
  const f = P.parseIndoorBikeData([...u16(1 << 6), 0x10]); // power truncated
  assert.strictEqual(f.powerWatts, undefined);
});

console.log(`\nAll ${passed} parser tests passed.`);
