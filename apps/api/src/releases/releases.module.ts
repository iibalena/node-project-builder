import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RepoEntity } from '../../../shared/src/db/entities/repo.entity';
import { I18nModule } from '../../../shared/src/i18n/i18n.module';
import { GooglePlayPublisherService } from '../publications/google-play-publisher.service';
import { ReleasesController } from './releases.controller';
import { ReleasesService } from './releases.service';

@Module({
  imports: [I18nModule, TypeOrmModule.forFeature([RepoEntity])],
  controllers: [ReleasesController],
  providers: [ReleasesService, GooglePlayPublisherService],
})
export class ReleasesModule {}
