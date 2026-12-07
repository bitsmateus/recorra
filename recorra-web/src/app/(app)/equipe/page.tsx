'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { UserPlus, ShieldCheck, KeyRound, X, Eye, EyeOff } from 'lucide-react';
import { api } from '@/lib/api';
import { PageTitle } from '@/components/ui';

interface User {
  id: string;
  nome: string;
  email: string;
  role: string;
  ativo: boolean;
  semSenha: boolean;
  emailVerify: boolean;
  twoFaEnabled: boolean;
  carteiraId: string | null;
  nxUserId?: number | null;
  nxQueueId?: number | null;
  telas?: string[];
  telasCustom?: boolean;
}
interface Carteira { id: string; nome: string; diaMinimo: number }

const roles = ['OWNER', 'ADMIN', 'FINANCEIRO', 'OPERADOR', 'LEITURA'];
/** Só operador/leitura têm carteira restrita — os demais papéis já veem tudo. */
const PAPEIS_COM_CARTEIRA = new Set(['OPERADOR', 'LEITURA']);
const SENHA_MIN = 8;
const inputCls = 'w-full rounded border border-line px-3 py-2 text-sm outline-none focus:border-primary';

/** Senha forte o bastante para o mínimo do backend, sem caractere ambíguo. */
function gerarSenha(): string {
  const abc = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = new Uint32Array(12);
  crypto.getRandomValues(b);
  return [...b].map((n) => abc[n % abc.length]).join('');
}

