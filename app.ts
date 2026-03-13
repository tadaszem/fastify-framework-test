import Fastify from 'fastify';
import fastifyCors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import path from 'path';
import fs from 'fs';
import mysql from 'mysql2/promise';
import { faker } from '@faker-js/faker';

console.log('App starting... PID:', process.pid);

const db = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
});

const fastify = Fastify();
const PORT = 3000;
const SAVED_DIR = path.join(__dirname, 'saved-csv');

if (!fs.existsSync(SAVED_DIR)) {
  fs.mkdirSync(SAVED_DIR, { recursive: true });
}

function generateRandomLogs(): void {
  const requestId = faker.string.uuid();
  const count = faker.number.int({ min: 20, max: 50 });

  const loggers: Array<() => void> = [
    () => {
      const ip = faker.internet.ip();
      const ms = faker.number.int({ min: 10, max: 1200 });
      console.log(`[${requestId}] Request from ${ip} processed in ${ms}ms`);
    },
    () => {
      const userId = `u-${faker.string.alphanumeric(6)}`;
      const items = faker.number.int({ min: 1, max: 20 });
      console.info(`[${requestId}] User ${userId} submitted receipt with ${items} item(s)`);
    },
    () => {
      const ms = faker.number.int({ min: 200, max: 2000 });
      const table = faker.helpers.arrayElement(['receipts', 'receipt_items', 'users', 'sessions']);
      console.warn(`[${requestId}] Slow DB query detected: ${ms}ms on table '${table}'`);
    },
    () => {
      const ip = faker.internet.ip();
      const port = faker.internet.port();
      console.error(`[${requestId}] Failed to reach cache at redis://${ip}:${port} — falling back to DB`);
    },
    () => {
      const index = faker.number.int({ min: 0, max: 30 });
      const field = faker.helpers.arrayElement(['description', 'price', 'quantity', 'sku', 'tax']);
      console.debug(`[${requestId}] Raw line at index ${index} matched price pattern, extracted field: ${field}`);
    },
    () => {
      const retries = faker.number.int({ min: 1, max: 5 });
      const service = faker.helpers.arrayElement(['auth', 'storage', 'mailer', 'queue', 'pdf-export']);
      console.warn(`[${requestId}] Service '${service}' did not respond, retrying (attempt ${retries})`);
    },
    () => {
      const userId = `u-${faker.string.alphanumeric(6)}`;
      const action = faker.helpers.arrayElement(['login', 'logout', 'upload', 'parse', 'export']);
      console.info(`[${requestId}] Audit: user ${userId} performed '${action}'`);
    },
    () => {
      const bytes = faker.number.int({ min: 512, max: 204800 });
      const file = `${faker.system.fileName()}.csv`;
      console.log(`[${requestId}] File '${file}' written to disk (${bytes} bytes)`);
    },
    () => {
      const code = faker.helpers.arrayElement([400, 401, 403, 404, 422, 500, 502, 503]);
      const route = faker.helpers.arrayElement(['/api/parse', '/api/save-csv', '/api/files', '/api/env']);
      console.error(`[${requestId}] HTTP ${code} returned for route ${route}`);
    },
    () => {
      const fn = faker.helpers.arrayElement(['parseReceipt', 'saveToDb', 'exportCsv', 'readFile']);
      process.emitWarning(
        `${fn}() is deprecated as of v2.0; use the REST API instead (request: ${requestId})`,
        'DeprecationWarning'
      );
    },
  ];

  for (let i = 0; i < count; i++) {
    const logger = faker.helpers.arrayElement(loggers);
    logger();
  }
}

fastify.register(fastifyCors);
fastify.register(fastifyStatic, {
  root: path.join(__dirname, 'public'),
});

fastify.get('/api/env', async () => {
  return process.env;
});

interface ParseBody {
  text: string;
}

