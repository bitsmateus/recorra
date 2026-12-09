import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength, MinLength, ValidateNested } from 'class-validator';

export class CidadeEnvioDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  cidade!: string;

  // null/vazio = número padrão (o da etapa da régua ou da campanha).
  @IsOptional()
  @IsString()
  channelAccountId?: string | null;

  // false = disparos automáticos desligados para a cidade.
  @IsBoolean()
  disparosAtivos!: boolean;
}

/** Disparos por cidade (guardado em Tenant.config.disparosPorCidade). */
export class DisparosPorCidadeDto {
  @IsOptional()
  @IsBoolean()
  ativo?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => CidadeEnvioDto)
  cidades?: CidadeEnvioDto[];
}
