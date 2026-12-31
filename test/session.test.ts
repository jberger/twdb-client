// test/session.test.ts — a write after TWDB ends the session must fail, never fake a success.
//
// Once a session expires, TWDB answers every write with its login page. That page lists the "Most
// Recently Edited Typewriter Galleries", and the create parser once took the first of those links
// as the new gallery's id (reported from FigureShift, 2026-12-31).
import { readFileSync } from 'node:fs';
import DOM from '@mojojs/dom';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TwdbClient } from '../src/client.js';
import { AuthError, TwdbValidationError } from '../src/errors.js';
import { parseCreateResult } from '../src/parse.js';
import type { MachineInput } from '../src/types.js';
import { startMockServer, type MockServer } from './helpers/mockServer.js';

const loggedOutPage = readFileSync('fixtures/raw/loggedout-page.html', 'utf8');
const tinyJpeg = (): Promise<Buffer> =>
  sharp({ create: { width: 50, height: 40, channels: 3, background: '#777' } }).jpeg().toBuffer();

const machine: MachineInput = {
  collection: 'My Collection',
  brand: 'Remington',
  model: 'Portable 2',
  year: '1928',
  serialNo: 'NM89031',
  description: 'desc',
};

let server: MockServer;
beforeAll(async () => {
  server = await startMockServer();
});
afterAll(() => server.close());
beforeEach(() => {
  server.expireSession = false;
});

const newClient = () => new TwdbClient({ baseUrl: server.url, keepAlive: null, minRequestIntervalMs: 0 });

describe('parseCreateResult on the logged-out page', () => {
  it('ignores the "Most Recently Edited" gallery links', () => {
    expect(loggedOutPage).toMatch(/\.29694\.typewriter/); // the page really does list galleries
    expect(parseCreateResult(new DOM(loggedOutPage))).toBeNull();
  });
});

describe('every write throws AuthError once the session has expired', () => {
  const writes: [string, (c: TwdbClient) => Promise<unknown>][] = [
    ['createMachine', (c) => c.createMachine(machine)],
    ['updateMachine', (c) => c.updateMachine('25748', machine)],
    ['addPhoto', async (c) => c.addPhoto('25748', await tinyJpeg())],
    ['updatePhoto', (c) => c.updatePhoto('25748', '192579', { description: 'x' })],
    ['deletePhoto', (c) => c.deletePhoto('25748', '192579')],
    ['reorderPhotos', (c) => c.reorderPhotos('25748', ['192580', '192579'])],
  ];
  for (const [name, write] of writes) {
    it(name, async () => {
      server.expireSession = true;
      await expect(write(newClient())).rejects.toThrow(AuthError);
    });
  }

  it('setLinks (add and delete)', async () => {
    const c = newClient();
    await c.login('good', 'secret'); // the links list is a read, which needs a session in the mock
    server.expireSession = true;
    await expect(c.setLinks('25748', [{ name: 'New', url: 'https://example.com/new' }])).rejects.toThrow(AuthError);
    await expect(c.setLinks('25748', [])).rejects.toThrow(AuthError);
  });

  it('says the session expired', async () => {
    server.expireSession = true;
    await expect(newClient().createMachine({ ...machine, coverImage: await tinyJpeg() })).rejects.toThrow(
      /session expired/i,
    );
  });
});

describe('updateMachine checks the reply names the same gallery', () => {
  it('throws when TWDB links a different gallery', async () => {
    const c = newClient();
    await expect(c.updateMachine('25748', machine)).resolves.toMatchObject({ id: '25748' });
    server.replyGalleryId = '29694';
    try {
      await expect(c.updateMachine('25748', machine)).rejects.toThrow(TwdbValidationError);
    } finally {
      server.replyGalleryId = undefined;
    }
  });
});
