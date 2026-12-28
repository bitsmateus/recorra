import type { Request, Response } from 'express';
import { env } from '@/config/env';

/**
 * O refresh token (30 dias) vive num cookie httpOnly — fora do alcance de JS/XSS.
 * Só o access token (15 min) fica acessível ao frontend. `path` restringe o
 * envio aos endpoints de auth (login/refresh/logout), reduzindo a exposição.
 */
const NAME = 'recorra_rt';
const PATH = '/api/auth';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias (casa com JWT_REFRESH_TTL)

/**
 * Opções do cookie. Em produção o painel e a API ficam em domínios DIFERENTES
 * (ex.: cobranca.nxsystems.com.br → appapi.recorrai.com.br): é cross-site, e um
 * cookie SameSite=Lax nunca é enviado no fetch do painel. O refresh falhava e a
 * sessão caía a cada 15 min (vida do access token), pedindo login de novo.
 *
 * Por isso, em produção: SameSite=None + Secure (exigido pelo None) + Partitioned
 * (CHIPS). Partitioned guarda o cookie atrelado ao site do painel: ele só viaja
 * quando a página aberta é o painel, então outro site não consegue disparar o
 * refresh/logout com ele (sem CSRF) e o navegador não o trata como cookie de
 * rastreio de terceiros. Em dev (http://localhost:3001 → :3000) segue Lax, sem Secure.
 */
export function refreshCookieOpts(prod = env.NODE_ENV === 'production') {
  return prod
    ? { httpOnly: true, secure: true, sameSite: 'none' as const, partitioned: true, path: PATH }
    : { httpOnly: true, secure: false, sameSite: 'lax' as const, path: PATH };
}

export function setRefreshCookie(res: Response, token: string) {
  res.cookie(NAME, token, { ...refreshCookieOpts(), maxAge: MAX_AGE_MS });
}

/** Apagar exige os mesmos atributos (um cookie Partitioned só some com Partitioned). */
export function clearRefreshCookie(res: Response) {
  res.clearCookie(NAME, refreshCookieOpts());
}

/** Lê o refresh token do cookie (sem cookie-parser). */
export function readRefreshCookie(req: Request): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key === NAME) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}
