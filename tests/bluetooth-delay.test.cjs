// Run with node --test tests/bluetooth-delay.test.cjs (no robot required).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const read = file => require('node:fs').readFileSync(require.resolve('../' + file), 'utf8');
const html = read('main.html');

// Exercise the actual generated program, serial request template and receive path.
function robot(mode, onWrite, onTick = () => {}) {
  const generator = { forBlock: {}, valueToCode: b => JSON.stringify(b.command) };
  const writer = {
    isBle: mode === 'ble',
    async write(bytes) {
      return onWrite(ctx, new TextDecoder().decode(bytes).replace(/\n$/, ''));
    }
  };
  const ctx = vm.createContext({
    Blockly: { JavaScript: generator }, javascript: { javascriptGenerator: generator },
    TIMEOUT_CONFIG: { ...require('../js/timeout_config.js'), UI: { SERIAL_OUTPUT_BUFFER_DELAY: 'display' } }, TextEncoder,
    writer, runSerialWriter: writer, stopExecution: false, showSentCommands: false,
    showDebug: false, pendingSerialIP: null, serialBuffer: '', serialBufferText: '',
    serialOutputBuffer: '', serialOutputTimer: null, processSerialOutputBuffer() {},
    processSerialOutputBufferWithNewlines() { ctx.serialOutputBuffer = ''; },
    getFormattedTimestamp: () => '[' + ctx.now + ']', getText: key => key, checkStopExecution() {},
    hasActiveBleConnection: () => mode === 'ble',
    hasActiveSerialConnection: () => mode !== 'ble',
    hasActiveUsbSerialConnection: () => mode === 'usb',
    waitForSerialTokenLine() { assert.equal(mode, 'usb', 'unexpected second wait'); },
    now: 0, Date: { now: () => ctx.now },
    setInterval(fn, ms) {
      const timer = { active: true };
      function tick() {
        if (!timer.active) return;
        ctx.now += ms;
        onTick(ctx);
        fn();
        setImmediate(tick);
      }
      setImmediate(tick);
      return timer;
    },
    clearInterval(timer) { timer.active = false; },
    setTimeout(fn, ms) {
      // Rendering the serial monitor runs concurrently and must not advance the command clock.
      if (ms === 'display') return;
      ctx.now += ms;
      onTick(ctx);
      queueMicrotask(fn);
    }
  });
  ctx.window = ctx;
  ctx.__isSerialMode = mode !== 'wifi';
  if (mode === 'ble') {
    vm.runInContext(html.slice(html.indexOf('function createBleWriter('), html.indexOf('function buildBleDeviceNameFilters(')), ctx);
    ctx.writer = ctx.runSerialWriter = ctx.createBleWriter({ properties: {}, writeValue: writer.write });
  }
  vm.runInContext(read('blocks/generators.js'), ctx);
  vm.runInContext(html.slice(html.indexOf('let pendingBluetoothAck'), html.indexOf('async function readSerialData()')), ctx);
  const templates = [...html.matchAll(/connectionFunctions = (`[\s\S]*?`);/g)];
  const template = templates[mode === 'wifi' ? 1 : 0][1];
  vm.runInContext(vm.runInContext(template, ctx), ctx);
  ctx.run = blocks => {
    const code = blocks.map(([type, command, delay]) => generator.forBlock[type]({
      command, getFieldValue: field => field === 'DELAY' ? delay : command
    })).join('\n');
    return vm.runInContext('(async () => {\n' + code + '\n})()', ctx);
  };
  return ctx;
}

for (const mode of ['ble', 'spp']) {
  test(mode + ' starts each delay after its own complete token', async () => {
    const sent = [];
    const ctx = robot(mode, (c, cmd) => {
      sent.push([cmd, c.now]);
      c.ingestSerialChunk('noise k\r\nm\nk');
      if (cmd === 'khi') c.ingestSerialChunk('\r\n');
      if (cmd.startsWith('B')) c.ingestSerialChunk('x\nb\nB\nmore\n');
      if (cmd.startsWith('m')) c.ingestSerialChunk('x\nm\n');
    }, c => {
      if (c.now === 50) c.ingestSerialChunk('up\n');
      if (c.now === 1500) c.ingestSerialChunk('k\r\nmore\n');
    });
    ctx.ingestSerialChunk('k\n'.repeat(10000));
    await ctx.run([
      ['posture', 'kup', .2], ['behavior', 'khi', .2],
      ['play_tone_list', '14,4', 1], ['send_custom_command', 'm 0 60', 1]
    ]);
    assert.deepEqual(sent, [['kup', 0], ['khi', 1700], ['B\x0e\x04~', 1900], ['m 0 60', 2900]]);
    assert.equal(ctx.now, 3900);
  });
}

