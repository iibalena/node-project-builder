import {
  IsBoolean,
  IsDefined,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
} from 'class-validator';
import { RepoType } from '../../../../shared/src/db/entities/repo-type.enum';

export class CreateRepoDto {
  @IsString()
  @IsNotEmpty()
  owner: string;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsDefined()
  @IsEnum(RepoType)
  type: RepoType;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  cloneUrl?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  defaultBranch?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  installCommand?: string | null;

  @IsOptional()
  @IsBoolean()
  useLegacyPeerDeps?: boolean;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  nodeVersion?: string | null;

  @IsOptional()
  @IsBoolean()
  playProductionReady?: boolean;

  @IsOptional()
  @IsString()
  playInternalTestingUrl?: string | null;

  @IsOptional()
  @IsString()
  androidKeystorePath?: string | null;

  @IsOptional()
  @IsString()
  androidKeystoreKeyAlias?: string | null;

  @IsOptional()
  @IsString()
  androidKeystoreStorePassword?: string | null;

  @IsOptional()
  @IsString()
  androidKeystoreKeyPassword?: string | null;

  @IsOptional()
  @IsString()
  sampleEnvPath?: string | null;
}
