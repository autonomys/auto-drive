/** @jest-environment jsdom */
import { beforeEach, expect, it, jest } from '@jest/globals';
import { render } from '@testing-library/react';

jest.mock('next/font/local', () => () => ({ variable: 'font' }));
jest.mock('../../../src/app/globals.css', () => ({}));
jest.mock('nextjs-toploader', () => () => null);
jest.mock('@auto-drive/ui', () => ({ getNoFlashScript: () => '' }));

import RootLayout from '../../../src/app/layout';
import { CACHE_OWNER_STORAGE_KEY } from '../../../src/utils/sessionScope';

// jsdom has no IndexedDB.
const deleteDatabase = jest.fn();
Object.defineProperty(globalThis, 'indexedDB', { value: { deleteDatabase } });

beforeEach(() => jest.clearAllMocks());

it.each([
  ['a browser already signed out', ''],
  ['a signed-in browser', 'google:A'],
])('deletes the old download cache at start in %s', (_, owner) => {
  localStorage.setItem(CACHE_OWNER_STORAGE_KEY, owner);

  render(<RootLayout>app</RootLayout>, {
    container: document.implementation.createHTMLDocument(),
  });

  expect(deleteDatabase).toHaveBeenCalledTimes(1);
  expect(deleteDatabase).toHaveBeenCalledWith('file-cache');
});

it('still renders when the browser refuses access to storage', () => {
  deleteDatabase.mockImplementationOnce(() => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  });
  const container = document.implementation.createHTMLDocument();

  render(<RootLayout>app</RootLayout>, { container });

  expect(container.body.textContent).toContain('app');
});
