// The domain engine: framework-agnostic state machine, scheduler and safety rules.
export * from './constants.js';
export * from './signals.js';
export * from './junction.js';
export { chooseNextAxis, scoreAxis } from './scheduler.js';
export { JunctionEngine } from './engine.js';
