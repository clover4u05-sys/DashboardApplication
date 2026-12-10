const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// ရှိပြီးသား SSE client array နာမည်နဲ့ တူအောင် ညှိပါ (ဥပမာ sseClients သို့မဟုတ် clients)
const sseClients = typeof global.sseClients !== 'undefined' ? global.sseClients : [];

function broadcastSseEvent(payload) {
  if (!Array.isArray(sseClients)) return;
  const dataStr = `data: ${JSON.stringify(payload)}\n\n`;
  sseClients.forEach((clientRes) => {
    try {
      clientRes.write(dataStr);
    } catch (_) {}
  });
}

function getKeyFilePath(key) {
  const safeKey = String(key || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(DATA_DIR, `${safeKey}.json`);
}

// Get saved dashboard data
app.get('/api/data/:key', (req, res) => {
  const filePath = getKeyFilePath(req.params.key);
  if (!req.params.key || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Data not found' });
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    res.json(JSON.parse(raw));
  } catch (err) {
    res.status(500).json({ error: 'Failed to read data' });
  }
});

// Save dashboard data (e.g. md_dashboard)
app.post('/api/data/:key', (req, res) => {
  const filePath = getKeyFilePath(req.params.key);
  if (!req.params.key) {
    return res.status(400).json({ error: 'Missing data key' });
  }
  try {
    fs.writeFileSync(filePath, JSON.stringify(req.body, null, 2), 'utf8');

    broadcastSseEvent({
      type: 'data-updated',
      key: req.params.key,
      ts: Date.now()
    });

    res.json({ ok: true, key: req.params.key });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save data' });
  }
});
