import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  fetchLatestBaileysVersion,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  proto
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { config } from './config.js';
import { collection } from './store.js';

const logger = pino({ level: 'silent' });
export const status = { connection: 'starting' };
const sentMessages = new Map<string, any>();

/** The WhatsApp login lives in MongoDB so a Railway redeploy does not unlink the device. */
async function mongoAuthState() {
  const auth = collection('auth');
  const write = (id: string, value: any) =>
    auth.updateOne({ _id: id }, { $set: { data: JSON.stringify(value, BufferJSON.replacer) } }, { upsert: true });
  const read = async (id: string) => {
    const row = await auth.findOne({ _id: id });
    return row ? JSON.parse(row.data, BufferJSON.reviver) : null;
  };

  const creds = (await read('creds')) || initAuthCreds();

  const keys = {
    get: async (type: string, ids: string[]) => {
      const out: any = {};
      await Promise.all(ids.map(async (id) => {
        let value = await read(`${type}-${id}`);
        if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
        out[id] = value;
      }));
      return out;
    },
    set: async (data: any) => {
      const jobs: Promise<any>[] = [];
      for (const type of Object.keys(data)) {
        for (const id of Object.keys(data[type])) {
          const value = data[type][id];
          jobs.push(value ? write(`${type}-${id}`, value) : auth.deleteOne({ _id: `${type}-${id}` }));
        }
      }
      await Promise.all(jobs);
    }
  };

  return {
    state: { creds, keys: makeCacheableSignalKeyStore(keys as any, logger as any) },
    saveCreds: () => write('creds', creds),
    wipe: () => auth.deleteMany({})
  };
}

export async function connect(onSocket: (sock: any) => void): Promise<void> {
  let attempts = 0;

  const start = async (): Promise<void> => {
    const { state, saveCreds, wipe } = await mongoAuthState();
    let version: any;
    try {
      version = (await fetchLatestBaileysVersion()).version;
    } catch {
      console.warn('Could not fetch the latest WhatsApp Web version, using the bundled one.');
    }

    const sock: any = makeWASocket({
      ...(version ? { version } : {}),
      auth: state as any,
      logger: logger as any,
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: async (key: any) => sentMessages.get(key.id) || undefined
    });

    const rawSend = sock.sendMessage.bind(sock);
    sock.sendMessage = async (...args: any[]) => {
      const sent = await rawSend(...args);
      if (sent?.key?.id && sent.message) {
        sentMessages.set(sent.key.id, sent.message);
        if (sentMessages.size > 500) sentMessages.delete(sentMessages.keys().next().value);
      }
      return sent;
    };

    sock.ev.on('creds.update', saveCreds);
    let codeRequested = false;

    sock.ev.on('connection.update', async (update: any) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !state.creds.registered) {
        if (config.pairingMethod === 'qr') {
          qrcode.generate(qr, { small: true });
        } else if (!codeRequested) {
          codeRequested = true;
          try {
            const code = await sock.requestPairingCode(config.phoneNumber);
            console.log('\n========================================');
            console.log(`PAIRING CODE FOR DIORISMOS: ${code?.match(/.{1,4}/g)?.join('-') || code}`);
            console.log('WhatsApp > Linked devices > Link with phone number');
            console.log('========================================\n');
          } catch (err) {
            codeRequested = false;
            console.error('Failed to request pairing code:', err);
          }
        }
      }

      if (connection === 'open') {
        attempts = 0;
        status.connection = 'online';
        console.log('Diorismos is online.');
      }

      if (connection === 'close') {
        status.connection = 'reconnecting';
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log(`Connection closed (code ${code ?? 'unknown'}).`);
        sock.ev.removeAllListeners('messages.upsert');

        let delay = Math.min(2000 * 2 ** attempts++, 60000);
        if (code === DisconnectReason.restartRequired) delay = 500;
        if (code === DisconnectReason.connectionReplaced) delay = 60000;
        if (code === DisconnectReason.loggedOut) {
          console.log('Device was unlinked. Clearing the saved session, a new pairing code will follow.');
          await wipe();
          delay = 5000;
        }
        setTimeout(() => start().catch((err) => { console.error('Restart failed:', err); process.exit(1); }), delay);
      }
    });

    onSocket(sock);
  };

  await start();
}
