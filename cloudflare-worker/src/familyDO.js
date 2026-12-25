import { DurableObject } from 'cloudflare:workers';
import { FamilyGroupController } from './core.js';

export class FamilyGroupDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.controller = new FamilyGroupController(ctx.storage, env);
  }

  async fetch(request) {
    return this.controller.fetch(request);
  }
}
