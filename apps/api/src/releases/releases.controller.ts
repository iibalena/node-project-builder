import { Body, Controller, Post } from '@nestjs/common';
import { ReleasesService } from './releases.service';
import { CreateReleaseDto } from './dto/create-release.dto';

@Controller('releases')
export class ReleasesController {
  constructor(private readonly releasesService: ReleasesService) {}

  // POST /releases { repoId, target: 'production'|'internal', version?, releaseNotes? }
  @Post()
  async create(@Body() body: CreateReleaseDto) {
    return this.releasesService.create(body);
  }
}
