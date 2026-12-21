import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createTestAccount: vi.fn(),
  createTransport: vi.fn(),
  getTestMessageUrl: vi.fn(),
  sendMail: vi.fn(),
  resendSend: vi.fn(),
  resendConstruct: vi.fn(),
}));

vi.mock('nodemailer', () => ({ default: {
  createTestAccount: mocks.createTestAccount,
  createTransport: mocks.createTransport,
  getTestMessageUrl: mocks.getTestMessageUrl,
} }));

vi.mock('resend', () => ({ Resend: class {
  emails = { send: mocks.resendSend };
  constructor(key: string) { mocks.resendConstruct(key); }
} }));

import { EmailService } from './email.service.js';

const runnerNodeEnv = process.env.NODE_ENV;
const envNames = ['RESEND_API_KEY', 'EMAIL_SMTP_URL', 'EMAIL_FROM', 'EMAIL_SUPPORT_ADDRESS', 'NODE_ENV'] as const;
const savedEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));

const hostedEnvironments = ['staging', 'production', 'unset'];

function enter(environment: string): void {
  if (environment === 'unset') delete process.env.NODE_ENV;
  else process.env.NODE_ENV = environment;
}

function configureAddresses(): void {
  process.env.EMAIL_FROM = 'Team <team@example.test>';
  process.env.EMAIL_SUPPORT_ADDRESS = 'help@example.test';
}

beforeEach(() => {
  for (const name of envNames) delete process.env[name];
  process.env.NODE_ENV = 'test';
  mocks.createTransport.mockReturnValue({ sendMail: mocks.sendMail });
  mocks.createTestAccount.mockResolvedValue({ user: 'dev@example.test', pass: 'pass' });
  mocks.sendMail.mockResolvedValue({ messageId: 'mail-1' });
  mocks.resendSend.mockResolvedValue({ data: { id: 'mail-1' }, error: null });
  mocks.getTestMessageUrl.mockReturnValue('https://ethereal.email/message/mail-1');
});

