-- Conta da Meta (WABA) de cada template: permite separar os templates por número
-- quando o tenant tem mais de uma conta conectada. Preenchido na criação e na sincronização.
ALTER TABLE "whatsapp_templates" ADD COLUMN "wabaId" TEXT;

CREATE INDEX "whatsapp_templates_tenantId_wabaId_idx" ON "whatsapp_templates"("tenantId", "wabaId");
