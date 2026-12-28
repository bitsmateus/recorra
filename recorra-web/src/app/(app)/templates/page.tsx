'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Plus, X, Trash2, Pencil, RefreshCw, MessageCircle, Search, ExternalLink, Info } from 'lucide-react';
import { api } from '@/lib/api';
import { PageTitle } from '@/components/ui';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { MessagePreview } from '@/components/MessagePreview';
import { Esqueleto } from '@/components/Esqueleto';

interface BotaoTemplate { tipo: 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER' | 'COPY_CODE' | 'OUTRO'; texto: string; url?: string; telefone?: string }
interface Template {
  id: string; nome: string; corpo: string; idioma: string;
  categoria: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  status: 'APROVADO' | 'PENDENTE' | 'REJEITADO' | 'RASCUNHO';
  botoes?: BotaoTemplate[] | null;
  externalId?: string | null;
  wabaId?: string | null; // conta da Meta dona do template (nulo = ainda não sincronizado)
}

/** Ícone + rótulo por tipo de botão, para o chip da lista. */
const botaoInfo: Record<string, string> = { QUICK_REPLY: '↩︎', URL: '🔗', PHONE_NUMBER: '📞', COPY_CODE: '🎟️', OUTRO: '•' };
function ChipsBotoes({ botoes }: { botoes?: BotaoTemplate[] | null }) {
  if (!botoes?.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1">
      {botoes.map((b, i) => (
        <span key={i} title={b.url || b.telefone || b.tipo} className="inline-flex max-w-full items-center gap-1 truncate rounded border border-line bg-canvas px-1.5 py-0.5 text-[11px] text-muted">
          <span>{botaoInfo[b.tipo] ?? '•'}</span>
          <span className="truncate text-ink">{b.texto}</span>
        </span>
      ))}
    </div>
  );
}
interface Conta { wabaId: string; origem: string; canais?: string[]; numeros?: { id: string; numero: string; nome?: string }[] }

/**
 * Uma opção do seletor de número. Templates são da conta da Meta (WABA), não do
 * número: escolher um número mostra os templates da conta dele.
 */
interface OpcaoNumero { chave: string; wabaId: string; rotulo: string; grupo: string }
function opcoesDeContas(contas: Conta[]): OpcaoNumero[] {
  return contas.flatMap((c) => c.numeros?.length
    ? c.numeros.map((n) => ({ chave: `${c.wabaId}|${n.id}`, wabaId: c.wabaId, rotulo: n.nome ? `${n.numero} · ${n.nome}` : n.numero, grupo: c.origem }))
    : [{ chave: c.wabaId, wabaId: c.wabaId, rotulo: (c.canais?.length ? c.canais : [c.origem]).join(' / '), grupo: c.origem }]);
}
const CHAVE_NUMERO = 'templates.numero';

const statusInfo: Record<string, { label: string; cls: string; dica: string }> = {
  APROVADO: { label: 'Aprovado', cls: 'bg-success-tint text-success', dica: 'Pronto para enviar.' },
  PENDENTE: { label: 'Em revisão', cls: 'bg-warning-tint text-warn', dica: 'A Meta está analisando — não dá para enviar ainda.' },
  REJEITADO: { label: 'Rejeitado', cls: 'bg-danger-tint text-danger', dica: 'A Meta recusou. Edite o texto e reenvie para revisão.' },
  RASCUNHO: { label: 'Rascunho', cls: 'bg-canvas text-muted', dica: 'Ainda não existe na Meta.' },
};
const catInfo: Record<string, { label: string; cls: string }> = {
  UTILITY: { label: 'Utilidade', cls: 'bg-primary-tint text-primary' },
  MARKETING: { label: 'Marketing', cls: 'bg-danger-tint text-danger' },
  AUTHENTICATION: { label: 'Autenticação', cls: 'bg-canvas text-muted' },
};

const inputCls = 'w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary';
interface BotaoNovo { tipo: 'QUICK_REPLY' | 'URL' | 'COPY_CODE'; texto?: string; urlBase?: string; dinamica?: boolean; exemplo?: string }

/**
 * Páginas públicas de pagamento do NX Cobranças (rotas /boleto/:token e /pay/:token da
 * API, fora do prefixo /api). São o destino certo do botão de URL: a base nunca
 * muda, e o redirect resolve para o boleto que o ERP devolver na hora.
 *
 * Fixo de propósito, e não derivado de NEXT_PUBLIC_API_URL: o template é aprovado
 * na Meta e usado por clientes reais, então precisa apontar para produção mesmo
 * quando o painel está rodando em localhost.
 */
const API_PUBLICA = 'https://appapi.recorrai.com.br';
const BASE_BOLETO = `${API_PUBLICA}/boleto/`;
const BASE_PAGINA = `${API_PUBLICA}/pay/`;

/** Botões (formato de criação) → formato de exibição da prévia. */
function botoesParaPreview(botoes: BotaoNovo[]): { tipo: string; texto: string; url?: string }[] {
  return botoes.map((b) => ({
    tipo: b.tipo,
    texto: b.tipo === 'COPY_CODE' ? 'Copiar código' : (b.texto || (b.tipo === 'URL' ? 'Abrir' : 'Responder')),
    ...(b.tipo === 'URL' ? { url: `${b.urlBase || ''}${b.dinamica ? '{{1}}' : ''}` } : {}),
  }));
}

/** Posições das variáveis do corpo, na ordem: "{{1}} {{2}}" → [1, 2]. */
const varsDoCorpo = (corpo: string): number[] => {
  const s = new Set<number>();
  const re = /\{\{\s*(\d+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(corpo || ''))) s.add(Number(m[1]));
  return [...s].sort((a, b) => a - b);
};

export default function TemplatesPage() {
  const [lista, setLista] = useState<Template[]>([]);
  const [contas, setContas] = useState<Conta[]>([]);
  const [loading, setLoading] = useState(true);
  const [edit, setEdit] = useState<Template | 'novo' | null>(null);
  const [excluir, setExcluir] = useState<Template | null>(null);
  const [previa, setPrevia] = useState<Template | null>(null);
  const [q, setQ] = useState('');
  const [filtro, setFiltro] = useState('');
  const [sync, setSync] = useState(false);
  const [msg, setMsg] = useState('');
  const [motivos, setMotivos] = useState<string[]>([]);
  const [numero, setNumeroState] = useState('');
  const setNumero = (chave: string) => {
    setNumeroState(chave);
    try { localStorage.setItem(CHAVE_NUMERO, chave); } catch { /* sem storage: só não lembra */ }
  };

  const carregar = useCallback(async () => {
    setLoading(true);
    const [t, c, d] = await Promise.all([
      api<Template[]>('/config/templates').catch(() => []),
      api<Conta[]>('/config/templates/contas').catch(() => []),
      // Sempre: mesmo com uma conta achada, outros números podem ter ficado de fora.
      api<{ motivos: string[] }>('/config/templates/contas/diagnostico').catch(() => ({ motivos: [] as string[] })),
    ]);
    setLista(t); setContas(c); setMotivos(d.motivos ?? []);
    // Mantém o número escolhido (lembrado entre visitas) se ele ainda existir.
    const ops = opcoesDeContas(c);
    setNumeroState((atual) => {
      let salvo = atual;
      if (!salvo) { try { salvo = localStorage.getItem(CHAVE_NUMERO) || ''; } catch { /* ignore */ } }
      return ops.some((o) => o.chave === salvo) ? salvo : ops[0]?.chave ?? '';
    });
    setLoading(false);
  }, []);
  useEffect(() => { carregar(); }, [carregar]);

  async function sincronizar() {
    setSync(true); setMsg('Buscando na Meta...');
    try {
      const r = await api<{ canais: number; importados: number; atualizados: number; removidos: number; erros: string[] }>('/config/templates/sincronizar', { method: 'POST' });
      const p = [`${r.importados} novo(s)`, `${r.atualizados} atualizado(s)`];
      if (r.removidos) p.push(`${r.removidos} removido(s) na Meta`);
      setMsg(`✓ ${p.join(' · ')} — ${r.canais} conta(s)${r.erros?.length ? ` · aviso: ${r.erros[0]}` : ''}`);
      carregar();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro ao sincronizar'); }
    finally { setSync(false); }
  }

  async function remover(t: Template) {
    setMsg('Excluindo...');
    try {
      const r = await api<{ ok: boolean; avisoMeta?: string }>(`/config/templates/${t.id}`, { method: 'DELETE' });
      setMsg(r.avisoMeta
        ? `Removido do painel. Não consegui excluir na Meta (${r.avisoMeta}). Se voltar após sincronizar, exclua no Gerenciador da Meta/NX.`
        : '✓ Template excluído na Meta.');
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro ao excluir'); }
    setExcluir(null); carregar();
  }

  const opcoes = opcoesDeContas(contas);
  const opcao = opcoes.find((o) => o.chave === numero) ?? opcoes[0];
  const contaSel = contas.find((c) => c.wabaId === opcao?.wabaId);
  // Com uma conta só, tudo é dela. Com várias, cada template fica no número da sua conta.
  const variasContas = contas.length > 1;
  const daConta = (t: Template, wabaId?: string) => !variasContas || t.wabaId === wabaId;
  const semNumero = variasContas ? lista.filter((t) => !t.wabaId).length : 0;
  const porConta = (wabaId: string) => lista.filter((t) => daConta(t, wabaId)).length;

  const filtrados = lista.filter((t) =>
    daConta(t, opcao?.wabaId) &&
    (!q || t.nome.toLowerCase().includes(q.toLowerCase()) || t.corpo.toLowerCase().includes(q.toLowerCase())) &&
    (!filtro || t.status === filtro));

  const semConta = !loading && contas.length === 0;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <PageTitle title="Templates do WhatsApp" subtitle="Os templates ficam na Meta e passam por aprovação. Aqui você cria, edita e exclui direto lá." />
        <div className="flex flex-wrap gap-2">
          <button onClick={sincronizar} disabled={sync} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm hover:bg-canvas disabled:opacity-60">
            <RefreshCw size={15} className={sync ? 'animate-spin' : ''} /> Sincronizar
          </button>
          <button onClick={() => setEdit('novo')} disabled={semConta} className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-50">
            <Plus size={16} /> Novo template
          </button>
        </div>
      </div>

      {semConta && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-tint px-4 py-3 text-sm text-warn">
          <Info size={16} className="mt-0.5 shrink-0" />
          <div>
            Nenhuma conta do WhatsApp oficial conectada — sem ela não dá para gerenciar templates.
            Conecte o <b>NX Systems</b> ou informe o <b>WABA ID</b> no canal WhatsApp API oficial em <Link href="/canais" className="underline">Canais</Link>.
            {motivos.length > 0 && (
              <ul className="mt-2 list-disc pl-5 text-xs">{motivos.map((m) => <li key={m}>{m}</li>)}</ul>
            )}
          </div>
        </div>
      )}
      {msg && <p className="mb-3 text-sm text-primary">{msg}</p>}

      {!semConta && motivos.length > 0 && (
        <details className="mb-4 rounded-lg border border-warning/40 bg-warning-tint px-4 py-3 text-sm text-warn">
          <summary className="cursor-pointer">
            <Info size={15} className="mr-1 inline -translate-y-px" />
            {motivos.length} canal(is) conectado(s) não aparecem no seletor de número — clique para ver o motivo.
          </summary>
          <ul className="mt-2 list-disc pl-5 text-xs">{motivos.map((m) => <li key={m}>{m}</li>)}</ul>
          <p className="mt-2 text-xs">Para um número oficial sem token, informe o token da WABA no canal em <Link href="/canais" className="underline">Canais</Link>.</p>
        </details>
      )}
      {semNumero > 0 && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-tint px-4 py-3 text-sm text-warn">
          <Info size={16} className="mt-0.5 shrink-0" />
          <div>
            {semNumero} template(s) ainda não estão ligados a um número. Clique em <b>Sincronizar</b> para
            separar cada um no número da sua conta da Meta.
          </div>
        </div>
      )}

      <div className="mb-4 flex flex-wrap gap-2">
        {opcoes.length > 0 && (
          <select
            value={opcao?.chave ?? ''}
            disabled={opcoes.length === 1}
            onChange={(e) => setNumero(e.target.value)}
            aria-label="Número do WhatsApp"
            title="Os templates mostrados e criados são os da conta da Meta deste número"
            className="min-w-[220px] rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary disabled:opacity-80"
          >
            {contas.map((c) => (
              <optgroup key={c.wabaId} label={`${c.origem} (${porConta(c.wabaId)} template${porConta(c.wabaId) === 1 ? '' : 's'})`}>
                {opcoes.filter((o) => o.wabaId === c.wabaId).map((o) => <option key={o.chave} value={o.chave}>{o.rotulo}</option>)}
              </optgroup>
            ))}
          </select>
        )}
        <div className="relative min-w-[220px] flex-1">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por nome ou texto" className={`${inputCls} pl-9`} />
        </div>
        <select value={filtro} onChange={(e) => setFiltro(e.target.value)} className="rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
          <option value="">Status: todos</option>
          <option value="APROVADO">Aprovado</option>
          <option value="PENDENTE">Em revisão</option>
          <option value="REJEITADO">Rejeitado</option>
        </select>
      </div>
      {(contaSel?.numeros?.length ?? 0) > 1 && (
        <p className="-mt-2 mb-4 text-xs text-muted">
          Os números {contaSel!.numeros!.map((n) => n.numero).join(', ')} estão na mesma conta da Meta e compartilham os mesmos templates.
        </p>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
        {filtrados.map((t) => (
          <div key={t.id} className="flex flex-col rounded-lg border border-line bg-surface p-4">
            <div className="mb-2 flex items-start justify-between gap-2">
              <span className="min-w-0 truncate font-mono text-sm font-medium text-ink">{t.nome}</span>
              <div className="flex shrink-0 gap-1">
                <button onClick={() => setPrevia(t)} title="Pré-visualizar" className="rounded p-1 text-muted hover:bg-canvas hover:text-primary"><MessageCircle size={14} /></button>
                <button onClick={() => setEdit(t)} title="Editar na Meta" className="rounded p-1 text-muted hover:bg-canvas hover:text-primary"><Pencil size={14} /></button>
                <button onClick={() => setExcluir(t)} title="Excluir na Meta" className="rounded p-1 text-muted hover:bg-danger-tint hover:text-danger"><Trash2 size={14} /></button>
              </div>
            </div>
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusInfo[t.status]?.cls}`} title={statusInfo[t.status]?.dica}>{statusInfo[t.status]?.label ?? t.status}</span>
              <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${catInfo[t.categoria]?.cls}`}>{catInfo[t.categoria]?.label ?? t.categoria}</span>
              <span className="rounded-full bg-canvas px-2 py-0.5 text-[11px] text-muted">{t.idioma}</span>
            </div>
            <p className="line-clamp-4 whitespace-pre-wrap text-xs text-muted">{t.corpo || '(sem corpo)'}</p>
            <div className="flex-1"><ChipsBotoes botoes={t.botoes} /></div>
            {t.categoria === 'MARKETING' && (
              <p className="mt-2 text-[11px] text-danger">
                Marketing tem limite de frequência e custa mais. Em cobrança, prefira Utilidade.
                {/* Diz o porquê quando dá para saber: o botão de cupom é o motivo mais comum
                    de um template de cobrança cair em Marketing, e não é nada óbvio. */}
                {t.botoes?.some((b) => b.tipo === 'COPY_CODE') && (
                  <> Foi o botão <b>&ldquo;copiar código&rdquo;</b> (cupom da Meta) que jogou este aqui — recrie sem ele e mande o Pix com {'{{pix}}'} no corpo.</>
                )}
              </p>
            )}
          </div>
        ))}
        {!loading && filtrados.length === 0 && (
          <div className="col-span-full rounded-lg border border-dashed border-line py-10 text-center text-sm text-muted">
            {lista.length === 0 ? 'Nenhum template. Use "Sincronizar" para trazer os que já existem na Meta, ou crie um novo.' : 'Nada encontrado com esse filtro.'}
          </div>
        )}
      </div>
      {loading && <div className="mt-3 space-y-2" role="status" aria-label="Carregando">{Array.from({ length: 4 }).map((_, i) => <Esqueleto key={i} className="h-16" />)}</div>}

      {edit && (
        <TemplateModal
          template={edit === 'novo' ? null : edit}
          opcoes={opcoes}
          numeroInicial={opcao?.chave ?? ''}
          onClose={() => setEdit(null)}
          onSaved={(m, chave) => { setEdit(null); setMsg(m); if (chave) setNumero(chave); carregar(); }}
        />
      )}
      {previa && <MessagePreview canal="WHATSAPP_CLOUD" texto={previa.corpo} botoes={previa.botoes} onClose={() => setPrevia(null)} />}
      {excluir && (
        <ConfirmDialog
          titulo="Excluir na Meta"
          mensagem={<>Excluir <b className="text-ink">{excluir.nome}</b> <b>na Meta</b>, não só aqui. A Meta bloqueia reutilizar esse nome por <b>30 dias</b>, e campanhas que o usam passam a falhar.</>}
          confirmLabel="Excluir na Meta"
          onConfirm={() => remover(excluir)}
          onClose={() => setExcluir(null)}
        />
      )}
    </div>
  );
}

function TemplateModal({ template, opcoes, numeroInicial, onClose, onSaved }: {
  template: Template | null; opcoes: OpcaoNumero[]; numeroInicial: string;
  onClose: () => void; onSaved: (msg: string, numero?: string) => void;
}) {
  const editando = !!template;
  const [nome, setNome] = useState(template?.nome || '');
  const [corpo, setCorpo] = useState(template?.corpo || '');
  const [idioma, setIdioma] = useState(template?.idioma || 'pt_BR');
  const [categoria, setCategoria] = useState(template?.categoria || 'UTILITY');
  // Cria no número escolhido na tela; dá para trocar aqui antes de criar.
  const [numero, setNumero] = useState(numeroInicial || opcoes[0]?.chave || '');
  const wabaId = opcoes.find((o) => o.chave === numero)?.wabaId ?? '';
  const opcaoDoTemplate = template?.wabaId ? opcoes.find((o) => o.wabaId === template.wabaId) : undefined;
  const [exemplos, setExemplos] = useState<string[]>([]);
  // Botões só na criação (na Meta os botões são fixos depois de aprovado).
  const [botoes, setBotoes] = useState<BotaoNovo[]>([]);
  const [sugestao, setSugestao] = useState<{ categoria: string; alertaCusto: boolean } | null>(null);
  const [previa, setPrevia] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  // Um de cada basta: são a mesma cobrança, só com destino diferente.
  const temBoleto = botoes.some((b) => b.urlBase === BASE_BOLETO);
  const temPix = botoes.some((b) => b.urlBase === BASE_PAGINA);

  const vars = varsDoCorpo(corpo);
  // A Meta recusa buracos: {{1}} e {{3}} sem {{2}} não passa.
  const sequencial = vars.every((n, i) => n === i + 1);

  useEffect(() => {
    if (corpo.length < 9) return;
    const t = setTimeout(() => {
      api<{ categoria: string; alertaCusto: boolean }>('/config/templates/categorizar', { method: 'POST', body: { corpo } })
        .then(setSugestao).catch(() => setSugestao(null));
    }, 400);
    return () => clearTimeout(t);
  }, [corpo]);

  async function salvar() {
    if (!editando && !/^[a-z0-9_]+$/.test(nome)) return setMsg('O nome só aceita letras minúsculas, números e underscore — é regra da Meta.');
    if (!corpo.trim()) return setMsg('Escreva o corpo do template.');
    if (!sequencial) return setMsg('As variáveis precisam ser {{1}}, {{2}}, {{3}}... sem pular número.');
    // Botão de URL precisa de uma base fixa. Sem isso a Meta recusa — e não serve
    // para link do SGP/boleto (URL completa de outro site): oriente a usar o corpo.
    if (!editando && botoes.some((b) => b.tipo === 'URL' && !/^https?:\/\/[^\s{}]+/i.test((b.urlBase ?? '').trim()))) {
      return setMsg(`O botão de Link precisa de uma base fixa — use a página de pagamento do NX Cobranças (${BASE_BOLETO}). Se o link é de outro site (SGP/banco), coloque-o no corpo da mensagem em vez de num botão de URL.`);
    }
    // "Copiar código" é o botão de CUPOM da Meta (ela mesma rotula "copiar código
    // da oferta"). Com ele, a Meta reclassifica o template para Marketing — que
    // custa mais e tem limite de frequência — mesmo pedindo Utilidade. Barra a
    // combinação contraditória em vez de deixar a troca acontecer calada.
    if (!editando && categoria === 'UTILITY' && botoes.some((b) => b.tipo === 'COPY_CODE')) {
      return setMsg('O botão "Copiar código" é o botão de cupom da Meta — com ele o template vira Marketing mesmo pedindo Utilidade. Para cobrança: remova o botão e mande o Pix com {{pix}} no corpo da mensagem. Se o cupom é mesmo o que você quer, troque a categoria para Marketing.');
    }
    setBusy(true); setMsg('');
    try {
      const body = { nome, corpo, idioma, categoria, exemplos, wabaId: wabaId || undefined, botoes: !editando && botoes.length ? botoes : undefined };
      if (editando) {
        await api(`/config/templates/${template!.id}`, { method: 'PUT', body });
        onSaved('✓ Enviado para revisão da Meta — o template volta a ficar disponível quando aprovarem.');
      } else {
        await api('/config/templates', { method: 'POST', body });
        onSaved('✓ Criado na Meta e enviado para revisão. Costuma aprovar em minutos, mas pode levar até 24h.', numero);
      }
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); setBusy(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="max-h-[92vh] w-full max-w-xl overflow-auto rounded-lg bg-surface p-6 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">{editando ? 'Editar na Meta' : 'Novo template'}</h2>
          <button onClick={onClose} className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
        </div>
        <p className="mb-4 text-sm text-muted">
          {editando
            ? 'Nome e idioma não mudam na Meta. Salvar devolve o template para revisão.'
            : 'O template é criado na Meta e entra em revisão — só dá para enviar depois de aprovado.'}
        </p>

        {editando && template?.status === 'REJEITADO' && (
          <p className="mb-3 rounded bg-danger-tint px-3 py-2 text-xs text-danger">A Meta rejeitou este template. Ajuste o texto e salve para reenviar.</p>
        )}

        {!editando && opcoes.length > 1 && (
          <label className="mb-3 block text-sm"><span className="mb-1 block text-xs text-muted">Criar no número</span>
            <select value={numero} onChange={(e) => setNumero(e.target.value)} className={inputCls}>
              {[...new Set(opcoes.map((o) => o.wabaId))].map((w) => (
                <optgroup key={w} label={opcoes.find((o) => o.wabaId === w)!.grupo}>
                  {opcoes.filter((o) => o.wabaId === w).map((o) => <option key={o.chave} value={o.chave}>{o.rotulo}</option>)}
                </optgroup>
              ))}
            </select>
            <span className="mt-1 block text-xs text-muted">O template fica na conta da Meta deste número e vale para todos os números dessa conta.</span>
          </label>
        )}
        {editando && opcaoDoTemplate && opcoes.length > 1 && (
          <p className="mb-3 text-xs text-muted">Número: <b className="text-ink">{opcaoDoTemplate.rotulo}</b> ({opcaoDoTemplate.grupo})</p>
        )}

        <div className="mb-3 grid grid-cols-1 gap-3 md:grid-cols-2">
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Nome *</span>
            <input value={nome} disabled={editando} onChange={(e) => setNome(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'))} placeholder="boleto_gerado" className={`${inputCls} font-mono disabled:bg-canvas disabled:text-muted`} />
            <span className="mt-1 block text-xs text-muted">{editando ? 'Imutável na Meta.' : 'Minúsculas, números e underscore.'}</span>
          </label>
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Idioma *</span>
            <select value={idioma} disabled={editando} onChange={(e) => setIdioma(e.target.value)} className={`${inputCls} disabled:bg-canvas disabled:text-muted`}>
              <option value="pt_BR">Português (pt_BR)</option>
              <option value="en">Inglês (en)</option>
              <option value="es">Espanhol (es)</option>
            </select>
            <span className="mt-1 block text-xs text-muted">{editando ? 'Imutável na Meta.' : 'Precisa bater com o idioma do texto.'}</span>
          </label>
        </div>

        <label className="mb-2 block text-sm"><span className="mb-1 block text-xs text-muted">Corpo * — use {'{{1}}'}, {'{{2}}'}... nas variáveis</span>
          <textarea value={corpo} onChange={(e) => setCorpo(e.target.value)} rows={5} placeholder={'Olá {{1}}, sua fatura de {{2}} vence em {{3}}.'} className={inputCls} />
          <span className="mt-1 block text-xs text-muted">{corpo.length}/1024 caracteres. Na campanha você liga cada {'{{n}}'} a um dado do cliente.</span>
        </label>

        {!sequencial && <p className="mb-2 text-xs text-danger">As variáveis precisam ser sequenciais: {'{{1}}, {{2}}, {{3}}'}... sem pular número — a Meta recusa.</p>}

        {vars.length > 0 && sequencial && (
          <div className="mb-3 space-y-2 rounded border border-line p-2">
            <span className="block text-xs font-semibold text-muted">Exemplo de cada variável (a Meta exige para revisar)</span>
            {vars.map((n) => (
              <div key={n} className="flex items-center gap-2 text-sm">
                <span className="w-10 shrink-0 font-mono text-xs text-muted">{`{{${n}}}`}</span>
                <input
                  value={exemplos[n - 1] ?? ''}
                  onChange={(e) => setExemplos((p) => { const x = [...p]; x[n - 1] = e.target.value; return x; })}
                  placeholder={n === 1 ? 'João Silva' : n === 2 ? 'R$ 149,90' : '15/07/2026'}
                  className={inputCls}
                />
              </div>
            ))}
            <span className="block text-xs text-muted">São só para o revisor da Meta ver o texto preenchido — não vão para o cliente.</span>
          </div>
        )}

        <label className="mb-3 block text-sm"><span className="mb-1 block text-xs text-muted">Categoria</span>
          <select value={categoria} onChange={(e) => setCategoria(e.target.value as Template['categoria'])} className={inputCls}>
            <option value="UTILITY">Utilidade — cobrança, aviso de fatura (mais barato)</option>
            <option value="MARKETING">Marketing — promoção (tem limite de frequência)</option>
            <option value="AUTHENTICATION">Autenticação — código de verificação</option>
          </select>
        </label>

        {!editando && (
          <div className="mb-3 rounded border border-line p-2">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-semibold text-muted">Botões (opcional)</span>
              {botoes.length < 3 && (
                <div className="flex flex-wrap gap-1">
                  {/*
                   * Os dois botões de cobrança já nascem prontos — só muda a base, que
                   * fica congelada na aprovação da Meta e decide o destino:
                   *   /boleto/{{1}} → 302 para o boleto original do SGP/gateway
                   *   /pay/{{1}}    → página do NX Cobranças com QR, Pix copia-e-cola e boleto
                   * Os dois recebem {{pagina}} no mapeamento da campanha/régua.
                   */}
                  <button type="button" disabled={temBoleto} title={temBoleto ? 'Já adicionado' : 'Abre o boleto original do SGP/gateway, sem página intermediária'} onClick={() => setBotoes((b) => [...b, { tipo: 'URL', texto: 'Ver boleto', urlBase: BASE_BOLETO, dinamica: true, exemplo: 'abc123' }])} className="rounded border border-line px-2 py-0.5 text-[11px] hover:bg-canvas disabled:opacity-40">+ Boleto (abre direto)</button>
                  <button type="button" disabled={temPix} title={temPix ? 'Já adicionado' : 'Abre a página do NX Cobranças com QR Code e botão de copiar o Pix'} onClick={() => setBotoes((b) => [...b, { tipo: 'URL', texto: 'Pagar com Pix', urlBase: BASE_PAGINA, dinamica: true, exemplo: 'abc123' }])} className="rounded border border-line px-2 py-0.5 text-[11px] hover:bg-canvas disabled:opacity-40">+ Pix (página com QR)</button>
                  <button type="button" onClick={() => setBotoes((b) => [...b, { tipo: 'QUICK_REPLY', texto: 'Falar com atendente' }])} className="rounded border border-line px-2 py-0.5 text-[11px] hover:bg-canvas">+ Resposta</button>
                  <button type="button" title="Botão de cupom da Meta: rótulo fixo 'Copiar código da oferta' e só cabe um código curto — o Pix copia-e-cola NÃO cabe e a Meta recusa o envio. Use + Pix." onClick={() => setBotoes((b) => [...b, { tipo: 'COPY_CODE', exemplo: 'PIX12345' }])} className="rounded border border-line px-2 py-0.5 text-[11px] text-muted hover:bg-canvas">+ Cupom</button>
                </div>
              )}
            </div>
            {botoes.length === 0 && <p className="text-[11px] text-muted">Sem botões. Para cobrança, adicione <b>+ Boleto</b> e <b>+ Pix</b> — os dois já vêm apontados para o NX Cobranças e prontos para usar. <b>Link completo de outro site (SGP/banco) vai no CORPO da mensagem</b>, numa variável; em botão de URL ele não funciona.</p>}
            <div className="space-y-2">
              {botoes.map((b, i) => {
                const upd = (patch: Partial<BotaoNovo>) => setBotoes((arr) => arr.map((x, idx) => idx === i ? { ...x, ...patch } : x));
                return (
                  <div key={i} className="rounded bg-canvas p-2">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-xs font-medium text-ink">{b.tipo === 'URL' ? '🔗 Link (URL)' : b.tipo === 'COPY_CODE' ? '📋 Copiar código (Pix)' : '💬 Resposta rápida'}</span>
                      <button type="button" onClick={() => setBotoes((arr) => arr.filter((_, idx) => idx !== i))} className="text-xs text-muted hover:text-danger">remover</button>
                    </div>
                    {b.tipo === 'URL' && (
                      <div className="space-y-1.5">
                        <input value={b.texto ?? ''} onChange={(e) => upd({ texto: e.target.value })} placeholder="Rótulo do botão (ex.: Ver boleto)" maxLength={25} className={`${inputCls} text-sm`} />
                        <input value={b.urlBase ?? ''} onChange={(e) => upd({ urlBase: e.target.value })} placeholder={BASE_BOLETO} className={`${inputCls} font-mono text-xs`} />
                        <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted">
                          Destino:
                          <button type="button" onClick={() => upd({ urlBase: BASE_BOLETO })} className={`rounded border px-1.5 py-0.5 ${b.urlBase === BASE_BOLETO ? 'border-primary bg-primary-tint text-primary' : 'border-line hover:bg-surface'}`}>boleto direto</button>
                          <button type="button" onClick={() => upd({ urlBase: BASE_PAGINA })} className={`rounded border px-1.5 py-0.5 ${b.urlBase === BASE_PAGINA ? 'border-primary bg-primary-tint text-primary' : 'border-line hover:bg-surface'}`}>página com Pix + boleto</button>
                        </div>
                        <label className="flex items-center gap-1.5 text-[11px] text-muted"><input type="checkbox" checked={!!b.dinamica} onChange={(e) => upd({ dinamica: e.target.checked })} /> o link muda por cliente (o NX Cobranças completa o final)</label>
                        {b.dinamica && <input value={b.exemplo ?? ''} onChange={(e) => upd({ exemplo: e.target.value })} placeholder="Exemplo do final (ex.: abc123)" className={`${inputCls} text-xs`} />}
                        <p className="text-[11px] text-muted">Já vem apontado para a <b>página de pagamento do NX Cobranças</b>, que é o destino certo: a base fica fixa no template aprovado e o redirect leva ao boleto que o ERP devolver na hora. Ao usar o template, mapeie este botão para <code className="text-primary">{'{{pagina}}'}</code>.</p>
                        <p className="text-[11px] text-warn">⚠️ Só troque a base se o seu domínio servir o pagamento. <b>Não use o link do SGP/boleto aqui</b>: a Meta congela a base no template, e se ela não bater exatamente com o início do link o cliente recebe um endereço quebrado. Link de outro site vai no <b>corpo</b> da mensagem, numa variável.</p>
                      </div>
                    )}
                    {b.tipo === 'COPY_CODE' && (
                      <div className="space-y-1">
                        <input value={b.exemplo ?? ''} onChange={(e) => upd({ exemplo: e.target.value.replace(/[^A-Za-z0-9]/g, '').slice(0, 15) })} placeholder="Código de exemplo (só p/ revisão)" maxLength={15} className={`${inputCls} text-xs`} />
                        <p className={`text-[11px] ${categoria === 'UTILITY' ? 'text-danger' : 'text-warn'}`}>
                          ⚠️ Este é o botão de <b>cupom</b> da Meta — ela o mostra como &ldquo;copiar código da oferta&rdquo; e
                          <b> reclassifica o template para Marketing</b>, que custa mais e tem limite de frequência.
                          {categoria === 'UTILITY' && <> Como você escolheu <b>Utilidade</b>, remova este botão.</>}
                        </p>
                        <p className="text-[11px] text-warn">⚠️ Também só cabe código curto (até 15 caracteres). Um <b>Pix copia-e-cola</b> completo NÃO cabe aqui — para mandar o Pix inteiro, coloque <b>{'{{pix}}'} no corpo da mensagem</b>.</p>
                      </div>
                    )}
                    {b.tipo === 'QUICK_REPLY' && (
                      <input value={b.texto ?? ''} onChange={(e) => upd({ texto: e.target.value })} placeholder="Texto do botão" maxLength={25} className={`${inputCls} text-sm`} />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {sugestao && (
          <p className="mb-3 text-xs">
            Pelo texto, parece <b className="text-ink">{catInfo[sugestao.categoria]?.label ?? sugestao.categoria}</b>.
            {sugestao.alertaCusto && <span className="ml-1 text-danger">É cobrança mas está como marketing — a Meta limita a entrega e cobra mais. Use Utilidade.</span>}
          </p>
        )}

        {msg && <p className="mb-2 text-sm text-danger">{msg}</p>}
        <div className="flex justify-between gap-2">
          <button onClick={() => setPrevia(true)} className="flex items-center gap-1.5 rounded border border-line px-3 py-2 text-sm hover:bg-canvas"><MessageCircle size={14} /> Pré-visualizar</button>
          <div className="flex gap-2">
            <button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Cancelar</button>
            <button onClick={salvar} disabled={busy} className="rounded bg-primary px-5 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60">
              {busy ? 'Enviando à Meta...' : editando ? 'Salvar e reenviar' : 'Criar e enviar para revisão'}
            </button>
          </div>
        </div>
        <p className="mt-3 flex items-center gap-1 text-xs text-muted">
          <ExternalLink size={11} /> A aprovação é da Meta — o NX Cobranças não controla o prazo nem o resultado.
        </p>
      </div>
      {previa && <MessagePreview canal="WHATSAPP_CLOUD" texto={corpo} botoes={!editando && botoes.length ? botoesParaPreview(botoes) : undefined} onClose={() => setPrevia(false)} />}
    </div>
  );
}
