'use client';

import { useEffect, useState, useCallback } from 'react';
import { Plus, Trash2, ArrowUp, ArrowDown, Save, MessageCircle, Mail, Smartphone, RefreshCw, Sparkles, X, Webhook, MessageSquare } from 'lucide-react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { erroMapeamentoBotoes, varsDoBotao } from '@/lib/botoes-template';
import { PageTitle } from '@/components/ui';
import { PreviewButton } from '@/components/MessagePreview';

type Canal = 'WHATSAPP_CLOUD' | 'WHATSAPP_EVOLUTION' | 'WHATSAPP_UAZAPI' | 'EMAIL' | 'SMS' | 'HTTP_GENERIC' | 'NX_SYSTEMS' | 'WEBHOOK';
type Faixa = 'BOM' | 'ATENCAO' | 'RISCO' | '';

interface Step {
  ordem: number;
  offsetDias: number;
  canal: Canal;
  channelAccountId?: string;
  canaisFallback?: Canal[];
  template: string;
  emailAssunto?: string; // assunto do e-mail deste passo (só no canal EMAIL)
  templateB?: string;
  abTest?: boolean;
  templateName?: string; // nome do template aprovado (canal oficial)
  templateParams?: string[]; // variáveis NX Cobranças que preenchem {{1}}, {{2}}...
  templateBotoes?: BotaoMapeado[]; // mapeamento dos botões dinâmicos (link/pix)
  webhookUrl?: string; // canal WEBHOOK: endpoint que recebe o JSON de `template`
  ativo?: boolean; // passo desligado não dispara (a régua segue com os demais)
}

interface BotaoTpl { tipo: string; texto: string; url?: string; index: number; dinamico: boolean }
interface BotaoMapeado { index: number; subType: 'url' | 'copy_code'; token: string; urlBase?: string }
interface Rule {
  id?: string;
  nome: string;
  faixaRisco?: Faixa;
  apenasNotificar?: boolean;
  janelaInicio?: number;
  janelaFim?: number;
  diasUteisSomente?: boolean;
  maxMsgsDia?: number | null;
  delaySegundos?: number;
  roteamentoPorCusto?: boolean;
  ativo?: boolean;
  steps: Step[];
  campaigns?: { id: string; nome: string; status: string }[];
  inadimplentesCobertos?: number;
  reguaEfetiva?: boolean;
}

interface CobrancaConfig {
  usarFaixaRisco: boolean;
  reguaPadraoId: string | null;
  faixasSemRegua: { faixa: string; label: string; inadimplentes: number }[];
  semReguaAtiva: boolean;
  semRiscoCalculado: number;
}

const canalLabel: Record<Canal, { label: string; icon: typeof MessageCircle }> = {
  WHATSAPP_CLOUD: { label: 'WhatsApp (oficial)', icon: MessageCircle },
  EMAIL: { label: 'E-mail', icon: Mail },
  SMS: { label: 'SMS', icon: Smartphone },
  HTTP_GENERIC: { label: 'API genérica (HTTP)', icon: Webhook },
  NX_SYSTEMS: { label: 'NX Systems', icon: MessageSquare },
  WEBHOOK: { label: 'Webhook (alerta interno)', icon: Webhook },
  // Legados: não é mais possível criar, mas ainda podem existir no banco.
  WHATSAPP_EVOLUTION: { label: 'WhatsApp (Evolution)', icon: MessageCircle },
  WHATSAPP_UAZAPI: { label: 'WhatsApp (uazapi)', icon: MessageCircle },
};

/** WhatsApp só envia por template aprovado; texto livre sobra para SMS e e-mail. */
const CANAIS_WHATSAPP: string[] = ['WHATSAPP_CLOUD', 'NX_SYSTEMS', 'WHATSAPP_EVOLUTION', 'WHATSAPP_UAZAPI'];
const CORPO_WEBHOOK = '{\n  "nome": "{{nomeCompleto}}",\n  "placa": "{{placa}}",\n  "valor": "{{valorNumero}}",\n  "vencimento": "{{vencimento}}",\n  "cobrancaId": "{{idExterno}}",\n  "documento": "{{cpf}}"\n}';
const ehWhatsApp = (canal?: string) => !!canal && CANAIS_WHATSAPP.includes(canal);

const faixaLabel: Record<string, string> = { '': 'Todas as faixas', BOM: 'Bom pagador', ATENCAO: 'Atenção', RISCO: 'Risco' };

// Variáveis do NX Cobranças que podem preencher as posições {{1}}, {{2}}... de um template aprovado.
const RECORRA_VARS: { token: string; label: string }[] = [
  { token: '{{nome}}', label: 'Nome do cliente' },
  { token: '{{valor}}', label: 'Valor da fatura' },
  { token: '{{vencimento}}', label: 'Data de vencimento' },
  { token: '{{pix}}', label: 'Pix copia e cola' },
  { token: '{{link}}', label: 'Link de pagamento (URL do ERP)' },
  // Sufixo assinado da página de pagamento do NX Cobranças. É o que preenche o botão
  // de URL de um template: a base fica fixa na Meta e só o final muda por cliente.
  { token: '{{pagina}}', label: 'Página de pagamento (NX Cobranças) — p/ botão' },
  { token: '{{contrato}}', label: 'Contrato' },
];

/** Maior índice de variável posicional ({{1}}, {{2}}...) presente no corpo do template. */
function maxVarPos(corpo: string): number {
  let n = 0;
  const re = /\{\{\s*(\d+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(corpo))) n = Math.max(n, Number(m[1]));
  return n;
}

/** Troca cada {{k}} do corpo pela variável NX Cobranças mapeada (mantém {{k}} se ainda não mapeada). */
function aplicarMapa(corpo: string, mapa: string[]): string {
  return corpo.replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, n) => mapa[Number(n) - 1] || `{{${n}}}`);
}

/** Traduz o intervalo em ritmo por hora e capacidade da janela — o número sozinho não diz nada. */
function ritmo(rule: Rule): string {
  const seg = rule.delaySegundos ?? 30;
  if (seg <= 0) return 'Sem espaçamento: o lote inteiro sai de uma vez.';
  const horas = Math.max(0, (rule.janelaFim ?? 20) - (rule.janelaInicio ?? 9));
  const porHora = Math.floor(3600 / seg);
  return `A ${seg}s, saem ~${porHora} mensagens/hora — até ~${porHora * horas} na janela de ${horas}h.`;
}

function novaRegua(): Rule {
  return {
    nome: 'Nova régua',
    faixaRisco: '',
    janelaInicio: 9,
    janelaFim: 20,
    diasUteisSomente: false,
    roteamentoPorCusto: false,
    steps: [{ ordem: 1, offsetDias: -3, canal: 'WHATSAPP_CLOUD', template: 'Olá {{nome}}, sua fatura de {{valor}} vence em {{vencimento}}. Pix: {{pix}}' }],
  };
}

// ── Linha do tempo visual da régua (inspirada no fluxo horizontal de cadência) ──
const pad2 = (n: number) => String(n).padStart(2, '0');

function faseInfo(offset: number): { key: string; header: string; cor: string } {
  if (offset < 0) return { key: 'antes', header: 'Antes do vencimento', cor: '#7C3AED' };
  if (offset === 0) return { key: 'dia', header: 'No dia do vencimento', cor: '#2C6BC8' };
  return { key: 'depois', header: 'Depois do vencimento', cor: '#F0A93B' };
}

type TLCol = { key: string; header: string; cor: string; day: string; canais: Canal[] };

const COR_EXTRAJUDICIAL = '#EF4444';

function montarColunas(steps: Step[]): TLCol[] {
  // Agrupa passos que caem no mesmo dia (mostra os canais juntos, como no fluxo real).
  const porDia = new Map<number, Canal[]>();
  for (const s of steps) porDia.set(s.offsetDias, [...(porDia.get(s.offsetDias) || []), s.canal]);

  const nodes: TLCol[] = [...porDia.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([offset, canais]) => ({ ...faseInfo(offset), day: pad2(Math.abs(offset)), canais }));

  // O último toque, quando é "depois do vencimento", vira notificação extrajudicial (vermelho).
  const ultimo = nodes[nodes.length - 1];
  if (ultimo && ultimo.key === 'depois') {
    ultimo.key = 'extrajudicial';
    ultimo.header = 'Notificação extrajudicial';
    ultimo.cor = COR_EXTRAJUDICIAL;
  }

  return [{ key: 'emissao', header: 'Emissão', cor: '#94A3B8', day: '—', canais: [] }, ...nodes];
}

const LEGENDA: { label: string; cor: string }[] = [
  { label: 'Antes do vencimento', cor: '#7C3AED' },
  { label: 'No dia', cor: '#2C6BC8' },
  { label: 'Depois', cor: '#F0A93B' },
  { label: 'Extrajudicial', cor: COR_EXTRAJUDICIAL },
];

