import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConnectService } from './connect.service.js';

const envNames = ['ONE_BRAIN_MCP_URL', 'NODE_ENV'] as const;
const savedEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
const hostedEnvironments = ['staging', 'production', 'unset'];
const ADDRESS_REQUIRED = 'ONE_BRAIN_MCP_URL env var is required';

function enter(environment: string): void {
  if (environment === 'unset') delete process.env.NODE_ENV;
  else process.env.NODE_ENV = environment;
}

beforeEach(() => {
  for (const name of envNames) delete process.env[name];
  process.env.NODE_ENV = 'test';
});

afterEach(() => {
  for (const name of envNames) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('ConnectService MCP address', () => {
  it('hands out the configured address with the tenant', async () => {
    enter('production');
    process.env.ONE_BRAIN_MCP_URL = 'https://mcp.example.test/mcp';
    const service = new ConnectService();
    service.onModuleInit();
    const config = await service.getMcpConfig('tenant-1');
    expect(config.mcpServers['one-brain'].url).toBe('https://mcp.example.test/mcp?tenant=tenant-1');
  });

  it.each(hostedEnvironments)('refuses to start in %s without an address', (environment) => {
    enter(environment);
    expect(() => new ConnectService().onModuleInit()).toThrow(ADDRESS_REQUIRED);
  });

  it.each(hostedEnvironments)('hands out no config in %s without an address', async (environment) => {
    enter(environment);
    await expect(new ConnectService().getMcpConfig('tenant-1')).rejects.toThrow(ADDRESS_REQUIRED);
  });

  it('treats an empty address as unset', async () => {
    enter('production');
    process.env.ONE_BRAIN_MCP_URL = '';
    await expect(new ConnectService().getMcpConfig('tenant-1')).rejects.toThrow(ADDRESS_REQUIRED);
  });

  it('points at the local MCP server in a local environment', async () => {
    const config = await new ConnectService().getMcpConfig('tenant-1');
    expect(config.mcpServers['one-brain'].url).toBe('http://localhost:3030/mcp?tenant=tenant-1');
  });
});
