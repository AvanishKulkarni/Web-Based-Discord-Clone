const express = require('express');
const { pool } = require('../config/database');
const Channel = require('../models/Channel');
const Message = require('../models/Message');
const { authenticateToken } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimit');
const { validate, summaryRequestSchema, dmSummaryRequestSchema } = require('../utils/validation');
const { generateChannelSummary } = require('../services/groqService');
const { SummaryService } = require('../services/summaryService');

const router = express.Router();

// Summary API: 10 requests/minute per user
const summaryRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 10
});

const getLastReadAt = async (userId, channelId) => {
  const query = `
    SELECT last_read_at 
    FROM channel_read_state
    WHERE user_id = $1 AND channel_id = $2
  `;

  const result = await pool.query(query, [userId, channelId]);
  return result.rows[0] ? result.rows[0].last_read_at : null;
};

const getCachedSummary = async (userId, channelId, optionsKey) => {
  const query = `
    SELECT *
    FROM channel_summaries
    WHERE user_id = $1
      AND channel_id = $2
      AND options_json = $3
      AND expires_at > CURRENT_TIMESTAMP
    ORDER BY generated_at DESC
    LIMIT 1
  `;

  const result = await pool.query(query, [userId, channelId, optionsKey]);
  return result.rows[0] || null;
};

const storeSummary = async (userId, channelId, format, optionsKey, summaryText, messageCount) => {
  const id = `cs_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

  const query = `
    INSERT INTO channel_summaries (
      id, user_id, channel_id, format, options_json, summary_text, message_count, generated_at, expires_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP, $8)
  `;

  await pool.query(query, [
    id,
    userId,
    channelId,
    format,
    optionsKey,
    summaryText,
    messageCount,
    expiresAt
  ]);
};

const hasDmAccess = async (dmId, userId) => {
  const query = `
    SELECT 1
    FROM direct_messages
    WHERE id = $1
      AND $2 = ANY(participants)
    LIMIT 1
  `;
  const result = await pool.query(query, [dmId, userId]);
  return result.rows[0] || null;
};

const getCachedDmSummary = async (userId, dmId, optionsKey) => {
  const query = `
    SELECT *
    FROM direct_message_summaries
    WHERE user_id = $1
      AND dm_id = $2
      AND options_json = $3
      AND expires_at > CURRENT_TIMESTAMP
    ORDER BY generated_at DESC
    LIMIT 1
  `;

  const result = await pool.query(query, [userId, dmId, optionsKey]);
  return result.rows[0] || null;
};

const storeDmSummary = async (userId, dmId, format, optionsKey, summaryText, messageCount) => {
  const id = `ds_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

  const query = `
    INSERT INTO direct_message_summaries (
      id, user_id, dm_id, format, options_json, summary_text, message_count, generated_at, expires_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP, $8)
  `;

  await pool.query(query, [
    id,
    userId,
    dmId,
    format,
    optionsKey,
    summaryText,
    messageCount,
    expiresAt
  ]);
};

/**
 * Main-style manual summary: `hours` + exactly one of channelId / dmId.
 * Returns { data: { summary } } in the shape the Manual Summary UI expects.
 */
const handleMainStyleManual = async (req, res) => {
  const userId = req.user.id;
  const { channelId, dmId, hours = 3, maxMessages = 200 } = req.body;

  if ((!channelId && !dmId) || (channelId && dmId)) {
    return res.status(400).json({
      success: false,
      message: 'Provide exactly one of `channelId` or `dmId`',
    });
  }

  const h = Number(hours);
  const max = Number(maxMessages) || 200;

  if (channelId) {
    const access = await Channel.hasAccess(channelId, userId);
    if (!access) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: No permission to view this channel',
      });
    }

    const base = await SummaryService.generateManualSummary({
      channelId,
      dmId: null,
      hours: h,
      maxMessages: max,
    });

    const since = new Date(Date.now() - h * 60 * 60 * 1000);
    const messages = await Message.findSinceChannelId(channelId, since, max);

    if (messages.length === 0) {
      return res.status(200).json({ success: true, data: { summary: base } });
    }

    const channel = await Channel.findById(channelId);
    let overview = base.overview;
    try {
      const groqResult = await generateChannelSummary({
        channelName: channel ? channel.name : null,
        messages,
        options: { maxMessages: max, format: 'paragraph' },
      });
      overview = groqResult.summary;
    } catch (e) {
      console.error('Groq channel summary failed, using heuristic overview:', e);
    }

    return res.status(200).json({
      success: true,
      data: { summary: { ...base, overview } },
    });
  }

  const access = await hasDmAccess(dmId, userId);
  if (!access) {
    return res.status(403).json({
      success: false,
      message: 'Access denied: No permission to view this DM',
    });
  }

  const base = await SummaryService.generateManualSummary({
    channelId: null,
    dmId,
    hours: h,
    maxMessages: max,
  });

  const since = new Date(Date.now() - h * 60 * 60 * 1000);
  const messages = await Message.findSinceDmId(dmId, since, max);

  if (messages.length === 0) {
    return res.status(200).json({ success: true, data: { summary: base } });
  }

  let overview = base.overview;
  try {
    const groqResult = await generateChannelSummary({
      channelName: null,
      messages,
      options: { maxMessages: max, format: 'paragraph' },
    });
    overview = groqResult.summary;
  } catch (e) {
    console.error('Groq DM summary failed, using heuristic overview:', e);
  }

  return res.status(200).json({
    success: true,
    data: { summary: { ...base, overview } },
  });
};

