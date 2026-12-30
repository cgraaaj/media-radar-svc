const express = require('express');
const cors = require('cors');
require('dotenv').config();

// Import modules
const db = require('./config/database');
const { isConnected } = db;
const movieRoutes = require('./routes/movieRoutes');
const tvShowRoutes = require('./routes/tvShowRoutes');
const analysisRoutes = require('./routes/analysisRoutes');
const aiRoutes = require('./routes/aiRoutes');
const torrentStatsRoutes = require('./routes/torrentStatsRoutes');
const webhookRoutes = require('./routes/webhookRoutes');
const linksRoutes = require('./routes/linksRoutes');
const LinkResolverService = require('./services/LinkResolverService');
const logger = require('./config/logger');
const { randomUUID } = require('crypto');

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
const allowedOrigins = process.env.ALLOWED_ORIGINS 
  ? process.env.ALLOWED_ORIGINS.split(',') 
  : ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://10.19.94.72:3000'];

// Request ID + basic access log
app.use((req, res, next) => {
  req.id = req.headers['x-request-id'] || randomUUID();
  res.setHeader('x-request-id', req.id);
  const start = Date.now();
  res.on('finish', () => {
    logger.info('http', { id: req.id, method: req.method, path: req.originalUrl, status: res.statusCode, ms: Date.now() - start });
  });
  next();
});

// Enhanced CORS configuration for development
const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps or curl requests)
    if (!origin) return callback(null, true);
    
    // Allow localhost on any port for development
    if (origin.includes('localhost') || origin.includes('127.0.0.1')) {
      return callback(null, true);
    }
    
    // Check against allowed origins
    if (allowedOrigins.indexOf(origin) !== -1) {
      return callback(null, true);
    }
    
    logger.warn('CORS blocked origin:', origin);
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-request-id', 'If-None-Match', 'Cache-Control'],
  // Expose cache diagnostic headers so browser devtools / frontend can inspect them.
  exposedHeaders: [
    'ETag',
    'X-Cache-Tier',
    'X-Cache-Key',
    'X-Cache-Version',
    'X-Cache-Source',
    'X-Cache-Age-Ms',
    'X-Cache-Fallback',
    'X-Breaker-State',
    'x-request-id',
  ],
};

app.use(cors(corsOptions));
app.use(express.json());

logger.info('Server modules loaded successfully');

// Routes
app.use('/api/movies', movieRoutes);
app.use('/api/tvshows', tvShowRoutes);
app.use('/api/analyze', analysisRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/torrent-stats', torrentStatsRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/links', linksRoutes);

// Health endpoints
app.get('/healthz', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});
app.get('/readyz', (req, res) => {
  res.json({ status: isConnected() ? 'ready' : 'not-ready', redis: isConnected() });
});

// Root endpoint
app.get('/', (req, res) => {
  res.json({
    message: 'Optimized Movie API Server',
    version: '2.0',
    architecture: 'Modular',
    endpoints: { 
      movies: '/api/movies', 
      tvshows: '/api/tvshows',
      analysis: '/api/analyze', 
      ai: '/api/ai',
      torrentStats: '/api/torrent-stats',
      webhooks: '/api/webhooks',
      health: '/healthz', 
      ready: '/readyz' 
    }
  });
});

// Error handling middleware
app.use((err, req, res, next) => {
  logger.error('Unhandled error', { id: req.id, error: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error', message: err.message, id: req.id });
});

const HOST = process.env.HOST || '0.0.0.0';
const server = app.listen(PORT, HOST, () => {
  logger.info(`Server running`, { url: `http://${HOST}:${PORT}`, env: process.env.NODE_ENV || 'development' });
  logger.info('Redis status', { connected: isConnected() });
  // Access through the getter: the client is created asynchronously and is
  // swapped on credential reloads, so a destructured reference is stale.
  const initialClient = db.redisClient;
  if (initialClient) {
    initialClient.on('ready', () => logger.info('Redis status', { connected: true }));
    initialClient.on('end', () => logger.info('Redis status', { connected: false }));
  }
  logger.info('CORS Origins', { origins: allowedOrigins });
  // Boot LinkResolver: fetches the cold-radar /known-hosts allow-list and
  // starts a periodic refresh. Done in the background so a slow / down
  // cold-radar can't block server startup; until the first fetch lands
  // we use the conservative baked-in fallback list.
  LinkResolverService.init({ logger }).catch((e) => {
    logger.warn('LinkResolver: init failed (will keep retrying in background)', { error: e.message });
  });
});

// Graceful shutdown
async function shutdown(signal) {
  try {
    logger.warn('Shutting down', { signal });
    server.close(() => logger.info('HTTP server closed'));
    const client = db.redisClient;
    if (client) {
      try { await client.quit(); } catch { try { await client.disconnect(); } catch {} }
      logger.info('Redis client closed');
    }
  } catch (e) {
    logger.error('Shutdown error', { error: e.message });
  } finally {
    process.exit(0);
  }
}

['SIGINT', 'SIGTERM'].forEach(sig => process.on(sig, () => shutdown(sig))); 