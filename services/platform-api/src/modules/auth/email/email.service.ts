import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { Resend } from 'resend';
import { passwordResetTemplate } from './templates/password-reset.js';
import { welcomeTemplate } from './templates/welcome.js';
import { passwordChangedTemplate } from './templates/password-changed.js';
import { verifyEmailTemplate } from './templates/verify-email.js';
import { dataExportTemplate } from './templates/data-export.js';

type EmailPayload = { to: string; subject: string; html: string; text: string };

@Injectable()
export class EmailService implements OnModuleInit {
  private readonly logger = new Logger(EmailService.name);
  private transporter: Transporter | null = null;
  private resend: Resend | null = null;
  private from: string = 'OneBrain <noreply@onebrain.ai>';
  private etherealPreviewBase: string | null = null;

  async onModuleInit() {
    const resendKey = process.env.RESEND_API_KEY;
    const smtpUrl = process.env.EMAIL_SMTP_URL;
    this.from = process.env.EMAIL_FROM ?? this.from;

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

    // Dev fallback: Ethereal — auto-creates a throwaway inbox, preview in browser
    const testAccount = await nodemailer.createTestAccount();
    this.transporter = nodemailer.createTransport({
      host: 'smtp.ethereal.email',
      port: 587,
      secure: false,
      auth: { user: testAccount.user, pass: testAccount.pass },
    });
    this.etherealPreviewBase = 'https://ethereal.email/message/';
    this.logger.log(`Email: using Ethereal dev inbox — ${testAccount.user}`);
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
      // Resend's SDK doesn't throw on API errors — it returns
      // { data, error }. Without inspecting `error` we silently lose
      // every rejected send (unverified domain, recipient blocklist,
      // rate limit, etc.). Surface it loudly.
      const result = await this.resend.emails.send({
        from: this.from,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
      });

      if (result.error) {
        this.logger.error(
          `Resend send failed: ${result.error.name} — ${result.error.message} ` +
            `(from=${this.from} to=${payload.to} subject="${payload.subject}")`,
        );
        throw new Error(`Email delivery failed: ${result.error.message}`);
      }

      this.logger.log(`Email sent via Resend (id=${result.data?.id ?? 'unknown'} to=${payload.to})`);
      return;
    }

    if (this.transporter) {
      const info = await this.transporter.sendMail({
        from: this.from,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
      });

      // Ethereal: log clickable preview URL to console
      if (this.etherealPreviewBase) {
        const previewUrl = nodemailer.getTestMessageUrl(info);
        this.logger.log(`📧 Email preview: ${previewUrl}`);
      }
      return;
    }

    // No transport configured — console fallback (should never happen in production)
    this.logger.warn(`[EMAIL NOT SENT — no transport] To: ${payload.to} | Subject: ${payload.subject}`);
  }
}
