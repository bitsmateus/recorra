'use client';

import { useEffect, useMemo, useState, useCallback } from 'react';
import { Download, FileSpreadsheet, FileText, Filter } from 'lucide-react';
import { api, getToken } from '@/lib/api';
import { PageTitle, Metric, brl } from '@/components/ui';
import { PERIODOS, PeriodoChave, intervaloDe, rotuloPeriodo } from '@/lib/periodo';
import { RecuperacaoOperadores } from '@/components/RecuperacaoOperadores';
import { canalNome, rotuloPasso, rotuloRetorno } from '@/lib/format';
import { useLargura, eixoY, rotuloEixo } from '@/lib/grafico';

interface Bucket { chave: string; enviados: number; pagos: number; taxa: number }
interface Funnel { porCanal: Bucket[]; porPasso: Bucket[] }
interface Roi { custo: number; recuperado: number; lucro: number; retornoPorReal: number }
interface Extrato { gateway: string; cobrado: number; pago: number; pendente: number; vencido: number; repassado: number }
interface MesRec { mes: string; label: string; recebido: number; faturas: number }

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000/api';
const num = (n: number) => n.toLocaleString('pt-BR');

type Aba = 'operadores' | 'geral';

export default function RelatoriosPage() {
  const [aba, setAba] = useState<Aba>('operadores');
  return (
    <div>
      <PageTitle title="Relatórios" subtitle="Recuperação por operadora e origem, ROI da comunicação e extrato por gateway" />
      <div className="mb-5 flex gap-1 border-b border-line print:hidden">
        {([['operadores', 'Recuperação por operadora'], ['geral', 'Visão geral']] as [Aba, string][]).map(([k, label]) => (
          <button key={k} onClick={() => setAba(k)} className={`-mb-px border-b-2 px-4 py-2 text-sm font-medium transition ${aba === k ? 'border-primary text-primary' : 'border-transparent text-muted hover:text-ink'}`}>{label}</button>
        ))}
      </div>
      {aba === 'operadores' ? <RecuperacaoOperadores /> : <VisaoGeral />}
    </div>
  );
}

