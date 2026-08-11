import { IsIn, IsInt, IsOptional, IsString, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class CreateReleaseDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  repoId: number;

  // 'production' -> track de producao (100%). 'internal' -> Teste interno.
  @IsIn(['production', 'internal'])
  target: 'production' | 'internal';

  // Opcional. Se omitido, auto-bump (versionCode = maior track + 1, versionName patch +1).
  // Formato pubspec: "1.0.7+1214".
  @IsOptional()
  @IsString()
  version?: string;

  // Opcional. Se omitido, auto-gera dos commits desde a ultima release.
  @IsOptional()
  @IsString()
  releaseNotes?: string;
}
