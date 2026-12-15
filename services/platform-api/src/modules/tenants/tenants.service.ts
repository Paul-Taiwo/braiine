import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { PLAN_LIMITS, trialEndDate } from '@one-brain/billing';
import { createTenant, deleteTenant } from '@one-brain/continuity-writes';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { EmailService } from '../auth/email/email.service.js';
import { inviteTemplate } from '../auth/email/templates/invite.js';

@Injectable()
export class TenantsService {
  private readonly logger = new Logger(TenantsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
  ) {}

  async createOrganization(userId: string, name: string): Promise<{ id: string; name: string }> {
    const tenantId = randomUUID();
    await this.prisma.client.$transaction(async (tx) => {
      await createTenant(tx, { id: tenantId, name, isPersonal: false, trialEndsAt: trialEndDate() });
      await tx.userTenantMembership.create({ data: { userId, tenantId, role: 'owner' } });
    });
    return { id: tenantId, name };
  }

  async renameOrganization(tenantId: string, actorId: string, name: string): Promise<{ ok: true }> {
    const membership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId: actorId, tenantId } },
    });
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      throw new ForbiddenException('Only owners and admins can rename the organization');
    }
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.isPersonal) {
      throw new BadRequestException('Cannot rename a personal workspace');
    }
    await this.prisma.client.tenant.update({ where: { id: tenantId }, data: { name } });
    return { ok: true };
  }

  async deleteOrganization(tenantId: string, actorId: string): Promise<{ ok: true }> {
    const membership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId: actorId, tenantId } },
    });
    if (!membership || membership.role !== 'owner') {
      throw new ForbiddenException('Only owners can delete the organization');
    }
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.isPersonal) {
      throw new BadRequestException('Cannot delete a personal workspace');
    }
    await this.prisma.client.$transaction((tx) => deleteTenant(tx, tenantId));
    return { ok: true };
  }

  async inviteMember(
    tenantId: string,
    invitedByUserId: string,
    email: string,
    role = 'member',
  ): Promise<{ inviteId: string }> {
    // Verify caller is owner/admin
    const callerMembership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId: invitedByUserId, tenantId } },
    });
    if (!callerMembership || !['owner', 'admin'].includes(callerMembership.role)) {
      throw new ForbiddenException('Only owners and admins can invite members');
    }

    const [memberCount, pendingInvites] = await Promise.all([
      this.prisma.client.userTenantMembership.count({ where: { tenantId } }),
      this.prisma.client.tenantInvite.count({
        where: { tenantId, acceptedAt: null, expiresAt: { gt: new Date() } },
      }),
    ]);
    if (memberCount + pendingInvites >= PLAN_LIMITS.team.maxSeats) {
      throw new BadRequestException(
        `SEAT_LIMIT_REACHED: this workspace is at its ${PLAN_LIMITS.team.maxSeats}-seat limit. Contact us about Enterprise for more seats.`,
      );
    }

    // Check target not already a member
    const existingUser = await this.prisma.client.user.findUnique({ where: { email } });
    if (existingUser) {
      const existingMembership = await this.prisma.client.userTenantMembership.findUnique({
        where: { userId_tenantId: { userId: existingUser.id, tenantId } },
      });
      if (existingMembership) throw new ConflictException('User is already a member');
    }

    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const inviteId = randomUUID();

    await this.prisma.client.tenantInvite.create({
      data: {
        id: inviteId,
        tenantId,
        invitedBy: invitedByUserId,
        email,
        role,
        tokenHash,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    // Send invite email (fire and forget)
    const [inviter, tenant] = await Promise.all([
      this.prisma.client.user.findUnique({ where: { id: invitedByUserId }, select: { name: true, email: true } }),
      this.prisma.client.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
    ]);

    const baseUrl = process.env.EMAIL_BASE_URL ?? 'http://localhost:3000';
    const acceptUrl = `${baseUrl}/accept-invite?token=${rawToken}`;
    const { subject, html, text } = inviteTemplate(
      inviter?.name ?? inviter?.email ?? 'A team member',
      tenant?.name ?? 'a workspace',
      acceptUrl,
    );

    this.emailService['send']({ to: email, subject, html, text }).catch((err: Error) => {
      this.logger.error('Failed to send invite email', err);
    });

    return { inviteId };
  }

  async listMembers(tenantId: string, requestingUserId: string) {
    const callerMembership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId: requestingUserId, tenantId } },
    });
    if (!callerMembership) throw new ForbiddenException('Not a member of this workspace');

    const memberships = await this.prisma.client.userTenantMembership.findMany({
      where: { tenantId },
      include: { user: { select: { id: true, email: true, name: true } } },
      orderBy: { createdAt: 'asc' },
    });

    const pendingInvites = await this.prisma.client.tenantInvite.findMany({
      where: { tenantId, acceptedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });

    return {
      members: memberships.map((m) => ({
        userId: m.user.id,
        email: m.user.email,
        name: m.user.name,
        role: m.role,
        joinedAt: m.createdAt.toISOString(),
      })),
      pendingInvites: pendingInvites.map((i) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        expiresAt: i.expiresAt.toISOString(),
        invitedBy: i.invitedBy,
      })),
    };
  }

  async removeMember(tenantId: string, ownerUserId: string, targetUserId: string) {
    const callerMembership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId: ownerUserId, tenantId } },
    });
    if (!callerMembership || callerMembership.role !== 'owner') {
      throw new ForbiddenException('Only owners can remove members');
    }

    // Prevent removing last owner
    if (targetUserId === ownerUserId) {
      const ownerCount = await this.prisma.client.userTenantMembership.count({
        where: { tenantId, role: 'owner' },
      });
      if (ownerCount <= 1) throw new BadRequestException('Cannot remove the last owner');
    }

    await this.prisma.client.$transaction(async (tx) => {
      await tx.userTenantMembership.delete({
        where: { userId_tenantId: { userId: targetUserId, tenantId } },
      });
      await tx.refreshToken.updateMany({
        where: { userId: targetUserId, tenantId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });

    return { ok: true };
  }

  async updateMemberRole(tenantId: string, callerUserId: string, targetUserId: string, newRole: string) {
    const callerMembership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId: callerUserId, tenantId } },
    });
    if (!callerMembership || !['owner', 'admin'].includes(callerMembership.role)) {
      throw new ForbiddenException('Only owners and admins can change roles');
    }

    if (!['owner', 'admin', 'member'].includes(newRole)) {
      throw new BadRequestException('Invalid role');
    }

    // Prevent demoting the last owner
    if (targetUserId === callerUserId && callerMembership.role === 'owner' && newRole !== 'owner') {
      const ownerCount = await this.prisma.client.userTenantMembership.count({
        where: { tenantId, role: 'owner' },
      });
      if (ownerCount <= 1) throw new BadRequestException('Cannot demote the last owner');
    }

    await this.prisma.client.userTenantMembership.update({
      where: { userId_tenantId: { userId: targetUserId, tenantId } },
      data: { role: newRole },
    });

    return { ok: true };
  }

  async revokeInvite(tenantId: string, callerUserId: string, inviteId: string) {
    const callerMembership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId: callerUserId, tenantId } },
    });
    if (!callerMembership || !['owner', 'admin'].includes(callerMembership.role)) {
      throw new ForbiddenException('Only owners and admins can revoke invites');
    }

    const invite = await this.prisma.client.tenantInvite.findFirst({
      where: { id: inviteId, tenantId, acceptedAt: null },
    });
    if (!invite) throw new BadRequestException('Invite not found or already accepted');

    await this.prisma.client.tenantInvite.delete({ where: { id: inviteId } });

    return { ok: true };
  }
}