export default function EquipePage() {
  const [users, setUsers] = useState<User[]>([]);
  const [carteiras, setCarteiras] = useState<Carteira[]>([]);
  const [f, setF] = useState({ nome: '', email: '', senha: '', role: 'OPERADOR' });
  const [verSenha, setVerSenha] = useState(false);
  const [senhaDe, setSenhaDe] = useState<User | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const load = useCallback(() => {
    api<User[]>('/usuarios').then(setUsers).catch(() => {});
    api<Carteira[]>('/reguas/carteiras').then(setCarteiras).catch(() => {});
  }, []);
  useEffect(load, [load]);

  async function criar() {
    if (!f.nome.trim()) return setMsg('Informe o nome.');
    if (!f.email.trim()) return setMsg('Informe o e-mail.');
    if (f.senha.length < SENHA_MIN) return setMsg(`A senha precisa ter no mínimo ${SENHA_MIN} caracteres.`);
    setBusy(true); setMsg('');
    try {
      await api('/usuarios', { method: 'POST', body: f });
      setMsg(`✓ Usuário criado. Passe o e-mail e a senha para ${f.nome.split(' ')[0]} — ele já consegue entrar.`);
      setF({ nome: '', email: '', senha: '', role: 'OPERADOR' });
      setVerSenha(false);
      load();
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); }
    finally { setBusy(false); }
  }
  async function mudarPapel(id: string, role: string) {
    await api(`/usuarios/${id}/papel`, { method: 'PATCH', body: { role } }).catch((e) => setMsg(e.message));
    load();
  }
  async function toggleAtivo(u: User) {
    await api(`/usuarios/${u.id}/ativo`, { method: 'PATCH', body: { ativo: !u.ativo } }).catch((e) => setMsg(e.message));
    load();
  }
  async function mudarCarteira(id: string, carteiraId: string) {
    await api(`/usuarios/${id}/carteira`, { method: 'PATCH', body: { carteiraId: carteiraId || null } }).catch((e) => setMsg(e.message));
    load();
  }

  return (
    <div>
      <PageTitle title="Equipe" subtitle="Usuários do seu tenant, papéis e acessos" />

      <div className="mb-6 rounded-lg border border-line bg-surface p-4">
        <h2 className="mb-1 flex items-center gap-2 text-sm font-medium text-ink"><UserPlus size={16} /> Criar usuário</h2>
        <p className="mb-3 text-xs text-muted">Você define o e-mail e a senha; a pessoa já entra com eles. Não enviamos e-mail — passe as credenciais por um canal seguro.</p>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-5">
          <input placeholder="Nome" value={f.nome} onChange={(e) => setF({ ...f, nome: e.target.value })} className={inputCls} />
          <input placeholder="E-mail" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} className={inputCls} />
          <div className="relative">
            <input
              placeholder={`Senha (mín. ${SENHA_MIN})`}
              type={verSenha ? 'text' : 'password'}
              value={f.senha}
              onChange={(e) => setF({ ...f, senha: e.target.value })}
              className={`${inputCls} pr-9`}
            />
            <button type="button" onClick={() => setVerSenha((v) => !v)} title={verSenha ? 'Ocultar' : 'Mostrar'} className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-ink">
              {verSenha ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
          <select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })} className={inputCls}>
            {roles.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          <button onClick={criar} disabled={busy} className="rounded bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60">
            {busy ? 'Criando...' : 'Criar usuário'}
          </button>
        </div>
        <button type="button" onClick={() => { setF((s) => ({ ...s, senha: gerarSenha() })); setVerSenha(true); }} className="mt-2 text-xs font-medium text-primary hover:underline">
          Gerar senha segura
        </button>
        {msg && <p className="mt-2 text-sm text-primary">{msg}</p>}
      </div>

      <div className="overflow-hidden rounded-lg border border-line bg-surface">
        <div className="w-full overflow-x-auto"><table className="w-full min-w-[640px] text-sm">
          <thead className="border-b border-line bg-canvas text-left text-xs uppercase text-muted">
            <tr>
              <th className="px-4 py-3 font-medium">Usuário</th>
              <th className="px-4 py-3 font-medium">Papel</th>
              <th className="px-4 py-3 font-medium">Carteira</th>
              <th className="px-4 py-3 font-medium" title="Vínculo com o chat do NX: ID do usuário lá e fila pessoal (opcional)">No NX</th>
              <th className="px-4 py-3 font-medium">Situação</th>
              <th className="px-4 py-3 font-medium">Status</th>
              <th className="px-4 py-3 font-medium text-right">Ações</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className="border-b border-line last:border-0">
                <td className="px-4 py-3">
                  <div className="font-medium text-ink">{u.nome}</div>
                  <div className="text-xs text-muted">{u.email}</div>
                </td>
                <td className="px-4 py-3">
                  <select value={u.role} onChange={(e) => mudarPapel(u.id, e.target.value)} disabled={u.role === 'OWNER'} className="rounded border border-line px-2 py-1 text-xs outline-none focus:border-primary disabled:opacity-60">
                    {roles.map((r) => <option key={r} value={r}>{r}</option>)}
                  </select>
                </td>
                <td className="px-4 py-3">
                  {PAPEIS_COM_CARTEIRA.has(u.role) ? (
                    carteiras.length > 0 ? (
                      <select value={u.carteiraId ?? ''} onChange={(e) => mudarCarteira(u.id, e.target.value)} className="rounded border border-line px-2 py-1 text-xs outline-none focus:border-primary">
                        <option value="">Sem restrição (vê tudo)</option>
                        {carteiras.map((c) => <option key={c.id} value={c.id}>{c.nome} (D+{c.diaMinimo})</option>)}
                      </select>
                    ) : (
                      <span className="text-xs text-muted">Nenhuma carteira criada — <Link href="/reguas" className="text-primary underline">crie em Réguas</Link></span>
                    )
                  ) : (
                    <span className="text-xs text-muted" title="Papéis administrativos veem a esteira inteira">vê tudo</span>
                  )}
                </td>
                <td className="px-4 py-3">
                  <VinculoNx u={u} onErro={setMsg} />
                </td>
                <td className="px-4 py-3 text-xs">
                  {u.semSenha ? (
                    <span className="text-warning">Sem senha — não consegue entrar</span>
                  ) : (
                    <span className="flex items-center gap-2 text-muted">
                      {u.emailVerify ? '✓ E-mail verificado' : 'E-mail não verificado'}
                      {u.twoFaEnabled && <span className="flex items-center gap-1 text-primary"><ShieldCheck size={13} /> 2FA</span>}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3">
                  <button onClick={() => toggleAtivo(u)} disabled={u.role === 'OWNER'} className={`rounded-full px-2.5 py-1 text-xs font-medium disabled:opacity-60 ${u.ativo ? 'bg-success-tint text-[#0F6E56]' : 'bg-danger-tint text-[#A32D2D]'}`}>
                    {u.ativo ? 'Ativo' : 'Inativo'}
                  </button>
                </td>
                <td className="px-4 py-3 text-right">
                  <TelasBotao u={u} onSalvo={load} />
                  <button onClick={() => setSenhaDe(u)} className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs ${u.semSenha ? 'border-primary/40 bg-primary-tint font-medium text-primary' : 'border-line text-muted hover:bg-canvas hover:text-primary'}`}>
                    <KeyRound size={13} /> {u.semSenha ? 'Definir senha' : 'Trocar senha'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>

      {senhaDe && <SenhaModal user={senhaDe} onClose={() => setSenhaDe(null)} onSaved={(m) => { setSenhaDe(null); setMsg(m); load(); }} />}
    </div>
  );
}

function SenhaModal({ user, onClose, onSaved }: { user: User; onClose: () => void; onSaved: (msg: string) => void }) {
  const [senha, setSenha] = useState('');
  const [ver, setVer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  async function salvar() {
    if (senha.length < SENHA_MIN) return setMsg(`A senha precisa ter no mínimo ${SENHA_MIN} caracteres.`);
    setBusy(true); setMsg('');
    try {
      await api(`/usuarios/${user.id}/senha`, { method: 'PATCH', body: { senha } });
      onSaved(`✓ Senha definida para ${user.nome}. Passe a nova senha para ele.`);
    } catch (e) { setMsg(e instanceof Error ? e.message : 'Erro'); setBusy(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-sm rounded-lg bg-surface p-6 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">{user.semSenha ? 'Definir senha' : 'Trocar senha'}</h2>
          <button onClick={onClose} className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
        </div>
        <p className="mb-4 text-sm text-muted">{user.nome} · {user.email}</p>

        <label className="mb-2 block text-sm"><span className="mb-1 block text-xs text-muted">Nova senha (mín. {SENHA_MIN})</span>
          <div className="relative">
            <input type={ver ? 'text' : 'password'} value={senha} onChange={(e) => setSenha(e.target.value)} className={`${inputCls} pr-9`} />
            <button type="button" onClick={() => setVer((v) => !v)} className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-ink">
              {ver ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
        </label>
        <button type="button" onClick={() => { setSenha(gerarSenha()); setVer(true); }} className="mb-4 text-xs font-medium text-primary hover:underline">Gerar senha segura</button>

        {msg && <p className="mb-2 text-sm text-danger">{msg}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded border border-line px-4 py-2 text-sm hover:bg-canvas">Cancelar</button>
          <button onClick={salvar} disabled={busy} className="rounded bg-primary px-5 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60">{busy ? 'Salvando...' : 'Salvar senha'}</button>
        </div>
        <p className="mt-3 text-xs text-muted">A pessoa entra com o e-mail acima e esta senha. Passe por um canal seguro.</p>
      </div>
    </div>
  );
}

/**
 * Vínculo com o NX: ID do usuário lá (a conversa dele no chat vira contato manual
 * dele no NX Cobranças) e fila pessoal (respostas dos clientes de quem ele é responsável).
 */
function VinculoNx({ u, onErro }: { u: User; onErro: (m: string) => void }) {
  const [userId, setUserId] = useState(u.nxUserId ? String(u.nxUserId) : '');
  const [fila, setFila] = useState(u.nxQueueId ? String(u.nxQueueId) : '');
  const [salvo, setSalvo] = useState(false);
  async function salvar() {
    if (userId === (u.nxUserId ? String(u.nxUserId) : '') && fila === (u.nxQueueId ? String(u.nxQueueId) : '')) return;
    try {
      await api(`/usuarios/${u.id}/nx`, { method: 'PATCH', body: { nxUserId: userId || null, nxQueueId: fila || null } });
      u.nxUserId = userId ? Number(userId) : null;
      u.nxQueueId = fila ? Number(fila) : null;
      setSalvo(true); setTimeout(() => setSalvo(false), 1500);
    } catch (e) { onErro(e instanceof Error ? e.message : 'Erro ao salvar o vínculo com o NX'); }
  }
  const cls = 'w-16 rounded border border-line px-2 py-1 text-xs outline-none focus:border-primary';
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted">
      <label className="flex items-center gap-1" title="ID do usuário no NX">ID <input inputMode="numeric" value={userId} onChange={(e) => setUserId(e.target.value.replace(/\D/g, ''))} onBlur={salvar} placeholder="—" aria-label={`ID no NX de ${u.nome}`} className={cls} /></label>
      <label className="flex items-center gap-1" title="Fila pessoal no NX (opcional)">fila <input inputMode="numeric" value={fila} onChange={(e) => setFila(e.target.value.replace(/\D/g, ''))} onBlur={salvar} placeholder="—" aria-label={`Fila pessoal no NX de ${u.nome}`} className={cls} /></label>
      {salvo && <span className="text-primary">✓</span>}
    </div>
  );
}

interface Catalogo { telas: { chave: string; nome: string }[]; padrao: Record<string, string[]> }

/**
 * Quais telas a pessoa vê. Sem personalizar, vale o padrão do papel (operador:
 * só o que é dele — painel, clientes, esteira e disparos próprios).
 */
function TelasBotao({ u, onSalvo }: { u: User; onSalvo: () => void }) {
  const [aberto, setAberto] = useState(false);
  const [cat, setCat] = useState<Catalogo | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set(u.telas ?? []));
  const [erro, setErro] = useState('');
  const [busy, setBusy] = useState(false);
  if (u.role === 'OWNER') return null;

  async function abrir() {
    setAberto(true); setSel(new Set(u.telas ?? [])); setErro('');
    if (!cat) api<Catalogo>('/usuarios/telas').then(setCat).catch(() => {});
  }
  async function salvar(telas: string[] | null) {
    setBusy(true); setErro('');
    try { await api(`/usuarios/${u.id}/telas`, { method: 'PATCH', body: { telas } }); setAberto(false); onSalvo(); }
    catch (e) { setErro(e instanceof Error ? e.message : 'Erro'); }
    finally { setBusy(false); }
  }
  const padrao = cat?.padrao[u.role] ?? [];

  return (
    <>
      <button onClick={abrir} title="Escolher o que esta pessoa vê" className="mr-2 inline-flex items-center gap-1.5 rounded border border-line px-2.5 py-1 text-xs text-muted hover:bg-canvas hover:text-primary">
        Telas{u.telasCustom ? ' · personalizado' : ''}
      </button>
      {aberto && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 text-left" onMouseDown={(e) => { if (e.target === e.currentTarget) setAberto(false); }}>
          <div className="w-full max-w-md rounded-lg bg-surface p-5 shadow-lg">
            <div className="mb-1 flex items-center justify-between">
              <h2 className="text-lg font-semibold text-ink">O que {u.nome} vê</h2>
              <button onClick={() => setAberto(false)} aria-label="Fechar" className="rounded p-1 text-muted hover:bg-canvas"><X size={18} /></button>
            </div>
            <p className="mb-3 text-xs text-muted">
              Marque as telas liberadas. Operador e leitura, mesmo com a tela liberada, continuam vendo em Clientes e Disparos só o que é deles.
              Meu perfil e a Central de Ajuda aparecem sempre.
            </p>
            {!cat ? <p className="text-sm text-muted">Carregando…</p> : (
              <div className="grid grid-cols-2 gap-1.5">
                {cat.telas.map((t) => (
                  <label key={t.chave} className="flex items-center gap-2 rounded border border-line px-2 py-1.5 text-sm">
                    <input type="checkbox" checked={sel.has(t.chave)} onChange={() => setSel((s) => { const n = new Set(s); if (n.has(t.chave)) n.delete(t.chave); else n.add(t.chave); return n; })} className="accent-primary" />
                    <span className="text-ink">{t.nome}</span>
                    {padrao.includes(t.chave) && <span className="ml-auto text-[10px] text-muted">padrão</span>}
                  </label>
                ))}
              </div>
            )}
            {erro && <p className="mt-2 text-sm text-danger">{erro}</p>}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <button onClick={() => salvar(null)} disabled={busy} className="text-xs font-medium text-primary underline disabled:opacity-60">Voltar ao padrão do papel ({u.role})</button>
              <div className="flex gap-2">
                <button onClick={() => setAberto(false)} className="rounded border border-line px-3 py-1.5 text-sm hover:bg-canvas">Cancelar</button>
                <button onClick={() => salvar([...sel])} disabled={busy} className="rounded bg-primary px-4 py-1.5 text-sm font-medium text-white disabled:opacity-60">Salvar</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
