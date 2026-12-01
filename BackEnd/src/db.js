import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { Prisma, PrismaClient } from '@prisma/client';
import { config } from './config.js';

/** Client Prisma dùng chung (live binding – được gán trong connectDb). */
export let prisma = null;
let embedded = null;

const PG_USER = 'taskflow';
const PG_PASSWORD = 'taskflow';
const DB_NAME = 'taskflow';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function canConnect(pg) {
  const c = pg.getPgClient('postgres', 'localhost');
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}

/**
 * PostgreSQL nhúng (gói embedded-postgres – binary PostgreSQL thật) cho môi trường phát triển/test.
 * Dữ liệu dev lưu ở BackEnd/.data/pg; bản ephemeral dùng thư mục tạm và bị xóa khi dừng.
 */
async function startEmbedded(ephemeral) {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const port = ephemeral ? await freePort() : config.pgPort;
  const databaseDir = ephemeral ? fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-pg-')) : path.join(config.dataDir, 'pg');
  const pg = new EmbeddedPostgres({
    databaseDir,
    port,
    user: PG_USER,
    password: PG_PASSWORD,
    persistent: !ephemeral,
    // UTF-8 + bộ locale builtin của PostgreSQL 17: so khớp không phân biệt hoa thường đúng với tiếng Việt
    initdbFlags: ['--encoding=UTF8', '--locale-provider=builtin', '--builtin-locale=C.UTF-8', '--locale=C'],
    onLog: () => {},
    onError: (e) => {
      if (!config.isTest) console.error('[db]', String(e?.message || e).trim());
    },
  });
  // node --watch có thể khởi động lại API trong khi PostgreSQL nhúng của lần trước vẫn chạy => dùng lại
  if (!ephemeral && (await canConnect(pg))) {
    console.log(`[db] Dùng lại PostgreSQL nhúng đang chạy ở cổng ${port}`);
  } else {
    if (!fs.existsSync(path.join(databaseDir, 'PG_VERSION'))) await pg.initialise();
    if (process.platform === 'win32') {
      // pg_ctl starts PostgreSQL with a restricted Windows token, including when
      // a terminal is elevated. Starting postgres.exe directly refuses that case.
      const { postgres } = await import('@embedded-postgres/windows-x64');
      const ctl = path.join(path.dirname(postgres), 'pg_ctl.exe');
      const log = path.join(databaseDir, 'server.log');
      const runCtl = async (operation, args, timeout) => {
        // The background server may inherit pipes from pg_ctl on Windows.
        const child = spawn(ctl, [operation, '-D', databaseDir, ...args], {
          windowsHide: true,
          stdio: 'ignore',
          signal: AbortSignal.timeout(timeout),
        });
        const [code] = await once(child, 'exit');
        if (code !== 0) throw new Error(`pg_ctl ${operation} thất bại (mã ${code}). Xem log: ${log}`);
      };
      // Crash recovery on Windows can take longer than pg_ctl's previous 30-second wait.
      await runCtl('start', ['-l', log, '-o', `-p ${port}`, '-w', '-t', '90'], 100000);
      embedded = {
        async stop() {
          await runCtl('stop', ['-m', 'fast', '-w', '-t', '30'], 40000);
          // Only ephemeral directories created above may be removed.
          if (ephemeral && path.dirname(databaseDir) === os.tmpdir() && path.basename(databaseDir).startsWith('taskflow-pg-')) {
            // Windows may keep a PostgreSQL file handle briefly after pg_ctl reports stop.
            await fs.promises.rm(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
          }
        },
      };
    } else {
      await pg.start();
      embedded = pg;
    }
  }
  const c = pg.getPgClient('postgres', 'localhost');
  await c.connect();
  const exists = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB_NAME]);
  if (!exists.rowCount) await c.query(`CREATE DATABASE ${DB_NAME}`);
  await c.end();
  if (!config.isTest) console.log(`[db] Dùng PostgreSQL nhúng tại localhost:${port}${ephemeral ? ' (tạm thời)' : ` – dữ liệu ở ${databaseDir}`}`);
  return `postgresql://${PG_USER}:${PG_PASSWORD}@localhost:${port}/${DB_NAME}`;
}

/** Áp dụng các migration trong prisma/migrations (idempotent). */
async function migrate(url) {
  const cli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  await promisify(execFile)(process.execPath, [cli, 'migrate', 'deploy'], {
    cwd: config.root,
    env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
  });
}

/**
 * Kết nối PostgreSQL. Có DATABASE_URL => dùng server PostgreSQL đó;
 * không có => tự chạy PostgreSQL nhúng. Luôn áp dụng migration trước khi phục vụ.
 */
