# Security Policy

## Supported Versions

One Brain is currently in active development. Security updates will be applied to the latest version on the `main` branch.

| Version | Supported          |
| ------- | ------------------ |
| main    | :white_check_mark: |

## Reporting a Vulnerability

If you discover a security vulnerability in One Brain, please report it responsibly.

**Please do not open a public GitHub issue for security vulnerabilities.**

### How to Report

Send an email to **ayopaulot@gmail.com** with:

1. A description of the vulnerability
2. Steps to reproduce
3. Potential impact
4. Suggested fix (if any)

### What to Expect

- Acknowledgment within 48 hours
- Assessment and initial response within 7 days
- Regular updates on remediation progress
- Credit in release notes (if desired) once the issue is fixed

### Security Best Practices for Deployment

When deploying One Brain in production:

1. **Environment Variables**: Never commit `.env` files or hardcode secrets
2. **JWT Secret**: Use a strong, randomly generated `JWT_SECRET` (minimum 32 bytes)
3. **Database**: Use strong credentials and restrict network access
4. **API Keys**: Rotate OpenAI and other API keys regularly
5. **OAuth**: Use secure OAuth client secrets and restrict redirect URIs
6. **Storage**: Use IAM roles or secure credentials for S3-compatible storage
7. **Network**: Deploy behind HTTPS with valid TLS certificates
8. **Updates**: Keep dependencies up to date with `pnpm update`

### Encryption Key Generation

For the `ENCRYPTION_KEY` environment variable, generate a secure key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Database Security

- Use connection pooling with secure credentials
- Enable SSL/TLS for database connections in production
- Restrict database access to application servers only
- Regularly backup your database with encryption at rest

## Known Security Considerations

### JWT Authentication
- JWTs are used for multi-tenant authentication
- Tokens should be short-lived and rotated regularly
- The `JWT_SECRET` must be kept secure and never exposed

### Embedding Providers
- When using OpenAI embeddings, your `OPENAI_API_KEY` has access to data you send
- Consider the deterministic fallback for sensitive data
- Review OpenAI's data usage policies

### Multi-Tenancy
- Scope isolation is enforced at the database query level
- All queries include tenant and scope filtering
- Policy engine validates all data access

### Storage
- Artifacts and skills are stored in S3-compatible storage
- Ensure proper IAM policies restrict access
- Enable encryption at rest and in transit

## Responsible Disclosure

We appreciate the security research community's efforts to improve One Brain's security. We commit to:

- Acknowledging your report promptly
- Keeping you informed of our progress
- Crediting you in release notes (if you wish)
- Not taking legal action against researchers who follow responsible disclosure

Thank you for helping keep One Brain secure!
