'use client';

import { useEffect, useMemo, useState } from 'react';
import { MapPin } from 'lucide-react';
import { api } from '@/lib/api';

interface Regra { cidade: string; channelAccountId: string | null; disparosAtivos: boolean }
interface Resp { ativo: boolean; cidades: Regra[]; cidadesBase: { cidade: string; clientes: number }[]; semCidade: number }
interface Conta { id: string; canal: string; apelido?: string | null; numero?: string | null; ativo: boolean; origem?: string }

const ehWhatsapp = (c: string) => c.startsWith('WHATSAPP') || c === 'NX_SYSTEMS';
/** Mesma normalização do backend: sem acento, minúsculo, espaços colapsados. */
const chave = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Disparos por cidade: cada cidade sai pelo seu número de WhatsApp (passa por cima
 * do número da régua e da campanha), e dá para manter os disparos de uma cidade
 * desligados. Fica em Tenant.config.disparosPorCidade.
 */
export default function DisparosPorCidade() {
  const [dados, setDados] = useState<Resp | null>(null);
  const [contas, setContas] = useState<Conta[]>([]);
  const [ativo, setAtivo] = useState(false);
  const [regras, setRegras] = useState<Record<string, Regra>>({});
  const [msg, setMsg] = useState('');
  const [salvando, setSalvando] = useState(false);

  function aplicar(r: Resp) {
    setDados(r);
    setAtivo(r.ativo);
    setRegras(Object.fromEntries(r.cidades.map((c) => [chave(c.cidade), c])));
  }

  useEffect(() => {
    api<Resp>('/canais/disparos-por-cidade').then(aplicar).catch(() => {});
    api<Conta[]>('/canais').then(setContas).catch(() => setContas([]));
  }, []);

  // Contas de WhatsApp que enviam. A integração NX (URL + token) entra na lista: cada API do NX
  // sai pelo canal a que pertence, então é ela que garante o número certo para a cidade.
  const numeros = contas.filter((c) => c.ativo && ehWhatsapp(c.canal));
  const nomeDaConta = (c: Conta) => `${c.apelido || 'WhatsApp'}${c.canal === 'NX_SYSTEMS' && c.origem !== 'nx' ? ' (integração NX)' : ''}${c.numero ? ` — ${c.numero}` : ''}`;

  // Linhas: cidades da base de clientes + cidades já configuradas que não têm mais cliente.
  const linhas = useMemo(() => {
    if (!dados) return [];
    const base = dados.cidadesBase.map((c) => ({ ...c, k: chave(c.cidade) }));
    const vistas = new Set(base.map((c) => c.k));
    const extras = dados.cidades.filter((c) => !vistas.has(chave(c.cidade))).map((c) => ({ cidade: c.cidade, clientes: 0, k: chave(c.cidade) }));
    return [...base, ...extras];
  }, [dados]);

  if (!dados) return null;

  const regra = (k: string, cidade: string): Regra => regras[k] ?? { cidade, channelAccountId: null, disparosAtivos: true };
  const mudar = (k: string, cidade: string, patch: Partial<Regra>) => setRegras((s) => ({ ...s, [k]: { ...regra(k, cidade), ...patch } }));

  async function salvar() {
    setSalvando(true); setMsg('');
    try {
      const cidades = Object.values(regras).filter((r) => r.channelAccountId || !r.disparosAtivos);
      const r = await api<Resp>('/canais/disparos-por-cidade', { method: 'PUT', body: { ativo, cidades } });
      aplicar(r);
      setMsg('✓ Configuração salva.');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Erro ao salvar');
    } finally {
      setSalvando(false);
    }
  }

  const desligadas = linhas.filter((l) => !regra(l.k, l.cidade).disparosAtivos);
  const selectCls = 'w-full rounded border border-line bg-surface px-2 py-1.5 text-sm outline-none focus:border-primary disabled:opacity-50';

  return (
    <section className="mt-10">
      <div className="mb-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink"><MapPin size={15} className="text-muted" /> Disparos por cidade</h2>
        <p className="text-sm text-muted">Cada cidade sai pelo seu número de WhatsApp. O número da cidade passa por cima do número escolhido na régua e na campanha. A cidade vem do cadastro do cliente.</p>
      </div>

      <div className="rounded-lg border border-line bg-surface p-5">
        <label className="mb-4 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={ativo} onChange={(e) => setAtivo(e.target.checked)} className="h-4 w-4 cursor-pointer accent-primary" />
          <span className="font-medium text-ink">Separar os disparos por cidade</span>
        </label>

        {ativo && (
          <>
            {linhas.length === 0 ? (
              <p className="rounded border border-dashed border-line py-6 text-center text-sm text-muted">Nenhum cliente com cidade cadastrada ainda. Sincronize os clientes do gateway/ERP.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-line text-left text-xs text-muted">
                      <th className="py-2 pr-3 font-medium">Cidade</th>
                      <th className="py-2 pr-3 text-right font-medium">Clientes</th>
                      <th className="py-2 pr-3 font-medium">Número que envia</th>
                      <th className="py-2 font-medium">Disparos</th>
                    </tr>
                  </thead>
                  <tbody>
                    {linhas.map((l) => {
                      const r = regra(l.k, l.cidade);
                      return (
                        <tr key={l.k} className="border-b border-line last:border-0">
                          <td className="py-2 pr-3 text-ink">{l.cidade}</td>
                          <td className="tabular py-2 pr-3 text-right text-muted">{l.clientes}</td>
                          <td className="py-2 pr-3">
                            <select aria-label={`Número para ${l.cidade}`} value={r.channelAccountId ?? ''} disabled={!r.disparosAtivos}
                              onChange={(e) => mudar(l.k, l.cidade, { channelAccountId: e.target.value || null })} className={selectCls}>
                              <option value="">Número padrão (o da régua/campanha)</option>
                              {numeros.map((n) => <option key={n.id} value={n.id}>{nomeDaConta(n)}</option>)}
                            </select>
                          </td>
                          <td className="py-2">
                            <label className="flex cursor-pointer items-center gap-2 whitespace-nowrap">
                              <input type="checkbox" checked={r.disparosAtivos} onChange={(e) => mudar(l.k, l.cidade, { disparosAtivos: e.target.checked })} className="h-4 w-4 cursor-pointer accent-primary" />
                              <span className={r.disparosAtivos ? 'text-ink' : 'font-medium text-danger'}>{r.disparosAtivos ? 'Ligados' : 'Desligados'}</span>
                            </label>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <ul className="mt-3 space-y-1 text-xs text-muted">
              {dados.semCidade > 0 && <li>• {dados.semCidade} cliente(s) sem cidade no cadastro saem pelo número padrão.</li>}
              {desligadas.length > 0 && <li className="text-danger">• Disparos desligados: {desligadas.map((d) => d.cidade).join(', ')}. A régua, as campanhas e a confirmação de pagamento não enviam para essas cidades. Envio manual do operador continua liberado.</li>}
              <li>• O template precisa estar aprovado no WhatsApp (WABA) de cada número usado.</li>
            </ul>
          </>
        )}

        <div className="mt-4 flex items-center gap-3">
          <button onClick={salvar} disabled={salvando} className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60">{salvando ? 'Salvando...' : 'Salvar'}</button>
          {msg && <span className={`text-sm ${msg.startsWith('✓') ? 'text-success' : 'text-danger'}`}>{msg}</span>}
        </div>
      </div>
    </section>
  );
}
