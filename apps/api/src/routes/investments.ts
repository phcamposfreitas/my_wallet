import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DB } from '../db.ts';
import { registerCrud } from '../crud.ts';
import { computePosition, type TradeInput } from '../portfolio.ts';
import { buildPortfolio, compareSnapshots, listSnapshots } from '../snapshots.ts';
import { importXpFiles } from '../importers/xp.ts';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data deve ser YYYY-MM-DD');

export const assetSchema = z.object({
  ticker: z.string().min(1).transform((s) => s.trim().toUpperCase()),
  name: z.string().nullish(),
  isin: z.string().nullish(),
  asset_class: z.enum(['acao', 'fii', 'etf', 'bdr', 'renda_fixa', 'tesouro', 'fundo', 'cripto', 'outro']),
  kind: z.string().nullish(),
  sector: z.string().nullish(),
  issuer: z.string().nullish(),
  maturity_date: date.nullish(),
  pays_cash: z.boolean().default(true),
  /** Fundos: CNPJ para buscar a cota diária na CVM. Guardado só com os dígitos. */
  cnpj: z
    .string()
    .transform((s) => s.replace(/\D/g, ''))
    .refine((s) => s.length === 14, 'CNPJ deve ter 14 dígitos')
    .nullish(),
});

/** Operações (notas de corretagem). Registro manual; a importação de notas vem depois. */
export const tradeSchema = z.object({
  account_id: z.number().int().positive(),
  asset_id: z.number().int().positive(),
  date,
  side: z.enum(['buy', 'sell']),
  quantity: z.number().positive(),
  price_cents: z.number().int().nonnegative(),
  fees_cents: z.number().int().nonnegative().default(0),
  notes: z.string().nullish(),
});

export const incomeSchema = z.object({
  account_id: z.number().int().positive(),
  asset_id: z.number().int().positive(),
  date,
  ex_date: date.nullish(),
  type: z.enum(['dividendo', 'jcp', 'rendimento_fii', 'rendimento_fundo', 'reembolso_evento', 'juros', 'amortizacao', 'outro']),
  amount_cents: z.number().int().positive(),
  base_quantity: z.number().positive().nullish(),
  value_per_unit: z.number().positive().nullish(),
  notes: z.string().nullish(),
});

class BadRequest extends Error {
  statusCode = 400;
}

