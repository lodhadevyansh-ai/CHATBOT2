import express from 'express';
import { analyticsService } from '../services/analyticsService.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
import { validateQuery } from '../middleware/validate.js';

const router = express.Router();

// All analytics endpoints require an authenticated administrator
router.use(requireAuth, requireAdmin);

// GET /api/analytics/overview - Fetch complete real-time dashboard data
router.get(
  '/overview',
  validateQuery({
    timeRange: { type: 'string', enum: ['today', '7days', '30days', 'all'] }
  }),
  async (req, res) => {
    try {
      const io = req.app.get('io');
      let socketCount = 0;
      if (io && io.sockets && io.sockets.sockets) {
        socketCount = io.sockets.sockets.size || 0;
      }

      const data = await analyticsService.getDashboardData(req.query.timeRange || 'all', socketCount);
      res.json({
        success: true,
        timestamp: new Date().toISOString(),
        data
      });
    } catch (err) {
      console.error('Error fetching analytics overview:', err.message);
      res.status(500).json({ error: 'Failed to retrieve analytics dashboard data.' });
    }
  }
);

// POST /api/analytics/reset - Reset analytics statistics (Admin action)
router.post('/reset', async (req, res) => {
  try {
    const resetData = await analyticsService.resetAnalytics();
    res.json({
      success: true,
      message: 'Analytics data has been reset successfully.',
      data: resetData
    });
  } catch (err) {
    console.error('Error resetting analytics:', err.message);
    res.status(500).json({ error: 'Failed to reset analytics data.' });
  }
});

// GET /api/analytics/export - Export full JSON analytics report
router.get('/export', async (req, res) => {
  try {
    const data = await analyticsService.getDashboardData('all', 0);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=chatbot-analytics-report-${Date.now()}.json`);
    res.send(JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('Error exporting analytics:', err.message);
    res.status(500).json({ error: 'Failed to export analytics report.' });
  }
});

export default router;
