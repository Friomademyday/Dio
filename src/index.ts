import http from 'http';
import { assertConfig, config } from './config.js';
import { connectStore } from './store.js';
import { connect, status } from './connection.js';
import { announceQuiet, attach, quiet, runDueJobs } from './router.js';
import { runDueErrands } from './limbs/memory.js';
import { checkKeys, setNotifier } from './keys.js';
import { render } from './text.js';

async function main(): Promise<void> {
  assertConfig();

  http
    .createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ agent: 'Diorismos', connection: status.connection }));
    })
    .listen(config.port);

  await connectStore();

  let current: any;
  await connect((sock) => {
    current = sock;
    attach(sock);
  });

  // Frio hears from her directly, so there is no need to watch Railway
  const tellOwner = async (text: string) => {
    if (config.ownerNumber && current) await current.sendMessage(`${config.ownerNumber}@s.whatsapp.net`, { text: render(text) }).catch(() => undefined);
  };
  setNotifier(tellOwner);
  let announced = false;
  let lastCheck = 0;

  let busy = false;
  setInterval(async () => {
    if (busy || status.connection !== 'online') return;
    busy = true;
    try {
      if (!announced) {
        announced = true;
        await tellOwner('I just started up and I\'m online.');
      }
      if (Date.now() - lastCheck > 6 * 3600000) {
        lastCheck = Date.now();
        await checkKeys();
      }
      // Reminders and nudges wait until she is back
      if (quiet().on) await announceQuiet(current);
      else {
        await runDueJobs(current);
        await runDueErrands(current);
      }
    } catch (err) {
      console.error('Scheduler failed:', err);
    } finally {
      busy = false;
    }
  }, 20000);
}

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
main().catch((err) => {
  console.error('Startup failed:', err);
  process.exit(1);
});
