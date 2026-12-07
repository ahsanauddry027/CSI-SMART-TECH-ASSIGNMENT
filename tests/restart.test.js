import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

test(
  'hard process kill mid-transition preserves input, lease, command fence and audit',
  { timeout: 20000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'factory-restart-'));
    const db = join(directory, 'test.sqlite');
    let child, base;
    async function stop() {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const finished = once(child, 'exit');
      child.kill('SIGKILL');
      await finished;
    }
    t.after(async () => {
      await stop();
      for (const f of readdirSync(directory)) unlinkSync(join(directory, f));
      rmdirSync(directory);
    });
    async function launch() {
      child = spawn(process.execPath, ['server/main.js'], {
        env: { ...process.env, HOST: '127.0.0.1', PORT: '0', MQTT_PORT: '0', DB_PATH: db },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const [line] = await once(child.stdout, 'data');
      base = line.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0] + '/api/';
    }
    async function call(path, body) {
      const r = await fetch(
        base + path,
        body === undefined
          ? {}
          : {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            },
      );
      assert.ok(r.ok);
      return r.json();
    }
    async function until(predicate) {
      for (let i = 0; i < 120; i++) {
        const s = await call('junctions/A');
        if (predicate(s)) return s;
        await pause(40);
      }
      assert.fail('Expected signal was not reached.');
    }
    await launch();
    const event = {
      junction_id: 'A',
      event_id: 'arr1',
      vehicle_id: 'forklift1',
      vehicle_type: 'FORKLIFT',
      direction: 'NORTH',
      sequence_no: 7,
      timestamp: '2026-01-05T10:00:00Z',
      type: 'VEHICLE_ARRIVED',
    };
    await call('telemetry/events', event);
    await until((s) => s.actual_state === 'NS_GREEN');
    await call('junctions/A/controller-config', { auto_ack: false });
    await call('junctions/A/commands', { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' });
    const old = await until((s) => s.pending?.phase === 'NS_YELLOW');
    await stop();
    await launch();
    const s = await call('junctions/A');
    assert.equal(s.mode, 'DEGRADED');
    assert.equal(s.fault.reset_requested, true, 'reconciliation is armed without an operator');
    assert.equal(s.queues.NORTH, 1);
    assert.equal(s.manual.axis, 'EW');
    assert.equal(s.actual_state, 'NS_GREEN');
    assert.equal(s.pending.phase, 'NS_YELLOW');
    assert.notEqual(s.pending.command_id, old.pending.command_id);
    assert.equal(
      (
        await call('controller/ack', {
          junction_id: 'A',
          response: 'ACK',
          command_id: old.pending.command_id,
        })
      ).outcome,
      'stale',
    );
    assert.equal((await call('telemetry/events', event)).outcome, 'duplicate');
    assert.equal(
      (await call('junctions/A/history?type=PROCESS_RESTARTED'))[0].details.previous_mode,
      'MANUAL',
    );
    assert.equal(
      (await call('junctions/A/history?type=RECOVERY_REQUESTED'))[0].details.requested_by,
      'RESTART_RECONCILIATION',
    );
  },
);
