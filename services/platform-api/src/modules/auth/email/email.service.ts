import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { Resend } from 'resend';
import { passwordResetTemplate } from './templates/password-reset.js';
import { welcomeTemplate } from './templates/welcome.js';
import { passwordChangedTemplate } from './templates/password-changed.js';
import { verifyEmailTemplate } from './templates/verify-email.js';
import { dataExportTemplate } from './templates/data-export.js';
import { isLocalEnvironment, settingOrLocalDefault } from '../../../infra/environment.js';
import { supportAddress } from './support-address.js';

type EmailPayload = { to: string; subject: string; html: string; text: string };
const PROVIDER_REQUIRED = 'Email provider not configured: set RESEND_API_KEY or EMAIL_SMTP_URL';
const LOCAL_SENDER = 'OneBrain <noreply@example.com>';

function redactEmailDetails(value: string): string {
  return value
    .replace(/\b(?:https?:\/\/|www\.|mailto:)[^\s<>"']+/gi, '[REDACTED_LINK]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]');
}

@Injectable()
export class EmailService implements OnModuleInit {
  private readonly logger = new Logger(EmailService.name);
  private transporter: Transporter | null = null;
  private resend: Resend | null = null;
  private from: string = LOCAL_SENDER;
  private etherealTransportPromise: Promise<Transporter> | null = null;

  async onModuleInit() {
    const resendKey = process.env.RESEND_API_KEY;
    const smtpUrl = process.env.EMAIL_SMTP_URL;
    if (!resendKey && !smtpUrl && !isLocalEnvironment()) throw new Error(PROVIDER_REQUIRED);
    this.from = settingOrLocalDefault('EMAIL_FROM', LOCAL_SENDER);
    supportAddress();

    if (resendKey) {
      this.resend = new Resend(resendKey);
      this.logger.log('Email: using Resend');
      return;
    }

    if (smtpUrl) {
      this.transporter = nodemailer.createTransport(smtpUrl);
      this.logger.log('Email: using SMTP');
      return;
    }

    this.logger.log('Email: Ethereal dev inbox will initialize on first send');
  }

  private logDeliveryFailure(error: unknown, payload: EmailPayload, level: 'warn' | 'error'): void {
    const reason = error instanceof Error ? error.message : String(error);
    const message = isLocalEnvironment()
      ? `Email delivery failed: ${reason}\nTo: ${payload.to}\nSubject: ${payload.subject}\nText:\n${payload.text}`
      : `Email delivery failed: ${redactEmailDetails(reason)}\nSubject: ${redactEmailDetails(payload.subject)}`;
    if (level === 'error') this.logger.error(message);
    else this.logger.warn(message);
  }

  private getEtherealTransport(): Promise<Transporter> {
    if (!this.etherealTransportPromise) {
      this.etherealTransportPromise = (async () => {
        const testAccount = await nodemailer.createTestAccount();
        const transporter = nodemailer.createTransport({
          host: 'smtp.ethereal.email',
          port: 587,
          secure: false,
          auth: { user: testAccount.user, pass: testAccount.pass },
        });
        if (isLocalEnvironment()) this.logger.log(`Email: using Ethereal dev inbox — ${testAccount.user}`);
        return transporter;
      })();
    }
    return this.etherealTransportPromise;
  }

  async sendPasswordReset(to: string, name: string, resetUrl: string): Promise<void> {
    const { subject, html, text } = passwordResetTemplate(name, resetUrl);
    await this.send({ to, subject, html, text });
  }

  async sendWelcome(to: string, name: string): Promise<void> {
    const baseUrl = process.env.EMAIL_BASE_URL ?? 'http://localhost:3000';
    const { subject, html, text } = welcomeTemplate(name, `${baseUrl}/dashboard`);
    await this.send({ to, subject, html, text });
  }

  async sendPasswordChanged(to: string, name: string): Promise<void> {
    const baseUrl = process.env.EMAIL_BASE_URL ?? 'http://localhost:3000';
    const resetUrl = `${baseUrl}/reset-password`;
    const { subject, html, text } = passwordChangedTemplate(name, resetUrl, new Date());
    await this.send({ to, subject, html, text });
  }

  async sendVerificationEmail(to: string, name: string, verifyUrl: string): Promise<void> {
    const { subject, html, text } = verifyEmailTemplate(name, verifyUrl);
    await this.send({ to, subject, html, text });
  }

  async sendDataExport(to: string, name: string, downloadUrl: string, expiresIn = '7 days'): Promise<void> {
    const { subject, html, text } = dataExportTemplate(name, downloadUrl, expiresIn);
    await this.send({ to, subject, html, text });
  }

  async send(payload: EmailPayload): Promise<void> {
    if (this.resend) {
      const result = await this.resend.emails.send({
        from: this.from,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
      });

      if (result.error) {
        const reason = `${result.error.name}: ${result.error.message}`;
        this.logDeliveryFailure(new Error(reason), payload, 'error');
        throw new Error(`Email delivery failed: ${isLocalEnvironment() ? reason : redactEmailDetails(reason)}`);
      }

      this.logger.log(`Email sent via Resend (id=${result.data?.id ?? 'unknown'})`);
      return;
    }

    if (this.transporter) {
      try {
        await this.transporter.sendMail({
          from: this.from,
          to: payload.to,
          subject: payload.subject,
          html: payload.html,
          text: payload.text,
        });
      } catch (error) {
        this.logDeliveryFailure(error, payload, 'error');
        if (!isLocalEnvironment()) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`Email delivery failed: ${redactEmailDetails(reason)}`);
        }
        throw error;
      }
      return;
    }

    if (!isLocalEnvironment()) {
      const error = new Error(PROVIDER_REQUIRED);
      this.logDeliveryFailure(error, payload, 'warn');
      throw error;
    }

    try {
      const transporter = await this.getEtherealTransport();
      const info = await transporter.sendMail({
        from: this.from,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
      });
      const previewUrl = nodemailer.getTestMessageUrl(info);
      if (previewUrl && isLocalEnvironment()) this.logger.log(`Email preview: ${previewUrl}`);
    } catch (error) {
      this.logDeliveryFailure(error, payload, 'warn');
    }
  }
}
