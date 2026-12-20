/**
 * Retention preview: how much history (token buckets, activity events) a
 * proposed retention change would prune, without applying anything. The
 * actual apply happens through Settings (PUT /api/settings), which re-arms
 * the ledger/event-log caps in index.js.
 */
export function registerRetentionRoute(app, { ledger, eventLog } = {}) {
  app.post("/api/retention/preview", (req, res) => {
    const body = req.body || {};
    res.json({
      tokens: ledger.retentionPreview({ days: body.tokenRetentionDays, hours: body.tokenRetentionHours }),
      events: eventLog.retentionPreview(body.eventsRetentionCount),
      current: {
        tokenRetentionDays: ledger.retention().days,
        tokenRetentionHours: ledger.retention().hours,
        eventsRetentionCount: eventLog.retentionMax(),
      },
    });
  });
}
