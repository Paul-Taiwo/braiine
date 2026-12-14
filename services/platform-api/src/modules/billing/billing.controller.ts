import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Body, Controller, Get, Post, Headers, Req, UseGuards, UnauthorizedException } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { TenantGuard } from '../auth/guards/tenant.guard.js';
import type { RequestWithAuthContext } from '../auth/types/auth-request-context.js';
import { BillingService } from './billing.service.js';

@ApiTags('billing')
@Controller('billing')
export class BillingController {
  constructor(private readonly billingService: BillingService) {}

  @ApiOperation({ summary: 'Get plan details' })
  @ApiBearerAuth('access-token')
  @Get('plan')
  @UseGuards(JwtAuthGuard, TenantGuard)
  getPlan(@Req() req: RequestWithAuthContext) {
    return this.billingService.getPlan(req.sessionUser!.tenantId, req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Create checkout session', description: 'Returns LemonSqueezy checkout URL.' })
  @ApiBearerAuth('access-token')
  @Post('checkout-session')
  @UseGuards(JwtAuthGuard, TenantGuard)
  createCheckoutSession(@Req() req: RequestWithAuthContext, @Body() body: { variantId: string }) {
    return this.billingService.createCheckoutSession(req.sessionUser!.tenantId, body.variantId);
  }

  @ApiOperation({ summary: 'Create billing portal session' })
  @ApiBearerAuth('access-token')
  @Post('portal-session')
  @UseGuards(JwtAuthGuard, TenantGuard)
  createPortalSession(@Req() req: RequestWithAuthContext) {
    return this.billingService.createPortalSession(req.sessionUser!.tenantId);
  }

  @ApiOperation({ summary: 'LemonSqueezy webhook', description: 'Receives subscription events. Verified via HMAC.' })
  @Post('webhooks/lemonsqueezy')
  async handleWebhook(
    @Headers('x-signature') signature: string,
    @Body() body: Record<string, unknown>,
    @Req() req: { rawBody?: Buffer },
  ) {
    const rawBody = req.rawBody?.toString('utf8') ?? JSON.stringify(body);

    if (!signature || !this.billingService.verifyWebhookSignature(rawBody, signature)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }

    const eventName = (body.meta as Record<string, unknown>)?.event_name as string ?? '';
    const data = body.data as Record<string, unknown> ?? {};

    await this.billingService.handleWebhook(eventName, data);
    return { ok: true };
  }
}
