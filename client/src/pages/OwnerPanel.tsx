import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  ApiError,
  downloadFile,
  printPdf,
  type AboutInfo,
  type ApiUser,
  type AppNotification,
  type DashboardData,
  type EffectiveModule,
  type InvoiceDocument,
  type ReportResult,
  type SeriesResponse,
} from '../api';
import { offlineQueue } from '../offline';
import { applyServiceWorkerUpdate, isOnline, onConnectivityChange, subscribePush } from '../pwa';
import {
  ErrorState,
  IconBusiness,
  IconDesign,
  IconModules,
  IconOverview,
  IconSettings,
  IconUsers,
  Shell,
  Spinner,
} from '../components/ui';
import { BarRowChart, LineChart, shortDate } from '../components/charts';
import { formatDate, formatNumber, type Lang } from '../i18n';

interface OwnerOverview {
  tenant: { id: number; name: string; slug: string; status: string; created_at: string } | null;
  stats: { users: number; activeSessions: number };
}

type Tab = 'overview' | 'dashboard' | 'modules' | 'reports' | 'invoices' | 'about';
type QuickKind = 'sale' | 'purchase' | 'return' | 'expense' | 'trading';

/** Reference-style pastel accents per module category. */
const PASTEL_BY_CAT: Record<string, string> = {
  core: 'var(--pastel-mint)',
  trade: 'var(--pastel-blue)',
  parties: 'var(--pastel-lavender)',
  finance: 'var(--pastel-yellow)',
  people: 'var(--pastel-lavender)',
  service: 'var(--pastel-pink)',
  insight: 'var(--pastel-blue)',
  system: 'var(--pastel-gray)',
};

function iconForCat(cat: string) {
  switch (cat) {
    case 'core':
      return <IconModules />;
    case 'trade':
      return <IconBusiness />;
    case 'parties':
    case 'people':
      return <IconUsers />;
    case 'finance':
    case 'insight':
      return <IconOverview />;
    case 'service':
      return <IconDesign />;
    default:
      return <IconSettings />;
  }
}

const TODAY = (): string => new Date().toISOString().slice(0, 10);

function num(v: string | number | undefined): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/* ------------------------------------------------------------------ */
/* Quick actions: real API writes straight from the dashboard          */
/* ------------------------------------------------------------------ */