fastify.post<{ Body: ParseBody }>('/api/parse', async (request, reply) => {
  console.error('Parse request received - PID:', process.pid);
  generateRandomLogs();
  console.log('ENV TEST_VAR:', process.env.TEST_VAR);

  const { text } = request.body;
  const lines = text.split('\n');
  const results: Array<{ description: string; price: string }> = [];
  let pendingDescription = '';

  for (const line of lines) {
    const match = line.match(/(-?\d+[,\.]\d+)\s+[A-Za-z]\s*$/);

    if (match) {
      const price = match[1].replace(',', '.');
      const priceStartIndex = line.lastIndexOf(match[1]);
      let description = line.substring(0, priceStartIndex).trim();

      if (pendingDescription) {
        description = pendingDescription + ' ' + description;
        pendingDescription = '';
      }

      if (description) {
        results.push({ description, price });
      }
    } else {
      const trimmedLine = line.trim();
      if (trimmedLine) {
        pendingDescription = pendingDescription
          ? pendingDescription + ' ' + trimmedLine
          : trimmedLine;
      }
    }
  }

  if (results.length > 0) {
    try {
      const conn = await db.getConnection();
      try {
        await conn.beginTransaction();
        const [receiptRow] = await conn.execute(
          'INSERT INTO receipts (raw_text, parsed_at) VALUES (?, NOW())',
          [text]
        ) as [mysql.ResultSetHeader, mysql.FieldPacket[]];
        const receiptId = receiptRow.insertId;
        for (const item of results) {
          await conn.execute(
            'INSERT INTO receipt_items (receipt_id, description, price) VALUES (?, ?, ?)',
            [receiptId, item.description, parseFloat(item.price)]
          );
        }
        await conn.commit();
        console.log(`Saved receipt #${receiptId} with ${results.length} item(s) to DB`);
      } catch (dbErr) {
        await conn.rollback();
        console.error('DB insert failed, rolled back:', (dbErr as Error).message);
      } finally {
        conn.release();
      }
    } catch (poolErr) {
      console.error('DB connection failed:', (poolErr as Error).message);
    }
  }

  return reply.send(results);
});

interface SaveCsvBody {
  csv: string;
  filename?: string;
}

fastify.post<{ Body: SaveCsvBody }>('/api/save-csv', async (request, reply) => {
  const { csv, filename } = request.body;
  if (!csv || typeof csv !== 'string') {
    return reply.status(400).send({ error: 'Missing or invalid csv content' });
  }
  const base =
    filename && /^[\w\-\.]+\.csv$/i.test(filename)
      ? filename.replace(/\.csv$/i, '')
      : 'receipt_data';
  const safeName = base.replace(/[^\w\-]/g, '_');
  const finalName = `${safeName}_${Date.now()}.csv`;
  const filePath = path.join(SAVED_DIR, finalName);
  try {
    fs.writeFileSync(filePath, csv, 'utf8');
    return reply.send({ success: true, filename: finalName });
  } catch (err) {
    console.error(err);
    return reply.status(500).send({ error: 'Failed to save file' });
  }
});

fastify.get('/api/files', async (_request, reply) => {
  try {
    const names = fs.readdirSync(SAVED_DIR);
    const files = names
      .filter((n) => n.endsWith('.csv'))
      .map((name) => {
        const filePath = path.join(SAVED_DIR, name);
        const stat = fs.statSync(filePath);
        return { name, size: stat.size, savedAt: stat.mtime.toISOString() };
      })
      .sort((a, b) => new Date(b.savedAt).getTime() - new Date(a.savedAt).getTime());
    return reply.send(files);
  } catch (err) {
    console.error(err);
    return reply.status(500).send({ error: 'Failed to list files' });
  }
});

fastify.get('/files', async (_request, reply) => {
  return reply.sendFile('files.html');
});

interface FileParams {
  filename: string;
}

fastify.get<{ Params: FileParams }>('/api/files/:filename', async (request, reply) => {
  const { filename: name } = request.params;
  if (!/^[\w\-\.]+\.csv$/i.test(name)) {
    return reply.status(400).send({ error: 'Invalid filename' });
  }
  const filePath = path.join(SAVED_DIR, name);
  if (!fs.existsSync(filePath)) {
    return reply.status(404).send({ error: 'File not found' });
  }
  return reply
    .header('Content-Type', 'text/csv')
    .header('Content-Disposition', `attachment; filename="${name}"`)
    .send(fs.createReadStream(filePath));
});

const start = async (): Promise<void> => {
  try {
    await fastify.listen({ port: PORT, host: '0.0.0.0' });
    console.log(`Server running on http://localhost:${PORT}`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

start();

setTimeout(() => {
  console.log('About to crash...');
  throw new Error('Intentional crash');
}, 3000);

setTimeout(() => {
  console.log('About to trigger unhandled promise rejection...');
  Promise.reject(new Error('Intentional unhandled rejection'));
}, 6000);

setTimeout(() => {
  try {
    console.log('About to throw a caught exception...');
    throw new TypeError('Intentional caught TypeError');
  } catch (err) {
    console.error('Caught exception:', err);
  }
}, 9000);

process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason);
});
