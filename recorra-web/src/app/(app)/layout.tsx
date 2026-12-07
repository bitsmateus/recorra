'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { LayoutDashboard, Users, Plug, LogOut, CreditCard, GitBranch, UserCog, Send, BarChart3, Gauge, HelpCircle, Megaphone, Radio, Mail, MessageSquare, Eraser, Moon, Sun, Columns3, KeyRound, CircleUserRound, Pin, PinOff, Settings, LayoutGrid } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Logo } from '@/components/Logo';
import { api, getToken, logout } from '@/lib/api';
import { APP_VERSION } from '@/lib/version';

type Item = { href: string; label: string; icon: LucideIcon; tela?: string };
type Grupo = { label: string; icon: LucideIcon; items: Item[] };

/** Cada item tem a sua "tela": só aparece para quem a tem liberada (Equipe → Telas;
 *  sem escolha, vale o padrão do papel — operador vê só o que é dele). A API confere de novo. */
const grupos: Grupo[] = [
  { label: 'Início', icon: LayoutDashboard, items: [
    { href: '/dashboard', label: 'Dashboard', icon: LayoutDashboard, tela: 'dashboard' },
  ] },
  { label: 'Cobrança', icon: CreditCard, items: [
    { href: '/clientes', label: 'Clientes', icon: Users, tela: 'clientes' },
    { href: '/cobrancas', label: 'Cobranças', icon: CreditCard, tela: 'cobrancas' },
  ] },
  { label: 'Comunicação', icon: Megaphone, items: [
    { href: '/campanhas', label: 'Campanhas', icon: Megaphone, tela: 'campanhas' },
    { href: '/disparos', label: 'Disparos', icon: Send, tela: 'disparos' },
    { href: '/reguas', label: 'Réguas', icon: GitBranch, tela: 'reguas' },
    { href: '/andamento', label: 'Esteira', icon: Columns3, tela: 'esteira' },
  ] },
  { label: 'Análises', icon: BarChart3, items: [
    { href: '/relatorios', label: 'Relatórios', icon: BarChart3, tela: 'relatorios' },
  ] },
  { label: 'Configurações', icon: Settings, items: [
    { href: '/integracoes', label: 'Integrações', icon: Plug, tela: 'integracoes' },
    { href: '/canais', label: 'Canais', icon: Radio, tela: 'canais' },
    { href: '/templates', label: 'Templates WhatsApp', icon: MessageSquare, tela: 'templates' },
    { href: '/modelos-email', label: 'Modelos de e-mail', icon: Mail, tela: 'modelos-email' },
    { href: '/equipe', label: 'Equipe', icon: UserCog, tela: 'equipe' },
    { href: '/api-tokens', label: 'API', icon: KeyRound, tela: 'api' },
    { href: '/plano', label: 'Plano', icon: Gauge, tela: 'plano' },
  ] },
  { label: 'Ajuda', icon: HelpCircle, items: [
    { href: '/ajuda', label: 'Central de Ajuda', icon: HelpCircle },
  ] },
];

/** Telas do dia a dia: ficam na cápsula central do topo. Configurações e Ajuda vão no dock. */
const NAV_PRINCIPAL = ['Início', 'Cobrança', 'Comunicação', 'Análises'];

type Popover = 'todas' | 'config' | 'conta' | null;
type Me = { telas: string[]; nome?: string; email?: string; tenant?: { nome?: string } };

