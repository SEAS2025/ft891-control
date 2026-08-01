#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { SerialPort } = require('serialport');

const CONFIG_PATH = path.join(__dirname, 'config.json');

const MODES = {
  lsb: '1',
  usb: '2',
  cw: '3',
  fm: '4',
  am: '5',
  'rtty-lsb': '6',
  'rtty-r': '6',
  'cw-l': '7',
  'cw-r': '7',
  'data-lsb': '8',
  'data': '8',
  'rtty-usb': '9',
  'data-fm': 'A',
  'fm-n': 'B',
  'data-usb': 'C',
  'pktusb': 'C',
  'ft8': 'C',
  'am-n': 'D',
};

const MODE_NAMES = {
  '1': 'LSB',
  '2': 'USB',
  '3': 'CW-U',
  '4': 'FM',
  '5': 'AM',
  '6': 'RTTY-LSB',
  '7': 'CW-L',
  '8': 'DATA-LSB',
  '9': 'RTTY-USB',
  A: 'DATA-FM',
  B: 'FM-N',
  C: 'DATA-USB',
  D: 'AM-N',
};

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Missing config at ${CONFIG_PATH}`);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class FT891 {
  constructor(config) {
    this.config = config;
    this.port = null;
  }

  async open() {
    this.port = new SerialPort({
      path: this.config.port,
      baudRate: this.config.baudRate,
      dataBits: this.config.dataBits,
      stopBits: this.config.stopBits,
      parity: this.config.parity,
      autoOpen: false,
    });

    await new Promise((resolve, reject) => {
      this.port.open((err) => (err ? reject(err) : resolve()));
    });

    await this.command('AI0;');
    await sleep(50);
  }

  async close() {
    if (!this.port?.isOpen) return;
    await new Promise((resolve) => this.port.close(() => resolve()));
    this.port = null;
  }

  async command(cmd, timeoutMs = 500) {
    if (!this.port?.isOpen) {
      throw new Error('Serial port is not open');
    }

    this.port.flush(() => {});
    const response = await new Promise((resolve, reject) => {
      let buffer = '';
      let settled = false;

      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.port.off('data', onData);
        this.port.off('error', onError);
        resolve(value);
      };

      const onData = (chunk) => {
        buffer += chunk.toString('ascii');
        if (buffer.includes(';')) {
          finish(buffer.trim());
        }
      };

      const onError = (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      };

      const timer = setTimeout(() => finish(buffer.trim()), timeoutMs);

      this.port.on('data', onData);
      this.port.on('error', onError);
      this.port.write(cmd, (err) => {
        if (err) onError(err);
      });
    });

    return response;
  }
}

function formatFreq(hz) {
  return `${(hz / 1e6).toFixed(6)} MHz`;
}

function parseFreqArg(arg) {
  const value = Number(arg);
  if (Number.isNaN(value)) {
    throw new Error(`Invalid frequency: ${arg}`);
  }
  const hz = value < 1000 ? Math.round(value * 1e6) : Math.round(value);
  if (hz < 30000 || hz > 54000000) {
    throw new Error('Frequency must be between 30 kHz and 54 MHz');
  }
  return String(hz).padStart(11, '0');
}

function usage() {
  console.log(`FT-891 control from Cursor / terminal

Usage:
  node rig.js ports                         List serial ports
  node rig.js detect                        Find the FT-891 CAT port
  node rig.js config port COM4              Save COM port to config.json
  node rig.js id                            Test CAT connection
  node rig.js status                        Show frequency, mode, power
  node rig.js freq                          Read VFO-A frequency
  node rig.js freq 14.074                   Set VFO-A frequency (MHz)
  node rig.js mode data-usb                 Set operating mode
  node rig.js power                         Read RF power setting
  node rig.js power 25                      Set RF power (5-100 watts)
  node rig.js ptt on|off                    CAT push-to-talk
  node rig.js ft8                           Shortcut: DATA-USB + 14.074 MHz

Modes: lsb, usb, cw, fm, am, data-usb (ft8), data-lsb, rtty-usb, ...

Notes:
  - Use the Standard COM port (higher number) from Yaesu USB drivers.
  - Close WSJT-X before using this tool; only one program can own the port.
  - Radio menu 05-06 (CAT RATE) must match config baudRate (default 38400).
