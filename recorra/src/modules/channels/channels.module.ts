import { Module } from '@nestjs/common';
import { ChannelFactory } from './channel.factory';
import { TemplatesService } from './templates.service';
import { TemplatesController } from './templates.controller';
import { ConnectionsService } from './connections.service';
import { ConnectionsController } from './connections.controller';
import { EmailTemplatesService } from './email-templates.service';
import { EmailTemplatesController } from './email-templates.controller';
import { CidadeEnvioService } from './cidade-envio.service';

@Module({
  controllers: [TemplatesController, ConnectionsController, EmailTemplatesController],
  providers: [ChannelFactory, TemplatesService, ConnectionsService, EmailTemplatesService, CidadeEnvioService],
  exports: [ChannelFactory, CidadeEnvioService],
})
export class ChannelsModule {}
