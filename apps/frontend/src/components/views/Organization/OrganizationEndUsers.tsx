'use client';

import { ReactNode, useState } from 'react';
import toast from 'react-hot-toast';
import { useMutation } from '@tanstack/react-query';
import { Contact, Info, TriangleAlert } from 'lucide-react';
import { Button } from '@auto-drive/ui';
import { OrganizationOverview } from '@auto-drive/models';
import { useNetwork } from '@/contexts/network';
import { ByteAmountInput } from '@/components/molecules/ByteAmountInput';
import {
  amountToBytes,
  bytesToAmount,
  ByteUnit,
  refusedAmountReason,
} from '@/utils/byteUnits';
import { formatStorageSize } from '@/utils/number';
import { OrganizationEndUserList } from './OrganizationEndUserList';

const size = (bytes: string | number) => formatStorageSize(Number(bytes), 2);

/** What end users can't upload without, or nothing once they can. */
export const missingEndUserSettings = (
  overview: OrganizationOverview,
): string[] => [
  ...(overview.maxEndUserQuotaBytes === '0'
    ? ['a per-person maximum above 0']
    : []),
  ...(overview.dailyUploadLimitBytes === null && !overview.dailyUploadLimitOff
    ? ['a daily upload limit (or switch it off)']
    : []),
];

const Setting = ({
  title,
  value,
  children,
}: {
  title: string;
  value: string;
  children: ReactNode;
}) => (
  <div className='space-y-2 rounded-lg border border-gray-200 p-4'>
    <div className='flex flex-wrap items-baseline justify-between gap-2'>
      <h3 className='text-sm font-medium'>{title}</h3>
      <p className='font-semibold'>{value}</p>
    </div>
    <div className='space-y-2 text-xs text-gray-500'>{children}</div>
  </div>
);

/**
 * A byte amount, saved with `save`. Starts at `bytes`; the parent keys it by
 * the saved value, so it starts over when that changes.
 */
const BytesForm = ({
  label,
  bytes,
  save,
  isSaving,
  busy,
  error,
  children,
}: {
  label: string;
  bytes: string | null;
  save: (bytes: number) => void;
  // This form's save is pending.
  isSaving: boolean;
  // Any of the settings' saves is pending.
  busy: boolean;
  // Why the typed amount can't be saved, if it can't.
  error?: (bytes: number) => string | null;
  children?: ReactNode;
}) => {
  const [value, setValue] = useState<{ amount: string; unit: ByteUnit }>(() =>
    bytes === null ? { amount: '', unit: 'GB' } : bytesToAmount(Number(bytes)),
  );
  const typed = amountToBytes(value.amount, value.unit);
  const problem =
    typed === null
      ? value.amount.trim() === ''
        ? null
        : refusedAmountReason(value.amount)
      : (error?.(typed) ?? null);

  return (
    <form
      className='space-y-2'
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && typed !== null && !problem) save(typed);
      }}
    >
      <div className='flex flex-wrap items-end gap-2'>
        <div className='min-w-48 flex-1'>
          <ByteAmountInput
            label={label}
            amount={value.amount}
            unit={value.unit}
            onChange={setValue}
          />
        </div>
        <Button
          type='submit'
          variant='primary'
          size='sm'
          disabled={busy || typed === null || !!problem}
        >
          {isSaving ? 'Saving…' : 'Save'}
        </Button>
        {children}
      </div>
      {problem && <p className='text-red-600 dark:text-red-400'>{problem}</p>}
    </form>
  );
};

/**
 * The organization's end users: how many it has against its cap, the limits
 * on what they upload and, for its admins, who they are. The partner enrolls
 * and removes them through the API. Its admins, signed in, set the limits;
 * everyone else sees them.
 */
