import { ServiceError } from '../errors.js';

/** SQLite access for junction state, telemetry receipts, the audit log and scheduled replies. */
export class JunctionRepository {
  constructor(database) {
    this.database = database;
    const sql = (text) => database.prepare(text);
    this.statements = {
      exists: sql('SELECT 1 FROM junctions WHERE id = ?'),
      insert: sql('INSERT INTO junctions (id, state) VALUES (?, ?)'),
      load: sql('SELECT state FROM junctions WHERE id = ?'),
      update: sql('UPDATE junctions SET state = ? WHERE id = ?'),
      list: sql("SELECT id, json_extract(state, '$.name') AS name FROM junctions ORDER BY id"),
      appendAudit: sql(
        'INSERT INTO audit_log (junction, at, type, direction, mode, details) VALUES (?, ?, ?, ?, ?, ?)',
      ),
      findReceipt: sql('SELECT payload FROM telemetry_receipts WHERE event_id = ?'),
      insertReceipt: sql('INSERT INTO telemetry_receipts (event_id, payload) VALUES (?, ?)'),
      scheduleReply: sql(
        'INSERT INTO scheduled_controller_replies (junction, due, reply) VALUES (?, ?, ?)',
      ),
      dueReplies: sql(
        'SELECT id, reply FROM scheduled_controller_replies WHERE junction = ? AND due <= ? ORDER BY due, id',
      ),
      deleteReply: sql('DELETE FROM scheduled_controller_replies WHERE id = ?'),
    };
  }

  /**
   * Runs `work` inside BEGIN IMMEDIATE, which takes the write lock before anything is read.
   * Read, decide and write therefore happen as one unit, and any exception rolls all of it back.
   */
  transaction(work) {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  exists(id) {
    return Boolean(this.statements.exists.get(id));
  }

  insert(state) {
    this.statements.insert.run(state.id, JSON.stringify(state));
  }

  load(id) {
    const row = this.statements.load.get(id);
    if (!row) throw new ServiceError(404, 'Junction does not exist.');
    return JSON.parse(row.state);
  }

  list() {
    return this.statements.list.all();
  }

  /**
   * Saves the state together with its audit entries. Every state change records at least one
   * audit entry, so an input without entries changed nothing and needs no write.
   */
  save(state, auditEntries) {
    if (!auditEntries.length) return;
    this.statements.update.run(JSON.stringify(state), state.id);
    for (const entry of auditEntries)
      this.statements.appendAudit.run(
        state.id,
        entry.at,
        entry.type,
        entry.direction ?? null,
        entry.mode,
        JSON.stringify(entry.details),
      );
  }

  /** The stored payload for an event ID, or undefined when the event is new. */
  findReceipt(eventId) {
    return this.statements.findReceipt.get(eventId)?.payload;
  }

  insertReceipt(eventId, payload) {
    this.statements.insertReceipt.run(eventId, payload);
  }

  scheduleReply(junctionId, due, reply) {
    this.statements.scheduleReply.run(junctionId, due, JSON.stringify(reply));
  }

  /** Removes and returns the scheduled replies that are due, oldest first. */
  takeDueReplies(junctionId, now) {
    return this.statements.dueReplies.all(junctionId, now).map((row) => {
      this.statements.deleteReply.run(row.id);
      return JSON.parse(row.reply);
    });
  }

  /** Newest-first audit rows matching exact filters, paged by `before` (exclusive row ID). */
  history(junctionId, { type, direction, mode, before, limit }) {
    this.load(junctionId);
    const conditions = ['junction = ?'];
    const values = [junctionId];
    for (const [column, value] of Object.entries({ type, direction, mode })) {
      if (!value) continue;
      conditions.push(column + ' = ?');
      values.push(value);
    }
    if (before) {
      conditions.push('id < ?');
      values.push(before);
    }
    const query = this.database.prepare(
      'SELECT id, at, type, direction, mode, details FROM audit_log WHERE ' +
        conditions.join(' AND ') +
        ' ORDER BY id DESC LIMIT ?',
    );
    return query
      .all(...values, limit)
      .map((row) => ({ ...row, details: JSON.parse(row.details) }));
  }
}
