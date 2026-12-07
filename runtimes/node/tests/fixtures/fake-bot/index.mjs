// fake-bot: a minimal js-module v1 bot for the runtime tests. TEST ONLY.
// Behaviour is supplied by the test through globalThis.__fakeBotHooks (a test fixture may do what a
// real bot must not).
export function createApp(config, ports) {
  if (config.mustThrow === true) throw new Error("invalid configuration: mustThrow is set");
  const hooks = globalThis.__fakeBotHooks ?? {};
  hooks.created?.(config, ports);
  return {
    async fetch(req) {
      if (hooks.fetch) return hooks.fetch(req, ports);
      return new Response("ok");
    },
    async handleJob(job) {
      if (hooks.handleJob) return hooks.handleJob(job, ports);
    },
    async handleScheduled() {
      if (hooks.handleScheduled) return hooks.handleScheduled(ports);
    },
  };
}
