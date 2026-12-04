import { DurableObject } from 'cloudflare:workers';

import type { Env } from '../env';
import type { ShardRunInput, ShardRunResult } from './shard-task';

/**
 * Regional Durable Object probe shard.
 *
 * Sharding is deterministic (monitor id modulo shard count), so each monitor is probed by
 * exactly one shard per interval. A Durable Object's location is best-effort (see
 * `locationHint`) and it never moves after creation, so shards are a placement/coordination
 * mechanism rather than a fixed-city probe.
 *
 * RPC requires the Cloudflare DurableObject base class.
 */
export class ProbeShard extends DurableObject<Env> {
  async runShard(input: ShardRunInput): Promise<ShardRunResult> {
    const { runProbeShard } = await import('./shard-task');
    // DurableObjectState exposes waitUntil, which is all the ingest core needs from the context.
    return await runProbeShard(this.env, this.ctx as unknown as ExecutionContext, input);
  }
}
