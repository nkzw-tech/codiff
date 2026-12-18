import { defineRoom } from 'void/ws';
import { z } from 'zod';

export default defineRoom({
  actions: {
    async changed(ctx) {
      await ctx.room.broadcast('changed');
    },
  },
  messages: { client: z.never(), server: z.literal('changed') },
});
