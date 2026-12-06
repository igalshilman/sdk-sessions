// pi-durable on a session object's database, with pi's own API.
//
//   const pi = withPi({ models, agent: { model }, tools: (ctx) => [transfer(ctx)] });   // once, at module scope
//   chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message))
//
// The closure gets a fresh `registry` (the option's tools in it),
// `ask(message, { requestId })`, `messages()` and `harness()` (factory.ts). The Harness it
// opens for writing is this wiring of the pieces below, closed when the
// closure ends:
//
//   const harness = await Harness.open(await openSqlKvStorage(ctx.db), { models: keptModels(ctx, models),
//     registry: keptTools(ctx, registry), settings: { restartLimit: Infinity } }, context);
//   await abortLeft(ctx, harness, context);
//
// Crash: pi stores each commit in the key's database (storage.ts). The message
// is submitted under its request id (by default the invocation id), so a retry
// waits for its run instead of asking again, and pi resumes the run; for the
// same reason a second `ask` under the same id gets the first's answer. The `agent` option is
// what pi creates the root conversation with; pi keeps it after that. A tool declared `replay: 'safe'` runs
// again under the same call id, so a callee invoked with an idempotency key
// built from that id runs once. `restartLimit: Infinity` keeps pi from parking
// work after 5 crashes.
//
// Keep-alive and stop: each model request (keepalive.ts) and tool call
// (tools.ts) runs in a `ctx.stoppable` scope and gets its stop signal; a tool
// may await a call to Restate in `ctx.suspendable`. Each is also a span of the
// invocation in Restate's UI, `model <provider>/<model id>` or `tool <name>`,
// which only observes. A cancelled run ends
// unanswered, as cancelled. `abortLeft` (left.ts) aborts a run another
// invocation left, so the next message does not resume it, and keeps the runs
// of this invocation's earlier attempts, told apart by the writer pi's
// commits record (storage.ts). A Harness on another database than `ctx.db`
// gives `abortLeft` that database: `abortLeft(ctx, harness, context, db)`.
export { openSqlKvStorage, SqlKvDatabase } from './storage.ts';
export { keptModels } from './keepalive.ts';
export { keptTools } from './tools.ts';
export { abortLeft } from './left.ts';
export { withPi, type AskOptions, type Pi, type PiOptions } from './factory.ts';
