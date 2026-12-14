import { Injectable } from '@nestjs/common';
import { prisma } from '@one-brain/db';

@Injectable()
export class PrismaService {
  readonly client = prisma;
}