function iniciais(nome?: string) {
  if (!nome) return '•';
  const p = nome.trim().split(/\s+/);
  return ((p[0]?.[0] ?? '') + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase();
}

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [escuro, setEscuro] = useState(true);
  const [me, setMe] = useState<Me | null>(null);
  const [aberto, setAberto] = useState<Popover>(null);
  // Itens fixados no dock (preferência deste navegador).
  const [fixados, setFixados] = useState<string[]>([]);
  useEffect(() => {
    try { const v = JSON.parse(localStorage.getItem('recorra_menu_fixados') ?? '[]'); if (Array.isArray(v)) setFixados(v.filter((x) => typeof x === 'string')); } catch { /* sem preferências */ }
  }, []);
  function alternarFixado(href: string) {
    setFixados((atual) => {
      const prox = atual.includes(href) ? atual.filter((h) => h !== href) : [...atual, href];
      try { localStorage.setItem('recorra_menu_fixados', JSON.stringify(prox)); } catch { /* ignora */ }
      return prox;
    });
  }

  useEffect(() => {
    if (!getToken()) router.replace('/login');
    else {
      // O tema já foi aplicado pelo script inline do layout raiz; aqui só espelhamos.
      setEscuro(document.documentElement.classList.contains('dark'));
      setReady(true);
    }
  }, [router]);

  // Telas liberadas para quem está logado (lidas do servidor: mudar em Equipe vale no próximo carregamento).
  useEffect(() => {
    if (!ready) return;
    api<Me>('/usuarios/me').then(setMe).catch(() => setMe({ telas: [] }));
  }, [ready]);
  const telas = me?.telas ?? null;

  // Tela não liberada digitada direto na barra: leva para a primeira liberada.
  useEffect(() => {
    if (!telas) return;
    const todos = grupos.flatMap((g) => g.items);
    const item = todos.find((it) => pathname.startsWith(it.href));
    if (item?.tela && !telas.includes(item.tela)) {
      const destino = todos.find((it) => !it.tela || telas.includes(it.tela));
      router.replace(destino?.href ?? '/perfil');
    }
  }, [telas, pathname, router]);

  // Fecha menus ao navegar.
  useEffect(() => { setAberto(null); }, [pathname]);
  // Esc fecha menus.
  useEffect(() => {
    const fn = (e: KeyboardEvent) => { if (e.key === 'Escape') setAberto(null); };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, []);

  const visivel = (it: Item) => !it.tela || (telas !== null && telas.includes(it.tela));
  const principais = grupos.filter((g) => NAV_PRINCIPAL.includes(g.label)).flatMap((g) => g.items).filter(visivel);
  const configItens = (grupos.find((g) => g.label === 'Configurações')?.items ?? []).filter(visivel);
  const todosItens = grupos.flatMap((g) => g.items).filter(visivel);
  const itensFixados = fixados.map((h) => todosItens.find((it) => it.href === h)).filter(Boolean) as Item[];

  // Cápsula deslizante sob o item ativo da navegação principal.
  const navRef = useRef<HTMLDivElement>(null);
  const [indicador, setIndicador] = useState<{ left: number; width: number } | null>(null);
  const ativoPrincipal = principais.find((it) => pathname.startsWith(it.href))?.href;
  useLayoutEffect(() => {
    const medir = () => {
      const el = navRef.current?.querySelector<HTMLElement>('[data-ativo="1"]');
      setIndicador(el ? { left: el.offsetLeft, width: el.offsetWidth } : null);
      el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    medir();
    window.addEventListener('resize', medir);
    return () => window.removeEventListener('resize', medir);
  }, [ativoPrincipal, principais.length, ready]);

  if (!ready) return null;

  async function sair() {
    await logout(); // revoga o refresh no servidor, não só no navegador
    router.replace('/login');
  }

  function alternarTema() {
    setEscuro((atual) => {
      const proximo = !atual;
      document.documentElement.classList.toggle('dark', proximo);
      localStorage.setItem('recorra_tema', proximo ? 'dark' : 'light');
      return proximo;
    });
  }

  async function limparCache() {
    if (!window.confirm('Limpar o cache e as preferências locais do NX Cobranças? Sua sessão será mantida.')) return;
    const token = localStorage.getItem('recorra_token');
    const refresh = localStorage.getItem('recorra_refresh');
    localStorage.clear();
    sessionStorage.clear();
    if (token) localStorage.setItem('recorra_token', token);
    if (refresh) localStorage.setItem('recorra_refresh', refresh);
    if ('caches' in window) {
      const nomes = await caches.keys();
      await Promise.all(nomes.map((nome) => caches.delete(nome)));
    }
    window.location.reload();
  }

  const alternar = (p: Popover) => setAberto((a) => (a === p ? null : p));
  const ativo = (href: string) => pathname.startsWith(href);

  /** Botão redondo do dock, com dica ao passar o mouse. */
  const dockBtn = (opts: { label: string; icon: LucideIcon; href?: string; onClick?: () => void; on?: boolean; key?: string }) => {
    const Icon = opts.icon;
    const cls = `group relative grid h-10 w-10 shrink-0 place-items-center rounded-full transition duration-300 ease-glass ${opts.on ? 'bg-pill text-pill-on' : 'text-muted hover:bg-canvas hover:text-ink'}`;
    // Com um menu aberto a dica some: o balão cobria o primeiro item do painel.
    const dica = aberto ? null : (
      <span className="pointer-events-none absolute left-full top-1/2 z-50 ml-3 hidden -translate-y-1/2 whitespace-nowrap rounded-full bg-pill px-3 py-1 text-xs font-medium text-pill-on opacity-0 shadow-lg transition group-hover:opacity-100 md:block">{opts.label}</span>
    );
    return opts.href ? (
      <Link key={opts.key ?? opts.href} href={opts.href} aria-label={opts.label} className={cls}><Icon size={18} strokeWidth={1.8} />{dica}</Link>
    ) : (
      <button key={opts.key ?? opts.label} type="button" onClick={opts.onClick} aria-label={opts.label} aria-expanded={opts.on} className={cls}><Icon size={18} strokeWidth={1.8} />{dica}</button>
    );
  };

  /** Linha de menu flutuante, com alfinete para fixar no dock. */
  const linhaMenu = (it: Item) => {
    const Icon = it.icon;
    const fixo = fixados.includes(it.href);
    return (
      <div key={it.href} className="group flex items-center gap-1">
        <Link href={it.href} className={`flex flex-1 items-center gap-3 rounded-full px-3 py-2 text-sm transition ${ativo(it.href) ? 'bg-pill font-medium text-pill-on' : 'text-ink hover:bg-canvas'}`}>
          <Icon size={16} strokeWidth={1.8} /> {it.label}
        </Link>
        <button type="button" onClick={() => alternarFixado(it.href)} title={fixo ? 'Tirar do dock' : 'Fixar no dock'} aria-label={fixo ? `Tirar ${it.label} do dock` : `Fixar ${it.label} no dock`}
          className={`grid h-8 w-8 place-items-center rounded-full transition ${fixo ? 'text-primary' : 'text-muted opacity-0 hover:bg-canvas hover:text-ink focus:opacity-100 group-hover:opacity-100'}`}>
          {fixo ? <PinOff size={14} /> : <Pin size={14} />}
        </button>
      </div>
    );
  };

  const painel = 'rounded-[22px] border border-line p-2 shadow-[var(--shadow-pop)]';
  const painelStyle: React.CSSProperties = { background: 'var(--surface-solid)' };

  return (
    // Shell de altura fixa: só o <main> rola; topo e dock ficam sempre visíveis.
    <div className="relative flex h-screen flex-col overflow-hidden print:h-auto print:overflow-visible">
      {/* ---------------- Topbar ---------------- */}
      <header className="z-30 shrink-0 px-4 pt-4 sm:px-6 md:pl-[104px] md:pr-8 print:hidden">
        <div className="mx-auto flex max-w-[1840px] flex-wrap items-center gap-3 xl:flex-nowrap">
          <Link href="/dashboard" className="flex shrink-0 items-baseline gap-2">
            <Logo size={26} />
            <span className="rounded-full border border-line px-1.5 py-0.5 text-[10px] font-semibold text-muted">v{APP_VERSION}</span>
          </Link>

          {/* Cápsula de navegação: no centro no desktop largo, numa linha própria abaixo de 1280px */}
          <nav aria-label="Navegação principal" className="order-3 w-full xl:order-none xl:flex xl:w-auto xl:flex-1 xl:justify-center">
            <div ref={navRef} className="glass relative flex max-w-full gap-0.5 overflow-x-auto rounded-full p-1 [scrollbar-width:none] xl:w-auto">
              {indicador && (
                <span aria-hidden="true" className="absolute top-1 h-[calc(100%-8px)] rounded-full bg-pill shadow-sm transition-all duration-500 ease-glass"
                  style={{ left: indicador.left, width: indicador.width }} />
              )}
              {principais.map((it) => {
                const on = ativoPrincipal === it.href;
                return (
                  <Link key={it.href} href={it.href} data-ativo={on ? '1' : undefined} aria-current={on ? 'page' : undefined}
                    className={`relative z-10 shrink-0 whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold transition-colors duration-300 ${on ? 'text-pill-on' : 'text-muted hover:text-ink'}`}>
                    {it.label}
                  </Link>
                );
              })}
            </div>
          </nav>

          {/* Ações à direita */}
          <div className="relative ml-auto flex shrink-0 items-center gap-2">
            <Link href="/ajuda" aria-label="Central de Ajuda" title="Central de Ajuda" className="glass grid h-10 w-10 place-items-center rounded-full text-ink transition hover:scale-105">
              <HelpCircle size={17} strokeWidth={1.8} />
            </Link>
            <button type="button" onClick={() => alternar('conta')} aria-label="Menu da conta" aria-expanded={aberto === 'conta'}
              className="grid h-10 w-10 place-items-center rounded-full bg-accent text-sm font-bold text-accent-on ring-2 ring-white/20 transition hover:scale-105">
              {iniciais(me?.nome)}
            </button>
            {aberto === 'conta' && (
              <div className={`absolute right-0 top-12 z-50 w-64 ${painel}`} style={painelStyle}>
                <div className="px-3 pb-2 pt-1">
                  <div className="truncate text-sm font-semibold text-ink">{me?.nome ?? '—'}</div>
                  <div className="truncate text-xs text-muted">{me?.email}</div>
                  {me?.tenant?.nome && <div className="mt-1 truncate text-xs text-muted">{me.tenant.nome}</div>}
                </div>
                <div className="my-1 h-px bg-line" />
                <Link href="/perfil" className="flex items-center gap-3 rounded-full px-3 py-2 text-sm text-ink hover:bg-canvas"><CircleUserRound size={16} /> Meu perfil</Link>
                <button type="button" onClick={limparCache} className="flex w-full items-center gap-3 rounded-full px-3 py-2 text-sm text-ink hover:bg-canvas"><Eraser size={16} /> Limpar cache</button>
                <div className="my-1 h-px bg-line" />
                <button type="button" onClick={sair} className="flex w-full items-center gap-3 rounded-full px-3 py-2 text-sm text-danger hover:bg-danger-tint"><LogOut size={16} /> Sair</button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* ---------------- Dock (vertical à esquerda no desktop, barra inferior no celular) ---------------- */}
      <aside aria-label="Atalhos"
        className="glass fixed bottom-3 left-1/2 z-40 flex -translate-x-1/2 items-center gap-1 rounded-full p-1.5 md:bottom-auto md:left-5 md:top-1/2 md:-translate-x-0 md:-translate-y-1/2 md:flex-col md:p-2.5 print:hidden"
        style={{ background: 'var(--dock)' }}>
        {dockBtn({ label: 'Todas as telas', icon: LayoutGrid, onClick: () => alternar('todas'), on: aberto === 'todas' })}
        {itensFixados.length > 0 && <span className="mx-0.5 h-6 w-px bg-line md:mx-0 md:my-1 md:h-px md:w-6" />}
        {itensFixados.slice(0, 6).map((it) => dockBtn({ label: it.label, icon: it.icon, href: it.href, on: ativo(it.href), key: `fix-${it.href}` }))}
        <span className="mx-0.5 h-6 w-px bg-line md:mx-0 md:my-1 md:h-px md:w-6" />
        {configItens.length > 0 && dockBtn({ label: 'Configurações', icon: Settings, onClick: () => alternar('config'), on: aberto === 'config' || configItens.some((it) => ativo(it.href)) })}
        {dockBtn({ label: 'Meu perfil', icon: CircleUserRound, href: '/perfil', on: ativo('/perfil') })}
        {dockBtn({ label: escuro ? 'Modo claro' : 'Modo escuro', icon: escuro ? Sun : Moon, onClick: alternarTema })}

        {aberto === 'todas' && (
          <div className={`absolute bottom-full left-1/2 mb-3 w-[min(92vw,320px)] -translate-x-1/2 md:bottom-auto md:left-full md:top-1/2 md:mb-0 md:ml-4 md:translate-x-0 md:-translate-y-1/2 ${painel}`} style={painelStyle}>
            <div className="max-h-[70vh] overflow-y-auto">
              {grupos.map((g) => ({ ...g, items: g.items.filter(visivel) })).filter((g) => g.items.length > 0).map((g) => (
                <div key={g.label} className="mb-1">
                  <div className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-muted">{g.label}</div>
                  {g.items.map(linhaMenu)}
                </div>
              ))}
            </div>
            <p className="px-3 pb-1 pt-2 text-[11px] text-muted">Use o alfinete para fixar uma tela no dock.</p>
          </div>
        )}
        {aberto === 'config' && (
          <div className={`absolute bottom-full left-1/2 mb-3 w-[min(92vw,300px)] -translate-x-1/2 md:bottom-auto md:left-full md:top-1/2 md:mb-0 md:ml-4 md:translate-x-0 md:-translate-y-1/2 ${painel}`} style={painelStyle}>
            <div className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-muted">Configurações</div>
            {configItens.map(linhaMenu)}
          </div>
        )}
      </aside>

      {/* Clique fora fecha menus */}
      {aberto && <div className="fixed inset-0 z-20" onClick={() => setAberto(null)} aria-hidden="true" />}

      <main className="min-h-0 min-w-0 flex-1 overflow-auto px-4 pb-28 pt-6 sm:px-6 md:pb-10 md:pl-[104px] md:pr-8 print:overflow-visible print:p-0">
        <div className="mx-auto max-w-[1840px]">{children}</div>
      </main>
    </div>
  );
}
