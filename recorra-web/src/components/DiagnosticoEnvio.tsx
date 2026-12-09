'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, HelpCircle, Loader2, Ban, X } from 'lucide-react';
import { api } from '@/lib/api';

type Situacao = 'BLOQUEADA' | 'AGUARDANDO' | 'ENVIADA_HOJE' | 'SEM_ETAPA' | 'ATENCAO';
interface Diagnostico {
  situacao: Situacao;
  titulo: string;
  detalhes: string[];
  regua: string | null;
  hoje: string;
  etapas: string[];
  cliente: { nome: string; cidade: string | null };
  fatura: { valor: number; vencimento: string; status: string };
  ultimosEnvios: { quando: string; status: string; canal: string; origem: string | null; erro: string | null }[];
}

const VISUAL: Record<Situacao, { cls: string; icon: typeof Ban; rotulo: string }> = {
  BLOQUEADA: { cls: 'border-line bg-danger-tint text-danger', icon: Ban, rotulo: 'Não envia' },
  SEM_ETAPA: { cls: 'border-line bg-danger-tint text-danger', icon: Ban, rotulo: 'Sem mais envios automáticos' },
  ATENCAO: { cls: 'border-line bg-warning-tint text-warn', icon: AlertTriangle, rotulo: 'Atenção' },
  AGUARDANDO: { cls: 'border-line bg-primary-tint text-primary', icon: Clock, rotulo: 'Aguardando o dia do envio' },
  ENVIADA_HOJE: { cls: 'border-line bg-success-tint text-success', icon: CheckCircle2, rotulo: 'Enviada hoje' },
};

const STATUS: Record<string, string> = { FILA: 'Na fila', ENVIADO: 'Enviado', ENTREGUE: 'Entregue', LIDO: 'Lido', FALHA: 'Falha', IGNORADO: 'Ignorado' };
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** "Por que não enviou?": explica o que a régua decide para esta fatura (GET /reguas/andamento/:id/diagnostico). */
export function DiagnosticoEnvio({ invoiceId, nome, onClose }: { invoiceId: string; nome: string; onClose: () => void }) {
  const [d, setD] = useState<Diagnostico | null>(null);
  const [erro, setErro] = useState('');

  useEffect(() => {
    api<Diagnostico>(`/reguas/andamento/${invoiceId}/diagnostico`)
      .then(setD)
      .catch((e) => setErro(e instanceof Error ? e.message : 'Erro ao carregar'));
  }, [invoiceId]);

  const v = d ? VISUAL[d.situacao] : null;
  const Icone = v?.icon ?? HelpCircle;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-label="Por que não enviou?" className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-lg bg-surface shadow-lg">
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold text-ink"><HelpCircle size={17} className="shrink-0 text-primary" /> <span className="truncate">Por que não enviou? · {nome}</span></h2>
          <button onClick={onClose} aria-label="Fechar" className="rounded p-1 text-muted hover:bg-canvas hover:text-ink"><X size={18} /></button>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          {!d && !erro && <p className="flex items-center gap-2 py-6 text-sm text-muted"><Loader2 size={15} className="animate-spin text-primary" /> Verificando...</p>}
          {erro && <p className="py-6 text-sm text-danger">{erro}</p>}
          {d && v && (
            <>
              <div className={`rounded-lg border p-4 ${v.cls}`}>
                <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide"><Icone size={14} /> {v.rotulo}</div>
                <p className="text-sm font-medium text-ink">{d.titulo}</p>
                {d.detalhes.length > 0 && (
                  <ul className="mt-2 space-y-1 text-sm text-ink/80">
                    {d.detalhes.map((t, i) => <li key={i}>• {t}</li>)}
                  </ul>
                )}
              </div>

              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <div><dt className="text-xs text-muted">Fatura</dt><dd className="tabular text-ink">{brl(d.fatura.valor)} · vence {d.fatura.vencimento}</dd></div>
                <div><dt className="text-xs text-muted">Hoje é</dt><dd className="text-ink">{d.hoje}</dd></div>
                <div><dt className="text-xs text-muted">Régua</dt><dd className="text-ink">{d.regua ?? '—'}</dd></div>
                <div><dt className="text-xs text-muted">Cidade</dt><dd className="text-ink">{d.cliente.cidade || 'sem cidade no cadastro'}</dd></div>
              </dl>

              {d.etapas.length > 0 && (
                <div>
                  <div className="mb-1 text-xs text-muted">Etapas da régua para esta fatura</div>
                  <ul className="space-y-0.5 text-sm text-ink">{d.etapas.map((e) => <li key={e}>• {e}</li>)}</ul>
                </div>
              )}

              {d.ultimosEnvios.length > 0 && (
                <div>
                  <div className="mb-1 text-xs text-muted">Últimos envios desta fatura</div>
                  <ul className="space-y-1 text-sm">
                    {d.ultimosEnvios.map((u, i) => (
                      <li key={i} className="rounded border border-line bg-canvas px-2.5 py-1.5">
                        <span className="text-ink">{new Date(u.quando).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
                        <span className="text-muted"> · {STATUS[u.status] ?? u.status}{u.origem ? ` · ${u.origem === 'REGUA' ? 'automático' : u.origem.toLowerCase()}` : ''}</span>
                        {u.erro && <div className="mt-0.5 text-xs text-danger">{u.erro}</div>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
