/** An expected failure with the HTTP-style status every transport reports it with. */
export class ServiceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
