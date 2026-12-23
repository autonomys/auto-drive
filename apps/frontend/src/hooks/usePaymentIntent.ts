import { useCallback, useMemo } from 'react';
import { useNetwork } from '../contexts/network';
import {
  paymentReceiverContractsByNetworkId,
  paymentReceiverAbi,
  evmChains,
} from '@auto-drive/ui';
import { PaymentMethod } from '@auto-drive/models';
import { Address, Hash } from 'viem';

export interface PaymentIntentTransaction {
  abi: typeof paymentReceiverAbi;
  functionName: 'payIntent';
  args: [Hash];
  value: bigint;
  address: Address;
  intentId: string;
  chainId: number;
}

export const usePaymentIntent = () => {
  const { network, api } = useNetwork();

  const targetContract = useMemo(
    () => paymentReceiverContractsByNetworkId[network.id],
    [network.id],
  );

  const MINIMUM_CONFIRMATIONS = 6;

  const paymentIntent = useCallback(
    async (requestedBytes: bigint) => {
      // No paymentMethod: the AI3 path leaves it off the request body entirely,
      // so the backend's own default applies.
      const intent = await api.createIntent({ requestedBytes });

      return {
        abi: paymentReceiverAbi,
        functionName: 'payIntent',
        args: [intent.id as Hash],
        // The quote: the size times the rate this intent locked, not a price
        // read earlier, which can differ from it.
        value: intent.shannonsPerByte * requestedBytes,
        address: targetContract,
        intentId: intent.id,
        // wagmi enforces the wallet network through chainId, not viem's chain.
        chainId: evmChains[network.id].id,
      } as PaymentIntentTransaction;
    },
    [api, network.id, targetContract],
  );

  /**
   * Create the USDC intent, and return the quote the buyer has to pay.
   *
   * Separate from `paymentIntent` above rather than a branch inside it, because
   * the two return different things and neither is a special case of the other.
   * The AI3 call returns a ready-to-sign transaction for the locked rate times
   * the size; this one returns a token amount the SERVER computed and locked,
   * which the client cannot derive — the oracle rate and the quote margin both
   * live behind the API. Collapsing them would mean a single return type where
   * half the fields are meaningless per branch.
   *
   * The transaction itself is not built here: paying in USDC is two calls to two
   * contracts with a wallet chain-switch in front of them, which is a small state
   * machine rather than a descriptor — see useUsdcPurchase.
   */
  const usdcPaymentIntent = useCallback(
    async (requestedBytes: bigint) =>
      api.createIntent({
        requestedBytes,
        paymentMethod: PaymentMethod.USDC_ETH,
      }),
    [api],
  );

  const getPaymentIntent = useCallback(
    (intentId: string) => api.getIntent(intentId),
    [api],
  );

  return {
    paymentIntent,
    usdcPaymentIntent,
    getPaymentIntent,
    targetContract,
    MINIMUM_CONFIRMATIONS,
  };
};
