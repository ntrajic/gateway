import { FastifyPluginAsync } from 'fastify';

import executeQuoteRoute from './executeQuote';
import executeSwapRoute from './executeSwap';
import executeTriArbRoute from './executeTriArb';
import quoteSwapRoute from './quoteSwap';

export const jupiterRouterRoutes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(quoteSwapRoute);
  await fastify.register(executeQuoteRoute);
  await fastify.register(executeSwapRoute);
  await fastify.register(executeTriArbRoute);
};

export default jupiterRouterRoutes;