export const OrganizationEndUsers = ({
  overview,
  onChanged,
}: {
  overview: OrganizationOverview;
  // Reloads the overview.
  onChanged: () => Promise<unknown>;
}) => {
  const { api } = useNetwork();
  const { id: organizationId, canSetEndUserLimits: canEdit } = overview;
  const missing = missingEndUserSettings(overview);
  const max = overview.maxEndUserQuotaBytes;
  const defaultQuota = overview.defaultEndUserQuotaBytes;
  const daily = overview.dailyUploadLimitBytes;
  // Allowed: lowering the maximum caps everyone, the default included.
  const defaultCapped =
    defaultQuota !== null && Number(defaultQuota) > Number(max);
  // What is missing is a problem only once end users are known to be enrolled.
  // Before that, or when the count is unknown (null, or an overview cached
  // before it existed), it is setup.
  const hasEndUsers = (overview.activeEndUserCount ?? 0) > 0;

  // Raising the maximum while no default is set gives it to everyone without a
  // quota of their own. At first setup the default can't go above a maximum
  // of 0, so the order depends on whether the daily limit still holds uploads.
  const maxHint =
    defaultQuota !== null
      ? `Everyone without a quota of their own stays at the default of ${size(defaultQuota)}, or gets the maximum if it is lower.`
      : max !== '0'
        ? 'Set the per-person default first: while it is not set, everyone without a quota of their own gets the new maximum.'
        : daily === null && !overview.dailyUploadLimitOff
          ? 'Set the maximum, then the default, then the daily upload limit. End users cannot upload until the daily limit is set, so none of them gets the whole maximum in between.'
          : 'Everyone without a quota of their own gets the new maximum at once. To give them less, set the default to 0 first, then raise the maximum and the default.';

  // Returning the reload keeps the save pending until the overview, and so
  // the forms and the hint, show what was saved.
  const saved = (message: string) => {
    toast.success(message);
    return onChanged();
  };
  const onError = (error: Error) => toast.error(error.message);

  const { mutate: setMax, isPending: isSavingMax } = useMutation({
    mutationFn: (bytes: number) =>
      api.setMaxEndUserQuota(organizationId, bytes),
    onSuccess: () => saved('Per-person maximum saved'),
    onError,
  });
  const { mutate: setDefault, isPending: isSavingDefault } = useMutation({
    mutationFn: (bytes: number | null) =>
      api.setDefaultEndUserQuota(organizationId, bytes),
    onSuccess: (_, bytes) =>
      saved(
        bytes === null
          ? 'End users without a quota of their own now follow the maximum'
          : 'Per-person default saved',
      ),
    onError,
  });
  const { mutate: setDaily, isPending: isSavingDaily } = useMutation({
    mutationFn: (bytes: number | null) =>
      api.setDailyUploadLimit(organizationId, bytes),
    onSuccess: (_, bytes) =>
      saved(
        bytes === null
          ? 'Daily upload limit switched off'
          : 'Daily upload limit saved',
      ),
    onError,
  });
  // One save at a time: the backend doesn't order concurrent saves, and the
  // order matters (the hint says to set the default before the maximum).
  const busy = isSavingMax || isSavingDefault || isSavingDaily;

  const switchOffDaily = () => {
    const confirmed = window.confirm(
      `Switch off the daily upload limit? It protects ${overview.name} ` +
        'against runaway spend: without it, a faulty app release or a ' +
        `leaked API key can spend all of ${overview.name}'s upload credits ` +
        'in a day. Your acknowledgement is recorded with your Public ID.',
    );
    if (confirmed) setDaily(null);
  };

  return (
    <section className='space-y-6 rounded-lg border border-gray-200 bg-background p-6'>
      <div>
        <h2 className='flex items-center gap-2 text-lg font-semibold'>
          <Contact className='h-5 w-5' />
          End users
        </h2>
        <p className='mt-1 text-sm text-gray-500'>
          Your customers, enrolled by your backend through the API, one each.
          Their uploads are charged to {overview.name} within these limits.
          Enroll them, remove them and change one person&apos;s quota through
          the API.
        </p>
      </div>

      {/* Null when it couldn't be counted, and missing from an overview
          cached before the count existed. */}
      {overview.activeEndUserCount != null && (
        <p className='text-sm'>
          <strong>{overview.activeEndUserCount.toLocaleString()}</strong> of at
          most {overview.maxEndUsers.toLocaleString()} end users. Removed end
          users don&apos;t count.
        </p>
      )}

      {missing.length > 0 && (
        <div
          role='status'
          className={
            hasEndUsers
              ? 'flex gap-2 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200'
              : 'flex gap-2 rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-300'
          }
        >
          {hasEndUsers ? (
            <TriangleAlert className='mt-0.5 h-4 w-4 shrink-0' />
          ) : (
            <Info className='mt-0.5 h-4 w-4 shrink-0' />
          )}
          <div>
            <p>
              {hasEndUsers
                ? `End users can't upload yet. ${canEdit ? 'Set' : 'Admins of the organization still need to set'}:`
                : `Before end users can upload, ${canEdit ? 'set' : 'admins of the organization need to set'}:`}
            </p>
            <ul className='mt-1 list-disc pl-5'>
              {missing.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <div className='grid grid-cols-1 gap-4 xl:grid-cols-3'>
        <Setting title='Per-person maximum' value={size(max)}>
          <p>
            The most any one end user may upload in total. It never resets, and
            deleting files doesn&apos;t give any back. Lowering it applies at
            once to everyone enrolled.
          </p>
          {canEdit && (
            <BytesForm
              key={max}
              label='Maximum'
              bytes={max === '0' ? null : max}
              save={setMax}
              isSaving={isSavingMax}
              busy={busy}
            >
              <p className='w-full'>{maxHint}</p>
            </BytesForm>
          )}
        </Setting>

        <Setting
          title='Per-person default'
          value={
            defaultQuota === null
              ? 'Follows the maximum'
              : size(defaultCapped ? max : defaultQuota)
          }
        >
          <p>
            The quota of end users without one of their own, at most the
            maximum. Your backend can raise one person up to the maximum without
            changing anyone else.
          </p>
          {defaultCapped && (
            <p className='text-amber-600 dark:text-amber-400'>
              Capped at the maximum: the default of {size(defaultQuota)} is
              above it, so everyone on the default gets {size(max)}.
            </p>
          )}
          {canEdit && (
            <BytesForm
              key={defaultQuota ?? 'none'}
              label='Default'
              bytes={defaultQuota}
              save={setDefault}
              isSaving={isSavingDefault}
              busy={busy}
              error={(bytes) =>
                bytes > Number(max)
                  ? `At most the per-person maximum, ${size(max)}.`
                  : null
              }
            >
              {defaultQuota !== null && (
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  disabled={busy}
                  onClick={() => setDefault(null)}
                >
                  Follow the maximum
                </Button>
              )}
            </BytesForm>
          )}
        </Setting>

        <Setting
          title='Daily upload limit'
          value={
            overview.dailyUploadLimitOff
              ? 'Off'
              : daily === null
                ? 'Not set'
                : size(daily)
          }
        >
          <p>
            The most {overview.name} may upload in a rolling 24 hours, counting
            every upload: end users, members and API keys alike. Past it,
            uploads are refused. 0 pauses them all.
          </p>
          {overview.dailyUploadLimitOff && (
            <p className='text-amber-600 dark:text-amber-400'>
              Switched off: nothing limits what is uploaded in a day.
            </p>
          )}
          {canEdit && (
            <BytesForm
              key={daily ?? 'none'}
              label='Limit'
              bytes={daily}
              save={setDaily}
              isSaving={isSavingDaily}
              busy={busy}
            >
              {!overview.dailyUploadLimitOff && (
                <Button
                  type='button'
                  variant='lightDanger'
                  size='sm'
                  disabled={busy}
                  onClick={switchOffDaily}
                >
                  Switch off
                </Button>
              )}
            </BytesForm>
          )}
        </Setting>
      </div>

      {!canEdit && (
        <p className='text-xs text-gray-500'>
          Only the organization&apos;s admins, signed in, can change these.
        </p>
      )}

      {/* Who the backend lets list them. */}
      {overview.canManageMembers && (
        <OrganizationEndUserList overview={overview} />
      )}
    </section>
  );
};