function ReguaTimeline({ steps, compact = false }: { steps: Step[]; compact?: boolean }) {
  if (!steps.length) {
    return compact ? null : <p className="text-sm text-muted">Adicione passos para ver a linha do tempo.</p>;
  }

  const cols = montarColunas(steps);

  // Modo compacto: só os pontos coloridos (para caber nos cards da lista).
  if (compact) {
    return (
      <div className="flex items-center gap-1 overflow-x-auto">
        {cols.map((c, i) => (
          <div key={i} className="flex items-center gap-1">
            {i > 0 && <span className="h-[2px] w-2 shrink-0" style={{ background: c.cor }} />}
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: c.cor }} title={`${c.header} ${c.day}`} />
          </div>
        ))}
      </div>
    );
  }

  // Segmentos por fase (cabeçalhos agrupam colunas consecutivas da mesma fase).
  const segs: { header: string; cols: TLCol[] }[] = [];
  for (const c of cols) {
    const last = segs[segs.length - 1];
    if (last && last.header === c.header) last.cols.push(c);
    else segs.push({ header: c.header, cols: [c] });
  }

  return (
    <div>
      <div className="overflow-x-auto pb-1">
        <div className="flex min-w-max">
          {segs.map((seg, si) => (
            <div key={si} className="flex flex-col">
              <div className="mb-3 px-2 text-center text-[11px] font-medium leading-tight text-muted">{seg.header}</div>
              <div className="flex">
                {seg.cols.map((c, ci) => {
                  const globalFirst = si === 0 && ci === 0;
                  const globalLast = si === segs.length - 1 && ci === seg.cols.length - 1;
                  return (
                    <div key={ci} className="flex w-[58px] flex-col items-center">
                      <div className="mb-1.5 text-xs font-semibold tabular text-ink">{c.day}</div>
                      <div className="relative flex h-4 w-full items-center justify-center">
                        {/* linha de conexão */}
                        <div
                          className="absolute top-1/2 h-[3px] -translate-y-1/2"
                          style={{
                            background: c.cor,
                            left: globalFirst ? '50%' : 0,
                            right: globalLast ? '50%' : 0,
                          }}
                        />
                        <span className="relative h-3.5 w-3.5 rounded-full ring-2 ring-white" style={{ background: c.cor }} />
                      </div>
                      <div className="mt-2 flex h-5 items-center justify-center gap-0.5 text-muted">
                        {c.canais.map((canal, k) => {
                          const Ic = canalLabel[canal]?.icon ?? MessageCircle;
                          return <Ic key={k} size={15} />;
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1">
        {LEGENDA.map((l) => (
          <span key={l.label} className="flex items-center gap-1.5 text-[11px] text-muted">
            <span className="h-2.5 w-2.5 rounded-full" style={{ background: l.cor }} /> {l.label}
          </span>
        ))}
      </div>
    </div>
  );
}

export default function ReguasPage() {
  const [rules, setRules] = useState<Rule[]>([]);
  const [sel, setSel] = useState<Rule | null>(null);
  const [msg, setMsg] = useState('');
  const [aiOpen, setAiOpen] = useState(false);
  const [config, setConfig] = useState<CobrancaConfig>({ usarFaixaRisco: true, reguaPadraoId: null, faixasSemRegua: [], semReguaAtiva: false, semRiscoCalculado: 0 });
  const [salvandoConfig, setSalvandoConfig] = useState(false);

  const load = useCallback(async () => {
    const [r, c] = await Promise.all([
      api<Rule[]>('/reguas').catch(() => []),
      api<CobrancaConfig>('/reguas/config').catch(() => null),
    ]);
    setRules(r);
    if (c) setConfig(c);
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function alternarModoFaixa(usar: boolean) {
    if (salvandoConfig || usar === config.usarFaixaRisco) return;
    setSalvandoConfig(true);
    try {
      await api('/reguas/config/faixa', { method: 'POST', body: { usarFaixaRisco: usar } });
      setMsg('✓ Modo da cobrança automática atualizado');
      await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Não foi possível alterar o modo');
    } finally {
      setSalvandoConfig(false);
    }
  }

  async function escolherReguaPadrao(ruleId: string) {
    if (!ruleId || salvandoConfig) return;
    setSalvandoConfig(true);
    try {
      await api('/reguas/config/regua-padrao', { method: 'POST', body: { ruleId } });
      setMsg('✓ Régua principal atualizada');
      await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Não foi possível escolher a régua principal');
    } finally {
      setSalvandoConfig(false);
    }
  }

  async function salvar() {
    if (!sel) return;
    for (const [i, s] of sel.steps.entries()) {
      const erroBotao = erroMapeamentoBotoes(s.templateBotoes);
      if (erroBotao) return setMsg(`Passo ${i + 1}: ${erroBotao}`);
    }
    setMsg('Salvando...');
    // Envia SÓ os campos que o backend aceita. A régua carregada traz extras de
    // leitura (id, campaigns, inadimplentesCobertos, steps[].id/condicoes...) que
    // a validação estrita do servidor recusa — montamos um payload enxuto.
    const payload = {
      nome: sel.nome,
      faixaRisco: sel.faixaRisco || undefined,
      apenasNotificar: sel.apenasNotificar,
      janelaInicio: sel.janelaInicio,
      janelaFim: sel.janelaFim,
      diasUteisSomente: sel.diasUteisSomente,
      maxMsgsDia: sel.maxMsgsDia ?? undefined,
      delaySegundos: sel.delaySegundos ?? 30,
      roteamentoPorCusto: sel.roteamentoPorCusto,
      ativo: sel.ativo,
      steps: sel.steps.map((s, i) => ({
        ordem: i + 1,
        offsetDias: s.offsetDias,
        canal: s.canal,
        channelAccountId: s.channelAccountId || undefined,
        canaisFallback: s.canaisFallback,
        template: s.template,
        emailAssunto: s.emailAssunto || undefined,
        templateB: s.templateB || undefined,
        templateName: s.templateName || undefined,
        templateParams: s.templateParams,
        templateBotoes: s.templateBotoes && s.templateBotoes.length ? s.templateBotoes : undefined,
        webhookUrl: s.canal === 'WEBHOOK' ? s.webhookUrl : undefined,
        ativo: s.ativo !== false,
        abTest: s.abTest,
      })),
    };
    try {
      const saved = sel.id
        ? await api<Rule>(`/reguas/${sel.id}`, { method: 'PUT', body: payload })
        : await api<Rule>('/reguas', { method: 'POST', body: payload });
      setMsg('✓ Régua salva');
      setSel(saved);
      load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Erro');
    }
  }

  async function excluir() {
    if (!sel?.id) return setSel(null);
    await api(`/reguas/${sel.id}`, { method: 'DELETE' }).catch(() => {});
    setSel(null);
    load();
  }

  return (
    <div>
      <PageTitle title="Réguas de cobrança" subtitle="Monte o fluxo: quando e por onde falar com o cliente" />

      {/* Modo da cobrança automática: simples (1 régua p/ todos) x por faixa de risco */}
      <div className="mb-4 rounded-lg border border-line bg-surface p-4 sm:p-5">
        <div className="text-sm font-semibold text-ink">Cobrança automática</div>
        <div className="mb-3 text-xs text-muted">Roda sozinha todo dia e fala com quem tem fatura em aberto (a vencer ou vencida), no dia certo de cada passo da régua.</div>

        {/* Escolha do modo — cartões grandes (não cortam e ficam sempre clicáveis) */}
        <div className="grid gap-2 sm:grid-cols-2">
          <button
            type="button"
            disabled={salvandoConfig}
            onClick={() => alternarModoFaixa(false)}
            className={`rounded-lg border p-3 text-left transition disabled:opacity-50 ${!config.usarFaixaRisco ? 'border-primary bg-primary-tint' : 'border-line hover:bg-canvas'}`}
          >
            <div className="flex items-center gap-2 text-sm font-medium text-ink">
              <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${!config.usarFaixaRisco ? 'border-primary' : 'border-line'}`}>{!config.usarFaixaRisco && <span className="h-2 w-2 rounded-full bg-primary" />}</span>
              Simples — 1 régua para todos
            </div>
            <p className="mt-1 pl-6 text-xs text-muted">Todos os inadimplentes seguem a MESMA régua. Mais fácil de entender. Recomendado.</p>
          </button>
          <button
            type="button"
            disabled={salvandoConfig}
            onClick={() => alternarModoFaixa(true)}
            className={`rounded-lg border p-3 text-left transition disabled:opacity-50 ${config.usarFaixaRisco ? 'border-primary bg-primary-tint' : 'border-line hover:bg-canvas'}`}
          >
            <div className="flex items-center gap-2 text-sm font-medium text-ink">
              <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${config.usarFaixaRisco ? 'border-primary' : 'border-line'}`}>{config.usarFaixaRisco && <span className="h-2 w-2 rounded-full bg-primary" />}</span>
              Por faixa de risco
            </div>
            <p className="mt-1 pl-6 text-xs text-muted">Cada cliente recebe a régua da faixa dele (Bom pagador / Atenção / Risco).</p>
          </button>
        </div>

        {/* Modo simples: seletor da régua que vai para todos (sempre visível aqui) */}
        {!config.usarFaixaRisco && (
          <div className="mt-3 rounded-lg border border-line bg-canvas p-3">
            {rules.some((r) => r.ativo !== false) ? (
              <label className="block max-w-md">
                <span className="mb-1 block text-xs font-semibold text-ink">Qual régua a cobrança automática envia para todos</span>
                <select disabled={salvandoConfig} value={config.reguaPadraoId ?? ''} onChange={(e) => escolherReguaPadrao(e.target.value)} className="w-full rounded border border-line bg-surface px-3 py-2 text-sm disabled:opacity-50">
                  {!config.reguaPadraoId && <option value="">Selecione uma régua...</option>}
                  {rules.filter((r) => r.ativo !== false).map((r) => <option key={r.id} value={r.id}>{r.nome}</option>)}
                </select>
                <span className="mt-1 block text-xs text-muted">Tem mais de uma régua? Troque aqui quando quiser.</span>
              </label>
            ) : (
              <p className="text-xs text-[#854F0B]">Crie e ative uma régua abaixo para a cobrança automática poder usá-la.</p>
            )}
          </div>
        )}

        {config.semReguaAtiva && <p className="mt-3 rounded bg-danger-tint px-3 py-2 text-xs text-danger">⚠️ Nenhuma régua ativa — ninguém está sendo cobrado automaticamente. Crie/ative uma régua.</p>}
        {config.usarFaixaRisco && config.faixasSemRegua.length > 0 && (
          <p className="mt-3 rounded bg-warning-tint px-3 py-2 text-xs text-[#854F0B]">
            ⚠️ Faixa(s) sem régua (esses inadimplentes NÃO são cobrados): {config.faixasSemRegua.map((f) => `${f.label} (${f.inadimplentes})`).join(', ')}. Crie uma régua para cada faixa ou uma régua "Todas as faixas".
          </p>
        )}
        {config.usarFaixaRisco && config.semRiscoCalculado > 0 && <p className="mt-3 rounded bg-warning-tint px-3 py-2 text-xs text-[#854F0B]">⚠️ {config.semRiscoCalculado} inadimplente(s) ainda sem risco calculado. O risco será calculado antes do envio automático.</p>}
        {msg && <p className="mt-3 text-sm text-primary">{msg}</p>}
      </div>

      <CarteirasCard />
      <AlertasEsteiraCard />

      <NichoGallery onClone={load} />
      <AbStats />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[260px_1fr]">
        {/* Lista de réguas */}
        <div>
          <button
            onClick={() => setSel(novaRegua())}
            className="mb-3 flex w-full items-center justify-center gap-2 rounded bg-primary px-3 py-2 text-sm font-medium text-white hover:bg-primary-hover"
          >
            <Plus size={16} /> Nova régua
          </button>
          <button
            onClick={() => setAiOpen(true)}
            className="mb-3 flex w-full items-center justify-center gap-2 rounded border border-primary/40 bg-primary-tint px-3 py-2 text-sm font-medium text-primary hover:bg-primary hover:text-white"
          >
            <Sparkles size={16} /> Criar com IA
          </button>
          <div className="space-y-2">
            {rules.map((r) => (
              <button
                key={r.id}
                onClick={() => setSel(r)}
                className={`w-full rounded-lg border px-3 py-3 text-left text-sm ${
                  sel?.id === r.id ? 'border-primary bg-primary-tint' : 'border-line bg-surface hover:bg-canvas'
                }`}
              >
                <div className="font-medium text-ink">{r.nome}</div>
                <div className="mt-0.5 text-xs text-muted">
                  {config.usarFaixaRisco ? faixaLabel[r.faixaRisco || ''] : 'Cobrança automática'} · {r.steps.length} passos
                </div>
                <div className="mt-1 text-xs">
                  {r.ativo !== false && (r.inadimplentesCobertos ?? 0) > 0
                    ? <span className="font-medium text-primary">{r.inadimplentesCobertos} inadimplente(s) coberto(s) por esta régua</span>
                    : r.ativo === false
                      ? <span className="text-muted/70">Inativa — não cobra ninguém</span>
                      : r.reguaEfetiva === false
                        ? <span className="text-muted/70">Ativa, mas não selecionada pela cobrança automática</span>
                        : <span className="text-muted/70">Nenhum inadimplente coberto por esta régua agora</span>}
                </div>
                <div className="mt-1 text-xs">
                  {r.campaigns && r.campaigns.length > 0
                    ? <span className="text-muted">Usada por <b className="text-ink">{r.campaigns.length}</b> campanha(s): {r.campaigns.map((c) => c.nome).join(', ')}</span>
                    : <span className="text-muted/70">Nenhuma campanha usa esta régua ainda</span>}
                </div>
                <div className="mt-2"><ReguaTimeline steps={r.steps} compact /></div>
              </button>
            ))}
            {rules.length === 0 && <p className="text-sm text-muted">Nenhuma régua ainda.</p>}
          </div>
        </div>

        {/* Editor de fluxo */}
        {sel ? (
          <FlowEditor rule={sel} setRule={setSel} onSave={salvar} onDelete={excluir} msg={msg} usarFaixaRisco={config.usarFaixaRisco} />
        ) : (
          <div className="flex items-center justify-center rounded-lg border border-dashed border-line bg-surface p-12 text-sm text-muted">
            Selecione uma régua ou crie uma nova para montar o fluxo.
          </div>
        )}
      </div>
      {aiOpen && <AiReguaModal onClose={() => setAiOpen(false)} onGerado={(r) => { setAiOpen(false); setSel({ ...novaRegua(), ...r }); }} />}
    </div>
  );
}

function AiReguaModal({ onClose, onGerado }: { onClose: () => void; onGerado: (r: Partial<Rule>) => void }) {
  const [f, setF] = useState({ negocio: '', objetivo: 'recuperar inadimplência', tom: 'amigável', inicioDias: '3', fimDias: '15', toques: '4', desconto: '', acaoFinal: '', empresa: '' });
  const set = (k: string, v: string) => setF((s) => ({ ...s, [k]: v }));
  const [canais, setCanais] = useState<string[]>(['WHATSAPP_CLOUD']);
  const toggleCanal = (v: string) => setCanais((s) => (s.includes(v) ? s.filter((x) => x !== v) : [...s, v]));
  const [busy, setBusy] = useState(false);
  const [erro, setErro] = useState('');
  async function gerar() {
    setBusy(true); setErro('');
    try {
      const r = await api<Partial<Rule>>('/ia/regua', { method: 'POST', body: { ...f, canais, inicioDias: Number(f.inicioDias), fimDias: Number(f.fimDias), toques: Number(f.toques) } });
      onGerado(r);
    } catch (e) { setErro(e instanceof Error ? e.message : 'Erro'); setBusy(false); }
  }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="max-h-[90vh] w-full max-w-lg overflow-auto rounded-lg bg-surface p-6 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center justify-between"><h2 className="flex items-center gap-2 text-lg font-semibold text-ink"><Sparkles size={18} className="text-primary" /> Criar régua com IA</h2><button onClick={onClose} className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button></div>
        <p className="mb-4 text-sm text-muted">Responda algumas perguntas e a IA monta a régua. Você pode editar tudo depois.</p>
        <div className="space-y-3">
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Qual seu tipo de negócio? *</span><input value={f.negocio} onChange={(e) => set('negocio', e.target.value)} placeholder="Ex.: provedor de internet, academia, escola..." className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Objetivo</span><select value={f.objetivo} onChange={(e) => set('objetivo', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary"><option value="recuperar inadimplência">Recuperar quem atrasou</option><option value="apenas avisar/lembrar">Só avisar/lembrar</option></select></label>
            <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Tom</span><select value={f.tom} onChange={(e) => set('tom', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary"><option value="amigável">Amigável</option><option value="neutro">Neutro</option><option value="firme">Firme</option></select></label>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Dias antes</span><input type="number" value={f.inicioDias} onChange={(e) => set('inicioDias', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
            <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Dias depois</span><input type="number" value={f.fimDias} onChange={(e) => set('fimDias', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
            <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Nº de mensagens</span><input type="number" value={f.toques} onChange={(e) => set('toques', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
          </div>
          <p className="-mt-1 text-xs text-muted">Nº de mensagens = quantas vezes falar com o cliente na sequência (mais mensagens = mais insistência).</p>
          <div><span className="mb-1 block text-xs text-muted">Canais que a IA pode usar</span><div className="flex flex-wrap gap-2">{([['WHATSAPP_CLOUD', 'WhatsApp'], ['SMS', 'SMS'], ['EMAIL', 'E-mail']] as [string, string][]).map(([v, l]) => (<button key={v} type="button" onClick={() => toggleCanal(v)} className={`rounded border px-4 py-1.5 text-sm ${canais.includes(v) ? 'border-primary bg-primary-tint text-primary' : 'border-line hover:bg-canvas'}`}>{l}</button>))}</div></div>
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Oferece desconto/acordo? (opcional)</span><input value={f.desconto} onChange={(e) => set('desconto', e.target.value)} placeholder="Ex.: 10% de desconto após 10 dias" className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Ação final (opcional)</span><input value={f.acaoFinal} onChange={(e) => set('acaoFinal', e.target.value)} placeholder="Ex.: aviso de bloqueio/suspensão" className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
          <label className="block text-sm"><span className="mb-1 block text-xs text-muted">Nome da empresa (assinatura)</span><input value={f.empresa} onChange={(e) => set('empresa', e.target.value)} className="w-full rounded border border-line px-3 py-2 outline-none focus:border-primary" /></label>
        </div>
        {erro && <p className="mt-3 text-sm text-danger">{erro}</p>}
        <div className="mt-5 flex justify-end gap-2"><button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Cancelar</button><button onClick={gerar} disabled={busy || !f.negocio.trim()} className="flex items-center gap-2 rounded bg-primary px-5 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60">{busy ? 'Gerando...' : <><Sparkles size={15} /> Gerar régua</>}</button></div>
      </div>
    </div>
  );
}

function FlowEditor({
  rule,
  setRule,
  onSave,
  onDelete,
  msg,
  usarFaixaRisco,
}: {
  rule: Rule;
  setRule: (r: Rule) => void;
  onSave: () => void;
  onDelete: () => void;
  msg: string;
  usarFaixaRisco: boolean;
}) {
  const [diarioAte, setDiarioAte] = useState(30);
  const [selSteps, setSelSteps] = useState<Set<number>>(new Set());
  const [webhookLiberado, setWebhookLiberado] = useState(false);
  useEffect(() => { api<{ webhookStep?: boolean }>('/reguas/recursos').then((r) => setWebhookLiberado(!!r.webhookStep)).catch(() => setWebhookLiberado(false)); }, []);
  function update(patch: Partial<Rule>) {
    setRule({ ...rule, ...patch });
  }
  function updateStep(i: number, patch: Partial<Step>) {
    const steps = rule.steps.map((s, idx) => (idx === i ? { ...s, ...patch } : s));
    update({ steps });
  }
  // Seleção múltipla de passos (por índice). Zera em qualquer mudança estrutural,
  // porque add/mover/remover desloca os índices.
  function toggleSel(i: number) {
    setSelSteps((s) => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; });
  }
  function toggleTodos() {
    setSelSteps((s) => (s.size === rule.steps.length ? new Set() : new Set(rule.steps.map((_, i) => i))));
  }
  function excluirSelecionados() {
    update({ steps: rule.steps.filter((_, i) => !selSteps.has(i)).map((s, i) => ({ ...s, ordem: i + 1 })) });
    setSelSteps(new Set());
  }
  // Canais conectados (chips do "Enviar por"). Fora a conexão-base do NX (URL+token).
  const [canaisTenant, setCanaisTenant] = useState<CanalConectado[]>([]);
  useEffect(() => { api<CanalConectado[]>('/canais').then(setCanaisTenant).catch(() => setCanaisTenant([])); }, []);
  const conectadosFlow = canaisTenant.filter((c) => c.status !== 'DESCONECTADO' && !(c.canal === 'NX_SYSTEMS' && c.origem !== 'nx'));

  // Um "momento" = os passos NÃO-webhook com o mesmo dia: cada um é um canal que sai junto.
  // Webhook (alerta interno) continua sendo um passo avulso.
  const grupos: number[][] = [];
  {
    const porChave = new Map<string, number>();
    rule.steps.forEach((st, i) => {
      const k = st.canal === 'WEBHOOK' ? `w${i}` : `o${st.offsetDias}`;
      const g = porChave.get(k);
      if (g === undefined) { porChave.set(k, grupos.length); grupos.push([i]); } else grupos[g].push(i);
    });
  }
  const renumerar = (steps: Step[]) => steps.map((st, i) => ({ ...st, ordem: i + 1 }));
  function addStep() {
    const c = conectadosFlow[0];
    update({ steps: [...rule.steps, { ordem: rule.steps.length + 1, offsetDias: 0, canal: (c?.canal as Canal) ?? 'WHATSAPP_CLOUD', channelAccountId: c?.id, template: '' }] });
    setSelSteps(new Set());
  }
  function addWebhook() {
    update({ steps: [...rule.steps, { ordem: rule.steps.length + 1, offsetDias: 0, canal: 'WEBHOOK', template: CORPO_WEBHOOK, webhookUrl: '' }] });
    setSelSteps(new Set());
  }
  function setOffsetGrupo(idx: number[], offsetDias: number) {
    update({ steps: rule.steps.map((st, i) => (idx.includes(i) ? { ...st, offsetDias } : st)) });
  }
  function setAtivoGrupo(idx: number[], ativo: boolean) {
    update({ steps: rule.steps.map((st, i) => (idx.includes(i) ? { ...st, ativo } : st)) });
  }
  /** Liga/desliga um canal no momento: adiciona o passo, troca a conta do mesmo tipo ou tira. */
  function toggleCanalGrupo(idx: number[], c: CanalConectado) {
    const membros = idx.map((i) => rule.steps[i]);
    const doMesmoCanal = idx.find((i) => rule.steps[i].canal === c.canal);
    if (doMesmoCanal !== undefined) {
      const st = rule.steps[doMesmoCanal];
      const contaAtual = st.channelAccountId ?? conectadosFlow.find((x) => x.canal === st.canal)?.id;
      if (contaAtual === c.id) { // já está ligado: tira (sempre sobra ao menos um canal)
        if (idx.length <= 1) return;
        update({ steps: renumerar(rule.steps.filter((_, i) => i !== doMesmoCanal)) });
      } else { // outra conta do mesmo tipo (ex.: outra linha do NX): troca a conta
        updateStep(doMesmoCanal, { channelAccountId: c.id });
      }
      setSelSteps(new Set());
      return;
    }
    const texto = !ehWhatsApp(c.canal) ? membros.find((m) => !ehWhatsApp(m.canal))?.template ?? '' : '';
    const assunto = c.canal === 'EMAIL' ? membros.find((m) => m.emailAssunto)?.emailAssunto : undefined;
    const novo: Step = { ordem: 0, offsetDias: membros[0].offsetDias, canal: c.canal as Canal, channelAccountId: c.id, template: texto, emailAssunto: assunto };
    const steps = [...rule.steps];
    steps.splice(Math.max(...idx) + 1, 0, novo);
    update({ steps: renumerar(steps) });
    setSelSteps(new Set());
  }
  function removeGrupo(idx: number[]) {
    update({ steps: renumerar(rule.steps.filter((_, i) => !idx.includes(i))) });
    setSelSteps(new Set());
  }
  function moveGrupo(gi: number, dir: -1 | 1) {
    const gj = gi + dir;
    if (gj < 0 || gj >= grupos.length) return;
    const ordem = [...grupos];
    [ordem[gi], ordem[gj]] = [ordem[gj], ordem[gi]];
    update({ steps: renumerar(ordem.flat().map((i) => rule.steps[i])) });
    setSelSteps(new Set());
  }
  // Passo(s) "depois do vencimento" (a mensagem de ATRASO). O atalho de repetição
  // copia essa mensagem — não a de "vence hoje" —, então só existe depois de você
  // criar o primeiro passo de atraso.
  const ultimoAtraso = [...rule.steps].reverse().find((s) => s.offsetDias > 0);
  // Cria um passo por dia (do dia 1 ao dia N depois do vencimento), repetindo a
  // mensagem de atraso — é como o motor faz "manda todos os dias" (um passo/dia).
  function addDiario() {
    if (!ultimoAtraso) return;
    const ate = Math.max(1, Math.min(120, Math.floor(diarioAte) || 30));
    const b = ultimoAtraso;
    const modelo = { canal: b.canal, channelAccountId: b.channelAccountId, canaisFallback: b.canaisFallback, template: b.template, emailAssunto: b.emailAssunto, templateName: b.templateName, templateParams: b.templateParams, templateBotoes: b.templateBotoes };
    const existentes = new Set(rule.steps.map((s) => s.offsetDias));
    const novos: Step[] = [];
    for (let d = 1; d <= ate; d++) {
      if (existentes.has(d)) continue;
      novos.push({ ordem: 0, offsetDias: d, ...modelo } as Step);
    }
    update({ steps: [...rule.steps, ...novos].sort((a, b) => a.offsetDias - b.offsetDias).map((s, i) => ({ ...s, ordem: i + 1 })) });
    setSelSteps(new Set());
  }
  function removeStep(i: number) {
    update({ steps: rule.steps.filter((_, idx) => idx !== i) });
    setSelSteps(new Set());
  }
  function move(i: number, dir: -1 | 1) {
    const j = i + dir;
    if (j < 0 || j >= rule.steps.length) return;
    const steps = [...rule.steps];
    [steps[i], steps[j]] = [steps[j], steps[i]];
    update({ steps });
    setSelSteps(new Set());
  }

  return (
    <div className="min-w-0 max-w-full rounded-lg border border-line bg-surface p-5">
      <div className={`mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-4 py-3 text-sm ${rule.ativo === false ? 'border-warning/40 bg-warning-tint text-[#854F0B]' : 'border-line bg-canvas text-muted'}`}>
        <label className="flex cursor-pointer items-center gap-2 font-medium text-ink">
          <input type="checkbox" checked={rule.ativo !== false} onChange={(e) => update({ ativo: e.target.checked })} className="h-4 w-4 accent-primary" /> Régua ativa
        </label>
        <span className="text-xs">
          {rule.ativo === false
            ? 'Desligada: nenhum passo desta régua dispara (nem para clientes, nem webhook). Clique em Salvar para valer.'
            : 'Ligada: os passos ativos disparam conforme os dias de cada um.'}
        </span>
      </div>

      {/* Cabeçalho da régua */}
      <div className="mb-5 grid grid-cols-1 gap-3 md:grid-cols-3">
        <label className="block md:col-span-1">
          <span className="mb-1 block text-xs text-muted">Nome da régua</span>
          <input value={rule.nome} onChange={(e) => update({ nome: e.target.value })} className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary" />
        </label>
        {usarFaixaRisco ? (
          <label className="block">
            <span className="mb-1 block text-xs text-muted">Aplicar à faixa de risco</span>
            <select value={rule.faixaRisco || ''} onChange={(e) => update({ faixaRisco: e.target.value as Faixa })} className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
              <option value="">Todas as faixas</option>
              <option value="BOM">Bom pagador</option>
              <option value="ATENCAO">Atenção</option>
              <option value="RISCO">Risco</option>
            </select>
          </label>
        ) : (
          <div className="flex items-end text-xs text-muted">Modo simples: a faixa não é usada. Escolha acima qual régua será a principal.</div>
        )}
      </div>

      {/* Janela de envio e anti-spam */}
      <div className="mb-5 flex flex-wrap items-end gap-3 rounded-lg bg-canvas p-3">
        <label className="text-sm"><span className="mb-1 block text-xs text-muted">Enviar das</span>
          <input type="number" min={0} max={23} value={rule.janelaInicio ?? 9} onChange={(e) => update({ janelaInicio: Number(e.target.value) })} className="w-20 rounded border border-line px-2 py-1.5 text-sm outline-none focus:border-primary" />
        </label>
        <label className="text-sm"><span className="mb-1 block text-xs text-muted">até (h)</span>
          <input type="number" min={0} max={23} value={rule.janelaFim ?? 20} onChange={(e) => update({ janelaFim: Number(e.target.value) })} className="w-20 rounded border border-line px-2 py-1.5 text-sm outline-none focus:border-primary" />
        </label>
        <label className="text-sm"><span className="mb-1 block text-xs text-muted">Máx. msgs/dia</span>
          <input type="number" min={0} value={rule.maxMsgsDia ?? ''} placeholder="sem limite" onChange={(e) => update({ maxMsgsDia: e.target.value ? Number(e.target.value) : null })} className="w-28 rounded border border-line px-2 py-1.5 text-sm outline-none focus:border-primary" />
        </label>
        <label className="text-sm"><span className="mb-1 block text-xs text-muted">Intervalo entre msgs (s)</span>
          <input type="number" min={0} max={600} value={rule.delaySegundos ?? 30} onChange={(e) => update({ delaySegundos: Number(e.target.value) })} className="w-28 rounded border border-line px-2 py-1.5 text-sm outline-none focus:border-primary" />
        </label>
        <label className="flex items-center gap-2 pb-1.5 text-sm text-muted">
          <input type="checkbox" checked={!!rule.diasUteisSomente} onChange={(e) => update({ diasUteisSomente: e.target.checked })} /> Só dias úteis
        </label>
        <p className="w-full text-xs text-muted">
          O intervalo espaça o lote do dia para não sair em rajada — o que derruba a qualidade do número no
          WhatsApp oficial. {ritmo(rule)} Se o lote não couber na janela de horário, o restante continua no
          próximo dia útil. <b>0</b> desliga o espaçamento.
        </p>
      </div>

      {/* Pré-visualização da linha do tempo */}
      <div className="mb-5 rounded-lg border border-line bg-canvas p-4">
        <div className="mb-3 flex items-center gap-2 text-sm font-medium text-ink">
          Linha do tempo da régua
          <span className="rounded-full bg-primary-tint px-2 py-0.5 text-[11px] font-normal text-primary">{rule.steps.length} passo(s)</span>
        </div>
        <ReguaTimeline steps={rule.steps} />
      </div>

      {/* Ações em massa nos passos */}
      {rule.steps.length > 1 && (
        <div className="mb-2 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-muted">
            <input type="checkbox" checked={selSteps.size === rule.steps.length && rule.steps.length > 0} onChange={toggleTodos} className="h-4 w-4 cursor-pointer accent-primary" /> Selecionar todos
          </label>
          {selSteps.size > 0 && (
            <div className="flex items-center gap-2 rounded-lg border border-danger/30 bg-danger-tint px-3 py-1.5 text-sm">
              <span className="font-medium text-danger">{selSteps.size} passo(s) selecionado(s)</span>
              <button onClick={excluirSelecionados} className="rounded bg-danger px-3 py-1 text-xs font-medium text-white hover:opacity-90">Excluir selecionados</button>
              <button onClick={() => setSelSteps(new Set())} className="text-xs text-muted hover:text-ink">Limpar</button>
            </div>
          )}
        </div>
      )}

      {/* Timeline de passos */}
      <div className="space-y-3">
        {grupos.map((idx, gi) => {
          const primeiro = rule.steps[idx[0]];
          if (primeiro.canal === 'WEBHOOK') {
            const i = idx[0];
            return (
              <StepCard
                key={`g${i}`}
                index={gi}
                step={primeiro}
                selecionado={selSteps.has(i)}
                onToggleSelect={() => toggleSel(i)}
                onChange={(p) => updateStep(i, p)}
                onRemove={() => removeStep(i)}
                onMove={(d) => moveGrupo(gi, d)}
                isFirst={gi === 0}
                isLast={gi === grupos.length - 1}
                webhookLiberado={webhookLiberado}
              />
            );
          }
          return (
            <MomentoCard
              key={`g${idx[0]}`}
              numero={gi + 1}
              idx={idx}
              steps={rule.steps}
              conectados={conectadosFlow}
              selecionado={idx.every((i) => selSteps.has(i))}
              onToggleSelect={() => setSelSteps((s) => { const n = new Set(s); const todos = idx.every((i) => n.has(i)); idx.forEach((i) => (todos ? n.delete(i) : n.add(i))); return n; })}
              onOffset={(o) => setOffsetGrupo(idx, o)}
              onAtivo={(a) => setAtivoGrupo(idx, a)}
              onToggleCanal={(c) => toggleCanalGrupo(idx, c)}
              onChangeStep={(i, p) => updateStep(i, p)}
              onRemoveCanal={(i) => (idx.length > 1 ? update({ steps: renumerar(rule.steps.filter((_, k) => k !== i)) }) : removeGrupo(idx))}
              onRemove={() => removeGrupo(idx)}
              onMove={(d) => moveGrupo(gi, d)}
              isFirst={gi === 0}
              isLast={gi === grupos.length - 1}
              webhookLiberado={webhookLiberado}
            />
          );
        })}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button onClick={addStep} className="flex items-center gap-2 rounded border border-dashed border-line px-3 py-2 text-sm text-primary hover:bg-canvas">
          <Plus size={16} /> Adicionar passo
        </button>
        {webhookLiberado && (
          <button onClick={addWebhook} className="flex items-center gap-2 rounded border border-dashed border-line px-3 py-2 text-sm text-muted hover:bg-canvas">
            <Webhook size={16} /> Adicionar alerta (webhook)
          </button>
        )}
        {ultimoAtraso ? (
          <div className="flex flex-wrap items-center gap-2 rounded border border-dashed border-line px-3 py-2 text-sm text-muted">
            <RefreshCw size={14} className="text-primary" /> repetir a mensagem de <b className="text-ink">atraso</b> todo dia, do dia 1 até o dia
            <input type="number" min={1} max={120} value={diarioAte} onChange={(e) => setDiarioAte(Number(e.target.value))} className="w-16 rounded border border-line px-2 py-1 text-sm outline-none focus:border-primary" />
            depois do vencimento
            <button onClick={addDiario} className="rounded bg-primary px-3 py-1 text-xs font-medium text-white hover:bg-primary-hover">Adicionar dias</button>
          </div>
        ) : (
          <div className="flex items-center gap-2 rounded border border-dashed border-line px-3 py-2 text-xs text-muted">
            <RefreshCw size={14} /> Para repetir todo dia, primeiro adicione um passo <b className="text-ink">&quot;Depois do vencimento&quot;</b> com a mensagem de atraso — o atalho copia essa mensagem.
          </div>
        )}
      </div>

      <div className="mt-5 flex items-center gap-3 border-t border-line pt-4">
        <button onClick={onSave} className="flex items-center gap-2 rounded bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover">
          <Save size={16} /> Salvar régua
        </button>
        <button onClick={onDelete} className="flex items-center gap-2 rounded border border-line px-4 py-2 text-sm text-danger hover:bg-danger-tint">
          <Trash2 size={16} /> Excluir
        </button>
        {msg && <span className="text-sm text-primary">{msg}</span>}
      </div>

      <p className="mt-3 text-xs text-muted">
        Variáveis: <code className="text-primary">{'{{nome}} {{valor}} {{vencimento}} {{pix}} {{link}} {{contrato}}'}</code>
      </p>
      <p className="mt-1 text-xs text-muted">
        No texto livre, <code className="text-primary">https://appapi.recorrai.com.br/pay/{'{{pagina}}'}</code> manda a página
        de pagamento do NX Cobranças (Pix + boleto) — link curto e estável, no lugar da URL longa do ERP.
      </p>
    </div>
  );
}

function AiMensagemBtn({ texto, onResult }: { texto: string; onResult: (t: string) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const opts: [string, string][] = [
    ['Melhorar', 'melhore a mensagem mantendo o sentido'],
    ['Mais amigável', 'deixe mais amigável e acolhedora'],
    ['Mais firme', 'deixe mais firme e direta, sem ser rude'],
    ['Encurtar', 'encurte ao máximo mantendo o essencial'],
  ];
  async function run(instrucao: string) {
    setOpen(false); setBusy(true);
    try { const r = await api<{ texto: string }>('/ia/mensagem', { method: 'POST', body: { texto, instrucao } }); if (r.texto) onResult(r.texto); } catch { /* ignora */ }
    setBusy(false);
  }
  return (
    <span className="relative ml-auto inline-block font-normal">
      <button type="button" onClick={() => setOpen((v) => !v)} disabled={busy} className="flex items-center gap-1 rounded bg-primary-tint px-2 py-0.5 text-xs font-medium text-primary hover:bg-primary hover:text-white disabled:opacity-60"><Sparkles size={12} /> {busy ? '...' : 'IA'}</button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-20 mt-1 w-40 overflow-hidden rounded-lg border border-line bg-surface shadow-lg">
            {opts.map(([l, ins]) => <button key={l} type="button" onClick={() => run(ins)} className="block w-full px-3 py-2 text-left text-xs hover:bg-canvas">{l}</button>)}
          </div>
        </>
      )}
    </span>
  );
}

interface CanalConectado { id: string; canal: string; apelido: string; status: string; oficial?: boolean; origem?: string }

/**
 * Um passo da régua com VÁRIOS canais: o mesmo dia, enviado ao mesmo tempo por SMS, e-mail,
 * WhatsApp... Cada canal escolhido ganha abaixo o seu próprio editor (texto livre ou template
 * aprovado). Por baixo, cada canal continua sendo um passo da régua com o mesmo dia.
 */
function MomentoCard({
  numero, idx, steps, conectados, selecionado, onToggleSelect, onOffset, onAtivo, onToggleCanal, onChangeStep, onRemoveCanal, onRemove, onMove, isFirst, isLast, webhookLiberado,
}: {
  numero: number; idx: number[]; steps: Step[]; conectados: CanalConectado[];
  selecionado: boolean; onToggleSelect: () => void;
  onOffset: (n: number) => void; onAtivo: (a: boolean) => void;
  onToggleCanal: (c: CanalConectado) => void;
  onChangeStep: (i: number, p: Partial<Step>) => void;
  onRemoveCanal: (i: number) => void;
  onRemove: () => void; onMove: (d: -1 | 1) => void;
  isFirst: boolean; isLast: boolean; webhookLiberado: boolean;
}) {
  const membros = idx.map((i) => steps[i]);
  const offset = membros[0].offsetDias;
  const [mode, setMode] = useState<'antes' | 'dia' | 'depois'>(offset < 0 ? 'antes' : offset > 0 ? 'depois' : 'dia');
  const [dias, setDias] = useState<string>(String(Math.abs(offset)));
  // O dia só vale ao sair do campo / escolher a direção: digitar no meio não funde este passo com outro.
  function aplicar(m: 'antes' | 'dia' | 'depois', d: string) {
    const n = Math.max(0, Number(d) || 0);
    onOffset(m === 'antes' ? -n : m === 'depois' ? n : 0);
  }
  const ativo = membros.every((m) => m.ativo !== false);
  const ligado = (c: CanalConectado) => membros.some((m) => m.canal === c.canal && (m.channelAccountId ?? conectados.find((x) => x.canal === m.canal)?.id) === c.id);

  return (
    <div className={`relative min-w-0 rounded-lg border bg-canvas p-4 ${selecionado ? 'border-danger ring-1 ring-danger/40' : 'border-line'}`}>
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <input type="checkbox" checked={selecionado} onChange={onToggleSelect} title="Selecionar este passo" className="h-4 w-4 cursor-pointer accent-primary" />
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary text-xs font-medium text-white">{numero}</span>
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted" title="Desligado, este passo não dispara em nenhum canal">
            <input type="checkbox" checked={ativo} onChange={(e) => onAtivo(e.target.checked)} className="h-3.5 w-3.5 accent-primary" /> Ativo
          </label>
          {!ativo && <span className="rounded-full bg-warning-tint px-2 py-0.5 text-[10px] font-medium text-[#854F0B]">desligado</span>}
        </div>
        <div className="flex gap-1">
          <button onClick={() => onMove(-1)} disabled={isFirst} className="rounded p-1 text-muted hover:bg-surface disabled:opacity-30"><ArrowUp size={15} /></button>
          <button onClick={() => onMove(1)} disabled={isLast} className="rounded p-1 text-muted hover:bg-surface disabled:opacity-30"><ArrowDown size={15} /></button>
          <button onClick={onRemove} title="Excluir o passo com todos os canais" className="rounded p-1 text-danger hover:bg-danger-tint"><Trash2 size={15} /></button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <label className="block">
          <span className="mb-1 block text-xs text-muted">Quando</span>
          <select value={mode} onChange={(e) => { const m = e.target.value as 'antes' | 'dia' | 'depois'; setMode(m); if (m === 'dia') setDias('0'); aplicar(m, m === 'dia' ? '0' : dias); }} className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
            <option value="antes">Antes do vencimento</option>
            <option value="dia">No dia do vencimento</option>
            <option value="depois">Depois do vencimento</option>
          </select>
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-muted">Dias</span>
          <input
            type="number" min={0} max={90}
            value={mode === 'dia' ? '0' : dias} disabled={mode === 'dia'}
            onChange={(e) => setDias(e.target.value)}
            onBlur={() => aplicar(mode, dias)}
            onKeyDown={(e) => { if (e.key === 'Enter') aplicar(mode, dias); }}
            className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary disabled:bg-line/40"
          />
        </label>
        <div className="block">
          <span className="mb-1 block text-xs text-muted">Enviar por (marque um ou mais)</span>
          <div className="flex flex-wrap gap-1.5">
            {conectados.length === 0 && <span className="text-xs text-muted">Nenhum canal conectado. <Link href="/canais" className="text-primary underline">Conectar um canal</Link></span>}
            {conectados.map((c) => {
              const on = ligado(c);
              const Ic = canalLabel[c.canal as Canal]?.icon ?? MessageCircle;
              return (
                <button
                  key={c.id} type="button" onClick={() => onToggleCanal(c)} aria-pressed={on}
                  title={on ? 'Clique para tirar este canal' : 'Clique para enviar também por este canal'}
                  className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition ${on ? 'border-primary bg-primary text-white' : 'border-line bg-surface text-muted hover:border-primary/40 hover:text-primary'}`}
                ><Ic size={13} /> {c.apelido} · {canalLabel[c.canal as Canal]?.label || c.canal}</button>
              );
            })}
          </div>
        </div>
      </div>

      <p className="mb-2 mt-3 text-xs text-muted">{membros.length > 1 ? `Sai ao mesmo tempo por ${membros.length} canais. Edite a mensagem de cada um:` : 'Mensagem deste canal (marque outro canal acima para enviar também por ele):'}</p>
      <div className="space-y-3">
        {idx.map((i, k) => (
          <StepCard
            key={i} compacto index={i} step={steps[i]}
            selecionado={false} onToggleSelect={() => {}}
            onChange={(p) => onChangeStep(i, p)}
            onRemove={() => onRemoveCanal(i)}
            onMove={() => {}} isFirst isLast
            webhookLiberado={webhookLiberado}
          />
        ))}
      </div>
    </div>
  );
}

function StepCard({
  index,
  step,
  selecionado,
  onToggleSelect,
  onChange,
  onRemove,
  onMove,
  isFirst,
  isLast,
  webhookLiberado,
  compacto = false,
}: {
  compacto?: boolean;
  index: number;
  step: Step;
  selecionado: boolean;
  onToggleSelect: () => void;
  onChange: (p: Partial<Step>) => void;
  onRemove: () => void;
  onMove: (d: -1 | 1) => void;
  isFirst: boolean;
  isLast: boolean;
  webhookLiberado: boolean;
}) {
  // modo do offset (antes / no dia / depois) e dias como estado local independente,
  // para digitar 0 não trocar automaticamente a direção.
  const [mode, setMode] = useState<'antes' | 'dia' | 'depois'>(
    step.offsetDias < 0 ? 'antes' : step.offsetDias > 0 ? 'depois' : 'dia',
  );
  const [dias, setDias] = useState<string>(String(Math.abs(step.offsetDias)));

  function aplicar(m: 'antes' | 'dia' | 'depois', d: string) {
    const n = Math.max(0, Number(d) || 0);
    onChange({ offsetDias: m === 'antes' ? -n : m === 'depois' ? n : 0 });
  }
  function onModeChange(m: 'antes' | 'dia' | 'depois') {
    setMode(m);
    if (m === 'dia') setDias('0');
    aplicar(m, m === 'dia' ? '0' : dias);
  }
  function onDiasChange(v: string) {
    setDias(v);
    aplicar(mode, v);
  }

  // Conexões (canais) conectadas do tenant
  const [canais, setCanais] = useState<{ id: string; canal: string; apelido: string; status: string; oficial?: boolean; origem?: string }[]>([]);
  useEffect(() => { api<{ id: string; canal: string; apelido: string; status: string; oficial?: boolean; origem?: string }[]>('/canais').then(setCanais).catch(() => setCanais([])); }, []);
  // Exclui a conexão-base do NX (URL+token) — não é canal de envio; usa-se os canais importados.
  const conectados = canais.filter((c) => c.status !== 'DESCONECTADO' && !(c.canal === 'NX_SYSTEMS' && c.origem !== 'nx'));
  const ehWebhook = step.canal === 'WEBHOOK';
  const [testeInv, setTesteInv] = useState('');
  const [testando, setTestando] = useState(false);
  const [testeMsg, setTesteMsg] = useState<{ ok: boolean; texto: string } | null>(null);
  async function testarWebhook() {
    const real = testeInv.trim();
    if (!window.confirm(`Enviar AGORA um teste para ${step.webhookUrl}?\n\nO sistema de destino recebe o aviso de verdade (${real ? 'com os dados da cobrança informada' : 'com dados de exemplo'}).`)) return;
    setTestando(true); setTesteMsg(null);
    try {
      const r = await api<{ ok: boolean; status?: number; erro?: string; corpo: unknown }>('/reguas/webhook/teste', { method: 'POST', body: { webhookUrl: step.webhookUrl, template: step.template, invoiceId: real || undefined } });
      setTesteMsg({ ok: r.ok, texto: r.ok ? `✓ Enviado (HTTP ${r.status}). Corpo: ${JSON.stringify(r.corpo)}` : `Falhou: ${r.erro}` });
    } catch (e) { setTesteMsg({ ok: false, texto: e instanceof Error ? e.message : 'Erro ao testar' }); }
    finally { setTestando(false); }
  }
  const canalSelId = ehWebhook ? 'WEBHOOK' : step.channelAccountId || conectados.find((c) => c.canal === step.canal)?.id || '';
  const conn = conectados.find((c) => c.id === canalSelId);

  // Templates aprovados (API oficial do WhatsApp)
  const [templates, setTemplates] = useState<{ id: string; nome: string; corpo: string; status: string; botoes?: BotaoTpl[] }[]>([]);
  async function sincronizarTemplates() {
    setTemplates(await api<{ id: string; nome: string; corpo: string; status: string; botoes?: BotaoTpl[] }[]>('/config/templates').catch(() => []));
  }

  // Modelos de e-mail salvos — atalho para preencher assunto + corpo do passo.
  const [modelosEmail, setModelosEmail] = useState<{ id: string; nome: string; assunto: string; corpo: string }[]>([]);
  useEffect(() => {
    if (step.canal !== 'EMAIL') return;
    api<{ id: string; nome: string; assunto: string; corpo: string }[]>('/modelos-email').then(setModelosEmail).catch(() => setModelosEmail([]));
  }, [step.canal]);
  // WhatsApp → só template (texto livre não é entregue). SMS/e-mail → só texto livre.
  const canalOficial = ehWhatsApp(step.canal);
  useEffect(() => { if (canalOficial) sincronizarTemplates(); }, [canalOficial]);

  // Template selecionado + mapa de variáveis (fonte única = o próprio passo).
  const temTemplate = !!step.templateName;
  const corpoTpl = step.template; // guarda o corpo aprovado com {{1}}, {{2}}...
  const nVars = temTemplate ? maxVarPos(corpoTpl) : 0;
  const params = step.templateParams ?? [];
  const previewTexto = temTemplate ? aplicarMapa(corpoTpl, params) : step.template;

  // Botões do template selecionado que precisam de valor por cliente (link/pix).
  const tplSel = templates.find((x) => x.nome === step.templateName);
  const botoesDin: BotaoTpl[] = (tplSel?.botoes ?? []).filter((b) => b.dinamico);
  const mapaBotoes = step.templateBotoes ?? [];
  const tokenDoBotao = (idx: number) => mapaBotoes.find((m) => m.index === idx)?.token ?? '';
  const labelBotao = (b: BotaoTpl) => b.tipo === 'COPY_CODE' ? 'copiar código' : 'link';

  function selecionarTemplate(id: string) {
    const t = templates.find((x) => x.id === id);
    if (!t) return;
    const n = maxVarPos(t.corpo);
    const inicial = Array.from({ length: n }, (_, i) => (i === 0 ? '{{nome}}' : ''));
    // Prepara o mapeamento dos botões dinâmicos (token vazio = ainda não escolhido).
    const botoes: BotaoMapeado[] = (t.botoes ?? []).filter((b) => b.dinamico).map((b) => ({
      index: b.index,
      subType: b.tipo === 'COPY_CODE' ? 'copy_code' : 'url',
      // Palpite útil, editável. Para URL é {{pagina}} e não {{link}}: o botão manda
      // só o sufixo da base fixa do template, e a URL do ERP não casa com ela.
      // Copiar código não ganha palpite: o Pix não cabe nele e não há bom padrão.
      token: b.tipo === 'COPY_CODE' ? '' : '{{pagina}}',
      ...(b.url ? { urlBase: b.url.replace(/\{\{\s*\d+\s*\}\}.*$/, '') } : {}),
    }));
    onChange({ templateName: t.nome, template: t.corpo, templateParams: inicial, templateBotoes: botoes });
  }
  function setPos(i: number, token: string) {
    const novo = Array.from({ length: nVars }, (_, idx) => (idx === i ? token : params[idx] || ''));
    onChange({ templateParams: novo });
  }
  function setBotao(idx: number, token: string) {
    const novo = mapaBotoes.map((m) => (m.index === idx ? { ...m, token } : m));
    onChange({ templateBotoes: novo });
  }
  function limparTemplate() { onChange({ templateName: undefined, templateParams: [], templateBotoes: [] }); }

  const Icon = canalLabel[step.canal]?.icon ?? MessageCircle;

  return (
    <div className={`relative min-w-0 rounded-lg border p-4 ${compacto ? 'border-line bg-surface' : 'bg-canvas'} ${!compacto && selecionado ? 'border-danger ring-1 ring-danger/40' : !compacto ? 'border-line' : ''}`}>
      {compacto && (
        <div className="mb-2 flex items-center justify-between border-b border-line pb-2">
          <span className="flex items-center gap-2 text-sm font-semibold text-ink"><Icon size={15} className="text-primary" /> {conn ? `${conn.apelido} · ${canalLabel[conn.canal as Canal]?.label || conn.canal}` : canalLabel[step.canal]?.label || step.canal}</span>
          <button type="button" onClick={onRemove} title="Tirar este canal do passo" className="rounded p-1 text-danger hover:bg-danger-tint"><Trash2 size={14} /></button>
        </div>
      )}
      {!compacto && (<>
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <input type="checkbox" checked={selecionado} onChange={onToggleSelect} title="Selecionar este passo" className="h-4 w-4 cursor-pointer accent-primary" />
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary text-xs font-medium text-white">{index + 1}</span>
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted" title="Desligado, este passo não dispara">
            <input type="checkbox" checked={step.ativo !== false} onChange={(e) => onChange({ ativo: e.target.checked })} className="h-3.5 w-3.5 accent-primary" /> Ativo
          </label>
          {step.ativo === false && <span className="rounded-full bg-warning-tint px-2 py-0.5 text-[10px] font-medium text-[#854F0B]">desligado</span>}
        </div>
        <div className="flex gap-1">
          <button onClick={() => onMove(-1)} disabled={isFirst} className="rounded p-1 text-muted hover:bg-surface disabled:opacity-30"><ArrowUp size={15} /></button>
          <button onClick={() => onMove(1)} disabled={isLast} className="rounded p-1 text-muted hover:bg-surface disabled:opacity-30"><ArrowDown size={15} /></button>
          <button onClick={onRemove} className="rounded p-1 text-danger hover:bg-danger-tint"><Trash2 size={15} /></button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <label className="block">
          <span className="mb-1 block text-xs text-muted">Quando</span>
          <select value={mode} onChange={(e) => onModeChange(e.target.value as 'antes' | 'dia' | 'depois')} className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary">
            <option value="antes">Antes do vencimento</option>
            <option value="dia">No dia do vencimento</option>
            <option value="depois">Depois do vencimento</option>
          </select>
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-muted">Dias</span>
          <input
            type="number"
            min={0}
            max={90}
            value={mode === 'dia' ? '0' : dias}
            disabled={mode === 'dia'}
            onChange={(e) => onDiasChange(e.target.value)}
            className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary disabled:bg-line/40"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-muted">Enviar por (canal conectado)</span>
          <select
            value={canalSelId}
            onChange={(e) => {
              if (e.target.value === 'WEBHOOK') { onChange({ canal: 'WEBHOOK', channelAccountId: undefined, canaisFallback: [], templateName: undefined, templateParams: [], templateBotoes: [], abTest: false, template: CORPO_WEBHOOK, webhookUrl: '' }); return; }
              const c = conectados.find((x) => x.id === e.target.value);
              if (c) onChange({ channelAccountId: c.id, canal: c.canal as Canal, webhookUrl: undefined, ...(ehWebhook ? { template: '' } : {}) });
            }}
            className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary"
          >
            {conectados.length === 0 && <option value="">Nenhum canal conectado</option>}
            {conectados.map((c) => <option key={c.id} value={c.id}>{c.apelido} · {canalLabel[c.canal as Canal]?.label || c.canal}</option>)}
            {(webhookLiberado || ehWebhook) && <option value="WEBHOOK">Webhook (alerta interno)</option>}
          </select>
          {conectados.length === 0 && !webhookLiberado && !ehWebhook && <Link href="/canais" className="mt-1 block text-xs text-primary underline">Conectar um canal</Link>}
        </label>
      </div>
      </>)}

      {ehWebhook ? (
        <div className="mt-3 rounded-lg border border-primary/30 bg-primary-tint/40 p-3">
          <p className="mb-2 text-xs text-muted">Avisa um sistema externo (ex.: n8n) com um POST JSON quando a cobrança chegar neste dia sem pagamento. <b>Não envia nada ao cliente.</b> Sai uma única vez por cobrança.</p>
          <label className="block">
            <span className="mb-1 block text-xs text-muted">URL do webhook</span>
            <input value={step.webhookUrl ?? ''} onChange={(e) => onChange({ webhookUrl: e.target.value })} placeholder="https://..." className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary" />
          </label>
          <label className="mt-2 block">
            <span className="mb-1 block text-xs text-muted">Corpo (JSON)</span>
            <textarea value={step.template} onChange={(e) => onChange({ template: e.target.value })} rows={8} spellCheck={false} className="w-full rounded border border-line p-3 font-mono text-xs outline-none focus:border-primary" />
          </label>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input value={testeInv} onChange={(e) => setTesteInv(e.target.value)} placeholder="ID da cobrança no NX Cobranças (opcional)" className="min-w-[220px] flex-1 rounded border border-line px-3 py-1.5 text-xs outline-none focus:border-primary" />
            <button type="button" onClick={testarWebhook} disabled={testando || !step.webhookUrl?.trim()} className="rounded border border-primary/40 bg-surface px-3 py-1.5 text-xs font-medium text-primary hover:bg-primary hover:text-white disabled:opacity-50">
              {testando ? 'Enviando...' : 'Enviar teste'}
            </button>
          </div>
          {testeMsg && <p className={`mt-1 break-all text-xs ${testeMsg.ok ? 'text-success' : 'text-danger'}`}>{testeMsg.texto}</p>}
          <p className="mt-1 text-xs text-muted">O teste usa o corpo e a URL como estão na tela (mesmo sem salvar) e não conta como o aviso da cobrança. Sem o ID, vai um exemplo.</p>
          <p className="mt-1 text-xs text-muted">Variáveis: {['nomeCompleto', 'nome', 'placa', 'valorNumero', 'valor', 'vencimento', 'idExterno', 'cpf', 'contrato'].map((v) => `{{${v}}}`).join(' ')}</p>
        </div>
      ) : (<>
      <div className="mt-3 flex items-center gap-4 text-xs text-muted">
        <label className="flex items-center gap-1.5">
          <span>Fallback:</span>
          <select
            value={(step.canaisFallback && step.canaisFallback[0]) || ''}
            onChange={(e) => onChange({ canaisFallback: e.target.value ? [e.target.value as Canal] : [] })}
            className="rounded border border-line px-2 py-1 outline-none focus:border-primary"
          >
            <option value="">nenhum</option>
            {/* Só canais conectados, como o seletor principal — não todos os tipos possíveis. */}
            {[...new Set(conectados.map((c) => c.canal))].filter((k) => k !== step.canal).map((k) => <option key={k} value={k}>{canalLabel[k as Canal]?.label || k}</option>)}
          </select>
        </label>
        {!canalOficial && (
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={!!step.abTest} onChange={(e) => onChange({ abTest: e.target.checked })} /> A/B testing
          </label>
        )}
      </div>

      {canalOficial && (
        <div className="mt-3 rounded-lg border border-primary/30 bg-primary-tint/40 p-3">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-xs font-medium text-primary">Template aprovado (API oficial exige template pré-aprovado pela Meta)</span>
            <button onClick={sincronizarTemplates} type="button" className="flex items-center gap-1 rounded px-2 py-0.5 text-xs text-primary hover:bg-surface"><RefreshCw size={12} /> Sincronizar</button>
          </div>
          <select
            value=""
            onChange={(e) => selecionarTemplate(e.target.value)}
            className="w-full rounded border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-primary"
          >
            <option value="">Selecionar template...</option>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.nome}{t.status !== 'APROVADO' ? ` (${t.status})` : ''}</option>)}
          </select>
          {templates.length === 0 && <p className="mt-1 text-xs text-muted">Nenhum template ainda. Sincronize em <Link href="/templates" className="text-primary underline">Templates WhatsApp</Link>.</p>}

          {/* Mapeamento: variável posicional do template -> variável do NX Cobranças */}
          {temTemplate && (
            <div className="mt-3 rounded-lg border border-line bg-surface p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-medium text-ink">Template: {step.templateName}</span>
                <button onClick={limparTemplate} type="button" className="text-xs text-muted hover:text-danger">Limpar</button>
              </div>
              {nVars === 0 ? (
                <p className="text-xs text-muted">Este template não tem variáveis.</p>
              ) : (
                <>
                  <p className="mb-2 text-xs text-muted">Escolha qual dado do NX Cobranças entra em cada variável do template:</p>
                  <div className="space-y-2">
                    {Array.from({ length: nVars }).map((_, i) => (
                      <div key={i} className="flex items-center gap-2">
                        <span className="w-11 shrink-0 rounded bg-primary-tint px-2 py-1 text-center text-xs font-semibold text-primary">{`{{${i + 1}}}`}</span>
                        <span className="text-muted">→</span>
                        <select value={params[i] || ''} onChange={(e) => setPos(i, e.target.value)} className="min-w-0 flex-1 rounded border border-line px-2 py-1.5 text-sm outline-none focus:border-primary">
                          <option value="">Selecione a variável...</option>
                          {RECORRA_VARS.map((v) => <option key={v.token} value={v.token}>{v.label} · {v.token}</option>)}
                        </select>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {/* Mapeamento dos botões dinâmicos (URL / copiar código) */}
              {botoesDin.length > 0 && (
                <div className="mt-3 border-t border-line pt-3">
                  <p className="mb-2 text-xs text-muted">O que cada botão do template leva:</p>
                  <div className="space-y-2">
                    {botoesDin.map((b) => {
                      const sub = b.tipo === 'COPY_CODE' ? 'copy_code' : 'url';
                      // Só oferece o que a Meta aceita neste tipo de botão — evita o
                      // erro em vez de reclamar depois de escolhido.
                      const opcoes = varsDoBotao(RECORRA_VARS, sub, (v) => v.token);
                      return (
                        <div key={b.index} className="flex flex-wrap items-center gap-2">
                          <span className="shrink-0 rounded bg-canvas px-2 py-1 text-xs font-medium text-ink">🔘 {b.texto} <span className="font-normal text-muted">({labelBotao(b)})</span></span>
                          <span className="text-muted">→</span>
                          <select value={tokenDoBotao(b.index)} onChange={(e) => setBotao(b.index, e.target.value)} className="min-w-0 flex-1 rounded border border-line px-2 py-1.5 text-sm outline-none focus:border-primary">
                            <option value="">Selecione o dado...</option>
                            {opcoes.map((v) => <option key={v.token} value={v.token}>{v.label} · {v.token}</option>)}
                          </select>
                        </div>
                      );
                    })}
                  </div>
                  <p className="mt-1.5 text-[11px] text-muted">Botão de link → <b>Página de pagamento (NX Cobranças)</b>, que já mostra o QR Code, o Pix copia-e-cola e o boleto.</p>
                  {botoesDin.some((b) => b.tipo === 'COPY_CODE') && (
                    <p className="mt-1 text-[11px] text-muted">O botão &quot;Copiar código da oferta&quot; é o cupom da Meta: só cabe um código curto, não o Pix copia-e-cola. O ideal é um template sem ele.</p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {canalOficial ? (
        /* Canal oficial: a mensagem vem do template aprovado — sem texto livre. */
        <div className="mt-2">
          <span className="mb-1 flex items-center gap-1.5 text-xs text-muted"><Icon size={14} /> Mensagem <span className="rounded-full bg-primary-tint px-1.5 py-0.5 text-[10px] font-medium text-primary">via template</span>{temTemplate && <span className="ml-auto"><PreviewButton canal={step.canal} texto={previewTexto} /></span>}</span>
          {temTemplate
            ? <div className="whitespace-pre-wrap rounded border border-line bg-canvas p-3 text-sm text-muted">{previewTexto}</div>
            : <div className="rounded border border-dashed border-line p-3 text-sm text-muted">Selecione um template aprovado acima. Canais oficiais só enviam via template pré-aprovado pela Meta.</div>}
        </div>
      ) : (
        /* SMS/e-mail: texto livre — não têm template. */
        <>
          {step.canal === 'EMAIL' && (
            <div className="mt-2 space-y-2">
              <div className="flex flex-wrap items-center gap-2 rounded border border-line bg-surface px-3 py-2">
                <span className="text-xs text-muted">Começar de um modelo:</span>
                <select
                  value=""
                  onChange={(e) => {
                    const m = modelosEmail.find((x) => x.id === e.target.value);
                    if (m) onChange({ emailAssunto: m.assunto, template: m.corpo });
                  }}
                  className="rounded border border-line px-2 py-1 text-sm outline-none focus:border-primary"
                >
                  <option value="">{modelosEmail.length ? 'Escolher modelo...' : 'Nenhum modelo salvo'}</option>
                  {modelosEmail.map((m) => <option key={m.id} value={m.id}>{m.nome}</option>)}
                </select>
                <Link href="/modelos-email" className="text-xs font-medium text-primary hover:underline">Gerenciar modelos</Link>
              </div>
              <label className="block">
                <span className="mb-1 block text-xs text-muted">Assunto do e-mail</span>
                <input
                  value={step.emailAssunto ?? ''}
                  onChange={(e) => onChange({ emailAssunto: e.target.value })}
                  placeholder="Ex.: {{nome}}, sua fatura vence em {{vencimento}}"
                  className="w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary"
                />
                <span className="mt-1 block text-xs text-muted">Sem assunto, o e-mail sai como &quot;Aviso de cobrança&quot;.</span>
              </label>
            </div>
          )}
          <label className="mt-2 block">
            <span className="mb-1 flex items-center gap-1.5 text-xs text-muted"><Icon size={14} /> Mensagem {step.abTest ? '(variante A)' : ''}<PreviewButton canal={step.canal} texto={step.template} assunto={step.emailAssunto} /><AiMensagemBtn texto={step.template} onResult={(t) => onChange({ template: t })} /></span>
            <textarea
              value={step.template}
              onChange={(e) => onChange({ template: e.target.value })}
              rows={2}
              placeholder="Olá {{nome}}, ..."
              className="w-full rounded border border-line p-3 text-sm outline-none focus:border-primary"
            />
          </label>
          {step.abTest && (
            <label className="mt-2 block">
              <span className="mb-1 block text-xs text-muted">Mensagem (variante B)</span>
              <textarea
                value={step.templateB ?? ''}
                onChange={(e) => onChange({ templateB: e.target.value })}
                rows={2}
                placeholder="Versão alternativa da mensagem..."
                className="w-full rounded border border-line p-3 text-sm outline-none focus:border-primary"
              />
            </label>
          )}
        </>
      )}
      </>)}
    </div>
  );
}

interface Modelo { id: string; nicho: string; nome: string; faixaRisco: string | null; passos: number }

function NichoGallery({ onClone }: { onClone: () => void }) {
  const [modelos, setModelos] = useState<Modelo[]>([]);
  const [aberto, setAberto] = useState(false);
  const [msg, setMsg] = useState('');
  useEffect(() => { api<Modelo[]>('/reguas/modelos').then(setModelos).catch(() => {}); }, []);

  async function clonar(id: string) {
    setMsg('Clonando...');
    await api(`/reguas/modelos/${id}/clonar`, { method: 'POST' }).catch(() => {});
    setMsg('✓ Régua criada a partir do modelo');
    onClone();
  }

  return (
    <div className="mb-4 rounded-lg border border-line bg-surface p-4">
      <button onClick={() => setAberto((a) => !a)} className="text-sm font-medium text-primary">
        {aberto ? '− ' : '+ '} Réguas-modelo por nicho
      </button>
      {aberto && (
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
          {modelos.map((m) => (
            <div key={m.id} className="rounded-lg border border-line p-3">
              <div className="text-sm font-medium text-ink">{m.nome}</div>
              <div className="mb-2 text-xs text-muted">{m.nicho} · {m.passos} passos{m.faixaRisco ? ` · faixa ${m.faixaRisco}` : ''}</div>
              <button onClick={() => clonar(m.id)} className="rounded border border-line px-3 py-1 text-xs hover:bg-canvas">Usar este modelo</button>
            </div>
          ))}
        </div>
      )}
      {msg && <p className="mt-2 text-sm text-primary">{msg}</p>}
    </div>
  );
}

type ModoDistribuicao = 'MANUAL' | 'BALANCEADA' | 'SEQUENCIAL' | 'BLOCOS';
interface Carteira { id: string; nome: string; diaMinimo: number; distribuicao?: ModoDistribuicao; nxQueueId?: number | null }
interface ResumoDistribuicao {
  carteira: string; modo: ModoDistribuicao; clientes: number; atribuidos: number; mantidos: number;
  operadores: { nome: string; clientes: number }[]; aviso?: string;
  topo?: string; divisaoCompleta?: boolean;
}
const MODOS: { valor: ModoDistribuicao; label: string; ajuda: string }[] = [
  { valor: 'MANUAL', label: 'Manual', ajuda: 'o responsável é definido à mão no cliente' },
  { valor: 'BALANCEADA', label: 'Automática balanceada', ajuda: 'cada cliente novo vai para quem está com menos' },
  { valor: 'SEQUENCIAL', label: 'Automática sequencial', ajuda: 'rodízio: um para cada, na ordem' },
  { valor: 'BLOCOS', label: 'Automática em blocos', ajuda: 'todo dia às 6h a lista é cortada em blocos: uma operadora fica com o topo (mais atrasados), outra com o fim; o topo reveza a cada dia' },
];

/**
 * Carteiras (equipes de cobrança) configuráveis por tenant: cada cliente cria
 * quantas quiser, com o nome que quiser, e define a partir de qual dia de
 * atraso cada uma assume o cliente. Um operador nessa carteira (ver Equipe) só
 * vê, na Esteira, as faturas dessa faixa; quem administra sempre vê tudo.
 */
function CarteirasCard() {
  const [carteiras, setCarteiras] = useState<Carteira[]>([]);
  const [novo, setNovo] = useState({ nome: '', diaMinimo: '30' });
  const [editando, setEditando] = useState<Carteira | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [resumo, setResumo] = useState<ResumoDistribuicao[] | null>(null);

  const carregar = useCallback(() => { api<Carteira[]>('/reguas/carteiras').then(setCarteiras).catch(() => {}); }, []);
  useEffect(carregar, [carregar]);

  async function salvarNova() {
    if (!novo.nome.trim()) return setMsg('Informe o nome da carteira.');
    setBusy(true); setMsg('');
    try {
      await api('/reguas/carteiras', { method: 'POST', body: { nome: novo.nome.trim(), diaMinimo: Number(novo.diaMinimo) || 0 } });
      setNovo({ nome: '', diaMinimo: '30' });
      carregar();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); }
    finally { setBusy(false); }
  }

  async function salvarEdicao() {
    if (!editando) return;
    setBusy(true); setMsg('');
    try {
      await api(`/reguas/carteiras/${editando.id}`, { method: 'PUT', body: { nome: editando.nome.trim(), diaMinimo: editando.diaMinimo } });
      setEditando(null);
      carregar();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); }
    finally { setBusy(false); }
  }

  async function mudarDistribuicao(c: Carteira, distribuicao: ModoDistribuicao) {
    setBusy(true); setMsg('');
    try {
      await api(`/reguas/carteiras/${c.id}`, { method: 'PUT', body: { nome: c.nome, diaMinimo: c.diaMinimo, distribuicao } });
      carregar();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); }
    finally { setBusy(false); }
  }

  async function distribuirAgora(refazer = false) {
    if (refazer && !window.confirm('Refazer a divisão da lista inteira agora? Os clientes podem trocar de operadora no meio do dia — o normal é deixar a divisão das 6h.')) return;
    setBusy(true); setMsg(''); setResumo(null);
    try {
      const r = await api<ResumoDistribuicao[]>('/recuperacao/distribuir', { method: 'POST', body: { refazer } });
      if (!r.length) setMsg('Nenhuma carteira com distribuição automática.');
      setResumo(r);
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); }
    finally { setBusy(false); }
  }

  async function excluir(c: Carteira) {
    setBusy(true); setMsg('');
    try {
      await api(`/reguas/carteiras/${c.id}`, { method: 'DELETE' });
      carregar();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); }
    finally { setBusy(false); }
  }

  const ordenadas = [...carteiras].sort((a, b) => a.diaMinimo - b.diaMinimo);

  return (
    <div className="mb-4 rounded-lg border border-line bg-surface p-4 sm:p-5">
      <div className="flex items-center gap-2 text-sm font-semibold text-ink">Carteiras da esteira <AjudaDistribuicao /></div>
      <p className="mb-3 text-xs text-muted">
        Crie quantas equipes precisar e a partir de qual dia de atraso cada uma assume o cliente (a carteira de maior
        dia "puxa" o cliente quando ele cruza esse limite). Quem não tem carteira atribuída em <Link href="/equipe" className="text-primary underline">Equipe</Link> vê
        tudo; um cliente com atraso menor que o dia da 1ª carteira ainda não pertence a nenhuma.
      </p>

      {ordenadas.length > 0 && (
        <div className="mb-3 space-y-1.5">
          {ordenadas.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center gap-2 rounded border border-line px-3 py-2 text-sm">
              {editando?.id === c.id ? (
                <>
                  <input value={editando.nome} onChange={(e) => setEditando({ ...editando, nome: e.target.value })} className="w-40 rounded border border-line px-2 py-1 text-sm outline-none focus:border-primary" />
                  <span className="text-xs text-muted">a partir do dia</span>
                  <input type="number" min={0} value={editando.diaMinimo} onChange={(e) => setEditando({ ...editando, diaMinimo: Number(e.target.value) || 0 })} className="w-20 rounded border border-line px-2 py-1 text-sm outline-none focus:border-primary" />
                  <button onClick={salvarEdicao} disabled={busy} className="ml-auto rounded bg-primary px-3 py-1 text-xs font-medium text-white hover:bg-primary-hover disabled:opacity-60">Salvar</button>
                  <button onClick={() => setEditando(null)} className="rounded border border-line px-3 py-1 text-xs hover:bg-canvas">Cancelar</button>
                </>
              ) : (
                <>
                  <span className="font-medium text-ink">{c.nome}</span>
                  <span className="text-xs text-muted">a partir de D+{c.diaMinimo}</span>
                  <select value={c.distribuicao ?? 'MANUAL'} onChange={(e) => mudarDistribuicao(c, e.target.value as ModoDistribuicao)} disabled={busy}
                    title={MODOS.find((m) => m.valor === (c.distribuicao ?? 'MANUAL'))?.ajuda}
                    className="rounded border border-line px-2 py-1 text-xs outline-none focus:border-primary" aria-label={`Distribuição da carteira ${c.nome}`}>
                    {MODOS.filter((m) => m.valor === 'BLOCOS' || m.valor === c.distribuicao).map((m) => <option key={m.valor} value={m.valor}>Distribuição: {m.label}</option>)}
                  </select>
                  <FilaNx c={c} onSalvar={(nxQueueId) => api(`/reguas/carteiras/${c.id}`, { method: 'PUT', body: { nome: c.nome, diaMinimo: c.diaMinimo, nxQueueId } }).then(carregar).catch((e) => setMsg(e instanceof Error ? e.message : 'Erro'))} />
                  <button onClick={() => setEditando(c)} className="ml-auto rounded border border-line px-3 py-1 text-xs hover:bg-canvas">Editar</button>
                  <button onClick={() => excluir(c)} disabled={busy} className="rounded border border-line px-3 py-1 text-xs text-danger hover:bg-danger-tint disabled:opacity-60">Excluir</button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
      {ordenadas.length === 0 && <p className="mb-3 text-sm text-muted">Nenhuma carteira criada ainda — sem elas, todo mundo vê a esteira inteira.</p>}
      {ordenadas.some((c) => c.distribuicao && c.distribuicao !== 'MANUAL') && (
        <div className="mb-3 rounded border border-line bg-canvas p-3 text-xs text-muted">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex-1">
              <b className="text-ink">Distribuição automática:</b> todo dia às 6h os clientes vencidos são divididos entre os operadores da carteira
              (vincule em <Link href="/equipe" className="text-primary underline">Equipe</Link>). Quem já tem responsável na carteira continua com ele (exceto em blocos, que dividem a lista de novo todo dia); ao mudar de faixa, passa para a próxima equipe.
              Na Esteira, cada operadora vê só os clientes dela.
            </span>
            <button onClick={() => distribuirAgora(false)} disabled={busy} className="rounded bg-primary px-3 py-1.5 text-xs font-medium text-white hover:bg-primary-hover disabled:opacity-60">Distribuir agora</button>
            {ordenadas.some((c) => c.distribuicao === 'BLOCOS') && (
              <button onClick={() => distribuirAgora(true)} disabled={busy} title="Divide a lista inteira de novo, como a rotina das 6h" className="rounded border border-primary/40 px-3 py-1.5 text-xs font-medium text-primary hover:bg-primary-tint disabled:opacity-60">Refazer a divisão</button>
            )}
          </div>
          {resumo && resumo.length > 0 && (
            <div className="mt-2 space-y-1">
              {resumo.map((r) => (
                <div key={r.carteira} className="text-ink">
                  <b>{r.carteira}</b>: {r.clientes} vencido(s) ·{' '}
                  {r.modo === 'BLOCOS'
                    ? (r.divisaoCompleta
                        ? <>lista dividida em blocos — <b>topo (mais atrasados) com {r.topo}</b> hoje · {r.atribuidos} trocaram de operadora</>
                        : <>já dividida hoje · {r.atribuidos} novo(s) encaixado(s)</>)
                    : <>{r.atribuidos} distribuído(s) agora · {r.mantidos} já tinham dono</>}
                  {r.operadores.length > 0 && <> — {r.operadores.map((o) => `${o.nome}: ${o.clientes}`).join(' · ')}</>}
                  {r.aviso && <span className="text-danger"> — {r.aviso}</span>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-end gap-2">
        <label className="text-sm"><span className="mb-1 block text-xs text-muted">Nome da carteira</span>
          <input value={novo.nome} onChange={(e) => setNovo({ ...novo, nome: e.target.value })} placeholder="Ex.: Equipe 1, Retenção..." className="w-48 rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary" />
        </label>
        <label className="text-sm"><span className="mb-1 block text-xs text-muted">A partir do dia (D+)</span>
          <input type="number" min={0} value={novo.diaMinimo} onChange={(e) => setNovo({ ...novo, diaMinimo: e.target.value })} className="w-24 rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary" />
        </label>
        <button onClick={salvarNova} disabled={busy} className="rounded bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60">Adicionar carteira</button>
      </div>
      {msg && <p className="mt-2 text-sm text-primary">{msg}</p>}
    </div>
  );
}

interface AlertasEsteira { diasRescisao: number; diasSerasa: number }

/** Dias de atraso em que a Esteira sinaliza rescisão/Serasa pendentes — só um aviso visual, nada é acionado sozinho. */
function AlertasEsteiraCard() {
  const [cfg, setCfg] = useState<AlertasEsteira | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => { api<AlertasEsteira>('/config/alertas-esteira').then(setCfg).catch(() => {}); }, []);

  async function salvar() {
    if (!cfg) return;
    setBusy(true); setMsg('');
    try {
      const salvo = await api<AlertasEsteira>('/config/alertas-esteira', { method: 'PUT', body: cfg });
      setCfg(salvo);
      setMsg('✓ Alertas atualizados');
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); }
    finally { setBusy(false); }
  }

  if (!cfg) return null;
  const campo = (label: string, chave: keyof AlertasEsteira) => (
    <label className="text-sm"><span className="mb-1 block text-xs text-muted">{label}</span>
      <input
        type="number" min={1} value={cfg[chave]}
        onChange={(e) => setCfg({ ...cfg, [chave]: Number(e.target.value) || 1 })}
        className="w-24 rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary"
      />
    </label>
  );

  return (
    <div className="mb-4 rounded-lg border border-line bg-surface p-4 sm:p-5">
      <div className="text-sm font-semibold text-ink">Alertas da esteira</div>
      <p className="mb-3 text-xs text-muted">Quando o atraso chega nesses dias, o card só destaca visualmente — nada é enviado ao Serasa nem contrato é rescindido automaticamente.</p>
      <div className="flex flex-wrap gap-4">
        {campo('Alerta de rescisão (dias)', 'diasRescisao')}
        {campo('Alerta de envio ao Serasa (dias)', 'diasSerasa')}
      </div>
      <button onClick={salvar} disabled={busy} className="mt-3 rounded bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60">
        {busy ? 'Salvando...' : 'Salvar alertas'}
      </button>
      {msg && <p className="mt-2 text-sm text-primary">{msg}</p>}
    </div>
  );
}

interface AbResult { resultados: { variante: string; enviados: number; pagos: number; taxa: number }[]; vencedora: string | null }

function AbStats() {
  const [ab, setAb] = useState<AbResult | null>(null);
  useEffect(() => { api<AbResult>('/reguas/ab/stats').then(setAb).catch(() => {}); }, []);
  if (!ab || ab.resultados.every((r) => r.enviados === 0)) return null;
  return (
    <div className="mb-4 rounded-lg border border-line bg-surface p-4">
      <div className="mb-2 text-sm font-medium text-ink">A/B testing {ab.vencedora ? `· vencedora: ${ab.vencedora}` : '· coletando dados'}</div>
      <div className="flex gap-6">
        {ab.resultados.map((r) => (
          <div key={r.variante} className="text-sm">
            <span className="font-medium">Variante {r.variante}</span>
            <span className="ml-2 text-muted">{r.enviados} envios · {Math.round(r.taxa * 100)}% pagamento</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Fila da equipe no NX: as respostas dos clientes desta carteira são transferidas para ela. */
function FilaNx({ c, onSalvar }: { c: Carteira; onSalvar: (nxQueueId: number | null) => void }) {
  const atual = c.nxQueueId ? String(c.nxQueueId) : '';
  const [v, setV] = useState(atual);
  return (
    <label className="flex items-center gap-1 text-xs text-muted" title="ID da fila desta equipe no NX: quando um cliente desta carteira responde no chat, o atendimento vai para ela (se a responsável não tiver fila própria)">
      fila no NX
      <input inputMode="numeric" value={v} onChange={(e) => setV(e.target.value.replace(/\D/g, ''))} onBlur={() => { if (v !== atual) onSalvar(v ? Number(v) : null); }}
        placeholder="—" aria-label={`Fila no NX da carteira ${c.nome}`} className="w-16 rounded border border-line px-2 py-1 text-xs outline-none focus:border-primary" />
    </label>
  );
}

/** "?" das carteiras: como funcionam a distribuição manual e a automática (balanceada/sequencial). */
function AjudaDistribuicao() {
  const [aberto, setAberto] = useState(false);
  return (
    <span className="relative inline-flex">
      <button type="button" onClick={() => setAberto((v) => !v)} aria-expanded={aberto} aria-label="Como funciona a distribuição"
        className="flex h-6 w-6 items-center justify-center rounded-full border border-primary/40 bg-primary-tint text-xs font-bold text-primary hover:bg-primary hover:text-white">?</button>
      {aberto && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setAberto(false)} />
          <div role="dialog" className="absolute left-0 top-8 z-50 w-[min(560px,85vw)] rounded-lg border border-line bg-surface p-4 text-left text-xs font-normal text-ink shadow-lg">
            <div className="mb-2 text-sm font-semibold">Como os clientes são divididos entre as operadoras</div>
            <p className="mb-2 text-muted">Cada carteira é uma faixa de atraso (ex.: Cobrança 1 a partir de D+5, Cobrança 2 a partir de D+30). O cliente entra na carteira pela fatura vencida <b className="text-ink">mais antiga</b>. Quem cobra é o <b className="text-ink">responsável</b> do cliente — é dele o crédito no relatório de recuperação.</p>
            <ul className="mb-2 space-y-1.5">
              <li><b>Manual</b> — o NX Cobranças não mexe. O responsável é escolhido à mão, na linha do tempo do cliente (clique no card da Esteira) ou no cadastro. Bom para equipes pequenas ou quando cada cliente já tem dono fixo.</li>
              <li><b>Automática balanceada</b> — cada cliente vencido sem dono vai para a operadora da carteira que está com <b>menos</b> clientes naquele momento (equilibra a carga).</li>
              <li><b>Automática sequencial</b> — rodízio: um para cada operadora, na ordem, continuando de onde parou no dia anterior.</li>
              <li><b>Automática em blocos</b> — o que a planilha da equipe faz: a lista do dia, do mais atrasado ao menos atrasado, é cortada em fatias. Com 2 operadoras, uma fica com a <b>metade de cima</b> e a outra com a <b>metade de baixo</b>; com 3 ou mais, um bloco para cada, em ordem. O <b>topo reveza a cada dia</b>, para ninguém ficar sempre com os casos mais difíceis.</li>
            </ul>
            <div className="mb-1 font-semibold">Por dentro (automática)</div>
            <ul className="mb-2 list-disc space-y-1 pl-4 text-muted">
              <li>Roda <b className="text-ink">todo dia às 6h</b>, depois da sincronização com o ERP das 4h e antes da régua das 9h — e na hora, pelo botão <b className="text-ink">Distribuir agora</b>.</li>
              <li><b className="text-ink">Em blocos</b>, a rotina das 6h <b className="text-ink">divide a lista inteira de novo</b>: o cliente pode mudar de operadora de um dia para o outro (o crédito é de quem é responsável no dia do pagamento). Quem tem <b className="text-ink">promessa de pagamento em vigor</b> continua com a mesma operadora. O botão &quot;Distribuir agora&quot; só encaixa os clientes novos; &quot;Refazer a divisão&quot; corta a lista inteira de novo.</li>
              <li>As operadoras da carteira são as vinculadas a ela em <b className="text-ink">Equipe</b> (coluna Carteira), ativas.</li>
              <li>Quem já tem responsável <b className="text-ink">da própria carteira</b> continua com ele. Quando o atraso passa para a faixa da próxima carteira (ex.: de 29 para 30 dias), o cliente é redistribuído para a equipe dela.</li>
              <li>Na Esteira, a operadora de uma carteira automática vê <b className="text-ink">só os clientes dela</b>.</li>
              <li>Se o cliente responde no chat do NX, o atendimento vai para a fila da responsável (ou da carteira) — configure as filas no campo &quot;fila no NX&quot;.</li>
              <li>Clientes com atraso menor que o da 1ª carteira ainda não são de ninguém (a régua cobra sozinha).</li>
            </ul>
            <p className="text-muted">Trocar o modo vale a partir da próxima distribuição; ninguém perde os clientes que já tem.</p>
          </div>
        </>
      )}
    </span>
  );
}