export async function connectDb({ ephemeral = false } = {}) {
  const url = config.databaseUrl || (await startEmbedded(ephemeral));
  await migrate(url);
  prisma = new PrismaClient({
    datasourceUrl: url,
    omit: { user: { passwordHash: true } },
    // DB_DEBUG=1: phát sự kiện cho từng truy vấn để đo số truy vấn/độ trễ khi tối ưu
    ...(process.env.DB_DEBUG && { log: [{ emit: 'event', level: 'query' }] }),
  });
  await prisma.$connect();
  if (config.databaseUrl) {
    // DB ở xa (vd Supabase): mở sẵn vài kết nối để request đầu tiên không phải chờ bắt tay TLS
    await Promise.all(Array.from({ length: 4 }, () => prisma.$queryRaw`SELECT 1`));
    console.log('[db] Đã kết nối PostgreSQL');
  }
  return prisma;
}

/** Readiness: ném lỗi khi chưa kết nối hoặc database không trả lời. */
export async function pingDb() {
  if (!prisma) throw new Error('Chưa kết nối database');
  await prisma.$queryRaw`SELECT 1`;
}

export async function disconnectDb() {
  await prisma?.$disconnect();
  if (embedded) {
    await embedded.stop();
    embedded = null;
  }
}

// ---------- Tiện ích truy vấn ----------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isId = (v) => typeof v === 'string' && UUID_RE.test(v);

/** Trường người dùng công khai khi nhúng vào kết quả */
export const USER = { id: true, name: true, email: true, title: true };

/**
 * Thay id bằng bản ghi tương ứng (tương tự populate): hỗ trợ id đơn, mảng id
 * và đường dẫn lồng trong JSON như 'items.assignee', 'sections.refs'.
 * Id không còn tồn tại => null (id đơn) hoặc bị loại (mảng).
 */
export async function populate(rows, pathStr, model, select, db = prisma) {
  const list = Array.isArray(rows) ? rows : [rows];
  const parts = pathStr.split('.');
  const key = parts.pop();
  const holders = [];
  const walk = (obj, i, projectId) => {
    if (!obj || typeof obj !== 'object') return;
    if (i === parts.length) return holders.push({ obj, projectId });
    const v = obj[parts[i]];
    for (const x of Array.isArray(v) ? v : [v]) walk(x, i + 1, projectId);
  };
  for (const r of list) walk(r, 0, r?.project?.id ?? r?.project);
  const ids = new Set();
  for (const { obj } of holders) for (const v of [obj[key]].flat()) if (isId(v)) ids.add(v);
  const isTask = model === 'task';
  // Even when several projects share one batch, a task link belongs only to its own project.
  const projects = isTask ? [...new Set(holders.map((h) => h.projectId).filter(isId))] : [];
  const found = ids.size ? await db[model].findMany({
    where: { id: { in: [...ids] }, ...(isTask && { deletedAt: null, project: { in: projects } }) },
    select: { ...select, id: true, ...(isTask && { project: true }) },
  }) : [];
  const byId = new Map(found.map((row) => {
    const { project, ...fields } = row;
    return [row.id, { project, record: isTask && !select?.project ? fields : row }];
  }));
  for (const { obj, projectId } of holders) {
    const resolve = (id) => {
      const link = byId.get(id);
      if (isTask) return link?.project === projectId ? link?.record : null;
      return typeof id === 'string' ? link?.record : id;
    };
    const v = obj[key];
    if (Array.isArray(v)) obj[key] = v.map(resolve).filter(Boolean);
    else if (typeof v === 'string' || isTask) obj[key] = resolve(v) ?? null;
  }
  return rows;
}

/** Chạy song song nhiều populate trên cùng tập bản ghi: specs = [[path, model, select], …] */
export async function populateAll(rows, specs, db = prisma) {
  await Promise.all(specs.map(([p, model, select]) => populate(rows, p, model, select, db)));
  return rows;
}

/** Số thứ tự tăng dần nguyên tử (INSERT … ON CONFLICT) */
export async function nextSeq(name, db = prisma) {
  const [row] = await db.$queryRaw`
    INSERT INTO counters (name, seq) VALUES (${name}, 1)
    ON CONFLICT (name) DO UPDATE SET seq = counters.seq + 1
    RETURNING seq`;
  return row.seq;
}

/** Đếm theo nhóm, trả { [giá trị]: số lượng } */
export async function countBy(model, field, where, db = prisma) {
  const rows = await db[model].groupBy({ by: [field], where, _count: { _all: true } });
  return Object.fromEntries(rows.map((r) => [r[field], r._count._all]));
}

/** Tổng/đã xong của công việc con theo công việc cha */
export async function subtaskCounts(parentIds, db = prisma) {
  if (!parentIds.length) return {};
  const rows = await db.task.groupBy({ by: ['parent', 'status'], where: { parent: { in: parentIds }, deletedAt: null }, _count: { _all: true } });
  const out = {};
  for (const r of rows) {
    const s = (out[r.parent] ||= { total: 0, done: 0 });
    s.total += r._count._all;
    if (r.status === 'done') s.done += r._count._all;
  }
  return out;
}

/** Giá trị cho cột JSON có thể NULL */
export const jsonOrNull = (v) => (v === undefined ? undefined : v === null ? Prisma.DbNull : v);

export const isUniqueError = (e) => e?.code === 'P2002';

/** Tìm kiếm chứa chuỗi, không phân biệt hoa thường */
export const ilike = (s) => ({ contains: String(s), mode: 'insensitive' });
