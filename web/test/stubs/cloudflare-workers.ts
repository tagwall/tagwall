/** Stand-in for the Workers runtime module, so the Worker loads in Node. */
export class DurableObject {
  ctx: unknown
  env: unknown
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx
    this.env = env
  }
}