function VisaoGeral() {
  const [funnel, setFunnel] = useState<Funnel | null>(null);
  const [roi, setRoi] = useState<Roi | null>(null);
  const [extrato, setExtrato] = useState<Extrato[]>([]);
  const [serie, setSerie] = useState<MesRec[]>([]);
  const [periodo, setPeriodo] = useState<PeriodoChave>('mes');
  const [de, setDe] = useState('');
  const [ate, setAte] = useState('');

  const query = useMemo(() => {
    const r = periodo === 'custom' ? { de, ate } : intervaloDe(periodo)!;
    const p = new URLSearchParams();
    if (r.de) p.set('de', r.de);
    if (r.ate) p.set('ate', r.ate);
    return p.toString();
  }, [periodo, de, ate]);
  const rotulo = useMemo(() => rotuloPeriodo(periodo, de, ate), [periodo, de, ate]);

  const carregar = useCallback(() => {
    const qs = query ? `?${query}` : '';
    api<Funnel>(`/relatorios/funil${qs}`).then(setFunnel).catch(() => {});
    api<Roi>(`/relatorios/roi${qs}`).then(setRoi).catch(() => {});
    api<Extrato[]>(`/relatorios/extrato${qs}`).then(setExtrato).catch(() => {});
  }, [query]);
  useEffect(() => { carregar(); }, [carregar]);
  useEffect(() => { api<MesRec[]>('/relatorios/recuperacao-mensal?meses=12').then(setSerie).catch(() => {}); }, []);

  async function exportarCsv() {
    const res = await fetch(`${API_URL}/relatorios/export/faturas.csv${query ? `?${query}` : ''}`, { headers: { Authorization: `Bearer ${getToken()}` } });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'faturas.csv'; a.click();
    URL.revokeObjectURL(url);
  }
  async function exportarExcel() {
    const r = await api<{ filename: string; base64: string; mime: string }>(`/relatorios/export/faturas.xlsx${query ? `?${query}` : ''}`).catch(() => null);
    if (!r) return;
    const a = document.createElement('a');
    a.href = `data:${r.mime};base64,${r.base64}`;
    a.download = r.filename; a.click();
  }

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">Recuperação, ROI da comunicação e extrato por gateway · {rotulo}</p>
        <div className="flex flex-wrap gap-2 print:hidden">
          <button onClick={exportarCsv} className="flex items-center gap-2 rounded border border-line px-3 py-1.5 text-xs hover:bg-canvas"><Download size={14} /> CSV</button>
          <button onClick={exportarExcel} className="flex items-center gap-2 rounded border border-line px-3 py-1.5 text-xs hover:bg-canvas"><FileSpreadsheet size={14} /> Excel</button>
          <button onClick={() => window.print()} className="flex items-center gap-2 rounded border border-line px-3 py-1.5 text-xs hover:bg-canvas"><FileText size={14} /> PDF</button>
        </div>
      </div>

      <div className="mb-6 rounded-lg border border-line bg-surface p-3 print:hidden">
        <div className="mb-2 flex items-center gap-2 text-xs font-medium text-muted"><Filter size={14} /> Período</div>
        <div className="flex flex-wrap items-center gap-2">
          {PERIODOS.map((p) => (
            <button key={p.chave} onClick={() => setPeriodo(p.chave)} className={`rounded-full border px-3 py-1.5 text-xs font-medium transition ${periodo === p.chave ? 'border-primary bg-primary text-white' : 'border-line text-muted hover:border-primary hover:text-primary'}`}>{p.label}</button>
          ))}
          {periodo === 'custom' && (
            <div className="flex items-center gap-2">
              <input type="date" value={de} onChange={(e) => setDe(e.target.value)} className="rounded border border-line px-3 py-1.5 text-sm outline-none focus:border-primary" />
              <span className="text-xs text-muted">até</span>
              <input type="date" value={ate} onChange={(e) => setAte(e.target.value)} className="rounded border border-line px-3 py-1.5 text-sm outline-none focus:border-primary" />
            </div>
          )}
        </div>
      </div>

      {roi && (
        <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
          <Metric label="Custo de comunicação" value={brl(roi.custo)} />
          <Metric label="Recuperado no período" value={brl(roi.recuperado)} accent="var(--good)" />
          <Metric label="Lucro" value={brl(roi.lucro)} accent="var(--primary)" />
          <Metric label="Retorno por R$1" value={rotuloRetorno(roi.custo, roi.retornoPorReal)} accent="var(--primary)" />
        </div>
      )}

      <div className="mb-6">
        <RecuperacaoChart dados={serie} />
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <FunnelTable title="Funil por canal" buckets={funnel?.porCanal} rotulo={canalNome} />
        <FunnelTable title="Funil por passo (dias vs. vencimento)" buckets={funnel?.porPasso} rotulo={rotuloPasso} />
      </div>

      <div className="mt-6 rounded-lg border border-line bg-surface p-4">
        <h2 className="mb-3 text-sm font-medium text-ink">Extrato por gateway</h2>
        <div className="w-full overflow-x-auto"><table className="w-full min-w-[640px] text-sm">
          <thead className="border-b border-line text-left text-xs uppercase text-muted">
            <tr><th className="py-2 font-medium">Gateway</th><th className="py-2 font-medium">Cobrado</th><th className="py-2 font-medium">Pago</th><th className="py-2 font-medium">Vencido</th><th className="py-2 font-medium">Repassado</th></tr>
          </thead>
          <tbody>
            {extrato.map((e) => (
              <tr key={e.gateway} className="border-b border-line last:border-0">
                <td className="py-2 font-medium">{e.gateway}</td>
                <td className="tabular py-2">{brl(e.cobrado)}</td>
                <td className="tabular py-2 text-success">{brl(e.pago)}</td>
                <td className="tabular py-2 text-danger">{brl(e.vencido)}</td>
                <td className="tabular py-2 text-muted">{brl(e.repassado)}</td>
              </tr>
            ))}
            {extrato.length === 0 && <tr><td colSpan={5} className="py-6 text-center text-muted">Sem dados de gateway neste período.</td></tr>}
          </tbody>
        </table></div>
      </div>
    </div>
  );
}