for (const mode of ['ble', 'spp']) {
  test(mode + ' replays the three rounds with a sit2up bridge only on the second pee', async () => {
    const sent = [];
    const replies = ['pee', 'str', 'hi', 'buttUp', 'sit2up', 'str'];
    const ctx = robot(mode, (c, cmd) => {
      sent.push([cmd, c.now]);
      const name = replies.shift();
      if (name === 'sit2up') {
        c.ingestSerialChunk('sit2');
        c.ingestSerialChunk('up\r\nk\r\npee\r\n');
      } else {
        c.ingestSerialChunk(name + '\nk\n');
      }
    }, c => {
      if (c.now === 6300) c.ingestSerialChunk('k\r\n');
    });
    const even = [['behavior', 'kpee', 1], ['posture', 'kstr', 1]];
    await ctx.run([...even, ['behavior', 'khi', 1], ['posture', 'kbuttUp', 1], ...even]);
    assert.deepEqual(sent, [
      ['kpee', 0], ['kstr', 1000], ['khi', 2000], ['kbuttUp', 3000],
      ['kpee', 4000], ['kstr', 7300]
    ]);
    assert.equal(ctx.now, 8300);
    assert.deepEqual(Array.from(vm.runInContext('bluetoothCommandLog.slice(-5)', ctx)), [
      '[4000] TX kpee', '[4000] SKIP k (sit2up) kpee', '[6300] ACK k kpee',
      '[7300] TX kstr', '[7300] ACK k kstr'
    ]);
  });
}

test('hds2up completion cannot finish a command whose own token is missing', async () => {
  const ctx = robot('ble', c => c.ingestSerialChunk('hds2up\nk\nstr\n'));
  await assert.rejects(ctx.run([['posture', 'kstr', 1]]), /commandTimeout/);
});

test('explicit transition skills still complete on their own k', async () => {
  const ctx = robot('ble', (c, cmd) => c.ingestSerialChunk(cmd.slice(1) + '\nk\n'));
  await ctx.run([['send_custom_command', 'ksit2up', 1], ['send_custom_command', 'khds2up', 1]]);
  assert.equal(ctx.now, 2000);
});

test('Quaddle waits for both tokens even with zero delay', async () => {
  const ctx = robot('ble', c => c.ingestSerialChunk('k\n'), c => {
    if (c.now === 6000) c.ingestSerialChunk('k\n');
  });
  await ctx.run([['send_custom_command', 'kqDance', 0]]);
  assert.equal(ctx.now, 6000);
});

test('an inserted hds2up does not count toward the two macro tokens', async () => {
  const ctx = robot('ble', c => c.ingestSerialChunk('hds2up\nk\nsit\nk\nbackScoot\n'), c => {
    if (c.now === 500) c.ingestSerialChunk('k\n');
  });
  await ctx.run([['send_custom_command', 'kqScoot', 1]]);
  assert.equal(ctx.now, 1500);
});

test('disconnect while the Bluetooth write is still pending', async () => {
  const ctx = robot('spp', () => new Promise(() => {}), c => { c.writer = null; });
  await assert.rejects(ctx.run([['posture', 'kup', .2]]), /serialNotConnected/);
  assert.equal(ctx.now, 50);
});

test('USB keeps its existing token wait', async () => {
  const ctx = robot('usb', () => {}, c => { c.serialBuffer += 'k\n'; });
  let waits = 0;
  ctx.waitForSerialTokenLine = token => { assert.equal(token, 'k'); waits++; };
  await ctx.run([['posture', 'kup', .2]]);
  assert.equal(waits, 1);
  assert.equal(ctx.now, 250);
});

test('Wi-Fi still starts the delay after sendCommand resolves', async () => {
  const ctx = robot('wifi');
  ctx.WebSocket = { OPEN: 1 };
  ctx.petoiClient = {
    baseUrl: 'ws://robot:81', connected: true, ws: { readyState: 1 },
    async sendCommand(cmd) { assert.equal(cmd, 'kup'); ctx.now += 600; return ['k']; }
  };
  await ctx.makeConnection('robot');
  await ctx.run([['posture', 'kup', .2]]);
  assert.equal(ctx.now, 800);
});

for (const reason of ['commandTimeout', 'programExecutionStoppedByUser', 'serialNotConnected']) {
  test(reason + ' aborts without replaying tones or sending the next command', async () => {
    let writes = 0;
    const ctx = robot('ble', c => { writes++; c.ingestSerialChunk('b\n'); }, c => {
      if (reason === 'programExecutionStoppedByUser') c.stopExecution = true;
      if (reason === 'serialNotConnected') c.writer = null;
    });
    await assert.rejects(ctx.run([['play_tone_list', '14,4', 1], ['posture', 'kup', 0]]), new RegExp(reason));
    assert.equal(writes, 1);
    assert.equal(vm.runInContext('pendingBluetoothAck', ctx), null);
  });
}
