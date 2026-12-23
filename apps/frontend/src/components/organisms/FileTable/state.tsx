/* eslint-disable camelcase */
import { create } from 'zustand';
import { ObjectSummary } from '@auto-drive/models';
import { Metadata_Roots_Order_By } from '../../../../gql/graphql';
import { getTotalPages, resetParams } from '@/utils/table';
import {
  TABLE_ROW_LIMITS,
  TABLE_SORT_KEYS,
  TABLE_SORT_ORDER_FROM_PARAM,
  defaultParams,
} from '@/constants/table';

export interface Fetcher {
  (
    page: number,
    limit: number,
    sortBy: Metadata_Roots_Order_By,
    searchQuery: string,
  ): Promise<{ objects: ObjectSummary[]; total: number }>;
}

interface FileTableStore {
  sortBy: Metadata_Roots_Order_By;
  setSortBy: (sortBy: Metadata_Roots_Order_By) => void;
  objects: ObjectSummary[] | null;
  shownPage: number;
  total: number;
  page: number;
  limit: number;
  aggregateLimit: number;
  fetcher: Fetcher | null;
  setObjects: (objects: ObjectSummary[] | null) => void;
  setFetcher: (fetcher: Fetcher) => void;
  fetch: () => void;
  setLimit: (limit: number) => void;
  setPage: (page: number) => void;
  setTotal: (total: number) => void;
  resetPagination: () => void;
  initFromUrl: () => void;
  isInitialized: boolean;
  isLoading: boolean;
  hasError: boolean;
  resetState: () => void;
  searchQuery: string;
  setSearchQuery: (searchQuery: string) => void;
  currentRequestId: number;
}

export const useFileTableState = create<FileTableStore>()((set, get) => {
  return {
    sortBy: defaultParams.sortBy,
    page: defaultParams.page,
    limit: defaultParams.limit,
    aggregateLimit: 1_000,
    isInitialized: false,
    isLoading: true,
    hasError: false,
    objects: null,
    shownPage: 0,
    total: 0,
    searchQuery: '',
    currentRequestId: 0,
    setSearchQuery: (searchQuery: string) => {
      set({ searchQuery, page: 0, total: 0 });
      get().fetch();
    },
    setSortBy: (sortBy: Metadata_Roots_Order_By) => {
      set({ sortBy, page: 0 });
      get().fetch();
    },
    setObjects: (objects: ObjectSummary[] | null) => set({ objects }),
    setTotal: (total: number) => set({ total }),
    fetcher: null,
    setFetcher: (fetcher: Fetcher) => {
      set({ fetcher });
      get().fetch();
    },
    fetch: () => {
      const { page, limit, fetcher, sortBy, searchQuery, currentRequestId } =
        get();
      const requestId = currentRequestId + 1;

      set({ isLoading: true, hasError: false, currentRequestId: requestId });

      fetcher?.(page, limit, sortBy, searchQuery)
        ?.then((e) => {
          // Only update state if this is still the current request
          if (requestId !== get().currentRequestId) return;

          if (e.objects.length === 0 && page > 0) {
            const { aggregateLimit, shownPage } = get();
            // Counting stops at aggregateLimit, so more pages may follow.
            const pageToShow =
              e.total === aggregateLimit
                ? shownPage
                : getTotalPages(e.total, limit) - 1;
            get().setPage(Math.min(pageToShow, page - 1));
            return;
          }
          set({
            objects: e.objects,
            shownPage: page,
            total: e.total,
            isLoading: false,
          });
        })
        .catch(() => {
          if (requestId === get().currentRequestId) {
            // The old rows may belong to another page, sort or search
            set({ objects: null, isLoading: false, hasError: true });
          }
        });
    },
    setLimit: (limit: number) => {
      const { page, total } = get();
      // Calculate new max valid page for the new limit
      const newTotalPages = Math.ceil(total / limit);
      // Ensure page is valid for the new limit (0-based index)
      const newPage = Math.min(page, Math.max(0, newTotalPages - 1));
      set({ limit, page: newPage });
      get().fetch();
    },
    setPage: (page: number) => {
      set({ page });
      get().fetch();
    },
    resetPagination: () => {
      set({
        ...defaultParams,
        isInitialized: true,
      });
      resetParams();
    },
    resetState: () => {
      set({
        ...defaultParams,
        objects: null,
        shownPage: 0,
        total: 0,
        fetcher: null,
        isInitialized: false,
        hasError: false,
        currentRequestId: get().currentRequestId + 1,
      });
    },
    initFromUrl: () => {
      if (get().isInitialized) return;
      if (typeof window === 'undefined') return;

      try {
        const searchParams = new URLSearchParams(window.location.search);
        let paramsChanged = false;
        const state = get();

        let newPage = state.page;
        let newLimit = state.limit;
        let newSortBy = state.sortBy;

        const pageParam = searchParams.get('page');
        if (pageParam) {
          const parsedPage = parseInt(pageParam);
          if (!isNaN(parsedPage) && parsedPage > 0) {
            newPage = parsedPage - 1;
            paramsChanged = true;
          }
        }

        const limitParam = searchParams.get('limit');
        if (limitParam) {
          const parsedLimit = parseInt(limitParam);
          if (!isNaN(parsedLimit) && TABLE_ROW_LIMITS.includes(parsedLimit)) {
            newLimit = parsedLimit;
            paramsChanged = true;
          }
        }

        const sortKeyParam = searchParams.get('sortKey');
        const sortOrder = TABLE_SORT_ORDER_FROM_PARAM.get(
          searchParams.get('sortOrder') ?? '',
        );

        if (
          sortKeyParam &&
          TABLE_SORT_KEYS.includes(sortKeyParam) &&
          sortOrder
        ) {
          newSortBy = {
            [sortKeyParam]: sortOrder,
          } as Metadata_Roots_Order_By;
          paramsChanged = true;
        }

        if (paramsChanged) {
          set({
            page: newPage,
            limit: newLimit,
            sortBy: newSortBy,
            isInitialized: true,
          });
        } else {
          set({ isInitialized: true });
        }
      } catch (error) {
        set({ isInitialized: true });
        console.error('Error initializing table from URL:', error);
      }
    },
  };
});
