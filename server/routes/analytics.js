import express from 'express';
import { analyticsService } from '../services/analyticsService.js';
import {
  queryAnalyticsReport,
  formatAnalyticsCsv,
  isValidTimezone
} from '../services/analyticsAggregation.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
import { validateQuery } from '../middleware/validate.js';

const router = express.Router();

// All analytics endpoints strictly require an authenticated administrator
router.use(requireAuth, requireAdmin);

// GET /api/analytics/overview - Event-based MongoDB analytics with timezone & date-range support
router.get(
  '/overview',
  validateQuery({
    timeRange: { type: 'string', enum: ['today', '7days', '30days', 'all', 'custom'] },
    timezone: { type: 'string', maxLength: 64 },
    startDate: { type: 'string', maxLength: 40 },
    endDate: { type: 'string', maxLength: 40 },
    provider: { type: 'string', maxLength: 64 }
  }),
  async (req, res) => {
    try {
      const tz = req.query.timezone || 'UTC';
      if (!isValidTimezone(tz)) {
        return res.status(400).json({ error: `Invalid timezone "${tz}". Use a valid IANA timezone (e.g. UTC, Asia/Kolkata).` });
      }

      const io = req.app.get('io');
      const socketCount = io?.sockets?.sockets?.size || 0;
      const timeRange = req.query.timeRange || 'all';

      const [legacyDashboard, accurateReport] = await Promise.all([
        analyticsService.getDashboardData(timeRange === 'custom' ? 'all' : timeRange, socketCount),
        queryAnalyticsReport({
          timeRange,
          startDate: req.query.startDate || null,
          endDate: req.query.endDate || null,
          timezone: tz,
          provider: req.query.provider || null
        })
      ]);

      return res.json({
        success: true,
        timestamp: new Date().toISOString(),
        data: {
          ...legacyDashboard,
          accurate: accurateReport
        }
      });
    } catch (err) {
      console.error('Error fetching analytics overview:', err.message);
      return res.status(500).json({ error: 'Failed to retrieve analytics dashboard data.' });
    }
  }
);

// POST /api/analytics/reset - Reset analytics statistics (Admin action)
router.post('/reset', async (_req, res) => {
  try {
    const resetData = await analyticsService.resetAnalytics();
    return res.json({
      success: true,
      message: 'Analytics data has been reset successfully.',
      data: resetData
    });
  } catch (err) {
    console.error('Error resetting analytics:', err.message);
    return res.status(500).json({ error: 'Failed to reset analytics data.' });
  }
});

// GET /api/analytics/export - Admin-only authenticated CSV or JSON export with formula-injection protection
router.get(
  '/export',
  validateQuery({
    format: { type: 'string', enum: ['json', 'csv'] },
    timeRange: { type: 'string', enum: ['today', '7days', '30days', 'all', 'custom'] },
    timezone: { type: 'string', maxLength: 64 },
    startDate: { type: 'string', maxLength: 40 },
    endDate: { type: 'string', maxLength: 40 },
    provider: { type: 'string', maxLength: 64 }
  }),
  async (req, res) => {
    try {
      const tz = req.query.timezone || 'UTC';
      if (!isValidTimezone(tz)) {
        return res.status(400).json({ error: `Invalid timezone "${tz}".` });
      }
      const format = (req.query.format || 'json').toLowerCase();
      const report = await queryAnalyticsReport({
        timeRange: req.query.timeRange || 'all',
        startDate: req.query.startDate || null,
        endDate: req.query.endDate || null,
        timezone: tz,
        provider: req.query.provider || null
      });

      const stamp = new Date().toISOString().split('T')[0];
      if (format === 'csv') {
        const csv = formatAnalyticsCsv(report);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="chatbot-analytics-${stamp}.csv"`);
        return res.send(csv);
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="chatbot-analytics-${stamp}.json"`);
      return res.send(JSON.stringify(report, null, 2));
    } catch (err) {
      console.error('Error exporting analytics:', err.message);
      return res.status(500).json({ error: 'Failed to export analytics report.' });
    }
  }
);

export default router;
