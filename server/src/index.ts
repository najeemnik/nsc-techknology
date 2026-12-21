import { createApp } from './app.js';
import { runMigrations } from './migrate.js';
import { getDb } from './db.js';
import { runDueJobs } from './scheduler.js';

const port = Number(process.env.PORT ?? 3000);
runMigrations();
const app = createApp();
app.listen(port, '0.0.0.0', () => {
  console.log(`NiK Smart Count API listening on http://0.0.0.0:${port}`);
});

// Persistent backend scheduler: every tick, run jobs whose next_run_at is due
// (state lives in scheduler_state, so schedules survive restarts). Disable
// with SCHEDULER_TICK_MS=0 (tests drive jobs through POST /api/automation/run).
const tickMs = Number(process.env.SCHEDULER_TICK_MS ?? 5 * 60_000);
if (Number.isFinite(tickMs) && tickMs > 0) {
  const timer = setInterval(() => {
    void runDueJobs(getDb()).catch((err: unknown) => {
      console.error('scheduler tick failed:', err);
    });
  }, tickMs);
  timer.unref?.();
}
