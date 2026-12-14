import { Injectable, BadRequestException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { configuredVariantIds, resolveEntitlement, tierForVariant } from '@one-brain/billing';
import { PrismaService } from '../../infra/prisma/prisma.service.js';

const LS_API_BASE = 'https://api.lemonsqueezy.com/v1';

function getLsApiKey(): string {
  const key = process.env.LEMONSQUEEZY_API_KEY;
  if (!key) throw new Error('LEMONSQUEEZY_API_KEY env var is required');
  return key;
}

function getLsWebhookSecret(): string {
  const secret = process.env.LEMONSQUEEZY_WEBHOOK_SECRET;
  if (!secret) throw new Error('LEMONSQUEEZY_WEBHOOK_SECRET env var is required');
  return secret;
}

@Injectable()
export class BillingService {
  constructor(private readonly prisma: PrismaService) {}

  async getPlan(tenantId: string, userId: string) {
    const ent = await resolveEntitlement({ tenantId, userId });
    const subscription = await this.prisma.client.subscription.findUnique({
      where: { tenantId },
    });

    return {
      plan: ent.tier ?? 'none',
      status: ent.status,
      trialEndsAt: ent.trialEndsAt?.toISOString() ?? null,
      usage: {
        current: ent.creditsUsed,
        limit: ent.creditLimit,
      },
      currentPeriodEnd: subscription?.currentPeriodEnd?.toISOString() ?? null,
      nextBillingDate: subscription?.currentPeriodEnd?.toISOString() ?? null,
      variantId: subscription?.variantId ?? null,
    };
  }

  async createCheckoutSession(tenantId: string, variantId: string) {
    const storeId = process.env.LEMONSQUEEZY_STORE_ID;
    if (!storeId) throw new Error('LEMONSQUEEZY_STORE_ID env var is required');

    if (!configuredVariantIds().includes(variantId)) {
      throw new BadRequestException('Unknown variantId — not one of the configured plan variants');
    }

    const res = await fetch(`${LS_API_BASE}/checkouts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${getLsApiKey()}`,
        'Content-Type': 'application/vnd.api+json',
        Accept: 'application/vnd.api+json',
      },
      body: JSON.stringify({
        data: {
          type: 'checkouts',
          attributes: {
            checkout_data: {
              custom: { tenant_id: tenantId },
            },
          },
          relationships: {
            store: { data: { type: 'stores', id: storeId } },
            variant: { data: { type: 'variants', id: variantId } },
          },
        },
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new BadRequestException(`Lemon Squeezy checkout failed: ${err}`);
    }

    const data = (await res.json()) as { data: { attributes: { url: string } } };
    return { url: data.data.attributes.url };
  }

  async createPortalSession(tenantId: string) {
    const subscription = await this.prisma.client.subscription.findUnique({
      where: { tenantId },
      select: { lsCustomerId: true },
    });

    if (!subscription) {
      throw new BadRequestException('No active subscription');
    }

    // Lemon Squeezy customer portal URL pattern
    return { url: `https://app.lemonsqueezy.com/my-orders` };
  }

  verifyWebhookSignature(rawBody: string, signature: string): boolean {
    const secret = getLsWebhookSecret();
    const hmac = createHmac('sha256', secret).update(rawBody).digest('hex');
    if (hmac.length !== signature.length) return false;
    return timingSafeEqual(Buffer.from(hmac), Buffer.from(signature));
  }

  async handleWebhook(eventName: string, data: Record<string, unknown>) {
    const attributes = (data as { attributes?: Record<string, unknown> }).attributes ?? {};
    const customData = (attributes.first_order_item as Record<string, unknown>)?.custom_data as Record<string, unknown> | undefined;
    const meta = (data as { meta?: Record<string, unknown> }).meta ?? {};
    const tenantId = (customData?.tenant_id ?? (meta.custom_data as Record<string, unknown>)?.tenant_id) as string | undefined;

    if (!tenantId) {
      console.error('[billing] webhook missing tenant_id in custom data');
      return;
    }

    switch (eventName) {
      case 'subscription_created':
      case 'subscription_updated': {
        const lsSubscriptionId = String(data.id ?? '');
        const lsCustomerId = String(attributes.customer_id ?? '');
        const productId = String(attributes.product_id ?? '');
        const variantId = String(attributes.variant_id ?? '');
        const status = String(attributes.status ?? 'active');
        const renewsAt = attributes.renews_at ? new Date(attributes.renews_at as string) : null;

        await this.prisma.client.subscription.upsert({
          where: { tenantId },
          create: {
            tenantId,
            lsSubscriptionId,
            lsCustomerId,
            productId,
            variantId,
            status,
            currentPeriodEnd: renewsAt,
          },
          update: {
            lsSubscriptionId,
            lsCustomerId,
            productId,
            variantId,
            status,
            currentPeriodEnd: renewsAt,
          },
        });
        await this.prisma.client.tenant.update({
          where: { id: tenantId },
          data: { plan: tierForVariant(variantId) ?? 'base' },
        });
        break;
      }

      case 'subscription_cancelled': {
        // Plan column stays as-is: a cancelled subscription remains live until
        // currentPeriodEnd; entitlement resolution handles the cutoff.
        await this.prisma.client.subscription.updateMany({
          where: { tenantId },
          data: { status: 'cancelled' },
        });
        break;
      }

      case 'subscription_expired': {
        await this.prisma.client.subscription.updateMany({
          where: { tenantId },
          data: { status: 'expired' },
        });
        await this.prisma.client.tenant.update({
          where: { id: tenantId },
          data: { plan: 'free' },
        });
        break;
      }

      case 'subscription_payment_success': {
        const renewsAt = attributes.renews_at ? new Date(attributes.renews_at as string) : null;
        await this.prisma.client.subscription.updateMany({
          where: { tenantId },
          data: {
            status: 'active',
            currentPeriodEnd: renewsAt,
          },
        });
        break;
      }
    }
  }
}
