// Tiny scheduler. Every job is a function plus an interval; `closeIfDue`
// runs every minute so the daily close at 00:00 WIT is never missed, even
// after the server slept or restarted.

export function startJobs(jobs, log = console) {
  const timers = [];
  for (const job of jobs) {
    const run = () => {
      const started = Date.now();
      try {
        const out = job.run();
        if (job.verbose && out) log.info(`[job] ${job.name}`, JSON.stringify(out), `${Date.now() - started}ms`);
      } catch (err) {
        log.error(`[job] ${job.name} failed:`, err);
      }
    };
    if (job.runAtStart) run();
    const t = setInterval(run, job.everyMs);
    t.unref?.();
    timers.push(t);
  }
  return () => timers.forEach(clearInterval);
}