function QuickEntry({
  kind,
  t,
  lang,
  onDone,
  onClose,
  onSessionExpired,
}: {
  kind: QuickKind;
  t: (k: string) => string;
  lang: Lang;
  onDone: (msg: string) => void;
  onClose: () => void;
  onSessionExpired: () => void;
}) {
  const [products, setProducts] = useState<{ id: number; name: string; retailPrice?: string }[]>([]);
  const [suppliers, setSuppliers] = useState<{ id: number; name: string }[]>([]);
  const [categories, setCategories] = useState<{ id: number; name: string }[]>([]);
  const [shops, setShops] = useState<{ id: number; name: string }[]>([]);
  const [sales, setSales] = useState<{ id: number; saleNo: number; date: string; total: string }[]>([]);
  const [returnLines, setReturnLines] = useState<
    { saleLineId: number; productId: number | null; unitPrice: string; returnable: number; productName: string | null }[]
  >([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [productId, setProductId] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [shopId, setShopId] = useState('');
  const [saleId, setSaleId] = useState('');
  const [returnLineId, setReturnLineId] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [price, setPrice] = useState('');
  const [paymentMode, setPaymentMode] = useState<'cash' | 'credit'>('cash');
  const [description, setDescription] = useState('');
  const [reason, setReason] = useState('customer request');
  const [tradeType, setTradeType] = useState('buy_resell');

  useEffect(() => {
    const load = async () => {
      try {
        if (kind === 'sale' || kind === 'purchase' || kind === 'trading' || kind === 'return') {
          const p = await api.listProducts();
          setProducts(p.products);
        }
        if (kind === 'purchase') setSuppliers((await api.listSuppliers()).suppliers);
        if (kind === 'expense') setCategories((await api.listExpenseCategories()).categories);
        if (kind === 'trading') setShops((await api.listShops()).shops);
        if (kind === 'return') setSales((await api.listSales()).sales);
      } catch (e) {
        const err = e as ApiError;
        if (err.status === 401) onSessionExpired();
        else setError(err.code);
      }
    };
    void load();
  }, [kind, onSessionExpired]);

  const loadReturnLines = useCallback(
    async (sid: number) => {
      try {
        const r = await api.returnableLines(sid);
        setReturnLines(r.lines.filter((l) => l.returnable > 0));
      } catch {
        setReturnLines([]);
      }
    },
    [],
  );

  const submit = async () => {
    setError(null);
    setBusy(true);
    try {
      const qty = Math.max(1, Number(quantity) || 1);
      if (kind === 'sale') {
        if (!productId || !price) throw new ApiError(400, 'invalid_form');
        const saleLine = { productId: Number(productId), quantity: qty, unitPrice: price };
        if (!isOnline()) {
          // offline draft — queued for controlled sync, NOT a confirmed sale
          offlineQueue.enqueue('sale', { date: TODAY(), paymentMode, lines: [saleLine] });
          onDone(t('offlineDraftSaved'));
          return;
        }
        const r = await api.createSale({
          date: TODAY(),
          paymentMode,
          lines: [saleLine],
        });
        // invoice auto-generates server-side; open the print dialog when enabled
        try {
          const gen = await api.invoiceGenerate({ docType: 'sales_invoice', ref: r.saleId });
          if (gen.autoPrint) await printPdf(`/api/invoices/documents/sales_invoice/${r.saleId}`);
        } catch {
          /* invoice generation is best-effort from the UI */
        }
        onDone(`${t('quickSale')} #${r.saleNo} · ${r.total}`);
      } else if (kind === 'purchase') {
        if (!productId || !supplierId || !price) throw new ApiError(400, 'invalid_form');
        const r = await api.createPurchase({
          date: TODAY(),
          supplierId: Number(supplierId),
          currency: 'AFN',
          payment: { mode: paymentMode },
          lines: [{ productId: Number(productId), quantity: qty, unitCost: price }],
        });
        onDone(`${t('quickPurchase')} #${r.purchaseNo} · ${r.total}`);
      } else if (kind === 'expense') {
        if (!categoryId || !price || !description.trim()) throw new ApiError(400, 'invalid_form');
        const r = await api.createExpense({
          date: TODAY(),
          categoryId: Number(categoryId),
          amount: price,
          currency: 'AFN',
          description: description.trim(),
        });
        onDone(`${t('quickExpense')} #${r.id}`);
      } else if (kind === 'return') {
        const line = returnLines.find((l) => String(l.saleLineId) === returnLineId);
        if (!saleId || !line) throw new ApiError(400, 'invalid_form');
        const r = await api.createReturn({
          saleId: Number(saleId),
          date: TODAY(),
          lines: [
            {
              saleLineId: line.saleLineId,
              productId: line.productId,
              quantity: Math.min(qty, line.returnable),
              unitPrice: line.unitPrice,
            },
          ],
          reason: reason.trim() || 'customer request',
          settlement: 'credit_note',
        });
        onDone(`${t('quickReturn')} #${r.returnNo} · ${r.total}`);
      } else if (kind === 'trading') {
        if (!productId || !shopId || !price) throw new ApiError(400, 'invalid_form');
        const r = await api.createTrade({
          tradeType,
          shopId: Number(shopId),
          tradeDate: TODAY(),
          productId: Number(productId),
          quantity: qty,
          unitCost: price,
        });
        onDone(`${t('quickTrading')} #${r.tradeNo}`);
      }
      onClose();
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 401) onSessionExpired();
      else setError(err.code === 'invalid_form' ? 'unexpectedError' : err.code);
    } finally {
      setBusy(false);
    }
  };

  const field = { className: 'input', style: { width: '100%' } } as const;
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <strong>{t(`quick${kind.charAt(0).toUpperCase()}${kind.slice(1)}`)}</strong>
        <button className="btn btn-ghost" onClick={onClose}>
          {t('cancel')}
        </button>
      </div>
      {error && <p style={{ color: 'var(--danger, #c0392b)' }}>{t(error)}</p>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10, marginTop: 10 }}>
        {(kind === 'sale' || kind === 'purchase' || kind === 'trading' || kind === 'return') && kind !== 'return' && (
          <label>
            {t('product')}
            <select {...field} value={productId} onChange={(e) => setProductId(e.target.value)}>
              <option value="">—</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {kind === 'purchase' && (
          <label>
            {t('supplier')}
            <select {...field} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">—</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {kind === 'expense' && (
          <label>
            {t('category')}
            <select {...field} value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">—</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {kind === 'trading' && (
          <label>
            {t('quickTrading')}
            <select {...field} value={shopId} onChange={(e) => setShopId(e.target.value)}>
              <option value="">—</option>
              {shops.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {kind === 'return' && (
          <>
            <label>
              {t('sale')}
              <select
                {...field}
                value={saleId}
                onChange={(e) => {
                  setSaleId(e.target.value);
                  setReturnLineId('');
                  if (e.target.value) void loadReturnLines(Number(e.target.value));
                }}
              >
                <option value="">—</option>
                {sales.map((s) => (
                  <option key={s.id} value={s.id}>
                    #{s.saleNo} · {s.date}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('product')}
              <select {...field} value={returnLineId} onChange={(e) => setReturnLineId(e.target.value)}>
                <option value="">—</option>
                {returnLines.map((l) => (
                  <option key={l.saleLineId} value={l.saleLineId}>
                    {l.productName ?? l.saleLineId} ({l.returnable})
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('reason')}
              <input {...field} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
          </>
        )}
        {kind === 'trading' && (
          <label>
            {t('docType')}
            <select {...field} value={tradeType} onChange={(e) => setTradeType(e.target.value)}>
              <option value="buy_resell">buy_resell</option>
              <option value="supply_out">supply_out</option>
              <option value="direct_delivery">direct_delivery</option>
              <option value="commission_sale">commission_sale</option>
            </select>
          </label>
        )}
        {kind !== 'return' && (
          <>
            <label>
              {t('quantity')}
              <input {...field} type="number" min={1} value={quantity} onChange={(e) => setQuantity(e.target.value)} />
            </label>
            <label>
              {kind === 'purchase' || kind === 'trading' ? t('unitCostLabel') : kind === 'expense' ? t('amount') : t('unitPriceLabel')}
              <input {...field} value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0" />
            </label>
          </>
        )}
        {(kind === 'sale' || kind === 'purchase') && (
          <label>
            {t('paymentMode')}
            <select
              {...field}
              value={paymentMode}
              onChange={(e) => setPaymentMode(e.target.value as 'cash' | 'credit')}
            >
              <option value="cash">{t('cash')}</option>
              <option value="credit">{t('credit')}</option>
            </select>
          </label>
        )}
        {kind === 'expense' && (
          <label>
            {t('description')}
            <input {...field} value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
        )}
      </div>
      <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
        <button className="btn" onClick={() => void submit()} disabled={busy}>
          {t('submit')}
        </button>
      </div>
      <p style={{ color: 'var(--text-muted)', fontSize: '0.75rem', marginTop: 8 }}>
        {lang === 'en' ? 'Amounts in functional currency (AFN)' : 'مبالغ به واحد پول عملیاتی'}
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Dashboard tab                                                       */
/* ------------------------------------------------------------------ */

function DashboardTab({
  t,
  lang,
  onSessionExpired,
}: {
  t: (k: string) => string;
  lang: Lang;
  onSessionExpired: () => void;
}) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [series, setSeries] = useState<SeriesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [granularity, setGranularity] = useState<'daily' | 'weekly' | 'monthly' | 'yearly'>('daily');
  const [from, setFrom] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 29);
    return d.toISOString().slice(0, 10);
  });
  const [to, setTo] = useState(TODAY);
  const [quick, setQuick] = useState<QuickKind | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api
      .dashboard()
      .then(setData)
      .catch((e: ApiError) => {
        if (e.status === 401) onSessionExpired();
        else setError(e.code);
      });
  }, [onSessionExpired]);

  const loadSeries = useCallback(() => {
    api
      .dashboardSeries(`granularity=${granularity}&from=${from}&to=${to}`)
      .then(setSeries)
      .catch((e: ApiError) => {
        if (e.status === 401) onSessionExpired();
      });
  }, [granularity, from, to, onSessionExpired]);

  useEffect(load, [load]);
  useEffect(loadSeries, [loadSeries]);

  if (error) return <ErrorState message={t(error === 'module_unavailable' ? 'reports' : error)} onRetry={load} />;
  if (!data) return <Spinner label={t('loading')} />;

  const money = (v: string) => `${formatNumber(lang, num(v))} ${data.currency}`;
  const kpis: { label: string; value: string; hint?: string }[] = [
    { label: t('todaySales'), value: money(data.today.sales), hint: String(data.today.salesCount) },
    { label: t('todayPurchases'), value: money(data.today.purchases), hint: String(data.today.purchaseCount) },
    { label: t('grossProfit'), value: money(data.today.grossProfit) },
    { label: t('netProfit'), value: money(data.netProfit) },
    { label: t('expensesLabel'), value: money(data.today.expenses) },
    { label: t('cashBank'), value: money(data.balances.cashBank) },
    { label: t('inventoryValue'), value: money(data.balances.inventoryValue) },
    { label: t('receivables'), value: money(data.balances.receivables) },
    { label: t('payables'), value: money(data.balances.payables) },
    { label: t('capitalLabel'), value: money(data.balances.capital) },
    { label: t('drawingsLabel'), value: money(data.balances.drawings) },
    { label: t('overdueDebts'), value: `${money(data.overdue.receivables)} / ${money(data.overdue.payables)}` },
  ];

  const pendingCards = [
    { label: t('pendingRepairs'), value: String(data.pending.repairs) },
    {
      label: t('pendingInterStore'),
      value: `${data.pending.interStoreCount} · ${money(data.pending.interStoreReceivable)}`,
    },
    {
      label: t('upcomingSalaries'),
      value: data.upcoming.salaries.count
        ? `${data.upcoming.salaries.count} · ${money(data.upcoming.salaries.total)}`
        : t('noneYet'),
    },
    {
      label: t('upcomingRent'),
      value: data.upcoming.rent.count ? `${data.upcoming.rent.count} · ${money(data.upcoming.rent.total)}` : t('noneYet'),
    },
  ];

  const quickKinds: QuickKind[] = ['sale', 'purchase', 'return', 'expense', 'trading'];
  const quickLabels: Record<QuickKind, string> = {
    sale: t('quickSale'),
    purchase: t('quickPurchase'),
    return: t('quickReturn'),
    expense: t('quickExpense'),
    trading: t('quickTrading'),
  };
  const QUICK_CHIP: Record<QuickKind, string> = {
    sale: 'chip-blue',
    purchase: 'chip-yellow',
    return: 'chip-lavender',
    expense: 'chip-pink',
    trading: 'chip-mint',
  };

  const salesSeries = series?.points.map((p) => num(p.sales)) ?? [];
  const gpSeries = series?.points.map((p) => num(p.grossProfit)) ?? [];
  const purchaseSeries = series?.points.map((p) => num(p.purchases)) ?? [];
  const expenseSeries = series?.points.map((p) => num(p.expenses)) ?? [];
  const bucketLabels = series?.points.map((p) => shortDate(lang, p.bucket.length === 10 ? p.bucket : `${p.bucket.slice(0, 7)}-01`)) ?? [];

  const expenseByBucket = series
    ? series.points.filter((p) => num(p.expenses) !== 0).map((p) => ({ label: shortDate(lang, p.bucket.length === 10 ? p.bucket : `${p.bucket.slice(0, 7)}-01`), value: num(p.expenses) }))
    : [];

  return (
    <>
      <div className="stats-grid">
        {kpis.map((k) => (
          <div className="card stat-card" key={k.label}>
            <div className="stat-value" style={{ fontSize: '1.05rem' }}>
              {k.value}
            </div>
            <div className="stat-label">
              {k.label}
              {k.hint ? ` · ${k.hint}` : ''}
            </div>
          </div>
        ))}
      </div>

      <div className="stats-grid">
        {pendingCards.map((k) => (
          <div className="card stat-card" key={k.label}>
            <div className="stat-value" style={{ fontSize: '0.95rem' }}>
              {k.value}
            </div>
            <div className="stat-label">{k.label}</div>
          </div>
        ))}
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>{t('quickActions')}</h2>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {quickKinds.map((k) => (
            <button
              key={k}
              className={`chip ${QUICK_CHIP[k]}`}
              onClick={() => setQuick(quick === k ? null : k)}
              aria-pressed={quick === k}
            >
              {quickLabels[k]}
            </button>
          ))}
        </div>
        {flash && (
          <p style={{ color: 'var(--primary)', marginTop: 10 }} role="status">
            {flash} ✓
          </p>
        )}
        {quick && (
          <QuickEntry
            kind={quick}
            t={t}
            lang={lang}
            onSessionExpired={onSessionExpired}
            onDone={(m) => {
              setFlash(m);
              load();
            }}
            onClose={() => setQuick(null)}
          />
        )}
      </div>

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <h2 style={{ margin: 0, fontSize: '1.05rem' }}>{t('chartsTitle')}</h2>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ fontSize: '0.8rem' }}>
              {t('fromDate')}
              <input type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label style={{ fontSize: '0.8rem' }}>
              {t('toDate')}
              <input type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} />
            </label>
            <label style={{ fontSize: '0.8rem' }}>
              {t('granularity')}
              <select
                className="input"
                value={granularity}
                onChange={(e) => setGranularity(e.target.value as typeof granularity)}
              >
                <option value="daily">{t('daily')}</option>
                <option value="weekly">{t('weekly')}</option>
                <option value="monthly">{t('monthly')}</option>
                <option value="yearly">{t('yearly')}</option>
              </select>
            </label>
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16, marginTop: 12 }}>
          <div>
            <div style={{ fontSize: '0.8rem', fontWeight: 700 }}>{t('salesChart')}</div>
            <LineChart points={salesSeries} ariaLabel={t('salesChart')} />
            <div style={{ fontSize: '0.8rem', fontWeight: 700, marginTop: 8 }}>{t('purchasesChart')}</div>
            <LineChart points={purchaseSeries} ariaLabel={t('purchasesChart')} color="var(--accent)" />
          </div>
          <div>
            <div style={{ fontSize: '0.8rem', fontWeight: 700 }}>{t('grossProfit')}</div>
            <LineChart points={gpSeries} ariaLabel={t('grossProfit')} />
            <div style={{ fontSize: '0.8rem', fontWeight: 700, marginTop: 8 }}>{t('expensesChart')}</div>
            {expenseByBucket.length > 0 ? (
              <BarRowChart data={expenseByBucket.slice(0, 12)} ariaLabel={t('expensesChart')} />
            ) : (
              <LineChart points={expenseSeries} ariaLabel={t('expensesChart')} color="#e67e22" />
            )}
          </div>
        </div>
        {bucketLabels.length > 0 && (
          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 6 }}>
            {bucketLabels[0]} → {bucketLabels[bucketLabels.length - 1]}
          </div>
        )}
      </div>

      {data.lowStock.length > 0 && (
        <div className="card">
          <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>{t('lowStock')}</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t('product')}</th>
                  <th>{t('onHand')}</th>
                  <th>{t('minStock')}</th>
                </tr>
              </thead>
              <tbody>
                {data.lowStock.map((p) => (
                  <tr key={p.productId}>
                    <td>
                      {p.code} · {p.name}
                    </td>
                    <td>{formatNumber(lang, p.onHand)}</td>
                    <td>{formatNumber(lang, p.minStock)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Reports tab                                                         */
/* ------------------------------------------------------------------ */

/** Open a print-friendly window with the report table (browser print dialog). */
function printReport(result: ReportResult, t: (k: string) => string): void {
  const win = window.open('', '_blank', 'width=960,height=720');
  if (!win) return;
  const esc = (v: unknown): string =>
    String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  const head = result.columns.map((c) => `<th>${esc(c.label)}</th>`).join('');
  const body = result.rows
    .map((r) => `<tr>${result.columns.map((c) => `<td>${esc(r[c.key])}</td>`).join('')}</tr>`)
    .join('');
  const totals = result.totals
    ? `<p style="font-weight:700">${esc(t('totals'))}: ${Object.entries(result.totals)
        .map(([k, v]) => `${esc(k)} = ${esc(v)}`)
        .join(' · ')}</p>`
    : '';
  win.document.write(
    `<!doctype html><html><head><meta charset="utf-8"><title>${esc(result.title)}</title>` +
      `<style>body{font-family:sans-serif;padding:18px}table{border-collapse:collapse;width:100%}` +
      `th,td{border:1px solid #ccc;padding:4px 6px;font-size:12px;text-align:left}` +
      `th{background:#f2f2f2}</style></head><body>` +
      `<h2>${esc(result.title)}</h2><table><thead><tr>${head}</tr></thead>` +
      `<tbody>${body}</tbody></table>${totals}</body></html>`,
  );
  win.document.close();
  win.focus();
  setTimeout(() => win.print(), 250);
}

const REPORT_ORDER = [
  'sales', 'purchases', 'returns', 'profit',
  'income-statement', 'balance-sheet', 'trial-balance', 'general-ledger', 'cash-flow',
  'ar-aging', 'ap-aging',
  'inventory-valuation', 'inventory-movement', 'stock-aging',
  'best-selling', 'slow-moving', 'profit-by-product', 'profit-by-category',
  'employee-sales', 'expenses', 'capital-drawings', 'partner-statement',
  'warranty', 'repair', 'trading', 'fx',
];

function ReportsTab({
  t,
  lang,
  onSessionExpired,
}: {
  t: (k: string) => string;
  lang: Lang;
  onSessionExpired: () => void;
}) {
  const [report, setReport] = useState('trial-balance');
  const [from, setFrom] = useState(() => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - 30);
    return d.toISOString().slice(0, 10);
  });
  const [to, setTo] = useState(TODAY);
  const [accountCode, setAccountCode] = useState('');
  const [currency, setCurrency] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [warehouseId, setWarehouseId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [productId, setProductId] = useState('');
  const [customers, setCustomers] = useState<{ id: number; name: string }[]>([]);
  const [suppliers, setSuppliers] = useState<{ id: number; name: string }[]>([]);
  const [warehouses, setWarehouses] = useState<{ id: number; name: string }[]>([]);
  const [categories, setCategories] = useState<{ id: number; name: string }[]>([]);
  const [products, setProducts] = useState<{ id: number; name: string }[]>([]);
  const [result, setResult] = useState<ReportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const [c, s, w, cat, pr] = await Promise.all([
          api.listCustomers(),
          api.listSuppliers(),
          api.listWarehouses(),
          api.listProductCategories(),
          api.listProducts(),
        ]);
        setCustomers(c.customers);
        setSuppliers(s.suppliers);
        setWarehouses(w.warehouses);
        setCategories(cat.categories);
        setProducts(pr.products);
      } catch {
        /* filter lists are optional — filters stay hidden on failure */
      }
    })();
  }, []);

  const qs = useMemo(() => {
    const p = new URLSearchParams({ report, from, to });
    if (accountCode) p.set('accountCode', accountCode);
    if (currency) p.set('currency', currency);
    if (customerId) p.set('customerId', customerId);
    if (supplierId) p.set('supplierId', supplierId);
    if (warehouseId) p.set('warehouseId', warehouseId);
    if (categoryId) p.set('categoryId', categoryId);
    if (productId) p.set('productId', productId);
    return p.toString();
  }, [report, from, to, accountCode, currency, customerId, supplierId, warehouseId, categoryId, productId]);

  const run = useCallback(() => {
    setBusy(true);
    setError(null);
    api
      .runReport(qs)
      .then(setResult)
      .catch((e: ApiError) => {
        if (e.status === 401) onSessionExpired();
        else setError(e.code);
      })
      .finally(() => setBusy(false));
  }, [qs, onSessionExpired]);

  useEffect(() => {
    run();
  }, [run]);

  const exportAs = (format: 'xlsx' | 'csv' | 'pdf') => {
    void downloadFile(`/api/reports?${qs}&format=${format}`, `${report}.${format}`).catch((e: ApiError) => {
      if (e.status === 401) onSessionExpired();
      else setError(e.code);
    });
  };

  return (
    <div className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <h2 style={{ margin: 0, fontSize: '1.05rem' }}>{t('reports')}</h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn" onClick={() => exportAs('xlsx')}>
            {t('exportExcel')}
          </button>
          <button className="btn" onClick={() => exportAs('csv')}>
            {t('exportCsv')}
          </button>
          <button className="btn" onClick={() => exportAs('pdf')}>
            {t('exportPdf')}
          </button>
          <button className="btn" onClick={() => result && printReport(result, t)}>
            {t('print')}
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12, alignItems: 'flex-end' }}>
        <label style={{ fontSize: '0.8rem' }}>
          {t('reportType')}
          <select className="input" value={report} onChange={(e) => setReport(e.target.value)}>
            {REPORT_ORDER.map((r) => (
              <option key={r} value={r}>
                {t(`report-${r}`)}
              </option>
            ))}
          </select>
        </label>
        <label style={{ fontSize: '0.8rem' }}>
          {t('fromDate')}
          <input type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label style={{ fontSize: '0.8rem' }}>
          {t('toDate')}
          <input type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <label style={{ fontSize: '0.8rem' }}>
          {t('accountCode')}
          <input
            className="input"
            value={accountCode}
            placeholder="1100"
            onChange={(e) => setAccountCode(e.target.value)}
            style={{ width: 90 }}
          />
        </label>
        <label style={{ fontSize: '0.8rem' }}>
          {t('currencyLabel')}
          <input
            className="input"
            value={currency}
            placeholder="AFN"
            onChange={(e) => setCurrency(e.target.value.toUpperCase())}
            style={{ width: 80 }}
          />
        </label>
        <label style={{ fontSize: '0.8rem' }}>
          {t('filterCustomer')}
          <select className="input" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">—</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label style={{ fontSize: '0.8rem' }}>
          {t('filterSupplier')}
          <select className="input" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
            <option value="">—</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label style={{ fontSize: '0.8rem' }}>
          {t('filterWarehouse')}
          <select className="input" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
            <option value="">—</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
        <label style={{ fontSize: '0.8rem' }}>
          {t('filterCategory')}
          <select className="input" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">—</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label style={{ fontSize: '0.8rem' }}>
          {t('filterProduct')}
          <select className="input" value={productId} onChange={(e) => setProductId(e.target.value)}>
            <option value="">—</option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <button className="btn" onClick={run} disabled={busy}>
          {t('runReport')}
        </button>
      </div>

      {error && <ErrorState message={t(error)} onRetry={run} />}
      {!error && result && (
        <>
          <div className="table-wrap" style={{ marginTop: 14 }}>
            <table>
              <thead>
                <tr>
                  {result.columns.map((c) => (
                    <th key={c.key} style={{ textAlign: c.align === 'right' ? 'right' : undefined }}>
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.rows.length === 0 && (
                  <tr>
                    <td colSpan={Math.max(1, result.columns.length)}>{t('noRows')}</td>
                  </tr>
                )}
                {result.rows.map((row, i) => (
                  <tr key={i}>
                    {result.columns.map((c) => (
                      <td key={c.key} style={{ textAlign: c.align === 'right' ? 'right' : undefined }}>
                        {typeof row[c.key] === 'object' && row[c.key] !== null
                          ? String(row[c.key])
                          : (row[c.key] as string | number | undefined) ?? ''}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.totals && (
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 10, fontWeight: 700, fontSize: '0.85rem' }}>
              <span>{t('totals')}:</span>
              {Object.entries(result.totals).map(([k, v]) => (
                <span key={k}>
                  {k}: {v}
                </span>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Invoices tab                                                        */
/* ------------------------------------------------------------------ */

const DOC_TYPES = [
  'sales_invoice',
  'purchase_invoice',
  'quotation',
  'credit_note',
  'debit_note',
  'warranty_card',
  'repair_receipt',
  'statement',
] as const;

function InvoicesTab({
  t,
  lang,
  onSessionExpired,
}: {
  t: (k: string) => string;
  lang: Lang;
  onSessionExpired: () => void;
}) {
  const [docs, setDocs] = useState<InvoiceDocument[]>([]);
  const [docType, setDocType] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  // designer state
  const [templateName, setTemplateName] = useState('Default');
  const [paperSize, setPaperSize] = useState('A4');
  const [fontFamily, setFontFamily] = useState<'auto' | 'vazirmatn' | 'helvetica'>('auto');
  const [primaryColor, setPrimaryColor] = useState('#171c2a');
  const [footerText, setFooterText] = useState('');
  const [showQr, setShowQr] = useState(true);
  const [showBarcode, setShowBarcode] = useState(false);
  const [showSignature, setShowSignature] = useState(true);
  const [designerOpen, setDesignerOpen] = useState(false);

  const load = useCallback(() => {
    setError(null);
    api
      .invoiceDocuments(docType ? `docType=${docType}` : '')
      .then((d) => setDocs(d.documents))
      .catch((e: ApiError) => {
        if (e.status === 401) onSessionExpired();
        else setError(e.code);
      });
  }, [docType, onSessionExpired]);

  useEffect(load, [load]);

  const reprint = async (doc: InvoiceDocument) => {
    try {
      const gen = await api.invoiceGenerate({ docType: doc.docType, ref: doc.docRef, force: true });
      const path = `/api/invoices/documents/${doc.docType}/${doc.docRef}`;
      if (gen.autoPrint) {
        // automatic print dialog when the setting is enabled
        await printPdf(path);
      } else {
        await downloadFile(path, `${doc.number}.pdf`);
      }
      setFlash(`${t('reprint')} ${doc.number}`);
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 401) onSessionExpired();
      else setError(err.code);
    }
  };

  const saveDesign = async () => {
    try {
      await api.invoiceSaveTemplate({
        name: templateName || 'Default',
        isDefault: true,
        config: { paperSize, fontFamily, primaryColor, footerText, showQr, showBarcode, showSignature },
      });
      setFlash(t('designerSaved'));
      load();
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 401) onSessionExpired();
      else setError(err.code);
    }
  };

  const preview = async () => {
    try {
      const target = docs[0];
      if (!target) return;
      const res = await fetch(api.invoicePreviewUrl, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docType: target.docType,
          ref: target.docRef,
          config: { paperSize, fontFamily, primaryColor, footerText, showQr, showBarcode, showSignature },
        }),
      });
      if (!res.ok) throw new ApiError(res.status, 'preview_failed');
      const url = URL.createObjectURL(await res.blob());
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 401) onSessionExpired();
      else setError(err.code);
    }
  };

  return (
    <>
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <h2 style={{ margin: 0, fontSize: '1.05rem' }}>{t('invoiceDocuments')}</h2>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <select className="input" value={docType} onChange={(e) => setDocType(e.target.value)}>
              <option value="">{t('docType')}…</option>
              {DOC_TYPES.map((d) => (
                <option key={d} value={d}>
                  {t(`doc-${d}`)}
                </option>
              ))}
            </select>
            <button className="btn" onClick={() => setDesignerOpen((v) => !v)}>
              {t('designer')}
            </button>
          </div>
        </div>
        {error && <ErrorState message={t(error)} onRetry={load} />}
        {flash && (
          <p style={{ color: 'var(--primary)' }} role="status">
            {flash} ✓
          </p>
        )}
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table>
            <thead>
              <tr>
                <th>{t('docType')}</th>
                <th>#</th>
                <th>{t('fromDate')}</th>
                <th>{t('customer')}</th>
                <th>{t('amount')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {docs.length === 0 && (
                <tr>
                  <td colSpan={6}>{t('noRows')}</td>
                </tr>
              )}
              {docs.map((d) => (
                <tr key={d.id}>
                  <td>{t(`doc-${d.docType}`)}</td>
                  <td>{d.number}</td>
                  <td>{formatDate(lang, d.docDate)}</td>
                  <td>{d.partyName ?? '—'}</td>
                  <td>
                    {formatNumber(lang, num(d.total))} {d.currency}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <button
                      className="btn btn-ghost"
                      onClick={() =>
                        void downloadFile(`/api/invoices/documents/${d.docType}/${d.docRef}`, `${d.number}.pdf`).catch(
                          (e: ApiError) => {
                            if (e.status === 401) onSessionExpired();
                            else setError(e.code);
                          },
                        )
                      }
                    >
                      {t('download')}
                    </button>
                    <button className="btn btn-ghost" onClick={() => void reprint(d)}>
                      {t('reprint')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {designerOpen && (
        <div className="card">
          <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>{t('designer')}</h2>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
            <label style={{ fontSize: '0.8rem' }}>
              {t('templateName')}
              <input className="input" value={templateName} onChange={(e) => setTemplateName(e.target.value)} />
            </label>
            <label style={{ fontSize: '0.8rem' }}>
              {t('paperSize')}
              <select className="input" value={paperSize} onChange={(e) => setPaperSize(e.target.value)}>
                <option value="A4">A4</option>
                <option value="A3">A3</option>
                <option value="A5">A5</option>
                <option value="80mm">80mm</option>
                <option value="58mm">58mm</option>
                <option value="custom">{t('customRange')}</option>
              </select>
            </label>
            <label style={{ fontSize: '0.8rem' }}>
              {t('fontFamily')}
              <select
                className="input"
                value={fontFamily}
                onChange={(e) => setFontFamily(e.target.value as typeof fontFamily)}
              >
                <option value="auto">{t('fontAuto')}</option>
                <option value="vazirmatn">Vazirmatn</option>
                <option value="helvetica">Helvetica</option>
              </select>
            </label>
            <label style={{ fontSize: '0.8rem' }}>
              {t('primaryColor')}
              <input
                className="input"
                type="color"
                value={primaryColor}
                onChange={(e) => setPrimaryColor(e.target.value)}
              />
            </label>
            <label style={{ fontSize: '0.8rem' }}>
              {t('footerText')}
              <input className="input" value={footerText} onChange={(e) => setFooterText(e.target.value)} />
            </label>
            <label style={{ fontSize: '0.8rem', display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={showQr} onChange={(e) => setShowQr(e.target.checked)} />
              {t('showQr')}
            </label>
            <label style={{ fontSize: '0.8rem', display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={showBarcode} onChange={(e) => setShowBarcode(e.target.checked)} />
              {t('showBarcode')}
            </label>
            <label style={{ fontSize: '0.8rem', display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={showSignature} onChange={(e) => setShowSignature(e.target.checked)} />
              {t('showSignature')}
            </label>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button className="btn" onClick={() => void saveDesign()}>
              {t('saveTemplate')}
            </button>
            <button className="btn btn-ghost" onClick={() => void preview()} disabled={docs.length === 0}>
              {t('preview')}
            </button>
          </div>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.75rem', marginTop: 8 }}>
            {lang === 'en'
              ? 'Historical documents keep their original PDF and design snapshot.'
              : 'اسناد تاریخی PDF و طراحی اصلی خود را حفظ می‌کنند.'}
          </p>
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Offline & sync card + notifications feed (in-app delivery)          */
/* ------------------------------------------------------------------ */

function OfflineSyncCard({ t, lang }: { t: (k: string) => string; lang: Lang }) {
  const [online, setOnline] = useState(isOnline());
  const [counts, setCounts] = useState(() => offlineQueue.counts());
  const [result, setResult] = useState<string | null>(null);
  const [pushMsg, setPushMsg] = useState<string | null>(null);
  const [notes, setNotes] = useState<AppNotification[]>([]);
  const [unread, setUnread] = useState(0);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    setCounts(offlineQueue.counts());
    api
      .notifications()
      .then((r) => {
        setNotes(r.notifications.slice(0, 8));
        setUnread(r.unread);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const off = onConnectivityChange((o) => {
      setOnline(o);
      if (o) void offlineQueue.flush().then(() => refresh());
    });
    const onFlush = () => void offlineQueue.flush().then(() => refresh());
    window.addEventListener('sync-flush', onFlush);
    refresh();
    return () => {
      off();
      window.removeEventListener('sync-flush', onFlush);
    };
  }, [refresh]);

  const syncNow = async () => {
    setBusy(true);
    setResult(null);
    try {
      const r = await offlineQueue.flush();
      setResult(
        `${t('offlineSynced')}: ${r.applied + r.replayed} · ${t('offlinePending')}: ${r.pending} · ` +
          `${t('offlineConflicts')}: ${r.conflict} · ${t('offlineFailedLabel')}: ${r.failed}`,
      );
    } finally {
      setCounts(offlineQueue.counts());
      setBusy(false);
      refresh();
    }
  };

  const enablePush = async () => {
    setPushMsg(null);
    const ok = await subscribePush();
    setPushMsg(ok ? t('offlinePushDone') : t('offlinePushUnavailable'));
  };

  const markAllRead = async () => {
    try {
      await api.notificationsReadAll();
      refresh();
    } catch {
      /* best-effort */
    }
  };

  return (
    <div className="card" data-testid="offline-card">
      <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>{t('offlineCardTitle')}</h2>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <span className={`badge ${online ? 'badge-ok' : ''}`} data-testid="online-status">
          {online ? t('offlineOnline') : t('offlineOffline')}
        </span>
        <span>
          {t('offlineQueue')}: {counts.pending + counts.failed} · {t('offlineConflicts')}: {counts.conflict} ·{' '}
          {t('offlineSynced')}: {counts.applied}
        </span>
        <button type="button" className="btn" onClick={() => void syncNow()} disabled={busy || !online}>
          {t('offlineSyncNow')}
        </button>
        <button type="button" className="btn" onClick={() => void enablePush()}>
          {t('offlinePushEnable')}
        </button>
      </div>
      {result && <p style={{ marginBottom: 4 }}>{result}</p>}
      {pushMsg && <p style={{ marginBottom: 4 }}>{pushMsg}</p>}

      <h3 style={{ fontSize: '0.95rem', marginBottom: 4 }}>
        {t('notificationsTitle')} {unread > 0 ? `· ${unread} ${t('notificationsUnread')}` : ''}
      </h3>
      {notes.length === 0 ? (
        <p style={{ color: 'var(--muted, #777)' }}>{t('notificationsEmpty')}</p>
      ) : (
        <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
          {notes.map((n) => (
            <li key={n.id} data-testid="notification-item" data-severity={n.severity}>
              <strong>{n.title}</strong>
              {n.body ? ` — ${n.body}` : ''}
              <span style={{ color: 'var(--muted, #777)', fontSize: '0.8rem' }}>
                {' '}
                {formatDate(lang, n.createdAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {unread > 0 && (
        <button type="button" className="btn" onClick={() => void markAllRead()}>
          {t('notificationsMarkAll')}
        </button>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* About the Developer — final navigation item                          */
/* ------------------------------------------------------------------ */

/** Read-only overview of every tenant module and its live status. */
function ModulesTab({ t, onSessionExpired }: { t: (k: string) => string; onSessionExpired: () => void }) {
  const [modules, setModules] = useState<EffectiveModule[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api
      .ownerModules()
      .then((r) => setModules(r.modules))
      .catch((e: ApiError) => {
        if (e.status === 401) onSessionExpired();
        else setError(e.code);
      });
  }, [onSessionExpired]);

  useEffect(load, [load]);

  if (error) return <ErrorState message={t(error)} onRetry={load} />;
  if (!modules) return <Spinner label={t('loading')} />;

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(270px, 1fr))', gap: '1.1rem' }}>
      {modules.map((m) => (
        <div className="card" key={m.code} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
              <span
                className="tile-ic"
                style={{
                  width: 42,
                  height: 42,
                  flex: '0 0 auto',
                  background: PASTEL_BY_CAT[m.category] ?? 'var(--pastel-gray)',
                }}
              >
                {iconForCat(m.category)}
              </span>
              <strong style={{ fontSize: '1.02rem' }}>{m.name}</strong>
            </span>
            <span className={`badge ${m.allowed && m.enabled && m.available ? 'badge-ok' : ''}`}>
              {m.allowed && m.enabled ? t('enabledL') : t('disabledL')}
            </span>
          </div>
          <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: '0.88rem', lineHeight: 1.45 }}>
            {m.description ?? m.code}
          </p>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 'auto' }}>
            <span className="badge">{m.category}</span>
            <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{m.code}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

function AboutTab({ t, lang, user }: { t: (k: string) => string; lang: Lang; user: ApiUser }) {
  const [info, setInfo] = useState<AboutInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [linkedinInput, setLinkedinInput] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setError(null);
    api
      .about()
      .then((a) => {
        setInfo(a);
        setLinkedinInput(a.developer.linkedinUrl);
      })
      .catch((e) => setError((e as ApiError).code));
  }, []);

  useEffect(load, [load]);

  if (error) return <ErrorState message={error} onRetry={load} />;
  if (!info) return <Spinner label={t('loading')} />;

  const canEdit = user.role === 'owner' || user.role === 'manager';
  const saveLinkedIn = async () => {
    setBusy(true);
    setLinkError(null);
    try {
      const r = await api.aboutLinkedIn(linkedinInput.trim());
      setInfo({ ...info, developer: { ...info.developer, linkedinUrl: r.linkedinUrl } });
      setEditing(false);
    } catch (e) {
      setLinkError((e as ApiError).code === 'invalid_linkedin_url' ? t('linkedinInvalid') : t('error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" data-testid="about-tab">
      <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <img
          src={info.developer.logoUrl}
          alt={info.developer.name}
          width={96}
          height={112}
          style={{ objectFit: 'contain', borderRadius: 8 }}
          data-testid="developer-logo"
        />
        <div>
          <h2 style={{ margin: '0 0 4px' }}>{t('aboutTab')}</h2>
          <div style={{ fontSize: '1.05rem', fontWeight: 600 }} data-testid="developer-name">
            {info.developer.name} — {info.developer.nameFa}
          </div>
          <div style={{ color: 'var(--muted, #666)' }}>{lang === 'en' ? info.app.name : info.app.name}</div>
        </div>
      </div>

      <table style={{ marginTop: 14 }}>
        <tbody>
          <tr>
            <th>{t('aboutRoles')}</th>
            <td data-testid="developer-roles">{info.developer.roles.join(' · ')}</td>
          </tr>
          <tr>
            <th>{t('aboutPersian')}</th>
            <td dir="rtl" data-testid="developer-desc-fa">
              {info.developer.descriptionFa}
            </td>
          </tr>
          <tr>
            <th>{t('aboutMission')}</th>
            <td>{info.app.mission}</td>
          </tr>
          <tr>
            <th>{t('aboutVersion')}</th>
            <td data-testid="app-version">
              {info.app.name} v{info.app.version}
            </td>
          </tr>
          <tr>
            <th>{t('aboutCopyright')}</th>
            <td>{info.copyright}</td>
          </tr>
        </tbody>
      </table>

      <div style={{ marginTop: 14, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        {info.developer.linkedinUrl ? (
          <a className="btn" href={info.developer.linkedinUrl} target="_blank" rel="noreferrer noopener">
            {t('linkedin')}
          </a>
        ) : canEdit && editing ? (
          <>
            <input
              type="url"
              value={linkedinInput}
              placeholder="https://www.linkedin.com/in/…"
              onChange={(e) => setLinkedinInput(e.target.value)}
              style={{ minWidth: 260 }}
              data-testid="linkedin-input"
            />
            <button type="button" className="btn" onClick={() => void saveLinkedIn()} disabled={busy}>
              {t('linkedinSave')}
            </button>
          </>
        ) : canEdit ? (
          <button type="button" className="btn" onClick={() => setEditing(true)}>
            {t('linkedinConfigure')}
          </button>
        ) : (
          <span style={{ color: 'var(--muted, #777)' }}>{t('linkedinNotConfigured')}</span>
        )}
        {linkError && <span style={{ color: '#c0392b' }}>{linkError}</span>}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Owner panel shell                                                   */
/* ------------------------------------------------------------------ */

export function OwnerPanel({
  user,
  t,
  lang,
  onLang,
  theme,
  onTheme,
  onSignOut,
  onSessionExpired,
  logoSrc,
}: {
  user: ApiUser;
  t: (k: string) => string;
  lang: Lang;
  onLang: (l: Lang) => void;
  theme: 'light' | 'dark';
  onTheme: (v: 'light' | 'dark') => void;
  onSignOut: () => void;
  onSessionExpired: () => void;
  logoSrc: string;
}) {
  const [tab, setTab] = useState<Tab>('overview');
  const [modList, setModList] = useState<EffectiveModule[] | null>(null);
  const [data, setData] = useState<OwnerOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updateReady, setUpdateReady] = useState(false);

  useEffect(() => {
    const ready = () => setUpdateReady(true);
    const done = () => window.location.reload();
    window.addEventListener('pwa-update-ready', ready);
    window.addEventListener('pwa-updated', done);
    return () => {
      window.removeEventListener('pwa-update-ready', ready);
      window.removeEventListener('pwa-updated', done);
    };
  }, []);

  const load = useCallback(() => {
    setError(null);
    void api
      .ownerModules()
      .then((r) => setModList(r.modules))
      .catch(() => undefined);
    api
      .ownerOverview()
      .then((d) => setData(d as unknown as OwnerOverview))
      .catch((e) => {
        const err = e as ApiError;
        if (err.status === 401) {
          onSessionExpired();
          return;
        }
        setError(err.code === 'forbidden' ? t('forbidden') : t('unauthenticated'));
      });
  }, [t, onSessionExpired]);

  useEffect(load, [load]);

  const nav = [
    { id: 'overview', label: t('overview'), icon: <IconOverview />, active: tab === 'overview', onClick: () => setTab('overview') },
    { id: 'dashboard', label: t('dashboard'), icon: <IconModules />, active: tab === 'dashboard', onClick: () => setTab('dashboard') },
    { id: 'modules', label: t('navModules'), icon: <IconModules />, active: tab === 'modules', onClick: () => setTab('modules') },
    { id: 'reports', label: t('reports'), icon: <IconBusiness />, active: tab === 'reports', onClick: () => setTab('reports') },
    { id: 'invoices', label: t('invoices'), icon: <IconOverview />, active: tab === 'invoices', onClick: () => setTab('invoices') },
    { id: 'about', label: t('aboutTab'), icon: <IconOverview />, active: tab === 'about', onClick: () => setTab('about') },
  ];

  return (
    <Shell
      title={t('businessPanel')}
      nav={nav}
      logoSrc={logoSrc}
      lang={lang}
      onLang={onLang}
      theme={theme}
      onTheme={onTheme}
      t={t}
      onSignOut={onSignOut}
    >
      {updateReady && (
        <div className="card" role="status" data-testid="pwa-update-banner">
          <strong>{t('pwaUpdateAvailable')}</strong>{' '}
          <button type="button" className="btn" onClick={() => applyServiceWorkerUpdate()}>
            {t('pwaReload')}
          </button>
        </div>
      )}
      {tab === 'overview' && (
        <>
          {error && <ErrorState message={error} onRetry={load} />}
          {!error && !data && <Spinner label={t('loading')} />}
          {data && (
            <>
              <div className="stats-grid">
                <div className="card stat-card">
                  <div className="stat-value">{data.tenant ? data.tenant.name : '—'}</div>
                  <div className="stat-label">
                    {t('tenantName')} · {data.tenant?.slug}
                  </div>
                </div>
                <div className="card stat-card">
                  <div className="stat-value">{formatNumber(lang, data.stats.users)}</div>
                  <div className="stat-label">{t('users')}</div>
                </div>
                <div className="card stat-card">
                  <div className="stat-value">{formatNumber(lang, data.stats.activeSessions)}</div>
                  <div className="stat-label">{t('activeSessions')}</div>
                </div>
                <div className="card stat-card">
                  <div className="stat-value">
                    <span className={`badge ${data.tenant?.status === 'active' ? 'badge-ok' : ''}`}>
                      {data.tenant?.status === 'active' ? t('status') + ': OK' : data.tenant?.status ?? '—'}
                    </span>
                  </div>
                  <div className="stat-label">{user.email}</div>
                </div>
              </div>
              <section>
                <h2 style={{ margin: '0 0 0.15rem', fontSize: '1.15rem' }}>{t('navModules')}</h2>
                <p className="page-sub">{t('modulesLede')}</p>
                <div className="tile-grid">
                  {(modList ?? []).map((m) => (
                    <button type="button" className="tile" key={m.code} onClick={() => setTab('modules')}>
                      <span
                        className="tile-ic"
                        style={{ background: PASTEL_BY_CAT[m.category] ?? 'var(--pastel-gray)' }}
                      >
                        {iconForCat(m.category)}
                      </span>
                      <span>{m.name}</span>
                      <small>{m.category}</small>
                    </button>
                  ))}
                </div>
              </section>
              <OfflineSyncCard t={t} lang={lang} />
              <div className="card">
                <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>{t('overview')}</h2>
                <div className="table-wrap">
                  <table>
                    <tbody>
                      <tr>
                        <th>{t('tenantName')}</th>
                        <td>{data.tenant?.name}</td>
                      </tr>
                      <tr>
                        <th>{t('createdAt')}</th>
                        <td>{data.tenant?.created_at ? formatDate(lang, data.tenant.created_at) : '—'}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </>
      )}
      {tab === 'dashboard' && <DashboardTab t={t} lang={lang} onSessionExpired={onSessionExpired} />}
      {tab === 'modules' && <ModulesTab t={t} onSessionExpired={onSessionExpired} />}
      {tab === 'reports' && <ReportsTab t={t} lang={lang} onSessionExpired={onSessionExpired} />}
      {tab === 'invoices' && <InvoicesTab t={t} lang={lang} onSessionExpired={onSessionExpired} />}
      {tab === 'about' && <AboutTab t={t} lang={lang} user={user} />}
    </Shell>
  );
}
