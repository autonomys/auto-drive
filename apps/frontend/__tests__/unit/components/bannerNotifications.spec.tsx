/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, render } from '@testing-library/react';

type Banner = { id: string; title: string };
const pending: Array<(banners: Banner[]) => void> = [];
const getActiveBanners = jest.fn(
  () => new Promise<Banner[]>((resolve) => pending.push(resolve)),
);

const network = { api: { getActiveBanners } };
jest.mock('../../../src/contexts/network', () => ({
  useNetwork: () => network,
}));
jest.mock(
  '../../../src/components/organisms/BannerNotifications/BannerItem',
  () => ({
    BannerItem: ({ banner }: { banner: Banner }) => <p>{banner.title}</p>,
  }),
);

import { BannerNotifications } from '../../../src/components/organisms/BannerNotifications';
import { useUserStore } from '../../../src/globalStates/user';
import { useBannerStore } from '../../../src/globalStates/banners';

beforeEach(() => {
  pending.length = 0;
  useBannerStore.setState({ banners: [] });
  useUserStore.setState({ user: { publicId: 'A' } as never });
});

describe('BannerNotifications', () => {
  it('drops a reply that arrives after the user changed', async () => {
    const { queryByText } = render(<BannerNotifications />);
    act(() => useUserStore.setState({ user: { publicId: 'B' } as never }));

    // A's request answers last
    await act(async () => pending[1]([{ id: 'b', title: 'for B' }]));
    await act(async () => pending[0]([{ id: 'a', title: 'for A' }]));

    expect(queryByText('for B')).not.toBeNull();
    expect(queryByText('for A')).toBeNull();
  });

  it('drops a reply that arrives after signing out', async () => {
    const { queryByText } = render(<BannerNotifications />);
    act(() => useUserStore.setState({ user: null }));

    await act(async () => pending[0]([{ id: 'a', title: 'for A' }]));

    expect(queryByText('for A')).toBeNull();
    expect(useBannerStore.getState().banners).toEqual([]);
  });
});
