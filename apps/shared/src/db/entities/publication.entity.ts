import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from './base.entity';
import { BuildEntity } from './build.entity';
import { RepoEntity } from './repo.entity';

export enum PublicationPlatform {
  ANDROID = 'android',
  IOS = 'ios',
  BACKEND = 'backend',
}

export enum PublicationProvider {
  GOOGLE_PLAY = 'google-play',
  NETWORK_SHARE = 'network-share',
}

export enum PublicationDistributionType {
  INTERNAL_APP_SHARING = 'internal-app-sharing',
  TRACK = 'track',
  // Backend: o executavel e publicado numa pasta de rede, nao numa loja.
  ARTIFACT = 'artifact',
}

export enum PublicationStatus {
  PENDING = 'PENDING',
  SUCCESS = 'SUCCESS',
  FAILED = 'FAILED',
  SKIPPED = 'SKIPPED',
}

// Explicacao de uma entrega escrita para o time interno (atendimento, suporte,
// comercial), a partir do PR e da tarefa no rastreador.
export interface ChangeSummaryEntry {
  prNumber: number;
  titulo: string;
  descricao: string;
}

// Tarefa entregue numa release. `task` e o numero usado no dia a dia (vem do
// titulo ou da branch do PR); quando a convencao nao foi seguida fica null e
// sobra o PR como identificacao.
export interface ReleaseTask {
  task: string | null;
  prNumber: number;
  title: string;
  issueUrl: string | null;
}

@Index([
  'repositoryId',
  'platform',
  'distributionType',
  'track',
  'commitSha',
  'artifactHash',
])
@Entity({ name: 'publications' })
export class PublicationEntity extends BaseEntity {
  @Column({ name: 'build_id', type: 'integer' })
  @Index()
  buildId: number;

  @ManyToOne(() => BuildEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'build_id' })
  build: BuildEntity;

  @Column({ name: 'repository_id', type: 'integer' })
  @Index()
  repositoryId: number;

  @ManyToOne(() => RepoEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'repository_id' })
  repository: RepoEntity;

  @Column({ type: 'varchar', length: 20 })
  platform: PublicationPlatform;

  @Column({
    name: 'distribution_type',
    type: 'varchar',
    length: 40,
    default: PublicationDistributionType.TRACK,
  })
  distributionType: PublicationDistributionType;

  @Column({ type: 'varchar', length: 40, nullable: true })
  track: string | null;

  @Column({ name: 'commit_sha', type: 'varchar', length: 60 })
  commitSha: string;

  @Column({ name: 'artifact_hash', type: 'varchar', length: 128 })
  artifactHash: string;

  @Column({ name: 'version_code', type: 'integer', nullable: true })
  versionCode: number | null;

  @Column({ type: 'varchar', length: 40 })
  provider: PublicationProvider;

  @Column({ name: 'external_release_id', type: 'varchar', length: 255, nullable: true })
  externalReleaseId: string | null;

  @Column({ name: 'download_url', type: 'text', nullable: true })
  downloadUrl: string | null;

  @Column({ name: 'certificate_fingerprint', type: 'varchar', length: 255, nullable: true })
  certificateFingerprint: string | null;

  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt: Date | null;

  @Column({ type: 'varchar', length: 20 })
  status: PublicationStatus;

  @Column({ name: 'release_notes', type: 'text', nullable: true })
  releaseNotes: string | null;

  @Column({ name: 'error_message', type: 'text', nullable: true })
  errorMessage: string | null;

  @Column({ name: 'tasks', type: 'jsonb', nullable: true })
  tasks: ReleaseTask[] | null;

  // Versao do pubspec no commit publicado (ex.: "1.0.14+1222"). Guardada para o
  // painel de releases nao depender de consultar o GitHub a cada leitura.
  @Column({ name: 'version_name', type: 'varchar', length: 60, nullable: true })
  versionName: string | null;

  // Nome que o usuario ve no celular (android:label do manifest), nao o do repo.
  @Column({ name: 'app_name', type: 'varchar', length: 120, nullable: true })
  appName: string | null;

  // Null = notificacao nao se aplica (so releases de producao notificam).
  @Column({ name: 'email_sent', type: 'boolean', nullable: true })
  emailSent: boolean | null;

  @Column({ name: 'email_error', type: 'text', nullable: true })
  emailError: string | null;

  // Resumo por tarefa escrito para o time interno (e-mail), separado das notas
  // curtas que vao para a loja.
  @Column({ name: 'change_summary', type: 'jsonb', nullable: true })
  changeSummary: ChangeSummaryEntry[] | null;
}
