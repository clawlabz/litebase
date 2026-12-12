/** An error whose message may be shown to the person using Studio. */
export class ProjectError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}
