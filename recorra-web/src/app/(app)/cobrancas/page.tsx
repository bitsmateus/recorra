'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import { Download, Pencil, Trash2, X, Filter, Plus, FileSpreadsheet, FileDown, ChevronDown, ChevronUp, ArrowUpDown, Receipt, Copy, ExternalLink, Check, HelpCircle, RefreshCw, CalendarDays, Eye, EyeOff } from 'lucide-react';
import { ImportWizard } from '@/components/ImportWizard';
import { api } from '@/lib/api';
import { nomeGateway } from '@/lib/gateway-nome';
import { acompanharSincronizacao, lerStatusSincronizacao, mensagemSincronizacao, sincronizarFontesAteTerminar, type EstadoSincronizacao } from '@/lib/sincronizar-fontes';
import { PageTitle, brl } from '@/components/ui';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { toCsv, baixarArquivo } from '@/lib/csv';
import { mascaraDoc, mascaraTelefone, dataVenc } from '@/lib/format';

// Aceita valor em formato BR (109,90 ou 1.109,90) ou com ponto decimal (109.90).
/** R$ ou máscara, pela mesma preferência do botão "Ocultar valores" (usada nas janelas da página). */
function brlOculto(v: number): string {
  try { if (localStorage.getItem('recorra_ocultar_valores') === '1') return 'R$ ••••'; } catch { /* sem storage: mostra */ }
  return brl(v);
}

function parseValorBR(v: string): number {
  const s = String(v).trim();
  if (!s) return NaN;
  if (s.includes(',')) return Number(s.replace(/\./g, '').replace(',', '.'));
  return Number(s);
}

interface Invoice {
  id: string;
  customerId: string;
  /** Cliente sem telefone e sem e-mail: nenhuma mensagem chega nele. */
  semContato?: boolean;
  valor: number;
  vencimento: string;
  status: string;
  pagoEm?: string | null;
  gestaoCobranca: 'ATIVA' | 'LEGADO' | 'PAUSADA';
  metodo: string;
  descricao?: string;
  origem?: string;
  pixCopiaCola?: string;
  boletoLinha?: string;
  boletoUrl?: string;
  linkPagamento?: string;
  externalId?: string;
  /** Origem quando vem de ERP (ex.: SGP): habilita buscar a 2ª via. */
  sourceSystem?: string;
  /** Sufixo da URL pública de pagamento (a mesma que o cliente vê pelo botão do WhatsApp). */
  paginaToken?: string;
  customer?: { nome: string; doc: string; responsavel?: { nome: string } | null };
  /** Quem levou o crédito da recuperação (fatura paga e já atribuída). */
  recuperadoPor?: { nome: string } | null;
}

/** Base pública da API (onde a página /pay é servida), sem o sufixo /api. */
const apiBase = (process.env.NEXT_PUBLIC_API_URL || '').replace(/\/api\/?$/, '');
interface Gateway { id: string; provider: string; ambiente: string; apelido?: string; importLookbackDays?: number | null }

const statusColor: Record<string, string> = {
  PENDENTE: 'bg-warning-tint text-warn',
  VENCIDA: 'bg-danger-tint text-danger',
  PAGA: 'bg-success-tint text-success',
  CANCELADA: 'bg-canvas text-muted',
  ESTORNADA: 'bg-canvas text-muted',
};

const emptyFiltros = { q: '', status: '', metodo: '', geracao: '', de: '', ate: '', valorMin: '', valorMax: '', etiqueta: '', cobrador: '' };

/** Cobrador da fatura: quem levou o crédito (paga) ou o responsável atual pelo cliente. */
const cobradorDe = (i: { recuperadoPor?: { nome: string } | null; customer?: { responsavel?: { nome: string } | null } }) =>
  i.recuperadoPor?.nome ?? i.customer?.responsavel?.nome ?? null;

// Intervalo do mês atual (padrão do filtro de data ao abrir a tela).
function mesAtualISO() {
  const h = new Date();
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { de: iso(new Date(h.getFullYear(), h.getMonth(), 1)), ate: iso(new Date(h.getFullYear(), h.getMonth() + 1, 0)) };
}

