import { Router, Response } from 'express';
import { z } from 'zod';
import { Message, Conversation } from '../db/models';
import { authMiddleware, AuthenticatedRequest } from '../auth/jwt';
import { chatOrchestrator } from '../services/orchestrator';
import { logger } from '../utils/logger';
import { generateConversationTitle, shouldUpdateConversationTitle } from '../utils/conversation';
import { getAgentConfig } from '../agents/config';
import type { AgentEvent } from '../agent/types';

const router = Router();

const ChatRequestSchema = z.object({
  conversationId: z.string().min(1),
  agentKey: z.string().optional(),
  text: z.string().min(1).max(50_000),
  attachmentIds: z.array(z.string()).optional(),
  webSearch: z.boolean().optional(),
  location: z
    .object({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180),
      accuracy: z.number().min(0).max(1_000_000).optional(),
    })
    .optional(),
});

/**
 * Shared by the streaming and non-streaming endpoints: verify ownership,
 * persist the user's message, and set the conversation title on the first message.
 * Returns null (after responding) when the request can't proceed.
 */
async function prepareTurn(req: AuthenticatedRequest, res: Response) {
  const parsed = ChatRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request data', details: parsed.error.errors });
    return null;
  }
  if (!req.user) {
    res.status(401).json({ error: 'User not authenticated' });
    return null;
  }
  const { conversationId, agentKey, text, attachmentIds, webSearch, location } = parsed.data;

  const conversation = await Conversation.findOne({ _id: conversationId, userId: req.user.sub });
  if (!conversation) {
    res.status(404).json({ error: 'Conversation not found' });
    return null;
  }

  const finalAgentKey = agentKey || conversation.agentKey;
  const userMessage = await new Message({
    conversationId,
    role: 'user',
    text,
    ...(attachmentIds && attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
    // What was switched on for this message, shown as small tags under the prompt (never the coordinates)
    metadata: { companion: finalAgentKey, webSearch: !!webSearch, location: !!location },
  }).save();

  try {
    if ((await Message.countDocuments({ conversationId, role: 'user' })) === 1) {
      const agentDisplayName = getAgentConfig(finalAgentKey)?.displayName || '';
      if (shouldUpdateConversationTitle(conversation.title || undefined, agentDisplayName)) {
        conversation.title = generateConversationTitle(text);
        await conversation.save();
      }
    }
  } catch (error) {
    logger.error({ error, conversationId }, 'Failed to update conversation title'); // never fail the chat over this
  }

  return {
    conversationId,
    agentKey: finalAgentKey,
    text,
    attachmentIds,
    webSearch,
    location,
    userId: req.user.sub,
    userMessageId: userMessage._id.toString(),
  };
}

// --------------------------------------------------------------------------
// POST /chat/stream - Server-Sent Events. Frames: {type, data}
//   start | status | tool_start | tool_end | token | sources | final | error
// --------------------------------------------------------------------------
router.post('/stream', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const turn = await prepareTurn(req, res);
    if (!turn) return;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // stop nginx/Render proxies from buffering the stream
    });
    res.flushHeaders();

    const send = (type: string, data: unknown) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
    };

    // Stop button / closed tab => abort the model call (saves free-tier quota too).
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15_000);

    send('start', { userMessageId: turn.userMessageId });

    try {
      const result = await chatOrchestrator.processChatRequest({
        ...turn,
        signal: abort.signal,
        emit: (e: AgentEvent) => {
          switch (e.type) {
            case 'token': send('token', { text: e.text }); break;
            case 'status': send('status', { text: e.text }); break;
            case 'tool_start': send('tool_start', { id: e.id, name: e.name, label: e.label }); break;
            case 'tool_end': send('tool_end', { id: e.id, name: e.name, ok: e.ok }); break;
            case 'sources': send('sources', { sources: e.sources }); break;
          }
        },
      });

      if (!result.success) send('error', { message: result.error || 'Chat processing failed', code: result.errorCode });
      else {
        send('final', {
          messageId: result.messageId,
          success: true,
          stopped: !!result.stopped,
          model: result.model,
          requestedModel: result.requestedModel,
          fellBack: !!result.fellBack,
        });
      }
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  } catch (error) {
    logger.error({ error }, 'Chat stream error');
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
    else if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'error', data: { message: 'Internal server error' } })}\n\n`);
      res.end();
    }
  }
});

/**
 * @swagger
 * /api/chat:
 *   post:
 *     summary: Send a chat message (non-streaming)
 *     description: Send a chat message and get a response without streaming
 *     tags: [Chat]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - conversationId
 *               - text
 *             properties:
 *               conversationId:
 *                 type: string
 *                 description: Conversation ID
 *                 example: 507f1f77bcf86cd799439011
 *               agentKey:
 *                 type: string
 *                 description: Agent key (optional, uses conversation's agent if not provided)
 *                 example: general
 *               text:
 *                 type: string
 *                 description: Message text
 *                 example: Hello, how are you?
 *               attachmentIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: List of attachment IDs
 *                 example: [file_id_1, file_id_2]
 *     responses:
 *       200:
 *         description: Chat message processed successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 messageId:
 *                   type: string
 *                   description: ID of the assistant's response message
 *                   example: 507f1f77bcf86cd799439012
 *                 message:
 *                   type: string
 *                   description: The assistant's response text
 *                   example: Hello! I'm doing great, thank you for asking. How can I assist you today?
 *       400:
 *         description: Invalid request data
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ValidationError'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         description: Conversation not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
// POST /chat - Non-streaming variant (same agent, returns the full reply at once)
router.post('/', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const turn = await prepareTurn(req, res);
    if (!turn) return;

    const result = await chatOrchestrator.processChatRequest(turn);
    if (!result.success) {
      res.status(500).json({ error: result.error, code: result.errorCode });
      return;
    }
    res.json({ success: true, messageId: result.messageId, message: result.message, sources: result.sources, model: result.model, fellBack: !!result.fellBack });
  } catch (error) {
    logger.error({ error }, 'Chat error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
