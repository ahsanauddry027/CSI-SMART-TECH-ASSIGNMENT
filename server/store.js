import { DatabaseSync } from 'node:sqlite';
import { createState, engine, snapshot, mode } from './domain.js';
import { simulate } from './controller.js';

export class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Store {
  constructor(filename, clock = () => Math.floor(performance.timeOrigin + performance.now())) {
    this.clock = clock;
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS junctions (id TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, junction TEXT NOT NULL REFERENCES junctions(id),
        at INTEGER NOT NULL, type TEXT NOT NULL, direction TEXT, mode TEXT NOT NULL, details TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_junction ON audit(junction, id);
      CREATE TRIGGER IF NOT EXISTS audit_no_edit BEFORE UPDATE ON audit
        BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
        BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
      CREATE TABLE IF NOT EXISTS delayed (
        id INTEGER PRIMARY KEY, junction TEXT NOT NULL REFERENCES junctions(id), due INTEGER NOT NULL, reply TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delayed_junction ON delayed(junction, due);
    `);
  }

  atomic(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  read(id) {
    const row = this.db.prepare('SELECT state FROM junctions WHERE id=?').get(id);
    if (!row) throw new Problem(404, 'Junction does not exist.');
    return JSON.parse(row.state);
  }

  list() {
    return this.db
      .prepare("SELECT id, json_extract(state,'$.name') AS name FROM junctions ORDER BY id")
      .all();
  }

  save(s, entries) {
    if (!entries.length) return;
    this.db.prepare('UPDATE junctions SET state=? WHERE id=?').run(JSON.stringify(s), s.id);
    const insert = this.db.prepare(
      'INSERT INTO audit(junction,at,type,direction,mode,details) VALUES(?,?,?,?,?,?)',
    );
    for (const e of entries)
      insert.run(s.id, e.at, e.type, e.direction ?? null, e.mode, JSON.stringify(e.details));
  }

  create(id, name) {
    return this.atomic(() => {
      if (this.db.prepare('SELECT 1 FROM junctions WHERE id=?').get(id))
        throw new Problem(409, 'Junction ID is in use.');
      const s = createState(id, name);
      this.db.prepare('INSERT INTO junctions VALUES(?,?)').run(id, JSON.stringify(s));
      const d = engine(s, this.clock());
      d.log('JUNCTION_CREATED', { name });
      d.issue('ALL_RED');
      this.save(s, d.entries);
      return snapshot(s);
    });
  }

  // The entire read/decide/write path has no await point. The database lock also
  // covers telemetry receipts and controller deliveries, including delayed replies.
  change(id, apply) {
    return this.atomic(() => {
      const s = this.read(id);
      const now = this.clock();
      const d = engine(s, now);
      d.advance();
      const result = apply(s, d, now);
      this.save(s, d.entries);
      return result;
    });
  }

  ingest(e) {
    return this.change(e.junction_id, (s, d) => {
      const payload = JSON.stringify(e);
      const prior = this.db.prepare('SELECT payload FROM receipts WHERE id=?').get(e.event_id);
      if (prior) {
        const duplicate = prior.payload === payload;
        d.log(
          duplicate ? 'DUPLICATE_EVENT' : 'EVENT_ID_CONFLICT',
          { event_id: e.event_id },
          e.direction,
        );
        return duplicate
          ? { status: 200, outcome: 'duplicate' }
          : { status: 409, error: 'Event ID was reused with different data.' };
      }
      this.db.prepare('INSERT INTO receipts VALUES(?,?)').run(e.event_id, payload);
      return { status: 200, outcome: d.telemetry(e) };
    });
  }

  feedback(reply) {
    return this.change(reply.junction_id, (s, d, now) => {
      if (reply.response !== 'DELAYED_ACK') return { outcome: d.acknowledge(reply) };
      if (s.pending?.command_id !== reply.command_id) return { outcome: d.acknowledge(reply) };
      if (s.pending.delayed) return { outcome: 'already_scheduled' };
      const due = now + reply.delay_ms;
      const ack = { ...reply, response: 'ACK' };
      this.db
        .prepare('INSERT INTO delayed(junction,due,reply) VALUES(?,?,?)')
        .run(s.id, due, JSON.stringify(ack));
      s.pending.delayed = true;
      d.log('ACK_DELAYED', { command_id: reply.command_id, due });
      return { outcome: 'scheduled' };
    });
  }

  tick() {
    for (const { id } of this.list())
      this.change(id, (s, d, now) => {
        const rows = this.db
          .prepare('SELECT id,reply FROM delayed WHERE junction=? AND due<=? ORDER BY due,id')
          .all(id, now);
        for (const row of rows) {
          d.acknowledge(JSON.parse(row.reply));
          this.db.prepare('DELETE FROM delayed WHERE id=?').run(row.id);
        }
        simulate(s, d, now);
      });
  }

  boot() {
    const junctions = this.list();
    if (!junctions.length) {
      this.create('A', 'Junction A');
      return;
    }
    for (const { id } of junctions)
      this.atomic(() => {
        const s = this.read(id);
        const d = engine(s, this.clock());
        d.log('PROCESS_RESTARTED', {
          previous_mode: mode(s),
          last_confirmed: s.actual_state,
          interrupted: s.pending,
        });
        d.trip(
          'Service restarted. Reconcile controller feedback before releasing traffic.',
          'UNKNOWN',
          true,
        );
        this.save(s, d.entries);
      });
  }

  history(id, filters) {
    this.read(id);
    const where = ['junction=?'];
    const args = [id];
    for (const key of ['type', 'direction', 'mode']) {
      if (filters[key]) {
        where.push(key + '=?');
        args.push(filters[key]);
      }
    }
    if (filters.before) {
      where.push('id<?');
      args.push(filters.before);
    }
    return this.db
      .prepare(
        'SELECT id,at,type,direction,mode,details FROM audit WHERE ' +
          where.join(' AND ') +
          ' ORDER BY id DESC LIMIT ?',
      )
      .all(...args, filters.limit)
      .map((row) => ({ ...row, details: JSON.parse(row.details) }));
  }
}