/** Ajuda contextual aberta por clique ao lado do filtro de status. */
function AjudaStatus() {
  const [aberta, setAberta] = useState(false);
  const itens: { badge: string; txt: string }[] = [
    { badge: 'PENDENTE', txt: 'Criada e ainda no prazo — o cliente não pagou, mas também não venceu.' },
    { badge: 'VENCIDA', txt: 'Passou do vencimento sem pagamento. É o foco da régua de cobrança.' },
    { badge: 'PAGA', txt: 'O cliente pagou. A baixa é automática quando o gateway confirma.' },
    { badge: 'CANCELADA', txt: 'Cancelada — não será mais cobrada.' },
    { badge: 'ESTORNADA', txt: 'O pagamento foi devolvido ao cliente.' },
    { badge: 'LEGADO', txt: 'Cobrança antiga mantida para histórico e conciliação. Pode receber baixa quando paga, mas não entra em réguas, campanhas automáticas nem na inadimplência operacional atual.' },
  ];
  return (
    <div className="inline-flex shrink-0">
      <button type="button" onClick={() => setAberta((v) => !v)} aria-label="Entenda os status das cobranças" aria-expanded={aberta} className="flex h-5 w-5 items-center justify-center rounded-full text-muted hover:bg-primary-tint hover:text-primary">
        <HelpCircle size={14} />
      </button>
      {aberta && (
        <>
          <button type="button" aria-label="Fechar ajuda" onClick={() => setAberta(false)} className="fixed inset-0 z-40 cursor-default bg-black/10" />
          <div className="fixed left-1/2 top-1/2 z-50 w-[min(20rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-line bg-surface p-4 text-left normal-case shadow-xl">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="flex items-center gap-1.5 text-sm font-medium text-ink"><HelpCircle size={15} className="text-primary" /> Entenda os status</h2>
              <button type="button" onClick={() => setAberta(false)} className="rounded p-1 text-muted hover:bg-canvas hover:text-ink" aria-label="Fechar"><X size={15} /></button>
            </div>
            <div className="space-y-2">
              {itens.map((it) => (
                <div key={it.badge} className="flex items-start gap-2 text-xs">
                  <span className={`shrink-0 rounded-full px-2.5 py-1 font-medium ${statusColor[it.badge] || 'bg-canvas text-muted'}`}>{it.badge}</span>
                  <span className="pt-0.5 font-normal text-muted">{it.txt}</span>
                </div>
              ))}
              <p className="border-t border-line pt-2 text-xs font-normal text-muted">
                Legado é uma classificação de gestão exibida junto do status financeiro; uma cobrança pode ser, por exemplo, VENCIDA e LEGADO ao mesmo tempo.
              </p>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

interface ResumoCobrancas {
  total: number; soma: number; emAberto: number; ticketMedio: number; clientesDistintos: number;
  critico: { n: number; valor: number }; porStatus: Record<string, { n: number; valor: number; clientes?: number }>;
  /** Em aberto de clientes sem telefone E sem e-mail — não recebem cobrança nenhuma. */
  semContato?: { n: number; valor: number };
}

export default function CobrancasPage() {
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const POR_PAGINA = 50;
  const [total, setTotal] = useState(0);
  const [pagina, setPagina] = useState(1);
  const [resumo, setResumo] = useState<ResumoCobrancas | null>(null);
  const [ordenacao, setOrdenacao] = useState<{ campo: 'valor' | 'vencimento' | null; dir: 'asc' | 'desc' }>({ campo: null, dir: 'asc' });
  // Ocultar valores em R$ (útil para apresentar a tela sem expor faturamento).
  // Preferência guardada no navegador para persistir entre visitas.
  const [ocultarValores, setOcultarValores] = useState(false);
  useEffect(() => { setOcultarValores(localStorage.getItem('recorra_ocultar_valores') === '1'); }, []);
  function toggleOcultarValores() {
    setOcultarValores((v) => { const n = !v; try { localStorage.setItem('recorra_ocultar_valores', n ? '1' : '0'); } catch { /* ignore */ } return n; });
  }
  const [gateways, setGateways] = useState<Gateway[]>([]);
  const [temErp, setTemErp] = useState(false);
  const [filtros, setFiltros] = useState(() => ({ ...emptyFiltros, ...mesAtualISO() }));
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  // Última sincronização (ou a que está rodando) guardada no servidor: mostra o
  // resultado mesmo se a pessoa saiu da tela no meio, e retoma o acompanhamento.
  const [ultimaSync, setUltimaSync] = useState<EstadoSincronizacao | null>(null);
  const [sumidas, setSumidas] = useState<string[]>([]); // ids que sumiram do gateway (conciliação)

  async function cancelarSumidas() {
    if (!sumidas.length) return;
    setBusy(true);
    try {
      const r = await api<{ canceladas: number }>('/cobrancas/cancelar-lote', { method: 'POST', body: { invoiceIds: sumidas } });
      setMsg(`✓ ${r.canceladas} cobrança(s) cancelada(s) (sumiram do gateway).`);
      setSumidas([]);
      load();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro ao cancelar'); }
    setBusy(false);
  }
  const [editar, setEditar] = useState<Invoice | null>(null);
  const [excluir, setExcluir] = useState<Invoice | null>(null);
  const [confirmarImport, setConfirmarImport] = useState(false);
  const [confirmarLimparPagas, setConfirmarLimparPagas] = useState(false);
  const [selecionados, setSelecionados] = useState<Set<string>>(new Set());
  const [confirmarLote, setConfirmarLote] = useState(false);
  const [pagamento, setPagamento] = useState<Invoice | null>(null);
  const [clienteDetalhe, setClienteDetalhe] = useState<{ id: string; nome: string } | null>(null);
  const toggleSel = (id: string) => setSelecionados((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const [criar, setCriar] = useState(false);
  const [menuImport, setMenuImport] = useState(false);
  const [menuPeriodo, setMenuPeriodo] = useState(false);
  const [menuFiltros, setMenuFiltros] = useState(false);
  const [wizard, setWizard] = useState(false);
  const [etiquetas, setEtiquetas] = useState<{ nome: string }[]>([]);
  const [cobradores, setCobradores] = useState<{ id: string; nome: string; ativo: boolean }[]>([]);
  const setF = (k: string, v: string) => setFiltros((s) => ({ ...s, [k]: v }));

  const paramsFiltros = useCallback(() => {
    const params = new URLSearchParams();
    Object.entries(filtros).forEach(([k, v]) => v && params.set(k, v));
    return params;
  }, [filtros]);

  // Paginação de SERVIDOR: cada carga traz uma página (skip/take) + o total do filtro.
  // "Ver mais" acumula a próxima página; o resumo é agregado sobre a base inteira.
  // `seq` invalida respostas obsoletas: toda nova busca (filtro/ordem) incrementa;
  // uma resposta que chega depois de trocar o contexto é descartada.
  const seq = useRef(0);
  const [carregandoMais, setCarregandoMais] = useState(false);

  const load = useCallback(async () => {
    const my = ++seq.current;
    const p = paramsFiltros();
    p.set('page', '1'); p.set('pageSize', String(POR_PAGINA));
    if (ordenacao.campo) { p.set('sortCampo', ordenacao.campo); p.set('sortDir', ordenacao.dir); }
    const [lista, res] = await Promise.all([
      api<{ items: Invoice[]; total: number }>(`/cobrancas?${p.toString()}`).catch(() => null),
      api<ResumoCobrancas>(`/cobrancas/resumo?${paramsFiltros().toString()}`).catch(() => null),
    ]);
    if (seq.current !== my) return; // superada por outra busca
    if (lista) { setInvoices(lista.items); setTotal(lista.total); setPagina(1); }
    setResumo(res);
  }, [paramsFiltros, ordenacao]);

  async function verMais() {
    if (carregandoMais) return; // evita duplo-clique pedir a mesma página
    const my = seq.current;
    const prox = pagina + 1;
    const p = paramsFiltros();
    p.set('page', String(prox)); p.set('pageSize', String(POR_PAGINA));
    if (ordenacao.campo) { p.set('sortCampo', ordenacao.campo); p.set('sortDir', ordenacao.dir); }
    setCarregandoMais(true);
    const r = await api<{ items: Invoice[]; total: number }>(`/cobrancas?${p.toString()}`).catch(() => null);
    setCarregandoMais(false);
    if (seq.current !== my) return; // contexto mudou enquanto carregava → descarta
    if (r) { setInvoices((prev) => [...prev, ...r.items]); setTotal(r.total); setPagina(prox); }
  }

  useEffect(() => { load(); }, [load]);
  // Some da seleção quem saiu da lista (excluída ou filtrada) no recarregamento.
  useEffect(() => { setSelecionados((s) => new Set([...s].filter((id) => invoices.some((i) => i.id === id)))); }, [invoices]);
  useEffect(() => {
    api<Gateway[]>('/config/gateways').then((gws) => {
      setGateways(gws);
    }).catch(() => setGateways([]));
    api<unknown[]>('/config/integracoes').then((l) => setTemErp((l ?? []).length > 0)).catch(() => setTemErp(false));
    api<{ nome: string }[]>('/clientes/etiquetas').then(setEtiquetas).catch(() => setEtiquetas([]));
    api<{ id: string; nome: string; ativo: boolean }[]>('/usuarios').then((u) => setCobradores(Array.isArray(u) ? u : [])).catch(() => setCobradores([]));
  }, []);

  async function sincronizarFontes() {
    setBusy(true); setMsg('Sincronizando (clientes e cobranças novas)... em contas grandes pode levar alguns minutos.');
    setUltimaSync({ emCurso: true, iniciadoEm: new Date().toISOString() });
    try {
      const r = await sincronizarFontesAteTerminar();
      setMsg(mensagemSincronizacao(r));
      load();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro ao sincronizar'); }
    lerStatusSincronizacao().then(setUltimaSync).catch(() => undefined);
    setBusy(false);
  }

  // Ao abrir a tela: mostra a última sincronização e, se ainda estiver rodando
  // (ex.: a pessoa recarregou a página no meio), volta a acompanhar até terminar.
  useEffect(() => {
    let ativo = true;
    (async () => {
      const st = await lerStatusSincronizacao().catch(() => null);
      if (!ativo || !st) return;
      setUltimaSync(st);
      if (!st.emCurso) return;
      setBusy(true); setMsg('Sincronização em andamento no servidor... o resultado aparece aqui quando terminar.');
      try {
        const fim = await acompanharSincronizacao();
        if (!ativo) return;
        setUltimaSync(fim);
        setMsg(fim.erro ? fim.erro : fim.resultado ? mensagemSincronizacao(fim.resultado) : '');
        load();
      } catch (e) { if (ativo) setMsg(e instanceof Error ? e.message : 'Erro ao acompanhar a sincronização'); }
      if (ativo) setBusy(false);
    })();
    return () => { ativo = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function conciliarPagamentos() {
    setBusy(true); setMsg('Atualizando pagamentos e recalculando vencidas...');
    try {
      const r = await api<{ verificadas: number; baixadas: number; reclassificadas?: number; canceladas?: number; reavaliadas?: number; naoEncontradas?: number; exemplos?: { nome: string; valor: number; vencimento: string }[]; naoEncontradasIds?: string[] }>('/cobrancas/conciliar', { method: 'POST' });
      const extra = r.reclassificadas ? ` ${r.reclassificadas} ajustada(s) para bater com o gateway (aguardando/vencido).` : '';
      const canceladas = r.canceladas ? ` ${r.canceladas} cancelada(s) aqui porque foram removidas no gateway.` : '';
      const reaval = r.reavaliadas ? ` ${r.reavaliadas} recalculada(s) por vencimento (vencida/pendente).` : '';
      if (r.baixadas > 0) setMsg(`✓ ${r.baixadas} cobrança(s) baixada(s) como Paga (de ${r.verificadas} verificadas).${extra}${canceladas}${reaval}`);
      else if ((r.reclassificadas ?? 0) > 0 || (r.canceladas ?? 0) > 0) setMsg(`✓ Pagamentos atualizados.${extra}${canceladas}${reaval} Nenhuma paga a baixar.`);
      else if (r.naoEncontradas && r.naoEncontradas > 0) {
        const lista = (r.exemplos ?? []).map((e) => `${e.nome} (${brlOculto(Number(e.valor))})`).join(', ');
        setMsg(`⚠️ Nenhuma baixada. As demais o gateway confirma em aberto. Mas ${r.naoEncontradas} cobrança(s) NÃO existem no gateway (canceladas/apagadas lá): ${lista}.${reaval}`);
        setSumidas(r.naoEncontradasIds ?? []);
      } else { setMsg(`✓ Atualizado.${reaval || ' Nenhuma alteração — o gateway confirma as cobranças em aberto e nada a recalcular.'}`); setSumidas([]); }
      load();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro ao atualizar pagamentos'); }
    setBusy(false);
  }

  async function excluirLote() {
    setMsg('Excluindo...');
    const r = await api<{ excluidas: number; total: number }>('/cobrancas/excluir-lote', { method: 'POST', body: { invoiceIds: [...selecionados] } }).catch(() => null);
    setSelecionados(new Set());
    setConfirmarLote(false);
    setMsg(r ? `✓ ${r.excluidas} cobrança(s) excluída(s) do NX Cobranças.` : 'Erro ao excluir.');
    load();
  }

  async function limparPagasImportadas() {
    setBusy(true); setMsg('Limpando cobranças pagas importadas...');
    try {
      const r = await api<{ excluidas: number }>('/cobrancas/limpar-pagas-importadas', { method: 'POST' });
      setMsg(`✓ ${r.excluidas} cobrança(s) paga(s) importada(s) removida(s). Elas podem voltar por cliente em "Sincronizar pagas".`);
      load();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro ao limpar'); }
    setBusy(false);
  }

  async function baixarModelo() {
    try {
      const r = await api<{ filename: string; base64: string; mime: string }>('/cobrancas/modelo-excel');
      const a = document.createElement('a');
      a.href = `data:${r.mime};base64,${r.base64}`;
      a.download = r.filename;
      a.click();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro ao baixar modelo'); }
  }


  async function excluirComEscopo(inv: Invoice, escopo: 'recorra' | 'ambos' | 'gateway') {
    try {
      const r = await api<{ mensagem?: string }>(`/cobrancas/${inv.id}?escopo=${escopo}`, { method: 'DELETE' });
      setMsg(r?.mensagem ? `✓ ${r.mensagem}` : '✓ Cobrança removida');
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro ao excluir'); }
    setExcluir(null);
    load();
  }

  // Filtros não-data ativos (a data vive no dropdown de Período).
  const filtrosSemData = (['q', 'status', 'metodo', 'geracao', 'etiqueta', 'cobrador', 'valorMin', 'valorMax'] as const).filter((k) => filtros[k]).length;
  const geradasSelecionadas = invoices.filter((i) => selecionados.has(i.id) && i.externalId).length;
  const valorSelecionado = invoices.filter((i) => selecionados.has(i.id)).reduce((s, i) => s + Number(i.valor), 0);

  // Ordenação clicável por Valor / Vencimento — feita no SERVIDOR (recarrega da 1ª página).
  function ordenarPor(campo: 'valor' | 'vencimento') {
    setOrdenacao((o) => (o.campo === campo ? { campo, dir: o.dir === 'asc' ? 'desc' : 'asc' } : { campo, dir: 'asc' }));
  }
  const seta = (campo: 'valor' | 'vencimento') =>
    ordenacao.campo === campo
      ? (ordenacao.dir === 'asc' ? <ChevronUp size={13} /> : <ChevronDown size={13} />)
      : <ArrowUpDown size={12} className="opacity-40" />;

  // "Ver mais" acumula páginas; a seleção/"marcar todas" opera só sobre o carregado.
  const temMais = invoices.length < total;

  async function exportarCsv() {
    setMsg('Preparando exportação...');
    const r = await api<{ items: Invoice[]; truncado: boolean }>(`/cobrancas/exportar?${paramsFiltros().toString()}`).catch(() => null);
    if (!r) { setMsg('Erro ao exportar.'); return; }
    const headers = ['Cliente', 'Documento', 'Valor', 'Vencimento', 'Cobrador', 'Método', 'Status', 'Gerada no gateway'];
    const linhas = r.items.map((i) => [
      i.customer?.nome || '', i.customer?.doc || '', Number(i.valor).toFixed(2).replace('.', ','),
      dataVenc(i.vencimento), cobradorDe(i) ?? '', i.metodo, i.status, i.externalId ? 'Sim' : 'Não',
    ]);
    const hoje = new Date().toISOString().slice(0, 10);
    baixarArquivo(`cobrancas-${hoje}.csv`, toCsv(headers, linhas));
    setMsg(r.truncado ? '✓ Exportado (limitado a 20.000 linhas).' : `✓ ${r.items.length} cobrança(s) exportada(s).`);
  }

  const idsVisiveis = invoices.map((i) => i.id);
  const todosMarcados = idsVisiveis.length > 0 && idsVisiveis.every((id) => selecionados.has(id));
  const toggleTodos = () => setSelecionados(todosMarcados ? new Set() : new Set(idsVisiveis));

  // Filtro de período (aplica em de/ate, que filtram por vencimento).
  const isoData = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  function aplicarPeriodo(p: 'hoje' | 'mes' | 'ano' | 'tudo') {
    const h = new Date();
    let de = '', ate = '';
    if (p === 'hoje') { de = isoData(h); ate = isoData(h); }
    else if (p === 'mes') { de = isoData(new Date(h.getFullYear(), h.getMonth(), 1)); ate = isoData(new Date(h.getFullYear(), h.getMonth() + 1, 0)); }
    else if (p === 'ano') { de = isoData(new Date(h.getFullYear(), 0, 1)); ate = isoData(new Date(h.getFullYear(), 11, 31)); }
    setFiltros((s) => ({ ...s, de, ate }));
  }
  const periodoAtual: 'hoje' | 'mes' | 'ano' | 'tudo' | 'custom' = (() => {
    const h = new Date();
    if (!filtros.de && !filtros.ate) return 'tudo';
    if (filtros.de === isoData(h) && filtros.ate === isoData(h)) return 'hoje';
    if (filtros.de === isoData(new Date(h.getFullYear(), h.getMonth(), 1)) && filtros.ate === isoData(new Date(h.getFullYear(), h.getMonth() + 1, 0))) return 'mes';
    if (filtros.de === isoData(new Date(h.getFullYear(), 0, 1)) && filtros.ate === isoData(new Date(h.getFullYear(), 11, 31))) return 'ano';
    return 'custom';
  })();

  // Cards de "Situação das cobranças" (estilo painel), a partir do resumo por status.
  const CARDS = [
    { key: 'PAGA', label: 'Recebidas', cor: '#0F6E56', track: 'bg-success-tint' },
    { key: 'PENDENTE', label: 'Aguardando pagamento', cor: '#B45309', track: 'bg-warning-tint' },
    { key: 'VENCIDA', label: 'Vencidas', cor: '#A32D2D', track: 'bg-danger-tint' },
    { key: 'CANCELADA', label: 'Canceladas', cor: '#64748B', track: 'bg-canvas' },
  ];
  const maxValorStatus = resumo ? Math.max(1, ...CARDS.map((c) => resumo.porStatus[c.key]?.valor ?? 0)) : 1;
  const periodoLabel: Record<string, string> = { hoje: 'Hoje', mes: 'Este mês', ano: 'Este ano', tudo: 'Desde o início', custom: 'Personalizado' };
  // Formata em R$ ou mascara, conforme o botão "ocultar valores".
  const dinheiro = (v: number) => (ocultarValores ? 'R$ ••••' : brl(v));

  return (
    <div>
      <PageTitle title="Cobranças" subtitle="Faturas e geração de Pix/boleto nos gateways" />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <button onClick={() => setCriar(true)} className="flex items-center gap-2 rounded bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover"><Plus size={16} /> Gerar cobrança manual</button>
        <div className="relative">
          <button onClick={() => setMenuImport((v) => !v)} className="flex items-center gap-2 rounded border border-line px-4 py-2 text-sm hover:bg-canvas"><Download size={16} /> Importação <ChevronDown size={14} /></button>
          {menuImport && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setMenuImport(false)} />
              <div className="absolute left-0 z-20 mt-1 w-60 overflow-hidden rounded-lg border border-line bg-surface shadow-lg">
                <button onClick={() => { setMenuImport(false); setWizard(true); }} className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm hover:bg-canvas"><FileSpreadsheet size={15} /> Assistente Excel/CSV</button>
                <button onClick={() => { setMenuImport(false); baixarModelo(); }} className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm hover:bg-canvas"><FileDown size={15} /> Baixar modelo Excel</button>
                <div className="border-t border-line" />
                <button onClick={() => { setMenuImport(false); setConfirmarLimparPagas(true); }} className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-danger hover:bg-danger-tint"><Trash2 size={15} /> Limpar pagas importadas</button>
              </div>
            </>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button onClick={toggleOcultarValores} title={ocultarValores ? 'Mostrar valores' : 'Ocultar valores'} aria-pressed={ocultarValores} className="flex items-center gap-2 rounded border border-line px-4 py-2 text-sm hover:bg-canvas">{ocultarValores ? <EyeOff size={15} /> : <Eye size={15} />} {ocultarValores ? 'Mostrar valores' : 'Ocultar valores'}</button>
          {(gateways.length > 0 || temErp) && (
            <button onClick={sincronizarFontes} disabled={busy} title="Puxa clientes e cobranças novas do gateway e do ERP conectados (não altera pagamentos)" className="flex items-center gap-2 rounded border border-primary/40 bg-primary-tint px-4 py-2 text-sm font-medium text-primary hover:opacity-90 disabled:opacity-60"><RefreshCw size={15} /> Sincronizar</button>
          )}
          <button onClick={conciliarPagamentos} disabled={busy} title="Dá baixa nas pagas pelo gateway e recalcula vencida/pendente pela data de vencimento" className="flex items-center gap-2 rounded border border-line px-4 py-2 text-sm hover:bg-canvas disabled:opacity-60"><RefreshCw size={15} /> Atualizar pagamentos</button>
          <span className="group relative inline-block">
            <button type="button" className="flex h-5 w-5 items-center justify-center rounded-full text-muted hover:text-primary"><HelpCircle size={15} /></button>
            <span className="pointer-events-none absolute left-0 top-7 z-30 hidden w-72 rounded-lg border border-line bg-surface p-3 text-xs text-ink shadow-lg group-hover:block">
              Faz duas coisas de uma vez: <strong>baixa as cobranças pagas</strong> confirmadas pelo gateway e <strong>recalcula Vencida/Pendente</strong> pela data de vencimento (com carência de fim de semana). Ambas acontecem sozinhas todo dia — use aqui para corrigir na hora. Não altera cobranças canceladas.
            </span>
          </span>
        </div>
        {/* Some quando há mensagem na hora (que já traz o mesmo resultado, mais completo). */}
        {!msg && ultimaSync && (ultimaSync.emCurso || ultimaSync.terminadoEm) && (
          <UltimaSincronizacao estado={ultimaSync} />
        )}
        {msg && (
          <span className="flex flex-wrap items-center gap-2 text-sm text-primary">
            {msg}
            {sumidas.length > 0 && (
              <button onClick={cancelarSumidas} disabled={busy} className="rounded bg-danger px-3 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-60">Cancelar essas {sumidas.length} aqui também</button>
            )}
          </span>
        )}
      </div>

      <div className="relative mb-4 rounded-lg border border-line bg-surface p-4 pb-[4.5rem]">
        <div className="mb-3">
          <h2 className="text-sm font-semibold text-ink">Situação das cobranças</h2>
          <div className="absolute bottom-4 left-4 flex items-center gap-2">
            {/* Período (com Personalizado) */}
            <div className="relative">
              <button onClick={() => { setMenuPeriodo((v) => !v); setMenuFiltros(false); }} className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm font-medium transition ${menuPeriodo ? 'border-primary bg-primary-tint text-primary' : 'border-primary/40 text-primary hover:bg-primary-tint'}`}><CalendarDays size={14} /> {periodoLabel[periodoAtual]} <ChevronDown size={14} /></button>
              {menuPeriodo && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setMenuPeriodo(false)} />
                  <div className="absolute left-0 z-20 mt-1 w-72 rounded-lg border border-line bg-surface p-2 shadow-lg">
                    {([['hoje', 'Hoje'], ['mes', 'Este mês'], ['ano', 'Este ano'], ['tudo', 'Desde o início']] as const).map(([k, label]) => (
                      <button key={k} onClick={() => { aplicarPeriodo(k); setMenuPeriodo(false); }} className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-primary-tint">
                        <span className={`inline-block h-3.5 w-3.5 shrink-0 rounded-full border-2 ${periodoAtual === k ? 'border-4 border-primary' : 'border-line'}`} />
                        <span className={periodoAtual === k ? 'font-medium text-primary' : 'text-ink'}>{label}</span>
                      </button>
                    ))}
                    <div className="mt-1 rounded-md border-t border-line px-2 pb-1 pt-2">
                      <div className="mb-2 flex items-center gap-2 text-sm"><span className={`inline-block h-3.5 w-3.5 shrink-0 rounded-full border-2 ${periodoAtual === 'custom' ? 'border-4 border-primary' : 'border-line'}`} /> <span className={periodoAtual === 'custom' ? 'font-medium text-primary' : 'text-ink'}>Personalizado</span></div>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="block"><span className="mb-1 block text-[11px] text-muted">De</span>
                          <input type="date" value={filtros.de} onChange={(e) => setF('de', e.target.value)} className="w-full rounded-md border border-primary/30 bg-primary-tint/30 px-2 py-1.5 text-xs outline-none focus:border-primary focus:ring-2 focus:ring-primary/20" />
                        </label>
                        <label className="block"><span className="mb-1 block text-[11px] text-muted">Até</span>
                          <input type="date" value={filtros.ate} onChange={(e) => setF('ate', e.target.value)} className="w-full rounded-md border border-primary/30 bg-primary-tint/30 px-2 py-1.5 text-xs outline-none focus:border-primary focus:ring-2 focus:ring-primary/20" />
                        </label>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
            {/* Filtros (sem data) */}
            <div className="relative">
              <button onClick={() => { setMenuFiltros((v) => !v); setMenuPeriodo(false); }} className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm font-medium transition ${menuFiltros ? 'border-primary bg-primary-tint text-primary' : 'border-primary/40 text-primary hover:bg-primary-tint'}`}><Filter size={14} /> Filtros {filtrosSemData > 0 && <span className="rounded-full bg-primary px-1.5 text-xs font-medium text-white">{filtrosSemData}</span>} <ChevronDown size={14} /></button>
              {menuFiltros && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setMenuFiltros(false)} />
                  <div className="absolute left-0 z-20 mt-1 w-[min(92vw,30rem)] rounded-lg border border-line bg-surface p-4 shadow-lg">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input placeholder="Cliente / CPF" value={filtros.q} onChange={(e) => setF('q', e.target.value)} className="rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary sm:col-span-2" />
                      <select value={filtros.status} onChange={(e) => setF('status', e.target.value)} className="rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
                        <option value="">Status: todos</option><option value="PENDENTE">Pendente</option><option value="VENCIDA">Vencida</option><option value="PAGA">Paga</option><option value="CANCELADA">Cancelada</option>
                      </select>
                      <select value={filtros.metodo} onChange={(e) => setF('metodo', e.target.value)} className="rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
                        <option value="">Método: todos</option><option value="PIX">Pix</option><option value="BOLETO">Boleto</option><option value="CARTAO">Cartão</option>
                      </select>
                      <select value={filtros.geracao} onChange={(e) => setF('geracao', e.target.value)} className="rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
                        <option value="">Geração: todas</option><option value="gerada">Já gerada</option><option value="pendente">A gerar</option>
                      </select>
                      <select value={filtros.etiqueta} onChange={(e) => setF('etiqueta', e.target.value)} className="rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
                        <option value="">Etiqueta: todas</option>{etiquetas.map((t) => <option key={t.nome} value={t.nome}>{t.nome}</option>)}
                      </select>
                      <select value={filtros.cobrador} onChange={(e) => setF('cobrador', e.target.value)} aria-label="Cobrador" title="Paga: quem levou o crédito da recuperação. Em aberto: o responsável atual pelo cliente." className="rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
                        <option value="">Cobrador: todos</option>
                        {cobradores.map((u) => <option key={u.id} value={u.id}>{u.nome}{u.ativo ? '' : ' (inativo)'}</option>)}
                        <option value="sem">Sem cobrador</option>
                      </select>
                      <input placeholder="Valor mín" value={filtros.valorMin} onChange={(e) => setF('valorMin', e.target.value)} className="rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary" />
                      <input placeholder="Valor máx" value={filtros.valorMax} onChange={(e) => setF('valorMax', e.target.value)} className="rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary" />
                    </div>
                    <div className="mt-3 flex items-center justify-between">
                      <button onClick={() => setFiltros((s) => ({ ...emptyFiltros, de: s.de, ate: s.ate }))} className="text-sm text-primary hover:underline">Limpar filtros</button>
                      <button onClick={() => setMenuFiltros(false)} className="rounded bg-primary px-4 py-1.5 text-sm font-medium text-white hover:bg-primary-hover">Aplicar</button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
        {resumo && resumo.total > 0 ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {CARDS.map((c) => {
              const d = resumo.porStatus[c.key];
              const valor = d?.valor ?? 0;
              const largura = Math.round((valor / maxValorStatus) * 100);
              const ativo = filtros.status === c.key;
              return (
                <button key={c.key} onClick={() => setF('status', ativo ? '' : c.key)} title={`Filtrar por ${c.label}`} className={`rounded-lg border p-4 text-left transition hover:shadow-sm ${ativo ? 'border-primary ring-1 ring-primary/30' : 'border-line'}`}>
                  <div className="mb-1 text-xs font-medium text-muted">{c.label}</div>
                  <div className="tabular text-xl font-semibold" style={{ color: c.cor }}>{dinheiro(valor)}</div>
                  <div className={`my-2 h-1.5 w-full overflow-hidden rounded-full ${c.track}`}>
                    <div className="h-full rounded-full" style={{ width: `${largura}%`, background: c.cor }} />
                  </div>
                  <div className="flex items-center gap-3 text-xs text-muted">
                    <span className="tabular">{d?.clientes ?? 0} cliente(s)</span>
                    <span className="tabular">{d?.n ?? 0} cobrança(s)</span>
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
          <p className="py-4 text-center text-sm text-muted">Nenhuma cobrança no período/filtro selecionado.</p>
        )}
      </div>

      <div className="mb-3 rounded-lg border border-line bg-surface px-4 py-3">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm text-muted">
          <span>Total de cobranças: <span className="tabular font-medium text-ink">{total}</span>{temMais && <> · mostrando <span className="tabular font-medium text-ink">{invoices.length}</span></>}</span>
          {total > 0 && (
            <button onClick={exportarCsv} className="ml-auto flex items-center gap-1.5 rounded border border-line px-2.5 py-1 text-xs font-medium hover:bg-canvas" title="Baixar a base filtrada inteira em CSV (abre no Excel)">
              <FileDown size={14} /> Exportar ({total})
            </button>
          )}
        </div>
        {resumo && resumo.total > 0 && (
          <div className="mt-2 flex flex-wrap items-baseline gap-x-5 gap-y-1 text-sm text-muted">
            <span>Valor total: <span className="tabular font-semibold text-ink">{dinheiro(resumo.soma)}</span></span>
            {resumo.emAberto > 0 && <span>Em aberto: <span className="tabular font-semibold text-danger">{dinheiro(resumo.emAberto)}</span></span>}
            <span>Ticket médio: <span className="tabular font-medium text-ink">{dinheiro(resumo.ticketMedio)}</span></span>
            <span>Clientes: <span className="tabular font-medium text-ink">{resumo.clientesDistintos}</span></span>
            {resumo.critico.n > 0 && (
              <span title="Cobranças vencidas há mais de 30 dias — o valor mais difícil de recuperar">
                Atraso +30d: <span className="tabular font-semibold text-danger">{resumo.critico.n}</span> · <span className="tabular font-semibold text-danger">{dinheiro(resumo.critico.valor)}</span>
              </span>
            )}
            {!!resumo.semContato?.n && (
              <span title="Clientes sem telefone e sem e-mail: a régua e as campanhas não conseguem avisar ninguém. Complete o cadastro em Clientes > Cadastro incompleto.">
                ⚠️ Sem contato: <span className="tabular font-semibold text-warn">{resumo.semContato.n}</span> · <span className="tabular font-semibold text-warn">{dinheiro(resumo.semContato.valor)}</span>
              </span>
            )}
          </div>
        )}
      </div>

      {selecionados.size > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-3 rounded-lg border border-primary/30 bg-primary-tint px-4 py-2.5 text-sm">
          <span className="font-medium text-primary">{selecionados.size} cobrança(s) selecionada(s)</span>
          <button onClick={() => setConfirmarLote(true)} className="ml-auto flex items-center gap-1.5 rounded-md bg-danger px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"><Trash2 size={14} /> Excluir selecionadas</button>
          <button onClick={() => setSelecionados(new Set())} className="text-xs font-medium text-muted hover:text-ink">Limpar seleção</button>
        </div>
      )}

      <div className="overflow-hidden rounded-lg border border-line bg-surface">
        <div className="w-full overflow-x-auto"><table className="w-full min-w-[640px] text-sm">
          <thead className="border-b border-line bg-canvas text-left text-xs uppercase text-muted">
            <tr>
              <th className="w-10 px-4 py-3"><input type="checkbox" checked={todosMarcados} onChange={toggleTodos} className="h-4 w-4 cursor-pointer accent-primary" aria-label="Selecionar todas" /></th>
              <th className="px-4 py-3 font-medium">Cliente</th>
              <th className="px-4 py-3 font-medium"><button onClick={() => ordenarPor('valor')} className="flex items-center gap-1 uppercase hover:text-ink" title="Ordenar por valor">Valor {seta('valor')}</button></th>
              <th className="px-4 py-3 font-medium"><button onClick={() => ordenarPor('vencimento')} className="flex items-center gap-1 uppercase hover:text-ink" title="Ordenar por vencimento">Vencimento {seta('vencimento')}</button></th>
              <th className="px-4 py-3 font-medium" title="Paga: quem levou o crédito. Em aberto: responsável atual pelo cliente.">Cobrador</th>
              <th className="px-4 py-3 font-medium">Método</th>
              <th className="px-4 py-3 font-medium"><span className="flex items-center gap-1">Status <AjudaStatus /></span></th>
              <th className="px-4 py-3 font-medium">Cobrança</th>
              <th className="px-4 py-3 font-medium text-right">Ações</th>
            </tr>
          </thead>
          <tbody>
            {invoices.map((inv) => (
              <tr key={inv.id} className={`border-b border-line last:border-0 ${selecionados.has(inv.id) ? 'bg-primary-tint/40' : ''}`}>
                <td className="px-4 py-3"><input type="checkbox" checked={selecionados.has(inv.id)} onChange={() => toggleSel(inv.id)} className="h-4 w-4 cursor-pointer accent-primary" aria-label={`Selecionar cobrança de ${inv.customer?.nome || 'cliente'}`} /></td>
                <td className="px-4 py-3 font-medium text-ink">
                  {inv.customer?.nome
                    ? <button onClick={() => setClienteDetalhe({ id: inv.customerId, nome: inv.customer!.nome })} className="text-left text-ink hover:text-primary hover:underline" title="Ver dados do cliente">{inv.customer.nome}</button>
                    : '—'}
                  {inv.semContato && (
                    <span title="Sem telefone e sem e-mail: nenhuma cobrança chega neste cliente. Complete o cadastro em Clientes > Cadastro incompleto." className="ml-2 whitespace-nowrap rounded-full bg-warning-tint px-2 py-0.5 text-[11px] font-medium text-warn">
                      ⚠️ sem contato
                    </span>
                  )}
                </td>
                <td className="tabular px-4 py-3">{dinheiro(Number(inv.valor))}</td>
                <td className="px-4 py-3 text-muted">{dataVenc(inv.vencimento)}</td>
                <td className="px-4 py-3 text-muted">{cobradorDe(inv) ?? <span className="text-xs">—</span>}</td>
                <td className="px-4 py-3 text-muted">{inv.metodo}</td>
                <td className="px-4 py-3">
                  <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${statusColor[inv.status] || 'bg-canvas text-muted'}`}>{inv.status}</span>
                  {inv.gestaoCobranca === 'LEGADO' && <span className="ml-1 rounded-full bg-canvas px-2.5 py-1 text-xs font-medium text-muted" title="Visível no histórico, fora das cobranças automáticas">LEGADO</span>}
                  {inv.status === 'PAGA' && inv.pagoEm && <div className="mt-1 text-xs text-success">Pago em {dataVenc(inv.pagoEm)}</div>}
                </td>
                <td className="px-4 py-3">
                  {inv.status === 'CANCELADA' && inv.externalId ? <span className="text-xs text-muted">removida do gateway</span>
                    : inv.externalId ? <span className="text-xs text-success">✓ gerada</span>
                    : inv.sourceSystem ? <span className="text-xs text-muted" title="Cobrança gerenciada no ERP de origem">{inv.sourceSystem}</span>
                    : <span className="text-xs text-muted">não gerada</span>}
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center justify-end gap-1">
                    {inv.status !== 'CANCELADA' && (inv.externalId || inv.sourceSystem || inv.pixCopiaCola || inv.boletoUrl || inv.linkPagamento) && <button onClick={() => setPagamento(inv)} title="Pix / boleto / link de pagamento" className="rounded p-1.5 text-muted hover:bg-primary-tint hover:text-primary"><Receipt size={15} /></button>}
                    <button onClick={() => setEditar(inv)} title="Editar" className="rounded p-1.5 text-muted hover:bg-canvas hover:text-primary"><Pencil size={15} /></button>
                    <button onClick={() => setExcluir(inv)} title="Excluir" className="rounded p-1.5 text-muted hover:bg-danger-tint hover:text-danger"><Trash2 size={15} /></button>
                  </div>
                </td>
              </tr>
            ))}
            {invoices.length === 0 && <tr><td colSpan={9} className="px-4 py-8 text-center text-muted">Nenhuma fatura.</td></tr>}
          </tbody>
        </table></div>
      </div>
      {temMais && (
        <div className="mt-3 flex items-center justify-center gap-3">
          <button onClick={verMais} disabled={carregandoMais} className="rounded border border-line px-4 py-2 text-sm font-medium hover:bg-canvas disabled:opacity-50">
            {carregandoMais ? 'Carregando…' : `Ver mais ${Math.min(POR_PAGINA, total - invoices.length)}`}
          </button>
          <span className="text-sm text-muted">{invoices.length} de {total}</span>
        </div>
      )}

      {editar && <EditarModal inv={editar} onClose={() => setEditar(null)} onSaved={() => { setEditar(null); load(); }} />}
      {wizard && <ImportWizard criarCobrancas onClose={() => setWizard(false)} onDone={() => { setWizard(false); load(); }} />}
      {criar && <CriarManualModal gateways={gateways} onClose={() => setCriar(false)} onSaved={() => { setCriar(false); load(); }} />}
      {pagamento && <PagamentoModal inv={pagamento} onClose={() => setPagamento(null)} />}
      {clienteDetalhe && <ClienteDetalheModal id={clienteDetalhe.id} nome={clienteDetalhe.nome} onClose={() => setClienteDetalhe(null)} />}
      {excluir && <ExcluirModal inv={excluir} onClose={() => setExcluir(null)} onEscolha={(escopo) => excluirComEscopo(excluir, escopo)} />}
      {confirmarLote && (
        <ConfirmDialog
          titulo={`Excluir ${selecionados.size} cobrança(s)`}
          danger
          confirmLabel={`Excluir ${selecionados.size} do NX Cobranças`}
          mensagem={
            <>
              <p>Isto remove <b className="text-ink">{selecionados.size}</b> cobrança(s) daqui (total <b className="text-ink">{dinheiro(valorSelecionado)}</b>). <b className="text-ink">Não dá para desfazer.</b></p>
              <p className="mt-2 rounded bg-canvas px-3 py-2 text-xs">
                {geradasSelecionadas > 0
                  ? <>🔒 Por segurança, as <b>{geradasSelecionadas}</b> já geradas <b>continuam ativas no gateway</b> — a exclusão em massa nunca cancela lá. Para cancelar no gateway, faça uma a uma pelo botão de excluir da linha.</>
                  : <>Nenhuma foi gerada no gateway, então só existem aqui no NX Cobranças.</>}
              </p>
            </>
          }
          onConfirm={excluirLote}
          onClose={() => setConfirmarLote(false)}
        />
      )}
      {confirmarImport && (
        <ImportarGatewayModal
          gateways={gateways}
          onClose={() => setConfirmarImport(false)}
          onDone={(texto) => { setConfirmarImport(false); setMsg(texto); load(); }}
        />
      )}
      {confirmarLimparPagas && (
        <ConfirmDialog
          titulo="Limpar cobranças pagas importadas"
          mensagem={<>Remover todas as cobranças <b className="text-ink">já pagas</b> que vieram da importação de gateway? Cobranças pendentes/vencidas e as geradas manualmente não são afetadas. Você pode trazer as pagas de volta por cliente em <b className="text-ink">Sincronizar pagas</b>.</>}
          confirmLabel="Limpar pagas"
          danger
          onConfirm={() => { setConfirmarLimparPagas(false); limparPagasImportadas(); }}
          onClose={() => setConfirmarLimparPagas(false)}
        />
      )}
    </div>
  );
}

interface ImportPreview {
  total: { quantidade: number; valor: number };
  ativas: { quantidade: number; valor: number };
  legado: { quantidade: number; valor: number };
}

function ImportarGatewayModal({ gateways, onClose, onDone }: { gateways: Gateway[]; onClose: () => void; onDone: (texto: string) => void }) {
  const inicial = gateways[0];
  const [accountId, setAccountId] = useState(inicial?.id ?? '');
  const [janela, setJanela] = useState(inicial?.importLookbackDays == null ? 'all' : String(inicial.importLookbackDays));
  const [previa, setPrevia] = useState<ImportPreview | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [importando, setImportando] = useState(false);
  const [erro, setErro] = useState('');
  const lookbackDays = janela === 'all' ? null : Number(janela);

  const calcularPrevia = useCallback(async () => {
    if (!accountId) return;
    setCarregando(true); setPrevia(null); setErro('');
    try {
      setPrevia(await api<ImportPreview>('/cobrancas/importar-gateway/previa', { method: 'POST', body: { accountId, lookbackDays } }));
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'Não foi possível calcular a prévia.');
    } finally {
      setCarregando(false);
    }
  }, [accountId, lookbackDays]);

  useEffect(() => { calcularPrevia(); }, [calcularPrevia]);

  async function importar() {
    if (!previa) return;
    setImportando(true); setErro('');
    try {
      const r = await api<{ clientes: number; clientesAtualizados: number; faturas: number; faturasAtualizadas: number; ativas: number; legado: number }>('/cobrancas/importar-gateway', { method: 'POST', body: { accountId, lookbackDays } });
      onDone(`✓ ${r.clientes} clientes novos, ${r.clientesAtualizados} atualizados · ${r.faturas} faturas novas, ${r.faturasAtualizadas} atualizadas · ${r.ativas} ativas e ${r.legado} em legado`);
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'Erro na importação');
      setImportando(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget && !importando) onClose(); }}>
      <div className="w-full max-w-md rounded-lg bg-surface p-6 shadow-lg">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Importar do gateway</h2>
          <button onClick={onClose} disabled={importando} className="rounded p-1 text-muted hover:bg-canvas disabled:opacity-50"><X size={18} /></button>
        </div>
        <div className="space-y-3">
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Gateway</span>
            <select value={accountId} onChange={(e) => {
              const id = e.target.value; setAccountId(id);
              const dias = gateways.find((g) => g.id === id)?.importLookbackDays;
              setJanela(dias == null ? 'all' : String(dias));
            }} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary">
              {gateways.map((g) => <option key={g.id} value={g.id}>{nomeGateway(g)} · {g.ambiente}</option>)}
            </select>
          </label>
          <label className="block text-sm"><span className="mb-1 flex items-center gap-1 text-xs text-muted">Cobranças vencidas que ficarão ativas <span className="group relative inline-flex"><HelpCircle size={13} /><span className="pointer-events-none absolute bottom-5 left-0 z-10 hidden w-64 rounded border border-line bg-surface p-2 text-xs font-normal text-ink shadow-lg group-hover:block">Legado continua no histórico e recebe baixa quando pago, mas não participa das mensagens automáticas.</span></span></span>
            <select value={janela} onChange={(e) => setJanela(e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary">
              <option value="0">Somente de hoje em diante</option><option value="30">Últimos 30 dias (recomendado)</option><option value="60">Últimos 60 dias</option><option value="90">Últimos 90 dias</option><option value="all">Todas as cobranças abertas</option>
            </select>
          </label>
        </div>
        <div className="mt-4 min-h-24 rounded-lg border border-line bg-canvas p-3 text-sm">
          {carregando && <p className="flex items-center gap-2 text-muted"><RefreshCw size={14} className="animate-spin" /> Buscando cobranças no gateway...</p>}
          {previa && <div className="space-y-2"><p className="text-muted">Encontradas <b className="text-ink">{previa.total.quantidade}</b> cobranças abertas ({brlOculto(previa.total.valor)}).</p><div className="grid grid-cols-2 gap-2"><div className="rounded bg-success-tint p-2"><b className="text-success">{previa.ativas.quantidade} ativas</b><br /><span className="text-xs text-muted">{brlOculto(previa.ativas.valor)}</span></div><div className="rounded bg-surface p-2"><b className="text-ink">{previa.legado.quantidade} legado</b><br /><span className="text-xs text-muted">{brlOculto(previa.legado.valor)}</span></div></div></div>}
          {erro && <p className="text-danger">{erro}</p>}
        </div>
        <div className="mt-5 flex justify-end gap-2"><button onClick={onClose} disabled={importando} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas disabled:opacity-50">Cancelar</button><button onClick={importar} disabled={!previa || carregando || importando} className="rounded bg-primary px-5 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-50">{importando ? 'Importando...' : 'Confirmar importação'}</button></div>
      </div>
    </div>
  );
}

interface CustLite { id: string; nome: string; doc: string; valorPlano?: number }

function CriarManualModal({ gateways, onClose, onSaved }: { gateways: Gateway[]; onClose: () => void; onSaved: () => void }) {
  const [busca, setBusca] = useState('');
  const [opcoes, setOpcoes] = useState<CustLite[]>([]);
  const [cliente, setCliente] = useState<CustLite | null>(null);
  const hoje = new Date();
  const vencPadrao = new Date(hoje.getTime() + 3 * 86400000).toISOString().slice(0, 10);
  const [f, setF] = useState({ valor: '', vencimento: vencPadrao, descricao: '', accountId: '', metodo: 'PIX' });
  const [msg, setMsg] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (k: string, v: string) => setF((s) => ({ ...s, [k]: v }));

  useEffect(() => {
    const q = busca.trim();
    // Só busca quando o usuário digita algo (evita listar todos os clientes).
    if (q.length < 2) { setOpcoes([]); return; }
    const t = setTimeout(() => {
      // /clientes é paginado: retorna { items, total, ... }, não um array cru.
      api<{ items: CustLite[] }>(`/clientes?q=${encodeURIComponent(q)}&pageSize=20`)
        .then((r) => setOpcoes(r.items ?? []))
        .catch(() => setOpcoes([]));
    }, 250);
    return () => clearTimeout(t);
  }, [busca]);

  async function salvar() {
    if (!cliente) return setMsg('Selecione um cliente.');
    const valorNum = parseValorBR(f.valor);
    if (!valorNum || valorNum <= 0) return setMsg('Informe um valor válido (ex.: 109,90).');
    setSaving(true); setMsg('');
    try {
      await api('/cobrancas/fatura', { method: 'POST', body: {
        customerId: cliente.id, valor: valorNum, vencimento: f.vencimento,
        descricao: f.descricao || undefined, accountId: f.accountId || undefined, metodo: f.metodo,
      } });
      onSaved();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); setSaving(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-lg bg-surface p-6 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Criar cobrança manual</h2>
          <button onClick={onClose} className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
        </div>
        {cliente ? (
          <div className="mb-3 flex items-center justify-between rounded border border-line bg-canvas px-3 py-2 text-sm">
            <span><b className="text-ink">{cliente.nome}</b> <span className="text-muted">· {mascaraDoc(cliente.doc)}</span></span>
            <button onClick={() => setCliente(null)} className="text-xs text-primary hover:underline">trocar</button>
          </div>
        ) : (
          <div className="mb-3">
            <input autoFocus placeholder="Buscar cliente por nome ou CPF/CNPJ" value={busca} onChange={(e) => setBusca(e.target.value)} className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary" />
            {opcoes.length > 0 && (
              <div className="mt-1 max-h-40 overflow-auto rounded border border-line">
                {opcoes.map((o) => (
                  <button key={o.id} onClick={() => { setCliente(o); if (o.valorPlano) set('valor', String(o.valorPlano)); }} className="block w-full px-3 py-2 text-left text-sm hover:bg-canvas">
                    <b className="text-ink">{o.nome}</b> <span className="text-muted">· {mascaraDoc(o.doc)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="space-y-3">
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Valor (R$) *</span><input value={f.valor} onChange={(e) => set('valor', e.target.value)} placeholder="109,90" inputMode="decimal" className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Vencimento *</span><input type="date" value={f.vencimento} onChange={(e) => set('vencimento', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Descrição</span><input value={f.descricao} onChange={(e) => set('descricao', e.target.value)} placeholder="Mensalidade" className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Gateway</span>
              <select value={f.accountId} onChange={(e) => set('accountId', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary">
                <option value="">Só registrar (sem Pix)</option>
                {gateways.map((g) => <option key={g.id} value={g.id}>{nomeGateway(g)}{g.ambiente ? ` · ${g.ambiente}` : ''}</option>)}
              </select>
            </label>
            <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Método</span>
              <select value={f.metodo} onChange={(e) => set('metodo', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary">
                <option value="PIX">Pix</option><option value="BOLETO">Boleto</option><option value="CARTAO">Cartão</option>
              </select>
            </label>
          </div>
        </div>
        {msg && <p className="mt-3 text-sm text-danger">{msg}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Cancelar</button>
          <button onClick={salvar} disabled={saving} className="rounded bg-primary px-5 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60">{saving ? 'Criando...' : 'Criar'}</button>
        </div>
      </div>
    </div>
  );
}

function ExcluirModal({ inv, onClose, onEscolha }: { inv: Invoice; onClose: () => void; onEscolha: (escopo: 'recorra' | 'ambos') => void }) {
  const gerada = !!inv.externalId;
  // 'menu' escolhe a ação; 'gateway' pede a confirmação digitada do cancelamento irreversível.
  const [modo, setModo] = useState<'menu' | 'gateway'>('menu');
  const [digitado, setDigitado] = useState('');
  const podeCancelar = digitado.trim().toUpperCase() === 'CANCELAR';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-lg bg-surface p-6 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Excluir cobrança</h2>
          <button onClick={onClose} className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
        </div>
        <p className="mb-4 text-sm text-muted">{inv.customer?.nome || '—'} · {brlOculto(Number(inv.valor))} · venc. {dataVenc(inv.vencimento)}</p>

        {modo === 'menu' && (
          <>
            {!gerada && <p className="mb-3 rounded bg-canvas px-3 py-2 text-xs text-muted">Esta cobrança ainda não foi gerada no gateway, então só existe no NX Cobranças.</p>}
            <div className="space-y-2">
              <button onClick={() => onEscolha('recorra')} className="w-full rounded border border-line p-3 text-left hover:border-primary hover:bg-canvas">
                <div className="text-sm font-medium text-ink">Excluir só no NX Cobranças</div>
                <div className="text-xs text-muted">Remove o registro daqui. {gerada ? 'A cobrança continua ativa no gateway (dá para reimportar depois).' : ''}</div>
              </button>
              {gerada && (
                <button onClick={() => setModo('gateway')} className="w-full rounded border border-line p-3 text-left hover:border-danger hover:bg-danger-tint">
                  <div className="text-sm font-medium text-danger">Cancelar também no gateway ⚠️</div>
                  <div className="text-xs text-muted">Cancela a cobrança no gateway (Asaas/MercadoPago/etc.) e apaga daqui. <b>Irreversível</b> — afeta o cliente real.</div>
                </button>
              )}
            </div>
            <div className="mt-5 flex justify-end">
              <button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Cancelar</button>
            </div>
          </>
        )}

        {modo === 'gateway' && (
          <>
            <div className="mb-4 rounded border border-danger/40 bg-danger-tint px-3 py-2 text-xs text-ink">
              ⚠️ <b>Ação irreversível.</b> Isto vai <b>cancelar a cobrança no gateway</b> — o cliente não conseguirá mais pagar por ela e não há como reverter. Só faça se tem certeza.
            </div>
            <label className="mb-1 block text-xs text-muted">Para confirmar, digite <b className="font-mono text-danger">CANCELAR</b></label>
            <input
              autoFocus
              value={digitado}
              onChange={(e) => setDigitado(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && podeCancelar) onEscolha('ambos'); }}
              placeholder="CANCELAR"
              className="mb-5 w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-danger"
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => { setModo('menu'); setDigitado(''); }} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Voltar</button>
              <button
                onClick={() => onEscolha('ambos')}
                disabled={!podeCancelar}
                className="rounded bg-danger px-5 py-2 text-sm font-medium text-white hover:bg-danger/90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Cancelar no gateway
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Copyable({ label, valor, mono }: { label: string; valor: string; mono?: boolean }) {
  const [ok, setOk] = useState(false);
  function copiar() {
    navigator.clipboard?.writeText(valor).then(() => { setOk(true); setTimeout(() => setOk(false), 1500); });
  }
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <span className="text-xs font-medium text-muted">{label}</span>
        <button onClick={copiar} className="flex items-center gap-1 rounded px-2 py-0.5 text-xs text-primary hover:bg-primary-tint">{ok ? <><Check size={12} /> Copiado</> : <><Copy size={12} /> Copiar</>}</button>
      </div>
      <div className={`max-h-24 overflow-auto rounded border border-line bg-canvas p-2 text-xs text-ink ${mono ? "break-all font-mono" : ""}`}>{valor}</div>
    </div>
  );
}

interface DadosPagamento { pixCopiaCola?: string | null; boletoLinha?: string | null; boletoUrl?: string | null; linkPagamento?: string | null }

function PagamentoModal({ inv, onClose }: { inv: Invoice; onClose: () => void }) {
  const [dados, setDados] = useState<DadosPagamento>({ pixCopiaCola: inv.pixCopiaCola, boletoLinha: inv.boletoLinha, boletoUrl: inv.boletoUrl, linkPagamento: inv.linkPagamento });
  const [buscando, setBuscando] = useState(false);
  const [erro, setErro] = useState('');
  const nada = !dados.pixCopiaCola && !dados.boletoLinha && !dados.boletoUrl && !dados.linkPagamento;
  // Dá para buscar sob demanda quando é de gateway ou de um ERP (ex.: SGP gera na hora).
  const podeBuscar = !!(inv.externalId || inv.sourceSystem);
  const origem = inv.sourceSystem || 'gateway';

  async function buscar() {
    setBuscando(true); setErro('');
    try {
      const r = await api<DadosPagamento>(`/cobrancas/${inv.id}/buscar-pagamento`, { method: 'POST' });
      setDados(r);
      if (!r.pixCopiaCola && !r.boletoLinha && !r.boletoUrl && !r.linkPagamento) setErro(`Nenhum Pix/boleto retornado pelo ${origem} para esta cobrança.`);
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'Erro ao buscar');
    } finally {
      setBuscando(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-lg bg-surface p-6 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Dados de pagamento</h2>
          <button onClick={onClose} className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
        </div>
        <p className="mb-4 text-sm text-muted">{inv.customer?.nome || "—"} · {brlOculto(Number(inv.valor))} · venc. {dataVenc(inv.vencimento)}</p>

        {nada ? (
          <div className="rounded bg-canvas px-3 py-3 text-sm text-muted">
            {podeBuscar
              ? `Esta cobrança ainda não tem Pix/boleto salvo. Clique em "Buscar no ${origem}" para gerar/trazer agora.`
              : 'Esta cobrança não tem gateway nem origem de ERP para coletar Pix/boleto.'}
          </div>
        ) : (
          <div className="space-y-4">
            {dados.pixCopiaCola && <Copyable label="Pix copia e cola" valor={dados.pixCopiaCola} mono />}
            {dados.boletoLinha && <Copyable label="Linha digitável do boleto" valor={dados.boletoLinha} mono />}
            {dados.linkPagamento && <Copyable label="Link de pagamento" valor={dados.linkPagamento} />}
            <div className="flex flex-wrap gap-2 pt-1">
              {dados.linkPagamento && <a href={dados.linkPagamento} target="_blank" rel="noreferrer" className="flex items-center gap-1 rounded border border-line px-3 py-2 text-sm hover:bg-canvas"><ExternalLink size={14} /> Abrir página de pagamento</a>}
              {dados.boletoUrl && <a href={dados.boletoUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1 rounded border border-line px-3 py-2 text-sm hover:bg-canvas"><Download size={14} /> Baixar/abrir boleto</a>}
            </div>
          </div>
        )}

        {erro && <p className="mt-3 text-sm text-danger">{erro}</p>}

        {inv.paginaToken && apiBase && (
          <a href={`${apiBase}/pay/${inv.paginaToken}`} target="_blank" rel="noreferrer" className="mt-4 flex items-center justify-center gap-1.5 rounded-lg border border-primary/40 bg-primary-tint px-3 py-2 text-sm font-medium text-primary hover:bg-primary-tint/70">
            <ExternalLink size={14} /> Ver a página de pagamento (o que o cliente vê)
          </a>
        )}

        <div className="mt-6 flex justify-between gap-2">
          {podeBuscar
            ? <button onClick={buscar} disabled={buscando} className="flex items-center gap-1.5 rounded bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60"><RefreshCw size={14} className={buscando ? 'animate-spin' : ''} /> {buscando ? 'Buscando…' : (nada ? `Buscar no ${origem}` : `Atualizar do ${origem}`)}</button>
            : <span />}
          <button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Fechar</button>
        </div>
      </div>
    </div>
  );
}

/** Resumo do cliente (dados + totais + últimas faturas), como um "espelho" da tela de Clientes. */
function ClienteDetalheModal({ id, nome, onClose }: { id: string; nome: string; onClose: () => void }) {
  interface Detalhe {
    customer: { nome: string; doc?: string | null; email?: string | null; telefone?: string | null; plano?: string | null; cidade?: string | null; uf?: string | null; contrato?: string | null; tags?: string[]; faixaAtual?: string | null };
    totais: { emAberto: number; pago: number; vencidas: number };
    faturas: (Invoice & { pagoEm?: string | null })[];
  }
  const [d, setD] = useState<Detalhe | null>(null);
  const [erro, setErro] = useState('');
  const [pagFatura, setPagFatura] = useState<Invoice | null>(null);

  useEffect(() => {
    api<Detalhe>(`/clientes/${id}/detalhe`).then(setD).catch((e) => setErro(e instanceof Error ? e.message : 'Erro ao carregar'));
  }, [id]);

  const faixa: Record<string, string> = { BOM: 'Bom pagador', ATENCAO: 'Atenção', RISCO: 'Risco' };
  const info = (rotulo: string, valor?: string | null) => valor ? <div><span className="text-xs text-muted">{rotulo}</span><div className="text-sm text-ink">{valor}</div></div> : null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-lg bg-surface p-6 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">{d?.customer.nome || nome}</h2>
          <div className="flex items-center gap-2">
            <a href={`/clientes/${id}`} className="rounded border border-line px-3 py-1.5 text-xs font-medium hover:bg-canvas">Abrir cadastro completo</a>
            <button onClick={onClose} className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
          </div>
        </div>

        {erro && <p className="text-sm text-danger">{erro}</p>}
        {!d && !erro && <p className="text-sm text-muted">Carregando…</p>}
        {d && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
              {info('CPF/CNPJ', d.customer.doc ? mascaraDoc(d.customer.doc) : d.customer.doc)}
              {info('Telefone', d.customer.telefone ? mascaraTelefone(d.customer.telefone) : d.customer.telefone)}
              {info('E-mail', d.customer.email)}
              {info('Plano', d.customer.plano)}
              {info('Contrato', d.customer.contrato)}
              {info('Cidade/UF', d.customer.cidade ? `${d.customer.cidade}${d.customer.uf ? `/${d.customer.uf}` : ''}` : null)}
              {info('Risco', d.customer.faixaAtual ? (faixa[d.customer.faixaAtual] || d.customer.faixaAtual) : null)}
            </div>
            {d.customer.tags && d.customer.tags.length > 0 && (
              <div className="flex flex-wrap gap-1">{d.customer.tags.map((t) => <span key={t} className="rounded-full bg-canvas px-2 py-0.5 text-xs text-muted">{t}</span>)}</div>
            )}

            <div className="grid grid-cols-3 gap-2">
              <div className="rounded border border-line px-3 py-2"><div className="text-xs text-muted">Em aberto</div><div className="tabular font-semibold text-ink">{brlOculto(d.totais.emAberto)}</div></div>
              <div className="rounded border border-line px-3 py-2"><div className="text-xs text-muted">Pago</div><div className="tabular font-semibold text-success">{brlOculto(d.totais.pago)}</div></div>
              <div className="rounded border border-line px-3 py-2"><div className="text-xs text-muted">Vencidas</div><div className="tabular font-semibold text-danger">{d.totais.vencidas}</div></div>
            </div>

            <div>
              <div className="mb-1 text-xs font-medium uppercase text-muted">Últimas cobranças</div>
              <div className="max-h-64 overflow-auto rounded border border-line">
                <table className="w-full text-sm">
                  <tbody>
                    {d.faturas.slice(0, 20).map((f) => (
                      <tr key={f.id} className="border-b border-line last:border-0">
                        <td className="tabular px-3 py-1.5">{brlOculto(Number(f.valor))}</td>
                        <td className="px-3 py-1.5 text-muted">{dataVenc(f.vencimento)}</td>
                        <td className="px-3 py-1.5"><span className={`rounded-full px-2 py-0.5 text-xs font-medium ${statusColor[f.status] || 'bg-canvas text-muted'}`}>{f.status}</span>{f.status === 'PAGA' && f.pagoEm ? <span className="ml-1 text-xs text-success">{dataVenc(f.pagoEm)}</span> : null}</td>
                        <td className="px-2 py-1.5 text-right">
                          {(f.externalId || f.sourceSystem || f.pixCopiaCola || f.boletoUrl || f.linkPagamento) && (
                            <button onClick={() => setPagFatura({ ...f, customer: { nome: d.customer.nome, doc: d.customer.doc || '' } })} title="Pix / boleto / link de pagamento" className="rounded p-1 text-muted hover:bg-primary-tint hover:text-primary"><Receipt size={14} /></button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {d.faturas.length === 0 && <tr><td colSpan={4} className="px-3 py-3 text-center text-muted">Sem cobranças.</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </div>
      {pagFatura && <PagamentoModal inv={pagFatura} onClose={() => setPagFatura(null)} />}
    </div>
  );
}

function EditarModal({ inv, onClose, onSaved }: { inv: Invoice; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({
    valor: String(inv.valor), vencimento: inv.vencimento.slice(0, 10), descricao: inv.descricao || '', status: inv.status,
  });
  const [msg, setMsg] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (k: string, v: string) => setF((s) => ({ ...s, [k]: v }));

  async function salvar() {
    setSaving(true); setMsg('');
    try {
      await api(`/cobrancas/${inv.id}`, { method: 'PUT', body: { valor: parseValorBR(f.valor), vencimento: f.vencimento, descricao: f.descricao, status: f.status } });
      onSaved();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); setSaving(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-lg bg-surface p-6 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Editar cobrança</h2>
          <button onClick={onClose} className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
        </div>
        <p className="mb-3 text-xs text-muted">Cliente: <b className="text-ink">{inv.customer?.nome || '—'}</b></p>
        <div className="space-y-3">
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Valor (R$)</span><input value={f.valor} onChange={(e) => set('valor', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Vencimento</span><input type="date" value={f.vencimento} onChange={(e) => set('vencimento', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Descrição</span><input value={f.descricao} onChange={(e) => set('descricao', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Status</span>
            <select value={f.status} onChange={(e) => set('status', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary">
              <option value="PENDENTE">Pendente</option><option value="VENCIDA">Vencida</option><option value="PAGA">Paga</option><option value="CANCELADA">Cancelada</option><option value="ESTORNADA">Estornada</option>
            </select>
          </label>
        </div>
        {inv.externalId && <p className="mt-3 text-xs text-warning">Esta cobrança já foi emitida no gateway. Alterar valor/vencimento aqui não altera a cobrança no gateway — só o registro no NX Cobranças.</p>}
        {msg && <p className="mt-2 text-sm text-danger">{msg}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Cancelar</button>
          <button onClick={salvar} disabled={saving} className="rounded bg-primary px-5 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60">{saving ? 'Salvando...' : 'Salvar'}</button>
        </div>
      </div>
    </div>
  );
}

const fmtHora = (iso?: string) => {
  if (!iso) return '';
  const d = new Date(iso);
  const hoje = new Date();
  const hora = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === hoje.toDateString() ? `hoje ${hora}` : `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${hora}`;
};

/** Linha "Última sincronização: hoje 10:32 · ✓ 205 cobrança(s) atualizada(s)". */
function UltimaSincronizacao({ estado }: { estado: EstadoSincronizacao }) {
  if (estado.emCurso) {
    return <span className="text-xs text-muted">Sincronização em andamento desde {fmtHora(estado.iniciadoEm)}.</span>;
  }
  const r = estado.resultado;
  const avisos = r?.erros?.length ?? 0;
  return (
    <span className="text-xs text-muted" title={avisos ? r!.erros.join('\n') : undefined}>
      Última sincronização: {fmtHora(estado.terminadoEm)}
      {estado.erro ? (
        <span className="text-danger"> · falhou: {estado.erro}</span>
      ) : r ? (
        <>
          {' · '}<span className="text-success">✓ {r.faturas} cobrança(s) nova(s), {r.faturasAtualizadas} atualizada(s)</span>
          {avisos > 0 && <span className="text-warning"> · ⚠️ {avisos} aviso(s): {r.erros.join('; ')}</span>}
        </>
      ) : null}
    </span>
  );
}