`);
}

async function listPorts() {
  const ports = await SerialPort.list();
  if (ports.length === 0) {
    console.log('No serial ports found. Connect the FT-891 via USB.');
    return;
  }

  for (const port of ports) {
    const bits = [
      port.path,
      port.manufacturer || 'unknown manufacturer',
      port.serialNumber ? `SN ${port.serialNumber}` : null,
      port.pnpId || null,
    ].filter(Boolean);
    console.log(bits.join(' | '));
  }
}

async function detectPort() {
  const ports = await SerialPort.list();
  const candidates = ports.map((p) => p.path);

  if (candidates.length === 0) {
    throw new Error('No COM ports found. Install Yaesu USB drivers and connect the radio.');
  }

  const config = loadConfig();
  const ordered = [
    ...new Set([
      config.port,
      ...candidates.sort((a, b) => {
        const na = Number(String(a).replace(/\D/g, '')) || 0;
        const nb = Number(String(b).replace(/\D/g, '')) || 0;
        return nb - na;
      }),
    ]),
  ].filter(Boolean);

  for (const portPath of ordered) {
    const rig = new FT891({ ...config, port: portPath });
    try {
      await rig.open();
      const id = await rig.command('ID;');
      if (/0650|891/i.test(id)) {
        console.log(`Found FT-891 on ${portPath}`);
        console.log(`Response: ${id}`);
        if (config.port !== portPath) {
          config.port = portPath;
          saveConfig(config);
          console.log(`Updated config.json -> port ${portPath}`);
        }
        await rig.close();
        return portPath;
      }
      await rig.close();
    } catch {
      try {
        await rig.close();
      } catch {
        /* ignore */
      }
    }
  }

  throw new Error('Could not find FT-891 on any COM port. Check USB cable, drivers, and radio power.');
}

async function withRadio(fn) {
  const config = loadConfig();
  const rig = new FT891(config);
  try {
    await rig.open();
    return await fn(rig);
  } finally {
    await rig.close();
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);

  if (!command || command === 'help' || command === '-h' || command === '--help') {
    usage();
    return;
  }

  if (command === 'ports') {
    await listPorts();
    return;
  }

  if (command === 'detect') {
    await detectPort();
    return;
  }

  if (command === 'config') {
    const [key, value] = args;
    if (key === 'port' && value) {
      const config = loadConfig();
      config.port = value.toUpperCase();
      saveConfig(config);
      console.log(`Saved port ${config.port}`);
      return;
    }
    throw new Error('Usage: node rig.js config port COM4');
  }

  if (command === 'id') {
    const id = await withRadio((rig) => rig.command('ID;'));
    console.log(id || 'No response');
    return;
  }

  if (command === 'freq') {
    if (args[0]) {
      const hz = parseFreqArg(args[0]);
      const response = await withRadio((rig) => rig.command(`FA${hz};`));
      console.log(`Set VFO-A to ${formatFreq(Number(hz))}`);
      if (response) console.log(response);
      return;
    }

    const response = await withRadio((rig) => rig.command('FA;'));
    const match = response.match(/FA(\d{11});/i);
    if (!match) {
      throw new Error(`Unexpected response: ${response || '(empty)'}`);
    }
    console.log(formatFreq(Number(match[1])));
    return;
  }

  if (command === 'mode') {
    const modeArg = (args[0] || '').toLowerCase();
    const code = MODES[modeArg];
    if (!code) {
      throw new Error(`Unknown mode "${modeArg}". Try data-usb, usb, lsb, cw, fm, am.`);
    }

    const response = await withRadio((rig) => rig.command(`MD0${code};`));
    console.log(`Set mode to ${MODE_NAMES[code] || code}`);
    if (response) console.log(response);
    return;
  }

  if (command === 'power') {
    if (args[0]) {
      const watts = Number(args[0]);
      if (!Number.isInteger(watts) || watts < 5 || watts > 100) {
        throw new Error('Power must be an integer from 5 to 100 watts');
      }
      const response = await withRadio((rig) => rig.command(`PC${String(watts).padStart(3, '0')};`));
      console.log(`Set power to ${watts} W`);
      if (response) console.log(response);
      return;
    }

    const response = await withRadio((rig) => rig.command('PC;'));
    const match = response.match(/PC(\d{3});/i);
    if (!match) {
      throw new Error(`Unexpected response: ${response || '(empty)'}`);
    }
    console.log(`${Number(match[1])} W`);
    return;
  }

  if (command === 'ptt') {
    const state = (args[0] || '').toLowerCase();
    if (state !== 'on' && state !== 'off') {
      throw new Error('Usage: node rig.js ptt on|off');
    }
    const response = await withRadio((rig) => rig.command(state === 'on' ? 'TX1;' : 'TX0;'));
    console.log(state === 'on' ? 'PTT ON (use a dummy load for testing)' : 'PTT OFF');
    if (response) console.log(response);
    return;
  }

  if (command === 'status') {
    const result = await withRadio(async (rig) => {
      const id = await rig.command('ID;');
      const freq = await rig.command('FA;');
      const mode = await rig.command('MD0;');
      const power = await rig.command('PC;');
      const tx = await rig.command('TX;');
      return { id, freq, mode, power, tx };
    });

    const freqMatch = result.freq.match(/FA(\d{11});/i);
    const modeMatch = result.mode.match(/MD0([0-9A-D]);/i);
    const powerMatch = result.power.match(/PC(\d{3});/i);
    const txMatch = result.tx.match(/TX(\d);/i);

    console.log(`Radio:   ${result.id || 'unknown'}`);
    console.log(`Freq:    ${freqMatch ? formatFreq(Number(freqMatch[1])) : result.freq}`);
    console.log(`Mode:    ${modeMatch ? MODE_NAMES[modeMatch[1].toUpperCase()] || modeMatch[1] : result.mode}`);
    console.log(`Power:   ${powerMatch ? `${Number(powerMatch[1])} W` : result.power}`);
    console.log(`TX:      ${txMatch ? (txMatch[1] === '1' ? 'ON' : 'OFF') : result.tx}`);
    return;
  }

  if (command === 'ft8') {
    const freqArg = args[0] || '14.074';
    const hz = parseFreqArg(freqArg);
    await withRadio(async (rig) => {
      await rig.command(`MD0C;`);
      await rig.command(`FA${hz};`);
      console.log(`Ready for FT8: ${MODE_NAMES.C} on ${formatFreq(Number(hz))}`);
    });
    return;
  }

  throw new Error(`Unknown command "${command}". Run "node rig.js help".`);
}

main().catch((err) => {
  const message = err?.message || String(err);
  if (/Access denied|EBUSY|cannot open/i.test(message)) {
    console.error(`Error: ${message}`);
    console.error('Another program (often WSJT-X) may be using the COM port. Close it and retry.');
  } else {
    console.error(`Error: ${message}`);
  }
  process.exit(1);
});
