import { createApp } from './app.js';
import { runMigrations } from './migrate.js';

const port = Number(process.env.PORT ?? 3000);
runMigrations();
const app = createApp();
app.listen(port, '0.0.0.0', () => {
  console.log(`NiK Smart Count API listening on http://0.0.0.0:${port}`);
});
