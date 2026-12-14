import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../../infra/prisma/prisma.module.js';
import { KnowledgeController } from './knowledge.controller.js';
import { KnowledgeService } from './knowledge.service.js';
import { UploadService } from './upload/upload.service.js';
import { FolderController } from './folders/folder.controller.js';
import { FolderService } from './folders/folder.service.js';
import { SkillImportController } from './import/import.controller.js';
import { SkillImportService } from './import/import.service.js';

@Module({
  imports: [AuthModule, PrismaModule],
  controllers: [KnowledgeController, FolderController, SkillImportController],
  providers: [KnowledgeService, UploadService, FolderService, SkillImportService],
})
export class KnowledgeModule {}
