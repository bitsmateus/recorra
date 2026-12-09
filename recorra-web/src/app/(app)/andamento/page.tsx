'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UIEvent } from 'react';
import Link from 'next/link';
import { Bot, RefreshCw, Loader2, CheckCircle2, Clock, XCircle, Phone, ExternalLink, Send, Pause, Play, Pause as PauseIcon, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, X, History, Search, AlertTriangle, StickyNote, Columns3 } from 'lucide-react';
import { api, papelAtual } from '@/lib/api';
import { PageTitle, brl } from '@/components/ui';
import { Timeline } from '@/components/Timeline';
import { Esqueleto } from '@/components/Esqueleto';
import { DiagnosticoEnvio } from '@/components/DiagnosticoEnvio';

interface Card {
  invoiceId: string; customerId: string; nome: string; valor: number;
  vencimento: string; diffDias: number;
  ultimoDisparo: { status: string; canal: string; quando: string } | null;
  canal?: string; pausada?: boolean; status?: string; statusContrato?: string; tags?: string[];
  alertaRescisao?: boolean; alertaSerasa?: boolean; carteira?: string | null; responsavel?: string | null;
  clientePausado?: boolean; clientePausadoMotivo?: string | null; promessaAte?: string | null; promessaSituacao?: 'PAUSADA' | 'VENCIDA' | null;
  colunaManual?: boolean;
  automatico?: { status: string; canal: string; quando: string } | null;
  manual?: { quando: string; por: string | null } | null;
}
interface Coluna { key: string; label: string; cards: Card[]; total: number; valor: number; colunaId?: string; diaMinimo?: number | null }
interface ColunaPropria { id: string; nome: string; ordem: number; diaMinimo: number | null }
interface Andamento {
  regua: { id: string; nome: string } | null;
  reguas: { id: string; nome: string; faixaRisco?: string | null }[];
  usarFaixaRisco: boolean;
  colunas: Coluna[];
  totalAbertas?: number;
  truncado?: boolean;
  teto?: number;
  pausadasOcultas?: number;
  incluirPausadas?: boolean;
  modo?: 'regua' | 'colunas';
  colunasProprias?: ColunaPropria[];
  carteira?: {
    visivel: { id: string; nome: string; diaMinimo: number } | null;
    somenteMeus?: boolean; // carteira com distribuição automática: operadora vê só os clientes dela
    todas: { id: string; nome: string; diaMinimo: number }[];
    alertas: { diasRescisao: number; diasSerasa: number };
  };
}

const CARDS_POR_LOTE = 30;

const faixaLabel: Record<string, string> = { BOM: 'Bom pagador', ATENCAO: 'Atenção', RISCO: 'Risco' };
/** Data AAAA-MM-DD local (para montar o intervalo do filtro de período). */
const isoData = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** Data AAAA-MM-DD do vencimento em UTC (como as datas chegam do backend). */
const vencKey = (venc: string) => venc.slice(0, 10);
type PeriodoPreset = 'hoje' | 'mes' | 'ano' | 'tudo' | 'custom';
const periodoLabel: Record<PeriodoPreset, string> = { hoje: 'Hoje', mes: 'Este mês', ano: 'Este ano', tudo: 'Todo o período', custom: 'Personalizado' };
const canalLabel: Record<string, string> = {
  WHATSAPP_CLOUD: 'WhatsApp', NX_SYSTEMS: 'WhatsApp oficial', WHATSAPP_EVOLUTION: 'WhatsApp', WHATSAPP_UAZAPI: 'WhatsApp',
  EMAIL: 'E-mail', SMS: 'SMS', HTTP_GENERIC: 'API',
};

function corDaColuna(key: string): string {
  if (key === 'aguardando' || key === 'sem-coluna') return '#9aa8a3';
  if (key.startsWith('col:')) return '#2C6BC8';
  if (key === 'falharam') return '#C8392F';
  if (key === 'encerradas') return '#12925b';
  if (key === 'sem-contato') return '#C88A2E';
  if (key.startsWith('step:')) {
    const o = Number(key.slice(5));
    if (o < 0) return '#7C3AED';
    if (o === 0) return '#2C6BC8';
    return '#E07A2C';
  }
  return '#9aa8a3';
}
function prazoLabel(diff: number): { txt: string; cls: string } {
  if (diff < 0) return { txt: `vence em ${Math.abs(diff)} dia${Math.abs(diff) > 1 ? 's' : ''}`, cls: 'text-muted' };
  if (diff === 0) return { txt: 'vence hoje', cls: 'text-warn' };
  return { txt: `vencida há ${diff} dia${diff > 1 ? 's' : ''}`, cls: 'text-danger' };
}
/** Situação do contrato vem em texto livre do ERP — heurística p/ destacar contrato encerrado. */
const contratoEncerrado = (s?: string) => !!s && /cancel|encerr|inativ|suspens/i.test(s);
function disparoBadge(status: string) {
  if (['ENVIADO', 'ENTREGUE', 'LIDO'].includes(status)) return <span className="flex items-center gap-1 text-success"><CheckCircle2 size={12} /> enviado</span>;
  if (status === 'FILA') return <span className="flex items-center gap-1 text-warn"><Clock size={12} /> na fila</span>;
  return <span className="flex items-center gap-1 text-danger"><XCircle size={12} /> falhou</span>;
}

