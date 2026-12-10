-- Momento da rotação do refresh token: permite reapresentá-lo por alguns segundos
-- (resposta perdida / abas renovando juntas) sem derrubar a sessão.
ALTER TABLE "refresh_tokens" ADD COLUMN "rotacionadoEm" TIMESTAMP(3);
