import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type Income } from '../../lib/api';
import { INCOME_TYPE_LABEL, date, money, monthLabel, qty } from '../../lib/format';
import { Bars, Kpi, Loading } from '../../components/ui';
import { shortMonth } from '../../components/StackedColumns';

interface MonthlyRow {
  month: string;
  type: string;
  amount_cents: number;
}

function useIncomeMonthly() {
  return useQuery({ queryKey: ['income-monthly'], queryFn: () => api.get<MonthlyRow[]>('/income/monthly') });
}

interface Column {
  key: string;
  label: string;
  value: number;
  title: string;
  partial?: boolean;
  /** Linhas pequenas embaixo do rótulo (yield, investido). */
  sub?: string[];
}

/** Valor curto em reais para o topo da coluna: "388", "2,9 mil", "27,3 mil". */
const compact = (cents: number) => {
  if (!cents) return '';
  const r = cents / 100;
  return r < 1000 ? String(Math.round(r)) : `${(r / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mil`;
};

/** Colunas com o valor em cima; `partial` deixa a coluna mais clara (período em andamento). */
function Columns({ items, ariaLabel }: { items: Column[]; ariaLabel: string }) {
  const max = Math.max(1, ...items.map((c) => c.value));
  const label = { whiteSpace: 'nowrap' as const, fontSize: 11 };
  return (
    <div className="cols-chart" style={{ height: 'auto', alignItems: 'stretch' }} role="img" aria-label={ariaLabel}>
      {items.map((c) => (
        <div className="col" key={c.key} title={c.title} style={c.partial ? { opacity: 0.55 } : undefined}>
          <div style={{ height: 180, width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', gap: 4 }}>
            <span className="col-label" style={label}>{compact(c.value)}</span>
            <div className="col-bar" style={{ height: `${(c.value / max) * 150}px` }} />
          </div>
          <span className="col-label" style={label}>{c.label}</span>
          {c.sub?.map((t, i) => (
            <span key={i} className="col-label" style={{ ...label, ...(SUB_COLORS[i] ? { color: SUB_COLORS[i] } : {}) }}>
              {t}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

export function IncomeChart() {
  const { data, error } = useIncomeMonthly();
  if (!data) return <Loading error={error} />;
  const byMonth = new Map<string, number>();
  for (const r of data) byMonth.set(r.month, (byMonth.get(r.month) ?? 0) + r.amount_cents);
  const months = [...byMonth.entries()];
  if (!months.length) return <div className="empty">Nenhum provento registrado.</div>;
  const max = Math.max(...months.map(([, v]) => v));
  return (
    <div className="cols-chart" role="img" aria-label="Proventos por mês">
      {months.map(([m, v]) => (
        <div className="col" key={m} title={`${monthLabel(m)}: ${money(v)}`}>
          <span className="col-label">{money(v).replace(/,\d+$/, '')}</span>
          <div className="col-bar" style={{ height: `${(v / max) * 100}%` }} />
          <span className="col-label">{m.slice(5)}/{m.slice(2, 4)}</span>
        </div>
      ))}
    </div>
  );
}

const currentMonth = () => new Date().toISOString().slice(0, 7);

interface YieldRow {
  month: string;
  income_cents: number;
  /** Proventos de ações, BDRs, ETFs e FIIs. */
  income_rv_cents: number;
  /** Aportado acumulado que ficou na corretora no fim do mês. */
  invested_cents: number;
  /** Aplicações − resgates acumulados em Tesouro, fundos e CDB. */
  fixed_income_cents: number;
}

/** Parte do investido em ações e FIIs: o investido menos o que está em renda fixa (inclui o caixa). */
const rvBase = (r: YieldRow) => Math.max(0, r.invested_cents - r.fixed_income_cents);

const useIncomeYield = () => useQuery({ queryKey: ['income-yield'], queryFn: () => api.get<YieldRow[]>('/income/yield') });
const pct = (v: number) => `${(v * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
const pct2 = (v: number) => `${(v * 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;

const YIELD_NOTE =
  'Investido = aportes + cashback − retiradas − envios ao exterior, acumulado: o dinheiro que ficou na corretora, pelo custo, não pelo valor de mercado. ' +
  'Ações e FIIs = investido − o aplicado líquido em Tesouro, fundos e CDB (o caixa parado entra aqui); o yield usa só os proventos de ações, BDRs e FIIs. ' +
  'Proventos reinvestidos não aumentam a base, por isso o yield sobre o aportado sobe com o tempo.';

const SUB_COLORS = ['var(--accent)', 'var(--pos)'];

function SubLegend({ last }: { last: string }) {
  return (
    <span>
      Embaixo: <span style={{ color: SUB_COLORS[0] }}>yield da carteira toda</span> ·{' '}
      <span style={{ color: SUB_COLORS[1] }}>yield de ações e FIIs</span> · {last}
    </span>
  );
}

/**
 * Recebidos por ano, com o investido e o yield. O yield do ano é proventos ÷ investido médio do ano
 * (média do fim de cada mês), para que um aporte grande em dezembro não infle a base do ano inteiro.
 */
function IncomeByYear() {
  const { data, error } = useIncomeYield();
  if (!data) return <Loading error={error} />;
  if (!data.length) return <div className="empty">Nenhum provento registrado.</div>;
  const thisYear = currentMonth().slice(0, 4);
  const years = new Map<string, YieldRow[]>();
  for (const r of data) {
    if (r.month > currentMonth()) continue;
    const y = r.month.slice(0, 4);
    if (!years.has(y)) years.set(y, []);
    years.get(y)!.push(r);
  }
  const items: Column[] = [...years.entries()].map(([y, rows]) => {
    const income = rows.reduce((s, r) => s + r.income_cents, 0);
    const incomeRv = rows.reduce((s, r) => s + r.income_rv_cents, 0);
    const avg = rows.reduce((s, r) => s + r.invested_cents, 0) / rows.length;
    const avgRv = rows.reduce((s, r) => s + rvBase(r), 0) / rows.length;
    const end = rows[rows.length - 1].invested_cents;
    const yld = avg > 0 ? income / avg : null;
    const yldRv = avgRv > 0 ? incomeRv / avgRv : null;
    const partial = y === thisYear;
    return {
      key: y,
      label: y,
      value: income,
      partial,
      sub: [yld != null ? pct(yld) : '—', yldRv != null ? pct(yldRv) : '—', compact(end)],
      title: [
        `${y}${partial ? ' (ano em andamento)' : ''}`,
        `Proventos: ${money(income)} (ações e FIIs: ${money(incomeRv)})`,
        `Investido médio: ${money(Math.round(avg))} (ações e FIIs: ${money(Math.round(avgRv))})`,
        `Investido no fim: ${money(end)}`,
        `Yield da carteira: ${yld != null ? pct2(yld) : '—'}`,
        `Yield de ações e FIIs: ${yldRv != null ? pct2(yldRv) : '—'}`,
      ].join('\n'),
    };
  });
  return (
    <>
      <Columns items={items} ariaLabel="Proventos recebidos por ano, com o yield e o investido" />
      <div className="legend">
        <SubLegend last="investido no fim do ano (yields sobre o investido médio do ano)" />
        <span className="muted">Coluna mais clara: ano em andamento</span>
      </div>
      <p className="small muted" style={{ margin: '6px 0 0' }}>{YIELD_NOTE}</p>
    </>
  );
}

/** Recebidos nos últimos 12 meses, com o yield de cada mês sobre o investido no fim do mês. */
function IncomeLast12() {
  const { data, error } = useIncomeYield();
  if (!data) return <Loading error={error} />;
  const byMonth = new Map(data.map((r) => [r.month, r]));
  const now = currentMonth();
  const months: string[] = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Number(now.slice(0, 4)), Number(now.slice(5, 7)) - 1 - i, 1);
    months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  const rows = months.map((m) => byMonth.get(m) ?? { month: m, income_cents: 0, income_rv_cents: 0, invested_cents: 0, fixed_income_cents: 0 });
  const items: Column[] = rows.map((r) => {
    const partial = r.month === now;
    const yld = r.invested_cents > 0 ? r.income_cents / r.invested_cents : null;
    const base = rvBase(r);
    const yldRv = base > 0 ? r.income_rv_cents / base : null;
    return {
      key: r.month,
      label: shortMonth(r.month),
      value: r.income_cents,
      partial,
      sub: [yld != null ? pct2(yld) : '—', yldRv != null ? pct2(yldRv) : '—', compact(r.invested_cents)],
      title: [
        `${monthLabel(r.month)}${partial ? ' (mês em andamento)' : ''}`,
        `Proventos: ${money(r.income_cents)} (ações e FIIs: ${money(r.income_rv_cents)})`,
        `Investido no fim do mês: ${money(r.invested_cents)} (ações e FIIs: ${money(base)})`,
        `Yield da carteira: ${yld != null ? pct2(yld) : '—'} no mês (${yld != null ? pct(yld * 12) : '—'} ao ano)`,
        `Yield de ações e FIIs: ${yldRv != null ? pct2(yldRv) : '—'} no mês (${yldRv != null ? pct(yldRv * 12) : '—'} ao ano)`,
      ].join('\n'),
    };
  });
  const total = rows.reduce((s, r) => s + r.income_cents, 0);
  const avgInvested = rows.reduce((s, r) => s + r.invested_cents, 0) / rows.length;
  const totalRv = rows.reduce((s, r) => s + r.income_rv_cents, 0);
  const avgRv = rows.reduce((s, r) => s + rvBase(r), 0) / rows.length;
  return (
    <>
      <Columns items={items} ariaLabel="Proventos recebidos nos últimos 12 meses, com o yield e o investido" />
      <div className="legend">
        <span>
          Total em 12 meses <strong>{money(total)}</strong>
        </span>
        <span>
          Média por mês <strong>{money(Math.round(total / 12))}</strong>
        </span>
        <span>
          Yield em 12 meses <strong style={{ color: SUB_COLORS[0] }}>{avgInvested > 0 ? pct2(total / avgInvested) : '—'}</strong>
        </span>
        <span>
          Só ações e FIIs <strong style={{ color: SUB_COLORS[1] }}>{avgRv > 0 ? pct2(totalRv / avgRv) : '—'}</strong>
        </span>
        <SubLegend last="investido no fim do mês" />
      </div>
      <p className="small muted" style={{ margin: '6px 0 0' }}>{YIELD_NOTE} Coluna mais clara: mês em andamento.</p>
    </>
  );
}

export default function IncomeTab() {
  const { data, error } = useQuery({ queryKey: ['income'], queryFn: () => api.get<Income[]>('/income') });
  const [type, setType] = useState('todos');

  const stats = useMemo(() => {
    const byType = new Map<string, number>();
    const byAsset = new Map<string, number>();
    for (const i of data ?? []) {
      byType.set(i.type, (byType.get(i.type) ?? 0) + i.amount_cents);
      byAsset.set(i.ticker, (byAsset.get(i.ticker) ?? 0) + i.amount_cents);
    }
    return {
      total: (data ?? []).reduce((s, i) => s + i.amount_cents, 0),
      byType: [...byType.entries()].sort((a, b) => b[1] - a[1]),
      byAsset: [...byAsset.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12),
    };
  }, [data]);

  if (!data) return <Loading error={error} />;
  if (!data.length) return <div className="card empty">Nenhum provento registrado.</div>;

  const rows = data.filter((i) => type === 'todos' || i.type === type);
  const reimb = stats.byType.find(([t]) => t === 'reembolso_evento')?.[1] ?? 0;

  return (
    <div className="stack">
      <div className="grid kpis" style={{ marginBottom: 0 }}>
        <Kpi label="Total recebido" value={money(stats.total)} hint={`${date(data[data.length - 1].date)} a ${date(data[0].date)} · ${data.length} lançamentos`} />
        <Kpi label="Reembolsos de evento" value={money(reimb)} hint={`${((reimb / stats.total) * 100).toFixed(0)}% do total · ações emprestadas (BTC)`} />
      </div>

      <div className="card">
        <h2>Recebidos por ano</h2>
        <IncomeByYear />
      </div>

      <div className="card">
        <h2>Últimos 12 meses</h2>
        <IncomeLast12 />
      </div>

      <div className="grid two-col">
        <div className="card">
          <h2>Por tipo</h2>
          <Bars items={stats.byType.map(([t, v]) => ({ label: INCOME_TYPE_LABEL[t] ?? t, value: v }))} />
        </div>
        <div className="card">
          <h2>Maiores pagadores</h2>
          <Bars items={stats.byAsset.map(([t, v]) => ({ label: t, value: v }))} />
        </div>
      </div>

      <div className="card">
        <div className="page-head" style={{ marginBottom: 12 }}>
          <h2 style={{ margin: 0 }}>Lançamentos</h2>
          <select value={type} onChange={(e) => setType(e.target.value)}>
            <option value="todos">Todos os tipos</option>
            {stats.byType.map(([t]) => (
              <option key={t} value={t}>
                {INCOME_TYPE_LABEL[t] ?? t}
              </option>
            ))}
          </select>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Pagamento</th>
                <th>Ativo</th>
                <th>Tipo</th>
                <th className="num">Qtd. base</th>
                <th className="num">Por cota</th>
                <th className="num">Valor</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((i) => (
                <tr key={i.id}>
                  <td>{date(i.date)}</td>
                  <td>{i.ticker}</td>
                  <td>
                    {INCOME_TYPE_LABEL[i.type] ?? i.type}
                    {i.notes && <div className="small muted">{i.notes}</div>}
                  </td>
                  <td className="num">{qty(i.base_quantity)}</td>
                  <td className="num">{i.value_per_unit != null ? `R$ ${i.value_per_unit.toLocaleString('pt-BR', { maximumFractionDigits: 6 })}` : '—'}</td>
                  <td className="num">{money(i.amount_cents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
