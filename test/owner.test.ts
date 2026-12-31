// test/owner.test.ts — who is logged in, and whether a gallery is theirs.
import DOM from '@mojojs/dom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TwdbClient } from '../src/client.js';
import { AuthError } from '../src/errors.js';
import { parseHunterId } from '../src/parse.js';
import { startMockServer, type MockServer } from './helpers/mockServer.js';

let server: MockServer;
beforeAll(async () => {
  server = await startMockServer();
});
afterAll(() => server.close());

const newClient = () => new TwdbClient({ baseUrl: server.url, keepAlive: null, minRequestIntervalMs: 0 });
const loggedIn = async () => {
  const c = newClient();
  await c.login('good', 'secret');
  return c;
};

describe('parseHunterId', () => {
  it('reads the id from the "My Galleries" link of a logged-in page', () => {
    const dom = new DOM('<a href="https://typewriterdatabase.com/typewriters.php?hunter_search=7773">My Galleries</a>');
    expect(parseHunterId(dom)).toBe('7773');
  });

  it('is null on a logged-out page', () => {
    expect(parseHunterId(new DOM('<a href="https://typewriterdatabase.com/login.php">Sign in</a>'))).toBeNull();
  });
});

describe('myHunterId', () => {
  it('returns the logged-in user\'s hunter id', async () => {
    expect(await (await loggedIn()).myHunterId()).toBe('7773');
  });

  it('still finds it after the brand list was loaded logged out', async () => {
    const c = newClient();
    await c.listBrands();
    await c.login('good', 'secret');
    expect(await c.myHunterId()).toBe('7773');
  });

  it('throws AuthError when not logged in', async () => {
    await expect(newClient().myHunterId()).rejects.toThrow(AuthError);
  });
});

describe('isMyMachine', () => {
  it('is true for a gallery in the user\'s list', async () => {
    expect(await (await loggedIn()).isMyMachine('25748')).toBe(true);
  });

  it('is false for someone else\'s gallery', async () => {
    expect(await (await loggedIn()).isMyMachine('29694')).toBe(false);
  });
});