export default function AndamentoPage() {
  const [dados, setDados] = useState<Andamento | null>(null);
  const [loading, setLoading] = useState(true);
  const [ruleId, setRuleId] = useState('');
  const [busca, setBusca] = useState('');
  const [canalFiltro, setCanalFiltro] = useState('');
  const [carteiraFiltro, setCarteiraFiltro] = useState('');
  const [responsavelFiltro, setResponsavelFiltro] = useState('');
  // Quem cobrou: '' todos | 'sem-manual' (ninguém cobrou à mão) | 'com-manual' | 'automatico' (régua já enviou)
  const [cobrancaFiltro, setCobrancaFiltro] = useState('');
  // Padrão: TODO o período e TODAS as réguas — a esteira abre mostrando tudo;
  // o usuário recorta pelos filtros quando quiser.
  const [periodo, setPeriodo] = useState<{ de: string; ate: string }>({ de: '', ate: '' });
  const [menuPeriodo, setMenuPeriodo] = useState(false);
  const [situacao, setSituacao] = useState<'' | 'vencidas' | 'avencer'>('');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [somenteComCards, setSomenteComCards] = useState(true);
  // Pausada fora por padrão: é cobrança que ninguém vai disparar. Fica a um
  // clique para quem precisa retomar alguma.
  const [verPausadas, setVerPausadas] = useState(false);
  // Colunas da régua (passos) ou colunas próprias da empresa. Preferência deste navegador.
  const [modo, setModo] = useState<'regua' | 'colunas'>('regua');
  useEffect(() => { try { if (localStorage.getItem('recorra_esteira_modo') === 'colunas') setModo('colunas'); } catch { /* ignora */ } }, []);
  const trocarModo = (m: 'regua' | 'colunas') => { setModo(m); try { localStorage.setItem('recorra_esteira_modo', m); } catch { /* ignora */ } };
  const [editarColunas, setEditarColunas] = useState(false);
  const [arrastando, setArrastando] = useState<string | null>(null);
  const podeEditarColunas = ['OWNER', 'ADMIN', 'FINANCEIRO'].includes(papelAtual() ?? '');
  const [historico, setHistorico] = useState<{ invoiceId: string; nome: string } | null>(null);
  const [diagnostico, setDiagnostico] = useState<{ invoiceId: string; nome: string } | null>(null);
  const [notaDe, setNotaDe] = useState<{ customerId: string; nome: string; invoiceId?: string } | null>(null);
  // Mensagem escrita pelo operador: para as selecionadas (null = usa a seleção) ou um card só.
  const [mensagemPara, setMensagemPara] = useState<{ ids: string[]; nome?: string } | null>(null);
  const [visiveisPorColuna, setVisiveisPorColuna] = useState<Record<string, number>>({});
  const esteiraRef = useRef<HTMLDivElement>(null);

  const moverEsteira = (direcao: -1 | 1) => {
    esteiraRef.current?.scrollBy({ left: direcao * 300, behavior: 'smooth' });
  };

  const carregarMaisCards = (e: UIEvent<HTMLDivElement>, coluna: string, total: number) => {
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 120) return;
    setVisiveisPorColuna((atuais) => {
      const quantidade = atuais[coluna] ?? CARDS_POR_LOTE;
      if (quantidade >= total) return atuais;
      return { ...atuais, [coluna]: Math.min(quantidade + CARDS_POR_LOTE, total) };
    });
  };

  useEffect(() => {
    setVisiveisPorColuna({});
  }, [situacao, canalFiltro, carteiraFiltro, responsavelFiltro, cobrancaFiltro, periodo.de, periodo.ate, ruleId, busca]);

  const carregar = useCallback(async (silencioso = false) => {
    if (!silencioso) setLoading(true);
    const p = new URLSearchParams();
    if (ruleId) p.set('ruleId', ruleId);
    if (verPausadas) p.set('pausadas', '1');
    if (modo === 'colunas') p.set('modo', 'colunas');
    const q = p.toString();
    const r = await api<Andamento>(`/reguas/andamento${q ? `?${q}` : ''}`).catch(() => null);
    if (r) setDados(r);
    if (!silencioso) setLoading(false);
  }, [ruleId, verPausadas, modo]);
  useEffect(() => { carregar(); }, [carregar]);

  /** Move cards para uma coluna própria (null = "Sem coluna": volta à regra de dias). */
  async function moverPara(ids: string[], colunaId: string | null) {
    if (!ids.length) return;
    setBusy(true); setMsg('');
    try {
      const r = await api<{ movidas: number }>('/reguas/andamento/mover', { method: 'POST', body: { invoiceIds: ids, colunaId } });
      setMsg(`✓ ${r.movidas} card(s) movido(s).`);
      limpar(); carregar(true);
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro ao mover'); }
    setBusy(false);
  }
  useEffect(() => { const t = setInterval(() => carregar(true), 30000); return () => clearInterval(t); }, [carregar]);

  const canaisDisponiveis = useMemo(() => {
    const s = new Set<string>();
    dados?.colunas.forEach((c) => c.cards.forEach((x) => x.canal && s.add(x.canal)));
    return [...s];
  }, [dados]);
  const responsaveisDisponiveis = useMemo(() => {
    const s = new Set<string>();
    dados?.colunas.forEach((c) => c.cards.forEach((x) => x.responsavel && s.add(x.responsavel)));
    return [...s].sort();
  }, [dados]);

  // Presets de período → intervalo [de, ate] aplicado sobre o vencimento do card.
  function aplicarPeriodo(p: Exclude<PeriodoPreset, 'custom'>) {
    const h = new Date();
    if (p === 'hoje') setPeriodo({ de: isoData(h), ate: isoData(h) });
    else if (p === 'mes') setPeriodo({ de: isoData(new Date(h.getFullYear(), h.getMonth(), 1)), ate: isoData(new Date(h.getFullYear(), h.getMonth() + 1, 0)) });
    else if (p === 'ano') setPeriodo({ de: isoData(new Date(h.getFullYear(), 0, 1)), ate: isoData(new Date(h.getFullYear(), 11, 31)) });
    else setPeriodo({ de: '', ate: '' });
    limpar();
  }
  const periodoAtual: PeriodoPreset = (() => {
    const h = new Date();
    const { de, ate } = periodo;
    if (!de && !ate) return 'tudo';
    if (de === isoData(h) && ate === isoData(h)) return 'hoje';
    if (de === isoData(new Date(h.getFullYear(), h.getMonth(), 1)) && ate === isoData(new Date(h.getFullYear(), h.getMonth() + 1, 0))) return 'mes';
    if (de === isoData(new Date(h.getFullYear(), 0, 1)) && ate === isoData(new Date(h.getFullYear(), 11, 31))) return 'ano';
    return 'custom';
  })();

  const passaSituacao = (card: Card) => {
    if (situacao === 'vencidas') return card.diffDias > 0;
    if (situacao === 'avencer') return card.diffDias < 0;
    return true;
  };
  // Busca por nome sem diferenciar acento/maiúscula.
  const semAcento = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const buscaNorm = semAcento(busca.trim());
  const passaFiltro = (card: Card) => {
    if (buscaNorm && !semAcento(card.nome).includes(buscaNorm)) return false;
    if (canalFiltro && card.canal !== canalFiltro) return false;
    if (carteiraFiltro && card.carteira !== carteiraFiltro) return false;
    if (responsavelFiltro && card.responsavel !== responsavelFiltro) return false;
    if (cobrancaFiltro === 'sem-manual' && card.manual) return false;
    if (cobrancaFiltro === 'com-manual' && !card.manual) return false;
    if (cobrancaFiltro === 'automatico' && !card.automatico) return false;
    const v = vencKey(card.vencimento);
    if (periodo.de && v < periodo.de) return false;
    if (periodo.ate && v > periodo.ate) return false;
    return passaSituacao(card);
  };
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const limpar = () => setSel(new Set());
  /** Marca/desmarca todos os ids de uma coluna de uma vez. */
  const toggleColuna = (ids: string[]) => setSel((s) => {
    const n = new Set(s);
    const todos = ids.length > 0 && ids.every((id) => n.has(id));
    ids.forEach((id) => (todos ? n.delete(id) : n.add(id)));
    return n;
  });

  async function acao(tipo: 'disparar' | 'pausar' | 'retomar', idsArg?: string[]) {
    const ids = idsArg ?? [...sel];
    if (!ids.length) return;
    setBusy(true); setMsg('');
    try {
      if (tipo === 'disparar') {
        const r = await api<{ enfileirados: number; falhas: number }>('/reguas/andamento/disparar', { method: 'POST', body: { invoiceIds: ids } });
        setMsg(`✓ ${r.enfileirados} disparo(s) na fila${r.enfileirados > 1 ? ' — enviados espaçados pelo intervalo da régua' : ''}${r.falhas ? ` · ${r.falhas} falharam` : ''}.`);
      } else {
        const r = await api<{ alteradas: number }>('/reguas/andamento/pausar', { method: 'POST', body: { invoiceIds: ids, pausar: tipo === 'pausar' } });
        setMsg(`✓ ${r.alteradas} cobrança(s) ${tipo === 'pausar' ? 'pausada(s)' : 'retomada(s)'}.`);
      }
      limpar(); carregar(true);
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro na ação'); }
    setBusy(false);
  }

  const totalAbertas = dados?.colunas
    .filter((c) => c.key !== 'encerradas')
    .reduce((s, c) => s + c.cards.filter(passaFiltro).length, 0) ?? 0;
  return (
    <div className="pb-16">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <PageTitle title="Esteira de cobrança" subtitle="Em qual etapa da régua cada fatura em aberto está agora. Selecione cards para disparar ou pausar em lote." />
        <div className="flex flex-wrap items-center gap-2">
          {dados?.regua && (
            <div className="relative">
              <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
              <input
                value={busca}
                onChange={(e) => { setBusca(e.target.value); limpar(); }}
                placeholder="Buscar cliente..."
                className="w-48 rounded-lg border border-line bg-surface py-2 pl-8 pr-8 text-sm outline-none focus:border-primary"
              />
              {busca && (
                <button onClick={() => { setBusca(''); limpar(); }} title="Limpar busca" className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-ink"><X size={14} /></button>
              )}
            </div>
          )}
          {dados?.regua && (
            <div className="relative">
              <button onClick={() => setMenuPeriodo((v) => !v)} className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium transition ${menuPeriodo || periodoAtual !== 'tudo' ? 'border-primary bg-primary-tint text-primary' : 'border-line text-ink hover:bg-canvas'}`}><CalendarDays size={15} /> {periodoLabel[periodoAtual]} <ChevronDown size={14} /></button>
              {menuPeriodo && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setMenuPeriodo(false)} />
                  <div className="absolute right-0 z-20 mt-1 w-72 rounded-lg border border-line bg-surface p-2 shadow-lg">
                    {([['hoje', 'Hoje'], ['mes', 'Este mês'], ['ano', 'Este ano'], ['tudo', 'Todo o período']] as const).map(([k, label]) => (
                      <button key={k} onClick={() => { aplicarPeriodo(k); setMenuPeriodo(false); }} className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-primary-tint">
                        <span className={`inline-block h-3.5 w-3.5 shrink-0 rounded-full border-2 ${periodoAtual === k ? 'border-4 border-primary' : 'border-line'}`} />
                        <span className={periodoAtual === k ? 'font-medium text-primary' : 'text-ink'}>{label}</span>
                      </button>
                    ))}
                    <div className="mt-1 rounded-md border-t border-line px-2 pb-1 pt-2">
                      <div className="mb-2 flex items-center gap-2 text-sm"><span className={`inline-block h-3.5 w-3.5 shrink-0 rounded-full border-2 ${periodoAtual === 'custom' ? 'border-4 border-primary' : 'border-line'}`} /> <span className={periodoAtual === 'custom' ? 'font-medium text-primary' : 'text-ink'}>Personalizado</span></div>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="block"><span className="mb-1 block text-[11px] text-muted">De</span>
                          <input type="date" value={periodo.de} onChange={(e) => { setPeriodo((s) => ({ ...s, de: e.target.value })); limpar(); }} className="w-full rounded-md border border-primary/30 bg-primary-tint/30 px-2 py-1.5 text-xs outline-none focus:border-primary focus:ring-2 focus:ring-primary/20" />
                        </label>
                        <label className="block"><span className="mb-1 block text-[11px] text-muted">Até</span>
                          <input type="date" value={periodo.ate} onChange={(e) => { setPeriodo((s) => ({ ...s, ate: e.target.value })); limpar(); }} className="w-full rounded-md border border-primary/30 bg-primary-tint/30 px-2 py-1.5 text-xs outline-none focus:border-primary focus:ring-2 focus:ring-primary/20" />
                        </label>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
          {canaisDisponiveis.length > 1 && (
            <select value={canalFiltro} onChange={(e) => setCanalFiltro(e.target.value)} className="rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-primary">
              <option value="">Todos os canais</option>
              {canaisDisponiveis.map((c) => <option key={c} value={c}>{canalLabel[c] || c}</option>)}
            </select>
          )}
          <select value={cobrancaFiltro} onChange={(e) => setCobrancaFiltro(e.target.value)} title="Filtrar pelo tipo de cobrança já feita" className="rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-primary">
            <option value="">Toda cobrança</option>
            <option value="sem-manual">Sem cobrança manual</option>
            <option value="com-manual">Já cobrados manualmente</option>
            <option value="automatico">Já enviados pelo automático</option>
          </select>
          {dados?.carteira && !dados.carteira.visivel && dados.carteira.todas.length > 1 && (
            <select value={carteiraFiltro} onChange={(e) => setCarteiraFiltro(e.target.value)} className="rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-primary">
              <option value="">Todas as carteiras</option>
              {dados.carteira.todas.map((c) => <option key={c.id} value={c.nome}>{c.nome}</option>)}
            </select>
          )}
          {responsaveisDisponiveis.length > 1 && (
            <select value={responsavelFiltro} onChange={(e) => setResponsavelFiltro(e.target.value)} className="rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-primary">
              <option value="">Todos os responsáveis</option>
              {responsaveisDisponiveis.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          )}
          {dados && dados.reguas.length > 1 && (
            <select value={ruleId} onChange={(e) => { setRuleId(e.target.value); limpar(); }} aria-label="Régua" className="rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-primary">
              <option value="">Todas as réguas</option>
              {dados.reguas.map((r) => <option key={r.id} value={r.id}>{r.nome}{r.faixaRisco ? ` · ${faixaLabel[r.faixaRisco] || r.faixaRisco}` : ''}</option>)}
            </select>
          )}
          <div role="group" aria-label="Colunas da esteira" className="flex overflow-hidden rounded-lg border border-line text-sm">
            <button onClick={() => trocarModo('regua')} aria-pressed={modo === 'regua'} className={`px-3 py-2 ${modo === 'regua' ? 'bg-primary text-white' : 'bg-surface text-muted hover:bg-canvas'}`}>Colunas da régua</button>
            <button onClick={() => trocarModo('colunas')} aria-pressed={modo === 'colunas'} className={`border-l border-line px-3 py-2 ${modo === 'colunas' ? 'bg-primary text-white' : 'bg-surface text-muted hover:bg-canvas'}`}>Colunas próprias</button>
          </div>
          {modo === 'colunas' && podeEditarColunas && (
            <button onClick={() => setEditarColunas(true)} className="flex items-center gap-2 rounded-lg border border-primary/40 bg-primary-tint px-3 py-2 text-sm font-medium text-primary hover:bg-primary hover:text-white"><Columns3 size={15} /> Editar colunas</button>
          )}
          <button onClick={() => carregar()} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm hover:bg-canvas"><RefreshCw size={15} /> Atualizar</button>
        </div>
      </div>

      {!loading && dados?.regua && (
        <div className="mb-3 flex flex-wrap gap-1.5">
          {([
            ['', 'Todas'],
            ['vencidas', 'Vencidas'],
            ['avencer', 'A vencer'],
          ] as const).map(([v, label]) => (
            <button
              key={v || 'todas'}
              onClick={() => { setSituacao(v); limpar(); }}
              className={`rounded-full border px-3 py-1 text-xs font-medium transition ${situacao === v ? 'border-primary bg-primary-tint text-primary' : 'border-line text-muted hover:bg-canvas'}`}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {msg && <p className="mb-3 text-sm text-primary">{msg}</p>}
      {loading && (
        <div role="status" aria-label="Carregando" className="flex gap-3 overflow-hidden">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="w-72 shrink-0 rounded-lg border border-line bg-surface p-3">
              <Esqueleto className="mb-3 h-5 w-32" />
              <div className="space-y-2">{Array.from({ length: 3 }).map((__, j) => <Esqueleto key={j} className="h-20" />)}</div>
            </div>
          ))}
        </div>
      )}

      {!loading && dados && !dados.regua && (
        <div className="rounded-lg border border-dashed border-line bg-surface p-10 text-center text-sm text-muted">
          Nenhuma régua ativa. Crie e ative uma régua em <Link href="/reguas" className="text-primary underline">Réguas</Link> para acompanhar aqui.
        </div>
      )}

      {!loading && dados?.regua && (
        <>
          {dados.truncado && (
            <div className="mb-3 flex items-start gap-2 rounded-lg bg-warning-tint p-3 text-sm text-warn">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <span>
                Você tem <b>{dados.totalAbertas}</b> faturas em cobrança, mas a esteira mostra só as <b>{dados.teto}</b> mais
                antigas. Um passivo desse tamanho quase sempre é histórico importado do ERP —
                defina a janela de importação em <Link href="/integracoes" className="underline">Integrações</Link> e
                aplique o corte no histórico.
              </span>
            </div>
          )}
          <div className="mb-3 flex items-center justify-between gap-3">
            <p className="text-sm text-muted">
              Régua <b className="text-ink">{dados.regua.nome}</b> · <b className="text-ink">{totalAbertas}</b> fatura(s) em aberto.
              {!!dados.pausadasOcultas && <> · <b className="text-ink">{dados.pausadasOcultas}</b> pausada(s) fora da esteira.</>}
              {dados.carteira?.visivel && <> · carteira: <b className="text-ink">{dados.carteira.visivel.nome}</b></>}
              {dados.carteira?.somenteMeus && <> · <b className="text-ink">somente os seus clientes</b></>}
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                role="switch"
                aria-checked={verPausadas}
                onClick={() => { setVerPausadas((v) => !v); limpar(); }}
                title="Cobranças pausadas não são disparadas. Mostre-as só para retomar alguma."
                className="flex select-none items-center gap-2 text-xs font-medium text-muted"
              >
                <span className={`relative h-5 w-9 rounded-full transition ${verPausadas ? 'bg-primary' : 'bg-line'}`}>
                  <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-all ${verPausadas ? 'left-[18px]' : 'left-0.5'}`} />
                </span>
                Ver pausadas
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={somenteComCards}
                onClick={() => setSomenteComCards((v) => !v)}
                className="flex select-none items-center gap-2 text-xs font-medium text-muted"
              >
                <span className={`relative h-5 w-9 rounded-full transition ${somenteComCards ? 'bg-primary' : 'bg-line'}`}>
                  <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-all ${somenteComCards ? 'left-[18px]' : 'left-0.5'}`} />
                </span>
                Só com faturas
              </button>
              <div className="flex overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
                <button
                  type="button"
                  onClick={() => moverEsteira(-1)}
                  aria-label="Mover esteira para a esquerda"
                  title="Mover para a esquerda"
                  className="flex h-8 w-9 items-center justify-center text-muted transition hover:bg-canvas hover:text-primary active:bg-primary-tint"
                >
                  <ChevronLeft size={18} />
                </button>
                <button
                  type="button"
                  onClick={() => moverEsteira(1)}
                  aria-label="Mover esteira para a direita"
                  title="Mover para a direita"
                  className="flex h-8 w-9 items-center justify-center border-l border-line text-muted transition hover:bg-canvas hover:text-primary active:bg-primary-tint"
                >
                  <ChevronRight size={18} />
                </button>
              </div>
            </div>
          </div>
          {modo === 'colunas' && dados.modo !== 'colunas' && (
            <div className="mb-3 rounded-lg border border-dashed border-primary/40 bg-primary-tint p-4 text-sm text-ink">
              <b>Nenhuma coluna própria ainda.</b> Crie colunas com os nomes que a equipe usa (ex.: Negociando, Aguardando comprovante, Rescisão) — os cards podem entrar sozinhos por dias de atraso ou ser arrastados entre elas. Enquanto isso, a esteira mostra as colunas da régua.
              {podeEditarColunas
                ? <button onClick={() => setEditarColunas(true)} className="ml-2 rounded bg-primary px-3 py-1 text-xs font-medium text-white">Criar colunas</button>
                : <span className="ml-1 text-muted">Peça a um administrador para criar.</span>}
            </div>
          )}
          <div ref={esteiraRef} className="overflow-x-auto pb-3">
            <div className="flex gap-3" style={{ minWidth: 'min-content' }}>
              {dados.colunas
                .filter((c) => !somenteComCards || c.cards.some(passaFiltro) || c.key.startsWith('col:')) // coluna própria vazia continua: é onde se solta o card
                .map((c) => {
                const cards = c.cards.filter(passaFiltro);
                const quantidadeVisivel = visiveisPorColuna[c.key] ?? CARDS_POR_LOTE;
                const selecionavelCol = c.key !== 'encerradas' && c.key !== 'sem-contato';
                const idsCol = selecionavelCol ? cards.map((x) => x.invoiceId) : [];
                const todosCol = idsCol.length > 0 && idsCol.every((id) => sel.has(id));
                return (
                  <div key={c.key}
                    onDragOver={(e) => { if (arrastando && (c.key.startsWith('col:') || c.key === 'sem-coluna')) e.preventDefault(); }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const ids = (e.dataTransfer.getData('text/plain') || '').split(',').filter(Boolean);
                      setArrastando(null);
                      if (c.key.startsWith('col:')) moverPara(ids, c.colunaId!);
                      else if (c.key === 'sem-coluna') moverPara(ids, null);
                    }}
                    className={`flex w-72 shrink-0 flex-col rounded-lg border bg-canvas transition ${arrastando && (c.key.startsWith('col:') || c.key === 'sem-coluna') ? 'border-primary/60 ring-2 ring-primary/20' : 'border-line'}`}>
                    <div className="rounded-t-lg border-t-4 bg-surface px-3 py-2.5" style={{ borderTopColor: corDaColuna(c.key) }}>
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          {selecionavelCol && idsCol.length > 0 && (
                            <input type="checkbox" checked={todosCol} onChange={() => toggleColuna(idsCol)} title="Selecionar todos desta coluna" className="h-3.5 w-3.5 cursor-pointer accent-primary" />
                          )}
                          <span className="truncate text-sm font-semibold text-ink">{c.label}</span>
                        </div>
                        <span className="rounded-full bg-canvas px-2 py-0.5 text-xs font-medium text-muted">{cards.length}</span>
                      </div>
                      {c.key.startsWith('col:') && c.diaMinimo !== null && c.diaMinimo !== undefined && (
                        <div className="mt-0.5 text-[11px] text-muted">entra sozinho a partir de {c.diaMinimo < 0 ? `${-c.diaMinimo} dia(s) antes` : `D+${c.diaMinimo}`}</div>
                      )}
                      {c.key === 'sem-coluna' && <div className="mt-0.5 text-[11px] text-muted">arraste para uma coluna</div>}
                      {c.key === 'falharam' && idsCol.length > 0 && (
                        <button onClick={() => acao('disparar', idsCol)} disabled={busy} className="mt-2 flex w-full items-center justify-center gap-1.5 rounded border border-[#C8392F]/40 bg-danger-tint px-2 py-1 text-xs font-medium text-danger hover:opacity-90 disabled:opacity-60"><Send size={12} /> Reenviar todos</button>
                      )}
                    </div>
                    <div
                      onScroll={(e) => carregarMaisCards(e, c.key, cards.length)}
                      className="flex-1 space-y-2 overflow-y-auto p-2"
                      style={{ maxHeight: 'calc(100vh - 260px)' }}
                    >
                      {cards.slice(0, quantidadeVisivel).map((card) => {
                        const p = prazoLabel(card.diffDias);
                        const marcado = sel.has(card.invoiceId);
                        const selecionavel = c.key !== 'encerradas' && c.key !== 'sem-contato';
                        return (
                          <div
                            key={card.invoiceId}
                            draggable={dados.modo === 'colunas' && selecionavel}
                            onDragStart={(e) => {
                              // Arrastar um card selecionado leva a seleção inteira junto.
                              const ids = sel.has(card.invoiceId) ? [...sel] : [card.invoiceId];
                              e.dataTransfer.setData('text/plain', ids.join(','));
                              e.dataTransfer.effectAllowed = 'move';
                              setArrastando(card.invoiceId);
                            }}
                            onDragEnd={() => setArrastando(null)}
                            onClick={() => setNotaDe({ customerId: card.customerId, nome: card.nome, invoiceId: c.key !== 'encerradas' ? card.invoiceId : undefined })}
                            title="Abrir a linha do tempo do cliente"
                            className={`cursor-pointer rounded-lg border bg-surface p-2.5 shadow-sm transition ${marcado ? 'border-primary ring-1 ring-primary/40' : 'border-line hover:border-primary/40'}`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                {selecionavel && <input type="checkbox" checked={marcado} onChange={() => toggle(card.invoiceId)} onClick={(e) => e.stopPropagation()} className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-primary" />}
                                <span className="truncate text-sm font-medium text-ink" title={card.nome}>{card.nome}</span>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <span className="tabular text-sm font-semibold text-ink">{brl(card.valor)}</span>
                                <button type="button" onClick={(e) => { e.stopPropagation(); setNotaDe({ customerId: card.customerId, nome: card.nome }); }} title="Linha do tempo (notas, promessas, disparos)" className="text-muted hover:text-primary"><StickyNote size={13} /></button>
                                <Link href={`/clientes/${card.customerId}`} onClick={(e) => e.stopPropagation()} title="Abrir cliente" className="text-muted hover:text-primary"><ExternalLink size={13} /></Link>
                              </div>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs">
                              {c.key === 'encerradas'
                                ? <span className={`rounded-full px-2 py-0.5 font-medium ${card.status === 'PAGA' ? 'bg-success-tint text-success' : 'bg-canvas text-muted'}`}>{card.status === 'PAGA' ? 'Paga' : 'Cancelada'}</span>
                                : <span className={p.cls}>{p.txt}</span>}
                              {c.key === 'sem-contato'
                                ? <span className="flex items-center gap-1 text-warn"><Phone size={12} /> sem contato</span>
                                : card.automatico
                                  ? <button type="button" onClick={(e) => { e.stopPropagation(); setHistorico({ invoiceId: card.invoiceId, nome: card.nome }); }} title="Último envio AUTOMÁTICO (régua) — ver o que foi enviado e quando" className="flex items-center gap-1 rounded hover:underline"><Bot size={13} className="text-muted" aria-label="automático" /><span className="text-[11px] font-medium uppercase text-muted">auto ·</span>{disparoBadge(card.automatico.status)}</button>
                                  : <button type="button" onClick={(e) => { e.stopPropagation(); setDiagnostico({ invoiceId: card.invoiceId, nome: card.nome }); }} title="A régua ainda não enviou nada. Clique para ver por quê." className="flex items-center gap-1 rounded text-muted hover:text-primary"><Bot size={13} /> <span className="text-[11px] font-medium uppercase">auto ·</span> sem envio ainda <span className="font-medium text-primary underline-offset-2 hover:underline">· por quê?</span></button>}
                            </div>
                            {c.key !== 'encerradas' && c.key !== 'sem-contato' && (
                              card.manual
                                ? <div className="mt-1 flex items-center gap-1 text-[11px] font-semibold text-success" title="Último envio manual"><Send size={11} /> MANUAL · cobrado em {new Date(card.manual.quando).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}{card.manual.por ? ` · ${card.manual.por}` : ''}</div>
                                : <div className="mt-1 flex items-center gap-1 text-[11px] font-bold uppercase text-danger" title="Ninguém cobrou este cliente manualmente ainda"><Send size={11} /> MANUAL · ninguém cobrou ainda</div>
                            )}
                            {!dados.carteira?.visivel && dados.carteira?.todas && dados.carteira.todas.length > 1 && card.carteira && (
                              <div className="mt-1 text-[11px] text-muted">carteira: {card.carteira}</div>
                            )}
                            {card.clientePausado && <div className="mt-1 flex items-center gap-1 text-[11px] font-bold uppercase text-danger" title={card.clientePausadoMotivo ?? undefined}><PauseIcon size={11} /> Cobrança desligada</div>}
                            {card.pausada && <div className="mt-1 flex items-center gap-1 text-[11px] font-medium text-warn"><PauseIcon size={11} /> cobrança pausada</div>}
                            {card.colunaManual && <div className="mt-1 text-[10px] text-muted" title="Colocado nesta coluna à mão — não segue a regra de dias">movido à mão</div>}
                            {card.promessaSituacao === 'PAUSADA' && card.promessaAte && (
                              <div className="mt-1 flex items-center gap-1 rounded bg-danger-tint px-1.5 py-0.5 text-[11px] font-bold uppercase tracking-wide text-danger" title="A régua não cobra este cliente até a data prometida">
                                <PauseIcon size={11} /> Pausada por promessa · até {new Date(card.promessaAte).toLocaleDateString('pt-BR', { timeZone: 'UTC', day: '2-digit', month: '2-digit' })}
                              </div>
                            )}
                            {card.promessaSituacao === 'VENCIDA' && card.promessaAte && (
                              <div className="mt-1 text-[11px] font-medium text-warn">Promessa não cumprida ({new Date(card.promessaAte).toLocaleDateString('pt-BR', { timeZone: 'UTC', day: '2-digit', month: '2-digit' })}) · régua retomada</div>
                            )}
                            {contratoEncerrado(card.statusContrato) && <div className="mt-1 flex items-center gap-1 text-[11px] font-medium text-danger"><AlertTriangle size={11} /> contrato {card.statusContrato!.toLowerCase()}</div>}
                            {card.alertaSerasa ? (
                              <div className="mt-1 flex items-center gap-1 text-[11px] font-medium text-danger"><AlertTriangle size={11} /> enviar ao Serasa</div>
                            ) : card.alertaRescisao ? (
                              <div className="mt-1 flex items-center gap-1 text-[11px] font-medium text-warn"><AlertTriangle size={11} /> rescisão pendente</div>
                            ) : null}
                            {!!card.tags?.length && (
                              <div className="mt-1 flex flex-wrap gap-1">
                                {card.tags.map((t) => <span key={t} className="rounded-full bg-primary-tint px-1.5 py-0.5 text-[10px] font-medium text-primary">{t}</span>)}
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {cards.length > quantidadeVisivel && (
                        <div className="px-1 py-2 text-center text-xs text-muted">
                          Role para carregar mais · {cards.length - quantidadeVisivel} restante(s)
                        </div>
                      )}
                      {cards.length === 0 && <div className="px-2 py-6 text-center text-xs text-muted">—</div>}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      {historico && <HistoricoModal invoiceId={historico.invoiceId} nome={historico.nome} onClose={() => setHistorico(null)} onDiagnostico={() => { setDiagnostico(historico); setHistorico(null); }} />}
      {diagnostico && <DiagnosticoEnvio invoiceId={diagnostico.invoiceId} nome={diagnostico.nome} onClose={() => setDiagnostico(null)} />}
      {notaDe && (
        <TimelineModal
          customerId={notaDe.customerId} nome={notaDe.nome} onClose={() => setNotaDe(null)} onChange={() => carregar(true)}
          onEnviar={notaDe.invoiceId ? () => { const n = notaDe; setNotaDe(null); setMensagemPara({ ids: [n.invoiceId!], nome: n.nome }); } : undefined}
        />
      )}
      {editarColunas && <EditorColunas onClose={() => setEditarColunas(false)} onSalvo={() => carregar(true)} />}
      {mensagemPara && (
        <EnviarModal
          invoiceIds={mensagemPara.ids}
          nome={mensagemPara.nome}
          onClose={() => setMensagemPara(null)}
          onEnviado={(m) => { setMensagemPara(null); limpar(); carregar(true); setMsg(m); }}
        />
      )}

      {sel.size > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface/95 px-4 py-3 shadow-[0_-4px_12px_rgba(0,0,0,0.06)] backdrop-blur">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-ink">{sel.size} selecionada(s)</span>
            <div className="ml-auto flex flex-wrap gap-2">
              <button onClick={() => setMensagemPara({ ids: [...sel] })} disabled={busy} className="flex items-center gap-1.5 rounded-lg bg-primary px-4 py-1.5 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60"><Send size={14} /> Enviar</button>
              {dados?.modo === 'colunas' && (dados.colunasProprias?.length ?? 0) > 0 && (
                <select value="" onChange={(e) => { const v = e.target.value; if (v) moverPara([...sel], v === 'sem' ? null : v); }} disabled={busy} aria-label="Mover para a coluna" className="rounded-lg border border-line bg-surface px-3 py-1.5 text-sm outline-none focus:border-primary">
                  <option value="">Mover para…</option>
                  {dados.colunasProprias!.map((cp) => <option key={cp.id} value={cp.id}>{cp.nome}</option>)}
                  <option value="sem">Sem coluna (volta à regra de dias)</option>
                </select>
              )}
              <button onClick={() => acao('pausar')} disabled={busy} className="flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-sm hover:bg-canvas disabled:opacity-60"><Pause size={14} /> Pausar cobrança</button>
              <button onClick={() => acao('retomar')} disabled={busy} className="flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-sm hover:bg-canvas disabled:opacity-60"><Play size={14} /> Retomar</button>
              <button onClick={limpar} className="rounded-lg px-3 py-1.5 text-sm text-muted hover:text-ink">Limpar</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface TemplateDisparo { id: string; reguaNome: string; canal: string; templateName: string | null; resumo: string }
interface ContaCanal { id: string; canal: string; apelido: string; ativo: boolean; numero?: string | null; oficial?: boolean }

const VARIAVEIS_MSG = ['{{nome}}', '{{valor}}', '{{vencimento}}', '{{pix}}', '{{link}}'];

/**
 * Mensagem ESCRITA pelo operador, direto da esteira (texto livre com variáveis).
 * Fica registrada como contato manual de quem enviou. WhatsApp oficial (WABA) não
 * entrega texto livre fora da janela de 24h — para ele, o caminho é "Escolher template".
 */
function EnviarMensagemModal({ invoiceIds, nome, onClose, onEnviado, embutido }: { invoiceIds: string[]; nome?: string; onClose: () => void; onEnviado: (msg: string) => void; embutido?: boolean }) {
  const [contas, setContas] = useState<ContaCanal[]>([]);
  const [contaId, setContaId] = useState('');
  const [texto, setTexto] = useState('Olá {{nome}}, aqui é da cobrança. ');
  const [assunto, setAssunto] = useState('Sua fatura de {{valor}}');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    api<ContaCanal[]>('/canais').then((cs) => {
      const ok = cs.filter((c) => c.ativo && ['WHATSAPP_CLOUD', 'WHATSAPP_EVOLUTION', 'WHATSAPP_UAZAPI', 'NX_SYSTEMS', 'EMAIL', 'SMS'].includes(c.canal));
      setContas(ok);
      const primeira = ok.find((c) => !c.oficial && c.canal !== 'WHATSAPP_CLOUD') ?? ok[0];
      if (primeira) setContaId(primeira.id);
    }).catch(() => {});
  }, []);

  const conta = contas.find((c) => c.id === contaId);
  const oficial = !!conta && (conta.canal === 'WHATSAPP_CLOUD' || conta.oficial === true);

  function inserir(v: string) {
    const el = ref.current;
    if (!el) return setTexto((t) => t + v);
    const ini = el.selectionStart ?? texto.length;
    const fim = el.selectionEnd ?? texto.length;
    setTexto(texto.slice(0, ini) + v + texto.slice(fim));
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(ini + v.length, ini + v.length); });
  }

  async function enviar() {
    if (!texto.trim() || !contaId) return setMsg('Escreva a mensagem e escolha o número.');
    setBusy(true); setMsg('');
    try {
      const r = await api<{ enfileirados: number; falhas: number; erros: { erro: string }[] }>('/reguas/andamento/mensagem', {
        method: 'POST', body: { invoiceIds, texto, channelAccountId: contaId, assunto },
      });
      if (!r.enfileirados && r.erros.length) { setMsg(r.erros[0].erro); setBusy(false); return; }
      onEnviado(`✓ ${r.enfileirados} mensagem(ns) enviada(s)${r.falhas ? ` · ${r.falhas} não puderam ser enviadas (${r.erros[0]?.erro ?? 'erro'})` : ''}. Acompanhe em Disparos.`);
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); setBusy(false); }
  }

  return (
    <Moldura embutido={embutido} titulo="Escrever mensagem" onClose={onClose}>
        <p className="mb-3 text-sm text-muted">{nome ? <>Para <b className="text-ink">{nome}</b>. </> : null}Fica registrada como contato manual seu.</p>

        <label className="mb-3 block text-sm"><span className="mb-1 block text-xs text-muted">Enviar pelo número / canal</span>
          <select value={contaId} onChange={(e) => setContaId(e.target.value)} className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
            {contas.length === 0 && <option value="">Nenhuma conta ativa</option>}
            {contas.map((c) => <option key={c.id} value={c.id}>{c.apelido}{c.numero ? ` · ${c.numero}` : ''} ({canalLabel[c.canal] ?? c.canal}{c.oficial ? ', oficial' : ''})</option>)}
          </select>
        </label>
        {oficial && (
          <p className="mb-3 rounded border border-line bg-warning-tint p-2 text-xs text-warn">
            WhatsApp <b>oficial</b>: a Meta só entrega texto livre se o cliente escreveu nas últimas 24h. Fora disso a mensagem falha — use a aba <b>Escolher template</b> (template aprovado) ou outro número.
          </p>
        )}
        {conta?.canal === 'EMAIL' && (
          <label className="mb-3 block text-sm"><span className="mb-1 block text-xs text-muted">Assunto do e-mail</span>
            <input value={assunto} onChange={(e) => setAssunto(e.target.value)} className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary" />
          </label>
        )}
        <label className="mb-1 block text-sm"><span className="mb-1 block text-xs text-muted">Mensagem</span>
          <textarea ref={ref} value={texto} onChange={(e) => setTexto(e.target.value)} rows={5} maxLength={4000} className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary" />
        </label>
        <div className="mb-3 flex flex-wrap items-center gap-1.5 text-xs text-muted">
          Inserir:
          {VARIAVEIS_MSG.map((v) => <button key={v} type="button" onClick={() => inserir(v)} className="rounded-full border border-line px-2 py-0.5 font-mono hover:border-primary hover:text-primary">{v}</button>)}
        </div>

        {msg && <p className="mb-2 text-sm text-danger">{msg}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Cancelar</button>
          <button onClick={enviar} disabled={busy || !contaId || !texto.trim()} className="flex items-center gap-1.5 rounded bg-primary px-5 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60"><Send size={14} /> {busy ? 'Enviando...' : 'Enviar'}</button>
        </div>
    </Moldura>
  );
}

/** Janela (ou só o conteúdo, quando embutido dentro de outra janela). */
function Moldura({ embutido, titulo, onClose, children }: { embutido?: boolean; titulo: string; onClose: () => void; children: React.ReactNode }) {
  if (embutido) return <div>{children}</div>;
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-lg rounded-lg bg-surface p-6 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">{titulo}</h2>
          <button onClick={onClose} aria-label="Fechar" className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

type ModoEnvio = 'regua' | 'template' | 'texto';

/**
 * UM botão "Enviar" para tudo: a etapa atual da régua, um template escolhido ou
 * uma mensagem escrita na hora. Mesma janela para a seleção e para um cliente só.
 */
function EnviarModal({ invoiceIds, nome, onClose, onEnviado }: { invoiceIds: string[]; nome?: string; onClose: () => void; onEnviado: (msg: string) => void }) {
  const [modo, setModo] = useState<ModoEnvio>('regua');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  async function dispararEtapa() {
    setBusy(true); setMsg('');
    try {
      const r = await api<{ enfileirados: number; falhas: number; erros?: { erro: string }[] }>('/reguas/andamento/disparar', { method: 'POST', body: { invoiceIds } });
      if (!r.enfileirados && r.erros?.length) { setMsg(r.erros[0].erro); setBusy(false); return; }
      onEnviado(`✓ ${r.enfileirados} disparo(s) na fila${r.enfileirados > 1 ? ' — enviados espaçados pelo intervalo da régua' : ''}${r.falhas ? ` · ${r.falhas} falharam` : ''}.`);
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); setBusy(false); }
  }
  const opcoes: [ModoEnvio, string, string][] = [
    ['regua', 'Etapa da régua', 'a mensagem do passo atual'],
    ['template', 'Escolher template', 'outro modelo aprovado'],
    ['texto', 'Escrever mensagem', 'texto seu, na hora'],
  ];
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-lg bg-surface p-6 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Enviar para {nome ?? `${invoiceIds.length} cliente(s)`}</h2>
          <button onClick={onClose} aria-label="Fechar" className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
        </div>
        <p className="mb-3 text-xs text-muted">Escolha o que enviar. Tudo fica registrado como contato manual seu.</p>
        <div role="tablist" className="mb-4 grid grid-cols-3 gap-1.5">
          {opcoes.map(([k, t, d]) => (
            <button key={k} role="tab" aria-selected={modo === k} onClick={() => { setModo(k); setMsg(''); }}
              className={`rounded-lg border px-2 py-2 text-left transition ${modo === k ? 'border-primary bg-primary-tint' : 'border-line hover:border-primary/40'}`}>
              <div className={`text-sm font-medium ${modo === k ? 'text-primary' : 'text-ink'}`}>{t}</div>
              <div className="text-[11px] text-muted">{d}</div>
            </button>
          ))}
        </div>
        {modo === 'regua' && (
          <div>
            <p className="mb-4 text-sm text-muted">Envia agora a mensagem do passo em que {nome ? 'o cliente está' : 'cada cliente está'} na régua, pelo canal e número do passo. Mais de um cliente sai espaçado pelo intervalo da régua.</p>
            {msg && <p className="mb-2 text-sm text-danger">{msg}</p>}
            <div className="flex justify-end gap-2">
              <button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Cancelar</button>
              <button onClick={dispararEtapa} disabled={busy} className="flex items-center gap-1.5 rounded bg-primary px-5 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60"><Send size={14} /> {busy ? 'Enviando...' : 'Enviar agora'}</button>
            </div>
          </div>
        )}
        {modo === 'template' && <DispararComTemplateModal embutido invoiceIds={invoiceIds} onClose={onClose} onEnviado={onEnviado} />}
        {modo === 'texto' && <EnviarMensagemModal embutido invoiceIds={invoiceIds} nome={nome} onClose={onClose} onEnviado={onEnviado} />}
      </div>
    </div>
  );
}
/** Canais de WhatsApp são intercambiáveis pra fins de conta de envio (mesma família do backend). */
const FAMILIA_WHATSAPP = new Set(['WHATSAPP_CLOUD', 'NX_SYSTEMS', 'WHATSAPP_EVOLUTION', 'WHATSAPP_UAZAPI']);
const mesmoCanalFamilia = (a: string, b: string) => a === b || (FAMILIA_WHATSAPP.has(a) && FAMILIA_WHATSAPP.has(b));

/** Escolhe manualmente o template (passo de qualquer régua) e a conta/canal de envio, ignorando a etapa atual da régua. */
function DispararComTemplateModal({ invoiceIds, onClose, onEnviado, embutido }: { invoiceIds: string[]; onClose: () => void; onEnviado: (msg: string) => void; embutido?: boolean }) {
  const [templates, setTemplates] = useState<TemplateDisparo[]>([]);
  const [contas, setContas] = useState<ContaCanal[]>([]);
  const [stepId, setStepId] = useState('');
  const [channelAccountId, setChannelAccountId] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    api<TemplateDisparo[]>('/reguas/templates-disparo').then(setTemplates).catch(() => {});
    api<ContaCanal[]>('/canais').then((cs) => setContas(cs.filter((c) => c.ativo))).catch(() => {});
  }, []);

  const templateSel = templates.find((t) => t.id === stepId);
  const contasCompativeis = templateSel ? contas.filter((c) => mesmoCanalFamilia(c.canal, templateSel.canal)) : [];

  async function enviar() {
    if (!stepId || !channelAccountId) return setMsg('Escolha o template e a conta.');
    setBusy(true); setMsg('');
    try {
      const r = await api<{ enfileirados: number; falhas: number }>('/reguas/andamento/disparar-com-template', {
        method: 'POST', body: { invoiceIds, stepId, channelAccountId },
      });
      onEnviado(`✓ ${r.enfileirados} disparo(s) na fila com o template escolhido${r.falhas ? ` · ${r.falhas} falharam` : ''}.`);
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); setBusy(false); }
  }

  return (
    <Moldura embutido={embutido} titulo="Disparar com template escolhido" onClose={onClose}>
        <p className="mb-3 text-sm text-muted">Escolha o template aprovado e a conta que envia, em vez da etapa atual da régua.</p>

        <label className="mb-3 block text-sm"><span className="mb-1 block text-xs text-muted">Template</span>
          <select value={stepId} onChange={(e) => { setStepId(e.target.value); setChannelAccountId(''); }} className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
            <option value="">Selecione...</option>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.reguaNome} — {canalLabel[t.canal] ?? t.canal}{t.templateName ? ` (${t.templateName})` : ''} — {t.resumo}</option>)}
          </select>
        </label>

        <label className="mb-3 block text-sm"><span className="mb-1 block text-xs text-muted">Conta / número de envio</span>
          <select value={channelAccountId} onChange={(e) => setChannelAccountId(e.target.value)} disabled={!stepId} className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary disabled:opacity-60">
            <option value="">Selecione...</option>
            {contasCompativeis.map((c) => <option key={c.id} value={c.id}>{c.apelido} ({canalLabel[c.canal] ?? c.canal})</option>)}
          </select>
          {stepId && contasCompativeis.length === 0 && <span className="mt-1 block text-xs text-danger">Nenhuma conta ativa compatível com este canal.</span>}
        </label>

        {msg && <p className="mb-2 text-sm text-danger">{msg}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Cancelar</button>
          <button onClick={enviar} disabled={busy || !stepId || !channelAccountId} className="rounded bg-primary px-5 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60">{busy ? 'Enviando...' : 'Disparar'}</button>
        </div>
    </Moldura>
  );
}

interface DisparoHist {
  id: string;
  canal: string;
  canalNome: string | null;
  origem: string | null;
  conteudo: string | null;
  status: string;
  erro: string | null;
  enviadoEm: string | null;
  agendadoPara: string | null;
  createdAt: string;
}

/** Qual data mostrar e como chamá-la, conforme o estado do disparo. */
function quandoDoDisparo(d: DisparoHist): { label: string; valor: string | null } {
  if (['ENVIADO', 'ENTREGUE', 'LIDO'].includes(d.status)) return { label: 'Enviado em', valor: d.enviadoEm ?? d.createdAt };
  if (d.status === 'FILA') return { label: 'Agendado para', valor: d.agendadoPara ?? d.createdAt };
  return { label: 'Registrado em', valor: d.createdAt };
}

const statusHist: Record<string, { txt: string; cls: string }> = {
  ENVIADO: { txt: 'Enviado', cls: 'bg-success-tint text-success' },
  ENTREGUE: { txt: 'Entregue', cls: 'bg-success-tint text-success' },
  LIDO: { txt: 'Lido', cls: 'bg-success-tint text-success' },
  FILA: { txt: 'Na fila', cls: 'bg-warning-tint text-warn' },
  FALHA: { txt: 'Falhou', cls: 'bg-danger-tint text-danger' },
  IGNORADO: { txt: 'Ignorado', cls: 'bg-canvas text-muted' },
};
const dataHora = (s: string | null) => (s ? new Date(s).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

/** Histórico de disparos de uma fatura (abre ao clicar no selo do card). */
function HistoricoModal({ invoiceId, nome, onClose, onDiagnostico }: { invoiceId: string; nome: string; onClose: () => void; onDiagnostico?: () => void }) {
  const [rows, setRows] = useState<DisparoHist[] | null>(null);
  const [erro, setErro] = useState('');

  useEffect(() => {
    api<{ rows: DisparoHist[] }>(`/disparos/fatura/${invoiceId}`)
      .then((r) => setRows(r.rows))
      .catch((e) => setErro(e instanceof Error ? e.message : 'Erro ao carregar'));
  }, [invoiceId]);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-lg bg-surface shadow-lg">
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          <h2 className="flex items-center gap-2 text-base font-semibold text-ink"><History size={17} className="text-primary" /> Envios de {nome}</h2>
          <button onClick={onClose} className="rounded p-1 text-muted hover:bg-canvas hover:text-ink"><X size={18} /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {!rows && !erro && <p className="flex items-center gap-2 py-6 text-sm text-muted"><Loader2 size={15} className="animate-spin text-primary" /> Carregando...</p>}
          {erro && <p className="py-6 text-sm text-danger">{erro}</p>}
          {rows && rows.length === 0 && <p className="py-8 text-center text-sm text-muted">Nenhum disparo registrado para esta fatura ainda.</p>}
          {rows && rows.length > 0 && (
            <ol className="space-y-3">
              {rows.map((d) => {
                const s = statusHist[d.status] ?? { txt: d.status, cls: 'bg-canvas text-muted' };
                return (
                  <li key={d.id} className="rounded-lg border border-line bg-canvas p-3">
                    <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs">
                      <span className={`rounded-full px-2 py-0.5 font-medium ${s.cls}`}>{s.txt}</span>
                      <span className="font-medium text-ink">{canalLabel[d.canal] || d.canal}{d.canalNome ? ` · ${d.canalNome}` : ''}</span>
                      {d.origem && <span className="text-muted">· {d.origem}</span>}
                      {(() => { const q = quandoDoDisparo(d); return <span className="ml-auto text-muted">{q.label} {dataHora(q.valor)}</span>; })()}
                    </div>
                    {d.conteudo && <p className="whitespace-pre-wrap break-words rounded bg-surface p-2 text-sm text-ink">{d.conteudo}</p>}
                    {d.erro && <p className="mt-1.5 rounded bg-danger-tint px-2 py-1 text-xs text-danger"><b>Erro:</b> {d.erro}</p>}
                  </li>
                );
              })}
            </ol>
          )}
        </div>
        {onDiagnostico && (
          <div className="border-t border-line px-5 py-3">
            <button onClick={onDiagnostico} className="text-sm font-medium text-primary hover:underline">Por que não enviou hoje? Ver o próximo envio da régua</button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Linha do tempo do cliente (notas, promessas, disparos), direto do card da esteira — sem precisar abrir o cadastro. */
function TimelineModal({ customerId, nome, onClose, onChange, onEnviar }: { customerId: string; nome: string; onClose: () => void; onChange: () => void; onEnviar?: () => void }) {
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="flex h-[85vh] w-full max-w-3xl flex-col rounded-lg bg-surface shadow-lg">
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold text-ink"><StickyNote size={17} className="shrink-0 text-primary" /> <span className="truncate">Linha do tempo — {nome}</span></h2>
          <div className="flex shrink-0 items-center gap-2">
            {onEnviar && <button onClick={onEnviar} className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-white hover:bg-primary-hover"><Send size={14} /> Enviar</button>}
            <Link href={`/clientes/${customerId}`} className="flex items-center gap-1 rounded-lg border border-line px-3 py-1.5 text-sm text-muted hover:bg-canvas hover:text-primary"><ExternalLink size={14} /> Abrir cliente</Link>
            <button onClick={onClose} aria-label="Fechar" className="rounded p-1 text-muted hover:bg-canvas hover:text-ink"><X size={18} /></button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <Timeline customerId={customerId} onChange={onChange} />
        </div>
      </div>
    </div>
  );
}

/**
 * Editor das colunas próprias da esteira: nome, regra opcional "entra sozinho a
 * partir do dia X de atraso", ordem e exclusão. Cards movidos à mão ficam onde
 * foram colocados; os demais seguem a regra de dias.
 */
function EditorColunas({ onClose, onSalvo }: { onClose: () => void; onSalvo: () => void }) {
  const [colunas, setColunas] = useState<ColunaPropria[]>([]);
  const [novo, setNovo] = useState({ nome: '', dia: '' });
  const [erro, setErro] = useState('');
  const [busy, setBusy] = useState(false);
  const carregarLista = useCallback(() => { api<ColunaPropria[]>('/reguas/esteira-colunas').then(setColunas).catch(() => {}); }, []);
  useEffect(() => { carregarLista(); }, [carregarLista]);

  const dia = (v: string) => (v.trim() === '' ? null : Number(v));
  async function rodar(fn: () => Promise<unknown>) {
    setBusy(true); setErro('');
    try { await fn(); carregarLista(); onSalvo(); } catch (e) { setErro(e instanceof Error ? e.message : 'Erro'); }
    finally { setBusy(false); }
  }
  const criar = () => rodar(async () => {
    await api('/reguas/esteira-colunas', { method: 'POST', body: { nome: novo.nome, diaMinimo: dia(novo.dia) } });
    setNovo({ nome: '', dia: '' });
  });
  const salvar = (c: ColunaPropria, nome: string, d: string) => rodar(() => api(`/reguas/esteira-colunas/${c.id}`, { method: 'PUT', body: { nome, diaMinimo: dia(d) } }));
  const excluir = (c: ColunaPropria) => { if (window.confirm(`Excluir a coluna "${c.nome}"? Os cards dela voltam a seguir a regra de dias.`)) rodar(() => api(`/reguas/esteira-colunas/${c.id}`, { method: 'DELETE' })); };
  const mover = (i: number, d: -1 | 1) => {
    const ids = colunas.map((c) => c.id);
    const j = i + d;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    rodar(() => api('/reguas/esteira-colunas/ordem', { method: 'POST', body: { ids } }));
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-surface p-6 shadow-lg">
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Colunas próprias da esteira</h2>
          <button onClick={onClose} aria-label="Fechar" className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
        </div>
        <p className="mb-4 text-sm text-muted">
          Crie as etapas que a equipe usa, independentes da régua. Com <b className="text-ink">&quot;entra sozinho a partir do dia&quot;</b> o card cai na coluna quando o atraso chega lá
          (negativo = antes do vencimento); sem ele, o card só entra arrastando. Arrastar sempre vale mais que a regra. &quot;Pagas&quot; e &quot;Sem contato&quot; continuam automáticas.
        </p>
        <div className="mb-4 space-y-1.5">
          {colunas.length === 0 && <p className="text-sm text-muted">Nenhuma coluna ainda.</p>}
          {colunas.map((c, i) => <LinhaColuna key={c.id} c={c} i={i} total={colunas.length} busy={busy} onSalvar={salvar} onExcluir={excluir} onMover={mover} />)}
        </div>
        <div className="flex flex-wrap items-end gap-2 rounded border border-line bg-canvas p-3">
          <label className="text-sm"><span className="mb-1 block text-xs text-muted">Nova coluna</span>
            <input value={novo.nome} onChange={(e) => setNovo({ ...novo, nome: e.target.value })} placeholder="Ex.: Negociando" maxLength={40} className="w-52 rounded border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-primary" />
          </label>
          <label className="text-sm"><span className="mb-1 block text-xs text-muted">Entra sozinho a partir do dia (opcional)</span>
            <input value={novo.dia} onChange={(e) => setNovo({ ...novo, dia: e.target.value.replace(/[^\d-]/g, '') })} placeholder="ex.: 5" inputMode="numeric" className="w-28 rounded border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-primary" />
          </label>
          <button onClick={criar} disabled={busy || !novo.nome.trim()} className="rounded bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-60">Adicionar</button>
        </div>
        {erro && <p className="mt-2 text-sm text-danger">{erro}</p>}
        <div className="mt-4 flex justify-end"><button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Fechar</button></div>
      </div>
    </div>
  );
}

function LinhaColuna({ c, i, total, busy, onSalvar, onExcluir, onMover }: {
  c: ColunaPropria; i: number; total: number; busy: boolean;
  onSalvar: (c: ColunaPropria, nome: string, dia: string) => void; onExcluir: (c: ColunaPropria) => void; onMover: (i: number, d: -1 | 1) => void;
}) {
  const [nome, setNome] = useState(c.nome);
  const [dia, setDia] = useState(c.diaMinimo === null ? '' : String(c.diaMinimo));
  const mudou = nome.trim() !== c.nome || dia !== (c.diaMinimo === null ? '' : String(c.diaMinimo));
  return (
    <div className="flex flex-wrap items-center gap-2 rounded border border-line px-3 py-2">
      <div className="flex flex-col">
        <button onClick={() => onMover(i, -1)} disabled={busy || i === 0} aria-label="Subir" className="text-muted hover:text-primary disabled:opacity-30"><ChevronLeft size={14} className="rotate-90" /></button>
        <button onClick={() => onMover(i, 1)} disabled={busy || i === total - 1} aria-label="Descer" className="text-muted hover:text-primary disabled:opacity-30"><ChevronRight size={14} className="rotate-90" /></button>
      </div>
      <input value={nome} onChange={(e) => setNome(e.target.value)} maxLength={40} aria-label="Nome da coluna" className="w-52 rounded border border-line px-2 py-1 text-sm outline-none focus:border-primary" />
      <label className="flex items-center gap-1 text-xs text-muted">a partir do dia
        <input value={dia} onChange={(e) => setDia(e.target.value.replace(/[^\d-]/g, ''))} placeholder="só à mão" inputMode="numeric" aria-label="Entra sozinho a partir do dia" className="w-20 rounded border border-line px-2 py-1 text-sm outline-none focus:border-primary" />
      </label>
      {mudou && <button onClick={() => onSalvar(c, nome, dia)} disabled={busy} className="rounded bg-primary px-3 py-1 text-xs font-medium text-white disabled:opacity-60">Salvar</button>}
      <button onClick={() => onExcluir(c)} disabled={busy} className="ml-auto rounded border border-line px-3 py-1 text-xs text-danger hover:bg-danger-tint disabled:opacity-60">Excluir</button>
    </div>
  );
}