// POST /manual — main (`hours` + channel or dm) or legacy Groq channel-only (`channelId` + `options`, no `hours`)
router.post('/manual', authenticateToken, summaryRateLimiter, async (req, res) => {
  try {
    const { channelId, dmId, hours } = req.body;

    const isMainStyle =
      (dmId && !channelId) ||
      (channelId && !dmId && hours !== undefined && hours !== null);

    if (isMainStyle) {
      return await handleMainStyleManual(req, res);
    }

    if (channelId && !dmId) {
      const { error } = summaryRequestSchema.validate(req.body);
      if (error) {
        return res.status(400).json({
          success: false,
          message: 'Validation error',
          error: error.details[0].message,
        });
      }

      const { options = {} } = req.body;
      const userId = req.user.id;

      const access = await Channel.hasAccess(channelId, userId);
      if (!access) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: Not a member of this server',
        });
      }

      const format = options.format === 'bullets' ? 'bullets' : 'paragraph';
      const maxMessages = options.maxMessages || 50;
      const timeWindowMinutes =
        typeof options.timeWindow === 'number' ? options.timeWindow : null;

      const optionsKey = JSON.stringify({
        maxMessages,
        format,
        timeWindowMinutes
      });

      try {
        const cached = await getCachedSummary(userId, channelId, optionsKey);
        if (cached) {
          return res.status(200).json({
            success: true,
            data: {
              source: 'cache',
              summary: cached.summary_text,
              format: cached.format,
              messageCount: cached.message_count,
              generatedAt: cached.generated_at
            }
          });
        }
      } catch (cacheError) {
        console.error('Error reading summary cache:', cacheError);
      }

      const lastReadAt = await getLastReadAt(userId, channelId);
      let since;
      if (timeWindowMinutes) {
        since = new Date(Date.now() - timeWindowMinutes * 60 * 1000);
      } else {
        since = lastReadAt;
        if (!since) {
          since = new Date(Date.now() - 60 * 60 * 1000);
        }
      }

      const messages = await Message.findSinceChannelId(channelId, since, maxMessages);

      if (messages.length === 0) {
        return res.status(200).json({
          success: true,
          data: {
            source: 'live',
            summary: timeWindowMinutes
              ? 'There are no messages in this time range.'
              : 'There are no new messages since your last visit.',
            format,
            messageCount: 0,
            generatedAt: new Date().toISOString()
          }
        });
      }

      const channel = await Channel.findById(channelId);
      const channelName = channel ? channel.name : null;

      const groqResult = await generateChannelSummary({
        channelName,
        messages,
        options: { maxMessages, format }
      });

      try {
        await storeSummary(
          userId,
          channelId,
          groqResult.format,
          optionsKey,
          groqResult.summary,
          messages.length
        );
      } catch (cacheStoreError) {
        console.error('Error storing summary cache:', cacheStoreError);
      }

      return res.status(200).json({
        success: true,
        data: {
          source: 'live',
          summary: groqResult.summary,
          format: groqResult.format,
          messageCount: messages.length,
          generatedAt: new Date().toISOString()
        }
      });
    }

    return res.status(400).json({
      success: false,
      message: 'Invalid request body',
    });
  } catch (error) {
    console.error('Error generating manual summary:', error);
    const status = error.message && error.message.includes('Groq API')
      ? 502
      : 500;

    return res.status(status).json({
      success: false,
      message: 'Failed to generate summary',
      error: error.message
    });
  }
});

