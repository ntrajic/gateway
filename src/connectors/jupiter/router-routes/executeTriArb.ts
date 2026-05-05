import { FastifyPluginAsync } from 'fastify';
import { Type, Static } from '@sinclair/typebox';

import { httpErrors } from '../../../services/error-handler';
import { logger } from '../../../services/logger';
import { JupiterConfig } from '../jupiter.config';
import { getSolanaChainConfig } from '../../../chains/solana/solana.config';
import { quoteSwap } from './quoteSwap';
import { executeQuote } from './executeQuote';

const solanaChainConfig = getSolanaChainConfig();

const ExecuteTriArbRequest = Type.Object({
  walletAddress: Type.Optional(Type.String({ default: solanaChainConfig.defaultWallet })),
  network: Type.Optional(Type.String({ default: solanaChainConfig.defaultNetwork, enum: [...JupiterConfig.networks] })),
  tokenA: Type.String({ description: 'Start/end token (e.g. USDC)', examples: ['USDC'] }),
  tokenB: Type.String({ description: 'Intermediate token 1 (e.g. SOL)', examples: ['SOL'] }),
  tokenC: Type.String({ description: 'Intermediate token 2 (e.g. USDT)', examples: ['USDT'] }),
  amount: Type.Number({ description: 'Amount of tokenA to start with', examples: [12.5] }),
  slippagePct: Type.Optional(Type.Number({ minimum: 0, maximum: 100, default: JupiterConfig.config.slippagePct })),
  priorityLevel: Type.Optional(Type.String({ enum: ['medium', 'high', 'veryHigh'], default: JupiterConfig.config.priorityLevel })),
  maxLamports: Type.Optional(Type.Number({ default: JupiterConfig.config.maxLamports })),
});

const ExecuteTriArbResponse = Type.Object({
  status: Type.Number({ description: '1 = success, -1 = leg1 failed (nothing spent), -2 = partial (unwind attempted)' }),
  leg1Sig: Type.Optional(Type.String()),
  leg2Sig: Type.Optional(Type.String()),
  leg3Sig: Type.Optional(Type.String()),
  unwindSig: Type.Optional(Type.String()),
  amountIn: Type.Number(),
  amountOut: Type.Optional(Type.Number()),
  error: Type.Optional(Type.String()),
});

type ExecuteTriArbResponseType = Static<typeof ExecuteTriArbResponse>;

async function unwind(
  walletAddress: string,
  network: string,
  fromToken: string,
  toToken: string,
  amount: number,
  slippagePct: number,
  _priorityLevel?: string,
  maxLamports?: number,
): Promise<string | undefined> {
  // Unwind must land even under congestion — always use veryHigh priority with 5× lamports.
  const unwindPriority = 'veryHigh';
  const unwindLamports = (maxLamports ?? JupiterConfig.config.maxLamports) * 5;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const q = await quoteSwap(network, fromToken, toToken, amount, 'SELL', slippagePct);
      const r = await executeQuote(walletAddress, network, q.quoteId, unwindPriority, unwindLamports);
      if (r.status === 1) {
        logger.info(`[tri-arb] Unwind OK (attempt ${attempt}): ${amount} ${fromToken} -> ${toToken}  sig=${r.signature}`);
        return r.signature;
      }
    } catch (e) {
      logger.error(`[tri-arb] Unwind attempt ${attempt}/3 failed: ${e.message}`);
      if (attempt < 3) await new Promise(res => setTimeout(res, 2000));
    }
  }
  logger.error(`[tri-arb] CRITICAL: Unwind failed. MANUAL ACTION REQUIRED: sell ${amount} ${fromToken} -> ${toToken}`);
  return undefined;
}

