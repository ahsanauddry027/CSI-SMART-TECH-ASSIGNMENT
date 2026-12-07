import { EventEmitter } from 'node:events';
import { JunctionEngine, createJunctionState, toSnapshot } from '../domain/index.js';
import { openDatabase } from '../persistence/database.js';
import { JunctionRepository } from '../persistence/junction-repository.js';
import { SimulatedPlc } from '../controller/simulated-plc.js';
import { ServiceError } from '../errors.js';

/** Wall-clock milliseconds that never go backwards while the process runs. */
export const systemClock = () => Math.floor(performance.timeOrigin + performance.now());

const ok = (body) => ({ status: 200, body });
const conflict = (error) => ({ status: 409, body: { error } });

/**
 * The application layer: one method per use case, shared by the REST and MQTT transports.
 *
 * Concurrency strategy: every use case runs as one SQLite transaction that takes the write
 * lock (BEGIN IMMEDIATE) before reading the junction. Inside it, the engine decides and the
 * repository writes the state, the telemetry receipt and the audit entries; nothing awaits
 * in between. Inputs arriving milliseconds apart are therefore applied one at a time, and a
 * failure anywhere rolls the whole input back.
 *
 * After a commit the service emits 'change' ({ junctionId, snapshot, auditEntries }).
 * Listeners such as the MQTT transport never observe a decision that was rolled back.
 */
export class InterlockService extends EventEmitter {
  /** Opens (or creates) the SQLite database and returns a service using it. */
  static open({ filename, clock = systemClock, controller = new SimulatedPlc() }) {
    const repository = new JunctionRepository(openDatabase(filename));
    return new InterlockService({ repository, clock, controller });
  }

  constructor({ repository, clock = systemClock, controller = new SimulatedPlc() }) {
    super();
    this.repository = repository;
    this.clock = clock;
    this.controller = controller;
  }

  get database() {
    return this.repository.database;
  }

  close() {
    this.database.close();
  }

  // ─── Startup ─────────────────────────────────────────────────────────────────

  /** First launch creates Junction A. Later launches reconcile every junction with its controller. */
  start() {
    const junctions = this.listJunctions();
    if (!junctions.length) {
      this.createJunction({ id: 'A', name: 'Junction A' });
      return;
    }
    for (const { id } of junctions) {
      // Deliberately no advance() first: a deadline that passed while the service was down
      // says nothing about the controller, so it must not be reported as a controller timeout.
      const committed = this.repository.transaction(() => {
        const state = this.repository.load(id);
        const engine = new JunctionEngine(state, this.clock());
        engine.reconcileAfterRestart();
        this.repository.save(state, engine.auditEntries);
        return { state, auditEntries: engine.auditEntries };
      });
      this.#notify(committed);
    }
  }

  // ─── Queries ─────────────────────────────────────────────────────────────────

  listJunctions() {
    return this.repository.list();
  }

  getSnapshot(junctionId) {
    return toSnapshot(this.repository.load(junctionId));
  }

  history(junctionId, filters) {
    return this.repository.history(junctionId, filters);
  }

  // ─── Use cases ───────────────────────────────────────────────────────────────

  createJunction({ id, name }) {
    const committed = this.repository.transaction(() => {
      if (this.repository.exists(id)) throw new ServiceError(409, 'Junction ID is in use.');
      const state = createJunctionState(id, name);
      this.repository.insert(state);
      const engine = new JunctionEngine(state, this.clock());
      engine.initialize();
      this.repository.save(state, engine.auditEntries);
      return { state, auditEntries: engine.auditEntries };
    });
    this.#notify(committed);
    return toSnapshot(committed.state);
  }

  /**
   * Idempotent by event ID: an identical replay is a 'duplicate', a reused ID with different
   * content is a 409. The receipt commits with the decision, so a rolled-back event can be retried.
   */
  ingestTelemetry(event) {
    return this.#change(event.junction_id, (engine) => {
      const payload = JSON.stringify(event);
      const previousPayload = this.repository.findReceipt(event.event_id);
      if (previousPayload !== undefined) {
        const isReplay = previousPayload === payload;
        engine.record(
          isReplay ? 'DUPLICATE_EVENT' : 'EVENT_ID_CONFLICT',
          { event_id: event.event_id },
          event.direction,
        );
        return isReplay
          ? ok({ outcome: 'duplicate' })
          : conflict('Event ID was reused with different data.');
      }
      this.repository.insertReceipt(event.event_id, payload);
      return ok({ outcome: engine.ingestTelemetry(event) });
    });
  }

  handleOperatorCommand(junctionId, command) {
    return this.#change(junctionId, (engine) => {
      const decision = engine.handleOperatorCommand(command);
      return decision.accepted ? ok({ outcome: 'accepted' }) : conflict(decision.reason);
    });
  }

  /** Controller feedback. DELAYED_ACK for the current command is stored and delivered when due. */
  handleControllerReply(reply) {
    return this.#change(reply.junction_id, (engine, state) => {
      const schedulesCurrentCommand =
        reply.response === 'DELAYED_ACK' && state.pending?.command_id === reply.command_id;
      if (!schedulesCurrentCommand) return ok({ outcome: engine.acknowledge(reply) });
      if (state.pending.delayed_ack_due !== undefined) return ok({ outcome: 'already_scheduled' });

      const due = engine.now + reply.delay_ms;
      const { delay_ms, ...acknowledgment } = reply;
      this.repository.scheduleReply(state.id, due, { ...acknowledgment, response: 'ACK' });
      state.pending.delayed_ack_due = due;
      engine.record('ACK_DELAYED', { command_id: reply.command_id, due });
      return ok({ outcome: 'scheduled' });
    });
  }

  configureSimulator(junctionId, { auto_ack }) {
    return this.#change(junctionId, (engine, state) => {
      state.auto_ack = auto_ack;
      engine.record('SIMULATOR_CONFIGURED', { auto_ack });
      return ok({ auto_ack });
    });
  }

  /**
   * One controller cycle, run by the worker about every 100 ms: deliver due delayed replies,
   * let the simulated PLC answer, and advance every junction's timers.
   */
  runControllerCycle() {
    for (const { id } of this.listJunctions())
      this.#change(id, (engine, state) => {
        for (const reply of this.repository.takeDueReplies(id, engine.now)) engine.acknowledge(reply);
        for (const reply of this.controller.repliesFor(state, engine.now)) engine.acknowledge(reply);
      });
  }

  // ─── Internals ───────────────────────────────────────────────────────────────

  /** Load → advance timers → apply input → save, as one transaction; then notify. */
  #change(junctionId, apply) {
    let result;
    const committed = this.repository.transaction(() => {
      const state = this.repository.load(junctionId);
      const engine = new JunctionEngine(state, this.clock());
      engine.advance();
      result = apply(engine, state);
      this.repository.save(state, engine.auditEntries);
      return { state, auditEntries: engine.auditEntries };
    });
    this.#notify(committed);
    return result;
  }

  #notify({ state, auditEntries }) {
    if (!auditEntries.length) return;
    try {
      this.emit('change', { junctionId: state.id, snapshot: toSnapshot(state), auditEntries });
    } catch (error) {
      // The change is already committed; a failing listener must not turn it into an error.
      console.error('A change listener failed.', error);
    }
  }
}