// Manual summary for DMs (legacy path used by older clients)
router.post(
  '/manual/dms/:dmId',
  authenticateToken,
  summaryRateLimiter,
  validate(dmSummaryRequestSchema),
  async (req, res) => {
    try {
      const { dmId } = req.params;
      const userId = req.user.id;
      const options = req.body?.options || {};

      const access = await hasDmAccess(dmId, userId);
      if (!access) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: Not a participant of this direct message'
        });
      }

      const format = options.format === 'bullets' ? 'bullets' : 'paragraph';
      const maxMessages = options.maxMessages || 50;
      const timeWindowMinutes =
        typeof options.timeWindow === 'number' ? options.timeWindow : null;

      const optionsKey = JSON.stringify({
        maxMessages,
        format,
        timeWindowMinutes
      });

      try {
        const cached = await getCachedDmSummary(userId, dmId, optionsKey);
        if (cached) {
          return res.status(200).json({
            success: true,
            data: {
              source: 'cache',
              summary: cached.summary_text,
              format: cached.format,
              messageCount: cached.message_count,
              generatedAt: cached.generated_at
            }
          });
        }
      } catch (cacheError) {
        console.error('Error reading DM summary cache:', cacheError);
      }

      const lastReadQuery = `
        SELECT last_read_at
        FROM direct_message_read_state
        WHERE user_id = $1 AND dm_id = $2
      `;
      const lastReadResult = await pool.query(lastReadQuery, [userId, dmId]);
      const lastReadAt = lastReadResult.rows[0] ? lastReadResult.rows[0].last_read_at : null;

      let since;
      if (timeWindowMinutes) {
        since = new Date(Date.now() - timeWindowMinutes * 60 * 1000);
      } else {
        since = lastReadAt;
        if (!since) {
          since = new Date(Date.now() - 60 * 60 * 1000);
        }
      }

      const messages = await Message.findSinceDmId(dmId, since, maxMessages);

      if (messages.length === 0) {
        return res.status(200).json({
          success: true,
          data: {
            source: 'live',
            summary: timeWindowMinutes
              ? 'There are no messages in this time range.'
              : 'There are no new messages since your last visit.',
            format,
            messageCount: 0,
            generatedAt: new Date().toISOString()
          }
        });
      }

      const groqResult = await generateChannelSummary({
        channelName: null,
        messages,
        options: { maxMessages, format }
      });

      try {
        await storeDmSummary(
          userId,
          dmId,
          groqResult.format,
          optionsKey,
          groqResult.summary,
          messages.length
        );
      } catch (cacheStoreError) {
        console.error('Error storing DM summary cache:', cacheStoreError);
      }

      return res.status(200).json({
        success: true,
        data: {
          source: 'live',
          summary: groqResult.summary,
          format: groqResult.format,
          messageCount: messages.length,
          generatedAt: new Date().toISOString()
        }
      });
    } catch (error) {
      console.error('Error generating DM manual summary:', error);
      const status = error.message && error.message.includes('Groq API')
        ? 502
        : 500;

      return res.status(status).json({
        success: false,
        message: 'Failed to generate summary',
        error: error.message
      });
    }
  }
);

// GET /preview — "What You Missed" (mock/heuristic preview from SummaryService)
router.get('/preview', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.id;
    const { channelId, dmId, since } = req.query;

    if ((!channelId && !dmId) || (channelId && dmId)) {
      return res.status(400).json({
        success: false,
        message: 'Provide exactly one of `channelId` or `dmId` as a query parameter',
      });
    }

    if (channelId) {
      const access = await Channel.hasAccess(channelId, userId);
      if (!access) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: No permission to view this channel',
        });
      }
    }

    if (dmId) {
      const dmAccess = await pool.query(
        'SELECT 1 FROM direct_messages WHERE id = $1 AND $2 = ANY(participants) LIMIT 1',
        [dmId, userId]
      );
      if (dmAccess.rowCount === 0) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: No permission to view this DM',
        });
      }
    }

    const previewData = await SummaryService.generatePreview({
      channelId: channelId || null,
      dmId: dmId || null,
      since: since || null,
    });

    res.status(200).json({
      success: true,
      data: { preview: previewData },
    });
  } catch (error) {
    console.error('Error generating preview:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate preview',
    });
  }
});

module.exports = router;