async function executeTriArb(
  walletAddress: string,
  network: string,
  tokenA: string,
  tokenB: string,
  tokenC: string,
  amount: number,
  slippagePct: number = JupiterConfig.config.slippagePct,
  priorityLevel?: string,
  maxLamports?: number,
): Promise<ExecuteTriArbResponseType> {
  // Leg 1: tokenA -> tokenB  (if this fails, nothing was spent)
  const q1 = await quoteSwap(network, tokenA, tokenB, amount, 'SELL', slippagePct);
  const r1 = await executeQuote(walletAddress, network, q1.quoteId, priorityLevel, maxLamports);
  if (r1.status !== 1) {
    return { status: -1, amountIn: amount, error: `Leg 1 failed (nothing spent)` };
  }
  const leg1Sig = r1.signature;
  const amountB = r1.data?.amountOut ?? q1.amountOut;
  logger.info(`[tri-arb] Leg 1: ${amount} ${tokenA} -> ${amountB} ${tokenB}  sig=${leg1Sig}`);

  // Leg 2: tokenB -> tokenC
  let leg2Sig: string | undefined;
  let amountC: number;
  try {
    const q2 = await quoteSwap(network, tokenB, tokenC, amountB, 'SELL', slippagePct);
    const r2 = await executeQuote(walletAddress, network, q2.quoteId, priorityLevel, maxLamports);
    if (r2.status !== 1) throw new Error('Leg 2 execution failed');
    leg2Sig = r2.signature;
    amountC = r2.data?.amountOut ?? q2.amountOut;
    logger.info(`[tri-arb] Leg 2: ${amountB} ${tokenB} -> ${amountC} ${tokenC}  sig=${leg2Sig}`);
  } catch (e) {
    logger.error(`[tri-arb] Leg 2 failed: ${e.message}. Unwinding ${amountB} ${tokenB} -> ${tokenA}`);
    const unwindSig = await unwind(walletAddress, network, tokenB, tokenA, amountB, slippagePct, priorityLevel, maxLamports);
    return { status: -2, leg1Sig, amountIn: amount, unwindSig, error: `Leg 2 failed, unwind attempted: ${e.message}` };
  }

  // Leg 3: tokenC -> tokenA
  try {
    const q3 = await quoteSwap(network, tokenC, tokenA, amountC, 'SELL', slippagePct);
    const r3 = await executeQuote(walletAddress, network, q3.quoteId, priorityLevel, maxLamports);
    if (r3.status !== 1) throw new Error('Leg 3 execution failed');
    const leg3Sig = r3.signature;
    const amountOut = r3.data?.amountOut ?? q3.amountOut;
    logger.info(`[tri-arb] Leg 3: ${amountC} ${tokenC} -> ${amountOut} ${tokenA}  sig=${leg3Sig}`);
    return { status: 1, leg1Sig, leg2Sig, leg3Sig, amountIn: amount, amountOut };
  } catch (e) {
    logger.error(`[tri-arb] Leg 3 failed: ${e.message}. Unwinding ${amountC} ${tokenC} -> ${tokenA}`);
    const unwindSig = await unwind(walletAddress, network, tokenC, tokenA, amountC, slippagePct, priorityLevel, maxLamports);
    return { status: -2, leg1Sig, leg2Sig, amountIn: amount, unwindSig, error: `Leg 3 failed, unwind attempted: ${e.message}` };
  }
}

export const executeTriArbRoute: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Body: Static<typeof ExecuteTriArbRequest>; Reply: ExecuteTriArbResponseType }>(
    '/execute-tri-arb',
    {
      schema: {
        description: 'Execute a triangular arbitrage (A->B->C->A) with automatic unwind on partial failure',
        tags: ['/connector/jupiter'],
        body: ExecuteTriArbRequest,
        response: { 200: ExecuteTriArbResponse },
      },
    },
    async (request) => {
      try {
        const { walletAddress, network, tokenA, tokenB, tokenC, amount, slippagePct, priorityLevel, maxLamports } = request.body;
        return await executeTriArb(
          walletAddress ?? solanaChainConfig.defaultWallet,
          network ?? solanaChainConfig.defaultNetwork,
          tokenA, tokenB, tokenC, amount, slippagePct, priorityLevel, maxLamports,
        );
      } catch (e) {
        if (e.statusCode) throw e;
        logger.error('[tri-arb] Unhandled error:', e);
        throw httpErrors.internalServerError(e.message || 'Internal server error');
      }
    },
  );
};

export default executeTriArbRoute;
