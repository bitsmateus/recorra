import { z } from 'zod';

// Este módulo valida o ambiente já no import — ou seja, antes do
// `ConfigModule.forRoot()` do Nest chegar a rodar. Sem carregar o .env aqui, um
// `npm run start:dev` recém-clonado morre em "Variáveis de ambiente inválidas"
// mesmo com o .env no lugar. Em produção não há .env e as variáveis já vêm do
// ambiente: o erro é esperado e ignorado. `loadEnvFile` não sobrescreve o que já
// está definido, então o ambiente real sempre vence.
try {
  process.loadEnvFile();
} catch {
  /* sem .env: segue com as variáveis do ambiente */
}

/**
 * Validação das variáveis de ambiente com Zod.
 * Falha rápido no boot se algo obrigatório estiver faltando.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),

  JWT_SECRET: z
    .string()
    .min(32, 'JWT_SECRET precisa ter no mínimo 32 caracteres')
    .refine((v) => !v.startsWith('troque-isto'), 'JWT_SECRET ainda é o placeholder do .env.example — gere um segredo real'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('30d'),
  ENCRYPTION_KEY: z
    .string()
    .min(32, 'ENCRYPTION_KEY inválida (use base64 de 32 bytes: openssl rand -base64 32)')
    .refine((v) => !v.startsWith('troque-isto'), 'ENCRYPTION_KEY ainda é o placeholder do .env.example — gere uma chave real'),
  // Chave antiga durante a rotação (fallback de decifragem). Remover após re-cifrar tudo.
  ENCRYPTION_KEY_OLD: z.string().optional(),

  // Ativa a aplicação da RLS por requisição (2ª barreira de isolamento).
  // Mantenha `false` até rodar prisma/rls-strict.sql e validar (ver R-03 no SECURITY_AUDIT.md).
  RLS_ENFORCED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),

  APP_URL: z.string().url().default('http://localhost:3000'),
  FRONTEND_URL: z.string().url().default('http://localhost:3001'),

  LOG_LEVEL: z.string().default('info'),
  SENTRY_DSN: z.string().optional(),

  // E-mail transacional da plataforma (verificação/convite)
  RESEND_API_KEY: z.string().optional(),
  MAIL_FROM: z.string().default('NX Cobranças <no-reply@recorra.com.br>'),

  // Google SSO (opcional)
  GOOGLE_CLIENT_ID: z.string().optional(),

  // Servidores globais de WhatsApp não-oficial (fornecidos pela plataforma)
  EVOLUTION_API_URL: z.string().optional(),
  EVOLUTION_API_KEY: z.string().optional(),
  UAZAPI_API_URL: z.string().optional(),
  UAZAPI_API_KEY: z.string().optional(),

  // IA (assistente de régua e de mensagem)
  OPENAI_API_KEY: z.string().optional(),
  AI_MODEL: z.string().default('gpt-4o-mini'),
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | null = null;

export function loadEnv(): Env {
  if (cached) return cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    // eslint-disable-next-line no-console
    console.error('❌ Variáveis de ambiente inválidas:', parsed.error.flatten().fieldErrors);
    throw new Error('Configuração de ambiente inválida');
  }
  cached = parsed.data;
  return cached;
}

export const env = loadEnv();