/** Recebido por mês (últimos 12), em barras SVG com eixo Y. Independe do filtro de período. */
function RecuperacaoChart({ dados }: { dados: MesRec[] }) {
  const [boxRef, w] = useLargura<HTMLDivElement>(360);
  const h = 230, padL = 56, padR = 8, padTop = 14, padBottom = 28;
  const { max, ticks } = eixoY(Math.max(1, ...dados.map((d) => d.recebido)), 4);
  const bw = dados.length ? (w - padL - padR) / dados.length : 0;
  const y = (v: number) => padTop + (1 - v / max) * (h - padTop - padBottom);
  const passoRotulo = Math.max(1, Math.ceil(dados.length / Math.max(2, Math.floor((w - padL) / 44))));

  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="mb-1 flex items-center justify-between">
        <h2 className="text-sm font-medium text-ink">Recuperado por mês</h2>
        <span className="text-xs text-muted">últimos 12 meses</span>
      </div>
      <div ref={boxRef} className="w-full">
        {dados.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted">Sem dados.</p>
        ) : (
          <svg width={w} height={h} className="block">
            {ticks.map((v) => (
              <g key={v}>
                <line x1={padL} x2={w - padR} y1={y(v)} y2={y(v)} stroke="var(--line)" strokeWidth={1} />
                <text x={padL - 6} y={y(v) + 3} textAnchor="end" className="fill-muted text-[10px]">{rotuloEixo(v)}</text>
              </g>
            ))}
            {dados.map((d, i) => {
              const x = padL + i * bw;
              const topo = y(d.recebido);
              const alturaBarra = h - padBottom - topo;
              return (
                <g key={d.mes}>
                  <title>{`${d.label}: ${brl(d.recebido)} · ${d.faturas} fatura(s)`}</title>
                  <rect x={x + bw * 0.15} y={topo} width={bw * 0.7} height={Math.max(0, alturaBarra)} rx={3} fill="var(--primary)" />
                  {i % passoRotulo === 0 && <text x={x + bw / 2} y={h - padBottom + 14} textAnchor="middle" className="fill-muted text-[10px]">{d.label}</text>}
                </g>
              );
            })}
          </svg>
        )}
      </div>
    </div>
  );
}

function FunnelTable({ title, buckets, rotulo }: { title: string; buckets?: Bucket[]; rotulo: (chave: string) => string }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <h2 className="mb-4 text-sm font-medium text-ink">{title}</h2>
      <div className="space-y-3">
        {(buckets ?? []).map((b) => {
          // A trilha inteira são os enviados; o preenchimento é a taxa de pagos (bate com a %).
          const larguraPagos = b.enviados > 0 ? Math.min(100, (b.pagos / b.enviados) * 100) : 0;
          return (
            <div key={b.chave}>
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="font-medium text-ink">{rotulo(b.chave)}</span>
                <span className="text-muted"><span className="tabular text-ink">{num(b.pagos)}</span>/<span className="tabular">{num(b.enviados)}</span> · <span className="tabular font-medium text-primary">{Math.round(b.taxa * 100)}%</span></span>
              </div>
              <div className="relative h-6 w-full overflow-hidden rounded border border-line bg-canvas">
                <div className="absolute inset-y-0 left-0 rounded bg-primary" style={{ width: `${larguraPagos}%` }} />
              </div>
            </div>
          );
        })}
        {(!buckets || buckets.length === 0) && <p className="py-6 text-center text-sm text-muted">Sem dados.</p>}
      </div>
      {buckets && buckets.length > 0 && (
        <div className="mt-4 flex gap-4 border-t border-line pt-3 text-[11px] text-muted">
          <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-primary" /> Pagos (% dos enviados)</span>
          <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full border border-line-2 bg-canvas" style={{ borderColor: "var(--line-2)" }} /> Enviados (100%)</span>
        </div>
      )}
    </div>
  );
}
