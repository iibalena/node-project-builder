import { Body, Controller, Get, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { PublicationsService } from './publications.service';
import { PlanPublicationDto } from './dto/plan-publication.dto';
import { CreatePublicationDto } from './dto/create-publication.dto';
import { UpdatePublicationStatusDto } from './dto/update-publication-status.dto';
import { ListPublicationsDto } from './dto/list-publications.dto';
import { ListReleasesDto } from './dto/list-releases.dto';
import { ExecutePublicationDto } from './dto/execute-publication.dto';

@Controller('publications')
export class PublicationsController {
  constructor(private readonly publicationsService: PublicationsService) {}

  @Post('plan')
  async plan(@Body() body: PlanPublicationDto) {
    return this.publicationsService.plan(body);
  }

  @Post()
  async create(@Body() body: CreatePublicationDto) {
    return this.publicationsService.create(body);
  }

  @Post(':id/execute')
  async execute(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: ExecutePublicationDto,
  ) {
    return this.publicationsService.execute(id, body);
  }

  @Patch(':id/status')
  async updateStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: UpdatePublicationStatusDto,
  ) {
    return this.publicationsService.updateStatus(id, body);
  }

  // Chamado pelo runner apos build de master de backend publicar o executavel.
  @Post('artifact-release')
  async artifactRelease(
    @Body() body: { buildId: number; version?: string; artifactPath?: string },
  ) {
    return this.publicationsService.notifyArtifactRelease(body);
  }

  @Post(':id/resend-email')
  async resendEmail(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { to?: string[] },
  ) {
    return this.publicationsService.resendReleaseEmail(id, body?.to);
  }

  // Precisa vir antes do @Get() generico para nao ser capturado por ele.
  @Get('releases')
  async listReleases(@Query() query: ListReleasesDto) {
    return this.publicationsService.listReleases(query);
  }

  @Get()
  async list(@Query() query: ListPublicationsDto) {
    return this.publicationsService.list(query);
  }
}
