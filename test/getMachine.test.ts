// test/getMachine.test.ts
import { describe, it, expect, afterEach } from 'vitest';
import { startMockServer, type MockServer } from './helpers/mockServer.js';
import { TwdbClient } from '../src/client.js';
import { ParseError } from '../src/errors.js';

let server: MockServer;
afterEach(() => server?.close());

describe('getMachine', () => {
  it('returns the gallery\'s current values', async () => {
    server = await startMockServer();
    const client = new TwdbClient({ baseUrl: server.url, keepAlive: null });
    await client.login('good', 'secret');
    const m = await client.getMachine('28356');
    expect(m).toMatchObject({ collection: 'My Collection', brand: { name: 'Silver Reed' }, model: 'Electric 8700', year: '1978' });
  });

  it('throws a ParseError when the page has no edit form', async () => {
    server = await startMockServer();
    const client = new TwdbClient({ baseUrl: server.url, keepAlive: null });
    await expect(client.getMachine('28356')).rejects.toBeInstanceOf(ParseError);
  });
});