afterEach(() => {
  for (const name of envNames) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('EmailService provider selection and fallback', () => {
  it('runs under the test environment before local overrides', () => {
    expect(runnerNodeEnv).toBe('test');
  });

  it('chooses Resend when configured', async () => {
    process.env.RESEND_API_KEY = 'resend-key';
    process.env.EMAIL_SMTP_URL = 'smtp://example.test';
    const service = new EmailService();
    await service.onModuleInit();
    await service.sendVerificationEmail('person@example.test', 'Person', 'https://app.test/verify/token');
    expect(mocks.resendConstruct).toHaveBeenCalledWith('resend-key');
    expect(mocks.resendSend).toHaveBeenCalledOnce();
    expect(mocks.createTransport).not.toHaveBeenCalled();
    expect(mocks.createTestAccount).not.toHaveBeenCalled();
  });

  it('chooses configured SMTP without creating an Ethereal account', async () => {
    process.env.EMAIL_SMTP_URL = 'smtp://example.test';
    const service = new EmailService();
    await service.onModuleInit();
    await service.sendVerificationEmail('person@example.test', 'Person', 'https://app.test/verify/token');
    expect(mocks.createTransport).toHaveBeenCalledWith('smtp://example.test');
    expect(mocks.sendMail).toHaveBeenCalledOnce();
    expect(mocks.createTestAccount).not.toHaveBeenCalled();
  });

  it('does not contact Ethereal during startup without a provider', async () => {
    const service = new EmailService();
    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(mocks.createTestAccount).not.toHaveBeenCalled();
    expect(mocks.createTransport).not.toHaveBeenCalled();
  });

  it('creates one Ethereal account for concurrent first sends', async () => {
    let releaseAccount!: (account: { user: string; pass: string }) => void;
    mocks.createTestAccount.mockReturnValue(new Promise((resolve) => { releaseAccount = resolve; }));
    const service = new EmailService();
    await service.onModuleInit();
    const first = service.sendVerificationEmail('first@example.test', 'First', 'https://app.test/verify/first');
    const second = service.sendVerificationEmail('second@example.test', 'Second', 'https://app.test/verify/second');
    expect(mocks.createTestAccount).toHaveBeenCalledOnce();
    releaseAccount({ user: 'dev@example.test', pass: 'pass' });
    await Promise.all([first, second]);
    expect(mocks.createTransport).toHaveBeenCalledOnce();
    expect(mocks.sendMail).toHaveBeenCalledTimes(2);
  });

  it('logs the full reset email and succeeds when Ethereal is unreachable', async () => {
    mocks.createTestAccount.mockRejectedValue(new Error('Ethereal unreachable'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const service = new EmailService();
    await service.onModuleInit();
    await expect(service.sendPasswordReset('person@example.test', 'Person',
      'https://app.test/reset/secret-token')).resolves.toBeUndefined();
    await expect(service.sendPasswordReset('second@example.test', 'Second',
      'https://app.test/reset/second-token')).resolves.toBeUndefined();
    expect(mocks.createTestAccount).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('person@example.test'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('https://app.test/reset/secret-token'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Subject:'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('https://app.test/reset/second-token'));
  });

  it('logs the full verification email and succeeds when Ethereal send fails', async () => {
    mocks.sendMail.mockRejectedValue(new Error('SMTP unavailable'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const service = new EmailService();
    await service.onModuleInit();
    await expect(service.sendVerificationEmail('person@example.test', 'Person',
      'https://app.test/verify/secret-token')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('person@example.test'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('https://app.test/verify/secret-token'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Subject:'));
  });

  it('logs the full email in development when Ethereal fails', async () => {
    process.env.NODE_ENV = 'development';
    mocks.createTestAccount.mockRejectedValue(new Error('Ethereal unreachable'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const service = new EmailService();
    await service.onModuleInit();
    await expect(service.sendVerificationEmail('person@example.test', 'Person',
      'https://app.test/verify/development-token')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('person@example.test'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('https://app.test/verify/development-token'));
  });

  it.each(['staging', 'production'])(
    'keeps recipient and links out of %s logs when no provider can send', async (environment) => {
      process.env.NODE_ENV = environment;
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const service = new EmailService();
      await expect(service.send({ to: 'private@example.test', subject: 'Verify your account',
        text: 'Open https://app.test/verify/secret-token', html: '<p>secret-token</p>' }))
        .rejects.toThrow('Email provider not configured: set RESEND_API_KEY or EMAIL_SMTP_URL');
      const logged = warn.mock.calls.flat().join(' ');
      expect(logged).toContain('Email delivery failed');
      expect(logged).toContain('Subject: Verify your account');
      expect(logged).not.toContain('private@example.test');
      expect(logged).not.toContain('secret-token');
      expect(logged).not.toContain('https://');
      expect(mocks.createTestAccount).not.toHaveBeenCalled();
    },
  );

  it('redacts recipient and links from a configured provider error in staging', async () => {
    process.env.NODE_ENV = 'staging';
    process.env.RESEND_API_KEY = 'resend-key';
    configureAddresses();
    mocks.resendSend.mockResolvedValue({ data: null, error: {
      name: 'delivery_error', message: 'Rejected private@example.test at https://mail.test/secret-token',
    } });
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const service = new EmailService();
    await service.onModuleInit();
    await expect(service.sendVerificationEmail('private@example.test', 'Person',
      'https://app.test/verify/secret-token')).rejects.toThrow('Email delivery failed');
    const logged = error.mock.calls.flat().join(' ');
    expect(logged).toContain('Subject:');
    expect(logged).toContain('Rejected');
    expect(logged).not.toContain('private@example.test');
    expect(logged).not.toContain('secret-token');
    expect(logged).not.toContain('https://');
  });

  it('redacts recipient and links from an SMTP error in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.EMAIL_SMTP_URL = 'smtp://example.test';
    configureAddresses();
    mocks.sendMail.mockRejectedValue(new Error('Rejected private@example.test at https://mail.test/secret-token'));
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const service = new EmailService();
    await service.onModuleInit();
    await expect(service.sendVerificationEmail('private@example.test', 'Person',
      'https://app.test/verify/secret-token')).rejects.toThrow('Email delivery failed');
    const logged = error.mock.calls.flat().join(' ');
    expect(logged).toContain('Subject:');
    expect(logged).toContain('Rejected');
    expect(logged).not.toContain('private@example.test');
    expect(logged).not.toContain('secret-token');
    expect(logged).not.toContain('https://');
  });

  it.each(['staging', 'production', 'unset'])(
    'rejects %s startup without a configured provider', async (environment) => {
    if (environment === 'unset') delete process.env.NODE_ENV;
    else process.env.NODE_ENV = environment;
    const service = new EmailService();
    await expect(service.onModuleInit()).rejects.toThrow(
      'Email provider not configured: set RESEND_API_KEY or EMAIL_SMTP_URL');
    expect(mocks.createTestAccount).not.toHaveBeenCalled();
    },
  );
});

describe('EmailService sender and support address', () => {
  it('sends from the configured sender and names the configured support address', async () => {
    enter('production');
    process.env.RESEND_API_KEY = 'resend-key';
    configureAddresses();
    const service = new EmailService();
    await service.onModuleInit();
    await service.sendVerificationEmail('person@example.test', 'Person', 'https://app.test/verify/token');
    const [sent] = mocks.resendSend.mock.calls[0];
    expect(sent.from).toBe('Team <team@example.test>');
    expect(sent.html).toContain('mailto:help@example.test');
  });

  it('keeps a local email on a reserved domain when nothing is configured', async () => {
    const service = new EmailService();
    await service.onModuleInit();
    await service.sendVerificationEmail('person@example.test', 'Person', 'https://app.test/verify/token');
    const [sent] = mocks.sendMail.mock.calls[0];
    expect(sent.from).toBe('OneBrain <noreply@example.com>');
    expect(sent.html).toContain('mailto:support@example.com');
  });

  it.each(hostedEnvironments)('rejects %s startup without a sender', async (environment) => {
    enter(environment);
    process.env.RESEND_API_KEY = 'resend-key';
    process.env.EMAIL_SUPPORT_ADDRESS = 'help@example.test';
    await expect(new EmailService().onModuleInit()).rejects.toThrow('EMAIL_FROM env var is required');
  });

  it.each(hostedEnvironments)('rejects %s startup without a support address', async (environment) => {
    enter(environment);
    process.env.RESEND_API_KEY = 'resend-key';
    process.env.EMAIL_FROM = 'Team <team@example.test>';
    await expect(new EmailService().onModuleInit()).rejects.toThrow('EMAIL_SUPPORT_ADDRESS env var is required');
  });

  it('rejects a support address that is not a plain address', async () => {
    enter('production');
    process.env.RESEND_API_KEY = 'resend-key';
    process.env.EMAIL_FROM = 'Team <team@example.test>';
    process.env.EMAIL_SUPPORT_ADDRESS = 'Help <help@example.test>';
    await expect(new EmailService().onModuleInit()).rejects.toThrow('EMAIL_SUPPORT_ADDRESS must be a plain email address');
  });
});
