import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl as awsGetSignedUrl } from "@aws-sdk/s3-request-presigner";

export type StorageConfig = {
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
};

export function loadStorageConfig(): StorageConfig {
  const bucket = process.env.STORAGE_BUCKET;
  if (!bucket) {
    throw new Error("STORAGE_BUCKET env var is required");
  }
  return {
    bucket,
    region: process.env.STORAGE_REGION ?? "us-east-1",
    endpoint: process.env.STORAGE_ENDPOINT,
    accessKeyId: process.env.STORAGE_ACCESS_KEY_ID,
    secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,
  };
}

// Singleton client — created on first call so tests that don't set STORAGE_BUCKET don't fail at import.
let _client: S3Client | null = null;
let _config: StorageConfig | null = null;

function configsEqual(a: StorageConfig, b: StorageConfig): boolean {
  return (
    a.bucket === b.bucket &&
    a.region === b.region &&
    a.endpoint === b.endpoint &&
    a.accessKeyId === b.accessKeyId &&
    a.secretAccessKey === b.secretAccessKey
  );
}

function getClient(): { client: S3Client; config: StorageConfig } {
  const config = loadStorageConfig();
  // Reset client if config has changed (e.g., between tests with different env vars).
  if (!_client || !_config || !configsEqual(_config, config)) {
    // If both explicit credentials are provided, pass them through. Otherwise
    // fall back to the AWS SDK default credential provider chain (env vars,
    // shared config, instance metadata) so IAM-role-based deploys still work.
    const credentials =
      config.accessKeyId && config.secretAccessKey
        ? { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey }
        : undefined;

    _client = new S3Client({
      region: config.region,
      ...(credentials ? { credentials } : {}),
      ...(config.endpoint ? { endpoint: config.endpoint, forcePathStyle: true } : {}),
    });
    _config = config;
  }
  return { client: _client, config };
}

export async function putObject(key: string, body: Buffer | string, contentType: string): Promise<void> {
  const { client, config } = getClient();
  await client.send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: body, ContentType: contentType }));
}

export async function getObject(key: string): Promise<{ body: string; contentType: string }> {
  const { client, config } = getClient();
  const output = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
  if (!output.Body) throw new Error(`Object body missing for key: ${key}`);
  const body = await output.Body.transformToString("utf-8");
  return { body, contentType: output.ContentType ?? "application/octet-stream" };
}

export async function getObjectBuffer(key: string): Promise<{ body: Buffer; contentType: string }> {
  const { client, config } = getClient();
  const output = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
  if (!output.Body) throw new Error(`Object body missing for key: ${key}`);
  const body = Buffer.from(await output.Body.transformToByteArray());
  return { body, contentType: output.ContentType ?? "application/octet-stream" };
}

export async function deleteObject(key: string): Promise<void> {
  const { client, config } = getClient();
  await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
}

export async function getSignedUrl(key: string, expiresIn = 3600): Promise<string> {
  const { client, config } = getClient();
  return awsGetSignedUrl(client, new GetObjectCommand({ Bucket: config.bucket, Key: key }), { expiresIn });
}