export function investmentRoutes(app: FastifyInstance, db: DB) {
  registerCrud(app, db, { path: '/assets', table: 'assets', schema: assetSchema, orderBy: 'asset_class, ticker' });

  // --- Operações -----------------------------------------------------------
  // Garante que nenhuma venda deixe a posição negativa após inserir/editar/excluir.
  const tradesOf = db.prepare(
    'SELECT side, quantity, price_cents, fees_cents FROM trades WHERE asset_id = ? ORDER BY date, id',
  );
  const checkTrade = (row: Record<string, unknown>) => {
    try {
      computePosition(tradesOf.all(row.asset_id as number) as unknown as TradeInput[]);
    } catch (e) {
      throw new BadRequest((e as Error).message);
    }
  };
  app.get('/trades', async () =>
    db
      .prepare(
        `SELECT t.*, s.ticker, a.name AS account_name
         FROM trades t JOIN assets s ON s.id = t.asset_id JOIN accounts a ON a.id = t.account_id
         ORDER BY t.date DESC, t.id DESC`,
      )
      .all(),
  );
  registerCrud(app, db, { path: '/trades', table: 'trades', schema: tradeSchema, orderBy: 'date DESC', skipList: true, check: checkTrade });

  // --- Proventos -----------------------------------------------------------
  app.get('/income', async (req) => {
    const f = z
      .object({ from: date.optional(), to: date.optional(), asset_id: z.coerce.number().int().optional() })
      .parse(req.query);
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (f.from) (where.push('i.date >= ?'), args.push(f.from));
    if (f.to) (where.push('i.date <= ?'), args.push(f.to));
    if (f.asset_id) (where.push('i.asset_id = ?'), args.push(f.asset_id));
    return db
      .prepare(
        `SELECT i.*, s.ticker, s.asset_class FROM asset_income i JOIN assets s ON s.id = i.asset_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY i.date DESC, i.id DESC`,
      )
      .all(...args);
  });
  app.get('/income/monthly', async () =>
    db
      .prepare(
        `SELECT substr(date, 1, 7) AS month, type, SUM(amount_cents) AS amount_cents
         FROM asset_income GROUP BY month, type ORDER BY month`,
      )
      .all(),
  );
  // Proventos e dinheiro investido por mês, para o yield sobre o aportado. "Investido" é o saldo
  // acumulado no fim do mês de aportes + cashback − retiradas − envios ao exterior, ou seja, o
  // dinheiro que ficou nesta corretora (os proventos do exterior não entram em asset_income).
  // "Em renda fixa" é o acumulado de aplicações − resgates em Tesouro, fundos e CDB; o resto do
  // investido é tratado como ações e FIIs (inclui o caixa parado). Os proventos de renda variável
  // são os de ações, BDRs, ETFs e FIIs.
  app.get('/income/yield', async () => {
    const incomeRows = db
      .prepare(
        `SELECT substr(i.date, 1, 7) AS month, SUM(i.amount_cents) AS total,
           SUM(CASE WHEN a.asset_class IN ('acao', 'bdr', 'etf', 'fii') THEN i.amount_cents ELSE 0 END) AS rv
         FROM asset_income i JOIN assets a ON a.id = i.asset_id GROUP BY month`,
      )
      .all() as { month: string; total: number; rv: number }[];
    const income = new Map(incomeRows.map((r) => [r.month, r]));
    const fixed = new Map(
      (db
        .prepare(
          `SELECT substr(date, 1, 7) AS month, -SUM(amount_cents) AS total FROM account_movements
           WHERE kind IN ('aplicacao', 'resgate') AND product IN ('tesouro', 'fundo', 'cdb') GROUP BY month`,
        )
        .all() as { month: string; total: number }[]).map((r) => [r.month, r.total]),
    );
    const flows = new Map(
      (db
        .prepare(
          `SELECT substr(date, 1, 7) AS month, SUM(amount_cents) AS total FROM account_flows
           WHERE kind IN ('aporte', 'cashback', 'retirada', 'exterior') GROUP BY month`,
        )
        .all() as { month: string; total: number }[]).map((r) => [r.month, r.total]),
    );
    const known = [...income.keys(), ...flows.keys()].sort();
    if (!known.length) return [];
    const now = new Date().toISOString().slice(0, 7);
    const last = known[known.length - 1] > now ? known[known.length - 1] : now;
    const out: { month: string; income_cents: number; income_rv_cents: number; invested_cents: number; fixed_income_cents: number }[] = [];
    let invested = 0;
    let fixedIncome = 0;
    for (let y = Number(known[0].slice(0, 4)), m = Number(known[0].slice(5, 7)); ; m === 12 ? (y++, (m = 1)) : m++) {
      const month = `${y}-${String(m).padStart(2, '0')}`;
      invested += flows.get(month) ?? 0;
      fixedIncome += fixed.get(month) ?? 0;
      const inc = income.get(month);
      out.push({
        month,
        income_cents: inc?.total ?? 0,
        income_rv_cents: inc?.rv ?? 0,
        invested_cents: invested,
        fixed_income_cents: Math.max(0, fixedIncome),
      });
      if (month === last) break;
    }
    return out;
  });
  registerCrud(app, db, { path: '/income', table: 'asset_income', schema: incomeSchema, orderBy: 'date DESC', skipList: true });

  // --- Carteira (snapshots) ------------------------------------------------
  app.get('/portfolio', async () => buildPortfolio(db));
  app.get('/snapshots', async () => listSnapshots(db));
  app.get('/snapshots/compare', async (req, reply) => {
    const q = z.object({ from: z.coerce.number().int().optional(), to: z.coerce.number().int().optional() }).parse(req.query);
    const all = listSnapshots(db); // mais recente primeiro
    const to = q.to ?? all[0]?.id;
    const from = q.from ?? all.find((s) => s.id !== to)?.id;
    if (!from || !to) return reply.code(404).send({ error: 'São necessários ao menos dois snapshots' });
    return compareSnapshots(db, from, to);
  });

  app.get('/indicators', async () => db.prepare('SELECT * FROM indicators ORDER BY table_name, code').all());

  // --- Importação (conteúdo dos CSVs enviado pela interface) ----------------
  const importBody = z.object({ files: z.array(z.object({ name: z.string(), text: z.string() })).min(1) });
  app.post('/import/xp', { bodyLimit: 20 * 1024 * 1024 }, async (req) => importXpFiles(db, importBody.parse(req.body).files));
}
